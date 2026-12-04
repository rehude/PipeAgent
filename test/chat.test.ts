import test from "node:test";
import assert from "node:assert/strict";
import { normalizeMessages } from "../src/api/chat.ts";

test("对话归一化：按时间排序、用户消息取扁平 text、过滤内部消息", () => {
  const items = normalizeMessages([
    // opencode 会把 idle 之类内部消息混进来，且顺序不保证
    { id: "m3", type: "idle", time: { created: 3 } },
    {
      id: "m2", type: "assistant", finish: "stop", time: { created: 2 },
      model: { providerID: "deepseek", id: "deepseek-flash" },
      cost: 0.12, tokens: { input: 10, output: 2 },
      content: [
        { type: "reasoning", text: "想一想" },
        { type: "tool", name: "read", state: { status: "completed" } },
        { type: "text", text: "收到" },
      ],
    },
    { id: "m1", type: "user", time: { created: 1 }, text: "只回复两个字：收到" },
  ]);

  assert.deepEqual(items.map((i) => i.role), ["user", "assistant"]);
  assert.equal(items[0]?.text, "只回复两个字：收到");
  assert.equal(items[1]?.text, "收到");
  assert.equal(items[1]?.reasoning, "想一想");
  assert.deepEqual(items[1]?.tools, [{ name: "read", status: "completed" }]);
  assert.equal(items[1]?.model, "deepseek/deepseek-flash");
  assert.equal(items[1]?.cost, 0.12);
  assert.deepEqual(items[1]?.tokens, { input: 10, output: 2 });
  assert.equal(items[1]?.finish, "stop");
});

test("对话归一化：空壳 assistant（无文本/思考/工具/结束）不展示", () => {
  const items = normalizeMessages([
    { id: "a", type: "user", time: { created: 1 }, text: "hi" },
    { id: "b", type: "assistant", time: { created: 2 }, content: [] },
    { id: "c", type: "assistant", time: { created: 3 }, finish: "stop", content: [{ type: "text", text: "ok" }] },
  ]);
  assert.deepEqual(items.map((i) => i.id), ["a", "c"]);
});
