import type { ResolvedConfig } from "../config.ts";
import type { Logger } from "../log.ts";
import { OpenCodeRuntime } from "../runtime/opencode.ts";

/** 一个进程一份 runtime：跨请求复用 serve，避免每次 ensure 都拉起 */
const runtimes = new Map<string, OpenCodeRuntime>();

function runtimeFor(cfg: ResolvedConfig, log: Logger): OpenCodeRuntime {
  const key = cfg.configPath;
  let rt = runtimes.get(key);
  if (!rt) {
    rt = new OpenCodeRuntime(cfg, log);
    runtimes.set(key, rt);
  }
  return rt;
}

/** 供需要时显式预热 opencode（控制台从 /chat/sessions 触发即可，无需单独调用） */
export async function ensureOpencode(cfg: ResolvedConfig, log: Logger): Promise<void> {
  await runtimeFor(cfg, log).ensure();
}

type RawPart = {
  type?: string;
  text?: string;
  name?: string;
  state?: { status?: string; input?: Record<string, unknown> };
};

type RawMessage = {
  id?: string;
  type?: string;
  finish?: string;
  /** user 消息是扁平的，没有 content 数组 */
  text?: string;
  time?: { created?: number; completed?: number };
  model?: { providerID?: string; id?: string } | string;
  cost?: number;
  tokens?: { input?: number; output?: number; reasoning?: number };
  content?: RawPart[];
};

export type ChatItem = {
  id: string;
  role: "user" | "assistant";
  at: number;
  text: string;
  reasoning: string;
  tools: Array<{ name: string; status: string }>;
  model: string;
  cost: number;
  tokens: { input: number; output: number };
  finish: string;
};

export type ChatResult = { status: number; body: unknown };

const MAX_TEXT = 32_000;
/** opencode 会话 id：ses_ 开头，只允许安全字符（挡掉路径/注入） */
const SESSION_RE = /^ses_[A-Za-z0-9_-]{1,64}$/;

function modelOf(m: RawMessage): string {
  if (!m.model) return "";
  if (typeof m.model === "string") return m.model;
  return [m.model.providerID, m.model.id].filter(Boolean).join("/");
}

/** 只保留界面要用的：正文、思考过程、工具调用、花费 */
export function normalizeMessages(raw: RawMessage[]): ChatItem[] {
  const out: ChatItem[] = [];
  // opencode 返回里混了 idle 之类的内部消息，且顺序不保证；只留对话并按时间正序
  const ordered = raw
    .filter((m) => m.type === "user" || m.type === "assistant")
    .sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));

  for (const m of ordered) {
    const parts = Array.isArray(m.content) ? m.content : [];
    const texts: string[] = [];
    const reasons: string[] = [];
    const tools: Array<{ name: string; status: string }> = [];
    for (const p of parts) {
      if (p.type === "text" && typeof p.text === "string" && p.text.trim()) texts.push(p.text);
      else if (p.type === "reasoning" && typeof p.text === "string" && p.text.trim()) reasons.push(p.text);
      else if (p.type === "tool" && p.name) tools.push({ name: p.name, status: p.state?.status ?? "" });
    }
    const role = m.type === "user" ? "user" : "assistant";
    const flat = typeof m.text === "string" ? m.text.trim() : "";
    const text = texts.join("\n\n").trim() || (role === "user" ? flat : "");
    const reasoning = reasons.join("\n\n").trim();
    const finish = String(m.finish ?? "");

    // assistant 的空壳消息（无文本/思考/工具/结束标记）是过程占位，不展示
    if (role === "assistant" && !text && !reasoning && !tools.length && !finish) continue;

    out.push({
      id: String(m.id ?? `m_${out.length}`),
      role,
      at: Number(m.time?.created ?? 0),
      text,
      reasoning,
      tools,
      model: modelOf(m),
      cost: Number(m.cost ?? 0) || 0,
      tokens: {
        input: Number(m.tokens?.input ?? 0) || 0,
        output: Number(m.tokens?.output ?? 0) || 0,
      },
      finish,
    });
  }
  return out;
}

function bad(status: number, code: string, message: string): ChatResult {
  return { status, body: { error: { code, message } } };
}

function sessionIdOf(raw: string): string | null {
  let id = raw;
  try { id = decodeURIComponent(raw); } catch { return null; }
  return SESSION_RE.test(id) ? id : null;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export type ChatRequest = {
  cfg: ResolvedConfig;
  log: Logger;
  method: string;
  pathname: string;
  url: URL;
  readBody: () => Promise<Record<string, unknown>>;
};

/**
 * 控制台的对话接口：把 opencode 的会话/消息包一层。
 * 走这里而不是让浏览器直连 opencode，是为了统一鉴权、只允许工作区目录、并隐藏 Basic 密码。
 */
export async function handleChatRequest(input: ChatRequest): Promise<ChatResult | null> {
  const { cfg, method, pathname } = input;
  if (pathname !== "/chat" && !pathname.startsWith("/chat/")) return null;

  const rt = runtimeFor(cfg, input.log);

  try {
    if (method === "GET" && pathname === "/chat/sessions") {
      await rt.ensure();
      const raw = Number(input.url.searchParams.get("limit") ?? 40);
      const limit = Math.min(100, Math.max(1, Number.isFinite(raw) ? Math.trunc(raw) : 40));
      const [sessions, active] = await Promise.all([
        rt.listSessions(limit),
        rt.activeSessions().catch(() => new Set<string>()),
      ]);
      return {
        status: 200,
        body: {
          items: sessions.map((s) => ({ ...s, busy: active.has(s.id) })),
        },
      };
    }

    if (method === "POST" && pathname === "/chat/sessions") {
      let body: Record<string, unknown>;
      try {
        body = await input.readBody();
      } catch (e) {
        return bad(400, "bad_body", errText(e));
      }
      const model = cfg.runtime.model;
      if (!model) return bad(400, "no_model", "未配置 runtime.model，无法创建会话");
      const rawTitle = typeof body.title === "string" ? body.title.trim() : "";
      const title = (rawTitle || `对话 ${new Date().toLocaleString("zh-CN", { hour12: false })}`).slice(0, 80);
      await rt.ensure();
      const id = await rt.createSession({
        title,
        model,
        directory: cfg.workspace,
      });
      return { status: 201, body: { id, title, model } };
    }

    const one = /^\/chat\/sessions\/([^/]+)$/.exec(pathname);
    if (method === "GET" && one) {
      const id = sessionIdOf(one[1] as string);
      if (!id) return bad(400, "bad_session", "会话 ID 格式不合法");
      await rt.ensure();
      const [session, messages, active] = await Promise.all([
        rt.session(id),
        rt.messages(id),
        rt.activeSessions().catch(() => new Set<string>()),
      ]);
      const items = normalizeMessages(messages as RawMessage[]);
      const last = [...items].reverse().find((m) => m.role === "assistant");
      return {
        status: 200,
        body: {
          id,
          model: session.model,
          cost: session.cost,
          tokens: session.tokens,
          outcome: session.outcome,
          busy: active.has(id),
          // 最后一条 assistant 还没 finish，说明还在生成
          streaming: Boolean(last && !last.finish),
          items,
        },
      };
    }

    const msgs = /^\/chat\/sessions\/([^/]+)\/messages$/.exec(pathname);
    if (method === "POST" && msgs) {
      const id = sessionIdOf(msgs[1] as string);
      if (!id) return bad(400, "bad_session", "会话 ID 格式不合法");
      let body: Record<string, unknown>;
      try {
        body = await input.readBody();
      } catch (e) {
        return bad(400, "bad_body", errText(e));
      }
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) return bad(400, "empty_message", "消息内容不能为空");
      if (text.length > MAX_TEXT) return bad(400, "message_too_long", `消息太长（上限 ${MAX_TEXT} 字）`);
      await rt.ensure();
      if (!(await rt.sessionExists(id))) return bad(404, "not_found", `会话不存在：${id}`);
      await rt.prompt(id, text);
      return { status: 202, body: { ok: true, at: Date.now() } };
    }

    const intr = /^\/chat\/sessions\/([^/]+)\/interrupt$/.exec(pathname);
    if (method === "POST" && intr) {
      const id = sessionIdOf(intr[1] as string);
      if (!id) return bad(400, "bad_session", "会话 ID 格式不合法");
      await rt.ensure();
      await rt.interrupt(id);
      return { status: 200, body: { ok: true, id } };
    }

    return bad(404, "not_found", `未知对话接口：${method} ${pathname}`);
  } catch (e) {
    input.log.warn(`对话接口失败 ${method} ${pathname}：${errText(e)}`);
    const msg = errText(e);
    // opencode 的 404 → 会话不存在；其余按执行引擎不可用处理
    if (/\b404\b/.test(msg)) return bad(404, "not_found", `会话或执行引擎不可用：${msg.slice(0, 200)}`);
    return bad(502, "engine_error", msg.slice(0, 500));
  }
}
