import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deepMerge, loadConfig } from "../src/config.ts";

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-cfg-"));
}

const BASE = `
name: t
workspace: WS
data: DATA
engine:
  concurrency: 4
  pollSeconds: 5
types:
  scan:
    executor: program
    entry: ./jobs/scan.mjs
    timeoutSeconds: 60
  analyze:
    executor: agent
    prompt: ./prompts/a.md
    model: deepseek/a
`;

test("deepMerge：对象逐键合并，数组与标量直接覆盖", () => {
  assert.deepEqual(
    deepMerge({ a: { b: 1, c: 2 }, list: [1, 2] }, { a: { c: 3 }, list: [9] }),
    { a: { b: 1, c: 3 }, list: [9] },
  );
  assert.deepEqual(deepMerge({ a: 1 }, { a: 2 }), { a: 2 });
});

test("本机覆盖：只写要改的字段，其余继承公共配置", () => {
  const root = tmpRoot();
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const base = path.join(root, "config.yaml");
  const local = path.join(root, "config.local.yaml");
  const fill = (s: string): string => s.replace("WS", ws.replace(/\\/g, "/")).replace("DATA", path.join(root, "data").replace(/\\/g, "/"));

  fs.writeFileSync(base, fill(BASE), "utf8");
  fs.writeFileSync(local, `
engine:
  concurrency: 8
types:
  analyze:
    model: deepseek/b
  audit:
    executor: program
    entry: ./jobs/audit.mjs
`, "utf8");

  const cfg = loadConfig(base);
  assert.equal(cfg.localPath, local);
  assert.equal(cfg.engine.concurrency, 8, "引擎字段被覆盖");
  assert.equal(cfg.engine.pollSeconds, 5, "未写字段继承");
  assert.equal(cfg.types.analyze.model, "deepseek/b");
  assert.equal(cfg.types.analyze.prompt, "./prompts/a.md", "类型内未写字段继承");
  assert.equal(cfg.types.scan.timeoutSeconds, 60);
  assert.equal(cfg.types.audit?.entry, "./jobs/audit.mjs", "本机新增类型");
});

test("没有 config.local.yaml 时行为不变", () => {
  const root = tmpRoot();
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const base = path.join(root, "config.yaml");
  fs.writeFileSync(base, BASE.replace("WS", ws.replace(/\\/g, "/")).replace("DATA", path.join(root, "data").replace(/\\/g, "/")), "utf8");
  const cfg = loadConfig(base);
  assert.equal(cfg.localPath, "");
  assert.equal(cfg.engine.concurrency, 4);
});

test("notify.events：默认含 remind，配置里的非默认事件也会被解析", () => {
  const root = tmpRoot();
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const base = path.join(root, "config.yaml");
  fs.writeFileSync(base, (BASE + `
notify:
  events:
    remind: { enabled: true, types: [remind] }
    digest: { enabled: true, types: [digest] }
`).replace("WS", ws.replace(/\\/g, "/")).replace("DATA", path.join(root, "data").replace(/\\/g, "/")), "utf8");
  const cfg = loadConfig(base);
  assert.equal(cfg.notify.events.remind?.enabled, true, "remind 不再被白名单丢弃");
  assert.deepEqual(cfg.notify.events.remind?.types, ["remind"]);
  assert.deepEqual(cfg.notify.events.digest?.types, ["digest"], "未知事件按配置解析");
  assert.equal(cfg.notify.events.done?.enabled, true, "默认事件仍在");
});

test("rootCause：默认开启压缩，可按 rootCause.summarize 覆盖", () => {
  const root = tmpRoot();
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const fill = (s: string): string => s.replace("WS", ws.replace(/\\/g, "/")).replace("DATA", path.join(root, "data").replace(/\\/g, "/"));

  const plain = path.join(root, "config.yaml");
  fs.writeFileSync(plain, fill(BASE), "utf8");
  const def = loadConfig(plain);
  assert.equal(def.rootCause.enabled, true, "默认开（本地解析为主，超长才压缩）");
  assert.equal(def.rootCause.model, "qwen-flash");
  assert.equal(def.rootCause.keyEnv, "DASHSCOPE_API_KEY");
  assert.equal(def.rootCause.maxChars, 120);
  assert.match(def.rootCause.keyFile, /llm\.json$/, "key 文件路径已展开");

  const tuned = path.join(root, "config2.yaml");
  fs.writeFileSync(tuned, fill(BASE + `
rootCause:
  summarize:
    enabled: false
    model: my-flash
    maxChars: 60
`), "utf8");
  const cfg = loadConfig(tuned);
  assert.equal(cfg.rootCause.enabled, false);
  assert.equal(cfg.rootCause.model, "my-flash");
  assert.equal(cfg.rootCause.maxChars, 60);
  assert.equal(cfg.rootCause.timeoutMs, 15_000, "未写的字段沿用默认");
  assert.equal(cfg.rootCause.keyFile, def.rootCause.keyFile);
});

test("notify.docLink：默认 api，可改成 vscode / both / off", () => {
  const root = tmpRoot();
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const fill = (s: string): string => s.replace("WS", ws.replace(/\\/g, "/")).replace("DATA", path.join(root, "data").replace(/\\/g, "/"));

  const plain = path.join(root, "config.yaml");
  fs.writeFileSync(plain, fill(BASE), "utf8");
  assert.equal(loadConfig(plain).notify.docLink.mode, "api", "默认走本机 HTTP 查看器");
  assert.equal(loadConfig(plain).notify.docFile.enabled, false, "附件默认关，群里只发文字通知");
  assert.equal(loadConfig(plain).notify.docFile.format, "pdf");

  const tuned = path.join(root, "config2.yaml");
  fs.writeFileSync(tuned, fill(BASE + `
notify:
  docLink: { mode: vscode }
`), "utf8");
  assert.equal(loadConfig(tuned).notify.docLink.mode, "vscode");

  const bad = path.join(root, "config3.yaml");
  fs.writeFileSync(bad, fill(BASE + `
notify:
  docLink: { mode: 乱写 }
`), "utf8");
  assert.equal(loadConfig(bad).notify.docLink.mode, "api", "非法值退回默认");
});

test("required 只接受 consume / produce <type>", () => {
  const root = tmpRoot();
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const base = path.join(root, "config.yaml");
  fs.writeFileSync(base, (BASE + `required:\n  - "scan every 5m"\n`)
    .replace("WS", ws.replace(/\\/g, "/")).replace("DATA", path.join(root, "data").replace(/\\/g, "/")), "utf8");
  assert.throws(() => loadConfig(base), /required 只支持/);
});
