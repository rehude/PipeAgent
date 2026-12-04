import type { WecomPlatformConfig } from "../../config.ts";

export type { WecomPlatformConfig };

/** 凭证校验放在平台内部：gateway 只负责「启动前 dry-run 时问一句缺什么」 */
export function assertCredentials(cfg: WecomPlatformConfig): void {
  const missing: string[] = [];
  if (!cfg.botId) missing.push("WECOM_BOT_ID");
  if (!cfg.secret) missing.push("WECOM_SECRET");
  if (missing.length > 0) throw new Error(`缺少凭证：${missing.join(" / ")}`);
}
