import type { DatabaseSync } from "node:sqlite";

/** 统计窗口：[from, to)，本机时区 "YYYY-MM-DD HH:mm:ss" */
export type StatsWindow = { from: string; to: string };

export type TaskStats = {
  n: number;
  done: number;
  retrying: number;
  failedFinal: number;
  cancelled: number;
};

export type RunStats = {
  runs: number;
  done: number;
  failed: number;
  rateLimited: number;
  crashed: number;
  usd: number;
  cny: number;
  tin: number;
  tout: number;
  treason: number;
};

export type TypeCost = { type: string; usd: number; runs: number };
export type FailedTask = { id: string; type: string; error: string; payload: string };

/** 按天聚合的一行（日期为本机时区的 YYYY-MM-DD） */
export type SeriesPoint = {
  date: string;
  tasks: number;
  done: number;
  failed: number;
  runs: number;
  runsDone: number;
  runsFailed: number;
  usd: number;
  cny: number;
};

export type StatsResult = {
  window: StatsWindow;
  tasks: TaskStats;
  runs: RunStats;
  topTypes: TypeCost[];
  failed: FailedTask[];
};

/**
 * 日报与 `GET /stats` 共用的统计口径（唯一实现）。
 * - 任务数按 COALESCE(finished_at, updated_at) 落窗口（非终态失败没有 finished_at）
 * - 花费 / token 按 task_runs.finished_at 落窗口
 */
export function collectStats(db: DatabaseSync, from: string, to: string): StatsResult {
  const tasks = db.prepare(`
    SELECT COUNT(*) n,
           SUM(status='done') done,
           SUM(status='failed' AND attempts < max_attempts) retrying,
           SUM(status='failed' AND attempts >= max_attempts) failed_final,
           SUM(status='cancelled') cancelled
      FROM tasks
     WHERE COALESCE(NULLIF(finished_at,''), updated_at) >= ?
       AND COALESCE(NULLIF(finished_at,''), updated_at) < ?
  `).get(from, to) as Record<string, number | null>;

  const runs = db.prepare(`
    SELECT COUNT(*) runs,
           SUM(status='done') done,
           SUM(status='failed') failed,
           SUM(status='rate_limited') rate_limited,
           SUM(status='crashed') crashed,
           COALESCE(SUM(cost_usd),0) usd,
           COALESCE(SUM(cost_cny),0) cny,
           COALESCE(SUM(json_extract(tokens_json,'$.input')),0) tin,
           COALESCE(SUM(json_extract(tokens_json,'$.output')),0) tout,
           COALESCE(SUM(json_extract(tokens_json,'$.reasoning')),0) treason
      FROM task_runs
     WHERE finished_at >= ? AND finished_at < ?
  `).get(from, to) as Record<string, number | null>;

  const topTypes = db.prepare(`
    SELECT t.type, COALESCE(SUM(r.cost_usd),0) usd, COUNT(*) runs
      FROM task_runs r JOIN tasks t ON t.id = r.task_id
     WHERE r.finished_at >= ? AND r.finished_at < ?
     GROUP BY t.type
     ORDER BY usd DESC, runs DESC
     LIMIT 5
  `).all(from, to) as Array<{ type: string; usd: number; runs: number }>;

  const failed = db.prepare(`
    SELECT id, type, error, payload
      FROM tasks
     WHERE status='failed' AND attempts >= max_attempts
       AND COALESCE(NULLIF(finished_at,''), updated_at) >= ?
       AND COALESCE(NULLIF(finished_at,''), updated_at) < ?
     ORDER BY updated_at DESC
     LIMIT 20
  `).all(from, to) as FailedTask[];

  return {
    window: { from, to },
    tasks: {
      n: Number(tasks.n ?? 0),
      done: Number(tasks.done ?? 0),
      retrying: Number(tasks.retrying ?? 0),
      failedFinal: Number(tasks.failed_final ?? 0),
      cancelled: Number(tasks.cancelled ?? 0),
    },
    runs: {
      runs: Number(runs.runs ?? 0),
      done: Number(runs.done ?? 0),
      failed: Number(runs.failed ?? 0),
      rateLimited: Number(runs.rate_limited ?? 0),
      crashed: Number(runs.crashed ?? 0),
      usd: Number(runs.usd ?? 0),
      cny: Number(runs.cny ?? 0),
      tin: Number(runs.tin ?? 0),
      tout: Number(runs.tout ?? 0),
      treason: Number(runs.treason ?? 0),
    },
    topTypes: topTypes.map((t) => ({ type: t.type, usd: Number(t.usd), runs: Number(t.runs) })),
    failed,
  };
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** [from, to) 覆盖到的本机日期，含首尾（to 的日期也回填 0，方便画图） */
function eachDate(from: string, to: string): string[] {
  const out: string[] = [];
  const start = new Date(`${from.slice(0, 10)}T00:00:00`);
  const end = new Date(`${to.slice(0, 10)}T00:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return out;
  for (let d = start; d <= end; d = new Date(d.getTime() + 86_400_000)) {
    out.push(`${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`);
  }
  return out;
}

/**
 * 按天聚合（趋势图用）。口径与 collectStats 一致：
 * 任务按 COALESCE(finished_at, updated_at) 落天，花费按 task_runs.finished_at 落天。
 * 没有数据的天会补一行 0，前端不用自己填洞。
 */
export function collectSeries(db: DatabaseSync, from: string, to: string): SeriesPoint[] {
  const taskRows = db.prepare(`
    SELECT substr(COALESCE(NULLIF(finished_at,''), updated_at), 1, 10) d,
           COUNT(*) n, SUM(status='done') done, SUM(status='failed') failed
      FROM tasks
     WHERE COALESCE(NULLIF(finished_at,''), updated_at) >= ?
       AND COALESCE(NULLIF(finished_at,''), updated_at) < ?
     GROUP BY d
  `).all(from, to) as Array<{ d: string; n: number; done: number | null; failed: number | null }>;

  const runRows = db.prepare(`
    SELECT substr(finished_at, 1, 10) d, COUNT(*) runs,
           SUM(status='done') done, SUM(status='failed') failed,
           COALESCE(SUM(cost_usd),0) usd, COALESCE(SUM(cost_cny),0) cny
      FROM task_runs
     WHERE finished_at >= ? AND finished_at < ?
     GROUP BY d
  `).all(from, to) as Array<{
    d: string; runs: number; done: number | null; failed: number | null; usd: number; cny: number;
  }>;

  const byDate = new Map<string, SeriesPoint>();
  for (const date of eachDate(from, to)) {
    byDate.set(date, { date, tasks: 0, done: 0, failed: 0, runs: 0, runsDone: 0, runsFailed: 0, usd: 0, cny: 0 });
  }
  for (const r of taskRows) {
    const p = byDate.get(r.d);
    if (!p) continue;
    p.tasks = Number(r.n ?? 0);
    p.done = Number(r.done ?? 0);
    p.failed = Number(r.failed ?? 0);
  }
  for (const r of runRows) {
    const p = byDate.get(r.d);
    if (!p) continue;
    p.runs = Number(r.runs ?? 0);
    p.runsDone = Number(r.done ?? 0);
    p.runsFailed = Number(r.failed ?? 0);
    p.usd = Number(r.usd ?? 0);
    p.cny = Number(r.cny ?? 0);
  }
  return [...byDate.values()];
}
