import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResolvedConfig } from "../src/config.ts";
import { defaultGatewayConfig } from "../src/gateway/config.ts";
import { runGateway } from "../src/gateway/index.ts";
import {
  lockFileFor,
  readGatewayState,
  runLifecycle,
  stateFileFor,
  stopFileFor,
  writeGatewayState,
} from "../src/gateway/lifecycle.ts";
import type { FakePlatform } from "../src/gateway/platforms/fake/index.ts";
import type { Platform } from "../src/gateway/platform.ts";
import { Logger } from "../src/log.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("waitFor 超时");
    await sleep(10);
  }
}

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-lifecycle-"));
}

function cfgFor(root: string): ResolvedConfig {
  const base = defaultGatewayConfig({ workspace: root, data: path.join(root, "data") });
  return {
    configPath: path.join(root, "config.yaml"),
    localPath: "",
    rootDir: root,
    workspace: root,
    data: path.join(root, "data"),
    logDir: path.join(root, "logs"),
    gateway: base,
  } as unknown as ResolvedConfig;
}

function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const orig = console.log;
  const origErr = console.error;
  console.log = () => {};
  console.error = () => {};
  return fn().finally(() => { console.log = orig; console.error = origErr; });
}

test("state 文件：写入 / 读回 / 缺字段容错", () => {
  const root = tmpRoot();
  const file = path.join(root, "state.json");
  writeGatewayState(file, {
    pid: 123, kind: "fake", mode: "background",
    startedAt: "2026-12-04T00:00:00.000Z", updatedAt: "2026-12-04T00:01:00.000Z",
    dir: "D:\\work", logFile: "D:\\logs\\a.log",
    received: 3, sent: 4, sessions: 2, running: 1, queued: 1,
  });
  const st = readGatewayState(file);
  assert.equal(st?.pid, 123);
  assert.equal(st?.mode, "background");
  assert.equal(st?.queued, 1);

  fs.writeFileSync(file, "{bad", "utf8");
  assert.equal(readGatewayState(file), null);
});

test("start / ensure 幂等：已有活实例直接返回 0，不再拉起", async () => {
  const root = tmpRoot();
  const cfg = cfgFor(root);
  const log = new Logger(cfg.logDir, { quiet: true });
  fs.mkdirSync(cfg.data, { recursive: true });
  fs.writeFileSync(lockFileFor(cfg, "fake"), JSON.stringify({
    pid: process.pid, kind: "fake", startedAt: "2026-12-04 12:00:00",
  }), "utf8");

  await quiet(async () => {
    assert.equal(await runLifecycle(cfg, "start", { platform: "fake", cliFile: "x" }, log), 0);
    assert.equal(await runLifecycle(cfg, "ensure", { platform: "fake", cliFile: "x" }, log), 0);
  });
});

test("status：活 pid running；死 pid 未运行；--json 可解析", async () => {
  const root = tmpRoot();
  const cfg = cfgFor(root);
  const log = new Logger(cfg.logDir, { quiet: true });
  fs.mkdirSync(cfg.data, { recursive: true });
  fs.writeFileSync(lockFileFor(cfg, "fake"), JSON.stringify({
    pid: process.pid, kind: "fake", startedAt: "2026-12-04 12:00:00",
  }), "utf8");
  writeGatewayState(stateFileFor(cfg, "fake"), {
    pid: process.pid, kind: "fake", mode: "foreground",
    startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    dir: path.join(root, "work"), logFile: path.join(cfg.logDir, "a.log"),
    received: 1, sent: 2, sessions: 1, running: 0, queued: 0,
  });

  await quiet(async () => {
    assert.equal(await runLifecycle(cfg, "status", { platform: "fake" }, log), 0);
    assert.equal(await runLifecycle(cfg, "status", { platform: "fake", json: true }, log), 0);

    fs.writeFileSync(lockFileFor(cfg, "fake"), JSON.stringify({
      pid: 999999, kind: "fake", startedAt: "2026-12-04 12:00:00",
    }), "utf8");
    assert.equal(await runLifecycle(cfg, "status", { platform: "fake" }, log), 1);
  });
});

test("stop：没有活实例时返回 0 并清理陈旧文件", async () => {
  const root = tmpRoot();
  const cfg = cfgFor(root);
  const log = new Logger(cfg.logDir, { quiet: true });
  fs.mkdirSync(cfg.data, { recursive: true });
  fs.writeFileSync(lockFileFor(cfg, "fake"), JSON.stringify({
    pid: 999999, kind: "fake", startedAt: "2026-12-04 12:00:00",
  }), "utf8");
  fs.writeFileSync(stopFileFor(cfg, "fake"), "{}", "utf8");

  await quiet(async () => {
    assert.equal(await runLifecycle(cfg, "stop", { platform: "fake" }, log), 0);
  });
  assert.equal(fs.existsSync(lockFileFor(cfg, "fake")), false);
  assert.equal(fs.existsSync(stopFileFor(cfg, "fake")), false);
});

test("完整后台生命周期：runGateway 写 state，stop 标记让进程优雅退出", async () => {
  const root = tmpRoot();
  const cfg = cfgFor(root);
  const log = new Logger(cfg.logDir, { quiet: true });
  let platform: FakePlatform | undefined;

  const codePromise = runGateway(cfg, {
    platform: "fake",
    dir: path.join(root, "work"),
    heartbeatMs: 10,
    onReady: (p: Platform) => { platform = p as FakePlatform; },
  }, log);

  await waitFor(() => platform !== undefined);
  const state = readGatewayState(stateFileFor(cfg, "fake"));
  assert.equal(state?.pid, process.pid);
  assert.equal(state?.mode, "foreground");
  assert.ok(state?.dir.endsWith("work"));

  // 直接写停止标记，验证 gateway 自己的轮询与 finally 清理
  fs.writeFileSync(stopFileFor(cfg, "fake"), "{}", "utf8");
  const code = await codePromise;
  assert.equal(code, 0);

  assert.equal(fs.existsSync(lockFileFor(cfg, "fake")), false);
  assert.equal(fs.existsSync(stateFileFor(cfg, "fake")), false);
  assert.equal(fs.existsSync(stopFileFor(cfg, "fake")), false);
});

test("stop：向活进程写停止标记并等它退出", async () => {
  const root = tmpRoot();
  const cfg = cfgFor(root);
  const log = new Logger(cfg.logDir, { quiet: true });
  fs.mkdirSync(cfg.data, { recursive: true });
  const stopFile = stopFileFor(cfg, "fake");
  const child = spawn(process.execPath, ["-e", `
    const fs = require("fs");
    setInterval(() => { if (fs.existsSync(${JSON.stringify(stopFile)})) process.exit(0); }, 20);
  `], { stdio: "ignore", windowsHide: true });
  try {
    fs.writeFileSync(lockFileFor(cfg, "fake"), JSON.stringify({
      pid: child.pid, kind: "fake", startedAt: "2026-12-04 12:00:00",
    }), "utf8");
    const code = await quiet(() => runLifecycle(cfg, "stop", { platform: "fake" }, log));
    assert.equal(code, 0);
    assert.equal(fs.existsSync(lockFileFor(cfg, "fake")), false);
    assert.equal(fs.existsSync(stopFile), false);
  } finally {
    try { child.kill(); } catch { /* already exited */ }
  }
});
