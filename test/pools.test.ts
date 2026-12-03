import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runConsume } from "../src/consumer.ts";
import { Logger } from "../src/log.ts";
import { loadConfig, resolvePools } from "../src/config.ts";
import { Store, formatTime } from "../src/store.ts";

/** 建一个最小工程：workspace / jobs / config.yaml */
function setup(configBody: string, jobs: Record<string, string>): {
  configPath: string; workspace: string; data: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-pools-"));
  const workspace = path.join(root, "workspace");
  const data = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(root, "jobs"), { recursive: true });
  for (const [name, body] of Object.entries(jobs)) {
    fs.writeFileSync(path.join(root, "jobs", name), body, "utf8");
  }
  const configPath = path.join(root, "config.yaml");
  fs.writeFileSync(configPath, `
name: pools-test
workspace: ${workspace.replace(/\\/g, "/")}
data: ${data.replace(/\\/g, "/")}
${configBody}
`, "utf8");
  return { configPath, workspace, data };
}

const QUIET_JOB = `export default async function q() { await new Promise((r) => setTimeout(r, 10)); return { result: "ok" }; }\n`;
const SLOW_JOB = `export default async function s() { await new Promise((r) => setTimeout(r, 2000)); return { result: "ok" }; }\n`;
const BOOM_JOB = `export default async function b() { throw new Error("炸了"); }\n`;

function logOf(data: string): Logger {
  return new Logger(path.join(data, "logs"), { quiet: true });
}

/** 跑消费者，delayMs 后优雅停止（模拟 cronn 之外的父进程控制） */
async function consumeFor(configPath: string, data: string, delayMs: number): Promise<void> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), delayMs);
  try {
    await runConsume({ configPath, signal: ac.signal }, logOf(data));
  } finally {
    clearTimeout(timer);
  }
}

test("分组池：慢组占满时，快组仍能拿到槽位", async () => {
  const env = setup(`
engine:
  concurrency: 1
  pollSeconds: 30
  retryGapMinutes: 30
  pools: { slow: 1, fast: 1 }
types:
  slow: { executor: program, entry: ./jobs/slow.mjs, timeoutSeconds: 10, group: slow }
  fast: { executor: program, entry: ./jobs/fast.mjs, timeoutSeconds: 10, group: fast }
`, { "slow.mjs": SLOW_JOB, "fast.mjs": QUIET_JOB });

  const cfg = loadConfig(env.configPath);
  const producer = new Store(cfg.dbPath);
  const slow = producer.produce({ type: "slow", payload: {} });
  const fast = producer.produce({ type: "fast", payload: {} });
  producer.close();

  // 600ms 后停止：此时 slow 还没跑完；若两者共用一个槽位，fast 永远不会被认领
  await consumeFor(env.configPath, env.data, 600);

  const after = new Store(cfg.dbPath);
  assert.equal(after.get(fast.task.id)?.status, "done", "快组任务应在慢组占满时照样跑完");
  assert.equal(after.get(slow.task.id)?.status, "done", "停止时会等在跑的任务收尾");
  after.close();
});

test("完成即唤醒：pollSeconds=30，第 1 条完成后第 2 条不等轮询", async () => {
  const env = setup(`
engine:
  concurrency: 1
  pollSeconds: 30
  retryGapMinutes: 30
  pools: { main: 1 }
types:
  quick: { executor: program, entry: ./jobs/quick.mjs, timeoutSeconds: 10, group: main }
`, { "quick.mjs": QUIET_JOB });

  const cfg = loadConfig(env.configPath);
  const producer = new Store(cfg.dbPath);
  const a = producer.produce({ type: "quick", payload: { i: 1 } });
  const b = producer.produce({ type: "quick", payload: { i: 2 } });
  producer.close();

  await consumeFor(env.configPath, env.data, 800);

  const after = new Store(cfg.dbPath);
  assert.equal(after.get(a.task.id)?.status, "done");
  assert.equal(after.get(b.task.id)?.status, "done", "第 2 条应在第 1 条完成时立刻被认领，而不是等 30 秒");
  after.close();
});

test("到点唤醒：run_at 到点即认领，不等 pollSeconds", async () => {
  const env = setup(`
engine:
  concurrency: 1
  pollSeconds: 30
  retryGapMinutes: 30
  pools: { main: 1 }
types:
  quick: { executor: program, entry: ./jobs/quick.mjs, timeoutSeconds: 10, group: main }
`, { "quick.mjs": QUIET_JOB });

  const cfg = loadConfig(env.configPath);
  const at = formatTime(new Date(Date.now() + 1200));
  const producer = new Store(cfg.dbPath);
  const t = producer.produce({ type: "quick", payload: {}, runAt: at });
  producer.close();

  await consumeFor(env.configPath, env.data, 3000);

  const after = new Store(cfg.dbPath);
  assert.equal(after.get(t.task.id)?.status, "done", "应在 run_at 到点后被认领（而不是 30 秒后）");
  after.close();
});

test("单任务异常不打断循环：失败后仍继续跑下一条", async () => {
  const env = setup(`
engine:
  concurrency: 1
  pollSeconds: 30
  retryGapMinutes: 30
  maxAttempts: 1
  pools: { main: 1 }
types:
  boom: { executor: program, entry: ./jobs/boom.mjs, timeoutSeconds: 10, group: main }
  quick: { executor: program, entry: ./jobs/quick.mjs, timeoutSeconds: 10, group: main }
`, { "boom.mjs": BOOM_JOB, "quick.mjs": QUIET_JOB });

  const cfg = loadConfig(env.configPath);
  const producer = new Store(cfg.dbPath);
  const boom = producer.produce({ type: "boom", payload: {} });
  const quick = producer.produce({ type: "quick", payload: {} });
  producer.close();

  await consumeFor(env.configPath, env.data, 800);

  const after = new Store(cfg.dbPath);
  assert.equal(after.get(boom.task.id)?.status, "failed");
  assert.equal(after.get(quick.task.id)?.status, "done", "前一条失败后，后一条应被唤醒并跑完");
  after.close();
});

test("分组自检：自定义 group 没有对应池直接报错", () => {
  const env = setup(`
engine:
  concurrency: 1
  pollSeconds: 1
types:
  alert: { executor: program, entry: ./jobs/quick.mjs, timeoutSeconds: 10, group: alert }
`, { "quick.mjs": QUIET_JOB });

  assert.throws(() => loadConfig(env.configPath), /没有对应的 engine\.pools\.alert/);
});

test("池额度缺省：agent 取 concurrency，program 缺省 1", () => {
  const env = setup(`
engine:
  concurrency: 3
  pollSeconds: 1
types:
  quick: { executor: program, entry: ./jobs/quick.mjs, timeoutSeconds: 10 }
`, { "quick.mjs": QUIET_JOB });

  const pools = resolvePools(loadConfig(env.configPath));
  assert.equal(pools.agent, 3);
  assert.equal(pools.program, 1);
});
