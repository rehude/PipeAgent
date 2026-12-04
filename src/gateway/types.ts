export type ChatType = "single" | "group";

/** 各平台并集的最小集：平台独有的东西一律放 raw，不许 handler 依赖 */
export type InboundMessage = {
  platform: string;
  /** 会话稳定标识：单聊 = 用户，群聊 = 群 */
  chatId: string;
  /** 话题 / 线程（飞书话题会话用；企微本轮恒为 undefined） */
  threadId?: string;
  chatType: ChatType;
  userId: string;
  userName?: string;
  text: string;
  /** 非文本消息的原始类型（image / voice / file / video / mixed），文本消息为空 */
  mediaType?: string;
  receivedAt: string;
  raw: unknown;
};

export type ReplyTarget = {
  chatId: string;
  threadId?: string;
  raw: unknown;
};

export type PlatformState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  /** 被同 botId 的其它实例顶掉：不再重连 */
  | "kicked"
  /** 认证失败等不可恢复错误：不再重连 */
  | "failed"
  | "stopped";

export type PlatformStatus = {
  kind: string;
  state: PlatformState;
  detail?: string;
};

export type PlatformCapabilities = {
  streaming: boolean;
  media: boolean;
  cards: boolean;
};

/** 流式回复句柄：update 是全量刷新，finish 收尾（不传则用最后一次 update 的内容） */
export type StreamHandle = {
  update(text: string): Promise<void>;
  finish(text?: string): Promise<void>;
};
