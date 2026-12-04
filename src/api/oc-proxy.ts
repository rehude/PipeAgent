import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import type { ResolvedConfig } from "../config.ts";
import type { Logger } from "../log.ts";

/**
 * opencode 官方 Web UI 的 loopback 反代。
 *
 * 为什么需要它：`opencode serve` 自带一个成熟的 Web UI，但 `/api/**` 要 Basic 密码，
 * 而 iframe 没法携带 Basic、资源又是绝对路径（不能挂到 /opencode/ 前缀下）。
 * 所以这里起一个「同源根路径」的小代理：自动注入 Basic，浏览器只面对一次性 token。
 */

const COOKIE = "pipeagent_oc";
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailers", "transfer-encoding", "upgrade",
]);

type Upstream = { port: number; auth: string };

function readUpstream(cfg: ResolvedConfig): Upstream | null {
  try {
    const raw = fs.readFileSync(path.join(cfg.data, "opencode-server.json"), "utf8");
    const j = JSON.parse(raw) as { port?: number; password?: string };
    if (!j.port || !j.password) return null;
    return {
      port: Number(j.port),
      auth: "Basic " + Buffer.from(`opencode:${j.password}`).toString("base64"),
    };
  } catch {
    return null;
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function readCookie(req: http.IncomingMessage, name: string): string {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    const v = part.slice(i + 1).trim();
    try { return decodeURIComponent(v); } catch { return v; }
  }
  return "";
}

function html(res: http.ServerResponse, status: number, title: string, detail: string): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>${title}</title>
<body style="margin:0;font:14px/1.7 system-ui,'Microsoft YaHei',sans-serif;color:#1f1f1f;background:#f5f5f5">
<div style="max-width:520px;margin:16vh auto;padding:24px 28px;background:#fff;border:1px solid #f0f0f0;border-radius:12px">
  <h2 style="margin:0 0 8px;font-size:17px">${title}</h2>
  <p style="margin:0;color:#595959">${detail}</p>
</div></body></html>`);
}

function htmlRetry(res: http.ServerResponse, title: string, detail: string): void {
  res.writeHead(503, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "retry-after": "2",
  });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="refresh" content="2">
<title>${title}</title>
<body style="margin:0;font:14px/1.7 system-ui,'Microsoft YaHei',sans-serif;color:#1f1f1f;background:#fafafa">
<div style="max-width:520px;margin:16vh auto;padding:24px 28px;background:#fff;border:1px solid #f0f0f0;border-radius:12px">
  <h2 style="margin:0 0 8px;font-size:17px">${title}</h2>
  <p style="margin:0;color:#595959">${detail}</p>
</div></body></html>`);
}

function proxyHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  up: Upstream,
  log: Logger,
): void {
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  for (const h of HOP_BY_HOP) delete headers[h];
  headers.authorization = up.auth;
  headers.host = `127.0.0.1:${up.port}`;

  const upstream = http.request({
    host: "127.0.0.1",
    port: up.port,
    method: req.method,
    path: req.url,
    headers,
  }, (r) => {
    const out: http.OutgoingHttpHeaders = { ...r.headers };
    // 允许被 iframe 嵌入；其余安全头原样保留
    delete out["x-frame-options"];
    res.writeHead(r.statusCode ?? 502, out);
    r.pipe(res);
  });
  upstream.on("error", (e) => {
    log.warn(`opencode UI 代理失败：${e.message}`);
    if (res.headersSent) res.end();
    else html(res, 502, "opencode 界面暂不可用", "执行引擎没有响应，稍后刷新；任务与其它页面不受影响。");
  });
  req.pipe(upstream);
}

function proxyUpgrade(
  req: http.IncomingMessage,
  socket: import("node:stream").Duplex,
  head: Buffer,
  up: Upstream,
): void {
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  for (const h of HOP_BY_HOP) delete headers[h];
  headers.authorization = up.auth;
  headers.host = `127.0.0.1:${up.port}`;

  const upstream = http.request({
    host: "127.0.0.1",
    port: up.port,
    method: req.method,
    path: req.url,
    headers,
  });
  upstream.on("upgrade", (r, upSocket, upHead) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\n");
    for (let i = 0; i < r.rawHeaders.length; i += 2) {
      socket.write(`${r.rawHeaders[i]}: ${r.rawHeaders[i + 1]}\r\n`);
    }
    socket.write("\r\n");
    if (upHead?.length) socket.write(upHead);
    if (head?.length) upSocket.write(head);
    upSocket.pipe(socket);
    socket.pipe(upSocket);
    upSocket.on("error", () => socket.destroy());
    socket.on("error", () => upSocket.destroy());
  });
  upstream.on("error", () => socket.destroy());
  upstream.end();
}

export async function startOpenCodeProxy(opts: {
  cfg: ResolvedConfig;
  log: Logger;
  token: string;
  host: string;
  port: number;
}): Promise<{ host: string; port: number; close: () => Promise<void> }> {
  const { cfg, log, token } = opts;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    // 一次性 token → cookie（控制台 /chat/open 302 到这里）
    const k = url.searchParams.get("k");
    if (k) {
      if (!safeEqual(k, token)) {
        html(res, 401, "链接无效", "这个对话入口已失效，回控制台重新打开。");
        return;
      }
      url.searchParams.delete("k");
      const qs = url.searchParams.toString();
      res.writeHead(302, {
        location: url.pathname + (qs ? `?${qs}` : ""),
        "set-cookie": [
          `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`,
          // 默认中文；用户可在官方界面里自己改
          "oc_locale=zh; Path=/; SameSite=Lax; Max-Age=31536000",
        ],
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    const session = readCookie(req, COOKIE);
    if (!session || !safeEqual(session, token)) {
      html(res, 401, "需要从控制台进入", "请打开控制台的「对话」页；这个入口不接受直接访问。");
      return;
    }

    const up = readUpstream(cfg);
    if (!up) {
      htmlRetry(res, "正在启动执行引擎", "opencode serve 还没就绪，通常几秒内完成；页面会自动重试。");
      return;
    }
    proxyHttp(req, res, up, log);
  });

  server.on("upgrade", (req, socket, head) => {
    const session = readCookie(req, COOKIE);
    if (!session || !safeEqual(session, token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    const up = readUpstream(cfg);
    if (!up) { socket.destroy(); return; }
    proxyUpgrade(req, socket, head, up);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : opts.port;

  return {
    host: opts.host,
    port,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
