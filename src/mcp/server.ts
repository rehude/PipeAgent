import readline from "node:readline";
import { randomBytes } from "node:crypto";
import type { ResolvedConfig } from "../config.ts";
import type { Logger } from "../log.ts";
import { OpenCodeRuntime, type OpenSession, type ServerEvent } from "../runtime/opencode.ts";

/**
 * 给 agent 用的 MCP stdio 服务：三个工具。
 *   1. sessions_list    看有哪些会话
 *   2. session_answer   看某个会话最近的回答
 *   3. session_prompt   往某个会话写一条 prompt；默认在它结束时把结果回投给调用方
 *
 * stdout 只走 JSON-RPC，日志一律进 Logger 文件；不要 console.log。
 */

const SERVER_NAME = "pipeagent";
const SERVER_VERSION = "0.1.0";
const MAX_PROMPT = 32_000;
const SESSION_RE = /^ses_[A-Za-z0-9_-]{1,64}$/;
const RELAY_TIMEOUT_MS = 30 * 60_000;
const EXECUTION_EVENTS = [
  "session.inbox.delivered",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
];

export type Port = {
  listSessions(limit: number): Promise<OpenSession[]>;
  lastAssistant(sessionId: string, count: number): Promise<string[]>;
  promptWithId(sessionId: string, text: string, opts?: { delivery?: "queue" | "steer"; id?: string }): Promise<string>;
  notify(sessionId: string, text: string, opts?: { description?: string; delivery?: "queue" | "steer" }): Promise<void>;
};

export type ToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export const TOOLS: ToolDef[] = [
  {
    name: "sessions_list",
    description: "列出最近的 opencode 会话（id、目录、标题、状态），用于找到要对话的 session。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20, description: "返回条数" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "session_answer",
    description: "读某个会话最近的 assistant 回答，只读：不投递、不唤醒、不计费。",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "会话 id，ses_ 开头" },
        count: { type: "integer", minimum: 1, maximum: 10, default: 1, description: "取最近几条" },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "session_prompt",
    description:
      "往某个会话写入一条 prompt。默认 queue（目标在跑就排队，不打断），写完立即返回；"
      + "默认在该会话本轮结束时，把完整回答回投到当前会话。",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "会话 id，ses_ 开头" },
        text: { type: "string", description: "要写入的内容" },
        delivery: { type: "string", enum: ["queue", "steer"], default: "queue" },
        notify: {
          type: "boolean",
          default: true,
          description: "结束时是否把结果回投到当前会话。false 则需自己用 session_answer 取。",
        },
      },
      required: ["sessionId", "text"],
      additionalProperties: false,
    },
  },
];

// ────────────────────────── 回投（relay） ──────────────────────────

export type RelayEntry = {
  caller: string;
  target: string;
  /** 我们自己生成、并随 prompt 一起提交的消息 id，用来对上 inbox.delivered */
  inboxId: string;
  /** delivery：等这条消息被投递；running：等这一轮执行结束 */
  state: "delivery" | "running";
  startedAt: number;
};

export type RelayDeps = {
  port: () => Port;
  log?: (msg: string) => void;
  now?: () => number;
  timeoutMs?: number;
};

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function describeError(v: unknown): string {
  if (!v) return "未知错误";
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of ["message", "text", "detail", "name"]) {
      if (typeof o[k] === "string" && o[k]) return o[k] as string;
    }
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

/**
 * 观察「我写进去的那条消息」什么时候跑完，然后把结果回投给调用方。
 *
 * 关键点：不能只看 session.execution.*，因为目标可能正在跑别的轮次。
 * 必须先用 session.inbox.delivered 对上了我们自己的消息 id，再等下一次 execution 结束。
 */
export class RelayHub {
  private items: RelayEntry[] = [];
  private chain: Promise<void> = Promise.resolve();
  private readonly deps: RelayDeps;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(deps: RelayDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.timeoutMs = deps.timeoutMs ?? RELAY_TIMEOUT_MS;
  }

  get size(): number {
    return this.items.length;
  }

  add(input: { caller: string; target: string; inboxId: string }): void {
    this.items.push({ ...input, state: "delivery", startedAt: this.now() });
  }

  remove(inboxId: string): void {
    this.items = this.items.filter((w) => w.inboxId !== inboxId);
  }

  /** 事件按到达顺序串行处理，避免并发回投交错 */
  onEvent(ev: ServerEvent): Promise<void> {
    const run = (): Promise<void> => this.handleEvent(ev);
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }

  /** 清理超时未结束的观察，并告知调用方 */
  sweep(): Promise<void> {
    const run = async (): Promise<void> => {
      const now = this.now();
      const expired = this.items.filter((w) => now - w.startedAt >= this.timeoutMs);
      if (expired.length === 0) return;
      this.items = this.items.filter((w) => !expired.includes(w));
      const minutes = Math.round(this.timeoutMs / 60_000);
      for (const w of expired) {
        await this.deliver(w.caller, w.target, `【跨会话结果】${w.target} 超过 ${minutes} 分钟仍未结束，已停止等待。`);
      }
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }

  private async handleEvent(ev: ServerEvent): Promise<void> {
    const type = ev.type ?? "";
    const data = ev.data ?? {};
    const target = typeof data.sessionID === "string" ? data.sessionID : "";
    if (!target) return;

    if (type === "session.inbox.delivered") {
      const inboxId = typeof data.inboxID === "string" ? data.inboxID : "";
      if (!inboxId) return;
      for (const w of this.items) {
        if (w.target === target && w.inboxId === inboxId) w.state = "running";
      }
      return;
    }

    if (
      type !== "session.execution.succeeded"
      && type !== "session.execution.failed"
      && type !== "session.execution.interrupted"
    ) {
      return;
    }

    const ready = this.items.filter((w) => w.target === target && w.state === "running");
    if (ready.length === 0) return;
    this.items = this.items.filter((w) => !ready.includes(w));
    for (const w of ready) await this.finalize(w, type, data);
  }

  private async finalize(w: RelayEntry, type: string, data: Record<string, unknown>): Promise<void> {
    let answer = "";
    try {
      const answers = await this.deps.port().lastAssistant(w.target, 1);
      answer = answers[0] ?? "";
    } catch (e) {
      this.deps.log?.(`读取 ${w.target} 最后回答失败：${errText(e)}`);
    }

    let text: string;
    if (type === "session.execution.succeeded") {
      text = `【跨会话结果】${w.target} 已完成\n\n${answer || "（无文本输出）"}`;
    } else if (type === "session.execution.failed") {
      const reason = describeError(data.error);
      text = `【跨会话结果】${w.target} 执行失败\n\n${reason}${answer ? `\n\n最后输出：\n${answer}` : ""}`;
    } else {
      const reason = typeof data.reason === "string" && data.reason ? `（${data.reason}）` : "";
      text = `【跨会话结果】${w.target} 已中断${reason}${answer ? `\n\n最后输出：\n${answer}` : ""}`;
    }

    await this.deliver(w.caller, w.target, text);
  }

  private async deliver(caller: string, target: string, text: string): Promise<void> {
    try {
      await this.deps.port().notify(caller, text, { description: "跨会话结果", delivery: "queue" });
    } catch (e) {
      this.deps.log?.(`回投失败 ${target} → ${caller}：${errText(e)}`);
    }
  }
}

// ────────────────────────── JSON-RPC ──────────────────────────

type JsonRpcId = string | number | null;

export type JsonRpcRequest = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
};

export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string };
};

export type CallContext = {
  /** 调用方（当前）会话 id，来自 MCP 的 _meta["ai.opencode/sessionID"] */
  caller?: string;
  relay?: RelayHub;
};

function ok(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function err(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolText(text: string, isError = false): unknown {
  return { content: [{ type: "text", text }], isError };
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function int(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === "number" ? Math.trunc(v) : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sessionIdOf(v: unknown): string | null {
  const id = str(v).trim();
  return SESSION_RE.test(id) ? id : null;
}

/** 与 opencode 的 Session.Message.ID 对齐：^msg_ */
function newInboxId(): string {
  return `msg_${randomBytes(12).toString("hex")}`;
}

export async function callTool(
  name: string,
  args: Record<string, unknown>,
  port: Port,
  ctx: CallContext = {},
): Promise<unknown> {
  if (name === "sessions_list") {
    const limit = int(args.limit, 20, 1, 100);
    const items = await port.listSessions(limit);
    if (items.length === 0) return toolText("没有会话。");
    const lines = items.map((s) => `${s.id}\t[${s.outcome || "-"}]\t${s.dir}\t${s.title}`);
    return toolText(["id\t状态\t目录\t标题", ...lines].join("\n"));
  }

  if (name === "session_answer") {
    const id = sessionIdOf(args.sessionId);
    if (!id) return toolText("sessionId 不合法，应形如 ses_xxx。", true);
    const count = int(args.count, 1, 1, 10);
    const texts = await port.lastAssistant(id, count);
    if (texts.length === 0) return toolText(`${id} 还没有回答。`);
    return toolText(
      texts.length === 1
        ? (texts[0] as string)
        : texts.map((t, i) => `【第 ${i + 1} 条】\n${t}`).join("\n\n"),
    );
  }

  if (name === "session_prompt") {
    const id = sessionIdOf(args.sessionId);
    if (!id) return toolText("sessionId 不合法，应形如 ses_xxx。", true);
    const text = str(args.text).trim();
    if (!text) return toolText("text 不能为空。", true);
    if (text.length > MAX_PROMPT) return toolText(`text 太长（上限 ${MAX_PROMPT} 字）。`, true);

    const delivery = args.delivery === "steer" ? "steer" : "queue";
    const wantNotify = args.notify !== false;
    const caller = str(ctx.caller).trim();
    const inboxId = newInboxId();
    const relayed = wantNotify && Boolean(ctx.relay) && Boolean(caller) && caller !== id;

    if (relayed) ctx.relay?.add({ caller, target: id, inboxId });
    try {
      await port.promptWithId(id, text, { delivery, id: inboxId });
    } catch (e) {
      if (relayed) ctx.relay?.remove(inboxId);
      throw e;
    }

    if (!wantNotify) {
      return toolText(`已写入 ${id}（delivery=${delivery}）。用 session_answer 取回答。`);
    }
    if (!caller) {
      return toolText(`已写入 ${id}（delivery=${delivery}）。没拿到当前会话 id，无法回投；用 session_answer 取回答。`);
    }
    if (caller === id) {
      return toolText(`已写入 ${id}（delivery=${delivery}）。目标就是当前会话，不回投。`);
    }
    return toolText(`已写入 ${id}（delivery=${delivery}）。结束后会把完整回答发回本会话。`);
  }

  return toolText(`未知工具：${name}`, true);
}

export type RpcDeps = {
  port: () => Port;
  relay?: RelayHub;
};

/**
 * 处理一条 JSON-RPC。通知（无 id）返回 null，不回包。
 * 独立成函数是为了能单测协议分支，不起进程。
 */
export async function handleRpc(req: JsonRpcRequest, deps: RpcDeps): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;
  if (typeof req.method !== "string" || !req.method) return err(id, -32600, "invalid request");
  if (req.id === undefined) return null;

  switch (req.method) {
    case "initialize": {
      const asked = req.params?.protocolVersion;
      return ok(id, {
        protocolVersion: typeof asked === "string" && asked ? asked : "2024-11-05",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions:
          "和其他 opencode 会话协作：sessions_list 找会话；session_answer 看回答；"
          + "session_prompt 写 prompt（默认在该会话结束时把完整结果回投到当前会话）。",
      });
    }

    case "ping":
      return ok(id, {});

    case "tools/list":
      return ok(id, { tools: TOOLS });

    case "tools/call": {
      const name = str(req.params?.name);
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      if (!name) return ok(id, toolText("缺少工具名。", true));
      const meta = (req.params?._meta ?? {}) as Record<string, unknown>;
      const caller = str(meta["ai.opencode/sessionID"]);
      try {
        return ok(id, await callTool(name, args, deps.port(), { caller, relay: deps.relay }));
      } catch (e) {
        return ok(id, toolText(`调用失败：${errText(e)}`, true));
      }
    }

    default:
      return err(id, -32601, `未知方法：${req.method}`);
  }
}

/** stdio 主循环；stdin 关闭即退出 */
export async function runMcpServer(cfg: ResolvedConfig, log: Logger): Promise<number> {
  const rt = new OpenCodeRuntime(cfg, log);
  const port = (): Port => {
    if (!rt.attachSaved()) throw new Error(`opencode serve 未运行：找不到 ${cfg.data}/opencode-server.json`);
    return rt;
  };

  const relay = new RelayHub({ port, log: (m) => log.warn(m) });
  const abort = new AbortController();
  // 启动即订阅，避免「写完才订阅」漏掉极快的 delivered/execution 事件
  void rt.subscribeEvents(EXECUTION_EVENTS, (ev) => { void relay.onEvent(ev); }, abort.signal);
  const sweeper = setInterval(() => { void relay.sweep(); }, 60_000);

  const write = (msg: JsonRpcResponse): void => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  let chain: Promise<void> = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", (line) => {
    const text = line.trim();
    if (!text) return;
    chain = chain.then(async () => {
      let req: JsonRpcRequest;
      try {
        req = JSON.parse(text) as JsonRpcRequest;
      } catch {
        write(err(null, -32700, "解析失败"));
        return;
      }
      try {
        const res = await handleRpc(req, { port, relay });
        if (res) write(res);
      } catch (e) {
        log.warn(`MCP 处理失败：${errText(e)}`);
        if (req.id !== undefined) write(err(req.id ?? null, -32603, errText(e)));
      }
    });
  });

  await new Promise<void>((resolve) => rl.once("close", () => resolve()));
  await chain;
  clearInterval(sweeper);
  abort.abort();
  return 0;
}
