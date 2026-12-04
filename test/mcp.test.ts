import test from "node:test";
import assert from "node:assert/strict";
import type { OpenSession } from "../src/runtime/opencode.ts";
import { callTool, handleRpc, RelayHub, TOOLS, type Port } from "../src/mcp/server.ts";

class FakePort implements Port {
  sessions: OpenSession[] = [];
  answers = new Map<string, string[]>();
  prompts: Array<{ id: string; text: string; delivery?: string; inboxId?: string }> = [];
  notices: Array<{ id: string; text: string; description?: string; delivery?: string }> = [];
  promptError: Error | undefined;

  async listSessions(limit: number): Promise<OpenSession[]> {
    return this.sessions.slice(0, limit);
  }

  async lastAssistant(id: string, count: number): Promise<string[]> {
    return (this.answers.get(id) ?? []).slice(-count);
  }

  async promptWithId(id: string, text: string, opts?: { delivery?: "queue" | "steer"; id?: string }): Promise<string> {
    if (this.promptError) throw this.promptError;
    this.prompts.push({ id, text, delivery: opts?.delivery, inboxId: opts?.id });
    return opts?.id ?? "msg_generated";
  }

  async notify(sessionId: string, text: string, opts?: { description?: string; delivery?: "queue" | "steer" }): Promise<void> {
    this.notices.push({ id: sessionId, text, description: opts?.description, delivery: opts?.delivery });
  }
}

function ses(id: string, title: string, dir = "D:\\bugBot", outcome = "succeeded"): OpenSession {
  return { id, title, dir, outcome, updated: 1 };
}

function textOf(result: unknown): string {
  const r = result as { content: Array<{ text: string }> };
  return r.content[0]?.text ?? "";
}

function isErr(result: unknown): boolean {
  return Boolean((result as { isError?: boolean }).isError);
}

function setup(): FakePort {
  const port = new FakePort();
  port.sessions = [
    ses("ses_a", "缺陷 1151596 分析"),
    ses("ses_b", "班级列表导出", "D:\\lingshi", "failed"),
  ];
  return port;
}

test("tools/list 暴露三个工具，session_prompt 带 notify 且默认开", async () => {
  const res = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { port: setup });
  const tools = (res?.result as { tools: typeof TOOLS }).tools;
  assert.deepEqual(tools.map((t) => t.name), ["sessions_list", "session_answer", "session_prompt"]);

  const prompt = tools.find((t) => t.name === "session_prompt");
  const props = prompt?.inputSchema.properties as Record<string, { default?: unknown }>;
  assert.equal(props.notify?.default, true);
  assert.deepEqual(prompt?.inputSchema.required, ["sessionId", "text"]);
});

test("initialize 回显协议版本，通知不回包", async () => {
  const init = await handleRpc(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { port: setup },
  );
  const r = init?.result as { protocolVersion: string; serverInfo: { name: string } };
  assert.equal(r.protocolVersion, "2025-06-18");
  assert.equal(r.serverInfo.name, "pipeagent");

  const note = await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, { port: setup });
  assert.equal(note, null);
});

test("sessions_list 返回 id/目录/标题，limit 生效", async () => {
  const port = setup();
  assert.doesNotMatch(textOf(await callTool("sessions_list", { limit: 1 }, port)), /ses_b/);
  assert.match(textOf(await callTool("sessions_list", {}, port)), /\tD:\\lingshi\t班级列表导出/);
});

test("session_answer 只读最近回答", async () => {
  const port = setup();
  port.answers.set("ses_a", ["旧回答", "新回答"]);
  assert.equal(textOf(await callTool("session_answer", { sessionId: "ses_a" }, port)), "新回答");
  assert.match(textOf(await callTool("session_answer", { sessionId: "ses_a", count: 2 }, port)), /旧回答[\s\S]*新回答/);
  assert.match(textOf(await callTool("session_answer", { sessionId: "ses_b" }, port)), /还没有回答/);
  assert.equal(port.prompts.length, 0);
  assert.equal(port.notices.length, 0);
});

test("session_prompt 默认登记回投，并把自己的消息 id 交给 prompt", async () => {
  const port = setup();
  const relay = new RelayHub({ port: () => port });

  const out = await callTool("session_prompt", { sessionId: "ses_b", text: "跑一下单测" }, port, {
    caller: "ses_a", relay,
  });

  assert.equal(relay.size, 1);
  assert.match(port.prompts[0]?.inboxId ?? "", /^msg_[0-9a-f]{24}$/);
  assert.equal(port.prompts[0]?.delivery, "queue");
  assert.match(textOf(out), /会把完整回答发回本会话/);
});

test("notify=false / 没有 caller / 自己问自己都不登记回投", async () => {
  const port = setup();
  const relay = new RelayHub({ port: () => port });

  await callTool("session_prompt", { sessionId: "ses_b", text: "x", notify: false }, port, { caller: "ses_a", relay });
  await callTool("session_prompt", { sessionId: "ses_b", text: "x" }, port, { relay });
  await callTool("session_prompt", { sessionId: "ses_a", text: "x" }, port, { caller: "ses_a", relay });

  assert.equal(relay.size, 0);
  assert.equal(port.prompts.length, 3);
});

test("prompt 写入失败时把已登记的回投撤掉", async () => {
  const port = setup();
  port.promptError = new Error("serve 拒绝");
  const relay = new RelayHub({ port: () => port });

  const out = await handleRpc(
    {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "session_prompt", arguments: { sessionId: "ses_b", text: "x" }, _meta: { "ai.opencode/sessionID": "ses_a" } },
    },
    { port: () => port, relay },
  );

  assert.equal(isErr(out?.result), true);
  assert.match(textOf(out?.result), /serve 拒绝/);
  assert.equal(relay.size, 0);
});

test("handleRpc 从 _meta 取到调用方会话并登记回投", async () => {
  const port = setup();
  const relay = new RelayHub({ port: () => port });

  await handleRpc(
    {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "session_prompt", arguments: { sessionId: "ses_b", text: "x" }, _meta: { "ai.opencode/sessionID": "ses_a" } },
    },
    { port: () => port, relay },
  );

  assert.equal(relay.size, 1);
});

test("回投：必须先对上自己的 inbox.delivered，再等执行结束", async () => {
  const port = setup();
  const relay = new RelayHub({ port: () => port });
  await callTool("session_prompt", { sessionId: "ses_b", text: "x" }, port, { caller: "ses_a", relay });
  const inboxId = port.prompts[0]?.inboxId as string;
  port.answers.set("ses_b", ["完整回答\n第二行"]);

  // 还没投递就收到「执行结束」：不能回投（那是目标上一轮）
  await relay.onEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_b" } });
  assert.equal(port.notices.length, 0);

  await relay.onEvent({ type: "session.inbox.delivered", data: { sessionID: "ses_b", inboxID: inboxId } });
  await relay.onEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_b" } });

  assert.equal(port.notices.length, 1);
  assert.equal(port.notices[0]?.id, "ses_a");
  assert.match(port.notices[0]?.text ?? "", /【跨会话结果】ses_b 已完成/);
  assert.match(port.notices[0]?.text ?? "", /完整回答\n第二行/);
  assert.equal(relay.size, 0);
});

test("回投：失败与中断都通知，并带原因", async () => {
  const port = setup();
  let t = 1000;
  const relay = new RelayHub({ port: () => port, now: () => t });

  await callTool("session_prompt", { sessionId: "ses_b", text: "x" }, port, { caller: "ses_a", relay });
  const first = port.prompts[0]?.inboxId as string;
  await relay.onEvent({ type: "session.inbox.delivered", data: { sessionID: "ses_b", inboxID: first } });
  await relay.onEvent({
    type: "session.execution.failed",
    data: { sessionID: "ses_b", error: { message: "模型限流" } },
  });
  assert.match(port.notices[0]?.text ?? "", /执行失败[\s\S]*模型限流/);

  await callTool("session_prompt", { sessionId: "ses_b", text: "y" }, port, { caller: "ses_a", relay });
  const second = port.prompts[1]?.inboxId as string;
  await relay.onEvent({ type: "session.inbox.delivered", data: { sessionID: "ses_b", inboxID: second } });
  await relay.onEvent({
    type: "session.execution.interrupted",
    data: { sessionID: "ses_b", reason: "shutdown" },
  });
  assert.match(port.notices[1]?.text ?? "", /已中断（shutdown）/);
});

test("回投：别的会话的事件不影响，超时会通知并清掉", async () => {
  const port = setup();
  let t = 1000;
  const relay = new RelayHub({ port: () => port, now: () => t, timeoutMs: 60_000 });
  await callTool("session_prompt", { sessionId: "ses_b", text: "x" }, port, { caller: "ses_a", relay });
  const inboxId = port.prompts[0]?.inboxId as string;

  await relay.onEvent({ type: "session.inbox.delivered", data: { sessionID: "ses_other", inboxID: inboxId } });
  await relay.onEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_other" } });
  assert.equal(port.notices.length, 0);
  assert.equal(relay.size, 1);

  t += 120_000;
  await relay.sweep();
  assert.equal(relay.size, 0);
  assert.match(port.notices[0]?.text ?? "", /超过 1 分钟仍未结束/);
});

test("非法 sessionId / 空文本 / 超长文本都返回 isError", async () => {
  const port = setup();
  for (const args of [
    { sessionId: "../../etc", text: "x" },
    { sessionId: "ses_a", text: "   " },
    { sessionId: "ses_a", text: "x".repeat(32_001) },
  ]) {
    assert.equal(isErr(await callTool("session_prompt", args, port)), true);
  }
  assert.equal(port.prompts.length, 0);
});

test("未知方法与未知工具都有明确错误", async () => {
  const res = await handleRpc({ jsonrpc: "2.0", id: 4, method: "nope" }, { port: setup });
  assert.equal(res?.error?.code, -32601);

  const out = await callTool("nope", {}, setup());
  assert.equal(isErr(out), true);
  assert.match(textOf(out), /未知工具/);
});

test("serve 连不上时 tools/call 返回可读错误，不抛给协议层", async () => {
  const res = await handleRpc(
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "sessions_list", arguments: {} } },
    { port: () => { throw new Error("opencode serve 未运行"); } },
  );
  assert.match(textOf(res?.result), /调用失败：opencode serve 未运行/);
  assert.equal(isErr(res?.result), true);
});
