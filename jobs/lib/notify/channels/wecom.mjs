import fs from "node:fs";
import path from "node:path";

/**
 * 企微渠道：读 notify.json（{"wecom":"https://qyapi.weixin.qq.com/..."}），发 markdown。
 * 密钥文件沿用旧位置，由配置 notify.wecom.keyFile 指定，不进 git。
 *
 * 另外支持发「文件」消息（msgtype=file）：先 upload_media 拿 media_id 再发一条，
 * 手机端可直接预览 PDF —— 本机链接（127.0.0.1）在手机上打不开，附件是跨端方案。
 */

export const name = "wecom";

function readWebhook(keyFile) {
  const j = JSON.parse(fs.readFileSync(keyFile, "utf8"));
  const url = typeof j.wecom === "string" ? j.wecom.trim() : "";
  if (!url) throw new Error(`notify.json 里没有 wecom 字段：${keyFile}`);
  return url;
}

/** send 与 upload 共用同一个 key（在 webhook 地址的 query 里） */
export function webhookKey(hookUrl) {
  return /[?&]key=([^&\s]+)/.exec(String(hookUrl ?? ""))?.[1] ?? "";
}

export async function send({ notify, title, markdown }) {
  try {
    const url = readWebhook(notify.wecom.keyFile);
    const content = `${title ? `**${title}**\n` : ""}${markdown}`.slice(0, 4000);
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ msgtype: "markdown", markdown: { content } }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${text.slice(0, 200)}` };
    const j = JSON.parse(text || "{}");
    if (typeof j.errcode === "number" && j.errcode !== 0) {
      return { ok: false, error: `errcode=${j.errcode} ${j.errmsg ?? ""}`.trim() };
    }
    return { ok: true, error: "" };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 发文件：upload_media(type=file) → msgtype=file。
 * deps.fetch 仅供测试注入，生产用全局 fetch。
 */
export async function sendFile({ notify, filePath, fileName }, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  try {
    const hook = readWebhook(notify.wecom.keyFile);
    const key = webhookKey(hook);
    if (!key) return { ok: false, error: "webhook 地址里没有 key" };
    if (!fs.existsSync(filePath)) return { ok: false, error: `文件不存在：${filePath}` };

    const buf = fs.readFileSync(filePath);
    const form = new FormData();
    form.append("media", new Blob([buf]), fileName || path.basename(filePath));

    const upRes = await fetchImpl(
      `https://qyapi.weixin.qq.com/cgi-bin/webhook/upload_media?key=${encodeURIComponent(key)}&type=file`,
      { method: "POST", body: form, signal: AbortSignal.timeout(30_000) },
    );
    const upText = await upRes.text();
    if (!upRes.ok) return { ok: false, error: `上传 HTTP ${upRes.status} ${upText.slice(0, 160)}` };
    const up = JSON.parse(upText || "{}");
    if (typeof up.errcode === "number" && up.errcode !== 0) {
      return { ok: false, error: `上传失败 errcode=${up.errcode} ${up.errmsg ?? ""}`.trim() };
    }
    if (!up.media_id) return { ok: false, error: "上传返回没有 media_id" };

    const res = await fetchImpl(hook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ msgtype: "file", file: { media_id: up.media_id } }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${text.slice(0, 200)}` };
    const j = JSON.parse(text || "{}");
    if (typeof j.errcode === "number" && j.errcode !== 0) {
      return { ok: false, error: `errcode=${j.errcode} ${j.errmsg ?? ""}`.trim() };
    }
    return { ok: true, error: "" };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
