import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-expect-error 通知任务是 .mjs，没有类型声明
import notifyDrain from "../jobs/notify-drain.mjs";
import { Store, type TaskRow } from "../src/store.ts";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-drain-"));
  const data = path.join(root, "data");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const store = new Store(path.join(data, "pipeagent.db"));
  return { root, data, workspace, store };
}

function notifyOf(over: Record<string, unknown> = {}) {
  return {
    enabled: true,
    events: {
      done: { enabled: true, types: ["analyze"] },
      failedFirst: { enabled: true, types: ["*"] },
      failedFinal: { enabled: true, types: ["*"] },
      report: { enabled: true, types: ["report"] },
    },
    channels: ["console"],
    wecom: { keyFile: "", mention: [] },
    console: { enabled: true },
    policy: { sameBugPerDay: false, windowHours: 48, mergeCommitIntoDone: true, mergeWindowMinutes: 15 },
    ...over,
  };
}

function doneAnalyze(store: Store, bugId = "1150784"): TaskRow {
  const p = store.produce({
    type: "analyze",
    payload: {
      id: bugId,
      title: "老师反馈布置作业在选择教材 One Story A Day Book 8 布置时，没有教材可以布置",
      url: `https://www.tapd.cn/tapd_fe/33124411/bug/detail/${bugId}`,
    },
    dedupeKey: `analyze:${bugId}`,
  });
  const t = store.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 })!;
  assert.equal(t.id, p.task.id);
  const run = store.startRun(t, "w");
  store.finishRun(run, {
    status: "done",
    costUsd: 0.1,
    fxRate: 7.2,
    costCny: 0.72,
    tokens: { input: 10, output: 5, reasoning: 1, cacheRead: 0, cacheWrite: 0 },
    model: "deepseek/deepseek-flash",
    rootCause: "根因：缓存没清",
  });
  assert.equal(store.complete(t.id, "w", { result: "根因：缓存没清", artifacts: ["docs/客户bug/1150784_x/原因分析文档.md"], sessionId: "" }), true);
  return store.get(t.id)!;
}

function failedTask(store: Store, opts: { bugId?: string; max?: number; attempts?: number } = {}): TaskRow {
  const bugId = opts.bugId ?? "1150784";
  const max = opts.max ?? 2;
  const p = store.produce({ type: "analyze", payload: { id: bugId }, dedupeKey: `analyze:${bugId}:x`, maxAttempts: max });
  let t: TaskRow | null = null;
  for (let i = 0; i < (opts.attempts ?? 1); i++) {
    t = store.claim({ worker: `w${i}`, leaseSec: 60, retryGapMinutes: 0 });
    assert.ok(t);
    const run = store.startRun(t, t.worker);
    store.finishRun(run, { status: "failed", error: "炸了" });
    store.fail(t.id, t.worker, "炸了");
  }
  return store.get(p.task.id)!;
}

test("notify-drain：完成 → 一条 done，重复跑不重发", async () => {
  const { data, store } = setup();
  const task = doneAnalyze(store);
  store.close();

  const logs: string[] = [];
  const log = (m: string): number => logs.push(m);
  const notify = notifyOf();
  const r1 = await notifyDrain({ data, notify, log });
  assert.match(r1.result, /发出 1 条/);
  assert.match(logs.join("\n"), /根因：缓存没清/);
  assert.match(logs.join("\n"), /原因分析文档\.md/);
  assert.match(
    logs.join("\n"),
    /\[缺陷 1150784 · 老师反馈布置作业在选择教材 One Story A Da…\]\(https:\/\/www\.tapd\.cn\/tapd_fe\/33124411\/bug\/detail\/1150784\)/,
    "缺陷号带 TAPD 跳转链接，文案带截断标题",
  );

  const db = new (await import("node:sqlite")).DatabaseSync(path.join(data, "pipeagent.db"));
  const rows = db.prepare("SELECT status, count(*) n FROM notifications WHERE task_id=? GROUP BY status").all(task.id);
  db.close();
  assert.deepEqual(rows.map((r) => ({ status: r.status, n: r.n })), [{ status: "sent", n: 1 }]);

  const r2 = await notifyDrain({ data, notify, log });
  assert.match(r2.result, /发出 0 条/);
  assert.match(r2.result, /失败 0 条/);
});

test("notify-drain：root_cause 为空时回读分析文档兜底", async () => {
  const { data, workspace, store } = setup();
  const bugId = "1150784";
  const doc = "docs/客户bug/1150784_x/原因分析文档.md";
  fs.mkdirSync(path.dirname(path.join(workspace, doc)), { recursive: true });
  fs.writeFileSync(path.join(workspace, doc), [
    "# 1150784 x",
    "",
    "## 结论",
    "",
    "根因：缓存没清，改完配置要重启。",
    "",
    "## 根因",
    "",
    "一句话：配置改了没重启，缓存还是老的。",
    "",
  ].join("\n"), "utf8");

  const p = store.produce({
    type: "analyze",
    payload: { id: bugId, title: "缓存问题", url: `https://www.tapd.cn/tapd_fe/33124411/bug/detail/${bugId}` },
    dedupeKey: `analyze:${bugId}:doc`,
  });
  const t = store.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 })!;
  assert.equal(t.id, p.task.id);
  const run = store.startRun(t, "w");
  store.finishRun(run, { status: "done", costUsd: 0, fxRate: 0, costCny: 0 });
  assert.equal(store.complete(t.id, "w", { result: "文档已写好。", artifacts: [doc], sessionId: "" }), true);
  store.close();

  const logs: string[] = [];
  const r = await notifyDrain({ data, workspace, notify: notifyOf(), log: (m: string) => { logs.push(m); } });
  assert.match(r.result, /发出 1 条/);
  assert.match(logs.join("\n"), /根因：配置改了没重启，缓存还是老的。/);
  assert.doesNotMatch(logs.join("\n"), /未输出/);
});

test("notify-drain：老任务文档根因过长时按 rootCause.maxChars 收口", async () => {
  const { data, workspace, store } = setup();
  const bugId = "1150785";
  const doc = "docs/客户bug/1150785_y/原因分析文档.md";
  fs.mkdirSync(path.dirname(path.join(workspace, doc)), { recursive: true });
  fs.writeFileSync(path.join(workspace, doc), [
    "# 1150785 y",
    "",
    "## 根因",
    "",
    `一句话：${"累".repeat(200)}`,
    "",
  ].join("\n"), "utf8");

  const p = store.produce({
    type: "analyze",
    payload: { id: bugId },
    dedupeKey: `analyze:${bugId}:long`,
  });
  const t = store.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 })!;
  assert.equal(t.id, p.task.id);
  const run = store.startRun(t, "w");
  store.finishRun(run, { status: "done", costUsd: 0, fxRate: 0, costCny: 0 });
  assert.equal(store.complete(t.id, "w", { result: "", artifacts: [doc], sessionId: "" }), true);
  store.close();

  const logs: string[] = [];
  const r = await notifyDrain({
    data,
    workspace,
    notify: notifyOf(),
    // enabled=false：不联网，只按 maxChars 截断（压缩路径由 rootcause 单测覆盖）
    rootCause: { enabled: false, maxChars: 40, keyFile: "", keyEnv: "", endpoint: "", model: "", timeoutMs: 1000 },
    log: (m: string) => { logs.push(m); },
  });
  assert.match(r.result, /发出 1 条/);
  const line = logs.join("\n").split("\n").find((l) => l.startsWith("根因：")) ?? "";
  assert.equal(line, `根因：${"累".repeat(40)}…`, "超长按 maxChars 截断，不把 200 字塞进消息");
});

test("notify-drain：文档行按 docLink.mode 生成可点链接（api / vscode / off）", async () => {
  const { data, workspace, store } = setup();
  const bugId = "1152593";
  const doc = "docs/客户bug/1152593_模版布置打开打卡活动报内部错误/原因分析文档.md";
  fs.mkdirSync(path.dirname(path.join(workspace, doc)), { recursive: true });
  fs.writeFileSync(path.join(workspace, doc), "# t\n\n## 根因\n\n一句话：超时。\n", "utf8");

  const p = store.produce({
    type: "analyze",
    payload: { id: bugId, title: "模版布置打开打卡活动报内部错误" },
    dedupeKey: `analyze:${bugId}:doclink`,
  });
  const t = store.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 })!;
  assert.equal(t.id, p.task.id);
  const run = store.startRun(t, "w");
  store.finishRun(run, { status: "done" });
  assert.equal(store.complete(t.id, "w", { result: "", artifacts: [doc], sessionId: "" }), true);
  store.close();

  const api = { enabled: true, host: "127.0.0.1", port: 8787 };
  const logs: string[] = [];
  await notifyDrain({
    data, workspace, api,
    notify: notifyOf({ docLink: { mode: "both" } }),
    log: (m: string) => { logs.push(m); },
  });
  const text = logs.join("\n");
  assert.match(
    text,
    /\[docs\/客户bug\/1152593_模版布置打开打卡活动报内部错误\/原因分析文档\.md\]\(http:\/\/127\.0\.0\.1:8787\/doc\?p=docs\/%E5%AE%A2%E6%88%B7bug\//,
    "api 链接（中文已编码，斜杠与 ?p= 保留）",
  );
  assert.match(text, /\[用 VSCode 打开\]\(vscode:\/\/file\/.*docs\/%E5%AE%A2%E6%88%B7bug\//, "vscode 直开原文件");
});

test("notify-drain：docLink.mode=off 时文档行保持纯路径", async () => {
  const { data, store } = setup();
  doneAnalyze(store);
  store.close();

  const logs: string[] = [];
  await notifyDrain({
    data,
    notify: notifyOf({ docLink: { mode: "off" } }),
    log: (m: string) => { logs.push(m); },
  });
  const line = logs.join("\n").split("\n").find((l) => l.startsWith("文档：")) ?? "";
  assert.match(line, /^文档：docs\/客户bug\/1150784_x\/原因分析文档\.md$/);
});

test("notify-drain：首次失败推 failed_first，中间重试不推", async () => {
  const { data, store } = setup();
  failedTask(store, { max: 3, attempts: 1 });
  store.close();

  const logs: string[] = [];
  const notify = notifyOf();
  const r = await notifyDrain({ data, notify, log: (m: string) => { logs.push(m); } });
  assert.match(r.result, /发出 1 条/);
  assert.match(logs.join("\n"), /将自动重试/);

  // 再跑一轮，不应重复
  const r2 = await notifyDrain({ data, notify, log: (m: string) => { logs.push(m); } });
  assert.match(r2.result, /发出 0 条/);
});

test("notify-drain：同一缺陷同一天只提醒一次（sameBugPerDay）", async () => {
  const { data, store } = setup();
  failedTask(store, { bugId: "1150784", max: 3, attempts: 1 });
  // 第二条同缺陷任务（换个去重键）
  const p = store.produce({ type: "analyze", payload: { id: "1150784" }, dedupeKey: "analyze:1150784:y2", maxAttempts: 3 });
  const t = store.claim({ worker: "w9", leaseSec: 60, retryGapMinutes: 0 })!;
  const run = store.startRun(t, "w9");
  store.finishRun(run, { status: "failed", error: "又炸了" });
  store.fail(t.id, "w9", "又炸了");
  store.close();

  const logs: string[] = [];
  const notify = notifyOf({ policy: { sameBugPerDay: true, windowHours: 48, mergeCommitIntoDone: true, mergeWindowMinutes: 15 } });
  const r = await notifyDrain({ data, notify, log: (m: string) => { logs.push(m); } });
  assert.match(r.result, /发出 1 条/);
  assert.match(r.result, /抑制 1 条/);
  void p;
});

test("notify-drain：大量 scan 不挤占 analyze 的通知名额", async () => {
  const { data, store } = setup();
  for (let i = 0; i < 60; i++) {
    const p = store.produce({ type: "scan", payload: { i } });
    const t = store.claim({ worker: `w${i}`, leaseSec: 60, retryGapMinutes: 0 })!;
    store.complete(t.id, t.worker, { result: "ok", artifacts: [], sessionId: "" });
    void p;
  }
  doneAnalyze(store);
  store.close();

  const logs: string[] = [];
  const r = await notifyDrain({ data, notify: notifyOf(), log: (m: string) => { logs.push(m); } });
  assert.match(r.result, /发出 1 条/);
  assert.match(logs.join("\n"), /根因：缓存没清/);
});

test("notify-drain：陈旧 sending 会被重入并补发", async () => {
  const { data, store } = setup();
  const task = doneAnalyze(store);
  // 手工造一条 10 分钟前卡在 sending 的行
  const raw = new (await import("node:sqlite")).DatabaseSync(path.join(data, "pipeagent.db"));
  const old = new Date(Date.now() - 10 * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const at = `${old.getFullYear()}-${pad(old.getMonth() + 1)}-${pad(old.getDate())} ${pad(old.getHours())}:${pad(old.getMinutes())}:${pad(old.getSeconds())}`;
  raw.prepare(`
    INSERT INTO notifications(task_id, bug_id, event, channel, status, attempts, created_at)
    VALUES (?, '1150784', 'done', 'console', 'sending', 1, ?)
  `).run(task.id, at);
  raw.close();
  store.close();

  const logs: string[] = [];
  const r = await notifyDrain({ data, notify: notifyOf(), log: (m: string) => { logs.push(m); } });
  assert.match(r.result, /发出 1 条/);

  const check = new (await import("node:sqlite")).DatabaseSync(path.join(data, "pipeagent.db"));
  const row = check.prepare("SELECT status, attempts FROM notifications WHERE task_id=? AND event='done'").get(task.id) as { status: string; attempts: number };
  check.close();
  assert.equal(row.status, "sent");
  assert.equal(row.attempts, 2);
});
