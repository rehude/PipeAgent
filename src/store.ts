import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type TaskStatus = "pending" | "running" | "done" | "failed" | "cancelled";

export type TaskRow = {
  id: string;
  type: string;
  payload: string;
  title: string;
  dedupe_key: string;
  dedupe_ever: number;
  run_at: string;
  priority: number;
  status: TaskStatus;
  attempts: number;
  max_attempts: number;
  lease_until: string;
  worker: string;
  parent_id: string;
  result: string;
  error: string;
  session_id: string;
  artifacts: string;
  created_at: string;
  started_at: string;
  finished_at: string;
  updated_at: string;
};

export type EventRow = { id: number; task_id: string; at: string; kind: string; message: string };

export type RunStatus = "running" | "done" | "failed" | "rate_limited" | "cancelled" | "crashed";

export type RunRow = {
  id: number;
  task_id: string;
  attempt: number;
  worker: string;
  session_id: string;
  model: string;
  started_at: string;
  finished_at: string;
  status: RunStatus;
  cost_usd: number;
  fx_rate: number;
  cost_cny: number;
  tokens_json: string;
  error: string;
  root_cause: string;
};

export type ProduceInput = {
  type: string;
  payload: Record<string, unknown>;
  title?: string;
  dedupeKey?: string;
  /** active = 仅未结束任务占键；ever = 已完成的任务也占键 */
  dedupeScope?: "active" | "ever";
  runAt?: string;
  priority?: number;
  parentId?: string;
  maxAttempts?: number;
};

export type ProduceResult = { task: TaskRow; deduped: boolean };

export type RunFinishInput = {
  status: Exclude<RunStatus, "running">;
  costUsd?: number;
  fxRate?: number;
  costCny?: number;
  tokens?: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  model?: string;
  error?: string;
  rootCause?: string;
};

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatTime(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function nowIso(): string {
  return formatTime(new Date());
}

export function isoAfter(sec: number): string {
  return formatTime(new Date(Date.now() + sec * 1000));
}

/** DatabaseSync 是同步 API：初始化期的短暂等待只能忙等 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const SCHEMA_VERSION = 3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id            TEXT PRIMARY KEY,
  type          TEXT NOT NULL,
  payload       TEXT NOT NULL DEFAULT '{}',
  title         TEXT NOT NULL DEFAULT '',
  dedupe_key    TEXT NOT NULL DEFAULT '',
  dedupe_ever   INTEGER NOT NULL DEFAULT 0,
  run_at        TEXT NOT NULL,
  priority      INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'pending',
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL DEFAULT 3,
  lease_until   TEXT NOT NULL DEFAULT '',
  worker        TEXT NOT NULL DEFAULT '',
  parent_id     TEXT NOT NULL DEFAULT '',
  result        TEXT NOT NULL DEFAULT '',
  error         TEXT NOT NULL DEFAULT '',
  session_id    TEXT NOT NULL DEFAULT '',
  artifacts     TEXT NOT NULL DEFAULT '[]',
  created_at    TEXT NOT NULL,
  started_at    TEXT NOT NULL DEFAULT '',
  finished_at   TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_claim ON tasks(status, run_at, priority DESC, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_dedupe
  ON tasks(type, dedupe_key) WHERE dedupe_key <> '' AND status IN ('pending','running');
CREATE INDEX IF NOT EXISTS idx_type_status ON tasks(type, status);
CREATE INDEX IF NOT EXISTS idx_parent ON tasks(parent_id);
CREATE TABLE IF NOT EXISTS task_events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  at      TEXT NOT NULL,
  kind    TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, id);

CREATE TABLE IF NOT EXISTS task_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT NOT NULL,
  attempt     INTEGER NOT NULL,
  worker      TEXT NOT NULL DEFAULT '',
  session_id  TEXT NOT NULL DEFAULT '',
  model       TEXT NOT NULL DEFAULT '',
  started_at  TEXT NOT NULL,
  finished_at TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'running',
  cost_usd    REAL NOT NULL DEFAULT 0,
  fx_rate     REAL NOT NULL DEFAULT 0,
  cost_cny    REAL NOT NULL DEFAULT 0,
  tokens_json TEXT NOT NULL DEFAULT '{"input":0,"output":0,"reasoning":0,"cacheRead":0,"cacheWrite":0}',
  error       TEXT NOT NULL DEFAULT '',
  root_cause  TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_run_attempt ON task_runs(task_id, attempt);
CREATE INDEX IF NOT EXISTS idx_run_finished ON task_runs(finished_at);
CREATE INDEX IF NOT EXISTS idx_run_status ON task_runs(status);

CREATE TABLE IF NOT EXISTS notifications (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT NOT NULL DEFAULT '',
  bug_id      TEXT NOT NULL DEFAULT '',
  event       TEXT NOT NULL,
  channel     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',
  attempts    INTEGER NOT NULL DEFAULT 0,
  error       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  sent_at     TEXT NOT NULL DEFAULT '',
  UNIQUE (task_id, event, channel)
);
CREATE INDEX IF NOT EXISTS idx_notify_pending ON notifications(status, created_at);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export class Store {
  readonly dbPath: string;
  private db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000");
      this.initWal();
      this.db.exec("PRAGMA synchronous = NORMAL");
      this.db.exec("PRAGMA foreign_keys = OFF");
      this.db.exec(SCHEMA);
      this.migrate();
    } catch (e) {
      this.close();
      throw e;
    }
  }

  private initWal(): void {
    for (let i = 0; i < 20; i++) {
      try {
        this.db.exec("PRAGMA journal_mode = WAL");
        return;
      } catch (e) {
        if (i === 19) throw e;
        sleepSync(50);
      }
    }
  }

  private migrate(): void {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
      | { value?: string }
      | undefined;
    const cur = Number(row?.value ?? 0);
    if (cur > SCHEMA_VERSION) {
      throw new Error(`数据库版本 ${cur} 高于当前程序支持的 ${SCHEMA_VERSION}：${this.dbPath}`);
    }
    if (cur < 2) {
      // v1 库没有 dedupe_ever（新库建表时已包含），补列并建「已完成也占键」的唯一索引
      try {
        this.db.exec("ALTER TABLE tasks ADD COLUMN dedupe_ever INTEGER NOT NULL DEFAULT 0");
      } catch { /* 列已存在 */ }
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS uq_dedupe_ever
          ON tasks(type, dedupe_key)
          WHERE dedupe_ever = 1 AND dedupe_key <> '' AND status IN ('pending','running','done')
      `);
    }
    if (cur < 3) {
      // v3：终态（failed / cancelled）也占幂等键；重建唯一索引前先清历史重复
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(`
          UPDATE tasks SET dedupe_key = ''
           WHERE dedupe_ever = 1 AND dedupe_key <> ''
             AND id NOT IN (
               SELECT id FROM (
                 SELECT id, ROW_NUMBER() OVER (
                   PARTITION BY type, dedupe_key ORDER BY created_at DESC, id DESC
                 ) rn
                   FROM tasks WHERE dedupe_ever = 1 AND dedupe_key <> ''
               ) WHERE rn = 1
             )
        `);
        this.db.exec("DROP INDEX IF EXISTS uq_dedupe_ever");
        this.db.exec(`
          CREATE UNIQUE INDEX uq_dedupe_ever
            ON tasks(type, dedupe_key)
            WHERE dedupe_ever = 1 AND dedupe_key <> ''
              AND status IN ('pending','running','done','failed','cancelled')
        `);
        this.db.exec("COMMIT");
      } catch (e) {
        try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw e;
      }
    }
    if (cur !== SCHEMA_VERSION) {
      this.db.prepare(
        "INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(String(SCHEMA_VERSION));
    }
  }

  close(): void {
    try { this.db.close(); } catch { /* ignore */ }
  }

  // ---- meta ---------------------------------------------------------------

  getMeta(key: string): string {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value?: string } | undefined;
    return row?.value ?? "";
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  // ---- events -------------------------------------------------------------

  addEvent(taskId: string, kind: string, message = ""): void {
    this.db.prepare("INSERT INTO task_events(task_id, at, kind, message) VALUES(?, ?, ?, ?)")
      .run(taskId, nowIso(), kind, message);
  }

  eventsOf(taskId: string): EventRow[] {
    return this.db.prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC")
      .all(taskId) as unknown as EventRow[];
  }

  pruneEvents(keepDays: number): number {
    const cutoff = formatTime(new Date(Date.now() - keepDays * 86400_000));
    const r = this.db.prepare("DELETE FROM task_events WHERE at < ?").run(cutoff);
    return Number(r.changes);
  }

  // ---- task_runs（每次执行一行） -------------------------------------------

  /** 认领后、执行前调用；顺手把该任务遗留的 running 行收成 crashed */
  startRun(task: TaskRow, worker: string): number {
    this.closeRunningRuns(task.id, "crashed", "上次执行未收尾（重新认领前清理）");
    const next = this.db.prepare(
      "SELECT COALESCE(MAX(attempt), 0) + 1 AS n FROM task_runs WHERE task_id = ?",
    ).get(task.id) as { n: number };
    const r = this.db.prepare(`
      INSERT INTO task_runs(task_id, attempt, worker, session_id, model, started_at, status)
      VALUES (?, ?, ?, ?, ?, ?, 'running')
    `).run(task.id, next.n, worker, task.session_id ?? "", "", nowIso());
    return Number(r.lastInsertRowid);
  }

  /** 收尾一次执行；只改 running 行，避免重复收尾 */
  finishRun(runId: number, input: RunFinishInput): boolean {
    const tokens = input.tokens
      ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    const r = this.db.prepare(`
      UPDATE task_runs
         SET status = ?, cost_usd = ?, fx_rate = ?, cost_cny = ?, tokens_json = ?,
             model = ?, error = ?, root_cause = ?, finished_at = ?
       WHERE id = ? AND status = 'running'
    `).run(
      input.status,
      input.costUsd ?? 0,
      input.fxRate ?? 0,
      input.costCny ?? 0,
      JSON.stringify(tokens),
      input.model ?? "",
      (input.error ?? "").slice(0, 1000),
      (input.rootCause ?? "").slice(0, 500),
      nowIso(),
      runId,
    );
    return Number(r.changes) > 0;
  }

  closeRunningRuns(taskId: string, status: Exclude<RunStatus, "running">, error = ""): number {
    const r = this.db.prepare(`
      UPDATE task_runs SET status = ?, error = ?, finished_at = ?
       WHERE task_id = ? AND status = 'running'
    `).run(status, error.slice(0, 1000), nowIso(), taskId);
    return Number(r.changes);
  }

  runsOf(taskId: string): RunRow[] {
    return this.db.prepare("SELECT * FROM task_runs WHERE task_id = ? ORDER BY attempt ASC")
      .all(taskId) as unknown as RunRow[];
  }

  // ---- produce ------------------------------------------------------------

  private findDedupe(type: string, key: string, scope: "active" | "ever"): TaskRow | undefined {
    // ever：成功与所有终态（failed / cancelled）都占键，否则巡检每轮都会把失败任务再产一条
    const cond = scope === "ever"
      ? "status IN ('pending','running','done','failed','cancelled')"
      : "status IN ('pending','running')";
    return this.db.prepare(
      `SELECT * FROM tasks WHERE type = ? AND dedupe_key = ? AND ${cond} ORDER BY created_at DESC LIMIT 1`,
    ).get(type, key) as TaskRow | undefined;
  }

  produce(input: ProduceInput): ProduceResult {
    const at = nowIso();
    const key = input.dedupeKey ?? "";
    const scope = input.dedupeScope ?? "active";
    if (key) {
      const exist = this.findDedupe(input.type, key, scope);
      if (exist) {
        this.addEvent(exist.id, "deduped", `重复生产被挡：${key}`);
        return { task: exist, deduped: true };
      }
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      const id = newTaskId();
      try {
        this.db.prepare(`
          INSERT INTO tasks (id, type, payload, title, dedupe_key, dedupe_ever, run_at, priority, status,
                             attempts, max_attempts, parent_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)
        `).run(
          id, input.type, JSON.stringify(input.payload ?? {}), input.title ?? "", key,
          scope === "ever" ? 1 : 0, input.runAt ?? at, input.priority ?? 0, input.maxAttempts ?? 3,
          input.parentId ?? "", at, at,
        );
        this.addEvent(id, "produced", `${input.type}${key ? ` key=${key}` : ""}`);
        return { task: this.get(id) as TaskRow, deduped: false };
      } catch (e) {
        // 唯一索引竞争：另一个进程刚好插入同键任务，读它返回
        const msg = e instanceof Error ? e.message : String(e);
        if (/UNIQUE|constraint/i.test(msg) && key) {
          const exist = this.findDedupe(input.type, key, scope);
          if (exist) return { task: exist, deduped: true };
        }
        if (/UNIQUE/i.test(msg) && /tasks\.id/i.test(msg) && attempt < 4) continue;
        throw e;
      }
    }
    throw new Error("生产任务失败：任务 id 连续冲突");
  }

  // ---- claim / lease ------------------------------------------------------

  claim(input: {
    worker: string;
    leaseSec: number;
    retryGapMinutes: number;
    types?: string[];
    /** 明确排除的类型（串行类型已有任务在跑时用） */
    excludeTypes?: string[];
  }): TaskRow | null {
    const now = nowIso();
    const leaseUntil = isoAfter(input.leaseSec);
    const retryFloor = isoAfter(-input.retryGapMinutes * 60);

    const filters: string[] = [];
    const filterParams: string[] = [];
    if (input.types && input.types.length > 0) {
      filters.push(`type IN (${input.types.map(() => "?").join(",")})`);
      filterParams.push(...input.types);
    }
    if (input.excludeTypes && input.excludeTypes.length > 0) {
      filters.push(`type NOT IN (${input.excludeTypes.map(() => "?").join(",")})`);
      filterParams.push(...input.excludeTypes);
    }
    const typeFilter = filters.length > 0 ? ` AND ${filters.join(" AND ")}` : "";

    const sql = `
      UPDATE tasks
         SET status = 'running',
             attempts = attempts + 1,
             lease_until = ?,
             worker = ?,
             started_at = CASE WHEN started_at = '' THEN ? ELSE started_at END,
             updated_at = ?
       WHERE id = (
         SELECT id FROM tasks
          WHERE ((status = 'pending' AND run_at <= ?)
                 OR (status = 'failed' AND attempts < max_attempts AND updated_at <= ?))
                ${typeFilter}
          ORDER BY priority DESC, created_at ASC
          LIMIT 1
       )
         AND (lease_until = '' OR lease_until < ?)
       RETURNING *
    `;
    const row = this.db.prepare(sql).get(
      leaseUntil, input.worker, now, now, now, retryFloor, ...filterParams, now,
    ) as TaskRow | undefined;
    if (row) this.addEvent(row.id, "claimed", `worker=${input.worker} attempts=${row.attempts}`);
    return row ?? null;
  }

  /**
   * 按 id 直接认领（`run` / `run-one` 用）：忽略 run_at，只看是否可跑。
   * 与 claim 一样是原子更新，谁先拿到谁执行。
   */
  claimById(id: string, input: { worker: string; leaseSec: number }): TaskRow | null {
    const now = nowIso();
    const leaseUntil = isoAfter(input.leaseSec);
    const row = this.db.prepare(`
      UPDATE tasks
         SET status = 'running',
             attempts = attempts + 1,
             lease_until = ?,
             worker = ?,
             started_at = CASE WHEN started_at = '' THEN ? ELSE started_at END,
             updated_at = ?
       WHERE id = ? AND status IN ('pending', 'failed') AND (lease_until = '' OR lease_until < ?)
       RETURNING *
    `).get(leaseUntil, input.worker, now, now, id, now) as TaskRow | undefined;
    if (row) this.addEvent(row.id, "claimed", `worker=${row.worker} attempts=${row.attempts} byId`);
    return row ?? null;
  }

  heartbeat(id: string, worker: string, leaseSec: number): boolean {
    const r = this.db.prepare(
      "UPDATE tasks SET lease_until = ?, updated_at = ? WHERE id = ? AND worker = ? AND status = 'running'",
    ).run(isoAfter(leaseSec), nowIso(), id, worker);
    const ok = Number(r.changes) > 0;
    if (!ok) this.addEvent(id, "heartbeat_lost", `worker=${worker} 已不持有租约`);
    return ok;
  }

  /**
   * 回收过期租约（任何消费者都可以做）。
   * 未达上限 → 退回 pending，延迟 recoverySec 秒再跑（崩溃恢复要快，不该走业务重试间隔）；
   * 已达上限 → failed 终态，等人处理。
   */
  reapExpired(recoverySec = 30): TaskRow[] {
    const now = nowIso();
    const retryAt = isoAfter(recoverySec);
    const rows = this.db.prepare(`
      UPDATE tasks
         SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'pending' END,
             run_at = CASE WHEN attempts >= max_attempts THEN run_at ELSE ? END,
             lease_until = '',
             worker = '',
             error = '租约过期（worker 未续租）',
             finished_at = CASE WHEN attempts >= max_attempts THEN ? ELSE finished_at END,
             updated_at = ?
       WHERE status = 'running' AND lease_until <> '' AND lease_until < ?
      RETURNING *
    `).all(retryAt, now, now, now) as unknown as TaskRow[];
    for (const row of rows) {
      this.addEvent(row.id, "lease_expired", `worker=${row.worker || "?"} attempts=${row.attempts} → ${row.status}`);
      this.closeRunningRuns(row.id, "crashed", "租约过期（worker 未续租）");
    }
    return rows;
  }

  // ---- finish -------------------------------------------------------------

  /** agent 执行器建好会话后立刻落库，方便 cancel / open */
  setSession(id: string, worker: string, sessionId: string): void {
    this.db.prepare(
      "UPDATE tasks SET session_id = ?, updated_at = ? WHERE id = ? AND worker = ?",
    ).run(sessionId, nowIso(), id, worker);
  }

  complete(id: string, worker: string, input: {
    result: string;
    artifacts: string[];
    sessionId: string;
  }): boolean {
    const now = nowIso();
    const r = this.db.prepare(`
      UPDATE tasks
         SET status = 'done', result = ?, artifacts = ?, session_id = ?, error = '',
             lease_until = '', worker = '', finished_at = ?, updated_at = ?
       WHERE id = ? AND worker = ? AND status = 'running'
    `).run(input.result.slice(0, 2000), JSON.stringify(input.artifacts ?? []), input.sessionId ?? "",
      now, now, id, worker);
    const ok = Number(r.changes) > 0;
    if (ok) this.addEvent(id, "done", input.result.slice(0, 200));
    return ok;
  }

  fail(id: string, worker: string, error: string): boolean {
    const now = nowIso();
    const r = this.db.prepare(`
      UPDATE tasks
         SET status = 'failed', error = ?, lease_until = '', worker = '',
             finished_at = CASE WHEN attempts >= max_attempts THEN ? ELSE '' END,
             updated_at = ?
       WHERE id = ? AND worker = ? AND status = 'running'
    `).run(error.slice(0, 1000), now, now, id, worker);
    const ok = Number(r.changes) > 0;
    if (ok) this.addEvent(id, "failed", error.slice(0, 200));
    return ok;
  }

  /** 限流：不计 attempts，退回队列并延迟一段时间再跑 */
  rateLimited(id: string, worker: string, note: string, delaySec = 120): boolean {
    const now = nowIso();
    const r = this.db.prepare(`
      UPDATE tasks
         SET status = 'pending', attempts = MAX(attempts - 1, 0), error = ?,
             lease_until = '', worker = '', run_at = ?, updated_at = ?
       WHERE id = ? AND worker = ? AND status = 'running'
    `).run(note.slice(0, 1000), isoAfter(delaySec), now, id, worker);
    const ok = Number(r.changes) > 0;
    if (ok) this.addEvent(id, "rate_limited", `${note.slice(0, 160)}；${delaySec}s 后重试，不计 attempts`);
    return ok;
  }

  retry(id: string): { ok: boolean; reason: string } {
    const task = this.get(id);
    if (!task) return { ok: false, reason: `任务不存在：${id}` };
    if (task.status === "running") return { ok: false, reason: "任务正在跑，先 cancel 再 retry" };
    let clearedKey = "";
    if (task.dedupe_key) {
      const exist = this.db.prepare(
        "SELECT id FROM tasks WHERE type = ? AND dedupe_key = ? AND status IN ('pending','running') AND id <> ? LIMIT 1",
      ).get(task.type, task.dedupe_key, id) as { id?: string } | undefined;
      if (exist?.id) return { ok: false, reason: `同键任务已在队列：${exist.id}（用 show 查看）` };
      // 同键已有终态行（done/failed/cancelled）时，唯一索引会挡住置回 pending：
      // 人工重跑优先，清空本行的键并在事件里留原键
      const terminal = this.db.prepare(
        "SELECT id FROM tasks WHERE type = ? AND dedupe_key = ? AND status IN ('done','failed','cancelled') AND id <> ? LIMIT 1",
      ).get(task.type, task.dedupe_key, id) as { id?: string } | undefined;
      if (terminal?.id) clearedKey = task.dedupe_key;
    }
    const now = nowIso();
    this.db.prepare(
      "UPDATE tasks SET status = 'pending', attempts = 0, error = '', lease_until = '', worker = '', dedupe_key = ?, run_at = ?, updated_at = ? WHERE id = ?",
    ).run(clearedKey ? "" : task.dedupe_key, now, now, id);
    this.addEvent(
      id,
      "retried",
      clearedKey ? `手动重跑（清空幂等键 ${clearedKey}，同键已有终态任务）` : "手动重跑",
    );
    return { ok: true, reason: "" };
  }

  cancel(id: string): TaskRow | null {
    const now = nowIso();
    this.db.prepare(`
      UPDATE tasks SET status = 'cancelled', lease_until = '', worker = '',
             finished_at = ?, updated_at = ?
       WHERE id = ? AND status IN ('pending','failed','running')
    `).run(now, now, id);
    this.closeRunningRuns(id, "cancelled", "人工取消");
    const row = this.get(id);
    if (row) this.addEvent(id, "cancelled", "");
    return row;
  }

  /** 给 cancel 用：先拿到还在跑的任务（需要在置 cancelled 前中断执行器） */
  get(id: string): TaskRow | null {
    return (this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined) ?? null;
  }

  // ---- query --------------------------------------------------------------

  list(input: { status?: string; type?: string; q?: string; limit?: number; offset?: number } = {}): TaskRow[] {
    const { where, params } = taskFilter(input);
    const sql = `SELECT * FROM tasks ${where} `
      + "ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?";
    params.push(input.limit ?? 50);
    params.push(Math.max(0, input.offset ?? 0));
    return this.db.prepare(sql).all(...params) as unknown as TaskRow[];
  }

  /** 与 list 同口径的总数（分页组件用） */
  count(input: { status?: string; type?: string; q?: string } = {}): number {
    const { where, params } = taskFilter(input);
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM tasks ${where}`).get(...params) as
      | { n?: number }
      | undefined;
    return Number(row?.n ?? 0);
  }

  /** 最近事件（活动流）：带任务类型/标题，省掉逐条查详情 */
  recentEvents(limit = 50): Array<{
    id: number; task_id: string; at: string; kind: string; message: string;
    type: string; title: string; status: string;
  }> {
    return this.db.prepare(`
      SELECT e.id, e.task_id, e.at, e.kind, e.message,
             COALESCE(t.type,'') type, COALESCE(t.title,'') title, COALESCE(t.status,'') status
        FROM task_events e LEFT JOIN tasks t ON t.id = e.task_id
       ORDER BY e.id DESC LIMIT ?
    `).all(limit) as unknown as Array<{
      id: number; task_id: string; at: string; kind: string; message: string;
      type: string; title: string; status: string;
    }>;
  }

  /** 队列视图：按认领顺序 */
  queue(limit = 50): TaskRow[] {
    return this.db.prepare(
      "SELECT * FROM tasks WHERE status IN ('pending','failed') ORDER BY priority DESC, created_at ASC LIMIT ?",
    ).all(limit) as unknown as TaskRow[];
  }

  /** 下一个「到点」任务的 run_at（只算 pending 且晚于 now）；没有则 null（消费循环到点唤醒用） */
  nextDueAt(after = nowIso()): string | null {
    const row = this.db.prepare(
      "SELECT MIN(run_at) AS at FROM tasks WHERE status = 'pending' AND run_at > ?",
    ).get(after) as { at?: string | null } | undefined;
    return row?.at ?? null;
  }

  /** 该类型是否有正在跑的任务（serialTypes 用；跨进程可靠） */
  hasRunningType(type: string): boolean {
    const row = this.db.prepare(
      "SELECT 1 AS x FROM tasks WHERE type = ? AND status = 'running' LIMIT 1",
    ).get(type) as { x?: number } | undefined;
    return row !== undefined;
  }

  counts(): Array<{ status: string; n: number }> {
    return this.db.prepare("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status ORDER BY status")
      .all() as unknown as Array<{ status: string; n: number }>;
  }

  children(parentId: string): TaskRow[] {
    return this.db.prepare("SELECT * FROM tasks WHERE parent_id = ? ORDER BY created_at ASC")
      .all(parentId) as unknown as TaskRow[];
  }
}

/** list / count 共用：状态、类型、关键词（id / 标题 / payload） */
function taskFilter(input: { status?: string; type?: string; q?: string }): {
  where: string;
  params: Array<string | number>;
} {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (input.status) { where.push("status = ?"); params.push(input.status); }
  if (input.type) { where.push("type = ?"); params.push(input.type); }
  const q = (input.q ?? "").trim();
  if (q) {
    const like = `%${q}%`;
    where.push("(id LIKE ? OR title LIKE ? OR payload LIKE ?)");
    params.push(like, like, like);
  }
  return { where: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}

function newTaskId(): string {
  const d = new Date();
  const day = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  return `t_${day}_${randomBytes(3).toString("hex")}`;
}
