import type { Logger } from "../log.ts";
import type { GatewayConfig } from "./config.ts";
import type { InboundMessage, PlatformCapabilities, PlatformStatus, ReplyTarget, StreamHandle } from "./types.ts";

export type PlatformEventMap = {
  message: (m: InboundMessage) => void;
  status: (s: PlatformStatus) => void;
};

/**
 * 平台契约：新增飞书 / QQ 只实现本接口并 registerPlatform，不改 cli 与 handler。
 * raw 只允许平台内部使用；handler 拿到的只有 InboundMessage 的公共字段。
 */
export interface Platform {
  readonly kind: string;
  readonly capabilities: PlatformCapabilities;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** 一次性发送（无流式能力的平台走这里，流式收尾失败时也回退到这里） */
  send(target: ReplyTarget, text: string): Promise<void>;
  /** 有流式能力时由 gateway 调用；返回句柄后先 update 占位，再 finish 收尾 */
  openStream?(target: ReplyTarget): Promise<StreamHandle>;
  on<K extends keyof PlatformEventMap>(ev: K, fn: PlatformEventMap[K]): void;
}

export type PlatformDeps = {
  log: Logger;
  config: GatewayConfig;
};

export type PlatformFactory = (deps: PlatformDeps) => Platform;

const registry = new Map<string, PlatformFactory>();

export function registerPlatform(kind: string, factory: PlatformFactory): void {
  registry.set(kind, factory);
}

export function platformKinds(): string[] {
  return [...registry.keys()].sort();
}

export function hasPlatform(kind: string): boolean {
  return registry.has(kind);
}

export function createPlatform(kind: string, deps: PlatformDeps): Platform {
  const factory = registry.get(kind);
  if (!factory) {
    throw new Error(`未注册的平台：${kind || "空"}（可用：${platformKinds().join(" / ") || "无"}）`);
  }
  return factory(deps);
}
