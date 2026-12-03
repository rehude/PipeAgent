import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.ts";
import { DatabaseSync } from "node:sqlite";

function tmpDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-store-"));
  return path.join(dir, "pipeagent.db");
}

test("produce + dedupe：同键未结束只保留一条", () => {
  const s = new Store(tmpDb());
  const a = s.produce({ type: "analyze", payload: { bug: "1" }, dedupeKey: "analyze:1" });
  const b = s.produce({ type: "analyze", payload: { bug: "1" }, dedupeKey: "analyze:1" });
  assert.equal(a.deduped, false);
  assert.equal(b.deduped, true);
  assert.equal(a.task.id, b.task.id);
  assert.equal(s.list({ type: "analyze" }).length, 1);

  // 完成之后同键可以再产
  s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  s.complete(a.task.id, "w", { result: "ok", artifacts: [], sessionId: "" });
  const c = s.produce({ type: "analyze", payload: { bug: "1" }, dedupeKey: "analyze:1" });
  assert.equal(c.deduped, false);
  assert.notEqual(c.task.id, a.task.id);
  s.close();
});

test("认领互斥：两个连接并发认领不会拿到同一条", () => {
  const db = tmpDb();
  const init = new Store(db);
  init.produce({ type: "job", payload: { n: 1 } });
  init.produce({ type: "job", payload: { n: 2 } });
  init.close();

  const a = new Store(db);
  const b = new Store(db);
  const t1 = a.claim({ worker: "a", leaseSec: 60, retryGapMinutes: 0 });
  const t2 = b.claim({ worker: "b", leaseSec: 60, retryGapMinutes: 0 });
  const t3 = a.claim({ worker: "a", leaseSec: 60, retryGapMinutes: 0 });
  assert.ok(t1);
  assert.ok(t2);
  assert.notEqual(t1?.id, t2?.id);
  assert.equal(t3, null);
  a.close();
  b.close();
});

test("租约过期回收：未达上限退回队列，达上限进终态", () => {
  const s = new Store(tmpDb());
  const p = s.produce({ type: "job", payload: {}, maxAttempts: 2 });
  const first = s.claim({ worker: "w1", leaseSec: -5, retryGapMinutes: 0 });
  assert.equal(first?.id, p.task.id);
  assert.equal(first?.attempts, 1);

  const reaped = s.reapExpired(0);
  assert.equal(reaped.length, 1);
  assert.equal(reaped[0]?.status, "pending");

  const second = s.claim({ worker: "w2", leaseSec: -5, retryGapMinutes: 0 });
  assert.equal(second?.attempts, 2);
  const reaped2 = s.reapExpired(0);
  assert.equal(reaped2[0]?.status, "failed");

  const third = s.claim({ worker: "w3", leaseSec: 60, retryGapMinutes: 0 });
  assert.equal(third, null);
  const row = s.get(p.task.id);
  assert.equal(row?.status, "failed");
  assert.equal(row?.attempts, 2);
  s.close();
});

test("认领排除：excludeTypes 跳过串行类型", () => {
  const s = new Store(tmpDb());
  s.produce({ type: "aaa", payload: {} });
  s.produce({ type: "bbb", payload: {} });
  const onlyB = s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0, excludeTypes: ["aaa"] });
  assert.equal(onlyB?.type, "bbb");
  assert.equal(s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0, excludeTypes: ["aaa"] }), null);
  const rest = s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  assert.equal(rest?.type, "aaa");
  s.close();
});

test("按类型认领：--type 过滤不会认领到别的类型", () => {
  const s = new Store(tmpDb());
  const a = s.produce({ type: "aaa", payload: {} });
  const b = s.produce({ type: "bbb", payload: {} });

  const onlyB = s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0, types: ["bbb"] });
  assert.equal(onlyB?.id, b.task.id);
  const onlyA = s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0, types: ["bbb"] });
  assert.equal(onlyA, null);

  const rest = s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  assert.equal(rest?.id, a.task.id);
  s.close();
});

test("幂等 ever：已完成的任务也占键；换键可再产", () => {
  const s = new Store(tmpDb());
  const a = s.produce({ type: "analyze", payload: { id: "1" }, dedupeKey: "analyze:1:aaa", dedupeScope: "ever" });
  assert.equal(a.deduped, false);

  const pending = s.produce({ type: "analyze", payload: { id: "1" }, dedupeKey: "analyze:1:aaa", dedupeScope: "ever" });
  assert.equal(pending.deduped, true);

  const t = s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  assert.ok(t);
  s.complete(t.id, "w", { result: "ok", artifacts: [], sessionId: "" });

  const afterDone = s.produce({ type: "analyze", payload: { id: "1" }, dedupeKey: "analyze:1:aaa", dedupeScope: "ever" });
  assert.equal(afterDone.deduped, true, "已完成的任务仍占键");
  assert.equal(afterDone.task.id, a.task.id);

  const changed = s.produce({ type: "analyze", payload: { id: "1" }, dedupeKey: "analyze:1:bbb", dedupeScope: "ever" });
  assert.equal(changed.deduped, false, "指纹变了是新键");
  s.close();
});

test("ever：失败（未终态）也占键，巡检不会再产一条", () => {
  const s = new Store(tmpDb());
  const a = s.produce({
    type: "analyze", payload: { id: "1" }, dedupeKey: "analyze:1:x", dedupeScope: "ever", maxAttempts: 3,
  });
  const t = s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  assert.equal(t?.id, a.task.id);
  s.fail(a.task.id, "w", "boom");

  const b = s.produce({
    type: "analyze", payload: { id: "1" }, dedupeKey: "analyze:1:x", dedupeScope: "ever", maxAttempts: 3,
  });
  assert.equal(b.deduped, true, "非终态失败仍占键，不会被巡检重产");
  assert.equal(b.task.id, a.task.id);
  assert.equal(s.list({ type: "analyze" }).length, 1);
  s.close();
});

test("ever：人工取消也占键，不会被巡检复活", () => {
  const s = new Store(tmpDb());
  const a = s.produce({
    type: "analyze", payload: { id: "2" }, dedupeKey: "analyze:2:x", dedupeScope: "ever",
  });
  s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  s.cancel(a.task.id);

  const b = s.produce({
    type: "analyze", payload: { id: "2" }, dedupeKey: "analyze:2:x", dedupeScope: "ever",
  });
  assert.equal(b.deduped, true);
  assert.equal(b.task.id, a.task.id);
  assert.equal(s.get(a.task.id)?.status, "cancelled");
  s.close();
});

test("task_runs：每次执行一行，序号连续、金额与 token 可逐次收尾", () => {
  const s = new Store(tmpDb());
  const p = s.produce({ type: "job", payload: {} });
  const t1 = s.claim({ worker: "w1", leaseSec: 60, retryGapMinutes: 0 });
  assert.ok(t1);
  const r1 = s.startRun(t1, "w1");
  assert.equal(s.finishRun(r1, { status: "failed", error: "boom" }), true);
  assert.equal(s.finishRun(r1, { status: "done" }), false, "同一次执行不能二次收尾");
  s.fail(t1.id, "w1", "boom");

  const t2 = s.claim({ worker: "w2", leaseSec: 60, retryGapMinutes: 0 });
  assert.ok(t2);
  const r2 = s.startRun(t2, "w2");
  s.finishRun(r2, {
    status: "done",
    costUsd: 0.5,
    fxRate: 7.2,
    costCny: 3.6,
    tokens: { input: 10, output: 2, reasoning: 1, cacheRead: 100, cacheWrite: 0 },
    model: "deepseek/deepseek-flash",
    rootCause: "根因：测试",
  });
  s.complete(t2.id, "w2", { result: "ok", artifacts: [], sessionId: "" });

  const runs = s.runsOf(p.task.id);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map((r) => r.attempt), [1, 2]);
  assert.equal(runs[1]?.cost_usd, 0.5);
  assert.equal(runs[1]?.cost_cny, 3.6);
  assert.equal(runs[1]?.root_cause, "根因：测试");
  assert.equal(JSON.parse(runs[1]!.tokens_json).input, 10);
  s.close();
});

test("task_runs：取消与重新认领都会收掉遗留的 running 行", () => {
  const s = new Store(tmpDb());
  const p = s.produce({ type: "job", payload: {} });
  const t = s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  assert.ok(t);
  s.startRun(t, "w");
  s.cancel(t.id);
  let runs = s.runsOf(t.id);
  assert.equal(runs[0]?.status, "cancelled");

  // 重新认领前 startRun 会把上一个 running 收成 crashed
  const s2 = new Store(s.dbPath);
  const t2 = s2.produce({ type: "job", payload: {} });
  const c = s2.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  assert.ok(c);
  s2.startRun(c, "w");
  s2.fail(c.id, "w", "x");
  const c2 = s2.claim({ worker: "w2", leaseSec: 60, retryGapMinutes: 0 });
  assert.ok(c2);
  s2.startRun(c2, "w2");
  runs = s2.runsOf(t2.task.id);
  assert.equal(runs.length, 2);
  assert.equal(runs[0]?.status, "crashed");
  s2.close();
  s.close();
});

test("手动 retry：同键已有终态行时清空本行键再重跑", () => {
  const s = new Store(tmpDb());
  const a = s.produce({ type: "job", payload: {}, dedupeKey: "k1", dedupeScope: "ever" });
  const t = s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  assert.equal(t?.id, a.task.id);
  s.fail(a.task.id, "w", "boom");

  // 模拟迁移前遗留：同键的历史 done 行（dedupe_ever=0，不占唯一索引）
  const raw = new DatabaseSync(s.dbPath);
  raw.prepare(
    "INSERT INTO tasks (id, type, payload, dedupe_key, dedupe_ever, run_at, status, attempts, max_attempts, created_at, updated_at) VALUES (?, 'job', '{}', 'k1', 0, ?, 'done', 1, 3, ?, ?)",
  ).run("t_legacy_done", "2026-01-01 00:00:00", "2026-01-01 00:00:00", "2026-01-01 00:00:00");
  raw.close();

  const r = s.retry(a.task.id);
  assert.equal(r.ok, true);
  const row = s.get(a.task.id);
  assert.equal(row?.status, "pending");
  assert.equal(row?.dedupe_key, "");
  assert.match(s.eventsOf(a.task.id).map((e) => e.message).join("|"), /清空幂等键/);
  s.close();
});

test("迁移：v1 库（无 dedupe_ever）打开后补列并保留数据", () => {
  const path = tmpDb();
  const s = new Store(path);
  const p = s.produce({ type: "job", payload: { n: 1 } });
  s.close();

  // 退回 v1 结构
  const raw = new DatabaseSync(path);
  raw.exec("DROP INDEX IF EXISTS uq_dedupe_ever");
  raw.exec("ALTER TABLE tasks DROP COLUMN dedupe_ever");
  raw.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
  raw.close();

  const s2 = new Store(path);
  assert.equal(s2.getMeta("schema_version"), "3");
  assert.equal(s2.get(p.task.id)?.id, p.task.id, "数据保留");

  const check = new DatabaseSync(path, { readOnly: true });
  const cols = check.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  check.close();
  assert.ok(cols.some((c) => c.name === "dedupe_ever"), "列已补上");
  s2.close();
});

test("迁移：v2 库升级到 v3（终态占键索引 + 两张新表）", () => {
  const path = tmpDb();
  const s = new Store(path);
  const a = s.produce({ type: "job", payload: {}, dedupeKey: "k", dedupeScope: "ever" });
  s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  s.complete(a.task.id, "w", { result: "ok", artifacts: [], sessionId: "" });
  s.close();

  // 退回 v2：旧索引（不含 failed/cancelled）+ 删掉 v3 新表 + 版本号
  const raw = new DatabaseSync(path);
  raw.exec("DROP INDEX IF EXISTS uq_dedupe_ever");
  raw.exec(`
    CREATE UNIQUE INDEX uq_dedupe_ever ON tasks(type, dedupe_key)
      WHERE dedupe_ever = 1 AND dedupe_key <> '' AND status IN ('pending','running','done')
  `);
  raw.exec("DROP TABLE IF EXISTS task_runs");
  raw.exec("DROP TABLE IF EXISTS notifications");
  raw.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
  raw.close();

  const s2 = new Store(path);
  assert.equal(s2.getMeta("schema_version"), "3");
  const check = new DatabaseSync(path, { readOnly: true });
  const idx = check.prepare("SELECT sql FROM sqlite_master WHERE name='uq_dedupe_ever'").get() as { sql?: string };
  const tables = check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
  check.close();
  assert.match(idx.sql ?? "", /failed/);
  assert.match(idx.sql ?? "", /cancelled/);
  assert.ok(tables.some((t) => t.name === "task_runs"));
  assert.ok(tables.some((t) => t.name === "notifications"));
  assert.equal(s2.get(a.task.id)?.status, "done", "数据保留");
  s2.close();
});

test("重试间隔：失败后在间隔内不可认领", () => {
  const s = new Store(tmpDb());
  const p = s.produce({ type: "job", payload: {} });
  const t = s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  assert.ok(t);
  s.fail(p.task.id, "w", "boom");

  assert.equal(s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 15 }), null);
  const again = s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  assert.equal(again?.id, p.task.id);
  s.close();
});

test("取消：running 置 cancelled 后完成写入被拒", () => {
  const s = new Store(tmpDb());
  const p = s.produce({ type: "job", payload: {} });
  const t = s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  assert.ok(t);
  s.cancel(p.task.id);

  const ok = s.complete(p.task.id, "w", { result: "late", artifacts: [], sessionId: "" });
  assert.equal(ok, false);
  assert.equal(s.get(p.task.id)?.status, "cancelled");
  assert.equal(s.claim({ worker: "w2", leaseSec: 60, retryGapMinutes: 0 }), null);
  s.close();
});

test("限流：不计 attempts 且延迟后可再认领", () => {
  const s = new Store(tmpDb());
  const p = s.produce({ type: "job", payload: {} });
  s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  const ok = s.rateLimited(p.task.id, "w", "429 too many requests", 0);
  assert.equal(ok, true);
  const row = s.get(p.task.id);
  assert.equal(row?.status === "pending" || row?.status === "failed", true);
  assert.equal(row?.attempts, 0);
  s.close();
});

test("手动 retry：同键任务在队列里时拒绝", () => {
  const s = new Store(tmpDb());
  const a = s.produce({ type: "job", payload: {}, dedupeKey: "k1" });
  s.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 });
  s.complete(a.task.id, "w", { result: "", artifacts: [], sessionId: "" });
  const b = s.produce({ type: "job", payload: {}, dedupeKey: "k1" });
  assert.equal(b.deduped, false);

  const r = s.retry(a.task.id);
  assert.equal(r.ok, false);
  assert.match(r.reason, new RegExp(b.task.id));
  s.close();
});

test("claimById：按 id 认领 pending / failed，running 与终态不可抢", () => {
  const s = new Store(tmpDb());
  const a = s.produce({ type: "job", payload: { n: 1 } });
  const b = s.produce({ type: "job", payload: { n: 2 } });

  const claimed = s.claimById(a.task.id, { worker: "w1", leaseSec: 60 });
  assert.equal(claimed?.id, a.task.id);
  assert.equal(claimed?.attempts, 1);
  assert.equal(claimed?.status, "running");

  // 已被 w1 持有：另一个 worker 抢不到
  assert.equal(s.claimById(a.task.id, { worker: "w2", leaseSec: 60 }), null);

  // failed 可以按 id 直接重跑（人工 run）
  const claimedB = s.claim({ worker: "w1", leaseSec: 60, retryGapMinutes: 0 });
  assert.equal(claimedB?.id, b.task.id);
  s.fail(b.task.id, "w1", "炸了");
  const retry = s.claimById(b.task.id, { worker: "w2", leaseSec: 60 });
  assert.equal(retry?.id, b.task.id, "failed 可按 id 直接认领");
  assert.equal(retry?.attempts, 2);

  // running 不可抢；终态不可认领
  assert.equal(s.claimById(a.task.id, { worker: "w3", leaseSec: 60 }), null, "running 不可抢");
  s.complete(b.task.id, "w2", { result: "ok", artifacts: [], sessionId: "" });
  assert.equal(s.claimById(b.task.id, { worker: "w4", leaseSec: 60 }), null, "done 不可认领");
  s.cancel(a.task.id);
  assert.equal(s.claimById(a.task.id, { worker: "w5", leaseSec: 60 }), null, "cancelled 不可认领");
  s.close();
});
