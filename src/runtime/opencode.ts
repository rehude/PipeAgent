import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { ResolvedConfig } from "../config.ts";
import type { Logger } from "../log.ts";
import type { TokenUsage } from "../exec.ts";
import { zeroTokens } from "../exec.ts";

type Saved = { port: number; password: string; pid: number; at: string; workdir: string; configHash: string };

type ChatMessage = {
  id?: string;
  type?: string;
  finish?: string;
  time?: { created?: number };
  content?: Array<{ type?: string; text?: string }>;
};

export type RunResult = {
  status: "ok" | "timeout" | "failed";
  outcome: string;
  text: string;
  cost: number;
  tokens: TokenUsage;
  model: string;
  messages: ChatMessage[];
};

export type SessionInfo = {
  outcome: string;
  cost: number;
  tokens: TokenUsage;
  model: string;
};

/** 跨会话列表用的精简会话信息 */
export type OpenSession = {
  id: string;
  title: string;
  dir: string;
  outcome: string;
  updated: number;
};

/** serve 事件流的一帧（只关心 type 与 data.sessionID 等少数字段） */
export type ServerEvent = {
  type?: string;
  data?: Record<string, unknown>;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function basic(password: string): string {
  return "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
}

export function resolveOpencodeExe(): string {
  const fromEnv = process.env.OPENCODE_BIN;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const appData = process.env.APPDATA ?? "";
  const candidates = [
    path.join(appData, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  for (const name of process.platform === "win32" ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"]) {
    const found = which(name);
    if (found) return found;
  }
  throw new Error("找不到 opencode 可执行文件：设置 OPENCODE_BIN 或把 opencode 放进 PATH");
}

function which(name: string): string | null {
  const pathVar = process.env.PATH ?? "";
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    } catch { /* ignore */ }
  }
  return null;
}

export function terminatePid(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 15_000, windowsHide: true });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {
    try { process.kill(pid); } catch { /* 已经退出 */ }
  }
}

/**
 * opencode 运行时（第一个 AgentRuntime 实现）。
 *  - serve 按需启动、跨命令复用（server.json + 健康检查）
 *  - 一条任务一个会话
 *  - 完成判定：不是活跃 + 待处理为空 + 连续两次确认
 */
export class OpenCodeRuntime {
  private cfg: ResolvedConfig;
  private log: Logger;
  private serverFile: string;
  private serveLog: string;
  private base = "";
  private auth = "";
  private child: ChildProcess | null = null;
  private startedHere = false;
  private configHash: string;

  constructor(cfg: ResolvedConfig, log: Logger) {
    this.cfg = cfg;
    this.log = log;
    this.serverFile = path.join(cfg.data, "opencode-server.json");
    this.serveLog = path.join(cfg.logDir, "opencode-serve.log");
    this.configHash = createHash("sha256")
      .update([
        this.permissionsContent(),
        path.resolve(cfg.workspace),
        path.resolve(cfg.code.mirrors),
        path.resolve(cfg.code.repos),
      ].join("|"))
      .digest("hex")
      .slice(0, 16);
  }

  get owned(): boolean { return this.startedHere && this.child !== null; }
  get url(): string { return this.base || "(未启动)"; }
  get attachCommand(): string { return this.base ? `opencode --server ${this.base}` : "(未启动)"; }

  private permissionsContent(): string {
    const file = path.isAbsolute(this.cfg.runtime.permissions)
      ? this.cfg.runtime.permissions
      : path.resolve(this.cfg.rootDir, this.cfg.runtime.permissions);
    let text = "{}";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      this.log.warn(`权限文件读不到（按空配置继续）：${file}`);
    }
    return text.replaceAll("${workspace}", this.cfg.workspace.replace(/\\/g, "/"));
  }

  private builtEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      OPENCODE_CONFIG_CONTENT: this.permissionsContent(),
      PIPEAGENT_DATA: this.cfg.data,
      PIPEAGENT_MIRRORS: this.cfg.code.mirrors,
      PIPEAGENT_REPOS: this.cfg.code.repos,
    };
    // 把项目自带的 tools 放到 PATH 最前，模型可以直接调 gread
    const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    const dirs = [path.join(this.cfg.rootDir, "tools")];
    env[key] = [...dirs, env[key] ?? ""].filter(Boolean).join(path.delimiter);
    return env;
  }

  private readSaved(): Saved | null {
    try {
      const j = JSON.parse(fs.readFileSync(this.serverFile, "utf8")) as Partial<Saved>;
      if (j.port && j.password) return j as Saved;
    } catch { /* ignore */ }
    return null;
  }

  private save(port: number, password: string): void {
    try {
      fs.mkdirSync(this.cfg.data, { recursive: true });
      const saved: Saved = {
        port, password, pid: this.child?.pid ?? 0, at: new Date().toISOString(),
        workdir: path.resolve(this.cfg.workspace), configHash: this.configHash,
      };
      fs.writeFileSync(this.serverFile, JSON.stringify(saved), "utf8");
    } catch { /* 记不下来不影响运行 */ }
  }

  private async health(port: number, password: string): Promise<boolean> {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/provider`, {
        headers: { Authorization: basic(password) },
        signal: AbortSignal.timeout(4000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async healthRetry(port: number, password: string): Promise<boolean> {
    if (await this.health(port, password)) return true;
    await sleep(1000);
    return await this.health(port, password);
  }

  private useSaved(saved: Saved): void {
    this.base = `http://127.0.0.1:${saved.port}`;
    this.auth = basic(saved.password);
  }

  /**
   * 只连「已经保存的」serve，不启动、不重启、不改它的配置。
   * 给 MCP / 只读查询用：serve 没跑就返回 false，由调用方给出可读提示。
   */
  attachSaved(): boolean {
    const saved = this.readSaved();
    if (!saved) return false;
    this.useSaved(saved);
    return true;
  }

  private async tryReuse(): Promise<boolean> {
    const saved = this.readSaved();
    if (!saved) return false;
    if (!(await this.healthRetry(saved.port, saved.password))) {
      terminatePid(saved.pid);
      try { fs.unlinkSync(this.serverFile); } catch { /* ignore */ }
      return false;
    }
    this.useSaved(saved);
    if (saved.configHash === this.configHash) return true;

    // 配置/工作区变了：没有活跃会话就重启，否则先复用，等空闲后由下一次启动处理
    try {
      const active = await this.activeSessions();
      if (active.size > 0) {
        this.log.warn(`opencode serve 配置已变化，但还有 ${active.size} 个活跃会话；先复用`);
        return true;
      }
    } catch { /* 读不到活跃会话时按空闲处理 */ }
    this.log.info("opencode serve 配置已变化且无活跃会话，重启");
    terminatePid(saved.pid);
    try { fs.unlinkSync(this.serverFile); } catch { /* ignore */ }
    this.base = "";
    this.auth = "";
    return false;
  }

  private async portFree(port: number): Promise<boolean> {
    const net = await import("node:net");
    return await new Promise<boolean>((resolve) => {
      const srv = net.createServer();
      srv.once("error", () => resolve(false));
      srv.once("listening", () => srv.close(() => resolve(true)));
      srv.listen(port, "127.0.0.1");
    });
  }

  private rotateServeLog(): void {
    const max = 10 * 1024 * 1024;
    try {
      if (fs.statSync(this.serveLog).size < max) return;
      const old = `${this.serveLog}.1`;
      try { fs.rmSync(old, { force: true }); } catch { /* ignore */ }
      fs.renameSync(this.serveLog, old);
    } catch { /* 不存在或被占用时忽略 */ }
  }

  async ensure(): Promise<void> {
    if (this.ensuring) return this.ensuring;
    this.ensuring = this.doEnsure().finally(() => { this.ensuring = null; });
    return this.ensuring;
  }

  private ensuring: Promise<void> | null = null;

  /** 跨进程启动锁：多个消费者同时 ensure 时只让一个真正拉 serve */
  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const file = path.join(this.cfg.data, "opencode-serve.lock");
    fs.mkdirSync(this.cfg.data, { recursive: true });
    for (let i = 0; i < 60; i++) {
      try {
        const fd = fs.openSync(file, "wx");
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
        fs.closeSync(fd);
        try {
          return await fn();
        } finally {
          try { fs.unlinkSync(file); } catch { /* ignore */ }
        }
      } catch {
        // 锁被占用：超过 60 秒当作残留
        try {
          const st = fs.statSync(file);
          if (Date.now() - st.mtimeMs > 60_000) { fs.unlinkSync(file); continue; }
        } catch { /* ignore */ }
        await sleep(500);
      }
    }
    throw new Error("opencode serve 启动锁 30s 内没拿到（另一个进程卡在启动？）");
  }

  private async doEnsure(): Promise<void> {
    if (this.base && await this.health(this.basePort(), this.basePassword())) return;
    if (await this.tryReuse()) return;

    await this.withLock(async () => {
      if (await this.tryReuse()) return;

      fs.mkdirSync(path.dirname(this.serveLog), { recursive: true });
      this.rotateServeLog();

      let port = this.cfg.runtime.port;
      let free = false;
      for (let i = 0; i < 20; i++) {
        if (await this.portFree(port + i)) { port = port + i; free = true; break; }
      }
      if (!free) throw new Error(`端口 ${this.cfg.runtime.port}~${this.cfg.runtime.port + 19} 都被占用`);

      const marker = `=== ${new Date().toISOString()} run=${randomUUID()} port=${port} ===`;
      fs.appendFileSync(this.serveLog, `\n${marker}\n`, "utf8");
      const fd = fs.openSync(this.serveLog, "a");

      this.log.info(`启动 opencode serve：port=${port}`);
      const exe = resolveOpencodeExe();
      const child = spawn(exe, ["serve", "--hostname", "127.0.0.1", `--port=${port}`], {
        cwd: this.cfg.workspace,
        env: this.builtEnv(),
        detached: true,
        windowsHide: true,
        stdio: ["ignore", fd, fd],
      });
      fs.closeSync(fd);
      this.child = child;
      this.startedHere = true;
      child.once("exit", (code) => this.log.warn(`opencode serve 退出（code=${code}）`));

      const password = await this.waitPasswordFromFile(marker);
      this.base = `http://127.0.0.1:${port}`;
      this.auth = basic(password);
      this.save(port, password);
      this.log.info(`opencode 服务就绪：${this.base}`);
    });
  }

  private basePort(): number {
    const m = this.base.match(/:(\d+)$/);
    return m ? Number(m[1]) : 0;
  }

  private basePassword(): string {
    return Buffer.from(this.auth.replace(/^Basic /, ""), "base64").toString("utf8").split(":").slice(1).join(":");
  }

  private async waitPasswordFromFile(marker: string): Promise<string> {
    for (let i = 0; i < 120; i++) {
      await sleep(500);
      let text = "";
      try { text = fs.readFileSync(this.serveLog, "utf8"); } catch { continue; }
      const at = text.lastIndexOf(marker);
      const chunk = at >= 0 ? text.slice(at) : text;
      const matches = [...chunk.matchAll(/password\s+(\S+)/g)];
      // 并发启动时日志里可能已经追加了别的实例，取本 marker 后的第一个才是自己的
      const first = matches[0]?.[1];
      if (first) return first;
    }
    throw new Error(`opencode serve 60s 内没有输出密码，检查 ${this.serveLog}`);
  }

  private async call<T>(method: string, pathname: string, body?: unknown, timeoutMs = 60_000): Promise<T> {
    const res = await fetch(this.base + pathname, {
      method,
      headers: { Authorization: this.auth, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${pathname} → ${res.status} ${text.slice(0, 300)}`);
    if (!text) return {} as T;
    return JSON.parse(text) as T;
  }

  async createSession(input: { title: string; model: string; directory?: string; agent?: string }): Promise<string> {
    const [providerID, id] = input.model.split("/");
    if (!providerID || !id) throw new Error(`模型格式必须是 provider/model，当前：${input.model || "空"}`);
    const body: Record<string, unknown> = {
      title: input.title,
      location: { directory: input.directory ?? this.cfg.workspace },
      model: { providerID, id },
    };
    if (input.agent) body.agent = input.agent;
    const res = await this.call<{ data?: { id?: string } }>("POST", "/api/session", body);
    const sid = res.data?.id;
    if (!sid) throw new Error(`创建会话失败：${JSON.stringify(res).slice(0, 200)}`);
    return sid;
  }

  /** 绑定恢复前确认会话还在；404 视为不存在，其它错误（serve 不可用）向上抛 */
  async sessionExists(sessionId: string): Promise<boolean> {
    try {
      const res = await this.call<{ data?: { id?: string } }>("GET", `/api/session/${sessionId}`, undefined, 10_000);
      return Boolean(res.data?.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/\b404\b/.test(msg)) return false;
      throw e;
    }
  }

  /** 共享 serve 是否已加载指定 agent（gateway 启动校验用） */
  async hasAgent(name: string): Promise<boolean> {
    const res = await this.call<{ data?: Array<{ id?: string }> }>("GET", "/api/agent", undefined, 10_000);
    return (res.data ?? []).some((a) => a.id === name);
  }

  /** 写入 prompt，返回这条消息的 id（用于对事件流里的 inbox.delivered） */
  async promptWithId(
    sessionId: string,
    text: string,
    opts?: { delivery?: "queue" | "steer"; id?: string },
  ): Promise<string> {
    const body: Record<string, unknown> = { text };
    if (opts?.delivery) body.delivery = opts.delivery;
    if (opts?.id) body.id = opts.id;
    const res = await this.call<{ data?: { id?: string } }>("POST", `/api/session/${sessionId}/prompt`, body, 90_000);
    return res.data?.id ?? "";
  }

  async prompt(sessionId: string, text: string): Promise<void> {
    await this.promptWithId(sessionId, text);
  }

  /** 系统通知：模型会当成用户输入读到，但界面上标成 synthetic。默认排队，不打断正在跑的轮次 */
  async notify(
    sessionId: string,
    text: string,
    opts?: { description?: string; delivery?: "queue" | "steer" },
  ): Promise<void> {
    const body: Record<string, unknown> = { text, delivery: opts?.delivery ?? "queue" };
    if (opts?.description) body.description = opts.description;
    await this.call("POST", `/api/session/${sessionId}/synthetic`, body, 30_000);
  }

  private normalizeTokens(raw: unknown): TokenUsage {
    const t = (raw ?? {}) as {
      input?: number; output?: number; reasoning?: number;
      cache?: { read?: number; write?: number };
    };
    const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    return {
      input: n(t.input),
      output: n(t.output),
      reasoning: n(t.reasoning),
      cacheRead: n(t.cache?.read),
      cacheWrite: n(t.cache?.write),
    };
  }

  async session(sessionId: string): Promise<SessionInfo> {
    const res = await this.call<{
      data?: {
        outcome?: string;
        cost?: number;
        tokens?: unknown;
        model?: { providerID?: string; id?: string };
      };
    }>("GET", `/api/session/${sessionId}`, undefined, 20_000);
    const d = res.data ?? {};
    const providerID = d.model?.providerID ?? "";
    const id = d.model?.id ?? "";
    return {
      outcome: d.outcome ?? "",
      cost: d.cost ?? 0,
      tokens: this.normalizeTokens(d.tokens),
      model: providerID && id ? `${providerID}/${id}` : "",
    };
  }

  async messages(sessionId: string): Promise<ChatMessage[]> {
    const res = await this.call<{ data?: ChatMessage[] }>("GET", `/api/session/${sessionId}/message`, undefined, 30_000);
    return res.data ?? [];
  }

  /** 跨会话：最近的会话列表（按更新时间倒序） */
  async listSessions(limit = 20): Promise<OpenSession[]> {
    const n = Math.min(100, Math.max(1, Math.trunc(limit) || 20));
    const res = await this.call<{
      data?: Array<{
        id?: string;
        title?: string;
        outcome?: string;
        location?: { directory?: string };
        time?: { updated?: number };
      }>;
    }>("GET", `/api/session?limit=${n}&order=desc`, undefined, 20_000);
    const out: OpenSession[] = [];
    for (const s of res.data ?? []) {
      if (!s.id) continue;
      out.push({
        id: s.id,
        title: s.title || "(无标题)",
        dir: s.location?.directory ?? "",
        outcome: s.outcome ?? "",
        updated: s.time?.updated ?? 0,
      });
    }
    return out;
  }

  /** 跨会话：最近 n 条 assistant 文本（按时间升序，只取 text part） */
  async lastAssistant(sessionId: string, count = 1): Promise<string[]> {
    const messages = await this.messages(sessionId);
    const texts: string[] = [];
    for (const m of messages) {
      if (m.type !== "assistant") continue;
      const text = (m.content ?? [])
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text as string)
        .join("\n")
        .trim();
      if (text) texts.push(text);
    }
    return texts.slice(-Math.max(1, Math.trunc(count) || 1));
  }

  async activeSessions(): Promise<Set<string>> {
    const res = await this.call<{ data?: unknown }>("GET", "/api/session/active", undefined, 20_000);
    const out = new Set<string>();
    const d = res.data;
    if (Array.isArray(d)) {
      for (const item of d) {
        if (typeof item === "string") out.add(item);
        else if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
          out.add((item as { id: string }).id);
        }
      }
    } else if (d && typeof d === "object") {
      for (const id of Object.keys(d as Record<string, unknown>)) out.add(id);
    }
    return out;
  }

  async inbox(sessionId: string): Promise<unknown[]> {
    const res = await this.call<{ data?: unknown[] }>("GET", `/api/session/${sessionId}/inbox`, undefined, 20_000);
    return Array.isArray(res.data) ? res.data : [];
  }

  /**
   * 订阅 serve 的事件流（SSE），断线自动重连，直到 signal 中止。
   * 只用来观察会话执行状态；解析失败的帧直接丢弃，不影响主流程。
   */
  async subscribeEvents(
    types: string[],
    onEvent: (e: ServerEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const query = types.map((t) => `types=${encodeURIComponent(t)}`).join("&");
    while (!signal.aborted) {
      try {
        if (!this.base && !this.attachSaved()) {
          throw new Error(`opencode serve 未运行：找不到 ${this.serverFile}`);
        }
        const res = await fetch(`${this.base}/api/event?${query}`, {
          headers: { Authorization: this.auth, Accept: "text/event-stream" },
          signal,
        });
        if (!res.ok || !res.body) throw new Error(`GET /api/event → ${res.status}`);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buf = (buf + dec.decode(value, { stream: true })).replace(/\r\n/g, "\n");
          let cut = buf.indexOf("\n\n");
          while (cut >= 0) {
            const frame = buf.slice(0, cut);
            buf = buf.slice(cut + 2);
            for (const line of frame.split("\n")) {
              if (!line.startsWith("data:")) continue;
              const raw = line.slice(5).trim();
              if (!raw || !raw.includes('"session.')) continue;
              try { onEvent(JSON.parse(raw) as ServerEvent); } catch { /* 半帧忽略 */ }
            }
            cut = buf.indexOf("\n\n");
          }
          // 防御：异常大的半帧不要无限增长
          if (buf.length > 1_000_000) buf = "";
        }
      } catch (e) {
        if (signal.aborted) return;
        this.log.warn(`事件流断开，3 秒后重连：${e instanceof Error ? e.message : String(e)}`);
        this.base = ""; // 下次重连重新读 opencode-server.json，兼容 serve 重启换端口
        try {
          await sleep(3000);
        } catch {
          return;
        }
      }
    }
  }

  async interrupt(sessionId: string): Promise<void> {
    try {
      await this.call("POST", `/api/session/${sessionId}/interrupt`, {}, 15_000);
    } catch {
      // 中断失败不覆盖原始错误
    }
  }

  /**
   * 轮询到「稳定完成」：不是活跃 + 待处理为空 + 连续两次。
   * since > 0 时只认这个时间点之后的 assistant 消息，避免多轮会话拿到上一轮结果。
   */
  async waitForResult(
    sessionId: string,
    timeoutMs: number,
    third: number | { since?: number; signal?: AbortSignal; pollMs?: number } = 3000,
  ): Promise<RunResult> {
    const opts = typeof third === "number" ? { pollMs: third } : third;
    const pollMs = opts.pollMs ?? 3000;
    const since = opts.since ?? 0;
    const signal = opts.signal;
    const t0 = Date.now();
    let outcome = "";
    let stable = 0;
    let fresh = since <= 0;
    let idleWithoutFresh = 0;

    const aborted = async (): Promise<RunResult> => {
      await this.interrupt(sessionId);
      let cost = 0;
      let tokens = zeroTokens();
      let model = "";
      try {
        const s = await this.session(sessionId);
        cost = s.cost;
        tokens = s.tokens;
        model = s.model;
      } catch { /* 读不到就记 0 */ }
      return { status: "timeout", outcome: "", text: "", cost, tokens, model, messages: [] };
    };

    if (signal?.aborted) return await aborted();

    while (Date.now() - t0 < timeoutMs) {
      await sleep(pollMs);
      if (signal?.aborted) return await aborted();

      let s: { outcome: string; cost: number; tokens: TokenUsage; model: string };
      try {
        s = await this.session(sessionId);
      } catch (e) {
        this.log.warn(`读取会话状态失败：${e instanceof Error ? e.message : String(e)}`);
        stable = 0;
        continue;
      }

      // 本轮至少出现一条新的 assistant 消息，才允许看 outcome；
      // prompt 刚发出时 outcome 还是上一轮的，不能直接收尾。
      if (!fresh) {
        try {
          const msgs = await this.messages(sessionId);
          fresh = msgs.some((m) => m.type === "assistant" && (m.time?.created ?? 0) >= since);
        } catch {
          stable = 0;
          continue;
        }
      }

      if (!fresh) {
        let active: Set<string>;
        let pending: unknown[];
        try {
          [active, pending] = await Promise.all([this.activeSessions(), this.inbox(sessionId)]);
        } catch {
          stable = 0;
          continue;
        }
        const idle = !active.has(sessionId) && pending.length === 0;
        idleWithoutFresh = idle ? idleWithoutFresh + 1 : 0;
        // 连续两轮既没有新消息也不活跃：prompt 没产生本轮回复
        if (idle && s.outcome && idleWithoutFresh >= 2) break;
        stable = 0;
        continue;
      }

      if (!s.outcome) { stable = 0; continue; }

      let active: Set<string>;
      let pending: unknown[];
      try {
        [active, pending] = await Promise.all([this.activeSessions(), this.inbox(sessionId)]);
      } catch {
        stable = 0;
        continue;
      }
      if (!active.has(sessionId) && pending.length === 0) {
        stable++;
        if (stable >= 2) { outcome = s.outcome; break; }
      } else {
        stable = 0;
      }
    }

    if (!outcome) {
      await this.interrupt(sessionId);
      let cost = 0;
      let tokens = zeroTokens();
      let model = "";
      try {
        const s = await this.session(sessionId);
        cost = s.cost;
        tokens = s.tokens;
        model = s.model;
      } catch { /* 读不到就记 0，至少不丢这条 run */ }
      return { status: "timeout", outcome: "", text: "", cost, tokens, model, messages: [] };
    }

    await sleep(1000);
    const messages = await this.messages(sessionId);
    const s = await this.session(sessionId);
    const stops = messages.filter(
      (m) => m.type === "assistant" && m.finish === "stop" && (since <= 0 || (m.time?.created ?? 0) >= since),
    );
    const finalMsg = stops.reduce<ChatMessage | undefined>((best, m) => {
      if (!best) return m;
      return (m.time?.created ?? 0) >= (best.time?.created ?? 0) ? m : best;
    }, undefined);
    const text = (finalMsg?.content ?? [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string)
      .join("\n")
      .trim();

    return {
      status: outcome === "succeeded" ? "ok" : "failed",
      outcome, text, cost: s.cost, tokens: s.tokens, model: s.model, messages,
    };
  }

  stop(): void {
    if (this.child) {
      terminatePid(this.child.pid);
      this.child = null;
      this.startedHere = false;
    }
    try { fs.unlinkSync(this.serverFile); } catch { /* ignore */ }
  }

  /** 命令退出但保留 serve（下次复用） */
  detach(): void {
    if (!this.child) return;
    try { this.child.unref(); } catch { /* ignore */ }
    for (const s of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      try { (s as unknown as { unref?: () => void } | null)?.unref?.(); } catch { /* ignore */ }
    }
    this.child = null;
  }

  hostname(): string {
    return os.hostname();
  }
}

/**
 * 只读当前 serve 的地址（不启动服务）：open 命令用。
 */
export function readServerInfo(cfg: ResolvedConfig): { base: string; password: string } | null {
  try {
    const saved = JSON.parse(
      fs.readFileSync(path.join(cfg.data, "opencode-server.json"), "utf8"),
    ) as Partial<Saved>;
    if (saved.port && saved.password) {
      return { base: `http://127.0.0.1:${saved.port}`, password: saved.password };
    }
  } catch { /* 没在跑 */ }
  return null;
}

/**
 * 只中断会话，不启动/停止服务：cancel 命令用。
 * 读 server.json 直接请求；服务没在跑就静默失败（任务照样置 cancelled）。
 */
export async function interruptBySavedServer(cfg: ResolvedConfig, sessionId: string): Promise<boolean> {
  let saved: Saved | null = null;
  try {
    saved = JSON.parse(fs.readFileSync(path.join(cfg.data, "opencode-server.json"), "utf8")) as Saved;
  } catch {
    return false;
  }
  if (!saved?.port || !saved.password) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${saved.port}/api/session/${sessionId}/interrupt`, {
      method: "POST",
      headers: { Authorization: basic(saved.password), "content-type": "application/json" },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(15_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
