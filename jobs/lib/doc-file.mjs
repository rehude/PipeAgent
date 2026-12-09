import fs from "node:fs";
import path from "node:path";
import { markdownToPdf } from "./pdf.ts";
import { sendFile } from "./notify/channels/wecom.mjs";

/**
 * 完成通知的第二条：把《原因分析文档.md》转成 PDF 发到企微。
 *
 * 为什么需要：通知里的「文档」链接是本机地址（127.0.0.1:8787），在手机上打不开；
 * 附件是微信原生的文件消息，手机上点开就能预览 PDF，4G 也能看。
 *
 * 约定：这里任何失败都只返回 {ok:false,error}，由 notify-drain 记一行日志——
 * 主通知已经发出去了，附件失败不能让任务失败或重发。
 */

/** 去掉文件名里的非法字符，控制长度（附件名会显示在企微消息卡片上） */
export function safeName(text, fallback = "原因分析") {
  const cleaned = String(text ?? "")
    .replace(/[\\/:*?"<>|\r\n]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || fallback).slice(0, 48).trim() || fallback;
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

  const title = safeName(label);
  const outPath = path.join(data, "pdf", `${title}.pdf`);
  const render = deps.markdownToPdf ?? markdownToPdf;
  const pdf = await render({
    markdown,
    relPath: doc,
    outPath,
    browserPath: cfg.browserPath ?? "",
    timeoutMs: cfg.timeoutMs ?? 25_000,
  });
  if (!pdf?.ok) return { ok: false, error: pdf?.error ?? "PDF 生成失败" };

  const send = deps.sendFile ?? sendFile;
  const sent = await send({ notify, filePath: pdf.path, fileName: `${title}.pdf` });
  if (!sent?.ok) return { ok: false, error: sent?.error ?? "文件发送失败" };
  log?.(`已附 PDF：${title}.pdf（${Math.round((pdf.bytes ?? 0) / 1024)} KB）`);
  return { ok: true, path: pdf.path, bytes: pdf.bytes ?? 0 };
}
