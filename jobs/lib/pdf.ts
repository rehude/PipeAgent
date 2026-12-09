import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { docPage } from "../../src/api/doc.ts";

/**
 * markdown → PDF：用本机 Edge/Chrome 的 headless 打印。
 *
 * 为什么走浏览器：项目不带 markdown/PDF 依赖，而 Edge 是 Windows 自带，
 * 打印出来的效果和 `/doc` 网页完全一致（表格、代码块、中文都正常）。
 * 失败一律返回 { ok:false, error }，由调用方决定「不发附件」而不是让通知失败。
 */

const CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
];

/** 找浏览器：显式配置 > 环境变量 > 常见安装路径 */
export function findBrowser(explicit = ""): string {
  const fromEnv = (process.env.PIPEAGENT_BROWSER ?? "").trim();
  for (const p of [explicit.trim(), fromEnv, ...CANDIDATES]) {
    if (!p) continue;
    try {
      if (fs.existsSync(p)) return p;
    } catch { /* 路径非法就当没配 */ }
  }
  return "";
}

export type PdfResult = { ok: boolean; path?: string; bytes?: number; error?: string };

/** 把 markdown 渲染成 PDF。outPath 的同名 .html 会留在旁边，方便排查打印效果 */
export async function markdownToPdf(input: {
  markdown: string;
  /** 文档相对路径，写进页头，便于确认是哪份 */
  relPath: string;
  outPath: string;
  browserPath?: string;
  timeoutMs?: number;
}): Promise<PdfResult> {
  const browser = findBrowser(input.browserPath ?? "");
  if (!browser) return { ok: false, error: "没找到 Edge/Chrome（可用 notify.docFile.browserPath 指定）" };

  const htmlPath = input.outPath.replace(/\.pdf$/i, "") + ".html";
  try {
    fs.mkdirSync(path.dirname(input.outPath), { recursive: true });
    fs.writeFileSync(htmlPath, docPage(input.relPath, input.markdown), "utf8");
  } catch (e) {
    return { ok: false, error: `写临时 HTML 失败：${e instanceof Error ? e.message : String(e)}` };
  }

  const profileDir = path.join(os.tmpdir(), "pipeagent-pdf-profile");
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--no-pdf-header-footer",
    `--user-data-dir=${profileDir}`,
    `--print-to-pdf=${input.outPath}`,
    pathToFileURL(htmlPath).href,
  ];

  const timeoutMs = Math.max(3000, input.timeoutMs ?? 25_000);
  const code = await new Promise<number>((resolve) => {
    const child = spawn(browser, args, { windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => { child.kill(); resolve(-1); }, timeoutMs);
    child.once("error", () => { clearTimeout(timer); resolve(-2); });
    child.once("exit", (c) => { clearTimeout(timer); resolve(c ?? 0); });
  });

  if (code === -1) return { ok: false, error: `打印超时（>${Math.round(timeoutMs / 1000)}s）` };
  if (code === -2) return { ok: false, error: "启动浏览器失败" };
  try {
    const stat = fs.statSync(input.outPath);
    if (stat.size < 1000) return { ok: false, error: `PDF 生成异常（${stat.size} 字节）` };
    return { ok: true, path: input.outPath, bytes: stat.size };
  } catch {
    return { ok: false, error: `PDF 没生成（exit=${code}）` };
  }
}
