import fs from "node:fs";

/**
 * 企微渠道：读 notify.json（{"wecom":"https://qyapi.weixin.qq.com/..."}），发 markdown。
 * 密钥文件沿用旧位置，由配置 notify.wecom.keyFile 指定，不进 git。
 */

export const name = "wecom";

function readWebhook(keyFile) {
  const j = JSON.parse(fs.readFileSync(keyFile, "utf8"));
  const url = typeof j.wecom === "string" ? j.wecom.trim() : "";
  if (!url) throw new Error(`notify.json 里没有 wecom 字段：${keyFile}`);
  return url;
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
