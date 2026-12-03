import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { Store, formatTime } from "../src/store.ts";
import { createReminder } from "../src/remind.ts";

// jobs/*.mjs 没有类型声明；测试里按最小契约标注
type RemindCtx = {
  task: unknown;
  payload: Record<string, unknown>;
  data: string;
  notify: unknown;
  log: (m: string) => void;
};
// @ts-expect-error jobs/*.mjs 由 node 直接加载，没有 .d.ts
const remindModule = (await import("../jobs/remind.mjs")) as {
  default: (ctx: RemindCtx) => Promise<{ result: string; artifacts: string[] }>;
};
const runRemind = remindModule.default;

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function setup(extra = ""): { configPath: string; workspace: string; data: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-remind-"));
  const workspace = path.join(root, "workspace");
  const data = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(root, "jobs"), { recursive: true });
  const configPath = path.join(root, "config.yaml");
  fs.writeFileSync(configPath, `
name: remind-test
workspace: ${workspace.replace(/\\/g, "/")}
data: ${data.replace(/\\/g, "/")}
engine: { concurrency: 1, pollSeconds: 1, retryGapMinutes: 30 }
types:
  remind:
    executor: program
    entry: ./jobs/remind.mjs
    timeoutSeconds: 60
    dedupe: "remind:{at}:{text}"
    dedupeScope: ever
${extra}`, "utf8");
  return { configPath, workspace, data };
}

test("createReminder：run_at 与 payload 落库，同内容同时间幂等", () => {
  const env = setup();
  const cfg = loadConfig(env.configPath);
  const store = new Store(cfg.dbPath);

  const r = createReminder(cfg, store, { at: "2026-12-05 09:00", text: "出去玩" });
  assert.equal(r.deduped, false);
  assert.equal(r.task.run_at, "2026-12-05 09:00:00");
  assert.equal(r.task.type, "remind");
  const payload = JSON.parse(r.task.payload) as { text: string; at: string; graceMinutes: number };
  assert.equal(payload.text, "出去玩");
  assert.equal(payload.at, "2026-12-05 09:00:00");
  assert.equal(payload.graceMinutes, 120);

  const again = createReminder(cfg, store, { at: "2026-12-05 09:00", text: "出去玩" });
  assert.equal(again.deduped, true);
  assert.equal(again.task.id, r.task.id);
  store.close();
});

test("remind job：到点未过期时正常结束（notify 关闭则记为未推送）", async () => {
  const env = setup();
  const cfg = loadConfig(env.configPath);
  const store = new Store(cfg.dbPath);
  const at = formatTime(new Date());
  const { task } = createReminder(cfg, store, { at, text: "起来走走" });
  store.close();

  const logs: string[] = [];
  const result = await runRemind({
    task,
    payload: JSON.parse(task.payload),
    data: env.data,
    notify: { enabled: false },
    log: (m: string) => logs.push(m),
  });
  assert.match(String(result.result), /未推送/);
  assert.deepEqual(result.artifacts, []);
});

test("remind job：迟到超过宽限不推送，正常结束并注明已过期", async () => {
  const env = setup();
  const cfg = loadConfig(env.configPath);
  const store = new Store(cfg.dbPath);
  const at = formatTime(new Date(Date.now() - 3 * 3600_000));
  const { task } = createReminder(cfg, store, { at, text: "早上的提醒" });
  store.close();

  const result = await runRemind({
    task,
    payload: JSON.parse(task.payload),
    data: env.data,
    notify: { enabled: false },
    log: () => {},
  });
  assert.match(String(result.result), /已过期/);
});

test("createReminder：提醒事件未启用时直接报错，不入库", () => {
  const env = setup(`
notify:
  events:
    remind: { enabled: false, types: [remind] }
`);
  const cfg = loadConfig(env.configPath);
  const store = new Store(cfg.dbPath);
  assert.throws(
    () => createReminder(cfg, store, { at: "2026-12-05 09:00", text: "出去玩" }),
    /notify\.events\.remind 未启用/,
  );
  assert.equal(store.list({ type: "remind" }).length, 0, "没有落库");
  store.close();
});

test("createReminder：通知总开关关闭时直接报错", () => {
  const env = setup(`
notify:
  enabled: false
`);
  const cfg = loadConfig(env.configPath);
  const store = new Store(cfg.dbPath);
  assert.throws(
    () => createReminder(cfg, store, { at: "2026-12-05 09:00", text: "出去玩" }),
    /notify\.enabled=false/,
  );
  store.close();
});

test("CLI remind：登记一次提醒，run_at 与内容正确", () => {
  const env = setup();
  const out = execFileSync(process.execPath, ["--no-warnings", CLI, "remind",
    "--at", "2026-12-06 18:30", "--text", "下班记得拿快递", "--config", env.configPath],
  { encoding: "utf8" });

  assert.match(out, /将在 2026-12-06 18:30:00 提醒/);

  const cfg = loadConfig(env.configPath);
  const store = new Store(cfg.dbPath);
  const [task] = store.list({ type: "remind" });
  assert.equal(task?.run_at, "2026-12-06 18:30:00");
  assert.equal(task?.status, "pending");
  assert.match(task?.title ?? "", /提醒/);
  store.close();
});
