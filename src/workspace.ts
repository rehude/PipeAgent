import fs from "node:fs";
import path from "node:path";

export type DirSnapshot = Map<string, { mtimeMs: number; size: number }>;

const DEFAULT_IGNORE = [".git", "node_modules", ".pipeagent", "dist", "target", ".idea", ".vscode"];

/**
 * 轻量目录快照：只记相对路径 + mtime + size，用于「任务跑完产出了哪些文件」。
 * 只记录、不校验、不提交。
 */
export function snapshotDir(dir: string, opts: { ignore?: string[]; maxEntries?: number } = {}): DirSnapshot {
  const ignore = new Set([...DEFAULT_IGNORE, ...(opts.ignore ?? [])]);
  const maxEntries = opts.maxEntries ?? 20_000;
  const out: DirSnapshot = new Map();
  const walk = (abs: string, prefix: string): void => {
    if (out.size >= maxEntries) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.size >= maxEntries) return;
      if (ignore.has(ent.name)) continue;
      const full = path.join(abs, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!ent.isFile()) continue;
      try {
        const st = fs.statSync(full);
        out.set(rel.replace(/\\/g, "/"), { mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // 读不到就当没出现
      }
    }
  };
  walk(dir, "");
  return out;
}

/** 新增 / 内容变了的文件（相对路径，最多 limit 条） */
export function diffSnapshot(before: DirSnapshot, after: DirSnapshot, limit = 200): string[] {
  const changed: string[] = [];
  for (const [rel, cur] of after) {
    const prev = before.get(rel);
    if (!prev) { changed.push(rel); continue; }
    if (prev.mtimeMs !== cur.mtimeMs || prev.size !== cur.size) changed.push(rel);
    if (changed.length >= limit) break;
  }
  return changed;
}
