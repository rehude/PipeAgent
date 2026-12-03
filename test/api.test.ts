import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { Logger } from "../src/log.ts";
import { Store } from "../src/store.ts";
import { startApi } from "../src/api/server.ts";

const QUIET_JOB = `export default async function q() { await new Promise((r) => setTimeout(r, 10)); return { result: "ok" }; }\n`;

function setup(): { configPath: string; workspace: string; data: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-api-"));
  const workspace = path.join(root, "workspace");
  const data = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(root, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(root, "jobs", "quick.mjs"), QUIET_JOB, "utf8");
  const configPath = path.join(root, "config.yaml");
  fs.writeFileSync(configPath, `
name: api-test
workspace: ${workspace.replace(/\\/g, "/")}
data: ${data.replace(/\\/g, "/")}
engine: { concurrency: 1, pollSeconds: 1, retryGapMinutes: 30 }
api: { enabled: true, host: 127.0.0.1, port: 0 }
types:
  quick: { executor: program, entry: ./jobs/quick.mjs, timeoutSeconds: 10 }
  report: { executor: program, entry: ./jobs/quick.mjs, timeoutSeconds: 10, dedupe: "r:{n}", dedupeScope: ever }
  remind: { executor: program, entry: ./jobs/quick.mjs, timeoutSeconds: 10, dedupe: "remind:{at}:{text}", dedupeScope: ever }
`, "utf8");
  return { configPath, workspace, data };
}

async function withApi(
  fn: (ctx: { base: string; token: string; store: Store; cfg: ReturnType<typeof loadConfig> }) => Promise<void>,
): Promise<void> {
  const env = setup();
  const cfg = loadConfig(env.configPath);
  const log = new Logger(path.join(env.data, "logs"), { quiet: true });
  const store = new Store(cfg.dbPath);
  const api = await startApi({ cfg, store, log, port: 0 });
  const base = `http://127.0.0.1:${api.port}`;
  try {
    await fn({ base, token: api.token, store, cfg });
  } finally {
    await api.close();
    store.close();
  }
}

function headers(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json", ...extra };
}

test("API 鉴权：无 token / 错 token 都是 401", async () => {
  await withApi(async ({ base }) => {
    const a = await fetch(`${base}/health`);
    assert.equal(a.status, 401);
    const b = await fetch(`${base}/health`, { headers: { authorization: "Bearer wrong" } });
    assert.equal(b.status, 401);
  });
});

test("API：health / types / 产任务 / 列表 / 详情", async () => {
  await withApi(async ({ base, token }) => {
    const health = await (await fetch(`${base}/health`, { headers: headers(token) })).json() as {
      ok: boolean; consumer: { alive: boolean }; queue: Record<string, number>;
    };
    assert.equal(health.ok, true);
    assert.equal(typeof health.consumer.alive, "boolean");
    assert.equal(health.queue.pending ?? 0, 0);

    const types = await (await fetch(`${base}/types`, { headers: headers(token) })).json() as {
      items: Array<{ name: string; group: string }>;
    };
    assert.ok(types.items.some((t) => t.name === "quick" && t.group === "program"));

    const created = await fetch(`${base}/tasks`, {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({ type: "quick", payload: { a: 1 }, title: "API 产的任务" }),
    });
    assert.equal(created.status, 201);
    const body = await created.json() as { id: string; deduped: boolean; status: string };
    assert.equal(body.deduped, false);
    assert.equal(body.status, "pending");

    const list = await (await fetch(`${base}/tasks?type=quick`, { headers: headers(token) })).json() as {
      items: Array<{ id: string }>; limit: number; offset: number;
    };
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0]?.id, body.id);

    const detail = await (await fetch(`${base}/tasks/${body.id}`, { headers: headers(token) })).json() as {
      task: { id: string; title: string }; events: unknown[]; runs: unknown[]; children: unknown[];
    };
    assert.equal(detail.task.id, body.id);
    assert.equal(detail.task.title, "API 产的任务");
    assert.ok(detail.events.length > 0);
  });
});

test("API：取消后重跑；非法类型返回 400", async () => {
  await withApi(async ({ base, token }) => {
    const created = await (await fetch(`${base}/tasks`, {
      method: "POST", headers: headers(token), body: JSON.stringify({ type: "quick", payload: {} }),
    })).json() as { id: string };

    const cancelled = await fetch(`${base}/tasks/${created.id}/cancel`, { method: "POST", headers: headers(token) });
    assert.equal(cancelled.status, 200);
    assert.equal((await cancelled.json() as { status: string }).status, "cancelled");

    const retried = await fetch(`${base}/tasks/${created.id}/retry`, { method: "POST", headers: headers(token) });
    assert.equal(retried.status, 200);
    assert.equal((await retried.json() as { status: string }).status, "pending");

    const bad = await fetch(`${base}/tasks`, {
      method: "POST", headers: headers(token), body: JSON.stringify({ type: "nope" }),
    });
    assert.equal(bad.status, 400);

    const missing = await fetch(`${base}/tasks/t_not_exist`, { headers: headers(token) });
    assert.equal(missing.status, 404);
  });
});

test("API：登记提醒与统计", async () => {
  await withApi(async ({ base, token, store }) => {
    const r = await fetch(`${base}/remind`, {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({ at: "2026-12-05 09:00", text: "出去玩" }),
    });
    assert.equal(r.status, 201);
    const body = await r.json() as { id: string; at: string };
    assert.equal(body.at, "2026-12-05 09:00:00");
    assert.equal(store.get(body.id)?.type, "remind");

    const stats = await (await fetch(`${base}/stats`, { headers: headers(token) })).json() as {
      window: { from: string; to: string };
      tasks: { n: number };
      runs: { runs: number };
    };
    assert.ok(stats.window.from.endsWith("00:00:00"));
    assert.equal(typeof stats.tasks.n, "number");
    assert.equal(stats.runs.runs, 0);
  });
});

test("API：POST /run 直跑，202 后任务完成", async () => {
  await withApi(async ({ base, token }) => {
    const res = await fetch(`${base}/run/quick`, {
      method: "POST", headers: headers(token), body: JSON.stringify({ payload: {} }),
    });
    assert.equal(res.status, 202);
    const { taskId } = await res.json() as { taskId: string };

    const deadline = Date.now() + 8000;
    let status = "pending";
    while (Date.now() < deadline) {
      const d = await (await fetch(`${base}/tasks/${taskId}`, { headers: headers(token) })).json() as {
        task: { status: string };
      };
      status = d.task.status;
      if (status !== "pending" && status !== "running") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(status, "done", "spawn 的一次性 worker 应把任务跑完");
  });
});
