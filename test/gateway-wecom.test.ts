import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultGatewayConfig } from "../src/gateway/config.ts";
import { createWecomPlatform, stripGroupMention } from "../src/gateway/platforms/wecom/index.ts";
import type { WecomConn, WecomHandlers } from "../src/gateway/platforms/wecom/conn.ts";
import type { InboundMessage } from "../src/gateway/types.ts";
import { Logger } from "../src/log.ts";

class FakeConn implements WecomConn {
  async connect(): Promise<void> {}
  async close(): Promise<void> {}
  async replyStream(): Promise<void> {}
  async replyWelcome(): Promise<void> {}
  async sendMarkdown(): Promise<void> {}
  generateReqId(): string { return "req-fixed"; }
}

function frame(text: string, chattype: "single" | "group", chatid?: string) {
  return {
    body: {
      chatid,
      chattype,
      from: { userid: "u1" },
      msgtype: "text",
      text: { content: text },
    },
  };
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-wecom-"));
  const log = new Logger(path.join(root, "logs"), { quiet: true });
  const config = defaultGatewayConfig({ workspace: root, data: path.join(root, "data") });
  let handlers: WecomHandlers | undefined;
  const platform = createWecomPlatform({ log, config }, (h) => {
    handlers = h;
    return new FakeConn();
  });
  const messages: InboundMessage[] = [];
  platform.on("message", (m) => messages.push(m));
  return { platform, handlers: () => handlers, messages };
}

test("群消息 @ 前缀在平台层剥掉，handler 只看到正文", async () => {
  const { platform, handlers, messages } = setup();
  await platform.start();
  handlers()?.onMessage(frame("@小米粒 你好", "group", "g1"));
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.text, "你好");
  assert.equal(messages[0]?.chatType, "group");
});

test("单聊不剥 @；正文中的 @ 不动", async () => {
  const { platform, handlers, messages } = setup();
  await platform.start();
  handlers()?.onMessage(frame("@someone hi", "single"));
  assert.equal(messages[0]?.text, "@someone hi");
});

test("stripGroupMention：只剥开头第一个 @，不碰正文", () => {
  assert.equal(stripGroupMention("@小米粒 你好"), "你好");
  assert.equal(stripGroupMention("@a @b hi"), "@b hi");
  assert.equal(stripGroupMention("@小米粒"), "");
  assert.equal(stripGroupMention("hello @x"), "hello @x");
});
