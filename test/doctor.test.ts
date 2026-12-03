import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, type ResolvedConfig } from "../src/config.ts";
import { doctorChecks, type Check } from "../src/doctor.ts";

function makeCfg(opts: { required: string[]; cronnConfig?: string; extra?: string } = { required: [] }): ResolvedConfig {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-doc-"));
  const ws = path.join(root, "ws");
  fs.mkdirSync(path.join(root, "jobs"), { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(root, "jobs", "scan.mjs"), "export default () => 'ok'\n", "utf8");

  const cronnPath = opts.cronnConfig ?? "";
  const cfgPath = path.join(root, "config.yaml");
  fs.writeFileSync(cfgPath, `
name: t
workspace: ${ws.replace(/\\/g, "/")}
data: ${path.join(root, "data").replace(/\\/g, "/")}
types:
  scan: { executor: program, entry: ./jobs/scan.mjs }
  analyze: { executor: agent, prompt: ./prompts/missing.md }
  remind: { executor: program, entry: ./jobs/scan.mjs }
${cronnPath ? `cronn:\n  config: ${cronnPath.replace(/\\/g, "/")}\n` : ""}
required:
${opts.required.map((r) => `  - "${r}"`).join("\n")}
${opts.extra ?? ""}`, "utf8");
  return loadConfig(cfgPath);
}

function level(checks: Check[], title: string): string {
  return checks.find((c) => c.title.includes(title))?.level ?? "missing";
}

const NOW = new Date("2026-11-30T12:00:00");
const fresh = "2026-11-30 11:59:50";

test("doctor：consumer 心跳缺失 → fail", () => {
  const cfg = makeCfg({ required: ["consume"] });
  const checks = doctorChecks({
    cfg, consumer: null, consumerAlive: false, cronnText: null, cronnJobs: null,
    fileExists: () => true, now: NOW,
  });
  assert.equal(level(checks, "必选 consume"), "fail");
});

test("doctor：consumer 心跳过期 → fail；正常 → ok", () => {
  const cfg = makeCfg({ required: ["consume"] });
  const stale = doctorChecks({
    cfg, consumer: { pid: 1, at: "2026-11-30 11:50:00", pollSeconds: 5 }, consumerAlive: true,
    cronnText: null, cronnJobs: null, fileExists: () => true, now: NOW,
  });
  assert.equal(level(stale, "必选 consume"), "fail");

  const ok = doctorChecks({
    cfg, consumer: { pid: 1, at: fresh, pollSeconds: 5 }, consumerAlive: true,
    cronnText: null, cronnJobs: null, fileExists: () => true, now: NOW,
  });
  assert.equal(level(ok, "必选 consume"), "ok");
});

test("doctor：produce 定时在 cronn 里且启用 → ok；停用 → fail", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-cronn-"));
  const cronn = path.join(root, "crontab.yml");
  fs.writeFileSync(cronn, "jobs:\n  - name: s\n    spec: '*/5 * * * *'\n    command: 'pipeagent produce scan'\n", "utf8");
  const cfg = makeCfg({ required: ["produce scan"], cronnConfig: cronn });

  const base = {
    cfg, consumer: null, consumerAlive: false,
    cronnText: fs.readFileSync(cronn, "utf8"),
    fileExists: () => true, now: NOW,
  };
  assert.equal(level(doctorChecks({ ...base, cronnJobs: [{ command: "pipeagent produce scan", enabled: true }] }), "必选 produce scan"), "ok");
  assert.equal(level(doctorChecks({ ...base, cronnJobs: [{ command: "pipeagent produce scan", enabled: false }] }), "必选 produce scan"), "fail");
  assert.equal(level(doctorChecks({ ...base, cronnJobs: null }), "必选 produce scan"), "warn", "API 不可达只告警");
});

test("doctor：cronn 配置里没有这条定时 → fail", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-cronn2-"));
  const cronn = path.join(root, "crontab.yml");
  fs.writeFileSync(cronn, "jobs: []\n", "utf8");
  const cfg = makeCfg({ required: ["produce scan"], cronnConfig: cronn });
  const checks = doctorChecks({
    cfg, consumer: null, consumerAlive: false,
    cronnText: fs.readFileSync(cronn, "utf8"), cronnJobs: [],
    fileExists: () => true, now: NOW,
  });
  assert.equal(level(checks, "必选 produce scan"), "fail");
});

test("doctor：required 为空 → warn；入口文件缺失 → warn", () => {
  const cfg = makeCfg({ required: [] });
  const checks = doctorChecks({
    cfg, consumer: null, consumerAlive: false, cronnText: null, cronnJobs: null,
    fileExists: (abs) => !abs.endsWith("missing.md"), now: NOW,
  });
  assert.equal(level(checks, "必选项"), "warn");
  assert.equal(level(checks, "类型入口"), "warn");
});

test("doctor：通知事件被识别；注册了 remind 但事件未启用 → warn", () => {
  const ok = doctorChecks({
    cfg: makeCfg({ required: [] }), consumer: null, consumerAlive: false,
    cronnText: null, cronnJobs: null, fileExists: () => true, now: NOW,
  });
  assert.equal(level(ok, "通知事件"), "ok", "已识别事件要列出来");
  assert.equal(level(ok, "提醒可达性"), "missing", "默认配置下提醒可达，不该告警");

  const broken = doctorChecks({
    cfg: makeCfg({ required: [], extra: "notify:\n  events:\n    remind: { enabled: false }\n" }),
    consumer: null, consumerAlive: false, cronnText: null, cronnJobs: null,
    fileExists: () => true, now: NOW,
  });
  assert.equal(level(broken, "提醒可达性"), "warn");
});
