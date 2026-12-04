import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleSessionCommand, prepareDir, SessionStore } from "../src/gateway/session.ts";
import { clampUtf8 } from "../src/gateway/text.ts";

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-gw-session-"));
}

test("会话隔离：不同 chatId 各自的目录互不影响", () => {
  const root = tmpRoot();
  const store = new SessionStore(root);
  const a = store.getOrCreate("u-a");
  const b = store.getOrCreate("group-b");

  const dirA = path.join(root, "a");
  const dirB = path.join(root, "b");
  const r1 = handleSessionCommand(store, a, `/new ${dirA}`);
  const r2 = handleSessionCommand(store, b, `/new ${dirB}`);
  assert.ok(r1.handled && r2.handled);
  assert.equal(a.dir, path.resolve(dirA));
  assert.equal(b.dir, path.resolve(dirB));

  assert.equal(handleSessionCommand(store, a, "/dir").handled, true);
  assert.equal(store.size(), 2);
  assert.equal(store.getOrCreate("u-a").dir, path.resolve(dirA), "再次取会话目录不变");
});

test("/new：目录不存在则创建，并回「已创建」；相对路径被拒绝", () => {
  const root = tmpRoot();
  const store = new SessionStore(root);
  const s = store.getOrCreate("u1");

  const rel = handleSessionCommand(store, s, "/new ./sub");
  assert.ok(rel.handled);
  assert.match(rel.text, /绝对路径/);
  assert.equal(s.dir, path.resolve(root), "相对路径不改目录");

  const target = path.join(root, "deep", "nested");
  const abs = handleSessionCommand(store, s, `/new ${target}`);
  assert.ok(abs.handled);
  assert.match(abs.text, /新建/);
  assert.ok(fs.existsSync(target), "目录被创建");
  assert.equal(s.dir, path.resolve(target));
});

test("/new 不带参数：回默认目录", () => {
  const root = tmpRoot();
  const store = new SessionStore(root);
  const s = store.getOrCreate("u1");
  store.reset("u1", path.join(root, "other"));

  const r = handleSessionCommand(store, s, "/new");
  assert.ok(r.handled);
  assert.equal(s.dir, path.resolve(root));
});

test("非命令文本不拦截；未知命令给提示", () => {
  const root = tmpRoot();
  const store = new SessionStore(root);
  const s = store.getOrCreate("u1");

  assert.equal(handleSessionCommand(store, s, "你好").handled, false);
  const unknown = handleSessionCommand(store, s, "/nope");
  assert.ok(unknown.handled);
  assert.match(unknown.text, /未知命令/);
});

test("prepareDir：返回是否新建，重复调用不报错", () => {
  const root = tmpRoot();
  const target = path.join(root, "x", "y");
  const first = prepareDir(target);
  assert.equal(first.created, true);
  const second = prepareDir(target);
  assert.equal(second.created, false);
});

test("clampUtf8：按字节截断且不破坏多字节字符", () => {
  const text = "汉".repeat(10); // 30 字节
  const out = clampUtf8(text, 20, "…");
  assert.ok(Buffer.byteLength(out, "utf8") <= 20);
  assert.ok(out.endsWith("…"));

  const short = "abc";
  assert.equal(clampUtf8(short, 20), short);
});
