import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/**
 * 提交任务（09 方案 N10）：
 *  - 只提交本任务 artifacts 里、命中 commitPaths 的文件（禁止 git add -A）；
 *  - 幂等：提交信息带 analyze 任务 id，重新执行时用 git log --grep 判断已提交；
 *  - 只 commit，不 push；
 *  - 撞 index.lock / 暂存区有别人的改动 → 快速失败（rateLimited），交给引擎稍后重试。
 */

const toPosix = (p) => String(p).replace(/\\/g, "/").replace(/^\.\//, "");

function git(workspace, args) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: workspace,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // 必须加：提交任务同样由无控制台的 consumer 执行，不隐藏的话 Windows 会给每次
    // git 调用新分配控制台，一个 commit 任务要连调 5~7 次 git，会连闪好几次黑窗
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" },
  }).trim();
}

function lines(text) {
  return String(text || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

export default async function commit({ payload, workspace, typeConfig, log }) {
  const analyzeId = String(payload.analyze_task_id ?? payload.parent_task_id ?? "");
  if (!analyzeId) return { result: "没有 analyze_task_id，跳过" };

  const allowed = (typeConfig.commitPaths?.length ? typeConfig.commitPaths : ["docs/"])
    .map((p) => toPosix(p).replace(/\/+$/, ""));
  const insideAllowed = (rel) => allowed.some((root) => rel === root || rel.startsWith(`${root}/`));

  const artifacts = Array.isArray(payload.artifacts) ? payload.artifacts.map(toPosix) : [];
  const files = [...new Set(artifacts)]
    .filter((rel) => insideAllowed(rel))
    .filter((rel) => {
      try { return fs.statSync(path.join(workspace, rel)).isFile(); } catch { return false; }
    });

  const outOfScope = artifacts.filter((rel) => !insideAllowed(rel));
  if (outOfScope.length > 0) log(`越界产物已忽略：${outOfScope.slice(0, 5).join(", ")}`);
  if (files.length === 0) return { result: "无变更，跳过（没有命中 commitPaths 的本任务产物）" };

  // 幂等：同一个 analyze 已经提交过就直接返回
  try {
    const sha = git(workspace, ["log", "-1", "--format=%H", "--grep", analyzeId]);
    if (sha) return { result: `已提交过：${sha}（${analyzeId}）`, artifacts: [] };
  } catch { /* 空仓库/无匹配 */ }

  // 暂存区已有别人的改动时不动：交给人先处理，避免把无关文件带进本次 commit
  const preStaged = lines(git(workspace, ["diff", "--cached", "--name-only"]));
  if (preStaged.length > 0) {
    return { result: "暂存区已有未提交内容，跳过（请人工先处理）", rateLimited: true };
  }

  try {
    git(workspace, ["add", "--", ...files]);
  } catch (e) {
    const msg = String(e?.stderr ?? e?.message ?? e);
    if (/index\.lock/i.test(msg)) return { result: "git index.lock 被占用，稍后重试", rateLimited: true };
    throw new Error(`git add 失败：${msg.slice(0, 300)}`);
  }

  const staged = lines(git(workspace, ["diff", "--cached", "--name-only"]));
  if (staged.length === 0) return { result: "无变更，跳过（文件内容与已提交一致）" };

  const short = String(payload.bug_id ?? "").slice(-7) || "docs";
  const message = `${short} docs: 缺陷分析（${analyzeId}）`;
  try {
    git(workspace, ["commit", "-m", message]);
  } catch (e) {
    const msg = String(e?.stderr ?? e?.message ?? e);
    if (/index\.lock/i.test(msg)) return { result: "git index.lock 被占用，稍后重试", rateLimited: true };
    throw new Error(`git commit 失败：${msg.slice(0, 500)}`);
  }

  const sha = git(workspace, ["rev-parse", "HEAD"]);
  const committed = lines(git(workspace, ["show", "--name-only", "--format=", "HEAD"])).map(toPosix);
  const expected = [...staged].sort();
  const actual = [...committed].sort();
  if (expected.join("|") !== actual.join("|")) {
    throw new Error(`提交复核不一致：期望 ${expected.join(",")}，实际 ${actual.join(",")}`);
  }

  log(`已提交 ${sha}：${files.length} 个文件`);
  return { result: `已提交 ${sha}，${files.length} 个文件`, artifacts: [] };
}
