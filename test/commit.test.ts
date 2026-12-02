import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
// @ts-expect-error 提交任务是 .mjs，没有类型声明
import commit from "../jobs/commit.mjs";
// @ts-expect-error 提交对账是 .mjs，没有类型声明
import commitReconcile from "../jobs/commit-reconcile.mjs";
import { Store } from "../src/store.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-commit-"));
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "README.md"), "seed\n", "utf8");
  git(dir, "add", "README.md");
  git(dir, "commit", "-q", "-m", "seed");
  return dir;
}

const typeConfig = { commitPaths: ["docs/客户bug/"] };

function writeDoc(repo: string, rel: string, text: string): void {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, "utf8");
}

test("commit：只提交白名单内的本任务产物，消息带 analyze 任务 id", async () => {
  const repo = makeRepo();
  const rel = "docs/客户bug/1150784_x/原因分析文档.md";
  writeDoc(repo, rel, "# 分析\n");

  const r = await commit({
    payload: { analyze_task_id: "t_20261202_abc123", bug_id: "1150784", artifacts: [rel, "tmp/a.json"] },
    workspace: repo,
    typeConfig,
    log: () => {},
  });
  assert.match(r.result, /已提交/);

  const msg = git(repo, "log", "-1", "--format=%s");
  assert.match(msg, /t_20261202_abc123/);
  assert.match(msg, /1150784 docs:/);
  const names = git(repo, "show", "--name-only", "--format=", "HEAD").split(/\r?\n/).filter(Boolean);
  assert.deepEqual(names, [rel]);
});

test("commit：同一 analyze 重复执行幂等，不产生新提交", async () => {
  const repo = makeRepo();
  const rel = "docs/客户bug/1_x/a.md";
  writeDoc(repo, rel, "# a\n");
  const payload = { analyze_task_id: "t_1", bug_id: "1", artifacts: [rel] };
  await commit({ payload, workspace: repo, typeConfig, log: () => {} });
  const before = git(repo, "rev-list", "--count", "HEAD");

  const r2 = await commit({ payload, workspace: repo, typeConfig, log: () => {} });
  assert.match(r2.result, /已提交过/);
  assert.equal(git(repo, "rev-list", "--count", "HEAD"), before);
});

test("commit：产物不在白名单 → 无变更跳过", async () => {
  const repo = makeRepo();
  writeDoc(repo, "pipeagent/README.md", "x\n");
  const r = await commit({
    payload: { analyze_task_id: "t_2", bug_id: "2", artifacts: ["pipeagent/README.md"] },
    workspace: repo,
    typeConfig,
    log: () => {},
  });
  assert.match(r.result, /无变更/);
  assert.equal(git(repo, "log", "--format=%s", "-1"), "seed");
});

test("commit-reconcile：首跑只建基线，之后补孤儿", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-reconcile-"));
  const data = path.join(root, "data");
  fs.mkdirSync(data, { recursive: true });
  const store = new Store(path.join(data, "pipeagent.db"));
  const p = store.produce({ type: "analyze", payload: { id: "1150784" }, dedupeKey: "analyze:1", dedupeScope: "ever" });
  const t = store.claim({ worker: "w", leaseSec: 60, retryGapMinutes: 0 })!;
  store.complete(t.id, "w", { result: "ok", artifacts: ["docs/客户bug/1_x/a.md"], sessionId: "" });

  const meta = { get: (k: string) => store.getMeta(k), set: (k: string, v: string) => store.setMeta(k, v) };
  const produced: Array<{ type: string; parentId?: string; payload?: Record<string, unknown> }> = [];
  const produce = (input: { type: string; parentId?: string; payload?: Record<string, unknown> }) => {
    produced.push(input);
    return { id: "t_child", deduped: false };
  };
  const log = (): void => {};

  const r1 = await commitReconcile({ data, meta, produce, log });
  assert.match(r1.result, /基线/);
  assert.equal(produced.length, 0, "首跑不回溯历史");

  const r2 = await commitReconcile({ data, meta, produce, log });
  assert.match(r2.result, /新产 1 条/);
  assert.equal(produced[0]?.type, "commit");
  assert.equal(produced[0]?.parentId, p.task.id);
  assert.equal((produced[0]?.payload as Record<string, unknown>).analyze_task_id, p.task.id);
  store.close();
});

test("commit：暂存区有别人的改动 → 不动并请求稍后重试", async () => {
  const repo = makeRepo();
  writeDoc(repo, "docs/客户bug/3_x/a.md", "# a\n");
  writeDoc(repo, "other.txt", "other\n");
  git(repo, "add", "other.txt");

  const r = await commit({
    payload: { analyze_task_id: "t_3", bug_id: "3", artifacts: ["docs/客户bug/3_x/a.md"] },
    workspace: repo,
    typeConfig,
    log: () => {},
  });
  assert.equal(r.rateLimited, true);
  assert.match(r.result, /暂存区/);
  assert.equal(git(repo, "log", "--format=%s", "-1"), "seed");
});
