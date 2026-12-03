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
