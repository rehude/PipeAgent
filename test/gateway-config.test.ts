import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import {
  maskSecret,
  missingCredentials,
  parseGatewayConfig,
  resolvePlatformKind,
  tailOf,
} from "../src/gateway/config.ts";

function ctx() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-gw-cfg-"));
  return { rootDir: root, workspace: path.join(root, "ws"), data: path.join(root, "data") };
}

function withoutEnv<T>(fn: () => T): T {
  const bot = process.env.WECOM_BOT_ID;
  const sec = process.env.WECOM_SECRET;
  delete process.env.WECOM_BOT_ID;
  delete process.env.WECOM_SECRET;
  try {
    return fn();
  } finally {
    if (bot !== undefined) process.env.WECOM_BOT_ID = bot;
    if (sec !== undefined) process.env.WECOM_SECRET = sec;
  }
}

test("没有 gateway 段：全部走默认值，目录落到 workspace", () => {
  withoutEnv(() => {
    const c = ctx();
    const gw = parseGatewayConfig(undefined, c);
    assert.equal(gw.enabled, true);
    assert.equal(gw.handler, "echo");
    assert.equal(gw.defaultDir, path.resolve(c.workspace));
    assert.equal(gw.defaultDirExplicit, false);
    assert.equal(gw.platforms.wecom.dmPolicy, "open");
    assert.equal(gw.platforms.wecom.groupPolicy, "mention");
    assert.equal(gw.platforms.wecom.rateLimitPerMinute, 30);
    assert.deepEqual(missingCredentials(gw, "wecom"), ["WECOM_BOT_ID", "WECOM_SECRET"]);
    assert.deepEqual(missingCredentials(gw, "fake"), []);
  });
});

test("相对 defaultDir 按配置文件目录解析；allowFrom 去空白", () => {
  withoutEnv(() => {
    const c = ctx();
    const gw = parseGatewayConfig({
      defaultDir: "manager",
      platforms: { wecom: { botId: "b1", secret: "s1", dmPolicy: "allowlist", allowFrom: [" u1 ", "", "u2"] } },
    }, c);
    assert.equal(gw.defaultDir, path.resolve(c.rootDir, "manager"));
    assert.equal(gw.defaultDirExplicit, true);
    assert.deepEqual(gw.platforms.wecom.allowFrom, ["u1", "u2"]);
    assert.deepEqual(missingCredentials(gw, "wecom"), []);
  });
});

test("凭证优先级：环境变量覆盖配置", () => {
  const c = ctx();
  process.env.WECOM_BOT_ID = "from-env";
  process.env.WECOM_SECRET = "from-env-secret";
  try {
    const gw = parseGatewayConfig({ platforms: { wecom: { botId: "from-file", secret: "file-secret" } } }, c);
    assert.equal(gw.platforms.wecom.botId, "from-env");
    assert.equal(gw.platforms.wecom.secret, "from-env-secret");
  } finally {
    delete process.env.WECOM_BOT_ID;
    delete process.env.WECOM_SECRET;
  }
});

test("非法策略直接报错，不静默降级", () => {
  const c = ctx();
  assert.throws(() => parseGatewayConfig({ platforms: { wecom: { groupPolicy: "everyone" } } }, c), /groupPolicy/);
  assert.throws(() => parseGatewayConfig({ platforms: { wecom: { dmPolicy: "all" } } }, c), /dmPolicy/);
});

test("平台选择：显式优先，关闭时拒绝", () => {
  withoutEnv(() => {
    const c = ctx();
    const gw = parseGatewayConfig(undefined, c);
    assert.equal(resolvePlatformKind(gw, "fake"), "fake");
    assert.equal(resolvePlatformKind(gw), "wecom");

    const off = parseGatewayConfig({ platforms: { wecom: { enabled: false } } }, c);
    assert.throws(() => resolvePlatformKind(off), /没有启用的平台/);
    assert.throws(() => resolvePlatformKind(off, "wecom"), /enabled=false/);
  });
});

test("脱敏：短值全打码，长值只留尾 4 位", () => {
  assert.equal(maskSecret(""), "（未配置）");
  assert.equal(maskSecret("short"), "***");
  assert.equal(maskSecret("0123456789abcdef"), "***cdef");
  assert.equal(tailOf("0123456789"), "6789");
  assert.equal(tailOf(""), "（空）");
});
