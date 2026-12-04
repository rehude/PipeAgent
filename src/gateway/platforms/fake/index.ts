import { createInterface, type Interface } from "node:readline";
import type { Logger } from "../../../log.ts";
import type { Platform, PlatformDeps, PlatformEventMap } from "../../platform.ts";
import { nowText } from "../../text.ts";
import type { InboundMessage, PlatformStatus, ReplyTarget, StreamHandle } from "../../types.ts";

export type FakeSent = { chatId: string; text: string; stream: boolean };

/**
 * 仅用于两条路：单测注入消息；`gateway fake` 在终端里手动对话。
 * 它是「新增平台不改命令入口」这条要求的活证明——只实现 Platform 就够了。
 */
export class FakePlatform implements Platform {
  readonly kind = "fake";
  readonly capabilities = { streaming: true, media: false, cards: false };
  readonly sent: FakeSent[] = [];

  private readonly log: Logger;
  private readonly interactive: boolean;
  private readonly listeners: { [K in keyof PlatformEventMap]: PlatformEventMap[K][] } = { message: [], status: [] };
  private rl: Interface | null = null;

  constructor(deps: PlatformDeps) {
    this.log = deps.log;
    this.interactive = process.stdin.isTTY === true;
  }

  async start(): Promise<void> {
    this.emit("status", { kind: "fake", state: "connected" });
    if (!this.interactive) return;
    this.rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "fake> " });
    this.rl.prompt();
    this.rl.on("line", (line: string) => {
      const text = line.trim();
      if (text === "/quit" || text === "/exit") {
        this.rl?.close();
        return;
      }
      if (!text) {
        this.rl?.prompt();
        return;
      }
      this.inject(text);
      this.rl?.prompt();
    });
    this.rl.on("close", () => {
      this.emit("status", { kind: "fake", state: "stopped" });
    });
  }

  async stop(): Promise<void> {
    this.rl?.close();
    this.rl = null;
  }

  async send(target: ReplyTarget, text: string): Promise<void> {
    this.sent.push({ chatId: target.chatId, text, stream: false });
    if (this.interactive) console.log(`\n${text}\n`);
  }

  async openStream(target: ReplyTarget): Promise<StreamHandle> {
    let latest = "";
    const push = (text: string): void => {
      this.sent.push({ chatId: target.chatId, text, stream: true });
      if (this.interactive) console.log(`\n${text}\n`);
    };
    return {
      update: async (text: string): Promise<void> => {
        latest = text;
        if (this.interactive) console.log(`… ${text}`);
      },
      finish: async (text?: string): Promise<void> => {
        push(text ?? latest);
      },
    };
  }

  on<K extends keyof PlatformEventMap>(ev: K, fn: PlatformEventMap[K]): void {
    this.listeners[ev].push(fn);
  }

  inject(
    text: string,
    opts: Partial<Pick<InboundMessage, "chatId" | "chatType" | "userId" | "threadId" | "mediaType">> = {},
  ): void {
    this.emit("message", {
      platform: "fake",
      chatId: opts.chatId ?? "fake-single",
      threadId: opts.threadId,
      chatType: opts.chatType ?? "single",
      userId: opts.userId ?? "tester",
      text: opts.mediaType ? "" : text,
      mediaType: opts.mediaType,
      receivedAt: nowText(),
      raw: { fake: true, text },
    });
  }

  private emit<K extends keyof PlatformEventMap>(ev: K, payload: Parameters<PlatformEventMap[K]>[0]): void {
    for (const fn of this.listeners[ev]) {
      (fn as (p: unknown) => void)(payload);
    }
    if (ev === "status") this.log.debug(`[fake] 状态 ${(payload as PlatformStatus).state}`);
  }
}

export function createFakePlatform(deps: PlatformDeps): FakePlatform {
  return new FakePlatform(deps);
}
