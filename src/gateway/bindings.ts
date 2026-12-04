import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../log.ts";
import type { InboundMessage } from "./types.ts";

export type Binding = {
  sessionId: string;
  /** 建会话时的绝对目录；目录变了就重建 */
  dir: string;
  updatedAt: string;
  title: string;
};

type BindingFile = Record<string, Binding>;

/** 会话键：平台 + 会话 + 话题；平台之间不共享上下文 */
export function bindingKey(msg: InboundMessage): string {
  const base = `${msg.platform}:${msg.chatId}`;
  return msg.threadId ? `${base}:${msg.threadId}` : base;
}

function isBinding(v: unknown): v is Binding {
  if (!v || typeof v !== "object") return false;
  const b = v as Partial<Binding>;
  return typeof b.sessionId === "string" && b.sessionId.length > 0
    && typeof b.dir === "string" && b.dir.length > 0;
}

/**
 * chatKey → opencode sessionId 的运行时映射。
 * 只存 id / 目录 / 时间 / 标题，不存消息内容；损坏或写失败都不阻塞对话。
 */
export class BindingStore {
  private readonly file: string;
  private readonly log: Logger;
  private readonly map = new Map<string, Binding>();

  constructor(file: string, log: Logger) {
    this.file = file;
    this.log = log;
    this.load();
  }

  get(key: string): Binding | undefined {
    return this.map.get(key);
  }

  set(key: string, binding: Binding): void {
    this.map.set(key, binding);
    this.save();
  }

  delete(key: string): void {
    if (this.map.delete(key)) this.save();
  }

  size(): number {
    return this.map.size;
  }

  private load(): void {
    let text = "";
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch {
      return; // 首次运行没有文件
    }
    try {
      const raw = JSON.parse(text) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("不是对象");
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (isBinding(value)) {
          this.map.set(key, {
            sessionId: value.sessionId,
            dir: value.dir,
            updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
            title: typeof value.title === "string" ? value.title : "",
          });
        }
      }
    } catch (e) {
      this.log.warn(`会话映射读不出来，按空表继续：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private save(): void {
    const json = JSON.stringify(Object.fromEntries(this.map), null, 2);
    const tmp = `${this.file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, json, "utf8");
      fs.rmSync(this.file, { force: true });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      this.log.warn(`会话映射写不进去（对话继续）：${e instanceof Error ? e.message : String(e)}`);
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
}
