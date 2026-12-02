import fs from "node:fs";
import path from "node:path";
import type { ResolvedConfig, TypeConfig } from "./config.ts";
import type { TaskRow } from "./store.ts";
import { renderTemplate, taskVars } from "./prompt.ts";
import { diffSnapshot, snapshotDir, type DirSnapshot } from "./workspace.ts";

/**
 * 产物校验（09 方案 N1）：
 *  - 类型配置 artifacts.require/watch 用任务变量渲染；
 *  - 快照只扫 watch 根，键统一成「workspace 相对路径」，require 可直接比对；
 *  - 根必须在 workspace 内，越界直接判失败。
 */

export type ArtifactRoot = { abs: string; prefix: string };

export type ArtifactSpec = {
  /** 快照根（abs + 相对 workspace 的前缀） */
  roots: ArtifactRoot[];
  /** 必须本次新建/更新的文件（workspace 相对路径） */
  require: string[];
};

const toPosix = (p: string): string => p.replace(/\\/g, "/");

function renderPath(template: string, vars: Record<string, string>): string {
  try {
    return renderTemplate(template, vars).trim();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`产物路径模板渲染失败（${template}）：${msg}`);
  }
}

function parseLocalTime(text: string): number {
  if (!text) return 0;
  const t = Date.parse(text.replace(" ", "T"));
  return Number.isFinite(t) ? t : 0;
}

/** 读取类型的 artifacts 配置；未配置或为空返回 null（交给旧 requireArtifacts 逻辑） */
export function buildArtifactSpec(
  type: TypeConfig | undefined,
  task: TaskRow,
  cfg: ResolvedConfig,
): ArtifactSpec | null {
  const conf = type?.artifacts;
  if (!conf || (conf.require.length === 0 && conf.watch.length === 0)) return null;

  const vars = taskVars(task, cfg);
  const ws = path.resolve(cfg.workspace);
  const inside = (abs: string): boolean => {
    const rel = path.relative(ws, abs);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const toRel = (abs: string): string => toPosix(path.relative(ws, abs));

  const require = conf.require.map((tpl) => {
    const abs = path.resolve(ws, renderPath(tpl, vars));
    if (!inside(abs)) throw new Error(`artifacts.require 越界（不在 workspace 内）：${tpl} → ${abs}`);
    return toRel(abs);
  });

  const watchTpls = conf.watch.length > 0
    ? conf.watch
    : [...new Set(require.map((rel) => toPosix(path.posix.dirname(rel))))];

  const roots: ArtifactRoot[] = watchTpls.map((tpl) => {
    const abs = path.resolve(ws, renderPath(tpl, vars));
    if (!inside(abs)) throw new Error(`artifacts.watch 越界（不在 workspace 内）：${tpl} → ${abs}`);
    const rel = toRel(abs);
    return { abs, prefix: rel && rel !== "." ? `${rel.replace(/\/$/, "")}/` : "" };
  });

  // 两个根互相包含会键冲突；配置错直接在任务里报出来
  if (roots.length > 1 && roots.some((r) => r.prefix === "")) {
    throw new Error(`artifacts.watch 根重叠：workspace 根不能与子目录同时配置（${roots.map((r) => r.abs).join(", ")}）`);
  }
  for (let i = 0; i < roots.length; i++) {
    for (let k = 0; k < roots.length; k++) {
      if (i === k) continue;
      const a = roots[i]!;
      const b = roots[k]!;
      if (a.prefix === b.prefix || (a.prefix.startsWith(b.prefix) && b.prefix !== "")) {
        throw new Error(`artifacts.watch 根重叠：${a.abs} 与 ${b.abs}`);
      }
    }
  }

  return { roots, require };
}

/** 按根分别快照，再拼成 workspace 相对键合并 */
export function snapshotRoots(roots: ArtifactRoot[]): DirSnapshot {
  const out: DirSnapshot = new Map();
  for (const root of roots) {
    for (const [rel, stat] of snapshotDir(root.abs)) {
      out.set(root.prefix + rel, stat);
    }
  }
  return out;
}

export function changedArtifacts(before: DirSnapshot, after: DirSnapshot, limit = 200): string[] {
  return diffSnapshot(before, after, limit);
}

/** require 里哪些没有在本次变化集合里出现 */
export function missingRequired(required: string[], changed: string[]): string[] {
  const set = new Set(changed);
  return required.filter((rel) => !set.has(rel));
}

/** program 执行器：返回值里有，或文件存在且本次跑过（mtime >= started_at） */
export function missingRequiredForProgram(
  workspace: string,
  required: string[],
  returned: string[],
  startedAt: string,
): string[] {
  const set = new Set(returned.map(toPosix));
  const startMs = parseLocalTime(startedAt);
  return required.filter((rel) => {
    if (set.has(rel)) return false;
    try {
      const st = fs.statSync(path.join(workspace, rel));
      return !(startMs === 0 || st.mtimeMs >= startMs - 1000);
    } catch {
      return true;
    }
  });
}
