import type { ResolvedConfig } from "./config.ts";
import type { TaskRow } from "./store.ts";

export type Vars = Record<string, string>;

/**
 * 极简模板：只支持 {{ key }}，不认识的变量直接报错（拼错时能立刻发现）。
 * 故意不做条件/循环——任务提示词应当简单。
 */
export function renderTemplate(text: string, vars: Vars): string {
  const missing = new Set<string>();
  const out = text.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_, key: string) => {
    if (key in vars) return vars[key] as string;
    missing.add(key);
    return "";
  });
  if (missing.size > 0) {
    throw new Error(`提示词模板里有未知变量：${[...missing].map((k) => `{{${k}}}`).join(", ")}`);
  }
  return out.trimEnd() + "\n";
}

function scalar(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

export function taskVars(task: TaskRow, cfg: ResolvedConfig): Vars {
  const payload = safeJson(task.payload);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const vars: Vars = {
    task_id: task.id,
    type: task.type,
    title: task.title,
    payload_json: JSON.stringify(payload, null, 2),
    workspace: cfg.workspace,
    data: cfg.data,
    today: now.toISOString().slice(0, 10),
    date,
    parent_id: task.parent_id,
  };
  for (const [k, v] of Object.entries(payload)) vars[k] = scalar(v);
  return vars;
}

export function safeJson(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch { /* 落到空对象 */ }
  return {};
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * 幂等键模板：{payload 字段} + 内置 {date} / {bucket5m}。
 * 渲染为空 → 视为「不参与去重」。
 */
export function renderDedupe(template: string, payload: Record<string, unknown>, now = new Date()): string {
  if (!template) return "";
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const bucketMin = Math.floor(now.getMinutes() / 5) * 5;
  const bucket = `${date}T${pad(now.getHours())}:${pad(bucketMin)}`;
  const out = template.replace(/\{\s*([A-Za-z0-9_.-]+)\s*\}/g, (_, key: string) => {
    if (key === "date") return date;
    if (key === "bucket5m") return bucket;
    return scalar(payload[key]);
  });
  return out.trim();
}
