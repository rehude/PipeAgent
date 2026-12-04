import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireLock, isPidAlive, readLock, releaseLock } from "../src/gateway/lock.ts";

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-gw-lock-"));
}

test("加锁：首次成功，同一 bot 的第二个实例被拒并拿到占用者", () => {
  const file = path.join(tmpRoot(), "gateway-wecom.lock");
  const first = acquireLock(file, { pid: process.pid, kind: "wecom", botIdTail: "abcd", startedAt: "2026-12-04 15:00:00" });
  assert.equal(first.ok, true);

  // 模拟「另一个活着的进程」持有锁：用父进程 pid（一定活着）
  fs.writeFileSync(file, JSON.stringify({ pid: process.ppid, kind: "wecom", startedAt: "2026-12-04 15:01:00" }), "utf8");
  const second = acquireLock(file, { pid: process.pid, kind: "wecom", startedAt: "2026-12-04 15:02:00" });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.holder.pid, process.ppid);
});

test("陈旧锁：进程已不在，直接接管", () => {
  const file = path.join(tmpRoot(), "gateway-wecom.lock");
  fs.writeFileSync(file, JSON.stringify({ pid: 99999999, kind: "wecom", startedAt: "2026-12-04 15:00:00" }), "utf8");
  assert.equal(isPidAlive(99999999), false);
  const r = acquireLock(file, { pid: process.pid, kind: "wecom", startedAt: "2026-12-04 15:02:00" });
  assert.equal(r.ok, true);
  assert.equal(readLock(file)?.pid, process.pid);
});

test("释放：只删自己的锁，不动别人的", () => {
  const file = path.join(tmpRoot(), "gateway-wecom.lock");
  acquireLock(file, { pid: process.pid, kind: "wecom", startedAt: "t" });
  releaseLock(file);
  assert.equal(readLock(file), null, "自己的锁被删掉");

  fs.writeFileSync(file, JSON.stringify({ pid: process.ppid, kind: "wecom", startedAt: "t" }), "utf8");
  releaseLock(file);
  assert.ok(fs.existsSync(file), "别人的锁不能被删");
});
