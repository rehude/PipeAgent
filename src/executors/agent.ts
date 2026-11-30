import fs from "node:fs";
import path from "node:path";
import type { ExecContext, ExecOutcome } from "../exec.ts";
import { clip, emptyOutcome, looksRateLimited } from "../exec.ts";
import { renderTemplate, taskVars } from "../prompt.ts";
import { diffSnapshot, snapshotDir } from "../workspace.ts";

/**
 * agent 执行器：一条任务 = 一个新会话。
 *  - 提示词 = 模板 + 任务入参
 *  - 完成判定由运行时负责（稳定收尾）
 *  - 产物 = 工作区在本轮新增/修改的文件（只记录，不校验、不提交）
 */
export async function runAgent(ctx: ExecContext): Promise<ExecOutcome> {
  const { task, cfg, log } = ctx;
  const type = cfg.types[task.type];
  if (!type?.prompt) throw new Error(`类型 ${task.type} 没有配置 prompt`);

  const promptFile = path.isAbsolute(type.prompt) ? type.prompt : path.resolve(cfg.rootDir, type.prompt);
  if (!fs.existsSync(promptFile)) throw new Error(`提示词模板不存在：${promptFile}`);
  const prompt = renderTemplate(fs.readFileSync(promptFile, "utf8"), taskVars(task, cfg));

  const model = type.model || cfg.runtime.model;
  if (!model) throw new Error(`类型 ${task.type} 没有配置 model，runtime.model 也为空`);

  const runtime = await ctx.runtime();
  const before = snapshotDir(cfg.workspace);

  const title = `${task.id} ${task.title || task.type}`.slice(0, 80);
  const sessionId = await runtime.createSession({ title, model });
  ctx.store.setSession(task.id, task.worker, sessionId);
  log.info(`  ${task.id} 会话 ${sessionId}`);

  await runtime.prompt(sessionId, prompt);
  const result = await runtime.waitForResult(sessionId, type.timeoutSeconds * 1000);

  const out = emptyOutcome();
  out.sessionId = sessionId;
  out.cost = result.cost;
  out.result = clip(result.text);

  if (result.status === "timeout") {
    out.retryable = false;
    out.result = out.result || `会话超时（>${Math.round(type.timeoutSeconds / 60)} 分钟），已中断`;
    return out;
  }

  const after = snapshotDir(cfg.workspace);
  out.artifacts = diffSnapshot(before, after);

  if (result.status === "failed") {
    out.rateLimited = looksRateLimited(`${result.outcome} ${result.text}`);
    if (!out.rateLimited) {
      throw new Error(`会话结果失败（outcome=${result.outcome || "?"}）${result.text ? `：${clip(result.text, 200)}` : ""}`);
    }
  }
  return out;
}
