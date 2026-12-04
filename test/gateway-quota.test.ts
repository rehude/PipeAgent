import test from "node:test";
import assert from "node:assert/strict";
import { ChatQuota } from "../src/gateway/platforms/wecom/quota.ts";

test("令牌桶：普通 24 + 保留 6 分道，互不挤占", () => {
  let now = 0;
  const q = new ChatQuota({ perMinute: 30, reserve: 6, windowMs: 60_000, now: () => now });

  for (let i = 0; i < 24; i++) assert.equal(q.tryTake("c1", "normal"), 0, `第 ${i + 1} 条普通应放行`);
  const overflow = q.tryTake("c1", "normal");
  assert.ok(overflow > 0, "第 25 条普通应排队");

  for (let i = 0; i < 6; i++) assert.equal(q.tryTake("c1", "control"), 0, `第 ${i + 1} 条控制应放行`);
  assert.ok(q.tryTake("c1", "control") > 0, "第 7 条控制应排队");

  now = overflow;
  assert.equal(q.tryTake("c1", "normal"), 0, "窗口滑过后应重新放行");
});

test("限流按会话隔离：一个会话打满不影响另一个", () => {
  let now = 0;
  const q = new ChatQuota({ perMinute: 10, reserve: 2, windowMs: 1000, now: () => now });
  for (let i = 0; i < q.capacity("normal"); i++) q.tryTake("busy", "normal");
  assert.ok(q.tryTake("busy", "normal") > 0);
  assert.equal(q.tryTake("idle", "normal"), 0, "另一个会话不受影响");
});

test("acquire 排队而非丢弃：等到窗口再继续", async () => {
  const q = new ChatQuota({ perMinute: 2, reserve: 1, windowMs: 60 });
  assert.equal(q.tryTake("c", "normal"), 0);
  const t0 = Date.now();
  await q.acquire("c", "normal");
  assert.ok(Date.now() - t0 >= 40, "应当等过一个窗口再返回");
});
