import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GatewayOpenCodeConfig } from "../src/gateway/config.ts";
import { bindingKey } from "../src/gateway/bindings.ts";
import { createOpenCodeHandler, summarizeProgress, type OpenCodePort, type ProgressMessage } from "../src/gateway/handlers/opencode.ts";
import type { HandlerContext } from "../src/gateway/handler.ts";
import type { InboundMessage } from "../src/gateway/types.ts";
import { Logger } from "../src/log.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type FakeResult = Awaited<ReturnType<OpenCodePort["waitForResult"]>>;

function ok(text: string): FakeResult {
  return {
    status: "ok", outcome: "succeeded", text, cost: 0.001,
    tokens: { input: 10, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    model: "deepseek/deepseek-flash",
  };
}

class FakeRuntime implements OpenCodePort {
  createCalls: Array<{ title: string; model: string; directory?: string; agent?: string }> = [];
  prompts: Array<{ id: string; text: string }> = [];
  exists = new Set<string>();
  interrupted: string[] = [];
  result: FakeResult = ok("done");
  waitOpts: { since?: number; signal?: AbortSignal } | undefined;
  waitDelay = 0;
  progressMessages: ProgressMessage[] = [];
  createError: Error | undefined;
  existsError: Error | undefined;

  async createSession(input: { title: string; model: string; directory?: string; agent?: string }): Promise<string> {
    if (this.createError) throw this.createError;
    this.createCalls.push(input);
    const id = `ses_${this.createCalls.length}`;
    this.exists.add(id);
    return id;
  }

  async prompt(id: string, text: string): Promise<void> {
    this.prompts.push({ id, text });
  }

  async waitForResult(_id: string, _ms: number, opts?: { since?: number; signal?: AbortSignal }): Promise<FakeResult> {
    this.waitOpts = opts;
    if (this.waitDelay > 0) await sleep(this.waitDelay);
    return this.result;
  }

  async sessionExists(id: string): Promise<boolean> {
    if (this.existsError) throw this.existsError;
    return this.exists.has(id);
  }

  async interrupt(id: string): Promise<void> {
    this.interrupted.push(id);
  }

  async messages(): Promise<ProgressMessage[]> {
    return this.progressMessages;
  }
}

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-gw-oc-"));
}

function config(over: Partial<GatewayOpenCodeConfig> = {}): GatewayOpenCodeConfig {
  return {
    model: "",
    agent: "gateway",
    timeoutSeconds: 1800,
    progressIntervalSeconds: 15,
    progressWindowMinutes: 5,
    longTaskNoticeMinutes: 10,
    ...over,
  };
}

function msg(text = "你好", over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    platform: "fake",
    chatId: "u1",
    chatType: "single",
    userId: "u1",
    text,
    receivedAt: "2026-12-04 12:00:00",
    raw: {},
    ...over,
  };
}

function ctx(dir: string, signal = new AbortController().signal): HandlerContext {
  return {
    dir,
    sessionId: "u1",
    log: new Logger(dir, { quiet: true }),
    signal,
  };
}

function make(dir: string, over: Partial<GatewayOpenCodeConfig> = {}, runtime = new FakeRuntime()) {
  const handler = createOpenCodeHandler({
    runtime,
    config: config(over),
    runtimeModel: "deepseek/deepseek-flash",
    dataDir: path.join(dir, "data"),
    log: new Logger(path.join(dir, "logs"), { quiet: true }),
  });
  return { handler, runtime };
}

test("首次消息：建会话带当前目录与 gateway agent，回复带新建提示", async () => {
  const root = tmpRoot();
  const dir = path.join(root, "work");
  const { handler, runtime } = make(root);
  const out = await handler.handle(msg("看下目录"), ctx(dir));

  assert.equal(runtime.createCalls.length, 1);
  assert.equal(runtime.createCalls[0]?.directory, dir);
  assert.equal(runtime.createCalls[0]?.agent, "gateway");
  assert.equal(runtime.createCalls[0]?.model, "deepseek/deepseek-flash");
  assert.match(runtime.createCalls[0]?.title ?? "", /^企微 u1$/);
  assert.match(out.text, /^（已新建会话）\ndone$/);
  assert.equal(runtime.prompts[0]?.text, "看下目录");
  assert.ok(runtime.waitOpts?.since, "应带本轮 since");
});

test("同会话第二轮：复用同一个 opencode 会话，不再提示新建", async () => {
  const root = tmpRoot();
  const dir = path.join(root, "work");
  const { handler, runtime } = make(root);
  await handler.handle(msg("一"), ctx(dir));
  runtime.result = ok("二");
  const out = await handler.handle(msg("二"), ctx(dir));

  assert.equal(runtime.createCalls.length, 1, "不应重复建会话");
  assert.deepEqual(runtime.prompts.map((p) => p.text), ["一", "二"]);
  assert.equal(out.text, "二");
});

test("目录变了：自动新建 opencode 会话", async () => {
  const root = tmpRoot();
  const { handler, runtime } = make(root);
  await handler.handle(msg("一"), ctx(path.join(root, "a")));
  await handler.handle(msg("二"), ctx(path.join(root, "b")));

  assert.equal(runtime.createCalls.length, 2);
  assert.equal(runtime.createCalls[1]?.directory, path.join(root, "b"));
});

test("/new reset：清掉绑定，下一条消息新建会话", async () => {
  const root = tmpRoot();
  const dir = path.join(root, "work");
  const { handler, runtime } = make(root);
  await handler.handle(msg("一"), ctx(dir));
  handler.reset?.(bindingKey(msg("二")));
  const out = await handler.handle(msg("二"), ctx(dir));

  assert.equal(runtime.createCalls.length, 2);
  assert.match(out.text, /^（已新建会话）/);
});

test("映射跨 handler 实例恢复：同一 dataDir 再起 handler 仍复用", async () => {
  const root = tmpRoot();
  const dir = path.join(root, "work");
  const runtime = new FakeRuntime();
  const first = make(root, {}, runtime).handler;
  await first.handle(msg("一"), ctx(dir));

  const second = createOpenCodeHandler({
    runtime,
    config: config(),
    runtimeModel: "deepseek/deepseek-flash",
    dataDir: path.join(root, "data"),
    log: new Logger(path.join(root, "logs"), { quiet: true }),
  });
  runtime.result = ok("二");
  const out = await second.handle(msg("二"), ctx(dir));
  assert.equal(runtime.createCalls.length, 1);
  assert.equal(out.text, "二");
});

test("opencode 会话不存在：自动新建", async () => {
  const root = tmpRoot();
  const dir = path.join(root, "work");
  const { handler, runtime } = make(root);
  await handler.handle(msg("一"), ctx(dir));
  runtime.exists.delete("ses_1");
  await handler.handle(msg("二"), ctx(dir));
  assert.equal(runtime.createCalls.length, 2);
});

test("超时 / 限流 / 失败 / 空文本：给出可读错误或兜底", async () => {
  const root = tmpRoot();
  const dir = path.join(root, "work");
  const { handler, runtime } = make(root);

  runtime.result = { ...ok(""), status: "timeout", outcome: "" };
  await assert.rejects(() => handler.handle(msg("超时"), ctx(dir)), /执行超时（30 分钟）/);

  runtime.result = { ...ok("429 rate limit"), status: "failed", outcome: "failed" };
  await assert.rejects(() => handler.handle(msg("限流"), ctx(dir)), /模型限流/);

  runtime.result = { ...ok("boom"), status: "failed", outcome: "failed" };
  await assert.rejects(() => handler.handle(msg("失败"), ctx(dir)), /会话执行失败/);

  runtime.result = ok("");
  const out = await handler.handle(msg("空"), ctx(dir));
  assert.equal(out.text, "已执行完成（无文本输出）");
});

test("执行引擎不可用 / 建会话失败：错误信息可定位", async () => {
  const root = tmpRoot();
  const dir = path.join(root, "work");
  const { handler, runtime } = make(root);
  await handler.handle(msg("一"), ctx(dir));

  runtime.existsError = new Error("connect ECONNREFUSED");
  await assert.rejects(() => handler.handle(msg("二"), ctx(dir)), /执行引擎不可用/);

  runtime.existsError = undefined;
  runtime.exists.clear();
  runtime.createError = new Error("agent not found");
  await assert.rejects(() => handler.handle(msg("三"), ctx(dir)), /创建 opencode 会话失败/);
});

test("模型：gateway 配置优先，空则回退 runtime.model；都没有直接报错", async () => {
  const root = tmpRoot();
  const dir = path.join(root, "work");

  const explicit = make(root, { model: "foo/bar" });
  await explicit.handler.handle(msg(), ctx(dir));
  assert.equal(explicit.runtime.createCalls[0]?.model, "foo/bar");

  const noModel = createOpenCodeHandler({
    runtime: new FakeRuntime(),
    config: config({ model: "" }),
    runtimeModel: "",
    dataDir: path.join(root, "data2"),
    log: new Logger(path.join(root, "logs"), { quiet: true }),
  });
  await assert.rejects(() => noModel.handle(msg(), ctx(dir)), /未配置模型/);
});

test("summarizeProgress：只暴露工具名与文件名，不带完整参数", () => {
  const now = Date.now();
  const tool = (name: string, input: Record<string, unknown>) => [{
    time: { created: now },
    content: [{ type: "tool", name, state: { input } }],
  }];
  assert.equal(summarizeProgress(tool("read", { path: "D:\\x\\README.md" }) as ProgressMessage[], now), "正在读取 README.md");
  assert.equal(summarizeProgress(tool("edit", { path: "D:\\x\\a.ts" }) as ProgressMessage[], now), "正在修改 a.ts");
  assert.equal(summarizeProgress(tool("bash", { command: "rm -rf /" }) as ProgressMessage[], now), "正在执行命令");
  assert.equal(summarizeProgress(tool("grep", { pattern: "needle" }) as ProgressMessage[], now), "正在搜索 needle");
  assert.equal(summarizeProgress([{ time: { created: now }, content: [{ type: "text", text: "hi" }] }], now), "正在生成");
  assert.equal(summarizeProgress(tool("read", { path: "x" }) as ProgressMessage[], now + 1), "");
});

test("进度回调：每 15 秒（可配）产一条动作摘要", async () => {
  const root = tmpRoot();
  const dir = path.join(root, "work");
  const runtime = new FakeRuntime();
  runtime.waitDelay = 1200;
  runtime.progressMessages = [{
    time: { created: Date.now() + 60_000 },
    content: [{ type: "tool", name: "read", state: { input: { path: "D:\\x\\a.ts" } } }],
  }];
  const { handler } = make(root, { progressIntervalSeconds: 1 }, runtime);
  const seen: string[] = [];
  const out = await handler.handle(msg("读文件"), { ...ctx(dir), progress: (t) => seen.push(t) });
  assert.match(out.text, /done/);
  assert.ok(seen.some((t) => t.includes("正在读取 a.ts")), `应收到进度，实际：${seen.join(" | ")}`);
  assert.ok(seen.every((t) => t.includes("正在处理…（已")), "进度应带运行时长");
});

test("中断信号：已 abort 时调 interrupt 并抛「已停止」", async () => {
  const root = tmpRoot();
  const dir = path.join(root, "work");
  const runtime = new FakeRuntime();
  const ac = new AbortController();
  const { handler } = make(root, {}, runtime);
  ac.abort();
  // 先让 sessionExists 走新建，再在 waitForResult 前已经 abort
  await assert.rejects(() => handler.handle(msg("停"), ctx(dir, ac.signal)), /已停止/);
  assert.ok(runtime.interrupted.length >= 1);
});
