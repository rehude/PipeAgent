import type { Store } from "./store.ts";

/**
 * 美元→人民币汇率：优先实时，失败用缓存（12h），再失败用兜底 7.2。
 * 缓存写回 meta.fx_usd_cny：{"rate":7.2,"at":"2026-12-02 09:30:00"}（与旧报表同结构）。
 */

const FALLBACK = 7.2;
const CACHE_HOURS = 12;
const API = "https://open.er-api.com/v6/latest/USD";

export type FxRate = { rate: number; source: "实时" | "缓存" | "兜底" };

type Cached = { rate: number; at: string };

function readCache(store: Store): Cached | null {
  const raw = store.getMeta("fx_usd_cny");
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as Partial<Cached>;
    if (typeof j.rate === "number" && j.rate > 0 && typeof j.at === "string") {
      const t = Date.parse(j.at.replace(" ", "T"));
      if (Number.isFinite(t)) return { rate: j.rate, at: j.at };
    }
  } catch { /* ignore */ }
  return null;
}

function cacheFresh(c: Cached): boolean {
  const t = Date.parse(c.at.replace(" ", "T"));
  return Number.isFinite(t) && Date.now() - t < CACHE_HOURS * 3600_000;
}

function localText(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export async function resolveFx(store: Store): Promise<FxRate> {
  const cached = readCache(store);
  if (cached && cacheFresh(cached)) return { rate: cached.rate, source: "缓存" };
  try {
    const res = await fetch(API, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const j = (await res.json()) as { rates?: { CNY?: number } };
      const rate = j.rates?.CNY;
      if (typeof rate === "number" && rate > 0) {
        store.setMeta("fx_usd_cny", JSON.stringify({ rate, at: localText() }));
        return { rate, source: "实时" };
      }
    }
  } catch { /* 网络失败走缓存/兜底 */ }
  if (cached) return { rate: cached.rate, source: "缓存" };
  return { rate: FALLBACK, source: "兜底" };
}
