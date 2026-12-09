import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-expect-error 通知渠道是 .mjs，没有类型声明
import { sendFile, webhookKey } from "../jobs/lib/notify/channels/wecom.mjs";

function notifyOf(): { wecom: { keyFile: string } } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-wecom-"));
  const keyFile = path.join(dir, "notify.json");
  fs.writeFileSync(keyFile, JSON.stringify({
    wecom: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=KEY123",
  }), "utf8");
  return { wecom: { keyFile } };
}

function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-file-"));
  const p = path.join(dir, "a.pdf");
  fs.writeFileSync(p, "%PDF-1.4 test", "utf8");
  return p;
}

test("webhookKey：从 send/upload 地址里取同一个 key", () => {
  assert.equal(webhookKey("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc"), "abc");
  assert.equal(webhookKey("https://x/upload_media?type=file&key=k-1"), "k-1");
  assert.equal(webhookKey("https://x/send"), "");
});

test("sendFile：先 upload_media 再发 msgtype=file", async () => {
  const notify = notifyOf();
  const filePath = tmpFile();
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetchMock = async (url: string, init: RequestInit) => {
    calls.push({ url, body: init.body });
    if (url.includes("upload_media")) {
      assert.ok(init.body instanceof FormData, "上传必须是 multipart");
      assert.match(url, /type=file/);
      assert.match(url, /key=KEY123/);
      return { ok: true, text: async () => JSON.stringify({ errcode: 0, media_id: "MEDIA1" }) };
    }
    return { ok: true, text: async () => JSON.stringify({ errcode: 0 }) };
  };

  const r = await sendFile({ notify, filePath, fileName: "1152593_原因分析.pdf" }, { fetch: fetchMock });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(String(calls[1]!.body)), {
    msgtype: "file",
    file: { media_id: "MEDIA1" },
  });
});

test("sendFile：上传报错 / 文件不存在都返回失败而不是抛", async () => {
  const notify = notifyOf();
  const filePath = tmpFile();

  const bad = await sendFile({ notify, filePath }, {
    fetch: async () => ({ ok: true, text: async () => JSON.stringify({ errcode: 40058, errmsg: "invalid media" }) }),
  });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /上传失败 errcode=40058/);

  const missing = await sendFile({ notify, filePath: path.join(os.tmpdir(), "nope-123.pdf") }, {
    fetch: async () => { throw new Error("不应发起请求"); },
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /文件不存在/);
});
