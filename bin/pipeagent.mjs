#!/usr/bin/env node
/**
 * 跨平台入口：npm 的 bin 会在 Windows 生成 .cmd/.ps1 shim，在 macOS/Linux 建符号链接，
 * 都指向这个文件；仓库里不再放任何平台专属的启动脚本。
 *
 * 也可以直接运行：node bin/pipeagent.mjs <命令>
 */

// Node 24 的 node:sqlite 仍会打一条 ExperimentalWarning；只屏蔽这一条，其它警告照常输出。
const major = Number(process.versions.node.split(".")[0]);
if (!Number.isFinite(major) || major < 24) {
  console.error(`pipeagent 需要 Node >= 24（当前 ${process.version}）：升级 Node 后重试`);
  process.exit(1);
}

// 管道被下游提前关闭（如 `pipeagent list | head`）时安静退出，而不是抛 EPIPE
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (err) => {
    if (err && err.code === "EPIPE") process.exit(0);
  });
}

const originalEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...rest) => {
  const text = typeof warning === "string" ? warning : (warning && warning.message) || "";
  if (String(text).includes("SQLite is an experimental feature")) return;
  return originalEmitWarning(warning, ...rest);
};

await import("../src/cli.ts");
