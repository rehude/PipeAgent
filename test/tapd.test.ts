import test from "node:test";
import assert from "node:assert/strict";
import { fingerprint } from "../src/adapters/tapd.ts";

const base = {
  id: "1133124411001150605",
  workspaceId: "33124411",
  title: "APP端今日任务数字对不上",
  status: "status_1",
  owner: "张三",
  modified: "2026-11-30 10:00:00",
};

test("指纹：同样内容稳定", () => {
  assert.equal(fingerprint(base), fingerprint({ ...base }));
});

test("指纹：标题/状态/处理人/修改时间任一变化都会变", () => {
  const fp = fingerprint(base);
  assert.notEqual(fingerprint({ ...base, title: "改了标题" }), fp);
  assert.notEqual(fingerprint({ ...base, status: "status_2" }), fp);
  assert.notEqual(fingerprint({ ...base, owner: "李四" }), fp);
  assert.notEqual(fingerprint({ ...base, modified: "2026-11-30 11:00:00" }), fp);
});
