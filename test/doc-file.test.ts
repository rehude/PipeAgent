import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-expect-error 通知任务是 .mjs，没有类型声明
import { safeName, sendDocFile } from "../jobs/lib/doc-file.mjs";

function setup(): { data: string; workspace: string; doc: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-docfile-"));
  const data = path.join(root, "data");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(data, { recursive: true });
  const doc = "docs/客户bug/1152593_x/原因分析文档.md";
  fs.mkdirSync(path.dirname(path.join(workspace, doc)), { recursive: true });
  fs.writeFileSync(path.join(workspace, doc), "# 标题\n\n## 根因\n\n一句话：超时。\n", "utf8");
  return { data, workspace, doc };
}

test("safeName：非法字符替换、控制长度", () => {
  assert.equal(safeName("1152593_原因分析"), "1152593_原因分析");
  assert.equal(safeName('a/b\\c:d*e?f"g<h>i|j'), "a b c d e f g h i j");
  assert.equal(safeName("   "), "原因分析");
  assert.equal(safeName("x".repeat(80)).length, 48);
});

test("sendDocFile：md → PDF → 企微文件，附件名带缺陷号", async () => {
  const { data, workspace, doc } = setup();
  const calls: { render?: Record<string, unknown>; sent?: Record<string, unknown> } = {};
  const r = await sendDocFile({
    notify: { docFile: { enabled: true, browserPath: "", timeoutMs: 1000 } },
    data, workspace, doc, label: "1152593_原因分析",
    deps: {
      markdownToPdf: async (input: Record<string, unknown>) => {
        calls.render = input;
        fs.mkdirSync(path.dirname(String(input.outPath)), { recursive: true });
        fs.writeFileSync(String(input.outPath), "pdf", "utf8");
        return { ok: true, path: input.outPath, bytes: 2048 };
      },
      sendFile: async (input: Record<string, unknown>) => {
        calls.sent = input;
        return { ok: true, error: "" };
      },
    },
  });

  assert.equal(r.ok, true);
  assert.equal(calls.render?.relPath, doc);
  assert.match(String(calls.render?.outPath).replace(/\\/g, "/"), /\/attachments\/1152593_原因分析\.pdf$/);
  assert.match(String(calls.render?.markdown), /一句话：超时。/, "喂给渲染器的是文档原文");
  assert.equal(calls.sent?.fileName, "1152593_原因分析.pdf");
  assert.match(String(calls.render?.outPath).replace(/\\/g, "/"), /\/attachments\/1152593_原因分析\.pdf$/);
});

test("sendDocFile：PDF 失败不发文件；配置关掉直接跳过", async () => {
  const { data, workspace, doc } = setup();
  let sent = 0;
  const boom = await sendDocFile({
    notify: { docFile: { enabled: true } },
    data, workspace, doc, label: "x",
    deps: {
      markdownToPdf: async () => ({ ok: false, error: "没找到 Edge/Chrome" }),
      sendFile: async () => { sent++; return { ok: true }; },
    },
  });
  assert.equal(boom.ok, false);
  assert.match(boom.error, /Edge/);
  assert.equal(sent, 0, "渲染失败就不该发文件");

  const skipped = await sendDocFile({
    notify: { docFile: { enabled: false } },
    data, workspace, doc, label: "x",
    deps: { markdownToPdf: async () => ({ ok: true }), sendFile: async () => { sent++; return { ok: true }; } },
  });
  assert.equal(skipped.skipped, true);
  assert.equal(sent, 0);
});

test("sendDocFile：format=md / html 直接落盘发送，不走浏览器", async () => {
  const { data, workspace, doc } = setup();
  const sent: Array<Record<string, unknown>> = [];
  const deps = {
    markdownToPdf: async () => { throw new Error("md/html 不该调用浏览器"); },
    sendFile: async (input: Record<string, unknown>) => { sent.push(input); return { ok: true, error: "" }; },
  };

  const md = await sendDocFile({
    notify: { docFile: { enabled: true, format: "md" } },
    data, workspace, doc, label: "1152593_原因分析", deps,
  });
  assert.equal(md.ok, true);
  assert.match(md.path, /1152593_原因分析\.md$/);
  assert.match(String(sent[0]?.fileName), /\.md$/);
  assert.match(fs.readFileSync(md.path, "utf8"), /一句话：超时。/, "md 是原样文档");

  const html = await sendDocFile({
    notify: { docFile: { enabled: true, format: "html" } },
    data, workspace, doc, label: "1152593_原因分析", deps,
  });
  assert.equal(html.ok, true);
  assert.match(html.path, /1152593_原因分析\.html$/);
  assert.match(fs.readFileSync(html.path, "utf8"), /<html lang="zh-CN">/, "html 是渲染后的网页");
});

test("sendDocFile：文档读不到时返回错误而不是抛", async () => {
  const { data, workspace } = setup();
  const r = await sendDocFile({
    notify: { docFile: { enabled: true } },
    data, workspace, doc: "docs/不存在.md", label: "x",
    deps: { markdownToPdf: async () => ({ ok: true }), sendFile: async () => ({ ok: true }) },
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /读不到文档/);
});
