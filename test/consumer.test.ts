import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runConsume } from "../src/consumer.ts";
import { Logger } from "../src/log.ts";
import { loadConfig } from "../src/config.ts";
import { Store } from "../src/store.ts";

function setup(): { root: string; configPath: string; workspace: string; data: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-e2e-"));
  const workspace = path.join(root, "workspace");
  const data = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(root, "jobs"), { recursive: true });

  fs.writeFileSync(path.join(root, "jobs", "scan.mjs"), `
export default async function scan({ payload, produce, log }) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  for (const item of items) {
    produce({ type: "analyze", payload: { bug: String(item) }, title: "分析 " + item, dedupe: "analyze:" + item });
  }
  log("产出 " + items.length + " 条");
  return { result: "scan 完成，产出 " + items.length };
}
`, "utf8");

  fs.writeFileSync(path.join(root, "jobs", "analyze.mjs"), `
import fs from "node:fs";
import path from "node:path";
export default async function analyze({ payload, workspace }) {
  const dir = path.join(workspace, "out");
  fs.mkdirSync(dir, { recursive: true });
  const rel = "out/" + payload.bug + ".md";
  fs.writeFileSync(path.join(workspace, rel), "# " + payload.bug + "\\n", "utf8");
  return { result: "已写 " + rel, artifacts: [rel] };
}
`, "utf8");

  const configPath = path.join(root, "config.yaml");
  fs.writeFileSync(configPath, `
name: pipeagent-test
workspace: ${workspace.replace(/\\/g, "/")}
data: ${data.replace(/\\/g, "/")}
engine:
  concurrency: 4
  pollSeconds: 1
  retryGapMinutes: 0
  maxAttempts: 3
  pools: { program: 4 }        # 本用例的 analyze 是 program 执行器，需要 2 条并行
types:
  scan:
    executor: program
    entry: ./jobs/scan.mjs
    timeoutSeconds: 30
  analyze:
    executor: program
    entry: ./jobs/analyze.mjs
    timeoutSeconds: 30
    requireArtifacts: true
`, "utf8");

  return { root, configPath, workspace, data };
}

test("端到端：scan 产出下游 analyze，两轮消费跑完", async () => {
  const env = setup();
  const cfg = loadConfig(env.configPath);
  const log = new Logger(path.join(env.data, "logs"), { quiet: true });

  const producer = new Store(cfg.dbPath);
  const scan = producer.produce({ type: "scan", payload: { items: ["1", "2"] } });
  producer.close();

  // 第一轮：只跑 scan（本轮只认领到 scan，它产出两条 analyze）
  const code1 = await runConsume({ configPath: env.configPath, once: true }, log);
  assert.equal(code1, 0);

  const mid = new Store(cfg.dbPath);
  assert.equal(mid.get(scan.task.id)?.status, "done");
  const pending = mid.list({ status: "pending", type: "analyze" });
  assert.equal(pending.length, 2);
  assert.ok(pending.every((t) => t.parent_id === scan.task.id));
  mid.close();

  // 第二轮：跑两条 analyze
  await runConsume({ configPath: env.configPath, once: true }, log);

  const end = new Store(cfg.dbPath);
  const analyzes = end.list({ type: "analyze" });
  assert.equal(analyzes.length, 2);
  assert.ok(analyzes.every((t) => t.status === "done"));
  for (const t of analyzes) {
    assert.match(t.artifacts, /out\/[12]\.md/);
  }
  assert.ok(fs.existsSync(path.join(env.workspace, "out", "1.md")));
  assert.ok(fs.existsSync(path.join(env.workspace, "out", "2.md")));
  end.close();
});

test("崩溃恢复：租约过期的 running 任务会被回收并重跑", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-e2e-recover-"));
  const workspace = path.join(root, "workspace");
  const data = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(root, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(root, "jobs", "ok.mjs"),
    `export default async function ok() { return { result: "done" }; }\n`, "utf8");
  const configPath = path.join(root, "config.yaml");
  fs.writeFileSync(configPath, `
name: t
workspace: ${workspace.replace(/\\/g, "/")}
data: ${data.replace(/\\/g, "/")}
engine: { pollSeconds: 1, retryGapMinutes: 0, leaseRecoverySeconds: 0, maxAttempts: 3 }
types:
  ok: { executor: program, entry: ./jobs/ok.mjs, timeoutSeconds: 10 }
`, "utf8");

  const cfg = loadConfig(configPath);
  const log = new Logger(path.join(data, "logs"), { quiet: true });
  const producer = new Store(cfg.dbPath);
  const t = producer.produce({ type: "ok", payload: {} });
  // 模拟：任务被认领后进程崩了，租约已过期
  producer.claim({ worker: "dead-worker", leaseSec: -5, retryGapMinutes: 0 });
  producer.close();

  await runConsume({ configPath, once: true }, log);

  const after = new Store(cfg.dbPath);
  const row = after.get(t.task.id);
  assert.equal(row?.status, "done");
  assert.equal(row?.attempts, 2);
  after.close();
});

test("requireArtifacts：没写文件就判失败", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "taskpipe-e2e-noart-"));
  const workspace = path.join(root, "workspace");
  const data = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(root, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(root, "jobs", "noop.mjs"),
    `export default async function noop() { return { result: "什么都没写" }; }\n`, "utf8");
  const configPath = path.join(root, "config.yaml");
  fs.writeFileSync(configPath, `
name: t
workspace: ${workspace.replace(/\\/g, "/")}
data: ${data.replace(/\\/g, "/")}
engine: { pollSeconds: 1, retryGapMinutes: 0, maxAttempts: 3 }
types:
  noop: { executor: program, entry: ./jobs/noop.mjs, timeoutSeconds: 10, requireArtifacts: true }
`, "utf8");

  const cfg = loadConfig(configPath);
  const log = new Logger(path.join(data, "logs"), { quiet: true });
  const producer = new Store(cfg.dbPath);
  const t = producer.produce({ type: "noop", payload: {} });
  producer.close();

  await runConsume({ configPath, once: true }, log);

  const after = new Store(cfg.dbPath);
  const row = after.get(t.task.id);
  assert.equal(row?.status, "failed");
  assert.match(row?.error ?? "", /没有产生任何产物/);
  after.close();
});

test("task_runs：program 任务每次执行一行，成本为 0", async () => {
  const env = setup();
  const cfg = loadConfig(env.configPath);
  const log = new Logger(path.join(env.data, "logs"), { quiet: true });

  const producer = new Store(cfg.dbPath);
  const p = producer.produce({ type: "scan", payload: { items: [] } });
  producer.close();

  await runConsume({ configPath: env.configPath, once: true }, log);

  const after = new Store(cfg.dbPath);
  const runs = after.runsOf(p.task.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.status, "done");
  assert.equal(runs[0]?.cost_usd, 0);
  assert.equal(runs[0]?.attempt, 1);
  after.close();
});

test("task_runs：执行失败也会落一条 failed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-e2e-runfail-"));
  const workspace = path.join(root, "workspace");
  const data = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(root, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(root, "jobs", "boom.mjs"),
    `export default async function boom() { throw new Error("炸了"); }\n`, "utf8");
  const configPath = path.join(root, "config.yaml");
  fs.writeFileSync(configPath, `
name: t
workspace: ${workspace.replace(/\\/g, "/")}
data: ${data.replace(/\\/g, "/")}
engine: { pollSeconds: 1, retryGapMinutes: 0, maxAttempts: 2 }
types:
  boom: { executor: program, entry: ./jobs/boom.mjs, timeoutSeconds: 10 }
`, "utf8");

  const cfg = loadConfig(configPath);
  const log = new Logger(path.join(data, "logs"), { quiet: true });
  const producer = new Store(cfg.dbPath);
  const t = producer.produce({ type: "boom", payload: {} });
  producer.close();

  await runConsume({ configPath, once: true }, log);

  const after = new Store(cfg.dbPath);
  const runs = after.runsOf(t.task.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.status, "failed");
  assert.match(runs[0]?.error ?? "", /炸了/);
  after.close();
});

test("followUps：成功后自动产下游任务（带 parent_id 与去重键）", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-e2e-follow-"));
  const workspace = path.join(root, "workspace");
  const data = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(root, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(root, "jobs", "up.mjs"),
    `export default async function up() { return { result: "ok" }; }\n`, "utf8");
  fs.writeFileSync(path.join(root, "jobs", "child.mjs"),
    `export default async function child() { return { result: "child ok" }; }\n`, "utf8");
  const configPath = path.join(root, "config.yaml");
  fs.writeFileSync(configPath, `
name: t
workspace: ${workspace.replace(/\\/g, "/")}
data: ${data.replace(/\\/g, "/")}
engine: { pollSeconds: 1, retryGapMinutes: 0, maxAttempts: 3 }
types:
  up: { executor: program, entry: ./jobs/up.mjs, timeoutSeconds: 10, followUps: [child] }
  child:
    executor: program
    entry: ./jobs/child.mjs
    timeoutSeconds: 10
    dedupe: "child:{task_id}"
    dedupeScope: ever
`, "utf8");

  const cfg = loadConfig(configPath);
  const log = new Logger(path.join(data, "logs"), { quiet: true });
  const producer = new Store(cfg.dbPath);
  const t = producer.produce({ type: "up", payload: {} });
  producer.close();

  await runConsume({ configPath, once: true }, log);

  const after = new Store(cfg.dbPath);
  const children = after.children(t.task.id);
  assert.equal(children.length, 1);
  assert.equal(children[0]?.type, "child");
  assert.equal(children[0]?.dedupe_key, `child:${t.task.id}`);
  after.close();
});

test("端到端：program 抛错 → failed，attempts 累加", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-e2e-err-"));
  const workspace = path.join(root, "workspace");
  const data = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(root, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(root, "jobs", "boom.mjs"),
    `export default async function boom() { throw new Error("炸了"); }\n`, "utf8");
  const configPath = path.join(root, "config.yaml");
  fs.writeFileSync(configPath, `
name: t
workspace: ${workspace.replace(/\\/g, "/")}
data: ${data.replace(/\\/g, "/")}
engine: { pollSeconds: 1, retryGapMinutes: 0, maxAttempts: 3 }
types:
  boom: { executor: program, entry: ./jobs/boom.mjs, timeoutSeconds: 10 }
`, "utf8");

  const cfg = loadConfig(configPath);
  const log = new Logger(path.join(data, "logs"), { quiet: true });
  const producer = new Store(cfg.dbPath);
  const t = producer.produce({ type: "boom", payload: {} });
  producer.close();

  await runConsume({ configPath, once: true }, log);

  const after = new Store(cfg.dbPath);
  const row = after.get(t.task.id);
  assert.equal(row?.status, "failed");
  assert.match(row?.error ?? "", /炸了/);
  assert.equal(row?.attempts, 1);
  after.close();
});
