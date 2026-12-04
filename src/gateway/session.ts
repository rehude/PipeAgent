import fs from "node:fs";
import path from "node:path";
import { nowText } from "./text.ts";

export type Session = {
  id: string;
  /** 绝对路径；/new 改它，进程重启即丢 */
  dir: string;
  createdAt: string;
  lastActiveAt: string;
  /** 串行队列：同一会话的消息按到达顺序处理 */
  chain: Promise<void>;
  /** /stop 用：generation 变化后，排队中的旧任务直接跳过 */
  generation: number;
  /** 当前正在跑的任务；没有则为空 */
  current?: AbortController;
  /** 排队中（不含正在跑）的任务数 */
  pending: number;
};

/** 目录不存在就建出来——本轮不把「目录不存在」当错误 */
export function prepareDir(dir: string): { dir: string; created: boolean } {
  const abs = path.resolve(dir);
  const existed = fs.existsSync(abs);
  fs.mkdirSync(abs, { recursive: true });
  return { dir: abs, created: !existed };
}

export class SessionStore {
  readonly defaultDir: string;
  private readonly sessions = new Map<string, Session>();

  constructor(defaultDir: string) {
    this.defaultDir = path.resolve(defaultDir);
  }

  getOrCreate(id: string, dir?: string): Session {
    const found = this.sessions.get(id);
    if (found) return found;
    const text = nowText();
    const session: Session = {
      id,
      dir: path.resolve(dir ?? this.defaultDir),
      createdAt: text,
      lastActiveAt: text,
      chain: Promise.resolve(),
      generation: 0,
      pending: 0,
    };
    this.sessions.set(id, session);
    return session;
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  /** /new：换目录并重置建立时间，会话本身保留（队列不断） */
  reset(id: string, dir?: string): Session {
    const session = this.getOrCreate(id);
    const text = nowText();
    session.dir = path.resolve(dir ?? this.defaultDir);
    session.createdAt = text;
    session.lastActiveAt = text;
    return session;
  }

  size(): number {
    return this.sessions.size;
  }

  list(): Session[] {
    return [...this.sessions.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

/**
 * 同一会话串行：把 job 挂到链尾。用 then(job, job) 保证上一条失败不会卡死后续。
 * 不同会话各有一条链，天然并行。
 */
export function enqueue(session: Session, job: () => Promise<void>): void {
  const next = session.chain.then(job, job).catch(() => {
    // 错误由 job 内部记录；这里只防止未处理的 rejection
  });
  session.chain = next;
}

export type CommandOutcome =
  | { handled: true; text: string; command?: "help" | "dir" | "new" }
  | { handled: false };

const HELP = [
  "可用命令：",
  "/dir            查看当前目录",
  "/new <绝对路径>  切换目录并重置上下文（不存在会自动创建；不带参数回默认目录）",
  "/stop           停止当前任务并清空排队",
  "/help           看这份说明",
  "",
  "其余文本直接交给当前处理器（opencode 对话）。",
].join("\n");

/**
 * 会话命令在 gateway 层拦截，不进 handler：
 * handler 只处理业务文本，将来接 opencode 时不必再解析一次命令。
 */
export function handleSessionCommand(store: SessionStore, session: Session, text: string): CommandOutcome {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return { handled: false };
  const space = trimmed.search(/\s/);
  const cmd = (space < 0 ? trimmed : trimmed.slice(0, space)).toLowerCase();
  const arg = space < 0 ? "" : trimmed.slice(space).trim();

  switch (cmd) {
    case "/help":
      return { handled: true, command: "help", text: HELP };
    case "/dir":
      return {
        handled: true,
        command: "dir",
        text: `目录：${session.dir}\n会话建于：${session.createdAt}\n默认目录：${store.defaultDir}`,
      };
    case "/new": {
      const target = arg || store.defaultDir;
      if (!path.isAbsolute(target)) {
        return { handled: true, text: `请给绝对路径，例如 /new D:\\manager（收到：${target}）` };
      }
      const { dir, created } = prepareDir(target);
      store.reset(session.id, dir);
      return { handled: true, command: "new", text: created ? `已切换到 ${dir}（新建）` : `已切换到 ${dir}` };
    }
    default:
      return { handled: true, text: `未知命令：${cmd}\n\n${HELP}` };
  }
}
