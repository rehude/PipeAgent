import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { Logger } from "../src/log.ts";
import { Store } from "../src/store.ts";
import { runTaskOnce } from "../src/runner.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function setup(configBody: string, jobs: Record<string, string>): {
  configPath: string; workspace: string; data: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-runner-"));
  const workspace = path.join(root, "workspace");
  const data = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(root, "jobs"), { recursive: true });
  for (const [name, body] of Object.entries(jobs)) {
    fs.writeFileSync(path.join(root, "jobs", name), body, "utf8");
  }
  const configPath = path.join(root, "config.yaml");
  fs.writeFileSync(configPath, `
name: runner-test
workspace: ${workspace.replace(/\\/g, "/")}
data: ${data.replace(/\\/g, "/")}
${configBody}
`, "utf8");
  return { configPath, workspace, data };
}

const WRITE_JOB = `
import fs from "node:fs";
import path from "node:path";
export default async function w({ payload, workspace }) {
  const rel = "out/" + payload.n + ".md";
  fs.mkdirSync(path.join(workspace, "out"), { recursive: true });
  fs.writeFileSync(path.join(workspace, rel), "ok", "utf8");
  return { result: "写好了 " + rel, artifacts: [rel] };
}
`;

test("runTaskOnce：program 任务走同一条执行路径（落 run + 产物）", async () => {
  const env = setup(`
engine: { concurrency: 1, pollSeconds: 1, retryGapMinutes: 30 }
types:
  quick: { executor: program, entry: ./jobs/quick.mjs, timeoutSeconds: 10 }
`, { "quick.mjs": WRITE_JOB });

  const cfg = loadConfig(env.configPath);
  const log = new Logger(path.join(env.data, "logs"), { quiet: true });
  const store = new Store(cfg.dbPath);
  const produced = store.produce({ type: "quick", payload: { n: 1 } });
  const task = store.claimById(produced.task.id, { worker: "w1", leaseSec: 60 });
  assert.ok(task);

  const outcome = await runTaskOnce({
    cfg, store, log,
    runtime: async () => { throw new Error("program 任务不应调用 runtime"); },
  }, task);

  const after = store.get(task.id);
  assert.equal(outcome, "done");
  assert.equal(after?.status, "done");
  assert.match(after?.artifacts ?? "", /out\/1\.md/);
  const runs = store.runsOf(task.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.status, "done");
  store.close();
});

test("runTaskOnce：失败落 failed 且返回 failed；followUps 产下游并回调", async () => {
  const env = setup(`
engine: { concurrency: 1, pollSeconds: 1, retryGapMinutes: 30, maxAttempts: 1 }
types:
  up: { executor: program, entry: ./jobs/up.mjs, timeoutSeconds: 10, followUps: [child] }
  child: { executor: program, entry: ./jobs/child.mjs, timeoutSeconds: 10, dedupe: "child:{task_id}", dedupeScope: ever }
  boom: { executor: program, entry: ./jobs/boom.mjs, timeoutSeconds: 10 }
`, {
    "up.mjs": `export default async function up() { return { result: "ok" }; }\n`,
    "child.mjs": `export default async function child() { return { result: "ok" }; }\n`,
    "boom.mjs": `export default async function boom() { throw new Error("炸了"); }\n`,
  });

  const cfg = loadConfig(env.configPath);
  const log = new Logger(path.join(env.data, "logs"), { quiet: true });
  const store = new Store(cfg.dbPath);
  const rt = async () => { throw new Error("program 任务不应调用 runtime"); };

  let woken = 0;
  const up = store.produce({ type: "up", payload: {} });
  const upstream = store.claimById(up.task.id, { worker: "w1", leaseSec: 60 });
  assert.ok(upstream);
  const upOutcome = await runTaskOnce({ cfg, store, log, runtime: rt, onFollowUp: () => { woken++; } }, upstream);
  assert.equal(upOutcome, "done");
  assert.equal(store.children(up.task.id).length, 1, "应产出下游 child");
  assert.equal(woken, 1, "产下游后应通知调度层");

  const boom = store.produce({ type: "boom", payload: {} });
  const failedTask = store.claimById(boom.task.id, { worker: "w2", leaseSec: 60 });
  assert.ok(failedTask);
  const outcome = await runTaskOnce({ cfg, store, log, runtime: rt }, failedTask);
  assert.equal(outcome, "failed");
  assert.equal(store.get(boom.task.id)?.status, "failed");
  assert.match(store.get(boom.task.id)?.error ?? "", /炸了/);
  store.close();
});

test("runTaskOnce：done 时把根因落进 task_runs（回复优先，文档兜底，去前缀）", async () => {
  const DOC_JOB = `
import fs from "node:fs";
import path from "node:path";
export default async function w({ workspace }) {
  const rel = "docs/客户bug/1150784_x/原因分析文档.md";
  fs.mkdirSync(path.join(workspace, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(workspace, rel), "# t\\n\\n## 结论\\n\\n根因：缓存没清。\\n", "utf8");
  return { result: "文档已写好，详见产物。", artifacts: [rel] };
}
`;
  const env = setup(`
engine: { concurrency: 1, pollSeconds: 1, retryGapMinutes: 30 }
types:
  say: { executor: program, entry: ./jobs/say.mjs, timeoutSeconds: 10 }
  doc: { executor: program, entry: ./jobs/doc.mjs, timeoutSeconds: 10 }
`, {
    "say.mjs": `export default async function say() { return { result: "根因：缓存没清" }; }\n`,
    "doc.mjs": DOC_JOB,
  });

  const cfg = loadConfig(env.configPath);
  const log = new Logger(path.join(env.data, "logs"), { quiet: true });
  const store = new Store(cfg.dbPath);
  const rt = async () => { throw new Error("program 任务不应调用 runtime"); };

  const said = store.produce({ type: "say", payload: {} });
  const t1 = store.claimById(said.task.id, { worker: "w1", leaseSec: 60 });
  assert.ok(t1);
  assert.equal(await runTaskOnce({ cfg, store, log, runtime: rt }, t1), "done");
  assert.equal(store.runsOf(t1.id)[0]?.root_cause, "缓存没清", "去掉「根因：」前缀后入库");

  const doc = store.produce({ type: "doc", payload: {} });
  const t2 = store.claimById(doc.task.id, { worker: "w2", leaseSec: 60 });
  assert.ok(t2);
  assert.equal(await runTaskOnce({ cfg, store, log, runtime: rt }, t2), "done");
  assert.equal(store.runsOf(t2.id)[0]?.root_cause, "缓存没清。", "回复里没有就回读文档");
  store.close();
});

test("CLI run：consumer 没在跑也能直跑；同日重复调用幂等命中不重跑", () => {
  const env = setup(`
engine: { concurrency: 1, pollSeconds: 1, retryGapMinutes: 30 }
types:
  daily: { executor: program, entry: ./jobs/daily.mjs, timeoutSeconds: 10, dedupe: "daily:{n}", dedupeScope: ever }
`, { "daily.mjs": WRITE_JOB });

  const opts = { encoding: "utf8" as const, env: { ...process.env, NO_COLOR: "1" } };
  const first = execFileSync(process.execPath, ["--no-warnings", CLI, "run", "daily",
    "--payload", "n=1", "--config", env.configPath], opts);
  assert.match(first, /已生产/);
  assert.match(first, /→ done/);

  const cfg = loadConfig(env.configPath);
  let store = new Store(cfg.dbPath);
  const [task] = store.list({ type: "daily" });
  assert.equal(task?.status, "done");
  assert.equal(task?.attempts, 1);
  store.close();

  // 第二次：dedupe ever 命中，不重复执行
  const second = execFileSync(process.execPath, ["--no-warnings", CLI, "run", "daily",
    "--payload", "n=1", "--config", env.configPath], opts);
  assert.match(second, /幂等命中/);

  store = new Store(cfg.dbPath);
  const tasks = store.list({ type: "daily" });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.attempts, 1, "幂等命中不应重跑");
  store.close();
});
