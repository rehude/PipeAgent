import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { ResolvedConfig } from "../config.ts";
import type { Logger } from "../log.ts";
import { Store, formatTime, nowIso } from "../store.ts";
import { renderDedupe } from "../prompt.ts";
import { createReminder } from "../remind.ts";
import { parseTimeText } from "../time.ts";
import { collectSeries, collectStats } from "../stats.ts";
import { handleChatRequest } from "./chat.ts";
import { startOpenCodeProxy } from "./oc-proxy.ts";
import { DOC_MIME, docPage, resolveWorkspaceFile } from "./doc.ts";
import { interruptBySavedServer } from "../runtime/opencode.ts";
import { isConsumerFresh, isPidAlive, readConsumerInfo, runDoctor, serveInfoPath } from "../doctor.ts";

const BODY_LIMIT = 1024 * 1024;

/** 控制台静态资源根目录（ui/ 与 src/api/ 同级） */
const UI_ROOT = path.resolve(fileURLToPath(new URL("../../ui/", import.meta.url)));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

type Ctx = {
  cfg: ResolvedConfig;
  store: Store;
  log: Logger;
  token: string;
  startedAt: number;
  /** opencode 官方 UI 的反代端口；0 = 未启用 */
  uiPort: number;
};

export function apiTokenPath(cfg: ResolvedConfig): string {
  return cfg.api.tokenFile || path.join(cfg.data, "api-token");
}

/** 读 token；没有就生成（0600），不写进仓库 */
export function ensureApiToken(cfg: ResolvedConfig): string {
  const file = apiTokenPath(cfg);
  try {
    const t = fs.readFileSync(file, "utf8").trim();
    if (t) return t;
  } catch { /* 首次启动 */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = randomBytes(24).toString("hex");
  fs.writeFileSync(file, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  return token;
}

function writePresence(cfg: ResolvedConfig, port: number): void {
  try {
    fs.mkdirSync(cfg.data, { recursive: true });
    fs.writeFileSync(serveInfoPath(cfg), JSON.stringify({
      pid: process.pid,
      at: nowIso(),
      host: cfg.api.host,
      port,
    }), "utf8");
  } catch { /* 写不进去不影响服务 */ }
}

const COOKIE_NAME = "pipeagent_session";

function readCookie(req: http.IncomingMessage, name: string): string {
  const raw = req.headers.cookie;
  if (!raw) return "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    const v = part.slice(i + 1).trim();
    try { return decodeURIComponent(v); } catch { return v; }
  }
  return "";
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * 鉴权：脚本用 `Authorization: Bearer`，浏览器用控制台页自动下发的 HttpOnly cookie。
 * 两者都不走 URL，避免 token 进历史记录 / 日志。
 */
function authorized(req: http.IncomingMessage, ctx: Ctx): boolean {
  if (ctx.cfg.api.auth === "none") return true;
  const header = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
  const bearer = header?.[1]?.trim() ?? "";
  if (bearer && safeEqual(bearer, ctx.token)) return true;
  const cookie = readCookie(req, COOKIE_NAME);
  return cookie !== "" && safeEqual(cookie, ctx.token);
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(text);
}

function fail(res: http.ServerResponse, status: number, code: string, message: string): void {
  json(res, status, { error: { code, message } });
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) throw new Error("请求体超过 1MB");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  let v: unknown;
  try {
    v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("请求体必须是 JSON 对象");
  return v as Record<string, unknown>;
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

function normalizeTime(raw: string, endOfDay = false): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw} ${endOfDay ? "23:59:59" : "00:00:00"}`;
  return parseTimeText(raw);
}

/**
 * 控制台静态资源：`/` 与 `/ui/*`。
 * 只做白名单目录内的文件读取，`..` 一律拒绝；这些文件不含密钥，
 * 因此不需要 token（接口本身仍然全部要求 token）。
 */
function resolveUiFile(pathname: string): string | null {
  let rel: string;
  if (pathname === "/" || pathname === "/ui") rel = "index.html";
  else if (pathname.startsWith("/ui/")) rel = pathname.slice(4) || "index.html";
  else return null;
  const abs = path.resolve(UI_ROOT, rel);
  if (abs !== UI_ROOT && !abs.startsWith(UI_ROOT + path.sep)) return null;
  return abs;
}

function sendStatic(res: http.ServerResponse, file: string, headers: Record<string, string> = {}): boolean {  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  res.writeHead(200, {
    "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    "content-length": String(stat.size),
    // 前端是活文件，改了就要生效；代价只是每次多读几 KB
    "cache-control": "no-cache",
    ...headers,
  });
  fs.createReadStream(file).on("error", () => res.end()).pipe(res);
  return true;
}

/** 只认本机回环：/doc 不做 token 校验，靠这条兜住（避免 api.host=0.0.0.0 时把文件暴露到局域网） */
function isLoopback(req: http.IncomingMessage): boolean {
  const ip = req.socket.remoteAddress ?? "";
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

/** 打开 workspace 内的文档：md 渲染成 HTML，图片/文本直接流出去 */
function sendDoc(res: http.ServerResponse, file: string, rel: string): void {
  const ext = path.extname(file).toLowerCase();
  const mime = DOC_MIME[ext] ?? "application/octet-stream";
  try {
    if (ext === ".md" || ext === ".markdown") {
      const body = docPage(rel, fs.readFileSync(file, "utf8"));
      res.writeHead(200, { "content-type": mime, "cache-control": "no-cache" });
      res.end(body);
      return;
    }
    const stat = fs.statSync(file);
    res.writeHead(200, {
      "content-type": mime,
      "content-length": String(stat.size),
      "cache-control": "no-cache",
    });
    fs.createReadStream(file).on("error", () => res.end()).pipe(res);
  } catch (e) {
    fail(res, 500, "read_failed", e instanceof Error ? e.message : String(e));
  }
}


/** 启动 HTTP 服务；port=0 时由系统分配（测试用） */
export async function startApi(opts: {
  cfg: ResolvedConfig;
  store: Store;
  log: Logger;
  host?: string;
  port?: number;
}): Promise<{ host: string; port: number; token: string; uiPort: number; close: () => Promise<void> }> {
  const token = ensureApiToken(opts.cfg);
  const host = opts.host ?? opts.cfg.api.host;
  const ctx: Ctx = { cfg: opts.cfg, store: opts.store, log: opts.log, token, startedAt: Date.now(), uiPort: 0 };

  const server = http.createServer((req, res) => {
    void handle(req, res, ctx).catch((e) => {
      ctx.log.error(`API ${req.method} ${req.url} 失败：${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) fail(res, 500, "internal", e instanceof Error ? e.message : String(e));
      else res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? opts.cfg.api.port, host, () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (opts.port ?? opts.cfg.api.port);
  writePresence(opts.cfg, port);
  const timer = setInterval(() => writePresence(opts.cfg, port), 15_000);

  // 官方 opencode Web UI 的反代（默认 api.port + 1；api.uiPort=-1 关闭）
  const wantUi = opts.cfg.api.uiPort < 0 ? 0 : (opts.cfg.api.uiPort || port + 1);
  let ui: Awaited<ReturnType<typeof startOpenCodeProxy>> | null = null;
  if (wantUi && wantUi !== port) {
    try {
      ui = await startOpenCodeProxy({ cfg: opts.cfg, log: opts.log, token, host, port: wantUi });
      ctx.uiPort = ui.port;
    } catch (e) {
      opts.log.warn(`对话界面代理未启动（端口 ${wantUi}）：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return {
    host,
    port,
    token,
    uiPort: ui?.port ?? 0,
    close: async () => {
      clearInterval(timer);
      if (ui) await ui.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        const p = serveInfoPath(opts.cfg);
        const j = JSON.parse(fs.readFileSync(p, "utf8")) as { pid?: number };
        if (Number(j.pid) === process.pid) fs.unlinkSync(p);
      } catch { /* 没写过或已被删 */ }
    },
  };
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, ctx: Ctx): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const method = req.method ?? "GET";
  const p = url.pathname.replace(/\/+$/, "") || "/";

  // 控制台静态资源：不需要凭据（不含任何密钥），但会顺手下发会话 cookie，
  // 让浏览器打开页面即已登录；接口本身仍然鉴权。
  if (method === "GET") {
    const file = resolveUiFile(p);
    if (file) {
      const headers: Record<string, string> = {};
      if (ctx.cfg.api.auth !== "none") {
        headers["set-cookie"] = `${COOKIE_NAME}=${encodeURIComponent(ctx.token)};`
          + " Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000";
      }
      if (sendStatic(res, file, headers)) return;
      fail(res, 404, "not_found", `静态文件不存在：${p}`);
      return;
    }
  }

  // 只读文档查看器：企微通知里的「文档：」链到这里（本机回环免 token）
  // 例：GET /doc?p=docs/客户bug/1152593_xxx/原因分析文档.md
  if (method === "GET" && p === "/doc") {
    if (!isLoopback(req)) {
      fail(res, 403, "forbidden", "文档查看只允许本机访问");
      return;
    }
    const rel = url.searchParams.get("p") ?? "";
    const file = resolveWorkspaceFile(ctx.cfg.workspace, rel);
    if (!file) {
      fail(res, 404, "not_found", `文档不存在，或不在 workspace 内 / 后缀不允许：${rel}`);
      return;
    }
    sendDoc(res, file, rel.replace(/\\/g, "/"));
    return;
  }

  if (!authorized(req, ctx)) {
    fail(res, 401, "unauthorized", "缺少或错误的凭据（Authorization: Bearer 或控制台会话 cookie）");
    return;
  }

  // 打开 opencode 官方 UI：先校验我们的凭据，再 302 到反代并带上一次性 k
  if (method === "GET" && p === "/chat/open") {
    if (!ctx.uiPort) {
      fail(res, 503, "ui_disabled", "对话界面代理未启动：端口可能被占用（可用 api.uiPort 指定或 -1 关闭）");
      return;
    }
    const hostHeader = String(req.headers.host ?? "");
    const hostname = hostHeader.startsWith("[")
      ? hostHeader.slice(0, hostHeader.indexOf("]") + 1)
      : (hostHeader.includes(":") ? hostHeader.slice(0, hostHeader.lastIndexOf(":")) : hostHeader);
    const target = `http://${hostname || "127.0.0.1"}:${ctx.uiPort}/?k=${encodeURIComponent(ctx.token)}`;
    res.writeHead(302, { location: target, "cache-control": "no-store" });
    res.end();
    return;
  }

  // 对话面板：包一层 opencode 的会话接口（统一鉴权、限定工作区、隐藏 serve 密码）
  const chat = await handleChatRequest({
    cfg: ctx.cfg,
    log: ctx.log,
    method,
    pathname: p,
    url,
    readBody: () => readJson(req),
  });
  if (chat) {
    json(res, chat.status, chat.body);
    return;
  }

  if (method === "GET" && p === "/health") {
    const info = readConsumerInfo(ctx.cfg);
    const counts: Record<string, number> = {};
    for (const c of ctx.store.counts()) counts[c.status] = c.n;
    json(res, 200, {
      ok: true,
      now: nowIso(),
      uptimeSeconds: Math.round((Date.now() - ctx.startedAt) / 1000),
      consumer: {
        pid: info?.pid ?? 0,
        at: info?.at ?? "",
        alive: info ? isPidAlive(info.pid) : false,
        fresh: info ? isConsumerFresh(info) : false,
        pollSeconds: info?.pollSeconds ?? 0,
      },
      queue: counts,
    });
    return;
  }

  if (method === "GET" && p === "/types") {
    json(res, 200, {
      items: Object.entries(ctx.cfg.types).map(([name, t]) => ({
        name,
        label: t.label,
        description: t.description,
        executor: t.executor,
        group: t.group || t.executor,
        enabled: t.enabled,
        timeoutSeconds: t.timeoutSeconds,
        dedupe: t.dedupe,
        followUps: t.followUps,
        payloadHint: t.payloadHint,
        payloadFields: t.payloadFields,
      })),
    });
    return;
  }

  if (p === "/tasks" && method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch (e) {
      fail(res, 400, "bad_body", e instanceof Error ? e.message : String(e));
      return;
    }
    const typeName = str(body.type);
    const type = ctx.cfg.types[typeName];
    if (!typeName || !type) {
      fail(res, 400, "invalid_type", `任务类型未注册：${typeName || "(空)"}（已注册：${Object.keys(ctx.cfg.types).join(", ")}）`);
      return;
    }
    if (!type.enabled) {
      fail(res, 400, "disabled_type", `任务类型已停用：${typeName}`);
      return;
    }
    const payload = obj(body.payload);
    const tpl = str(body.dedupe) || type.dedupe;
    let dedupeKey = "";
    let runAt: string | undefined;
    try {
      dedupeKey = tpl ? renderDedupe(tpl, payload) : "";
      runAt = str(body.runAt) ? parseTimeText(str(body.runAt)) : undefined;
    } catch (e) {
      fail(res, 400, "bad_field", e instanceof Error ? e.message : String(e));
      return;
    }
    try {
      const r = ctx.store.produce({
        type: typeName,
        payload,
        title: str(body.title),
        dedupeKey,
        dedupeScope: type.dedupeScope,
        runAt,
        priority: Number(body.priority ?? 0) || 0,
        parentId: str(body.parentId),
        maxAttempts: type.maxAttempts,
      });
      json(res, 201, { id: r.task.id, deduped: r.deduped, status: r.task.status, runAt: r.task.run_at });
    } catch (e) {
      fail(res, 409, "produce_failed", e instanceof Error ? e.message : String(e));
    }
    return;
  }

  if (p === "/tasks" && method === "GET") {
    const limitRaw = Number(url.searchParams.get("limit") ?? 50);
    const offsetRaw = Number(url.searchParams.get("offset") ?? 0);
    const limit = Math.min(500, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 50));
    const offset = Math.max(0, Number.isFinite(offsetRaw) ? offsetRaw : 0);
    const filter = {
      status: url.searchParams.get("status") ?? undefined,
      type: url.searchParams.get("type") ?? undefined,
      q: url.searchParams.get("q") ?? undefined,
    };
    const items = ctx.store.list({ ...filter, limit, offset });
    json(res, 200, { items, limit, offset, total: ctx.store.count(filter) });
    return;
  }

  if (p === "/events" && method === "GET") {
    const raw = Number(url.searchParams.get("limit") ?? 50);
    const limit = Math.min(500, Math.max(1, Number.isFinite(raw) ? raw : 50));
    json(res, 200, { items: ctx.store.recentEvents(limit) });
    return;
  }

  const taskMatch = /^\/tasks\/([^/]+)$/.exec(p);
  if (taskMatch) {
    const id = decodeURIComponent(taskMatch[1] as string);
    const task = ctx.store.get(id);
    if (!task) {
      fail(res, 404, "not_found", `任务不存在：${id}`);
      return;
    }
    if (method === "GET") {
      json(res, 200, {
        task,
        events: ctx.store.eventsOf(id),
        runs: ctx.store.runsOf(id),
        children: ctx.store.children(id),
      });
      return;
    }
  }

  const actionMatch = /^\/tasks\/([^/]+)\/(retry|cancel)$/.exec(p);
  if (actionMatch && method === "POST") {
    const id = decodeURIComponent(actionMatch[1] as string);
    const action = actionMatch[2];
    const task = ctx.store.get(id);
    if (!task) {
      fail(res, 404, "not_found", `任务不存在：${id}`);
      return;
    }
    if (action === "retry") {
      const r = ctx.store.retry(id);
      if (!r.ok) {
        fail(res, 409, "conflict", r.reason);
        return;
      }
      json(res, 200, { id, status: ctx.store.get(id)?.status ?? "pending" });
      return;
    }
    if (task.status === "running" && task.session_id) {
      await interruptBySavedServer(ctx.cfg, task.session_id);
    }
    const row = ctx.store.cancel(id);
    json(res, 200, { id, status: row?.status ?? "cancelled" });
    return;
  }

  const runMatch = /^\/run\/([^/]+)$/.exec(p);
  if (runMatch && method === "POST") {
    const typeName = decodeURIComponent(runMatch[1] as string);
    const type = ctx.cfg.types[typeName];
    if (!typeName || !type) {
      fail(res, 404, "invalid_type", `任务类型未注册：${typeName || "(空)"}`);
      return;
    }
    if (!type.enabled) {
      fail(res, 400, "disabled_type", `任务类型已停用：${typeName}`);
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch (e) {
      fail(res, 400, "bad_body", e instanceof Error ? e.message : String(e));
      return;
    }
    const payload = obj(body.payload);
    const tpl = str(body.dedupe) || type.dedupe;
    let dedupeKey = "";
    try {
      dedupeKey = tpl ? renderDedupe(tpl, payload) : "";
    } catch (e) {
      fail(res, 400, "bad_field", e instanceof Error ? e.message : String(e));
      return;
    }
    const r = ctx.store.produce({
      type: typeName,
      payload,
      title: str(body.title),
      dedupeKey,
      dedupeScope: type.dedupeScope,
      priority: Number(body.priority ?? 0) || 0,
      parentId: str(body.parentId),
      maxAttempts: type.maxAttempts,
    });

    // 已在跑 / 已终态：不再起 worker，直接回报当前状态
    if (r.deduped && r.task.status !== "pending" && r.task.status !== "failed") {
      json(res, 200, { taskId: r.task.id, status: r.task.status, deduped: true });
      return;
    }

    spawnWorker(ctx.cfg, r.task.id);

    const wantWait = url.searchParams.get("wait") === "1" || url.searchParams.get("wait") === "true";
    if (!wantWait) {
      json(res, 202, { taskId: r.task.id, status: "accepted", deduped: r.deduped });
      return;
    }
    const timeoutMs = Math.min(120_000, Math.max(1000, Number(url.searchParams.get("timeoutMs") ?? 15_000) || 15_000));
    const final = await waitTerminal(ctx.store, r.task.id, timeoutMs);
    if (!final) {
      json(res, 202, { taskId: r.task.id, status: "running", note: `超过 ${timeoutMs}ms 仍未结束，用 GET /tasks/${r.task.id} 继续查` });
      return;
    }
    json(res, 200, { taskId: final.id, status: final.status, result: final.result, error: final.error });
    return;
  }

  if (p === "/remind" && method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch (e) {
      fail(res, 400, "bad_body", e instanceof Error ? e.message : String(e));
      return;
    }
    try {
      const r = createReminder(ctx.cfg, ctx.store, {
        at: str(body.at),
        text: str(body.text),
        graceMinutes: body.graceMinutes === undefined ? undefined : Number(body.graceMinutes),
        title: str(body.title) || undefined,
      });
      json(res, 201, { id: r.task.id, at: r.task.run_at, deduped: r.deduped });
    } catch (e) {
      fail(res, 400, "bad_reminder", e instanceof Error ? e.message : String(e));
    }
    return;
  }

  if (p === "/stats" && method === "GET") {
    const toRaw = url.searchParams.get("to");
    const fromRaw = url.searchParams.get("from");
    let to: string;
    let from: string;
    try {
      to = toRaw ? normalizeTime(toRaw, true) : nowIso();
      from = fromRaw ? normalizeTime(fromRaw) : `${to.slice(0, 10)} 00:00:00`;
    } catch (e) {
      fail(res, 400, "bad_time", e instanceof Error ? e.message : String(e));
      return;
    }
    const db = new DatabaseSync(ctx.cfg.dbPath);
    try {
      json(res, 200, collectStats(db, from, to));
    } finally {
      db.close();
    }
    return;
  }

  if (p === "/stats/series" && method === "GET") {
    const raw = Number(url.searchParams.get("days") ?? 14);
    const days = Math.min(90, Math.max(1, Number.isFinite(raw) ? Math.floor(raw) : 14));
    const to = nowIso();
    const midnight = new Date(`${to.slice(0, 10)}T00:00:00`).getTime();
    const from = formatTime(new Date(midnight - (days - 1) * 86_400_000));
    const db = new DatabaseSync(ctx.cfg.dbPath);
    try {
      json(res, 200, { days, window: { from, to }, items: collectSeries(db, from, to) });
    } finally {
      db.close();
    }
    return;
  }

  if (p === "/doctor" && method === "GET") {
    json(res, 200, { checks: await runDoctor(ctx.cfg) });
    return;
  }

  fail(res, 404, "not_found", `未知接口：${method} ${p}`);
}

/** 一次性 worker：与 CLI `run-one` 同一条执行路径 */
function spawnWorker(cfg: ResolvedConfig, taskId: string): void {
  const cliFile = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const args = ["--no-warnings", cliFile, "run-one", "--task", taskId, "--config", cfg.configPath];
  if (cfg.localPath) args.push("--local", cfg.localPath);
  const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

async function waitTerminal(store: Store, id: string, timeoutMs: number): Promise<{ id: string; status: string; result: string; error: string } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = store.get(id);
    if (!t) return null;
    if (t.status !== "pending" && t.status !== "running") {
      return { id: t.id, status: t.status, result: t.result, error: t.error };
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}
