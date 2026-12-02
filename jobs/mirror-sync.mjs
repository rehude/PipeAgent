import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/**
 * 镜像同步：把只读 bare mirror 拉新，供 gread 读代码。
 * mirror 由 bugbot 时代播种（origin 已指向真实远端），这里只做 fetch --prune。
 * 不做 pin：gread 直接解析 mirror 的当前 ref。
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

  const parts = [`镜像同步：成功 ${ok}/${repos.length}`];
  if (missing.length) parts.push(`缺镜像 ${missing.join(",")}`);
  if (failed.length) parts.push(`失败 ${failed.join("；")}`);
  return { result: parts.join("；").slice(0, 1000), retryable: failed.length > 0 };
}
