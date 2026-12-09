import fs from "node:fs";
import path from "node:path";
import { markdownToPdf } from "./pdf.ts";
import { docPage } from "../../src/api/doc.ts";
import { sendFile } from "./notify/channels/wecom.mjs";

/**
 * 完成通知的第二条：把《原因分析文档.md》作为文件发到企微。
 *
 * 为什么需要：通知里的「文档」链接是本机地址（127.0.0.1:8787），在手机上打不开；
 * 附件是微信原生的文件消息，4G 也能收到。
 *
 * 格式由 notify.docFile.format 决定：
 *  - pdf （默认）：本机 Edge/Chrome 打印，手机端可直接预览，最稳；
 *  - md         ：原样发 markdown，体积小、可复制，但手机端多半不支持预览；
 *  - html       ：发渲染好的网页（表格/代码/链接都在），手机端能不能打开看客户端。
 *
 * 约定：这里任何失败都只返回 {ok:false,error}，由 notify-drain 记一行日志——
 * 主通知已经发出去了，附件失败不能让任务失败或重发。
 */

export const DOC_FILE_FORMATS = ["pdf", "md", "html"];

/** 去掉文件名里的非法字符，控制长度（附件名会显示在企微消息卡片上） */
export function safeName(text, fallback = "原因分析") {
  const cleaned = String(text ?? "")
    .replace(/[\\/:*?"<>|\r\n]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || fallback).slice(0, 48).trim() || fallback;
}

/** 按格式落盘，返回最终文件信息；pdf 需要浏览器，md/html 直接写 */
async function buildFile({ format, markdown, doc, title, data, cfg, deps }) {
  const dir = path.join(data, "attachments");

  if (format === "md") {
    const outPath = path.join(dir, `${title}.md`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(outPath, markdown, "utf8");
    return { ok: true, path: outPath, bytes: fs.statSync(outPath).size, fileName: `${title}.md` };
  }

  if (format === "html") {
    const outPath = path.join(dir, `${title}.html`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(outPath, docPage(doc, markdown), "utf8");
    return { ok: true, path: outPath, bytes: fs.statSync(outPath).size, fileName: `${title}.html` };
  }

  const render = deps.markdownToPdf ?? markdownToPdf;
  const pdf = await render({
    markdown,
    relPath: doc,
    outPath: path.join(dir, `${title}.pdf`),
    browserPath: cfg.browserPath ?? "",
    timeoutMs: cfg.timeoutMs ?? 25_000,
  });
  if (!pdf?.ok) return { ok: false, error: pdf?.error ?? "PDF 生成失败" };
  return { ok: true, path: pdf.path, bytes: pdf.bytes ?? 0, fileName: `${title}.pdf` };
}

export async function sendDocFile(input) {
  const { notify, data, workspace, doc, label, log } = input;
  const deps = input.deps ?? {};
  const cfg = notify.docFile ?? {};
  if (cfg.enabled === false) return { ok: false, skipped: true };
  if (!doc || !workspace) return { ok: false, error: "没有文档产物" };

  const abs = path.resolve(workspace, doc);
  let markdown;
  try {
    markdown = fs.readFileSync(abs, "utf8");
  } catch (e) {
    return { ok: false, error: `读不到文档：${e instanceof Error ? e.message : String(e)}` };
  }

  const requested = String(cfg.format ?? "pdf").toLowerCase();
  const format = DOC_FILE_FORMATS.includes(requested) ? requested : "pdf";
  const title = safeName(label);
  const built = await buildFile({ format, markdown, doc, title, data, cfg, deps });
  if (!built.ok) return { ok: false, error: built.error };

  const send = deps.sendFile ?? sendFile;
  const sent = await send({ notify, filePath: built.path, fileName: built.fileName });
  if (!sent?.ok) return { ok: false, error: sent?.error ?? "文件发送失败" };
  log?.(`已附${format.toUpperCase()}：${built.fileName}（${Math.round((built.bytes ?? 0) / 1024)} KB）`);
  return { ok: true, path: built.path, bytes: built.bytes ?? 0, format };
}
