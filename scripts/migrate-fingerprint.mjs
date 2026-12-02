import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../src/config.ts";
import { nowIso } from "../src/store.ts";

/**
 * 一次性迁移：把存量 analyze 任务的 dedupe_key 从旧指纹口径
 * （id|workspace|title|status|owner|modified）改成新口径（id|workspace|title）。
 *
 * 不迁移的后果：扫描认为每条缺陷都没分析过，会把开放缺陷全部重产一遍。
 *
 * 用法：
 *   node --no-warnings scripts/migrate-fingerprint.mjs [--config config.yaml] [--apply]
 * 默认只打印对照（dry run）；加 --apply 才写库。
 */

const argv = process.argv.slice(2);
const get = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : "";
};
const configPath = get("--config");
const apply = argv.includes("--apply");

const cfg = loadConfig(configPath || undefined);
const db = new DatabaseSync(cfg.dbPath);

const rows = db.prepare(
  "SELECT id, payload, dedupe_key, created_at FROM tasks WHERE type='analyze' AND dedupe_key <> '' ORDER BY created_at, id",
).all();

const groups = new Map();
for (const row of rows) {
  let p = {};
  try { p = JSON.parse(row.payload); } catch { /* ignore */ }
  const bugId = String(p.id ?? "");
  const ws = String(p.workspace_id ?? "");
  const title = String(p.title ?? "");
  if (!bugId) {
    console.log(`跳过 ${row.id}：payload 里没有 id`);
    continue;
  }
  const fp = createHash("sha256").update([bugId, ws, title].join("|"), "utf8").digest("hex").slice(0, 16);
  const key = `analyze:${bugId}:${fp}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push({ ...row, newKey: key });
}

const plan = [];
for (const [newKey, list] of groups) {
  const sorted = [...list].sort((a, b) =>
    a.created_at === b.created_at ? (a.id < b.id ? 1 : -1) : (a.created_at < b.created_at ? 1 : -1));
  const keep = sorted[0];
  plan.push({ newKey, keep, drop: sorted.slice(1) });
}

console.log(`${rows.length} 条 analyze → ${plan.length} 个新键`);
console.log("id                 旧键 -> 新键");
for (const g of plan) {
  console.log(`${g.keep.id}  ${g.keep.dedupe_key} -> ${g.newKey}${g.drop.length ? `  （碰撞：${g.drop.map((d) => d.id).join(", ")}）` : ""}`);
  for (const d of g.drop) console.log(`  ${d.id}  ${d.dedupe_key} -> 清空（新键由 ${g.keep.id} 占）`);
}

if (!apply) {
  console.log("\ndry run：加 --apply 才写库");
  db.close();
  process.exit(0);
}

const at = nowIso();
db.exec("BEGIN IMMEDIATE");
try {
  for (const g of plan) {
    const all = [g.keep, ...g.drop];
    const clear = db.prepare("UPDATE tasks SET dedupe_key = '', updated_at = ? WHERE id = ?");
    const set = db.prepare("UPDATE tasks SET dedupe_key = ?, dedupe_ever = 1, updated_at = ? WHERE id = ?");
    const event = db.prepare("INSERT INTO task_events(task_id, at, kind, message) VALUES (?, ?, ?, ?)");
    for (const row of all) clear.run(at, row.id);
    set.run(g.newKey, at, g.keep.id);
    for (const d of g.drop) {
      event.run(d.id, at, "fingerprint_migrated", `旧键 ${d.dedupe_key} 清空，新键 ${g.newKey} 由 ${g.keep.id} 占`);
    }
  }
  db.exec("COMMIT");
} catch (e) {
  try { db.exec("ROLLBACK"); } catch { /* ignore */ }
  throw e;
}

const distinct = db.prepare("SELECT COUNT(DISTINCT dedupe_key) n FROM tasks WHERE type='analyze' AND dedupe_key <> ''").get();
const total = db.prepare("SELECT COUNT(*) n FROM tasks WHERE type='analyze'").get();
console.log(`\n完成：analyze ${total.n} 条，去重键 ${distinct.n} 个，碰撞清键 ${plan.reduce((n, g) => n + g.drop.length, 0)} 条`);
db.close();
