import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * 提交对账（09 方案 N10 兜底）：
 *  - 补「分析已 done、但没来得及产 commit 子任务」的孤儿（followUps 前崩溃的窗口）；
 *  - 首次运行只建基线，不回溯历史 analyze（历史 artifacts 是 N1 之前的，可能被污染）。
 */

const pad = (n) => String(n).padStart(2, "0");
const stamp = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
  + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

export default async function commitReconcile({ data, meta, produce, log }) {
  const now = stamp(new Date());
  let baseline = meta.get("commit_baseline_at");
  if (!baseline) {
    meta.set("commit_baseline_at", now);
    return { result: `已建立提交基线 ${now}：只对之后创建的 analyze 产 commit，不回溯历史` };
  }

  const db = new DatabaseSync(path.join(data, "pipeagent.db"));
  const rows = db.prepare(`
    SELECT t.id, t.payload, t.artifacts, t.title
      FROM tasks t
     WHERE t.type = 'analyze' AND t.status = 'done' AND t.created_at >= ?
       AND NOT EXISTS (
         SELECT 1 FROM tasks c WHERE c.parent_id = t.id AND c.type = 'commit'
       )
     ORDER BY t.created_at ASC
     LIMIT 50
  `).all(baseline);
  db.close();

  let produced = 0;
  for (const row of rows) {
    let payload = {};
    let artifacts = [];
    try { payload = JSON.parse(row.payload); } catch { /* ignore */ }
    try { artifacts = JSON.parse(row.artifacts); } catch { /* ignore */ }
    const r = produce({
      type: "commit",
      parentId: row.id,
      title: `提交流程 ${row.id}`,
      dedupe: "commit:{analyze_task_id}",
      payload: {
        analyze_task_id: row.id,
        bug_id: String(payload.id ?? ""),
        title: row.title ?? "",
        artifacts,
      },
    });
    if (!r.deduped) produced++;
  }

  log(`提交对账：待补 ${rows.length} 条，新产 ${produced} 条`);
  return { result: `提交对账：待补 ${rows.length} 条，新产 ${produced} 条` };
}
