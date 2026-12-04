import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BindingStore, bindingKey } from "../src/gateway/bindings.ts";
import { Logger } from "../src/log.ts";

function tmp(prefix = "pipeagent-bind-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { root, log: new Logger(path.join(root, "logs"), { quiet: true }) };
}

function key(over: object = {}) {
  return bindingKey({
    platform: "wecom", chatId: "chat1", chatType: "group", userId: "u1",
    text: "", receivedAt: "", raw: {}, ...over,
  });
}

test("bindingKey：平台 + 会话 + 话题，单聊与群聊隔离", () => {
  assert.equal(key(), "wecom:chat1");
  assert.equal(key({ threadId: "t1" }), "wecom:chat1:t1");
  assert.equal(key({ platform: "fake" }), "fake:chat1");
});

test("set / get / delete 持久化，重建实例能读回", () => {
  const { root, log } = tmp();
  const file = path.join(root, "bindings.json");
  const a = new BindingStore(file, log);
  a.set("wecom:chat1", { sessionId: "ses_1", dir: "D:\\work", updatedAt: "t", title: "企微 u1" });
  assert.equal(a.size(), 1);

  const b = new BindingStore(file, log);
  assert.deepEqual(b.get("wecom:chat1"), { sessionId: "ses_1", dir: "D:\\work", updatedAt: "t", title: "企微 u1" });

  b.delete("wecom:chat1");
  const c = new BindingStore(file, log);
  assert.equal(c.get("wecom:chat1"), undefined);
});

test("文件损坏 / 形状不对：按空表继续，不抛错", () => {
  const { root, log } = tmp();
  const file = path.join(root, "bindings.json");
  fs.writeFileSync(file, "{not json", "utf8");
  assert.equal(new BindingStore(file, log).size(), 0);

  fs.writeFileSync(file, JSON.stringify({ a: { sessionId: "" }, b: { sessionId: "s", dir: "D:\\x" } }), "utf8");
  const store = new BindingStore(file, log);
  assert.equal(store.size(), 1);
  assert.equal(store.get("b")?.sessionId, "s");
});

test("写失败不抛错（父路径不可写时继续对话）", () => {
  const { root, log } = tmp();
  const file = path.join(root, "no-such-dir-as-file", "bindings.json");
  fs.writeFileSync(path.dirname(file), "i am a file", "utf8");
  const store = new BindingStore(file, log);
  assert.doesNotThrow(() => store.set("k", { sessionId: "s", dir: "D:\\x", updatedAt: "", title: "" }));
});
