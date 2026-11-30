import path from "node:path";
import { readToken, runSource, fingerprint } from "../src/adapters/tapd.ts";

/**
 * TAPD 巡检（从 bugbot 的 scan + ingest 移植，判定逻辑保持一致）：
 *   - 每个 source 按配置拉缺陷；任一工作区失败就整条 source 不采信、不推进水位
 *   - 首跑按 firstRun 策略（since = 只分析最近 N 天创建的；all = 全部；none = 只建基线）
 *   - 每条缺陷按「内容指纹」产一个 analyze 任务；指纹不变就不会重复分析（dedupeScope=ever）
 *
 * 产物与文档结构沿用原约定：<workspace>/docs/客户bug/{ID后7位}_{标题}/原因分析文档.md
 */

function safeTitle(title) {
  return (String(title ?? "")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim() || "未命名缺陷").slice(0, 60).trim();
}

function docDirFor(workspace, bug) {
  return path.join(workspace, "docs", "客户bug", `${bug.id.slice(-7)}_${safeTitle(bug.title)}`);
}

function nowText() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export default async function scan({ sources, firstRun, meta, workspace, produce, log }) {
  const enabled = (sources ?? []).filter((s) => s.enabled !== false);
  if (enabled.length === 0) return { result: "没有配置 sources，跳过" };

  const token = readToken();
  const results = [];
  const bugs = new Map();

  for (const source of enabled) {
    const watermark = meta.get(`watermark:${source.id}`) || null;
    const r = await runSource(source, token, watermark);
    results.push(r);
    if (!r.ok) {
      log(`source ${source.id} 失败：${r.error}`);
      continue;
    }
    for (const b of r.bugs) {
      const hit = bugs.get(b.id);
      if (hit) hit.sources.push(source.id);
      else bugs.set(b.id, { ...b, sources: [source.id] });
    }
    const maxModified = r.bugs.reduce((m, b) => (b.modified > m ? b.modified : m), "");
    if (maxModified) meta.set(`watermark:${source.id}`, maxModified);
  }

  const okSources = results.filter((r) => r.ok).length;
  if (okSources === 0) {
    return { result: `全部 source 取数失败，本轮不产出（${results.map((r) => `${r.id}: ${r.error}`).join("；").slice(0, 300)}）` };
  }

  const first = !meta.get("tapd_baseline_at");
  let candidates = [...bugs.values()];

  if (first) {
    meta.set("tapd_baseline_at", nowText());
    if (firstRun.mode === "none") {
      return { result: `首跑建基线：登记 ${candidates.length} 条，不产出分析（firstRun.mode=none）` };
    }
    if (firstRun.mode === "since") {
      const since = Date.now() - firstRun.sinceDays * 86400_000;
      candidates = candidates.filter((b) => {
        const t = Date.parse(b.created.replace(" ", "T"));
        return Number.isFinite(t) && t >= since;
      });
    }
  }

  let produced = 0;
  let deduped = 0;
  for (const b of candidates) {
    const fp = fingerprint(b);
    const docDir = docDirFor(workspace, b);
    const r = produce({
      type: "analyze",
      payload: {
        id: b.id,
        title: b.title,
        status: b.status,
        owner: b.owner,
        created: b.created,
        modified: b.modified,
        workspace_id: b.workspaceId,
        workspace_name: b.workspaceName,
        sources: b.sources.join(", "),
        url: `https://www.tapd.cn/tapd_fe/${b.workspaceId}/bug/detail/${b.id}`,
        fingerprint: fp,
        doc_dir: docDir,
        tmp_dir: path.join(workspace, "tmp"),
      },
      title: `分析 ${b.id} ${b.title}`.slice(0, 80),
      dedupe: "analyze:{id}:{fingerprint}",
    });
    if (r.deduped) deduped++;
    else produced++;
  }

  return {
    result: `巡检完成：source ${okSources}/${results.length}，缺陷 ${bugs.size}，本轮产出 ${produced}，指纹重复跳过 ${deduped}${first ? "（首跑基线）" : ""}`,
  };
}
