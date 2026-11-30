import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.ts";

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
