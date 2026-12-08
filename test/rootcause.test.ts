import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_ROOT_CAUSE,
  cleanLine,
  fromDoc,
  fromText,
  resolveRootCause,
  summarize,
  type RootCauseConfig,
} from "../src/rootcause.ts";

const DOC = `# 1152435 xxx

- TAPD：https://www.tapd.cn/tapd_fe/33124411/bug/detail/1133124411001152435

## 结论

根因：教材第 3 章 11 篇课文被重复导入成两套 id，social 缓存去重后前端选中的另一套查不到，整单保存失败。

关键证据：
- 略

## 现象

- 略

## 根因

一句话：一份重复的教材数据 + social 缓存静默去重 → 前端能选、后端认不出。

1. CMS 重新同步建了 11 篇新课文，旧的没删。

## 影响范围与修复方向

- 略
`;

const DOC_NO_ROOT_SECTION = `# t

## 结论

根因是缓存没清，改完配置要重启。

## 现象

- 略
`;

const OPTS: RootCauseConfig = { ...DEFAULT_ROOT_CAUSE, enabled: false };

test("cleanLine：去装饰、序号与「一句话 / 根因」前缀", () => {
  assert.equal(cleanLine("  一句话：缓存没清  "), "缓存没清");
  assert.equal(cleanLine("- **根因：**配置没生效"), "配置没生效");
  assert.equal(cleanLine("1. 根因是缓存没清"), "缓存没清");
  assert.equal(cleanLine("| a | b |"), "| a | b |");
});

test("fromText：行首/行中都认「根因：」，也认「根因是」", () => {
  assert.equal(fromText("根因：缓存没清"), "缓存没清");
  assert.equal(fromText("文档写好了。根因是缓存没清，重启即可。"), "缓存没清，重启即可。");
  assert.equal(fromText("结论：没问题"), "", "没有根因字样就不猜");
  assert.equal(fromText(""), "");
});

test("fromDoc：优先 ## 根因 小节，退到 ## 结论 里的根因段", () => {
  assert.equal(fromDoc(DOC), "一份重复的教材数据 + social 缓存静默去重 → 前端能选、后端认不出。");
  assert.equal(fromDoc(DOC_NO_ROOT_SECTION), "缓存没清，改完配置要重启。");
  assert.equal(fromDoc("# 只有标题"), "");
});

test("resolveRootCause：回复优先 → 文档兜底 → 截断", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-rc-"));
  const doc = "docs/客户bug/1152435_x/原因分析文档.md";
  fs.mkdirSync(path.dirname(path.join(root, doc)), { recursive: true });
  fs.writeFileSync(path.join(root, doc), DOC, "utf8");

  const fromResult = await resolveRootCause({
    resultText: "根因：回复里就写了", artifacts: [doc], workspace: root, opts: OPTS,
  });
  assert.equal(fromResult, "回复里就写了");

  const fromDocument = await resolveRootCause({
    resultText: "文档已写好，详见产物。", artifacts: [doc], workspace: root, opts: OPTS,
  });
  assert.match(fromDocument, /重复的教材数据/);

  const missingDoc = await resolveRootCause({
    resultText: "没有根因", artifacts: ["docs/不存在.md"], workspace: root, opts: OPTS,
  });
  assert.equal(missingDoc, "");

  const long = "累".repeat(200);
  const clipped = await resolveRootCause({
    resultText: `根因：${long}`, artifacts: [], workspace: root, opts: { ...OPTS, maxChars: 60 },
  });
  assert.equal(clipped.length, 61, "enabled=false 时按 maxChars 截断，不调模型");
  assert.ok(clipped.endsWith("…"));
});

test("resolveRootCause：超过 maxChars 时用模型压缩，失败保留原文", async () => {
  const long = "累".repeat(200);
  const calls: Array<{ url: string; body: string }> = [];
  const fetcher = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, body: String(init.body) });
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: "压缩后的一句话" } }] }),
    } as unknown as Response;
  };

  const opts: RootCauseConfig = { ...DEFAULT_ROOT_CAUSE, enabled: true, maxChars: 40, timeoutMs: 1000 };
  const short = await resolveRootCause({
    resultText: `根因：${long}`, artifacts: [], workspace: "", opts, fetcher,
  });
  assert.equal(short, "压缩后的一句话");
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.body, /压缩器/);

  const boom = async (): Promise<Response> => { throw new Error("网络炸了"); };
  const logs: string[] = [];
  const kept = await resolveRootCause({
    resultText: `根因：${long}`, artifacts: [], workspace: "", opts,
    fetcher: boom, log: (m) => { logs.push(m); },
  });
  assert.equal(kept.length, 41, "压缩失败就截断原文");
  assert.match(logs.join("\n"), /根因压缩失败/);
});

test("summarize：keyFile 优先于环境变量", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-key-"));
  const keyFile = path.join(dir, "llm.json");
  fs.writeFileSync(keyFile, JSON.stringify({ key: "from-file" }), "utf8");
  process.env.PIPEAGENT_TEST_KEY = "from-env";
  let auth = "";
  const fetcher = async (_url: string, init: RequestInit): Promise<Response> => {
    auth = String((init.headers as Record<string, string>).authorization);
    return { ok: true, json: async () => ({ choices: [{ message: { content: "好" } }] }) } as unknown as Response;
  };
  const out = await summarize("x".repeat(10), {
    ...DEFAULT_ROOT_CAUSE, keyEnv: "PIPEAGENT_TEST_KEY", keyFile,
  }, fetcher);
  assert.equal(out, "好");
  assert.equal(auth, "Bearer from-file");
  delete process.env.PIPEAGENT_TEST_KEY;
});

test("summarize：缺 key 直接报错，不浪费一次请求", async () => {
  const prev = process.env.PIPEAGENT_TEST_NO_KEY;
  const opts: RootCauseConfig = { ...DEFAULT_ROOT_CAUSE, keyEnv: "PIPEAGENT_TEST_NO_KEY", keyFile: "" };
  delete process.env.PIPEAGENT_TEST_NO_KEY;
  await assert.rejects(() => summarize("x".repeat(200), opts), /没有可用的 key/);
  if (prev !== undefined) process.env.PIPEAGENT_TEST_NO_KEY = prev;
});
