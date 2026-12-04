import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWindowExpired, WecomError, type WecomConn } from "../src/gateway/platforms/wecom/conn.ts";
import { ChatQuota } from "../src/gateway/platforms/wecom/quota.ts";
import { WecomReplier } from "../src/gateway/platforms/wecom/reply.ts";
import { Logger } from "../src/log.ts";

class FakeConn implements WecomConn {
  streamCalls: { streamId: string; content: string; finish: boolean }[] = [];
  activeCalls: { chatId: string; content: string }[] = [];
  welcomeCalls: string[] = [];
  /** 第 n 次 replyStream（从 1 计）抛窗口过期，用来验证回退 */
  failStreamAt = new Set<number>();

  async connect(): Promise<void> {}
  async close(): Promise<void> {}

  async replyStream(_frame: unknown, streamId: string, content: string, finish: boolean): Promise<void> {
    this.streamCalls.push({ streamId, content, finish });
    if (this.failStreamAt.has(this.streamCalls.length)) throw new WecomError("流窗口过期", 846608);
  }

  async replyWelcome(_frame: unknown, content: string): Promise<void> {
    this.welcomeCalls.push(content);
  }

  async sendMarkdown(chatId: string, content: string): Promise<void> {
    this.activeCalls.push({ chatId, content });
  }

  generateReqId(prefix: string): string {
    return `${prefix}-fixed`;
  }
}

function frameOf(chatId = "group-1"): unknown {
  return {
    headers: { req_id: "req-1" },
    body: {
      msgid: "m1",
      chatid: chatId,
      chattype: "group",
      from: { userid: "u1" },
      msgtype: "text",
      text: { content: "hi" },
    },
  };
}

function makeReplier(conn: FakeConn): WecomReplier {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-gw-reply-"));
  const log = new Logger(dir, { quiet: true });
  return new WecomReplier({ conn, quota: new ChatQuota({ perMinute: 30 }), log });
}

test("正常流式：占位帧 → 收尾帧，同一 streamId", async () => {
  const conn = new FakeConn();
  const replier = makeReplier(conn);
  const stream = replier.open({ chatId: "group-1", raw: frameOf() });

  await stream.update("正在处理…");
  await stream.finish("完成");
  assert.equal(conn.streamCalls.length, 2);
  assert.equal(conn.streamCalls[0]?.content, "正在处理…");
  assert.equal(conn.streamCalls[0]?.finish, false);
  assert.equal(conn.streamCalls[1]?.finish, true);
  assert.equal(conn.streamCalls[0]?.streamId, conn.streamCalls[1]?.streamId);
  assert.equal(conn.activeCalls.length, 0);
});

test("收尾时窗口过期：改为整条发送，只补发一次", async () => {
  const conn = new FakeConn();
  conn.failStreamAt.add(2);
  const replier = makeReplier(conn);
  const stream = replier.open({ chatId: "group-1", raw: frameOf() });

  await stream.update("正在处理…");
  await stream.finish("完整结果");
  assert.equal(conn.streamCalls.length, 2, "第二次流式尝试失败");
  assert.equal(conn.activeCalls.length, 1, "只整条补发一次");
  assert.equal(conn.activeCalls[0]?.content, "完整结果");
  assert.equal(conn.activeCalls[0]?.chatId, "group-1");
});

test("增量阶段就过期：后续 update 不再打流式，finish 直接整条发送", async () => {
  const conn = new FakeConn();
  conn.failStreamAt.add(1);
  const replier = makeReplier(conn);
  const stream = replier.open({ chatId: "group-1", raw: frameOf() });

  await stream.update("第一段");
  await stream.update("第二段");
  assert.equal(conn.streamCalls.length, 1, "过期后不再尝试流式");
  await stream.finish("第二段");
  assert.equal(conn.activeCalls.length, 1);
  assert.equal(conn.activeCalls[0]?.content, "第二段");
});

test("finish 可省略参数：用最后一次 update 的内容", async () => {
  const conn = new FakeConn();
  const replier = makeReplier(conn);
  const stream = replier.open({ chatId: "group-1", raw: frameOf() });
  await stream.update("内容");
  await stream.finish();
  assert.equal(conn.streamCalls[1]?.content, "内容");
});

test("窗口过期错误码识别：846608 / 846604 是，846609 不是", () => {
  assert.equal(isWindowExpired(new WecomError("x", 846608)), true);
  assert.equal(isWindowExpired(new WecomError("x", 846604)), true);
  assert.equal(isWindowExpired(new WecomError("x", 846609)), false);
  assert.equal(isWindowExpired(new Error("plain")), false);
});

test("主动发送：单聊用 userid 作会话 id，超长按字节截断", async () => {
  const conn = new FakeConn();
  const replier = makeReplier(conn);
  const frame = {
    headers: { req_id: "r" },
    body: { chatid: "", chattype: "single", from: { userid: "u9" }, msgtype: "text", text: { content: "x" } },
  };
  await replier.sendActive({ chatId: "u9", raw: frame }, "字".repeat(9000));
  assert.equal(conn.activeCalls[0]?.chatId, "u9");
  assert.ok(Buffer.byteLength(conn.activeCalls[0]?.content ?? "", "utf8") <= 20000);
});
