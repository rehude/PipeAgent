import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Windows 上：consumer 进程是 detached + windowsHide 起的，自身没有控制台。
// 它派生 git / cmd / npx 这类控制台程序时若不带 windowsHide，Windows 会新分配一个
// 控制台，被默认终端（Windows Terminal）接管，于是每次调用都闪一次黑窗。
// 2026-12-02 因此连犯两次（mirror-sync 每 30 分钟闪 4 下、commit 一个任务闪 5~7 下），
// 这个测试用静态扫描兜住：生产代码里所有子进程调用点必须显式声明 windowsHide。

const ROOT = path.resolve(import.meta.dirname, "..");
const SCAN_DIRS = ["jobs", "src", "tools"];
const EXTS = new Set([".mjs", ".ts"]);

// 允许例外的调用点：
// - jobs/lib/usage.mjs：windowsHide 写在共享的 opts 里（下方会单独断言）
// - src/cli.ts 的 `pipeagent open --run`：故意继承终端、把 opencode TUI 交给用户（stdio: inherit）
const ALLOW = new Map([
  ["src/cli.ts", ["spawnSync(cmdText"]],
  ["jobs/lib/usage.mjs", ["opts, done"]],
]);

const CALL_RE = /\b(execFileSync|execSync|spawnSync|execFile|spawn)\s*\(/;
const WINDOW_LINES = 14;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, e.name);
    if (e.isDirectory()) walk(rel, out);
    else if (EXTS.has(path.extname(e.name))) out.push(rel);
  }
  return out;
}

test("所有子进程调用点都声明了 windowsHide（Windows 控制台闪窗）", () => {
  const offenders: string[] = [];

  for (const dir of SCAN_DIRS) {
    for (const rel of walk(dir)) {
      const lines = fs.readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/);
      const allowed = ALLOW.get(rel) ?? [];
      lines.forEach((line, i) => {
        if (line.includes("import ") || line.includes("require(")) return;
        if (!CALL_RE.test(line)) return;
        if (allowed.some((a) => line.includes(a))) return;
        const block = lines.slice(i, i + WINDOW_LINES).join("\n");
        if (!block.includes("windowsHide")) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
  }

  assert.deepEqual(offenders, [], `以下调用点缺少 windowsHide: true（会导致 Windows 闪黑窗）：\n${offenders.join("\n")}`);
});

test("jobs/lib/usage.mjs 的共享 opts 带 windowsHide", () => {
  const src = fs.readFileSync(path.join(ROOT, "jobs", "lib", "usage.mjs"), "utf8");
  const opts = src.slice(src.indexOf("const opts = {"), src.indexOf("const opts = {") + 400);
  assert.match(opts, /windowsHide:\s*true/);
});
