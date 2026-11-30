import fs from "node:fs";
import path from "node:path";

export type Level = "debug" | "info" | "warn" | "error";

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function stamp(d: Date): string {
  return `${dayKey(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export class Logger {
  private dir: string;
  private quiet: boolean;
  private keepDays: number;
  private file = "";
  private currentDay = "";

  constructor(dir: string, opts: { quiet?: boolean; keepDays?: number } = {}) {
    this.dir = dir;
    this.quiet = opts.quiet ?? false;
    this.keepDays = opts.keepDays ?? 14;
    fs.mkdirSync(dir, { recursive: true });
    this.rotate();
  }

  private rotate(): void {
    const now = new Date();
    const day = dayKey(now);
    if (day === this.currentDay) return;
    this.currentDay = day;
    this.file = path.join(this.dir, `pipeagent-${day}.log`);
    this.cleanup(now);
  }

  private cleanup(now: Date): void {
    try {
      const cutoff = now.getTime() - this.keepDays * 86400_000;
      for (const name of fs.readdirSync(this.dir)) {
        if (!name.startsWith("pipeagent-") || !name.endsWith(".log")) continue;
        const full = path.join(this.dir, name);
        if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
      }
    } catch {
      // 清理失败不影响主流程
    }
  }

  log(level: Level, msg: string): void {
    this.rotate();
    const line = `${stamp(new Date())} ${level.toUpperCase().padEnd(5)} ${msg}`;
    try {
      fs.appendFileSync(this.file, line + "\n", "utf8");
    } catch {
      // 写不进日志时至少保证控制台可见
    }
    if (this.quiet) return;
    if (level === "error") console.error(line);
    else console.log(line);
  }

  debug(msg: string): void { this.log("debug", msg); }
  info(msg: string): void { this.log("info", msg); }
  warn(msg: string): void { this.log("warn", msg); }
  error(msg: string): void { this.log("error", msg); }

  get logFile(): string { return this.file; }
}
