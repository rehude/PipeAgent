import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResolvedConfig } from "../src/config.ts";
import { defaultGatewayConfig, type GatewayConfig } from "../src/gateway/config.ts";
import { runGateway } from "../src/gateway/index.ts";
import type { FakePlatform } from "../src/gateway/platforms/fake/index.ts";
import type { Platform } from "../src/gateway/platform.ts";
import { Logger } from "../src/log.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("waitFor 超时");
    await sleep(10);
  }
}

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-gw-handler-"));
}

function cfgFor(root: string, over: Partial<GatewayConfig> = {}): ResolvedConfig {
  const base = defaultGatewayConfig({ workspace: root, data: path.join(root, "data") });
  return { data: path.join(root, "data"), gateway: { ...base, ...over } } as unknown as ResolvedConfig;
}

type Harness = {
  platform: FakePlatform;
  code: Promise<number>;
  stop: () => Promise<number>;
};

/** 起一个 fake 平台网关，返回句柄；测试结束必须 stop()，否则 interval 会一直挂着 */
async function startGateway(root: string, over: Partial<GatewayConfig> = {}): Promise<Harness> {
  const logDir = path.join(root, "logs");
  const logger = new Logger(logDir, { quiet: true });
  const ac = new AbortController();
  let platform: FakePlatform | undefined;

  const code = runGateway(cfgFor(root, over), {
    platform: "fake",
    dir: path.join(root, "work"),
    lockFile: path.join(root, "gateway.lock"),
    signal: ac.signal,
    onReady: (p: Platform) => {
      platform = p as FakePlatform;
    },
  }, logger);

  await waitFor(() => platform !== undefined);
  return {
    platform: platform as FakePlatform,
    code,
    stop: async () => {
      ac.abort();
      return await code;
    },
  };
}

async function withGateway(
  over: Partial<GatewayConfig>,
  fn: (h: Harness, root: string) => Promise<void>,
): Promise<void> {
  const root = tmpRoot();
  const origLog = console.log;
  console.log = () => {};
  const h = await startGateway(root, over);
  try {
    await fn(h, root);
  } finally {
    await h.stop();
    console.log = origLog;
  }
}

test("假平台跑通整条链路：echo 回显带目录，/dir 与 /new 生效", async () => {
  await withGateway({}, async (h, root) => {
    const work = path.resolve(root, "work");
    h.platform.inject("你好", { chatId: "u1" });
    await waitFor(() => h.platform.sent.length >= 1);
    const first = h.platform.sent[0]?.text ?? "";
    assert.match(first, /收到：你好/);
    assert.ok(first.includes(work), `回显应含当前目录 ${work}`);

    h.platform.inject("/dir", { chatId: "u1" });
    await waitFor(() => h.platform.sent.length >= 2);
    assert.match(h.platform.sent[1]?.text ?? "", /目录：/);

    const next = path.join(root, "another");
    h.platform.inject(`/new ${next}`, { chatId: "u1" });
    await waitFor(() => h.platform.sent.length >= 3);
    assert.match(h.platform.sent[2]?.text ?? "", /已切换到/);

    h.platform.inject("再看一次", { chatId: "u1" });
    await waitFor(() => h.platform.sent.length >= 4);
    assert.ok((h.platform.sent[3]?.text ?? "").includes(path.resolve(next)), "切换后回显新目录");
  });
});

test("不同会话目录隔离，回复不串台", async () => {
  await withGateway({}, async (h, root) => {
    const a = path.join(root, "a");
    const b = path.join(root, "b");
    h.platform.inject(`/new ${a}`, { chatId: "u1" });
    h.platform.inject(`/new ${b}`, { chatId: "group-1", chatType: "group" });
    await waitFor(() => h.platform.sent.length >= 2);

    h.platform.inject("ping", { chatId: "u1" });
    h.platform.inject("pong", { chatId: "group-1", chatType: "group" });
    await waitFor(() => h.platform.sent.length >= 4);

    const forUser = h.platform.sent.filter((s) => s.chatId === "u1").map((s) => s.text).join("\n");
    const forGroup = h.platform.sent.filter((s) => s.chatId === "group-1").map((s) => s.text).join("\n");
    assert.ok(forUser.includes(path.resolve(a)));
    assert.ok(forGroup.includes(path.resolve(b)));
  });
});

test("handler 抛错：用户收到失败提示，进程不退出", async () => {
  await withGateway({ handler: "boom" }, async (h) => {
    h.platform.inject("炸一下");
    await waitFor(() => h.platform.sent.length >= 1);
    assert.match(h.platform.sent[0]?.text ?? "", /处理失败：测试桩/);
    const codeNow = await Promise.race([h.code.then(() => "exited"), sleep(50).then(() => "alive")]);
    assert.equal(codeNow, "alive", "handler 失败不应导致进程退出");
  });
});

test("非文本消息：明确回不支持，不静默丢弃", async () => {
  await withGateway({}, async (h) => {
    h.platform.inject("", { mediaType: "image" });
    await waitFor(() => h.platform.sent.length >= 1);
    assert.match(h.platform.sent[0]?.text ?? "", /暂不支持该消息类型（image）/);
  });
});

test("超长回复按字节截断并标注", async () => {
  await withGateway({}, async (h) => {
    h.platform.inject("啊".repeat(12000));
    await waitFor(() => h.platform.sent.length >= 1);
    const body = h.platform.sent[0]?.text ?? "";
    assert.ok(Buffer.byteLength(body, "utf8") <= 20000, "不应超过 20000 字节");
    assert.match(body, /内容过长已截断/);
  });
});

test("同会话连发 3 条按序回复", async () => {
  await withGateway({}, async (h) => {
    h.platform.inject("一", { chatId: "u1" });
    h.platform.inject("二", { chatId: "u1" });
    h.platform.inject("三", { chatId: "u1" });
    await waitFor(() => h.platform.sent.length >= 3);
    const texts = h.platform.sent.map((s) => s.text);
    assert.match(texts[0] ?? "", /收到：一/);
    assert.match(texts[1] ?? "", /收到：二/);
    assert.match(texts[2] ?? "", /收到：三/);
  });
});

test("心跳日志：会话数是数字，不能把函数源码打进日志", async () => {
  const root = tmpRoot();
  const logDir = path.join(root, "logs");
  const origLog = console.log;
  console.log = () => {};
  const logger = new Logger(logDir, { quiet: true });
  const ac = new AbortController();
  let platform: FakePlatform | undefined;

  try {
    const code = runGateway(cfgFor(root), {
      platform: "fake",
      dir: path.join(root, "work"),
      lockFile: path.join(root, "gateway.lock"),
      signal: ac.signal,
      heartbeatMs: 10,
      onReady: (p: Platform) => {
        platform = p as FakePlatform;
      },
    }, logger);

    await waitFor(() => platform !== undefined);
    platform?.inject("hi", { chatId: "u1" });
    await waitFor(() => (platform?.sent.length ?? 0) >= 1);
    await sleep(60);
    ac.abort();
    await code;
  } finally {
    console.log = origLog;
  }

  const file = fs.readdirSync(logDir).find((n) => n.endsWith(".log"));
  assert.ok(file, "应有日志文件");
  const text = fs.readFileSync(path.join(logDir, file as string), "utf8");
  const line = text.split("\n").find((l) => l.includes("心跳"));
  assert.ok(line, "应打出心跳行");
  assert.match(line as string, /心跳 收=\d+ 发=\d+ 会话=\d+$/);
  assert.ok(!text.includes("size()"), "不能把函数源码打进日志");
});
