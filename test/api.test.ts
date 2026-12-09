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

function setup(apiLine = "api: { enabled: true, host: 127.0.0.1, port: 0, uiPort: -1 }"): { configPath: string; workspace: string; data: string } {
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
${apiLine}
types:
  quick: { executor: program, entry: ./jobs/quick.mjs, timeoutSeconds: 10 }
  report: { executor: program, entry: ./jobs/quick.mjs, timeoutSeconds: 10, dedupe: "r:{n}", dedupeScope: ever }
  remind: { executor: program, entry: ./jobs/quick.mjs, timeoutSeconds: 10, dedupe: "remind:{at}:{text}", dedupeScope: ever }
`, "utf8");
  return { configPath, workspace, data };
}

async function withApi(
  fn: (ctx: {
    base: string; token: string; store: Store; cfg: ReturnType<typeof loadConfig>; uiPort: number;
  }) => Promise<void>,
  opts: { apiLine?: string } = {},
): Promise<void> {
  const env = setup(opts.apiLine);
  const cfg = loadConfig(env.configPath);
  const log = new Logger(path.join(env.data, "logs"), { quiet: true });
  const store = new Store(cfg.dbPath);
  const api = await startApi({ cfg, store, log, port: 0 });
  const base = `http://127.0.0.1:${api.port}`;
  try {
    await fn({ base, token: api.token, store, cfg, uiPort: api.uiPort });
  } finally {
    await api.close();
    store.close();
  }
}

function headers(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json", ...extra };
}

/** Node 的 set-cookie 可能有多个，优先用 getSetCookie() */
function setCookies(res: Response): string[] {
  const h = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof h.getSetCookie === "function") return h.getSetCookie();
  const raw = res.headers.get("set-cookie");
  return raw ? [raw] : [];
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

test("控制台：打开页面即拿到会话 cookie，无需再贴 token", async () => {
  await withApi(async ({ base }) => {
    const page = await fetch(`${base}/ui/`);
    assert.equal(page.status, 200);
    const setCookie = page.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /pipeagent_session=/);
    assert.match(setCookie, /HttpOnly/i);
    const session = setCookie.split(";")[0] ?? "";

    const ok = await fetch(`${base}/health`, { headers: { cookie: session } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json() as { ok: boolean }).ok, true);

    // 没有 cookie 仍然 401；错的 cookie 也不行
    assert.equal((await fetch(`${base}/health`)).status, 401);
    assert.equal((await fetch(`${base}/health`, { headers: { cookie: "pipeagent_session=wrong" } })).status, 401);
  });
});

test("对话界面代理：一次性 k 换 cookie，缺 cookie 直接 401", async () => {
  const uiPort = 18000 + Math.floor(Math.random() * 20000);
  await withApi(async ({ base, uiPort }) => {
    assert.ok(uiPort > 0, "反代应已启动");

    const page = await fetch(`${base}/ui/`);
    const session = (page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.ok(session, "控制台应下发会话 cookie");

    // 未登录访问入口：由控制台鉴权兜住
    assert.equal((await fetch(`${base}/chat/open`, { redirect: "manual" })).status, 401);

    // 已登录：302 到反代并带一次性 k
    const open = await fetch(`${base}/chat/open`, { redirect: "manual", headers: { cookie: session } });
    assert.equal(open.status, 302);
    const location = open.headers.get("location") ?? "";
    assert.match(location, new RegExp(`^http://127\\.0\\.0\\.1:${uiPort}/\\?k=`));

    // 反代：没有 cookie 直接 401
    const proxy = `http://127.0.0.1:${uiPort}`;
    assert.equal((await fetch(`${proxy}/`, { redirect: "manual" })).status, 401);

    // 带 k：换成 cookie，并跳回不带 k 的地址
    const handoff = await fetch(location, { redirect: "manual" });
    assert.equal(handoff.status, 302);
    assert.equal(handoff.headers.get("location"), "/");
    const cookies = setCookies(handoff);
    assert.ok(cookies.some((c) => c.startsWith("pipeagent_oc=")), "应下发代理会话 cookie");
    assert.ok(cookies.some((c) => c.startsWith("oc_locale=zh")), "应默认中文");

    // 带 cookie：过了门禁；临时目录没有 opencode-server.json，因此是 503（并自动重试）
    const suiteCookie = (cookies.find((c) => c.startsWith("pipeagent_oc=")) ?? "").split(";")[0] ?? "";
    const inner = await fetch(`${proxy}/`, { redirect: "manual", headers: { cookie: suiteCookie } });
    assert.equal(inner.status, 503);
    assert.match(await inner.text(), /http-equiv="refresh"/);
  }, { apiLine: `api: { enabled: true, host: 127.0.0.1, port: 0, uiPort: ${uiPort} }` });
});

test("API：auth=none 时不校验任何凭据", async () => {
  await withApi(async ({ base }) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const created = await fetch(`${base}/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "quick", payload: {} }),
    });
    assert.equal(created.status, 201);
  }, { apiLine: "api: { enabled: true, host: 127.0.0.1, port: 0, auth: none }" });
});

test("控制台静态资源：免 token 可取，接口仍然要 token", async () => {
  await withApi(async ({ base, token }) => {
    const page = await fetch(`${base}/ui/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    const html = await page.text();
    assert.match(html, /<title>[^<]*PipeAgent[^<]*<\/title>/);

    const root = await fetch(`${base}/`);
    assert.equal(root.status, 200);
    assert.match(await root.text(), /PipeAgent/);

    const js = await fetch(`${base}/ui/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type") ?? "", /text\/javascript/);

    const missing = await fetch(`${base}/ui/nope.js`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as { error: { code: string } }).error.code, "not_found");

    // 想借静态路由摸到仓库源码：URL 归一化后落到接口路径上，仍然 401
    const leak = await fetch(`${base}/ui/../src/cli.ts`);
    assert.notEqual(leak.status, 200);

    assert.equal((await fetch(`${base}/health`, { headers: headers(token) })).status, 200);
  });
});

test("API：搜索/总数、活动流、按天趋势、诊断", async () => {
  await withApi(async ({ base, token }) => {
    const created = await (await fetch(`${base}/tasks`, {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({ type: "quick", payload: { id: "1122334" }, title: "排一下 1122334" }),
    })).json() as { id: string };

    const found = await (await fetch(`${base}/tasks?q=1122334`, { headers: headers(token) })).json() as {
      items: Array<{ id: string }>; total: number;
    };
    assert.equal(found.total, 1);
    assert.equal(found.items[0]?.id, created.id);

    const none = await (await fetch(`${base}/tasks?q=no-such-keyword`, { headers: headers(token) })).json() as {
      total: number;
    };
    assert.equal(none.total, 0);

    const events = await (await fetch(`${base}/events?limit=5`, { headers: headers(token) })).json() as {
      items: Array<{ task_id: string; kind: string; type: string }>;
    };
    assert.ok(events.items.some((e) => e.task_id === created.id && e.kind === "produced" && e.type === "quick"));

    const series = await (await fetch(`${base}/stats/series?days=7`, { headers: headers(token) })).json() as {
      days: number; items: Array<{ date: string; tasks: number; runsDone: number; runsFailed: number }>;
    };
    assert.equal(series.days, 7);
    assert.equal(series.items.length, 7);
    assert.match(series.items[0]!.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(typeof series.items[0]!.runsDone, "number");
    assert.equal(typeof series.items[0]!.runsFailed, "number");

    const doctor = await (await fetch(`${base}/doctor`, { headers: headers(token) })).json() as {
      checks: Array<{ level: string; title: string }>;
    };
    assert.ok(doctor.checks.length > 0);
    assert.ok(doctor.checks.every((c) => ["ok", "warn", "fail"].includes(c.level)));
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

test("API /doc：本机免 token 打开 workspace 内的 md（渲染成网页），越界/越权拒绝", async () => {
  await withApi(async ({ base, cfg, token }) => {
    const rel = "docs/客户bug/1152593_x/原因分析文档.md";
    fs.mkdirSync(path.dirname(path.join(cfg.workspace, rel)), { recursive: true });
    fs.writeFileSync(path.join(cfg.workspace, rel), "# 标题\n\n根因：超时。\n", "utf8");

    const ok = await fetch(`${base}/doc?p=${encodeURI(rel)}`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("content-type") ?? "", /text\/html/);
    const html = await ok.text();
    assert.match(html, /<h1>标题<\/h1>/);
    assert.match(html, /1152593_x\/原因分析文档\.md/, "页面带路径，确认看的是哪份");

    const missing = await fetch(`${base}/doc?p=${encodeURI("docs/不存在.md")}`);
    assert.equal(missing.status, 404);

    const traversal = await fetch(`${base}/doc?p=${encodeURI("../../etc/passwd")}`);
    assert.equal(traversal.status, 404);

    const badExt = await fetch(`${base}/doc?p=${encodeURI("config.yaml")}`);
    assert.equal(badExt.status, 404);

    // 接口本身仍然鉴权（/doc 是唯一免 token 的读取口，且限定 workspace）
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 401);
    void token;
  });
});
