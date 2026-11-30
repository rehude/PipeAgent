#!/usr/bin/env node
/**
 * gread —— 模型读代码的唯一入口（只读 bare mirror，不碰工作区）。
 *
 * 设计目标：
 *   1. 提示词里不出现任何绝对路径、SHA 列表、JDK21 清单 —— 选路与版本都在这里解析
 *   2. 输出统一带 `repo@sha:path:line:` 前缀，模型直接抄进文档，引用校验可命中
 *   3. 只允许 cat-file / grep / ls-tree / rev-parse（无任何写操作）
 *
 * 用法：
 *   gread --grep "关键字" [-C 5] [--repo allinone] [--env test] [--max 200]
 *   gread <repo> <path> [起行] [止行] [--env test]
 *   gread --glob "**\/*Foo.java" [--repo allinone] [--env test]
 *   gread --tree <repo> [--path lingshi-clue-service/src] [--env test]
 *   gread --sha [<repo>]
 *   gread doctor
 *
 * 退出码：0 有结果；1 无匹配；2 参数/环境错误
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

const EXIT_OK = 0;
const EXIT_NONE = 1;
const EXIT_BAD = 2;

// ---------------------------------------------------------------- 路径解析

function dataDir() {
  return process.env.PIPEAGENT_DATA || path.join(os.homedir(), ".pipeagent");
}

const MIRRORS_DIR = process.env.PIPEAGENT_MIRRORS || path.join(dataDir(), "mirrors");
const REPOS_FILE = process.env.PIPEAGENT_REPOS || path.join(dataDir(), "repos.json");

// ---------------------------------------------------------------- git 封装

function git(mirror, args) {
  return execFileSync("git", ["-C", mirror, ...args], {
    maxBuffer: 256 * 1024 * 1024,
    timeout: 120_000,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" },
  });
}

function gitText(mirror, args) {
  return git(mirror, args).toString("utf8");
}

/** NUL 分隔输出（路径含中文/空格/特殊字符时唯一可靠的方式） */
function gitNul(mirror, args) {
  return git(mirror, args).toString("utf8").split("\0").filter(Boolean);
}

/** 异步版（只给 grep 用：多个仓/环境可以并发，把 5 秒压到 1.5 秒） */
function gitAsync(mirror, args) {
  return new Promise((resolve) => {
    const p = spawn("git", ["-C", mirror, ...args], {
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" },
    });
    const chunks = [];
    let err = "";
    p.stdout.on("data", (c) => chunks.push(c));
    p.stderr.on("data", (c) => { err += c.toString(); });
    p.on("error", (e) => resolve({ ok: false, out: Buffer.alloc(0), err: String(e), code: -1 }));
    p.on("close", (code) => resolve({ ok: code === 0, out: Buffer.concat(chunks), err, code: code ?? -1 }));
  });
}

function decode(buf) {
  if (buf.subarray(0, 8000).includes(0)) throw new Error("二进制文件，不读（gread 只读源码）");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gbk").decode(buf);
    } catch {
      try {
        return new TextDecoder("gb18030").decode(buf);
      } catch {
        return buf.toString("utf8");
      }
    }
  }
}

// ---------------------------------------------------------------- 仓清单

function loadRepos() {
  const out = [];
  if (!fs.existsSync(REPOS_FILE)) return out;
  try {
    const j = JSON.parse(fs.readFileSync(REPOS_FILE, "utf8"));
    for (const r of j.repos ?? []) {
      if (!r.name) continue;
      const mirror = r.mirror || path.join(MIRRORS_DIR, `${r.name}.git`);
      if (!fs.existsSync(mirror)) continue;
      out.push({ name: r.name, mirror, branches: r.branches ?? { test: "test", release: "release" } });
    }
  } catch { /* 清单坏了当作没有 */ }
  return out;
}

// ---------------------------------------------------------------- 基线 pin
// pipeagent 不使用冻结 pin：直接读 mirror 的当前 ref（mirror 由 mirror-sync 任务更新）。
// 保留 PIN 变量是为了现有输出格式不变（恒为 null）。

const PIN = null;

function assertPath(p) {
  if (!p || p.startsWith("/") || p.includes("..") || /^[A-Za-z]:/.test(p)) {
    throw new Error(`路径必须是仓内相对路径：${p}`);
  }
}

function shaFor(repo, env) {
  const pinned = PIN?.heads?.find((h) => h.repo === repo.name && h.env === env);
  if (pinned?.sha) return pinned.sha;
  const branch = repo.branches[env];
  if (!branch) throw new Error(`${repo.name} 没有分支键 ${env}（可用：${Object.keys(repo.branches).join(", ")}）`);
  return gitText(repo.mirror, ["rev-parse", "--verify", `refs/heads/${branch}`]).trim();
}

/** 默认看哪些环境：test 线优先（test / test21），没有再退回第一条 */
function defaultEnvs(repo) {
  const envs = Object.keys(repo.branches);
  const testish = envs.filter((e) => e.toLowerCase().startsWith("test"));
  return testish.length > 0 ? testish : envs.slice(0, 1);
}

function short(sha) {
  return sha.slice(0, 7);
}

function pickRepos(opts) {
  const all = loadRepos();
  if (all.length === 0) {
    throw new Error(`读不到仓清单：${REPOS_FILE}（或镜像目录 ${MIRRORS_DIR} 下没有对应 .git；先跑 pipeagent 的 mirror-sync）`);
  }
  const wanted = opts.repo ? all.filter((r) => r.name === opts.repo) : all;
  if (wanted.length === 0) {
    throw new Error(`没有这个仓：${opts.repo}（可用：${all.map((r) => r.name).join(", ")}）`);
  }
  return wanted;
}

/** 解析 `repo@env` 或者 `--repo` + `--env` */
function splitRepoEnv(word) {
  const at = word.indexOf("@");
  return at > 0 ? { repo: word.slice(0, at), env: word.slice(at + 1) } : { repo: word, env: "" };
}

// ---------------------------------------------------------------- 读文件

const blobCache = new Map();

function readBlob(repo, sha, file) {
  const key = `${repo.name}|${sha}|${file}`;
  const hit = blobCache.get(key);
  if (hit !== undefined) return hit;
  const buf = git(repo.mirror, ["cat-file", "blob", `${sha}:${file}`]);
  const text = decode(buf);
  blobCache.set(key, text);
  return text;
}

/** JDK21 模块：test 线是旧版，应读 test21 */
function isJdk21Module(repo, envs, file) {
  const module = file.split("/")[0];
  if (!module || !/^lingshi-.*-service$/.test(module)) return false;
  for (const env of envs) {
    if (!env.startsWith("test")) continue;
    try {
      const pom = readBlob(repo, shaFor(repo, env), `${module}/pom.xml`);
      const m = /<(?:java\.version|maven\.compiler\.release|maven\.compiler\.source|source)>(\d+)<\//.exec(pom)
        ?? /<release>(\d+)<\/release>/.exec(pom);
      if (m?.[1] === "21") return true;
    } catch { /* 模块没有 pom，忽略 */ }
  }
  return false;
}

/** 给一个文件选环境：显式 > JDK21 判定 > 第一条 test 线 */
function envForFile(repo, file, explicitEnv) {
  if (explicitEnv) return explicitEnv;
  const envs = defaultEnvs(repo);
  if (envs.includes("test21") && isJdk21Module(repo, envs, file)) return "test21";
  return envs[0];
}

// ---------------------------------------------------------------- 子命令

function cmdRead(positional, opts) {
  const [repoWord, file, startRaw, endRaw] = positional;
  if (!repoWord || !file) throw new Error("用法：gread <repo> <path> [起行] [止行]");
  const { repo: repoName, env: envInWord } = splitRepoEnv(repoWord);
  assertPath(file);
  const repo = pickRepos({ repo: repoName })[0];
  const env = envInWord || opts.env || envForFile(repo, file, "");
  const sha = shaFor(repo, env);

  const text = readBlob(repo, sha, file);
  const lines = text.split("\n");
  const total = lines.length;
  const start = Math.max(1, Number(startRaw ?? 1) || 1);
  const end = Math.min(total, Number(endRaw ?? Math.min(total, start + opts.max - 1)) || total);
  if (start > total) throw new Error(`${file} 只有 ${total} 行，起点 ${start} 越界`);

  const out = [];
  for (let n = start; n <= end; n++) {
    out.push(`${repo.name}@${short(sha)}:${file}:${n}: ${lines[n - 1]}`);
  }
  console.log(out.join("\n"));
  if (end < total) console.log(`…（共 ${total} 行，已显示 ${start}-${end}；用 gread ${repoName} ${file} ${end + 1} ${Math.min(total, end + 200)} 继续）`);
  return EXIT_OK;
}

async function cmdGrep(opts) {
  const pattern = opts.grep;
  if (!pattern) throw new Error("用法：gread --grep \"关键字\" [-C 5]");
  const repos = pickRepos(opts);
  const needle = opts.ignoreCase ? pattern.toLowerCase() : pattern;
  const ctx = Math.max(0, Number(opts.context ?? 0));
  const maxLines = Number(opts.max ?? 200);
  const maxFiles = Number(opts.maxFiles ?? 40);

  // 先把所有 (repo, env) 目标列出来，再并发跑 `git grep -l`
  const targets = [];
  for (const repo of repos) {
    const envs = opts.env ? [opts.env] : defaultEnvs(repo);
    for (const env of envs) {
      let sha = "";
      try { sha = shaFor(repo, env); } catch { continue; }
      targets.push({ repo, env, sha });
    }
  }

  const scanned = await Promise.all(targets.map(async (t) => {
    const r = await gitAsync(t.repo.mirror, [
      "grep", "-l", "-z", "-I", "-e", pattern, t.sha,
      "--", ":(exclude)docs", ":(exclude)tmp",
    ]);
    return { t, r };
  }));

  let printed = 0;
  let files = 0;
  let truncated = false;

  for (const { t, r } of scanned) {
    if (!r.ok) continue; // exit 1 = 没有匹配
    const list = r.out.toString("utf8").split("\0").filter(Boolean).map((s) => s.slice(t.sha.length + 1));
    for (const file of list) {
      if (files >= maxFiles) { truncated = true; break; }
      files++;
      let text;
      try { text = readBlob(t.repo, t.sha, file); } catch { continue; }
      const lines = text.split("\n");
      const hits = [];
      for (let i = 0; i < lines.length; i++) {
        const line = opts.ignoreCase ? (lines[i] ?? "").toLowerCase() : (lines[i] ?? "");
        if (line.includes(needle)) hits.push(i + 1);
      }
      if (hits.length === 0) continue;

      // 合并上下文区间，避免重复打印
      const ranges = [];
      for (const h of hits) {
        const from = Math.max(1, h - ctx);
        const to = Math.min(lines.length, h + ctx);
        const last = ranges.at(-1);
        if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
        else ranges.push([from, to]);
      }
      for (const [from, to] of ranges) {
        for (let n = from; n <= to; n++) {
          if (printed >= maxLines) { truncated = true; break; }
          const sep = hits.includes(n) ? ":" : "-";
          console.log(`${t.repo.name}@${short(t.sha)}:${file}:${n}${sep} ${lines[n - 1]}`);
          printed++;
        }
        if (truncated) break;
      }
      if (truncated) break;
    }
    if (truncated) break;
  }

  if (printed === 0) {
    console.log(`没有匹配：${pattern}（${repos.map((r) => r.name).join(", ")}）`);
    return EXIT_NONE;
  }
  if (truncated) console.log(`…（已截断：显示 ${printed} 行 / ${files} 个文件；用 --repo / --env 缩小或调 --max）`);
  return EXIT_OK;
}

function globToRegex(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const body = esc
    .replace(/\*\*\//g, "\u0000")   // **/ 先占位
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, "(?:.*/)?")
    .replace(/\u0001/g, ".*");
  return new RegExp(`^${body}$`);
}

function cmdGlob(opts) {
  const re = globToRegex(opts.glob);
  const repos = pickRepos(opts);
  let count = 0;
  for (const repo of repos) {
    const envs = opts.env ? [opts.env] : defaultEnvs(repo);
    for (const env of envs) {
      const sha = shaFor(repo, env);
      const files = gitNul(repo.mirror, ["ls-tree", "-r", "-z", "--name-only", sha]);
      for (const f of files) {
        if (!re.test(f)) continue;
        console.log(`${repo.name}@${short(sha)}:${f}`);
        if (++count >= Number(opts.max ?? 200)) {
          console.log(`…（已截断于 ${count} 条）`);
          return EXIT_OK;
        }
      }
    }
  }
  if (count === 0) {
    console.log(`没有匹配：${opts.glob}`);
    return EXIT_NONE;
  }
  return EXIT_OK;
}

function cmdTree(opts, positional) {
  const repoName = opts.repo || positional?.[0];
  if (!repoName) throw new Error("用法：gread --tree <repo> [--path sub/dir] [--env e]");
  const repo = pickRepos({ repo: repoName })[0];
  const env = opts.env || defaultEnvs(repo)[0];
  const sha = shaFor(repo, env);
  const sub = (opts.path ?? "").replace(/^\/+|\/+$/g, "");
  // 列目录内容要带尾斜杠，否则 ls-tree 只返回目录本身；带尾斜杠后输出已含前缀
  const entries = gitNul(repo.mirror, [
    "ls-tree", "-z", "--name-only", sha, ...(sub ? ["--", `${sub}/`] : []),
  ]);
  for (const e of entries) console.log(`${repo.name}@${short(sha)}:${e}`);
  return entries.length > 0 ? EXIT_OK : EXIT_NONE;
}

function cmdSha(opts) {
  const repos = pickRepos(opts);
  const lines = [];
  for (const repo of repos) {
    for (const env of Object.keys(repo.branches)) {
      let sha = "";
      let tag = "";
      const pinned = PIN?.heads?.find((h) => h.repo === repo.name && h.env === env);
      if (pinned?.sha) { sha = pinned.sha; tag = "pin"; }
      else {
        try { sha = shaFor(repo, env); tag = "ref"; } catch { continue; }
      }
      lines.push(`${repo.name}@${env}  ${repo.branches[env]}  ${short(sha)}  (${tag})`);
    }
  }
  console.log(lines.join("\n"));
  if (PIN) console.log(`\npin 时间：${PIN.at}${PIN.stale ? "（stale：fetch 有失败）" : ""}`);
  else console.log("\n（未使用 pin：按 mirror 当前 ref 解析；mirror 由 mirror-sync 任务更新）");
  return EXIT_OK;
}

function cmdDoctor() {
  const problems = [];
  const notes = [];
  const repos = loadRepos();

  notes.push(`镜像目录：${MIRRORS_DIR}`);
  notes.push(`仓清单：${fs.existsSync(REPOS_FILE) ? REPOS_FILE : "（缺失）"}`);

  if (repos.length === 0) problems.push("没有可用镜像（先跑 pipeagent 的 mirror-sync 任务）");

  for (const repo of repos) {
    try {
      const head = gitText(repo.mirror, ["rev-parse", "--verify", "HEAD"]).trim();
      notes.push(`  ${repo.name}: OK（HEAD ${head.slice(0, 7)}，分支 ${Object.keys(repo.branches).join("/")}）`);
    } catch {
      problems.push(`${repo.name}: 镜像不可读（${repo.mirror}）`);
    }
  }

  if (!PIN) {
    notes.push("pin：未启用（直接读 mirror 当前 ref；mirror 由 mirror-sync 任务更新）");
  } else {
    notes.push(`pin：${PIN.at}（${PIN.heads.length} 个 head${PIN.stale ? "，stale" : ""}）`);
    for (const h of PIN.heads) {
      const repo = repos.find((r) => r.name === h.repo);
      if (!repo) { problems.push(`pin 里的仓不在清单里：${h.repo}`); continue; }
      try {
        git(repo.mirror, ["cat-file", "-e", `${h.sha}^{commit}`]);
      } catch {
        problems.push(`pin 的 SHA 在镜像里不可达：${h.repo}@${h.env} ${h.sha.slice(0, 7)}（镜像被重播过？重跑 scan）`);
      }
    }
  }

  // 编码自检：随便读一个 pom.xml
  const first = repos[0];
  if (first) {
    try {
      const env = defaultEnvs(first)[0];
      const sha = shaFor(first, env);
      const files = gitNul(first.mirror, ["ls-tree", "-r", "-z", "--name-only", sha, "--", "pom.xml"]);
      if (files[0]) {
        const text = readBlob(first, sha, files[0]);
        notes.push(`编码自检：${files[0]} 可解码（${text.split("\n").length} 行）`);
      }
    } catch (e) {
      problems.push(`编码自检失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  for (const n of notes) console.log(n);
  if (problems.length > 0) {
    for (const p of problems) console.log(`✗ ${p}`);
    return EXIT_BAD;
  }
  console.log("✓ doctor 全绿");
  return EXIT_OK;
}

// ---------------------------------------------------------------- 参数解析

function parse(argv) {
  const opts = { max: 200, context: 0 };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] ?? "";
    if (a === "--grep") opts.grep = next();
    else if (a === "--glob") opts.glob = next();
    else if (a === "--tree") opts.tree = true;
    else if (a === "--path") opts.path = next();
    else if (a === "--repo") opts.repo = next();
    else if (a === "--env") opts.env = next();
    else if (a === "--max") opts.max = Number(next()) || 200;
    else if (a === "--max-files") opts.maxFiles = Number(next()) || 40;
    else if (a === "-C" || a === "--context") opts.context = Number(next()) || 0;
    else if (a === "-i" || a === "--ignore-case") opts.ignoreCase = true;
    else if (a === "--sha") opts.sha = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a.startsWith("--")) throw new Error(`未知参数：${a}`);
    else positional.push(a);
  }
  return { opts, positional };
}

function usage() {
  console.log(`gread —— 只读 bare mirror 的代码读取工具

  gread --grep "关键字" [-C 5] [--repo r] [--env e] [--max 200]
  gread <repo> <path> [起行] [止行] [--env e]
  gread --glob "**/*Foo.java" [--repo r] [--env e]
  gread --tree <repo> [--path sub/dir] [--env e]
  gread --sha [--repo r]
  gread doctor

约定：<repo> 可写 allinone 或 allinone@test；不写 env 时优先 test 线（test / test21），
      JDK21 模块自动选 test21；证据直接抄输出前缀 repo@sha:path:行。`);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === "doctor") return cmdDoctor();

  const { opts, positional } = parse(argv);
  // 允许 --repo schsys@test 这种写法
  if (opts.repo && opts.repo.includes("@")) {
    const at = opts.repo.indexOf("@");
    opts.env = opts.env || opts.repo.slice(at + 1);
    opts.repo = opts.repo.slice(0, at);
  }
  if (opts.help) { usage(); return EXIT_OK; }
  if (opts.sha) return cmdSha(opts);
  if (opts.grep) return await cmdGrep(opts);
  if (opts.glob) return cmdGlob(opts);
  if (opts.tree) return cmdTree(opts, positional);
  if (positional.length >= 2) return cmdRead(positional, opts);
  usage();
  return EXIT_BAD;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((e) => {
    // 只留 git 最后一行 fatal，不要把整条命令糊给模型
    const stderr = e && typeof e === "object" && "stderr" in e && e.stderr
      ? Buffer.from(e.stderr).toString("utf8").trim()
      : "";
    const last = stderr.split("\n").map((s) => s.trim()).filter(Boolean).at(-1);
    const msg = last || (e instanceof Error ? e.message : String(e));
    console.error(`gread: ${msg}`);
    process.exitCode = EXIT_BAD;
  });
