import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error 通知库是 .mjs，没有类型声明（运行期由 node 直接加载）
import { eventEnabled, sendEvent } from "../jobs/lib/notify/index.mjs";

function notifyOf(over = {}) {
  return {
    enabled: true,
    events: {
      done: { enabled: true, types: ["analyze"] },
      failedFinal: { enabled: true, types: ["*"] },
      report: { enabled: false, types: ["report"] },
    },
    channels: ["console"],
    wecom: { keyFile: "", mention: [] },
    console: { enabled: true },
    policy: { sameBugPerDay: true, windowHours: 48, mergeCommitIntoDone: true, mergeWindowMinutes: 15 },
    ...over,
  };
}

test("通知策略：总开关 / 事件开关 / 类型白名单", () => {
  const n = notifyOf();
  assert.equal(eventEnabled(n, "done", "analyze"), true);
  assert.equal(eventEnabled(n, "done", "commit"), false);
  assert.equal(eventEnabled(n, "failedFinal", "commit"), true, "通配类型");
  assert.equal(eventEnabled(n, "report", "report"), false, "事件自身关闭");
  assert.equal(eventEnabled({ ...n, enabled: false }, "done", "analyze"), false);
});

test("通知渠道：console 收到 markdown，未启用的事件直接跳过", async () => {
  const logs: string[] = [];
  const log = (msg: string): number => logs.push(msg);

  const skipped = await sendEvent({
    notify: notifyOf(), type: "report", event: "report", title: "t", markdown: "m", log,
  });
  assert.equal(skipped.skipped, true);
  assert.equal(logs.length, 0);

  const sent = await sendEvent({
    notify: notifyOf(), type: "analyze", event: "done", title: "完成", markdown: "根因：x", log,
  });
  assert.equal(sent.skipped, false);
  assert.equal(sent.results[0].channel, "console");
  assert.equal(sent.results[0].ok, true);
  assert.match(logs[0], /根因：x/);
});
