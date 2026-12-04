import fs from "node:fs";
import path from "node:path";

export type LockHolder = {
  pid: number;
  kind: string;
  /** botId 尾号，仅用于日志辨认，不写全量 */
  botIdTail?: string;
  startedAt: string;
};

export type AcquireResult = { ok: true } | { ok: false; holder: LockHolder };

/** Windows 上 process.kill(pid, 0) 对无权限进程会抛 EPERM——那也是活着 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readLock(file: string): LockHolder | null {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const j = JSON.parse(raw) as Partial<LockHolder>;
    if (!Number.isFinite(Number(j.pid))) return null;
    return {
      pid: Number(j.pid),
      kind: String(j.kind ?? ""),
      botIdTail: j.botIdTail === undefined ? undefined : String(j.botIdTail),
      startedAt: String(j.startedAt ?? ""),
    };
  } catch {
    return null;
  }
}

/**
 * 按 botId 的单实例锁：企微一个 bot 只允许一条 ws 连接，第二个连接会把第一个顶掉，
 * 所以锁必须挂在 bot 上，而不是挂在目录上。
 */
export function acquireLock(file: string, holder: LockHolder): AcquireResult {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const cur = readLock(file);
  if (cur && cur.pid !== process.pid && isPidAlive(cur.pid)) return { ok: false, holder: cur };
  fs.writeFileSync(file, `${JSON.stringify(holder, null, 2)}\n`, "utf8");
  return { ok: true };
}

/** 只释放自己持有的锁，避免把别人的锁删了 */
export function releaseLock(file: string): void {
  const cur = readLock(file);
  if (!cur || cur.pid !== process.pid) return;
  try {
    fs.unlinkSync(file);
  } catch {
    // 已被外部删除，忽略
  }
}
