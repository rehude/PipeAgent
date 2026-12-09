import fs from "node:fs";
import path from "node:path";

/**
 * 只读文档查看器：给企微通知里的「文档：」链接用。
 *
 * 存在的理由：企微 markdown 不支持 `file://`（多数客户端会拦掉本地协议），
 * 而 `vscode://` 一类自定义协议依赖客户端放行；走本机 HTTP 最稳：
 * `http://127.0.0.1:8787/doc?p=docs/客户bug/xxx/原因分析文档.md`
 *
 * 安全边界：
 *  - 只允许 workspace 目录内的文件（`..`、绝对路径越界一律拒绝）；
 *  - 只允许白名单后缀（markdown / 文本 / 常见图片）；
 *  - 服务端只对本机回环地址放行（见 server.ts 的 /doc 路由）。
 */

/** 允许通过 /doc 打开的扩展名 */
export const DOC_EXTS = [".md", ".markdown", ".txt", ".json", ".log", ".png", ".jpg", ".jpeg", ".gif", ".svg"];

export const DOC_MIME: Record<string, string> = {
  ".md": "text/html; charset=utf-8",
  ".markdown": "text/html; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

/** 相对路径 → workspace 内的绝对路径；不合法返回 null */
export function resolveWorkspaceFile(workspace: string, rel: string): string | null {
  const clean = String(rel ?? "").trim().replace(/\\/g, "/");
  if (!clean || clean.includes("\0")) return null;
  if (path.isAbsolute(clean)) return null;
  const root = path.resolve(workspace);
  const abs = path.resolve(root, clean);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  const ext = path.extname(abs).toLowerCase();
  if (!DOC_EXTS.includes(ext)) return null;
  try {
    if (!fs.statSync(abs).isFile()) return null;
  } catch {
    return null;
  }
  return abs;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 行内：代码、粗体、链接（先转义再替换，避免文档里的 HTML 生效） */
function inline(text: string): string {
  let out = escapeHtml(text);
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(
    /\[([^\]]+)\]\(([^)\s]+)\)/g,
    '<a href="$2" target="_blank" rel="noreferrer">$1</a>',
  );
  return out;
}

const LIST_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const TABLE_RE = /^\s*\|/;

/**
 * 够用就好的 markdown → HTML：标题 / 列表 / 表格 / 代码块 / 引用 / 分割线 / 段落。
 * 不引依赖（本项目只带 yaml），所以刻意只覆盖分析文档实际用到的写法。
 */
export function renderMarkdown(md: string): string {
  const lines = String(md ?? "").split(/\r?\n/);
  const out: string[] = [];
  let listType = ""; // ul | ol
  let inCode = false;
  let code: string[] = [];

  const closeList = (): void => {
    if (listType) {
      out.push(`</${listType}>`);
      listType = "";
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    if (inCode) {
      if (/^\s*```/.test(line)) {
        out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
        inCode = false;
        code = [];
      } else {
        code.push(line);
      }
      continue;
    }
    if (/^\s*```/.test(line)) {
      closeList();
      inCode = true;
      code = [];
      continue;
    }

    if (!line.trim()) {
      closeList();
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      closeList();
      const level = heading[1]!.length;
      out.push(`<h${level}>${inline(heading[2] ?? "")}</h${level}>`);
      continue;
    }

    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) {
      closeList();
      out.push("<hr>");
      continue;
    }

    if (TABLE_RE.test(line)) {
      closeList();
      const rows: string[][] = [];
      while (i < lines.length && TABLE_RE.test(lines[i] ?? "")) {
        const raw = (lines[i] ?? "").trim().replace(/^\|/, "").replace(/\|$/, "");
        const cells = raw.split("|").map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells);
        i++;
      }
      i--;
      if (rows.length > 0) {
        const [head, ...body] = rows;
        out.push("<table><thead><tr>" + (head ?? []).map((c) => `<th>${inline(c)}</th>`).join("") + "</tr></thead><tbody>");
        for (const r of body) out.push("<tr>" + r.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>");
        out.push("</tbody></table>");
      }
      continue;
    }

    if (/^\s*>/.test(line)) {
      closeList();
      out.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ""))}</blockquote>`);
      continue;
    }

    const listItem = LIST_RE.exec(line);
    if (listItem) {
      const want = /^\s*\d/.test(line) ? "ol" : "ul";
      if (listType !== want) {
        closeList();
        listType = want;
        out.push(`<${want}>`);
      }
      out.push(`<li>${inline(line.replace(LIST_RE, ""))}</li>`);
      continue;
    }

    closeList();
    // 连续非空行合并成一段，避免每行一个 <p>
    const para: string[] = [line];
    while (i + 1 < lines.length) {
      const next = lines[i + 1] ?? "";
      if (!next.trim() || /^(#{1,6})\s+/.test(next) || LIST_RE.test(next) || TABLE_RE.test(next)
        || /^\s*(?:```|>|---+)/.test(next)) break;
      para.push(next);
      i++;
    }
    out.push(`<p>${para.map(inline).join("<br>")}</p>`);
  }

  if (inCode) out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
  closeList();
  return out.join("\n");
}

const PAGE_CSS = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 28px 20px 60px; font: 15px/1.7 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
       color: #1f2328; background: #fff; }
main { max-width: 920px; margin: 0 auto; }
.doc-meta { margin: 0 0 20px; padding: 8px 12px; border-radius: 6px; background: #f6f8fa;
            color: #57606a; font-size: 12px; word-break: break-all; }
h1 { font-size: 22px; margin: 24px 0 12px; }
h2 { font-size: 18px; margin: 22px 0 10px; padding-bottom: 4px; border-bottom: 1px solid #e5e7eb; }
h3 { font-size: 16px; margin: 18px 0 8px; }
h4,h5,h6 { font-size: 15px; margin: 14px 0 6px; }
p, li { margin: 6px 0; }
ul, ol { padding-left: 22px; }
code { padding: 1px 5px; border-radius: 4px; background: #f2f4f7; font: 13px/1.6 Consolas, "Courier New", monospace; }
pre { padding: 12px 14px; overflow: auto; border-radius: 6px; background: #f6f8fa; }
pre code { padding: 0; background: none; }
blockquote { margin: 8px 0; padding: 2px 12px; border-left: 3px solid #d0d7de; color: #57606a; }
table { border-collapse: collapse; margin: 10px 0; width: 100%; font-size: 14px; }
th, td { border: 1px solid #d0d7de; padding: 6px 8px; text-align: left; vertical-align: top; }
th { background: #f6f8fa; }
a { color: #0969da; }
hr { border: none; border-top: 1px solid #e5e7eb; margin: 18px 0; }
@media (prefers-color-scheme: dark) {
  body { color: #e6edf3; background: #0d1117; }
  .doc-meta, pre, code, th { background: #161b22; }
  .doc-meta { color: #8b949e; }
  h2, th, td, hr { border-color: #30363d; }
  a { color: #58a6ff; }
  blockquote { color: #8b949e; border-color: #30363d; }
}`;

/** 包一层 HTML 页面（带路径与刷新时间，方便确认看的是哪份） */
export function docPage(rel: string, markdown: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(path.basename(rel))}</title>
<style>${PAGE_CSS}</style>
</head><body><main>
<div class="doc-meta">${escapeHtml(rel)}</div>
${renderMarkdown(markdown)}
</main></body></html>`;
}
