import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.ts";
import { resolveFx } from "../src/fx.ts";

function tmpDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-fx-"));
  return path.join(dir, "pipeagent.db");
}

function nowText(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

test("汇率：12h 内的缓存直接复用，不发网络请求", async () => {
  const s = new Store(tmpDb());
  s.setMeta("fx_usd_cny", JSON.stringify({ rate: 7.11, at: nowText() }));
  const fx = await resolveFx(s);
  assert.equal(fx.rate, 7.11);
  assert.equal(fx.source, "缓存");
  s.close();
});

test("汇率：缓存过期且取不到实时 → 退回缓存", async () => {
  const s = new Store(tmpDb());
  const old = new Date(Date.now() - 24 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  const at = `${old.getFullYear()}-${p(old.getMonth() + 1)}-${p(old.getDate())} ${p(old.getHours())}:${p(old.getMinutes())}:${p(old.getSeconds())}`;
  s.setMeta("fx_usd_cny", JSON.stringify({ rate: 6.9, at }));

  const orig = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("offline"); }) as typeof fetch;
  try {
    const fx = await resolveFx(s);
    assert.equal(fx.rate, 6.9);
    assert.equal(fx.source, "缓存");
  } finally {
    globalThis.fetch = orig;
    s.close();
  }
});

test("汇率：无缓存且取不到实时 → 兜底 7.2", async () => {
  const s = new Store(tmpDb());
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("offline"); }) as typeof fetch;
  try {
    const fx = await resolveFx(s);
    assert.equal(fx.rate, 7.2);
    assert.equal(fx.source, "兜底");
  } finally {
    globalThis.fetch = orig;
    s.close();
  }
});
