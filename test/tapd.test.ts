import test from "node:test";
import assert from "node:assert/strict";
import { fingerprint, filterSkipped } from "../src/adapters/tapd.ts";

const base = {
  id: "1133124411001150605",
  workspaceId: "33124411",
  title: "APP端今日任务数字对不上",
  status: "status_1",
  owner: "张三",
  modified: "2026-11-30 10:00:00",
};

test("filterSkipped：默认排除 closed，空数组不过滤", () => {
  const bugs = [
    { id: "1", workspaceId: "w", workspaceName: "w", title: "a", status: "status_1", owner: "x", created: "", modified: "" },
    { id: "2", workspaceId: "w", workspaceName: "w", title: "b", status: "closed", owner: "x", created: "", modified: "" },
    { id: "3", workspaceId: "w", workspaceName: "w", title: "c", status: "CLOSED", owner: "x", created: "", modified: "" },
  ];
  assert.deepEqual(filterSkipped(bugs, ["closed"]).map((b) => b.id), ["1"]);
  assert.equal(filterSkipped(bugs, []).length, 3);
  assert.deepEqual(filterSkipped(bugs, ["status_1"]).map((b) => b.id), ["2", "3"]);
});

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
