import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResolvedConfig, TypeConfig } from "../src/config.ts";
import type { TaskRow } from "../src/store.ts";
import {
  buildArtifactSpec,
  changedArtifacts,
  missingRequired,
  missingRequiredForProgram,
  snapshotRoots,
} from "../src/artifacts.ts";

function tmpWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pipeagent-artifacts-"));
}

function cfgOf(workspace: string): ResolvedConfig {
  return { workspace, data: path.join(workspace, ".data") } as unknown as ResolvedConfig;
}

function taskOf(payload: Record<string, unknown>): TaskRow {
  return {
    id: "t_test_1",
    type: "analyze",
    payload: JSON.stringify(payload),
    title: "",
    dedupe_key: "",
    dedupe_ever: 1,
    run_at: "",
    priority: 0,
    status: "running",
    attempts: 1,
    max_attempts: 2,
    lease_until: "",
    worker: "w",
    parent_id: "",
    result: "",
    error: "",
    session_id: "",
    artifacts: "[]",
    created_at: "2026-12-02 10:00:00",
    started_at: "2026-12-02 10:00:00",
    finished_at: "",
    updated_at: "2026-12-02 10:00:00",
  };
}

function typeOf(artifacts: { require?: string[]; watch?: string[] }): TypeConfig {
  return { artifacts: { require: artifacts.require ?? [], watch: artifacts.watch ?? [] } } as unknown as TypeConfig;
}

test("buildArtifactSpec：按 payload 渲染路径，watch 根带 workspace 相对前缀", () => {
  const ws = tmpWorkspace();
  const docDir = path.join(ws, "docs", "客户bug", "1150784_x");
  const tmpDir = path.join(ws, "tmp");
  const spec = buildArtifactSpec(
    typeOf({ require: ["{{doc_dir}}/原因分析文档.md"], watch: ["{{doc_dir}}", "{{tmp_dir}}"] }),
    taskOf({ doc_dir: docDir, tmp_dir: tmpDir }),
    cfgOf(ws),
  );
  assert.ok(spec);
  assert.deepEqual(spec.require, ["docs/客户bug/1150784_x/原因分析文档.md"]);
  assert.deepEqual(spec.roots.map((r) => r.prefix).sort(), ["docs/客户bug/1150784_x/", "tmp/"]);
});

test("buildArtifactSpec：不写 watch 时由 require 的父目录推导", () => {
  const ws = tmpWorkspace();
  const docDir = path.join(ws, "docs", "a");
  const spec = buildArtifactSpec(
    typeOf({ require: ["{{doc_dir}}/原因分析文档.md"] }),
    taskOf({ doc_dir: docDir }),
    cfgOf(ws),
  );
  assert.ok(spec);
  assert.deepEqual(spec.roots.map((r) => r.prefix), ["docs/a/"]);
});

test("buildArtifactSpec：越界与根重叠直接报错", () => {
  const ws = tmpWorkspace();
  assert.throws(
    () => buildArtifactSpec(
      typeOf({ require: ["{{doc_dir}}/原因分析文档.md"], watch: ["{{doc_dir}}"] }),
      taskOf({ doc_dir: path.resolve(ws, "..", "outside") }),
      cfgOf(ws),
    ),
    /越界/,
  );
  assert.throws(
    () => buildArtifactSpec(
      typeOf({ watch: ["docs", "docs/a"] }),
      taskOf({}),
      cfgOf(ws),
    ),
    /根重叠/,
  );
});

test("快照：只记 watch 内的变化，别的目录不计入", () => {
  const ws = tmpWorkspace();
  const docDir = path.join(ws, "docs", "客户bug", "1150784_x");
  const tmpDir = path.join(ws, "tmp");
  const otherDir = path.join(ws, "docs", "客户bug", "someone_else");
  for (const d of [docDir, tmpDir, otherDir]) fs.mkdirSync(d, { recursive: true });

  const spec = buildArtifactSpec(
    typeOf({ require: ["{{doc_dir}}/原因分析文档.md"], watch: ["{{doc_dir}}", "{{tmp_dir}}"] }),
    taskOf({ doc_dir: docDir, tmp_dir: tmpDir }),
    cfgOf(ws),
  );
  assert.ok(spec);

  const before = snapshotRoots(spec.roots);
  fs.writeFileSync(path.join(docDir, "原因分析文档.md"), "# 分析\n", "utf8");
  fs.writeFileSync(path.join(tmpDir, "q.sql"), "select 1", "utf8");
  fs.writeFileSync(path.join(otherDir, "别人的文档.md"), "# 别人\n", "utf8");
  const after = snapshotRoots(spec.roots);

  const changed = changedArtifacts(before, after);
  assert.deepEqual(
    changed.sort(),
    ["docs/客户bug/1150784_x/原因分析文档.md", "tmp/q.sql"].sort(),
  );
  assert.deepEqual(missingRequired(spec.require, changed), []);
});

test("快照：目标文件已存在但本次没改，不算有产物", () => {
  const ws = tmpWorkspace();
  const docDir = path.join(ws, "docs", "a");
  fs.mkdirSync(docDir, { recursive: true });
  const doc = path.join(docDir, "原因分析文档.md");
  fs.writeFileSync(doc, "# old\n", "utf8");
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(doc, old, old);

  const spec = buildArtifactSpec(
    typeOf({ require: ["{{doc_dir}}/原因分析文档.md"], watch: ["{{doc_dir}}"] }),
    taskOf({ doc_dir: docDir }),
    cfgOf(ws),
  );
  assert.ok(spec);
  const before = snapshotRoots(spec.roots);
  const after = snapshotRoots(spec.roots);
  const changed = changedArtifacts(before, after);
  assert.deepEqual(changed, []);
  assert.deepEqual(missingRequired(spec.require, changed), ["docs/a/原因分析文档.md"]);
});

test("program：返回值或本次写入的文件满足 require", () => {
  const ws = tmpWorkspace();
  fs.mkdirSync(path.join(ws, "docs", "a"), { recursive: true });
  const rel = "docs/a/原因分析文档.md";
  const abs = path.join(ws, rel);
  const start = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const startedAt = `${start.getFullYear()}-${p(start.getMonth() + 1)}-${p(start.getDate())} `
    + `${p(start.getHours())}:${p(start.getMinutes())}:${p(start.getSeconds())}`;

  // 返回值里有
  assert.deepEqual(missingRequiredForProgram(ws, [rel], [rel], startedAt), []);

  // 文件存在但早于本次开始 → 不算
  fs.writeFileSync(abs, "# old\n", "utf8");
  const old = new Date(start.getTime() - 3600_000);
  fs.utimesSync(abs, old, old);
  assert.deepEqual(missingRequiredForProgram(ws, [rel], [], startedAt), [rel]);

  // 本次写入 → 算
  const now = new Date();
  fs.utimesSync(abs, now, now);
  assert.deepEqual(missingRequiredForProgram(ws, [rel], [], startedAt), []);
});
