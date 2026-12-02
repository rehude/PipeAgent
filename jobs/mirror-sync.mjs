import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/**
 * 镜像同步：把只读 bare mirror 拉新，供 gread 读代码。
 * 同时生成 code-map 用的仓清单（repos.mirror.json：name + mirror + branches），
 * 路径固定为镜像目录的上一级，与旧的 %LOCALAPPDATA%/tapd-bug-bot/ 一致。
 * 不做 pin：gread / code-map 都直接解析 mirror 的当前 ref。
 */
export default async function mirrorSync({ code, log }) {
  let repos = [];
  try {
    repos = (JSON.parse(fs.readFileSync(code.repos, "utf8")).repos ?? []);
  } catch (e) {
    throw new Error(`读不到仓清单 ${code.repos}：${e instanceof Error ? e.message : String(e)}`);
  }

  let ok = 0;
  const missing = [];
  const failed = [];

  for (const r of repos) {
    if (!r?.name) continue;
    const mirror = r.mirror || path.join(code.mirrors, `${r.name}.git`);
    if (!fs.existsSync(mirror)) {
      missing.push(r.name);
      continue;
    }
    const t0 = Date.now();
    try {
      execFileSync("git", ["-C", mirror, "fetch", "--prune", "origin"], {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 300_000,
        // 必须加：本任务由无控制台的 consumer 进程执行，不隐藏的话 Windows 会给 git
        // 新分配一个控制台，经 Windows Terminal 接管后每 30 分钟闪 4 次黑窗（每个仓一次）
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" },
      });
      ok++;
      log(`${r.name} 已更新（${Math.round((Date.now() - t0) / 1000)}s）`);
    } catch (e) {
      const err = e && typeof e === "object" && "stderr" in e ? String(e.stderr) : String(e?.message ?? e);
      failed.push(`${r.name}: ${err.replace(/\s+/g, " ").slice(0, 160)}`);
      log(`${r.name} 失败：${err.replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }

  // 给 code-map 生成仓清单（与旧 bugbot 的 repos.mirror.json 同路径、同结构）
  const manifest = writeMirrorManifest(code, repos, log);

  const parts = [`镜像同步：成功 ${ok}/${repos.length}`];
  if (missing.length) parts.push(`缺镜像 ${missing.join(",")}`);
  if (failed.length) parts.push(`失败 ${failed.join("；")}`);
  if (manifest.written) parts.push(`清单 ${manifest.count} 仓`);
  if (manifest.error) parts.push(`清单失败：${manifest.error}`);
  return { result: parts.join("；").slice(0, 1000), retryable: failed.length > 0 };
}

function writeMirrorManifest(code, repos, log) {
  const target = path.join(path.dirname(code.mirrors), "repos.mirror.json");
  const out = [];
  for (const r of repos) {
    if (!r?.name) continue;
    const mirror = r.mirror || path.join(code.mirrors, `${r.name}.git`);
    if (!fs.existsSync(mirror)) continue;
    const branches = {};
    for (const [env, branch] of Object.entries(r.branches ?? {})) {
      try {
        execFileSync("git", ["-C", mirror, "rev-parse", "--verify", `refs/heads/${branch}`], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        });
        branches[env] = branch;
      } catch {
        // 镜像里没有这个分支就跳过，不写进清单（否则 code-map 解析 sha 会失败）
      }
    }
    if (Object.keys(branches).length === 0) continue;
    out.push({ name: r.name, mirror: mirror.replace(/\\/g, "/"), branches });
  }

  if (out.length === 0) return { written: false, count: 0 };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      generated_at: new Date().toISOString(),
      source: "pipeagent mirror-sync",
      repos: out,
    }, null, 2), "utf8");
    fs.renameSync(tmp, target);
    log(`仓清单已更新：${target}（${out.length} 仓）`);
    return { written: true, count: out.length };
  } catch (e) {
    return { written: false, count: 0, error: e instanceof Error ? e.message : String(e) };
  }
}
