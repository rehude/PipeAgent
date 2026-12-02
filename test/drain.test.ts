import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-expect-error 通知任务是 .mjs，没有类型声明
import notifyDrain from "../jobs/notify-drain.mjs";
import { Store, type TaskRow } from "../src/store.ts";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-drain-"));
  const data = path.join(root, "data");
  fs.mkdirSync(data, { recursive: true });
  const store = new Store(path.join(data, "pipeagent.db"));
  return { root, data, store };
}

function notifyOf(over: Record<string, unknown> = {}) {
  return {
    enabled: true,
    events: {
      done: { enabled: true, types: ["analyze"] },
      failedFirst: { enabled: true, types: ["*"] },
      failedFinal: { enabled: true, types: ["*"] },
      report: { enabled: true, types: ["report"] },
    },
    channels: ["console"],
    wecom: { keyFile: "", mention: [] },
    console: { enabled: true },
    policy: { sameBugPerDay: false, windowHours: 48, mergeCommitIntoDone: true, mergeWindowMinutes: 15 },
    ...over,
  };
}

function doneAnalyze(store: Store, bugId = "1150784"): TaskRow {
  const p = store.produce({ type: "analyze", payload: { id: bugId }, dedupeKey: `analyze:${bugId}` });
  const t = store.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 })!;
  assert.equal(t.id, p.task.id);
  const run = store.startRun(t, "w");
  store.finishRun(run, {
    status: "done",
    costUsd: 0.1,
    fxRate: 7.2,
    costCny: 0.72,
    tokens: { input: 10, output: 5, reasoning: 1, cacheRead: 0, cacheWrite: 0 },
    model: "deepseek/deepseek-flash",
    rootCause: "根因：缓存没清",
  });
  assert.equal(store.complete(t.id, "w", { result: "根因：缓存没清", artifacts: ["docs/客户bug/1150784_x/原因分析文档.md"], sessionId: "" }), true);
  return store.get(t.id)!;
}

function failedTask(store: Store, opts: { bugId?: string; max?: number; attempts?: number } = {}): TaskRow {
  const bugId = opts.bugId ?? "1150784";
  const max = opts.max ?? 2;
  const p = store.produce({ type: "analyze", payload: { id: bugId }, dedupeKey: `analyze:${bugId}:x`, maxAttempts: max });
  let t: TaskRow | null = null;
  for (let i = 0; i < (opts.attempts ?? 1); i++) {
    t = store.claim({ worker: `w${i}`, leaseSec: 60, retryGapMinutes: 0 });
    assert.ok(t);
    const run = store.startRun(t, t.worker);
    store.finishRun(run, { status: "failed", error: "炸了" });
    store.fail(t.id, t.worker, "炸了");
  }
  return store.get(p.task.id)!;
}

test("notify-drain：完成 → 一条 done，重复跑不重发", async () => {
  const { data, store } = setup();
  const task = doneAnalyze(store);
  store.close();

  const logs: string[] = [];
  const log = (m: string): number => logs.push(m);
  const notify = notifyOf();
  const r1 = await notifyDrain({ data, notify, log });
  assert.match(r1.result, /发出 1 条/);
  assert.match(logs.join("\n"), /根因：缓存没清/);
  assert.match(logs.join("\n"), /原因分析文档\.md/);

  const db = new (await import("node:sqlite")).DatabaseSync(path.join(data, "pipeagent.db"));
  const rows = db.prepare("SELECT status, count(*) n FROM notifications WHERE task_id=? GROUP BY status").all(task.id);
  db.close();
  assert.deepEqual(rows.map((r) => ({ status: r.status, n: r.n })), [{ status: "sent", n: 1 }]);

  const r2 = await notifyDrain({ data, notify, log });
  assert.match(r2.result, /发出 0 条/);
  assert.match(r2.result, /失败 0 条/);
});

test("notify-drain：首次失败推 failed_first，中间重试不推", async () => {
  const { data, store } = setup();
  failedTask(store, { max: 3, attempts: 1 });
  store.close();

  const logs: string[] = [];
  const notify = notifyOf();
  const r = await notifyDrain({ data, notify, log: (m: string) => { logs.push(m); } });
  assert.match(r.result, /发出 1 条/);
  assert.match(logs.join("\n"), /将自动重试/);

  // 再跑一轮，不应重复
  const r2 = await notifyDrain({ data, notify, log: (m: string) => { logs.push(m); } });
  assert.match(r2.result, /发出 0 条/);
});

test("notify-drain：同一缺陷同一天只提醒一次（sameBugPerDay）", async () => {
  const { data, store } = setup();
  failedTask(store, { bugId: "1150784", max: 3, attempts: 1 });
  // 第二条同缺陷任务（换个去重键）
  const p = store.produce({ type: "analyze", payload: { id: "1150784" }, dedupeKey: "analyze:1150784:y2", maxAttempts: 3 });
  const t = store.claim({ worker: "w9", leaseSec: 60, retryGapMinutes: 0 })!;
  const run = store.startRun(t, "w9");
  store.finishRun(run, { status: "failed", error: "又炸了" });
  store.fail(t.id, "w9", "又炸了");
  store.close();

  const logs: string[] = [];
  const notify = notifyOf({ policy: { sameBugPerDay: true, windowHours: 48, mergeCommitIntoDone: true, mergeWindowMinutes: 15 } });
  const r = await notifyDrain({ data, notify, log: (m: string) => { logs.push(m); } });
  assert.match(r.result, /发出 1 条/);
  assert.match(r.result, /抑制 1 条/);
  void p;
});

test("notify-drain：大量 scan 不挤占 analyze 的通知名额", async () => {
  const { data, store } = setup();
  for (let i = 0; i < 60; i++) {
    const p = store.produce({ type: "scan", payload: { i } });
    const t = store.claim({ worker: `w${i}`, leaseSec: 60, retryGapMinutes: 0 })!;
    store.complete(t.id, t.worker, { result: "ok", artifacts: [], sessionId: "" });
    void p;
  }
  doneAnalyze(store);
  store.close();

  const logs: string[] = [];
  const r = await notifyDrain({ data, notify: notifyOf(), log: (m: string) => { logs.push(m); } });
  assert.match(r.result, /发出 1 条/);
  assert.match(logs.join("\n"), /根因：缓存没清/);
});

test("notify-drain：陈旧 sending 会被重入并补发", async () => {
  const { data, store } = setup();
  const task = doneAnalyze(store);
  // 手工造一条 10 分钟前卡在 sending 的行
  const raw = new (await import("node:sqlite")).DatabaseSync(path.join(data, "pipeagent.db"));
  const old = new Date(Date.now() - 10 * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const at = `${old.getFullYear()}-${pad(old.getMonth() + 1)}-${pad(old.getDate())} ${pad(old.getHours())}:${pad(old.getMinutes())}:${pad(old.getSeconds())}`;
  raw.prepare(`
    INSERT INTO notifications(task_id, bug_id, event, channel, status, attempts, created_at)
    VALUES (?, '1150784', 'done', 'console', 'sending', 1, ?)
  `).run(task.id, at);
  raw.close();
  store.close();

  const logs: string[] = [];
  const r = await notifyDrain({ data, notify: notifyOf(), log: (m: string) => { logs.push(m); } });
  assert.match(r.result, /发出 1 条/);

  const check = new (await import("node:sqlite")).DatabaseSync(path.join(data, "pipeagent.db"));
  const row = check.prepare("SELECT status, attempts FROM notifications WHERE task_id=? AND event='done'").get(task.id) as { status: string; attempts: number };
  check.close();
  assert.equal(row.status, "sent");
  assert.equal(row.attempts, 2);
});
