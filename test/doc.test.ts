import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DOC_EXTS, docPage, renderMarkdown, resolveWorkspaceFile } from "../src/api/doc.ts";

function workspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-doc-"));
  fs.mkdirSync(path.join(root, "docs", "客户bug", "1152593_x"), { recursive: true });
  return root;
}

test("resolveWorkspaceFile：只放行 workspace 内的白名单后缀", () => {
  const ws = workspace();
  const rel = "docs/客户bug/1152593_x/原因分析文档.md";
  fs.writeFileSync(path.join(ws, rel), "# t\n", "utf8");

  assert.equal(resolveWorkspaceFile(ws, rel), path.join(ws, rel));
  assert.equal(resolveWorkspaceFile(ws, "docs\\客户bug\\1152593_x\\原因分析文档.md"), path.join(ws, rel), "反斜杠也认");
  assert.equal(resolveWorkspaceFile(ws, "docs/../../secret.md"), null, "路径穿越拒绝");
  assert.equal(resolveWorkspaceFile(ws, "/etc/passwd"), null, "绝对路径拒绝");
  assert.equal(resolveWorkspaceFile(ws, "docs/missing.md"), null, "不存在返回 null");
  assert.equal(resolveWorkspaceFile(ws, "config.yaml"), null, "后缀不在白名单");

  assert.ok(DOC_EXTS.includes(".md"));
});

test("renderMarkdown：标题 / 列表 / 表格 / 代码 / 链接，且转义 HTML", () => {
  const html = renderMarkdown([
    "# 标题",
    "",
    "根因：**缓存**没清，见 `WorkcellMediaCache`。",
    "",
    "- 第一条",
    "- 第二条",
    "",
    "| 表 | 值 |",
    "| --- | --- |",
    "| a | `b` |",
    "",
    "```sql",
    "select * from t where x < 1",
    "```",
    "",
    "> 引用",
    "",
    "[链接](https://example.com/a?b=1)",
    "",
    "<script>alert(1)</script>",
  ].join("\n"));

  assert.match(html, /<h1>标题<\/h1>/);
  assert.match(html, /<strong>缓存<\/strong>/);
  assert.match(html, /<code>WorkcellMediaCache<\/code>/);
  assert.match(html, /<ul>\s*<li>第一条<\/li>/);
  assert.match(html, /<table><thead><tr><th>表<\/th>/);
  assert.match(html, /<pre><code>select \* from t where x &lt; 1<\/code><\/pre>/, "代码块内容转义");
  assert.match(html, /<blockquote>引用<\/blockquote>/);
  assert.match(html, /<a href="https:\/\/example.com\/a\?b=1" target="_blank"/);
  assert.doesNotMatch(html, /<script>/, "文档里的 HTML 不能生效");
});

test("docPage：带上文件名与相对路径，方便确认看的是哪份", () => {
  const page = docPage("docs/客户bug/1_x/原因分析文档.md", "# 你好\n");
  assert.match(page, /<!doctype html>/);
  assert.match(page, /docs\/客户bug\/1_x\/原因分析文档\.md/);
  assert.match(page, /<h1>你好<\/h1>/);
});
