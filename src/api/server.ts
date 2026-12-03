import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { ResolvedConfig } from "../config.ts";
import type { Logger } from "../log.ts";
import { Store, nowIso } from "../store.ts";
import { renderDedupe } from "../prompt.ts";
import { createReminder } from "../remind.ts";
import { parseTimeText } from "../time.ts";
import { collectStats } from "../stats.ts";
import { interruptBySavedServer } from "../runtime/opencode.ts";
import { isConsumerFresh, isPidAlive, readConsumerInfo, serveInfoPath } from "../doctor.ts";

const BODY_LIMIT = 1024 * 1024;

type Ctx = {
  cfg: ResolvedConfig;
  store: Store;
  log: Logger;
  token: string;
  startedAt: number;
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

function authorized(req: http.IncomingMessage, token: string): boolean {
  const raw = req.headers.authorization ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(raw);
  if (!m) return false;
  const got = Buffer.from((m[1] ?? "").trim());
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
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

/** 启动 HTTP 服务；port=0 时由系统分配（测试用） */
export async function startApi(opts: {
  cfg: ResolvedConfig;
  store: Store;
  log: Logger;
  host?: string;
  port?: number;
}): Promise<{ host: string; port: number; token: string; close: () => Promise<void> }> {
  const token = ensureApiToken(opts.cfg);
  const host = opts.host ?? opts.cfg.api.host;
  const ctx: Ctx = { cfg: opts.cfg, store: opts.store, log: opts.log, token, startedAt: Date.now() };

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

  return {
    host,
    port,
    token,
    close: async () => {
      clearInterval(timer);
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

  if (!authorized(req, ctx.token)) {
    fail(res, 401, "unauthorized", "缺少或错误的 Authorization: Bearer <token>");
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
        executor: t.executor,
        group: t.group || t.executor,
        enabled: t.enabled,
        timeoutSeconds: t.timeoutSeconds,
        dedupe: t.dedupe,
        followUps: t.followUps,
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
    const items = ctx.store.list({
      status: url.searchParams.get("status") ?? undefined,
      type: url.searchParams.get("type") ?? undefined,
      limit,
      offset,
    });
    json(res, 200, { items, limit, offset });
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
