import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionRuns } from "../src/gateway/runs.ts";
import { SessionStore } from "../src/gateway/session.ts";

const sleep = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

function session() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-runs-"));
  return new SessionStore(root).getOrCreate("u1");
}

test("同会话串行：B 在 A 完成后才跑；不同会话各自并行", async () => {
  const ac = new AbortController();
  const runs = new SessionRuns(ac.signal);
  const s = session();
  const order: string[] = [];
  const gate = deferred();

  const a = runs.run(s, async () => {
    order.push("a-start");
    await gate.promise;
    order.push("a-end");
  });
  assert.equal(a.queued, false);

  await sleep();
  const b = runs.run(s, async () => { order.push("b"); });
  assert.equal(b.queued, true);
  assert.equal(b.ahead, 1);

  const c = runs.run(s, async () => { order.push("c"); });
  assert.equal(c.ahead, 2);

  gate.resolve();
  await sleep(10);
  assert.deepEqual(order, ["a-start", "a-end", "b", "c"]);
});

test("/stop：中断当前、清空排队，下一条消息重新开始", async () => {
  const ac = new AbortController();
  const runs = new SessionRuns(ac.signal);
  const s = session();
  const order: string[] = [];
  let aborted = false;

  runs.run(s, async (signal) => {
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true });
    });
  });
  await sleep();

  runs.run(s, async () => { order.push("b"); });
  runs.run(s, async () => { order.push("c"); });
  const stopped = runs.stop(s);
  assert.equal(stopped.running, true);
  assert.equal(stopped.cleared, 2);

  await sleep();
  assert.equal(aborted, true);
  assert.equal(order.length, 0, "排队任务应被 generation 跳过");

  const d = runs.run(s, async () => { order.push("d"); });
  assert.equal(d.ahead, 0, "清队列后 pending 不能变成负数");
  await sleep();
  assert.deepEqual(order, ["d"]);
});

test("没有任务时 /stop：running=false、cleared=0", () => {
  const ac = new AbortController();
  const runs = new SessionRuns(ac.signal);
  const s = session();
  assert.deepEqual(runs.stop(s), { running: false, cleared: 0 });
});

test("全局 abort：新任务直接跳过，不执行", async () => {
  const ac = new AbortController();
  const runs = new SessionRuns(ac.signal);
  const s = session();
  const order: string[] = [];
  ac.abort();
  runs.run(s, async () => { order.push("x"); });
  await sleep();
  assert.deepEqual(order, []);
});
