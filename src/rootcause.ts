import fs from "node:fs";
import path from "node:path";

/**
 * 通知里那句「根因」从哪来：
 *  1. 会话最后一条回复里以 `根因：` / `根因是` 开头的那句（0 成本，先命中）；
 *  2. 读要求的产物 `原因分析文档.md`，取 `## 根因` 小节首行或 `## 结论` 里的根因段（0 成本）；
 *  3. 仍太长（> maxChars）才发给一次性的免费/廉价模型压成一句（走 HTTP，不开 agent 会话）。
 *
 * 为什么要 3：文档里那句常常 150~250 字，企微消息里一行读不完；
 * 但只要 1/2 能拿到，就绝不为了「润色」多发一次网络请求。
 */

export type RootCauseConfig = {
  /** 关掉后只做本地解析，绝不发网络请求 */
  enabled: boolean;
  /** OpenAI 兼容的 chat/completions 地址 */
  endpoint: string;
  model: string;
  /** 从哪个环境变量取 key（不写进配置，避免进 git） */
  keyEnv: string;
  /** key 文件（JSON：{"key":"..."}）；优先级高于 keyEnv，用来换账号/免费额度 */
  keyFile: string;
  /** 消息里够用的一句话长度；超过才压缩 */
  maxChars: number;
  timeoutMs: number;
};

export const DEFAULT_ROOT_CAUSE: RootCauseConfig = {
  enabled: true,
  endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
  model: "qwen-flash",
  keyEnv: "DASHSCOPE_API_KEY",
  keyFile: "",
  maxChars: 120,
  timeoutMs: 15_000,
};

/** 库里 root_cause 列的上限（store.finishRun 也按 500 截） */
const MAX_STORE = 500;

/** 去 markdown 装饰、序号与「一句话：」「根因是」之类前缀，只留正文 */
export function cleanLine(line: string): string {
  let s = String(line ?? "").replace(/\s+/g, " ").trim();
  s = s.replace(/^[-*>·•]\s*/, "");
  s = s.replace(/\*\*/g, "");
  s = s.replace(/^`([^`]*)`$/, "$1");
  s = s.replace(/^\d+[.、)）]\s*/, "");
  s = s.replace(/^一句话\s*[：:，,]\s*/, "");
  s = s.replace(/^根因(?:是|为)?\s*[：:，,]?\s*/, "");
  return s.trim();
}

/** 从一段自由文本里抠「根因：xxx」；不要求行首，兼容「根因是」 */
export function fromText(text: string): string {
  const m = /根因\s*[：:是]\s*([^\n]+)/.exec(String(text ?? ""));
  if (!m) return "";
  return cleanLine(m[1] ?? "");
}

type Section = { title: string; body: string[] };

function splitSections(markdown: string): Section[] {
  const out: Section[] = [{ title: "", body: [] }];
  for (const line of String(markdown ?? "").split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (m) out.push({ title: (m[1] ?? "").trim(), body: [] });
    else out[out.length - 1]!.body.push(line);
  }
  return out;
}

function firstContent(body: string[]): string {
  for (const raw of body) {
    if (/^\s*\|/.test(raw)) continue; // 跳过表格行
    const s = cleanLine(raw);
    if (s) return s;
  }
  return "";
}

/**
 * 从分析文档里取根因：先找 `## 根因` 小节首行，再退到 `## 结论` 里带「根因」的那段。
 * 文档结构是 prompts/analyze.md 约定死的，所以这里按标题匹配即可。
 */
export function fromDoc(markdown: string): string {
  const secs = splitSections(markdown);
  const root = secs.find((s) => /根因/.test(s.title));
  if (root) {
    const line = firstContent(root.body);
    if (line) return line;
  }
  const concl = secs.find((s) => /结论/.test(s.title));
  if (concl) {
    const hit = concl.body.find((l) => /根因\s*[：:是]/.test(l));
    if (hit) {
      const line = cleanLine(hit);
      if (line) return line;
    }
    const line = firstContent(concl.body);
    if (line) return line;
  }
  return "";
}

function clip(text: string, max: number): string {
  const s = text.trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** 取 key：显式 keyFile 优先（换账号不影响全局环境变量），否则读 keyEnv */
function apiKey(opts: RootCauseConfig): string {
  if (opts.keyFile) {
    try {
      const j = JSON.parse(fs.readFileSync(opts.keyFile, "utf8")) as Record<string, unknown>;
      const v = String(j.key ?? j.apiKey ?? j[opts.keyEnv] ?? "").trim();
      if (v) return v;
    } catch { /* 文件不存在/格式不对就走环境变量 */ }
  }
  return (process.env[opts.keyEnv] ?? "").trim();
}

/** 一次性压缩：只喂那一段文字，不开 agent 会话，不计入 task_runs 成本 */
export async function summarize(
  text: string,
  opts: RootCauseConfig,
  fetcher: Fetcher = fetch as unknown as Fetcher,
): Promise<string> {
  const key = apiKey(opts);
  if (!key) throw new Error(`没有可用的 key（${opts.keyFile || "未配 keyFile"} / $${opts.keyEnv}）`);
  const res = await fetcher(opts.endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: opts.model,
      temperature: 0.2,
      max_tokens: 300,
      messages: [
        {
          role: "system",
          content:
            `你是压缩器。把用户给的缺陷根因压缩成一句中文，不超过 ${opts.maxChars} 字。`
            + "只压缩，不得新增事实，不得省略关键对象（服务 / 表 / 字段 / 接口 / 报错）。"
            + "只输出这一句话，不要解释、不要前缀、不要引号。",
        },
        { role: "user", content: text.slice(0, 2000) },
      ],
    }),
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} ${body.slice(0, 120)}`.trim());
  }
  const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const raw = String(j.choices?.[0]?.message?.content ?? "");
  return cleanLine(raw.split(/\r?\n/).find((l) => l.trim()) ?? "");
}

export type ResolveInput = {
  /** 会话最后一条回复 */
  resultText: string;
  /** 产物相对路径（相对 workspace） */
  artifacts: string[];
  workspace: string;
  opts: RootCauseConfig;
  log?: (msg: string) => void;
  /** 测试注入；默认全局 fetch */
  fetcher?: Fetcher;
};

/**
 * 三级兜底取根因。任何一级失败都不抛：通知不能因为「一句话没压缩好」而晚发或丢发。
 * 拿不到就返回空串，由调用方决定文案（notify-drain 写「见文档」）。
 */
export async function resolveRootCause(input: ResolveInput): Promise<string> {
  const opts = input.opts ?? DEFAULT_ROOT_CAUSE;
  const max = Math.max(20, Math.trunc(opts.maxChars) || 120);

  let text = fromText(input.resultText);

  if (!text) {
    const doc = (input.artifacts ?? []).map(String).find((a) => /原因分析文档\.md$/.test(a) && a);
    if (doc && input.workspace) {
      try {
        const abs = path.isAbsolute(doc) ? doc : path.resolve(input.workspace, doc);
        text = fromDoc(fs.readFileSync(abs, "utf8"));
      } catch { /* 文档没读到就当没有，不打断完成流程 */ }
    }
  }

  if (!text) return "";
  if (text.length <= max) return text.slice(0, MAX_STORE);

  if (!opts.enabled) return clip(text, max);

  try {
    const short = await summarize(text, opts, input.fetcher);
    if (short) return short.slice(0, MAX_STORE);
    input.log?.("根因压缩返回空，保留原文");
  } catch (e) {
    input.log?.(`根因压缩失败，保留原文（${text.length} 字）：${e instanceof Error ? e.message : String(e)}`);
  }
  return clip(text, max);
}
