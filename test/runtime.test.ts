import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { OpenCodeRuntime, interruptBySavedServer } from "../src/runtime/opencode.ts";
import type { ResolvedConfig } from "../src/config.ts";
import { defaultGatewayConfig } from "../src/gateway/config.ts";
import { Logger } from "../src/log.ts";
import { DEFAULT_ROOT_CAUSE } from "../src/rootcause.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 假 opencode serve：先返回 running，再返回成功，用来验证「稳定收尾」 */
async function fakeServer(): Promise<{ base: string; close: () => Promise<void> }> {
  let sessionPolls = 0;
  let activePolls = 0;
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const send = (body: unknown): void => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.startsWith("/api/provider")) return send({ data: [] });

    if (url === "/api/session" && req.method === "POST") return send({ data: { id: "ses_fake" } });

    if (url.endsWith("/prompt")) return send({});

    if (url === "/api/session/active") {
      activePolls++;
      // 前两次还在跑，之后空闲
      return send({ data: activePolls <= 2 ? { ses_fake: { type: "running" } } : {} });
    }
    if (url.endsWith("/inbox")) return send({ data: [] });

    if (url.endsWith("/message")) {
      return send({
        data: [{
          type: "assistant", finish: "stop", time: { created: 2 },
          content: [{ type: "text", text: "DOC=/tmp/demo.md" }],
        }],
      });
    }
    if (url === "/api/session/ses_fake") {
      sessionPolls++;
      // 第一次还没 outcome，之后成功
      return send({
        data: {
          outcome: sessionPolls <= 1 ? "" : "succeeded",
          cost: 0.0123,
          tokens: { input: 11, output: 22, reasoning: 3, cache: { read: 44, write: 0 } },
          model: { providerID: "deepseek", id: "deepseek-flash" },
        },
      });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function fakeCfg(root: string): ResolvedConfig {
  return {
    configPath: path.join(root, "config.yaml"),
    localPath: "",
    rootDir: root,
    name: "test",
    workspace: root,
    data: path.join(root, "data"),
    engine: {
      concurrency: 1, pollSeconds: 1, leaseMarginSeconds: 300, heartbeatSeconds: 60,
      retryGapMinutes: 0, leaseRecoverySeconds: 0, maxAttempts: 3, eventKeepDays: 7,
      serialTypes: [], pools: {}, maxTotalConcurrency: 0,
    },
    types: {},
    sources: [],
    firstRun: { mode: "since", sinceDays: 7 },
    runtime: { kind: "opencode", port: 1, model: "deepseek/deepseek-flash", permissions: "opencode.json" },
    cronn: { config: "", api: "" },
    api: { enabled: false, host: "127.0.0.1", port: 8787, tokenFile: "", auth: "auto", uiPort: 0 },
    notify: {
      enabled: false,
      events: {},
      channels: [],
      wecom: { keyFile: "", mention: [] },
      console: { enabled: false },
      docLink: { mode: "off" },
      docFile: { enabled: false, format: "pdf", browserPath: "", timeoutMs: 25_000 },
      policy: { sameBugPerDay: false, windowHours: 48, mergeCommitIntoDone: true, mergeWindowMinutes: 15 },
    },
    code: { mirrors: path.join(root, "mirrors"), repos: path.join(root, "repos.json") },
    rootCause: { ...DEFAULT_ROOT_CAUSE },
    gateway: defaultGatewayConfig({ workspace: root, data: path.join(root, "data") }),
    required: [],
    log: { dir: path.join(root, "logs"), keepDays: 1 },
    dbPath: path.join(root, "data", "pipeagent.db"),
    logDir: path.join(root, "logs"),
  };
}

test("waitForResult：等空闲且连续两次确认后才收尾，取最后一条正常回复", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-rt-"));
  fs.writeFileSync(path.join(root, "opencode.json"), "{}", "utf8");
  const cfg = fakeCfg(root);
  fs.mkdirSync(cfg.logDir, { recursive: true });

  const fake = await fakeServer();
  const rt = new OpenCodeRuntime(cfg, new Logger(cfg.logDir, { quiet: true }));
  // 跳过真实 serve 启动，直接指向假服务
  (rt as unknown as { base: string; auth: string }).base = fake.base;
  (rt as unknown as { base: string; auth: string }).auth =
    "Basic " + Buffer.from("opencode:pw").toString("base64");

  const sid = await rt.createSession({ title: "t", model: "deepseek/deepseek-flash" });
  assert.equal(sid, "ses_fake");
  await rt.prompt(sid, "hello");

  const result = await rt.waitForResult(sid, 10_000, 50);
  assert.equal(result.status, "ok");
  assert.equal(result.text, "DOC=/tmp/demo.md");
  assert.equal(result.cost, 0.0123);
  assert.equal(result.tokens.input, 11);
  assert.equal(result.tokens.cacheRead, 44);
  assert.equal(result.model, "deepseek/deepseek-flash");
  await fake.close();
});

test("waitForResult：超时会中断并返回 timeout", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-rt2-"));
  fs.writeFileSync(path.join(root, "opencode.json"), "{}", "utf8");
  const cfg = fakeCfg(root);
  fs.mkdirSync(cfg.logDir, { recursive: true });

  let interrupted = false;
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const send = (body: unknown): void => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url === "/api/session/active") return send({ data: { ses_x: { type: "running" } } });
    if (url.endsWith("/inbox")) return send({ data: [] });
    if (url.endsWith("/interrupt")) { interrupted = true; return send({}); }
    if (url === "/api/session/ses_x") return send({ data: { outcome: "", cost: 0 } });
    send({});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const rt = new OpenCodeRuntime(cfg, new Logger(cfg.logDir, { quiet: true }));
  (rt as unknown as { base: string; auth: string }).base = `http://127.0.0.1:${port}`;
  (rt as unknown as { base: string; auth: string }).auth =
    "Basic " + Buffer.from("opencode:pw").toString("base64");

  const result = await rt.waitForResult("ses_x", 600, 50);
  assert.equal(result.status, "timeout");
  assert.equal(interrupted, true);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await sleep(10);
});

test("createSession：directory / agent 透传；不传时回 workspace 且不带 agent", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-rt3-"));
  const cfg = fakeCfg(root);
  fs.mkdirSync(cfg.logDir, { recursive: true });
  const bodies: Array<Record<string, any>> = [];
  const server = http.createServer((req, res) => {
    if (req.url === "/api/session" && req.method === "POST") {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        bodies.push(JSON.parse(raw) as Record<string, any>);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: `ses_${bodies.length}` } }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const rt = new OpenCodeRuntime(cfg, new Logger(cfg.logDir, { quiet: true }));
  (rt as unknown as { base: string; auth: string }).base = `http://127.0.0.1:${port}`;
  (rt as unknown as { base: string; auth: string }).auth =
    "Basic " + Buffer.from("opencode:pw").toString("base64");

  await rt.createSession({ title: "t1", model: "deepseek/deepseek-flash", directory: "D:\\manager", agent: "gateway" });
  await rt.createSession({ title: "t2", model: "deepseek/deepseek-flash" });

  assert.equal(bodies[0]?.location.directory, "D:\\manager");
  assert.equal(bodies[0]?.agent, "gateway");
  assert.equal(bodies[1]?.location.directory, cfg.workspace);
  assert.equal("agent" in (bodies[1] ?? {}), false);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("waitForResult since：只取本轮新消息，不把上一轮当结果", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-rt4-"));
  const cfg = fakeCfg(root);
  fs.mkdirSync(cfg.logDir, { recursive: true });
  const since = Date.now();
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const send = (body: unknown): void => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url === "/api/session/active") return send({ data: {} });
    if (url.endsWith("/inbox")) return send({ data: [] });
    if (url.endsWith("/message")) {
      return send({
        data: [
          { type: "assistant", finish: "stop", time: { created: 1 }, content: [{ type: "text", text: "OLD" }] },
          { type: "assistant", finish: "stop", time: { created: since + 100 }, content: [{ type: "text", text: "NEW" }] },
        ],
      });
    }
    if (url === "/api/session/ses_new") {
      return send({
        data: {
          outcome: "succeeded", cost: 0.01,
          tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
          model: { providerID: "deepseek", id: "deepseek-flash" },
        },
      });
    }
    send({});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const rt = new OpenCodeRuntime(cfg, new Logger(cfg.logDir, { quiet: true }));
  (rt as unknown as { base: string; auth: string }).base = `http://127.0.0.1:${port}`;
  (rt as unknown as { base: string; auth: string }).auth =
    "Basic " + Buffer.from("opencode:pw").toString("base64");

  const result = await rt.waitForResult("ses_new", 3000, { since, pollMs: 30 });
  assert.equal(result.status, "ok");
  assert.equal(result.text, "NEW");
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("waitForResult since：没有任何新消息时返回 timeout，不返回旧文本", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-rt5-"));
  const cfg = fakeCfg(root);
  fs.mkdirSync(cfg.logDir, { recursive: true });
  let interrupted = false;
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const send = (body: unknown): void => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url === "/api/session/active") return send({ data: {} });
    if (url.endsWith("/inbox")) return send({ data: [] });
    if (url.endsWith("/interrupt")) { interrupted = true; return send({}); }
    if (url.endsWith("/message")) {
      return send({ data: [{ type: "assistant", finish: "stop", time: { created: 1 }, content: [{ type: "text", text: "OLD" }] }] });
    }
    if (url === "/api/session/ses_old") {
      return send({
        data: { outcome: "succeeded", cost: 0, tokens: {}, model: { providerID: "deepseek", id: "deepseek-flash" } },
      });
    }
    send({});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const rt = new OpenCodeRuntime(cfg, new Logger(cfg.logDir, { quiet: true }));
  (rt as unknown as { base: string; auth: string }).base = `http://127.0.0.1:${port}`;
  (rt as unknown as { base: string; auth: string }).auth =
    "Basic " + Buffer.from("opencode:pw").toString("base64");

  const result = await rt.waitForResult("ses_old", 3000, { since: Date.now(), pollMs: 30 });
  assert.equal(result.status, "timeout");
  assert.equal(result.text, "");
  assert.equal(interrupted, true);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("hasAgent / sessionExists：读 /api/agent 与 /api/session/{id}，404 视为不存在", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-rt6-"));
  const cfg = fakeCfg(root);
  fs.mkdirSync(cfg.logDir, { recursive: true });
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url === "/api/agent") return send(200, { data: [{ id: "build" }, { id: "gateway" }] });
    if (url === "/api/session/ses_1") return send(200, { data: { id: "ses_1" } });
    send(404, { error: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const rt = new OpenCodeRuntime(cfg, new Logger(cfg.logDir, { quiet: true }));
  (rt as unknown as { base: string; auth: string }).base = `http://127.0.0.1:${port}`;
  (rt as unknown as { base: string; auth: string }).auth =
    "Basic " + Buffer.from("opencode:pw").toString("base64");

  assert.equal(await rt.hasAgent("gateway"), true);
  assert.equal(await rt.hasAgent("nope"), false);
  assert.equal(await rt.sessionExists("ses_1"), true);
  assert.equal(await rt.sessionExists("ses_nope"), false);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("interruptBySavedServer：按 server.json 直接中断会话，不启动服务", async () => {
  let hit = "";
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith("/interrupt")) {
      hit = req.url;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-interrupt-"));
  const cfg = fakeCfg(root);
  fs.mkdirSync(cfg.data, { recursive: true });
  fs.writeFileSync(path.join(cfg.data, "opencode-server.json"), JSON.stringify({
    port, password: "pw", pid: 1, at: "", workdir: root, configHash: "x",
  }), "utf8");

  const ok = await interruptBySavedServer(cfg, "ses_1");
  assert.equal(ok, true, "应按 server.json 找到服务并中断成功");
  assert.equal(hit, "/api/session/ses_1/interrupt");
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
