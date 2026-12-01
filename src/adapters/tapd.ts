import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { SourceConfig } from "../config.ts";

/**
 * TAPD 只读取数（从 bugbot 的 snapshot.ts 移植，行为保持一致）。
 * 只做三件事：读 token、按 source 拉缺陷、算内容指纹。
 */

const BASE = "https://api.tapd.cn";
const PAGE_LIMIT = 200;
const MAX_PAGES = 50;
const HTTP_TIMEOUT_MS = 25_000;
const FIELDS = "id,title,status,current_owner,created,modified";

export type Bug = {
  id: string;
  workspaceId: string;
  workspaceName: string;
  title: string;
  status: string;
  owner: string;
  created: string;
  modified: string;
};

export type SourceResult = {
  id: string;
  name: string;
  ok: boolean;
  error: string;
  bugs: Bug[];
  workspaces: number;
  requests: number;
};

export type Stats = { requests: number };

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function readToken(): string {
  const fromEnv = (process.env.TAPD_ACCESS_TOKEN ?? "").trim();
  if (fromEnv) return fromEnv;
  const file = path.join(os.homedir(), ".tapd.json");
  if (!fs.existsSync(file)) {
    throw new Error(`未找到 TAPD token：请设置 TAPD_ACCESS_TOKEN，或写入 ${file} 的 access_token`);
  }
  const json = JSON.parse(fs.readFileSync(file, "utf8")) as { access_token?: string };
  const token = (json.access_token ?? "").trim();
  if (!token) throw new Error(`${file} 里没有 access_token`);
  return token;
}

async function api<T>(pathname: string, params: Record<string, string | number>, token: string, stats: Stats): Promise<T> {
  const qs = new URLSearchParams(
    Object.entries(params).map(([k, v]) => [k, String(v)] as [string, string]),
  );
  const url = `${BASE}${pathname}?${qs.toString()}`;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    stats.requests++;
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return (await res.json()) as T;
    } catch (e) {
      lastError = e;
      if (attempt === 1) await sleep(1500);
    }
  }
  throw new Error(`${pathname} 请求失败：${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export async function discoverWorkspaces(token: string, stats: Stats): Promise<Array<{ id: string; name: string }>> {
  const resp = await api<{ data?: Array<{ Workspace?: { id?: string; name?: string } }> }>(
    "/workspaces/user_participant_projects", { limit: 200 }, token, stats,
  );
  const out: Array<{ id: string; name: string }> = [];
  for (const row of resp.data ?? []) {
    const w = row.Workspace ?? {};
    if (w.id) out.push({ id: String(w.id), name: (w.name ?? "").trim() });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

function clean(text: unknown): string {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function cleanOwner(value: unknown): string {
  return String(value ?? "").split(";").map((s) => s.trim()).filter(Boolean).join(";");
}

function normalize(bug: Record<string, unknown>, wsId: string, wsName: string): Bug | null {
  const id = String(bug.id ?? "").trim();
  if (!id) return null;
  return {
    id,
    workspaceId: wsId,
    workspaceName: wsName,
    title: clean(bug.title),
    status: clean(bug.status),
    owner: cleanOwner(bug.current_owner) || "?",
    created: clean(bug.created),
    modified: clean(bug.modified),
  };
}

async function fetchBugsInWorkspace(
  ws: { id: string; name: string }, source: SourceConfig, extraFilter: Record<string, string>,
  token: string, stats: Stats,
): Promise<Bug[]> {
  const bugs: Bug[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const resp = await api<{ data?: Array<{ Bug?: Record<string, unknown> }> }>(
      "/bugs",
      { workspace_id: ws.id, ...source.filter, ...extraFilter, limit: PAGE_LIMIT, page, fields: FIELDS },
      token, stats,
    );
    const batch = (resp.data ?? []).map((d) => d.Bug ?? {});
    for (const raw of batch) {
      const bug = normalize(raw, ws.id, ws.name);
      if (bug) bugs.push(bug);
    }
    if (batch.length < PAGE_LIMIT) return bugs;
    if (page === MAX_PAGES) {
      throw new Error(`工作区 ${ws.id} 翻到第 ${MAX_PAGES} 页仍满，疑似分页异常，本轮放弃以免漏检`);
    }
  }
  return bugs;
}

function deltaFilter(source: SourceConfig, watermark: string | null): Record<string, string> {
  if (source.mode !== "delta") return {};
  if (source.filter.modified) return {};
  if (!watermark) return {};
  const overlap = (source.overlapMinutes ?? 30) * 60_000;
  const since = new Date(new Date(watermark).getTime() - overlap);
  const pad = (n: number) => String(n).padStart(2, "0");
  const text = `${since.getFullYear()}-${pad(since.getMonth() + 1)}-${pad(since.getDate())} `
    + `${pad(since.getHours())}:${pad(since.getMinutes())}:${pad(since.getSeconds())}`;
  return { modified: `>${text}` };
}

/** 客户端过滤：TAPD 的负向过滤参数会被静默忽略，所以状态排除必须自己做 */
export function filterSkipped(bugs: Bug[], skipStatus: string[]): Bug[] {
  if (skipStatus.length === 0) return bugs;
  const skip = new Set(skipStatus.map((s) => s.toLowerCase()));
  return bugs.filter((b) => !skip.has(b.status.toLowerCase()));
}

/** 跑一个 source：所有工作区都成功才算成功（任一失败就不采信、不推进水位） */
export async function runSource(
  source: SourceConfig, token: string, watermark: string | null,
): Promise<SourceResult> {
  const stats: Stats = { requests: 0 };
  const name = source.name || source.id;
  try {
    const workspaces = source.workspaces === "auto"
      ? await discoverWorkspaces(token, stats)
      : source.workspaces.map((id) => ({ id: String(id), name: String(id) }));

    const merged = new Map<string, Bug>();
    const failures: string[] = [];

    for (const ws of workspaces) {
      try {
        const bugs = await fetchBugsInWorkspace(ws, source, deltaFilter(source, watermark), token, stats);
        for (const b of bugs) merged.set(b.id, b);
      } catch (e) {
        failures.push(`${ws.name || ws.id}(${e instanceof Error ? e.message : String(e)})`);
      }
    }

    if (failures.length > 0) {
      return {
        id: source.id, name, ok: false,
        error: `${failures.length}/${workspaces.length} 个工作区失败：${failures.slice(0, 5).join("；")}`,
        bugs: [], workspaces: workspaces.length, requests: stats.requests,
      };
    }
    const kept = filterSkipped([...merged.values()], source.skipStatus);
    return { id: source.id, name, ok: true, error: "", bugs: kept, workspaces: workspaces.length, requests: stats.requests };
  } catch (e) {
    return { id: source.id, name, ok: false, error: e instanceof Error ? e.message : String(e), bugs: [], workspaces: 0, requests: stats.requests };
  }
}

/** 内容指纹：标题/状态/处理人/最后修改任一变化都会变 */
export function fingerprint(b: Pick<Bug, "id" | "workspaceId" | "title" | "status" | "owner" | "modified">): string {
  const raw = [b.id, b.workspaceId, b.title, b.status, b.owner, b.modified].join("|");
  return createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16);
}
