/**
 * PipeAgent 工作台 —— 零构建单页（同源，无第三方依赖）。
 *
 * 产品视角：不是「看队列」，而是回答三个问题
 *   1) 今天干得怎么样（结果与产出）
 *   2) 有哪几件事需要我动手（待办与异常）
 *   3) 钱花在哪（成本）
 */

const THEME_KEY = "pipeagent.theme";
const LIVE_KEY = "pipeagent.live";
const REFRESH_MS = 10_000;

let typeList = null;
let live = localStorage.getItem(LIVE_KEY) !== "0";
let timer = null;
let gradSeq = 0;

const current = { name: "", refresh: null };
const tasksState = { q: "", status: "", type: "", page: 1, pageSize: 20, total: 0, items: [], selected: new Set() };
const costState = { days: 14 };

// ── DOM / 转义 ────────────────────────────────────────────────────────────

const $ = (sel, root = document) => root.querySelector(sel);
const app = () => $("#app");

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

// ── 图标（16px 线性，对齐 Ant Design Icons 风格） ─────────────────────────

const ICONS = {
  grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="4.5" cy="18" r="1.3" fill="currentColor" stroke="none"/>',
  bug: '<circle cx="12" cy="13" r="4.2"/><path d="M12 8.8V5M8.6 9.6 6.2 7.2M15.4 9.6l2.4-2.4M7.8 13H4M20 13h-3.8M8.9 16.6 6.6 18.9M15.1 16.6l2.3 2.3"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  coin: '<ellipse cx="12" cy="6.5" rx="7" ry="3"/><path d="M5 6.5v5c0 1.7 3.1 3 7 3s7-1.3 7-3v-5M5 11.5v5c0 1.7 3.1 3 7 3s7-1.3 7-3v-5"/>',
  activity: '<path d="M3 12h3.6l2.2 5.6L12.4 5l2.4 7H21"/>',
  logout: '<path d="M14 4.5H6.8A1.8 1.8 0 0 0 5 6.3v11.4a1.8 1.8 0 0 0 1.8 1.8H14M17 8.5l3.5 3.5L17 15.5M20.5 12H10.5"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5V5M12 19v2.5M2.5 12H5M19 12h2.5M5.2 5.2l1.8 1.8M17 17l1.8 1.8M18.8 5.2 17 7M7 17l-1.8 1.8"/>',
  moon: '<path d="M20.5 14.6A8.6 8.6 0 0 1 9.4 3.5 8.6 8.6 0 1 0 20.5 14.6Z"/>',
  check: '<path d="M20 6.5 9.2 17.3 4 12.1"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  retry: '<path d="M20.5 12a8.5 8.5 0 1 1-2.5-6M20.5 4.5V10h-5.5"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  inbox: '<path d="M3.5 12.5h4l1.5 2.5h6l1.5-2.5h4M5.2 5.5h13.6l1.7 7v5a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5v-5l1.7-7Z"/>',
  chat: '<path d="M20.5 12.2c0 3.5-3.8 6.3-8.5 6.3-1 0-2-.1-2.9-.4L4 20l1.4-3.2c-1.2-1.2-1.9-2.8-1.9-4.6C3.5 8.7 7.3 6 12 6s8.5 2.7 8.5 6.2Z"/>',
  send: '<path d="M21 3 3.5 10.2l6.6 2.9 2.9 6.6L21 3Z"/><path d="M10.1 13.1 16 7.2"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
};

function icon(name, size = 16) {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" `
    + `stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ""}</svg>`;
}

// ── 格式化 ────────────────────────────────────────────────────────────────

const STATUS_TEXT = { pending: "排队中", running: "运行中", done: "完成", failed: "失败", cancelled: "已取消" };
const STATUS_ORDER = ["pending", "running", "done", "failed", "cancelled"];

function tag(status, text) {
  const label = text || STATUS_TEXT[status] || status || "-";
  const dot = status === "running" ? '<i class="dot"></i>' : "";
  return `<span class="tag ${esc(status)}">${dot}${esc(label)}</span>`;
}

function num(v, digits = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "0";
  return digits > 0 ? n.toFixed(digits) : String(Math.round(n));
}

const cny = (v) => `¥${num(v, 2)}`;
const usd = (v) => `$${Number(v || 0).toFixed(4)}`;
const tokens = (v) => {
  const n = Number(v) || 0;
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}m` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
};

const toDate = (at) => new Date(String(at || "").replace(" ", "T"));

function timeOf(at) {
  const d = toDate(at);
  return Number.isNaN(d.getTime()) ? "-" : d.toTimeString().slice(0, 8);
}

function relTime(at) {
  const d = toDate(at);
  if (Number.isNaN(d.getTime())) return "";
  const diff = d.getTime() - Date.now();
  const abs = Math.abs(diff);
  const min = 60_000, hour = 60 * min, day = 24 * hour;
  const tail = diff > 0 ? "后" : "前";
  if (abs < min) return diff > 0 ? "马上" : "刚刚";
  if (abs < hour) return `${Math.round(abs / min)} 分钟${tail}`;
  if (abs < day) return `${Math.round(abs / hour)} 小时${tail}`;
  return `${Math.round(abs / day)} 天${tail}`;
}

function durationBetween(a, b) {
  if (!a || !b) return "—";
  const sec = (toDate(b).getTime() - toDate(a).getTime()) / 1000;
  if (!Number.isFinite(sec) || sec < 0) return "—";
  if (sec < 60) return `${Math.round(sec)} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${Math.round(sec % 60)} 秒`;
  return `${Math.floor(sec / 3600)} 小时 ${Math.round((sec % 3600) / 60)} 分`;
}

function uptimeLabel(seconds) {
  const s = Number(seconds) || 0;
  if (s < 60) return `${Math.round(s)} 秒`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟`;
  if (s < 86400) return `${(s / 3600).toFixed(1)} 小时`;
  return `${(s / 86400).toFixed(1)} 天`;
}

function parseJson(v, fallback = null) {
  if (v === null || v === undefined || v === "") return fallback;
  if (typeof v === "object") return v;
  try { return JSON.parse(v); } catch { return fallback; }
}

function pretty(v) {
  if (v === null || v === undefined || v === "") return "";
  try { return JSON.stringify(typeof v === "string" ? JSON.parse(v) : v, null, 2); }
  catch { return String(v); }
}

/** 标题：有 title 用 title，没有就用 payload 里最有信息量的一两个字段 */
function taskTitle(t) {
  if (t.title) return t.title;
  const p = parseJson(t.payload, {}) || {};
  const bits = Object.entries(p)
    .filter(([, v]) => v !== null && v !== "" && typeof v !== "object")
    .slice(0, 2)
    .map(([k, v]) => `${k}=${v}`);
  return bits.length ? bits.join(" · ") : typeLabel(t.type);
}

/** 缺陷号：TAPD 全号带工作区前缀，界面只显示后 7 位（与 docs/客户bug 目录口径一致） */
function shortDefectId(id) {
  const s = String(id ?? "");
  return /^\d{10,}$/.test(s) ? s.slice(-7) : s;
}

/** 类型名的中文展示：优先用 /types 返回的 label */
function typeLabel(name) {
  const t = typeList?.find((x) => x.name === name);
  return t?.label || name;
}

/** Date → datetime-local 的值（YYYY-MM-DDTHH:mm，本机时区） */
function toLocalInput(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** datetime-local 的值 → 接口认的 "YYYY-MM-DD HH:mm" */
function fromLocalInput(v) {
  return String(v || "").replace("T", " ").trim();
}

/** 提醒默认时间：下一个整点 */
function nextHourInput() {
  const d = new Date();
  d.setHours(d.getHours() + 1, 0, 0, 0);
  return toLocalInput(d);
}

// ── API ──────────────────────────────────────────────────────────────────

async function api(path, { method = "GET", body } = {}) {
  const headers = {};
  let payload;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(path, { method, headers, body: payload, credentials: "same-origin" });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  }
  if (res.status === 401) {
    showRecover();
    throw new Error("unauthorized");
  }
  if (!res.ok) {
    const err = new Error(data?.error?.message || `HTTP ${res.status}`);
    err.code = data?.error?.code || "";
    err.status = res.status;
    throw err;
  }
  return data;
}

async function loadTypes() {
  if (typeList) return typeList;
  const data = await api("/types");
  typeList = (data.items || []).slice().sort((a, b) => a.name.localeCompare(b.name));
  return typeList;
}

function markUpdated() {
  const el = $("#updated");
  if (el) el.textContent = `更新于 ${timeOf(new Date().toISOString())}`;
}

// ── 反馈组件 ──────────────────────────────────────────────────────────────

function toast(message, kind = "") {
  const root = $("#toast-root");
  if (!root) return;
  const node = document.createElement("div");
  node.className = `toast ${kind}`;
  node.innerHTML = `<span class="ic">${icon(kind === "bad" ? "close" : "check")}</span><span>${esc(message)}</span>`;
  root.appendChild(node);
  setTimeout(() => node.remove(), kind === "bad" ? 6000 : 2600);
}

function confirmModal({ title, content, okText = "确定", danger = false }) {
  return new Promise((resolve) => {
    const root = $("#modal-root");
    root.innerHTML = `<div class="modal-mask"><div class="modal">
      <div class="modal-head">${esc(title)}</div>
      <div class="modal-body">${content}</div>
      <div class="modal-foot">
        <button class="btn" data-act="cancel">取消</button>
        <button class="btn ${danger ? "danger" : "primary"}" data-act="ok">${esc(okText)}</button>
      </div></div></div>`;
    const done = (v) => { root.innerHTML = ""; resolve(v); };
    root.querySelector('[data-act="cancel"]').onclick = () => done(false);
    root.querySelector('[data-act="ok"]').onclick = () => done(true);
    root.querySelector(".modal-mask").addEventListener("click", (e) => {
      if (e.target.classList.contains("modal-mask")) done(false);
    });
  });
}

// ── 会话失效 ──────────────────────────────────────────────────────────────

/** 服务重启或 token 变更会让浏览器 cookie 失效；重新加载即可拿到新的会话 */
function showRecover() {
  const node = $("#recover");
  if (node) node.hidden = false;
}

$("#btn-reload").addEventListener("click", () => {
  if (current.refresh) {
    Promise.resolve(current.refresh()).then(() => toast("已刷新", "ok")).catch(() => {});
  } else {
    render();
  }
});

// ── 主题 / 实时开关 ───────────────────────────────────────────────────────

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem(THEME_KEY, theme);
  const btn = $("#theme-icon");
  if (btn) btn.innerHTML = icon(theme === "dark" ? "sun" : "moon");
  const label = $("#theme-label");
  if (label) label.textContent = theme === "dark" ? "浅色" : "深色";
}

$("#theme-toggle").addEventListener("click", () => {
  applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
});

function applyLive(on) {
  live = on;
  localStorage.setItem(LIVE_KEY, on ? "1" : "0");
  const btn = $("#live-toggle");
  btn.classList.toggle("on", on);
  $("#live-text").textContent = on ? "实时" : "已暂停";
}

$("#live-toggle").addEventListener("click", () => applyLive(!live));

// ── 图表（内联 SVG，无第三方库） ──────────────────────────────────────────

function stackedBars(items, valueA, valueB, height = 200) {
  const w = 760, h = height, pad = { t: 12, r: 12, b: 26, l: 34 };
  const iw = w - pad.l - pad.r, ih = h - pad.t - pad.b;
  const max = Math.max(...items.map((i) => valueA(i) + valueB(i)), 1);
  const step = iw / Math.max(items.length, 1);
  const bw = Math.max(3, Math.min(24, step * 0.55));
  const skip = Math.ceil(items.length / 12);

  const grid = [0, 0.5, 1].map((t) => {
    const y = pad.t + ih - t * ih;
    return `<line class="grid-line" x1="${pad.l}" y1="${y.toFixed(1)}" x2="${w - pad.r}" y2="${y.toFixed(1)}"/>`
      + `<text class="axis" x="${pad.l - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end">${Math.round(max * t)}</text>`;
  }).join("");

  const bars = items.map((it, i) => {
    const cx = pad.l + step * i + step / 2;
    const base = pad.t + ih;
    const ha = (valueA(it) / max) * ih;
    const hb = (valueB(it) / max) * ih;
    const label = i % skip === 0 || i === items.length - 1
      ? `<text class="axis" x="${cx.toFixed(1)}" y="${h - 8}" text-anchor="middle">${esc(it.date.slice(5))}</text>`
      : "";
    return `<g><title>${esc(it.date)} · 完成 ${valueA(it)} · 失败 ${valueB(it)}</title>`
      + `<rect class="bar-done" x="${(cx - bw / 2).toFixed(1)}" y="${(base - ha).toFixed(1)}" width="${bw.toFixed(1)}" height="${ha.toFixed(1)}" rx="2"/>`
      + (hb > 0 ? `<rect class="bar-failed" x="${(cx - bw / 2).toFixed(1)}" y="${(base - ha - hb).toFixed(1)}" width="${bw.toFixed(1)}" height="${hb.toFixed(1)}" rx="2"/>` : "")
      + label + "</g>";
  }).join("");

  return `<div class="chart"><svg viewBox="0 0 ${w} ${h}" role="img">${grid}${bars}</svg></div>`;
}

function lineChart(items, value, format, height = 200) {
  const id = `areaGrad${++gradSeq}`;
  const w = 760, h = height, pad = { t: 14, r: 14, b: 26, l: 54 };
  const iw = w - pad.l - pad.r, ih = h - pad.t - pad.b;
  const max = Math.max(...items.map(value), 0.000001);
  const top = max * 1.18;
  const x = (i) => pad.l + (items.length <= 1 ? iw / 2 : (i * iw) / (items.length - 1));
  const y = (v) => pad.t + ih - (v / top) * ih;
  const pts = items.map((it, i) => [x(i), y(value(it))]);
  const line = pts.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)},${py.toFixed(1)}`).join(" ");
  const area = `${line} L${pts[pts.length - 1][0].toFixed(1)},${(pad.t + ih).toFixed(1)} `
    + `L${pts[0][0].toFixed(1)},${(pad.t + ih).toFixed(1)} Z`;
  const skip = Math.ceil(items.length / 8);

  const grid = [0, 0.5, 1].map((t) => {
    const gy = pad.t + ih - t * ih;
    return `<line class="grid-line" x1="${pad.l}" y1="${gy.toFixed(1)}" x2="${w - pad.r}" y2="${gy.toFixed(1)}"/>`
      + `<text class="axis" x="${pad.l - 8}" y="${(gy + 4).toFixed(1)}" text-anchor="end">${esc(format(top * t))}</text>`;
  }).join("");

  const dots = items.map((it, i) => (items.length <= 40
    ? `<circle class="point" cx="${pts[i][0].toFixed(1)}" cy="${pts[i][1].toFixed(1)}" r="2.6"><title>${esc(it.date)} · ${esc(format(value(it)))}</title></circle>`
    : "")).join("");

  const labels = items.map((it, i) => (i % skip === 0 || i === items.length - 1
    ? `<text class="axis" x="${pts[i][0].toFixed(1)}" y="${h - 8}" text-anchor="middle">${esc(it.date.slice(5))}</text>`
    : "")).join("");

  return `<div class="chart"><svg viewBox="0 0 ${w} ${h}" role="img">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#1677ff" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#1677ff" stop-opacity="0"/>
    </linearGradient></defs>
    ${grid}<path d="${area}" fill="url(#${id})"/><path class="line" d="${line}"/>${dots}${labels}
  </svg></div>`;
}

/** 横向占比条：items = [{label, value, text}] */
function barList(items, format) {
  if (!items.length) return `<div class="empty">暂无数据</div>`;
  const max = Math.max(...items.map((i) => Number(i.value) || 0), 1);
  return `<div class="bars">${items.map((it) => {
    const v = Number(it.value) || 0;
    const width = v > 0 ? Math.max(2, (v / max) * 100) : 0;
    return `
    <div class="bar-item">
      <span class="name" title="${esc(it.label)}">${esc(it.label)}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${width.toFixed(1)}%"></div></div>
      <span class="v">${format ? format(it) : esc(it.text || "")}</span>
    </div>`;
  }).join("")}</div>`;
}

// ── 通用片段 ──────────────────────────────────────────────────────────────

function statCard({ label, value, unit = "", hint = "", tone = "", href = "", attrs = "" }) {
  const body = `<div class="stat-label">${esc(label)}</div>
    <div class="stat-value">${value}${unit ? ` <small>${esc(unit)}</small>` : ""}</div>
    <div class="stat-hint">${hint}</div>`;
  return href
    ? `<a class="stat ${tone}" href="${href}" ${attrs}>${body}</a>`
    : `<div class="stat ${tone}">${body}</div>`;
}

function emptyState(text, iconName = "inbox") {
  return `<div class="empty"><div class="empty-ic">${icon(iconName, 28)}</div>${esc(text)}</div>`;
}

function setPage(title, sub = "") {
  $("#page-title").textContent = title;
  $("#page-sub").textContent = sub;
}

// ── 时间选择 ──────────────────────────────────────────────────────────────

/** 原生 datetime-local（自带日历/时钟弹层）+ 常用快捷预设 */
function datetimeField({ id, value = "", allowEmpty = false, emptyText = "清空" }) {
  return `<div class="dt">
    <input id="${id}" class="input" type="datetime-local" step="60" value="${esc(value)}">
    <div class="dt-quick">
      <button type="button" class="btn sm" data-dt="${id}" data-min="30">+30 分钟</button>
      <button type="button" class="btn sm" data-dt="${id}" data-min="120">+2 小时</button>
      <button type="button" class="btn sm" data-dt="${id}" data-tomorrow="9">明天 9:00</button>
      ${allowEmpty ? `<button type="button" class="btn sm" data-dt="${id}" data-clear="1">${esc(emptyText)}</button>` : ""}
    </div>
    <span class="field-hint" id="${id}-hint"></span>
  </div>`;
}

function paintDtHint(id) {
  const input = document.getElementById(id);
  const hint = document.getElementById(`${id}-hint`);
  if (!input || !hint) return;
  const now = new Date();
  input.min = toLocalInput(now);
  const at = fromLocalInput(input.value);
  hint.textContent = at ? `${at} · ${relTime(at)}` : (id === "p-runat" ? "不填就立刻执行" : "");
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-dt]");
  if (!btn) return;
  const id = btn.dataset.dt;
  const input = document.getElementById(id);
  if (!input) return;
  if (btn.dataset.clear) {
    input.value = "";
  } else {
    const d = new Date();
    if (btn.dataset.tomorrow) {
      d.setDate(d.getDate() + 1);
      d.setHours(Number(btn.dataset.tomorrow), 0, 0, 0);
    } else {
      d.setSeconds(0, 0);
      d.setMinutes(d.getMinutes() + Number(btn.dataset.min || 0));
    }
    input.value = toLocalInput(d);
  }
  paintDtHint(id);
});

document.addEventListener("change", (e) => {
  if (e.target?.type === "datetime-local" && e.target.id) paintDtHint(e.target.id);
});

const NAV = [
  { key: "chat", label: "对话", icon: "chat" },
  { key: "dashboard", label: "概览", icon: "grid" },
  { key: "tasks", label: "任务", icon: "list" },
  { key: "defects", label: "缺陷", icon: "bug" },
  { key: "schedule", label: "排程", icon: "calendar" },
  { key: "cost", label: "成本", icon: "coin" },
  { key: "system", label: "诊断", icon: "activity" },
];

function renderNav() {
  $("#nav").innerHTML = NAV.map((n) => `
    <a href="#/${n.key}" data-nav="${n.key}" class="">
      <span class="ic">${icon(n.icon)}</span><span class="label">${n.label}</span>
    </a>`).join("");
}

function markNav(key) {
  document.querySelectorAll("[data-nav]").forEach((a) => {
    a.classList.toggle("active", a.dataset.nav === key);
  });
}

// ── 路由 ──────────────────────────────────────────────────────────────────

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [name, ...rest] = raw.split("/");
  return { name: name || "chat", arg: rest.join("/") };
}

async function render() {
  const route = parseHash();
  // 对话页是官方 UI（自己管刷新），全局「实时」开关与更新时间在这里没有意义
  const liveBtn = $("#live-toggle");
  if (liveBtn) liveBtn.hidden = route.name === "chat";
  if (route.name === "chat") {
    const upd = $("#updated");
    if (upd) upd.textContent = "";
  }
  current.refresh = null;
  markNav(route.name === "task" ? "tasks" : route.name);
  try {
    if (route.name === "chat") await viewChat();
    else if (route.name === "dashboard") await viewDashboard();
    else if (route.name === "tasks") await viewTasks();
    else if (route.name === "task") await viewTask(decodeURIComponent(route.arg));
    else if (route.name === "defects") await viewDefects();
    else if (route.name === "schedule") await viewSchedule();
    else if (route.name === "cost") await viewCost();
    else if (route.name === "system") await viewSystem();
    else location.hash = "#/dashboard";
  } catch (e) {
    if (e.message === "unauthorized") return;
    app().innerHTML = `<div class="card"><div class="card-body">
      <h3 style="color:var(--error)">加载失败</h3>
      <p class="muted" style="margin:8px 0 16px">${esc(e.message)}</p>
      <button class="btn" onclick="location.reload()">重新加载</button>
    </div></div>`;
  }
}

window.addEventListener("hashchange", () => render());

// 全局委托：行点击 / 重跑 / 跳转筛选
document.addEventListener("click", async (e) => {
  const goto = e.target.closest("[data-goto]");
  if (goto) {
    if (goto.dataset.goto === "tasks") {
      tasksState.status = goto.dataset.status || "";
      tasksState.type = goto.dataset.type || "";
      tasksState.q = goto.dataset.q || "";
      tasksState.page = 1;
    } else if (goto.dataset.goto === "task") {
      location.hash = `#/task/${encodeURIComponent(goto.dataset.id)}`;
      return;
    }
  }

  const retryBtn = e.target.closest("[data-retry]");
  if (retryBtn) {
    e.stopPropagation();
    const id = retryBtn.dataset.retry;
    retryBtn.disabled = true;
    try {
      await api(`/tasks/${encodeURIComponent(id)}/retry`, { method: "POST" });
      toast("已重新入队", "ok");
      if (current.refresh) await current.refresh();
    } catch (err) {
      toast(`重跑失败：${err.message}`, "bad");
      retryBtn.disabled = false;
    }
    return;
  }

  const row = e.target.closest("[data-task]");
  if (row && !e.target.closest("button, input, a, label")) {
    location.hash = `#/task/${encodeURIComponent(row.dataset.task)}`;
  }
});

// ── 概览 ──────────────────────────────────────────────────────────────────

async function viewDashboard() {
  setPage("概览", "今天干得怎么样 · 有没有需要我动手的 · 钱花在哪");
  app().innerHTML = `
    <div class="stats" id="dash-stats">
      ${[0, 0, 0, 0].map(() => `<div class="stat"><div class="skeleton-row" style="width:40%"></div><div class="skeleton-row" style="width:65%;height:24px"></div></div>`).join("")}
    </div>
    <div class="row wrap-md">
      <div class="col grow">
        <div class="card">
          <div class="card-head"><h3>需要处理</h3><span class="hint" id="dash-fail-hint"></span></div>
          <div class="card-body flush" id="dash-fail"></div>
        </div>
      </div>
      <div class="col grow">
        <div class="card">
          <div class="card-head"><h3>实时活动</h3><span class="hint">最近 20 条事件</span></div>
          <div class="card-body" id="dash-events"></div>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-head">
        <h3>近 14 天执行</h3>
        <div class="chart-legend">
          <span><i style="background:var(--success)"></i>完成</span>
          <span><i style="background:var(--error)"></i>失败</span>
        </div>
      </div>
      <div class="card-body" id="dash-trend"></div>
    </div>
    <div class="row wrap-md">
      <div class="col grow">
        <div class="card">
          <div class="card-head"><h3>花费最高的类型</h3><span class="hint">今日</span></div>
          <div class="card-body" id="dash-top"></div>
        </div>
      </div>
      <div class="col grow">
        <div class="card">
          <div class="card-head"><h3>任务状态分布</h3><span class="hint">全量</span></div>
          <div class="card-body" id="dash-queue"></div>
        </div>
      </div>
    </div>`;
  current.refresh = refreshDashboard;
  await refreshDashboard();
}

async function refreshDashboard() {
  const [health, stats, series, events] = await Promise.all([
    api("/health"),
    api("/stats"),
    api("/stats/series?days=14"),
    api("/events?limit=20"),
  ]);
  await loadTypes().catch(() => null);

  const q = health.queue || {};
  const t = stats.tasks || {};
  const r = stats.runs || {};
  const consumerOk = Boolean(health.consumer?.alive && health.consumer?.fresh);

  $("#dash-stats").innerHTML = [
    statCard({
      label: "今日完成", value: num(t.done), tone: "good",
      hint: `<span>失败 <b>${num(t.failedFinal)}</b></span><span>取消 <b>${num(t.cancelled)}</b></span><span>共 <b>${num(t.n)}</b></span>`,
      href: "#/tasks", attrs: 'data-goto="tasks" data-status="done"',
    }),
    statCard({
      label: "今日花费", value: cny(r.cny), tone: "accent",
      hint: `<span>${usd(r.usd)}</span><span>执行 <b>${num(r.runs)}</b> 次</span>`,
      href: "#/cost",
    }),
    statCard({
      label: "队列", value: num(q.pending),
      hint: `<span>运行 <b>${num(q.running)}</b></span><span>失败待重 <b>${num(t.retrying)}</b></span>`,
      href: "#/tasks", attrs: 'data-goto="tasks" data-status="pending"',
    }),
    statCard({
      label: "系统状态", value: consumerOk ? "正常" : "异常", tone: consumerOk ? "" : "bad",
      hint: health.consumer?.alive
        ? `<span>pid <b>${num(health.consumer.pid)}</b></span><span>${num(health.consumer.pollSeconds)}s 轮询</span>`
        : "<span>consumer 未运行，队列不会被执行</span>",
      href: "#/system",
    }),
  ].join("");

  const failed = stats.failed || [];
  $("#dash-fail-hint").textContent = failed.length ? `${failed.length} 条终态失败` : "";
  $("#dash-fail").innerHTML = failed.length
    ? `<div class="table-wrap"><table><tbody>${failed.slice(0, 6).map((f) => `
        <tr>
          <td style="width:44px">${tag("failed")}</td>
          <td>
            <div class="title-cell">
              <span class="title-main">${esc(taskTitle(f))}</span>
              <span class="title-sub ellipsis">${esc(String(f.error || "").slice(0, 120))}</span>
            </div>
          </td>
          <td class="nowrap" style="width:96px">
            <button class="btn sm" data-retry="${esc(f.id)}">${icon("retry", 12)} 重跑</button>
          </td>
          <td class="nowrap" style="width:64px">
            <a class="btn text sm" href="#/task/${encodeURIComponent(f.id)}">详情</a>
          </td>
        </tr>`).join("")}</tbody></table></div>
        ${failed.length > 6 ? `<div style="padding:10px 16px;border-top:1px solid var(--border)"><a href="#/tasks" data-goto="tasks" data-status="failed" class="btn text sm">查看全部 ${failed.length} 条</a></div>` : ""}`
    : emptyState("没有终态失败，队列是干净的", "check");

  $("#dash-events").innerHTML = events.items?.length
    ? `<ul class="timeline">${events.items.slice(0, 10).map((ev) => `
        <li class="${esc(ev.kind)}">
          <div class="t-head">
            <span class="t-time">${timeOf(ev.at)}</span>
            <span class="t-kind">${esc(ev.kind)}</span>
            ${ev.type ? `<span class="tag">${esc(typeLabel(ev.type))}</span>` : ""}
          </div>
          <div class="t-msg">
            <a href="#/task/${encodeURIComponent(ev.task_id)}" class="mono-sm">${esc(ev.task_id.replace(/^t_/, ""))}</a>
            ${ev.message ? ` · ${esc(ev.message)}` : ""}
          </div>
        </li>`).join("")}</ul>`
    : emptyState("还没有事件");

  $("#dash-trend").innerHTML = stackedBars(series.items || [], (i) => i.done, (i) => i.failed);

  const top = stats.topTypes || [];
  $("#dash-top").innerHTML = barList(
    top.map((x) => ({ label: typeLabel(x.type), value: x.usd, text: `${usd(x.usd)} · ${num(x.runs)} 次` })),
  );

  const queueItems = STATUS_ORDER
    .filter((s) => Number(q[s] || 0) > 0)
    .map((s) => ({ label: STATUS_TEXT[s], value: q[s], text: `${num(q[s])} 条` }));
  $("#dash-queue").innerHTML = queueItems.length
    ? barList(queueItems)
    : emptyState("还没有任务");

  markUpdated();
}

// ── 任务列表 ──────────────────────────────────────────────────────────────

async function viewTasks() {
  setPage("任务", "全部任务 · 支持搜索、筛选、批量重跑");
  const types = await loadTypes().catch(() => []);
  const s = tasksState;

  app().innerHTML = `
    <div class="toolbar">
      <input id="t-q" class="input search" type="search" placeholder="搜索标题 / 缺陷号 / 任务 ID" value="${esc(s.q)}">
      <div class="segmented" id="t-status">
        ${[{ v: "", t: "全部" }, ...STATUS_ORDER.map((v) => ({ v, t: STATUS_TEXT[v] }))]
          .map((o) => `<button data-status="${o.v}" class="${s.status === o.v ? "active" : ""}">${o.t}</button>`).join("")}
      </div>
      <select id="t-type" class="select">
        <option value="">全部类型</option>
        ${types.map((t) => `<option value="${esc(t.name)}" ${s.type === t.name ? "selected" : ""}>${esc(t.label || t.name)}</option>`).join("")}
      </select>
      <span class="spacer"></span>
      <button id="t-reload" class="btn">${icon("retry", 13)} 刷新</button>
    </div>
    <div id="batch-slot"></div>
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead><tr>
            <th style="width:40px"><input type="checkbox" id="t-check-all" class="check" aria-label="全选"></th>
            <th style="width:88px">状态</th>
            <th style="width:150px">类型</th>
            <th>标题</th>
            <th style="width:132px">任务 ID</th>
            <th style="width:150px">创建</th>
            <th style="width:110px">耗时</th>
            <th style="width:122px">操作</th>
          </tr></thead>
          <tbody id="t-body"><tr><td colspan="8"><div class="skeleton-row" style="margin:12px 0"></div><div class="skeleton-row" style="width:70%"></div></td></tr></tbody>
        </table>
      </div>
      <div class="pager" id="t-pager"></div>
    </div>`;

  $("#t-status").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-status]");
    if (!btn) return;
    s.status = btn.dataset.status;
    s.page = 1;
    $("#t-status").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    refreshTasks();
  });

  let debounce = null;
  $("#t-q").addEventListener("input", (e) => {
    clearTimeout(debounce);
    const v = e.target.value;
    debounce = setTimeout(() => { s.q = v.trim(); s.page = 1; refreshTasks(); }, 280);
  });

  $("#t-type").addEventListener("change", (e) => { s.type = e.target.value; s.page = 1; refreshTasks(); });
  $("#t-reload").addEventListener("click", () => refreshTasks());
  $("#t-check-all").addEventListener("change", (e) => {
    if (e.target.checked) s.items.forEach((t) => s.selected.add(t.id));
    else s.selected.clear();
    paintTaskRows();
    paintBatchBar();
  });

  current.refresh = refreshTasks;
  await refreshTasks();
}

async function refreshTasks() {
  const s = tasksState;
  const qs = new URLSearchParams({ limit: String(s.pageSize), offset: String((s.page - 1) * s.pageSize) });
  if (s.status) qs.set("status", s.status);
  if (s.type) qs.set("type", s.type);
  if (s.q) qs.set("q", s.q);

  const data = await api(`/tasks?${qs}`);
  s.items = data.items || [];
  s.total = Number(data.total ?? s.items.length);
  // 只保留当前页的选中项，避免跨页误操作
  const visible = new Set(s.items.map((t) => t.id));
  for (const id of [...s.selected]) if (!visible.has(id)) s.selected.delete(id);

  paintTaskRows();
  paintBatchBar();

  const pages = Math.max(1, Math.ceil(s.total / s.pageSize));
  const from = s.total === 0 ? 0 : (s.page - 1) * s.pageSize + 1;
  const to = Math.min(s.page * s.pageSize, s.total);
  $("#t-pager").innerHTML = `
    <span>共 ${s.total} 条${s.total ? ` · 第 ${from}-${to} 条` : ""}</span>
    <select id="t-size" class="select" style="height:28px">
      ${[20, 50, 100].map((n) => `<option value="${n}" ${n === s.pageSize ? "selected" : ""}>${n} 条/页</option>`).join("")}
    </select>
    <button class="btn sm" id="t-prev" ${s.page <= 1 ? "disabled" : ""}>上一页</button>
    <span>${s.page} / ${pages}</span>
    <button class="btn sm" id="t-next" ${s.page >= pages ? "disabled" : ""}>下一页</button>`;

  $("#t-size").addEventListener("change", (e) => { s.pageSize = Number(e.target.value); s.page = 1; refreshTasks(); });
  $("#t-prev").addEventListener("click", () => { s.page = Math.max(1, s.page - 1); refreshTasks(); });
  $("#t-next").addEventListener("click", () => { s.page += 1; refreshTasks(); });

  await refreshNavHealth();
  markUpdated();
}

function paintTaskRows() {
  const s = tasksState;
  const body = $("#t-body");
  if (!body) return;
  if (!s.items.length) {
    body.innerHTML = `<tr><td colspan="8">${emptyState(s.q ? `没有匹配「${esc(s.q)}」的任务` : "没有符合条件的任务")}</td></tr>`;
    return;
  }
  body.innerHTML = s.items.map((t) => {
    const checked = s.selected.has(t.id);
    const canRetry = t.status !== "running";
    const canCancel = ["pending", "running", "failed"].includes(t.status);
    const dur = t.started_at ? durationBetween(t.started_at, t.finished_at || undefined) : "—";
    return `<tr class="clickable" data-task="${esc(t.id)}">
      <td><input type="checkbox" class="check" data-check="${esc(t.id)}" ${checked ? "checked" : ""} aria-label="选择"></td>
      <td>${tag(t.status)}</td>
      <td class="nowrap"><span title="${esc(t.type)}">${esc(typeLabel(t.type))}</span></td>
      <td><div class="title-cell">
        <span class="title-main ellipsis" title="${esc(taskTitle(t))}">${esc(taskTitle(t))}</span>
        ${t.error ? `<span class="title-sub ellipsis" style="color:var(--error)">${esc(String(t.error).slice(0, 90))}</span>` : ""}
      </div></td>
      <td><span class="id-link">${esc(t.id.replace(/^t_/, ""))}</span></td>
      <td class="nowrap muted">${esc(t.created_at)}</td>
      <td class="nowrap muted">${t.status === "running" ? "运行中" : dur}</td>
      <td class="nowrap">
        <button class="btn sm" data-retry="${esc(t.id)}" ${canRetry ? "" : "disabled"} title="重跑">重跑</button>
        <button class="btn sm danger" data-cancel="${esc(t.id)}" ${canCancel ? "" : "disabled"} title="取消">取消</button>
      </td>
    </tr>`;
  }).join("");

  body.querySelectorAll("[data-check]").forEach((box) => {
    box.addEventListener("change", (e) => {
      const id = e.target.dataset.check;
      if (e.target.checked) tasksState.selected.add(id);
      else tasksState.selected.delete(id);
      paintBatchBar();
      const all = $("#t-check-all");
      if (all) {
        all.checked = tasksState.items.length > 0 && tasksState.selected.size === tasksState.items.length;
        all.indeterminate = tasksState.selected.size > 0 && tasksState.selected.size < tasksState.items.length;
      }
    });
  });

  body.querySelectorAll("[data-cancel]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const id = btn.dataset.cancel;
      const ok = await confirmModal({
        title: "取消任务",
        content: `任务 <code>${esc(id)}</code> 将被取消；运行中的任务会先中断会话。`,
        okText: "取消任务",
        danger: true,
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        await api(`/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST" });
        toast("已取消", "ok");
        await refreshTasks();
      } catch (err) {
        toast(`取消失败：${err.message}`, "bad");
        btn.disabled = false;
      }
    });
  });

  const all = $("#t-check-all");
  if (all) {
    all.checked = tasksState.items.length > 0 && tasksState.selected.size === tasksState.items.length;
    all.indeterminate = tasksState.selected.size > 0 && tasksState.selected.size < tasksState.items.length;
  }
}

function paintBatchBar() {
  const slot = $("#batch-slot");
  if (!slot) return;
  const n = tasksState.selected.size;
  if (!n) { slot.innerHTML = ""; return; }
  slot.innerHTML = `<div class="batch-bar">
    <span>已选 <b>${n}</b> 项</span>
    <button class="btn sm" id="b-retry">批量重跑</button>
    <button class="btn sm danger" id="b-cancel">批量取消</button>
    <button class="btn text sm" id="b-clear">取消选择</button>
  </div>`;

  $("#b-clear").onclick = () => {
    tasksState.selected.clear();
    paintTaskRows();
    paintBatchBar();
  };
  $("#b-retry").onclick = () => batchAction("retry");
  $("#b-cancel").onclick = () => batchAction("cancel");
}

async function batchAction(kind) {
  const ids = [...tasksState.selected];
  if (!ids.length) return;
  const isRetry = kind === "retry";
  const ok = await confirmModal({
    title: isRetry ? "批量重跑" : "批量取消",
    content: `将对选中的 <b>${ids.length}</b> 条任务执行「${isRetry ? "重跑" : "取消"}」，逐条调用接口。`,
    okText: isRetry ? "重跑" : "取消任务",
    danger: !isRetry,
  });
  if (!ok) return;

  let done = 0;
  const failed = [];
  for (const id of ids) {
    try {
      await api(`/tasks/${encodeURIComponent(id)}/${kind}`, { method: "POST" });
      done += 1;
    } catch (e) {
      failed.push(`${id}: ${e.message}`);
    }
  }
  tasksState.selected.clear();
  await refreshTasks();
  if (failed.length) toast(`${done} 条成功，${failed.length} 条失败：${failed[0]}`, "bad");
  else toast(`${done} 条已${isRetry ? "重新入队" : "取消"}`, "ok");
}

// ── 任务详情 ──────────────────────────────────────────────────────────────

async function viewTask(id) {
  if (!id) { location.hash = "#/tasks"; return; }
  setPage("任务详情", id);
  const d = await api(`/tasks/${encodeURIComponent(id)}`);
  const t = d.task || {};
  const runs = d.runs || [];
  const events = d.events || [];
  const children = d.children || [];

  const canRetry = t.status !== "running";
  const canCancel = ["pending", "running", "failed"].includes(t.status);
  const payload = parseJson(t.payload, {}) || {};
  const artifacts = parseJson(t.artifacts, []) || [];

  app().innerHTML = `
    <div class="toolbar">
      <a class="btn" href="#/tasks">← 返回列表</a>
      <span class="spacer"></span>
      <button class="btn" id="k-retry" ${canRetry ? "" : "disabled"}>${icon("retry", 13)} 重跑</button>
      <button class="btn danger" id="k-cancel" ${canCancel ? "" : "disabled"}>取消任务</button>
    </div>

    <div class="card">
      <div class="card-body">
        <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:16px">
          <h2 style="font-size:18px">${esc(taskTitle(t))}</h2>
          ${tag(t.status)}
          <span class="tag">${esc(typeLabel(t.type))}</span>
          <span class="mono-sm muted">${esc(t.id)}</span>
        </div>
        <div class="desc dense">
          <div class="desc-item"><div class="desc-label">尝试次数</div><div class="desc-value">${num(t.attempts)} / ${num(t.max_attempts)}</div></div>
          <div class="desc-item"><div class="desc-label">耗时</div><div class="desc-value">${t.started_at ? durationBetween(t.started_at, t.finished_at || undefined) : "—"}</div></div>
          <div class="desc-item"><div class="desc-label">计划执行</div><div class="desc-value">${esc(t.run_at || "—")}</div></div>
          <div class="desc-item"><div class="desc-label">创建时间</div><div class="desc-value">${esc(t.created_at || "—")}</div></div>
          <div class="desc-item"><div class="desc-label">开始</div><div class="desc-value">${esc(t.started_at || "—")}</div></div>
          <div class="desc-item"><div class="desc-label">结束</div><div class="desc-value">${esc(t.finished_at || "—")}</div></div>
          <div class="desc-item"><div class="desc-label">worker</div><div class="desc-value mono-sm">${esc(t.worker || "—")}</div></div>
          <div class="desc-item"><div class="desc-label">会话</div><div class="desc-value mono-sm">${esc(t.session_id || "—")}</div></div>
          ${t.parent_id ? `<div class="desc-item"><div class="desc-label">父任务</div><div class="desc-value"><a href="#/task/${encodeURIComponent(t.parent_id)}" class="mono-sm">${esc(t.parent_id)}</a></div></div>` : ""}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="tabs" id="k-tabs">
        <button data-tab="result" class="active">结果与产物</button>
        <button data-tab="runs">执行记录 (${runs.length})</button>
        <button data-tab="events">事件流 (${events.length})</button>
        <button data-tab="children">下游任务 (${children.length})</button>
      </div>
      <div class="tab-body" id="k-tab-body"></div>
    </div>`;

  const tabs = {
    result: () => `
      ${t.error ? `<h3 style="color:var(--error);margin-bottom:8px">错误</h3><pre class="code-block">${esc(t.error)}</pre>` : ""}
      <h3 style="margin-bottom:8px">执行结果</h3>
      <pre class="code-block">${esc(t.result || "（无结果）")}</pre>
      <div class="row wrap-md" style="margin-top:16px">
        <div class="col grow">
          <h3 style="margin-bottom:8px">入参 payload</h3>
          <pre class="code-block">${esc(pretty(payload) || "{}")}</pre>
        </div>
        <div class="col grow">
          <h3 style="margin-bottom:8px">产物 artifacts</h3>
          ${artifacts.length
            ? `<ul class="artifacts">${artifacts.map((a) => `<li><span class="mono-sm">${esc(a)}</span></li>`).join("")}</ul>`
            : `<div class="muted">没有产物</div>`}
        </div>
      </div>`,
    runs: () => runs.length
      ? `<div class="table-wrap"><table>
          <thead><tr><th style="width:56px">#</th><th style="width:88px">状态</th><th>模型</th><th>开始</th><th>结束</th><th class="num">花费</th><th class="num">Token</th><th>错误</th></tr></thead>
          <tbody>${runs.map((r) => {
            const tk = parseJson(r.tokens_json, {}) || {};
            return `<tr>
              <td>${num(r.attempt)}</td>
              <td>${tag(r.status)}</td>
              <td class="mono-sm muted">${esc(r.model || "—")}</td>
              <td class="nowrap muted">${esc(r.started_at || "—")}</td>
              <td class="nowrap muted">${esc(r.finished_at || "—")}</td>
              <td class="num">${cny(r.cost_cny)}</td>
              <td class="num muted">${tokens((tk.input || 0) + (tk.output || 0))}</td>
              <td class="muted ellipsis" style="max-width:220px">${esc(String(r.error || "").slice(0, 80) || "—")}</td>
            </tr>`;
          }).join("")}</tbody></table></div>`
      : emptyState("还没有执行记录"),
    events: () => events.length
      ? `<ul class="timeline">${events.map((ev) => `
          <li class="${esc(ev.kind)}">
            <div class="t-head"><span class="t-time">${esc(ev.at)}</span><span class="t-kind">${esc(ev.kind)}</span></div>
            ${ev.message ? `<div class="t-msg">${esc(ev.message)}</div>` : ""}
          </li>`).join("")}</ul>`
      : emptyState("没有事件"),
    children: () => children.length
      ? `<div class="table-wrap"><table>
          <thead><tr><th style="width:88px">状态</th><th style="width:140px">类型</th><th>标题</th><th style="width:150px">创建</th></tr></thead>
          <tbody>${children.map((c) => `
            <tr class="clickable" data-task="${esc(c.id)}">
              <td>${tag(c.status)}</td>
              <td class="mono-sm">${esc(c.type)}</td>
              <td>${esc(taskTitle(c))}</td>
              <td class="muted nowrap">${esc(c.created_at)}</td>
            </tr>`).join("")}</tbody></table></div>`
      : emptyState("没有下游任务"),
  };

  const paintTab = (key) => { $("#k-tab-body").innerHTML = tabs[key](); };
  paintTab("result");
  $("#k-tabs").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tab]");
    if (!btn) return;
    $("#k-tabs").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    paintTab(btn.dataset.tab);
  });

  $("#k-retry").addEventListener("click", async (e) => {
    e.target.disabled = true;
    try {
      await api(`/tasks/${encodeURIComponent(t.id)}/retry`, { method: "POST" });
      toast("已重新入队", "ok");
      await viewTask(t.id);
    } catch (err) {
      toast(`重跑失败：${err.message}`, "bad");
      e.target.disabled = false;
    }
  });

  $("#k-cancel").addEventListener("click", async (e) => {
    const ok = await confirmModal({
      title: "取消任务",
      content: "运行中的任务会先中断会话，随后标记为已取消。",
      okText: "取消任务",
      danger: true,
    });
    if (!ok) return;
    e.target.disabled = true;
    try {
      await api(`/tasks/${encodeURIComponent(t.id)}/cancel`, { method: "POST" });
      toast("已取消", "ok");
      await viewTask(t.id);
    } catch (err) {
      toast(`取消失败：${err.message}`, "bad");
      e.target.disabled = false;
    }
  });

  current.refresh = () => viewTask(id);
}

// ── 缺陷（按 payload.id 聚合 analyze 任务） ───────────────────────────────

const defectState = { q: "", items: [], loaded: 0, truncated: false };

async function viewDefects() {
  setPage("缺陷", "按 TAPD 缺陷聚合分析任务：看每条缺陷最后一次分析结果和产物");
  app().innerHTML = `
    <div class="toolbar">
      <input id="d-q" class="input search" type="search" placeholder="搜索缺陷号" value="${esc(defectState.q)}">
      <span class="spacer"></span>
      <button id="d-reload" class="btn">${icon("retry", 13)} 刷新</button>
    </div>
    <div class="card">
      <div class="card-head"><h3>缺陷列表</h3><span class="hint" id="d-hint">加载中…</span></div>
      <div class="card-body flush" id="d-body">
        <div style="padding:20px"><div class="skeleton-row" style="width:60%"></div><div class="skeleton-row"></div><div class="skeleton-row" style="width:80%"></div></div>
      </div>
    </div>`;

  let debounce = null;
  $("#d-q").addEventListener("input", (e) => {
    clearTimeout(debounce);
    const v = e.target.value;
    debounce = setTimeout(() => { defectState.q = v.trim(); paintDefects(); }, 200);
  });
  $("#d-reload").addEventListener("click", () => refreshDefects());

  current.refresh = refreshDefects;
  await refreshDefects();
}

async function refreshDefects() {
  const data = await api("/tasks?type=analyze&limit=500");
  const items = data.items || [];
  const total = Number(data.total ?? items.length);

  const map = new Map();
  for (const t of items) {
    const p = parseJson(t.payload, {}) || {};
    const key = p.id === undefined || p.id === null || p.id === "" ? "(无缺陷号)" : String(p.id);
    const g = map.get(key);
    if (g) g.items.push(t);
    else map.set(key, { id: key, items: [t] });
  }

  defectState.items = [...map.values()].map((g) => {
    const latest = g.items[0];
    const artifacts = parseJson(latest.artifacts, []) || [];
    return {
      id: g.id,
      latest,
      count: g.items.length,
      doc: pickArtifact(artifacts),
      artifacts,
    };
  }).sort((a, b) => String(b.latest.created_at).localeCompare(String(a.latest.created_at)));

  defectState.total = total;
  defectState.truncated = total > items.length;
  paintDefects();
  markUpdated();
}

/** 产物里挑一条最像「文档」的：优先原因分析文档，其次任意 md，最后排除 .obsidian */
function pickArtifact(artifacts) {
  if (!Array.isArray(artifacts) || !artifacts.length) return "";
  const md = artifacts.filter((a) => /\.md$/i.test(String(a)));
  return md.find((a) => /原因分析文档\.md$/i.test(a))
    || md.find((a) => !String(a).includes(".obsidian"))
    || md[0]
    || artifacts.find((a) => !String(a).includes(".obsidian"))
    || artifacts[0]
    || "";
}

function paintDefects() {
  const q = defectState.q.toLowerCase();
  const rows = q
    ? defectState.items.filter((d) => d.id.toLowerCase().includes(q))
    : defectState.items;

  $("#d-hint").textContent = `覆盖 ${defectState.items.length} 条缺陷`
    + (defectState.truncated ? `（analyze 任务共 ${defectState.total} 条，这里只取最近 500 条）` : "");

  const body = $("#d-body");
  if (!rows.length) {
    body.innerHTML = emptyState(q ? `没有匹配「${defectState.q}」的缺陷` : "还没有 analyze 任务");
    return;
  }

  body.innerHTML = `<div class="table-wrap"><table>
    <thead><tr>
      <th style="width:96px">缺陷号</th>
      <th style="width:100px">最近状态</th>
      <th style="width:100px" class="num">分析次数</th>
      <th style="width:150px">最近分析</th>
      <th>产物</th>
      <th style="width:150px">操作</th>
    </tr></thead>
    <tbody>${rows.slice(0, 200).map((d) => `
      <tr class="clickable" data-task="${esc(d.latest.id)}">
        <td><span class="mono-sm" style="font-weight:500" title="${esc(d.id)}">${esc(shortDefectId(d.id))}</span></td>
        <td>${tag(d.latest.status)}</td>
        <td class="num muted">${d.count}</td>
        <td class="muted nowrap">${esc(d.latest.created_at)}</td>
        <td>
          ${d.doc
            ? `<span class="mono-sm ellipsis" title="${esc(d.artifacts.join("\n"))}" style="max-width:420px">${esc(d.doc)}</span>`
            : `<span class="muted">—</span>`}
        </td>
        <td class="nowrap">
          <button class="btn sm" data-retry="${esc(d.latest.id)}" ${d.latest.status === "running" ? "disabled" : ""}>重跑</button>
          <a class="btn text sm" href="#/task/${encodeURIComponent(d.latest.id)}">详情</a>
        </td>
      </tr>`).join("")}</tbody>
  </table></div>`;
}

// ── 排程：产任务 / 提醒 / 即将执行 ────────────────────────────────────────

async function viewSchedule() {
  setPage("排程", "手动产任务、登记提醒，并查看即将到点的事项");
  const types = await loadTypes().catch(() => []);
  const enabled = types.filter((t) => t.enabled);

  app().innerHTML = `
    <div class="row wrap-md">
      <div class="col grow">
        <div class="card">
          <div class="card-head"><h3>产任务</h3><span class="hint">等价 POST /tasks</span></div>
          <div class="card-body">
            <div class="form-grid">
              <label class="field"><span class="field-label">类型 <em>*</em></span>
                <select id="p-type" class="select">${enabled.map((t) => `<option value="${esc(t.name)}">${esc(t.label || t.name)}</option>`).join("")}</select>
              </label>
              <label class="field"><span class="field-label">标题</span>
                <input id="p-title" class="input" placeholder="可选，列表里展示">
              </label>
              <div class="full" id="p-type-meta"></div>
              <div class="full" id="p-payload-box"></div>
              <label class="field"><span class="field-label">优先级（越大越先）</span>
                <input id="p-priority" class="input" type="number" value="0" step="1">
              </label>
              <div class="field"><span class="field-label">执行时间</span>
                ${datetimeField({ id: "p-runat", allowEmpty: true, emptyText: "立刻执行" })}
              </div>
              <label class="field"><span class="field-label">幂等键模板（一般不用填）</span>
                <input id="p-dedupe" class="input" placeholder="留空用类型默认值">
              </label>
              <label class="field"><span class="field-label">父任务 ID（一般不用填）</span>
                <input id="p-parent" class="input" placeholder="下游任务才需要">
              </label>
              <div class="full" style="display:flex;gap:8px;align-items:center">
                <button id="p-queue" class="btn primary">加入队列</button>
                <button id="p-run" class="btn">立刻直跑</button>
              </div>
            </div>
            <div id="p-result" style="margin-top:12px"></div>
          </div>
        </div>
      </div>

      <div class="col grow">
        <div class="card">
          <div class="card-head"><h3>登记提醒</h3><span class="hint">到点推通知</span></div>
          <div class="card-body">
            <div class="form-grid">
              <label class="field full"><span class="field-label">内容 <em>*</em></span>
                <input id="r-text" class="input" placeholder="要提醒自己的事">
              </label>
              <div class="field full"><span class="field-label">时间 <em>*</em></span>
                ${datetimeField({ id: "r-at", value: nextHourInput() })}
              </div>
              <label class="field"><span class="field-label">宽限（分钟，超过就不发）</span>
                <input id="r-grace" class="input" type="number" value="120" min="0" step="1">
              </label>
              <div class="full">
                <button id="r-submit" class="btn primary">登记提醒</button>
              </div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h3>即将执行</h3><span class="hint">排队中 · 按计划时间</span></div>
          <div class="card-body flush" id="s-upcoming"><div class="skeleton-row" style="margin:16px"></div></div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h3>最近提醒</h3><span class="hint">最近 10 条</span></div>
      <div class="card-body flush" id="s-reminds"><div class="skeleton-row" style="margin:16px"></div></div>
    </div>`;

  const paintType = () => {
    const t = enabled.find((x) => x.name === $("#p-type").value);
    if (!t) return;
    const follow = (t.followUps || []).map((f) => typeLabel(f)).join("、");
    $("#p-type-meta").innerHTML = `
      <div class="type-meta">
        <div class="type-desc">${esc(t.description || t.label || t.name)}</div>
        <div class="type-chips">
          <span class="tag">${t.executor === "agent" ? "会话任务" : "程序任务"}</span>
          <span class="tag">超时 ${num(t.timeoutSeconds)} 秒</span>
          ${t.dedupe ? `<span class="tag">幂等键 ${esc(t.dedupe)}</span>` : ""}
          ${follow ? `<span class="tag">成功后自动产出 ${esc(follow)}</span>` : ""}
        </div>
        ${t.payloadHint ? `<div class="type-hint">${esc(t.payloadHint)}</div>` : ""}
      </div>`;

    const box = $("#p-payload-box");
    if (t.payloadFields?.length) {
      box.innerHTML = `<div class="payload-grid">${t.payloadFields.map((f) => `
        <label class="field">
          <span class="field-label">${esc(f.label)}${f.required ? " <em>*</em>" : ""}</span>
          <input class="input" data-pf="${esc(f.name)}" ${f.required ? 'data-required="1"' : ""}
                 placeholder="${esc(f.placeholder || "")}" spellcheck="false">
          <span class="field-hint">对应 payload.${esc(f.name)}</span>
        </label>`).join("")}</div>`;
    } else {
      box.innerHTML = `<label class="field">
        <span class="field-label">附加入参（JSON，不需要就留空）</span>
        <textarea id="p-payload" class="input" spellcheck="false" placeholder="{}"></textarea>
        <span class="field-hint">这个类型没有必填入参；有额外参数时再写 JSON</span>
      </label>`;
    }
  };

  const collectPayload = (t) => {
    if (t.payloadFields?.length) {
      const payload = {};
      const inputs = [...document.querySelectorAll("[data-pf]")];
      for (const f of t.payloadFields) {
        const v = (inputs.find((x) => x.dataset.pf === f.name)?.value || "").trim();
        if (!v) {
          if (f.required) throw new Error(`请填写「${f.label}」`);
          continue;
        }
        payload[f.name] = v;
      }
      return payload;
    }
    const raw = ($("#p-payload")?.value || "").trim() || "{}";
    let payload;
    try { payload = JSON.parse(raw); } catch { throw new Error("附加入参不是合法 JSON"); }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("附加入参必须是 JSON 对象");
    return payload;
  };

  $("#p-type").addEventListener("change", paintType);
  paintType();
  paintDtHint("p-runat");
  paintDtHint("r-at");

  const collect = () => {
    const t = enabled.find((x) => x.name === $("#p-type").value);
    if (!t) throw new Error("先选一个任务类型");
    const body = { type: t.name, payload: collectPayload(t) };
    const title = $("#p-title").value.trim();
    if (title) body.title = title;
    const priority = Number($("#p-priority").value);
    if (Number.isFinite(priority) && priority !== 0) body.priority = priority;
    const runAt = fromLocalInput($("#p-runat").value);
    if (runAt) body.runAt = runAt;
    const dedupe = $("#p-dedupe").value.trim();
    if (dedupe) body.dedupe = dedupe;
    const parentId = $("#p-parent").value.trim();
    if (parentId) body.parentId = parentId;
    return body;
  };

  $("#p-queue").addEventListener("click", async (e) => {
    e.target.disabled = true;
    try {
      const r = await api("/tasks", { method: "POST", body: collect() });
      $("#p-result").innerHTML = `<div class="batch-bar" style="border:1px solid var(--primary-border);border-radius:6px">
        ${icon("check", 14)} ${r.deduped ? "命中幂等键，返回已有任务" : "已入队"}
        <a href="#/task/${encodeURIComponent(r.id)}">${esc(r.id)}</a>
        <span class="muted">计划 ${esc(r.runAt)}</span>
      </div>`;
      toast(r.deduped ? "命中幂等键" : "已入队", "ok");
      await refreshUpcoming();
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      e.target.disabled = false;
    }
  });

  $("#p-run").addEventListener("click", async (e) => {
    e.target.disabled = true;
    try {
      const body = collect();
      const type = body.type;
      delete body.type;
      delete body.runAt;
      const r = await api(`/run/${encodeURIComponent(type)}`, { method: "POST", body });
      $("#p-result").innerHTML = `<div class="batch-bar" style="border:1px solid var(--primary-border);border-radius:6px">
        ${icon("check", 14)} ${r.status === "accepted" ? "已拉起直跑 worker" : "已受理"}
        <a href="#/task/${encodeURIComponent(r.taskId)}">${esc(r.taskId)}</a>
        ${r.deduped ? '<span class="muted">同键任务已在跑，未重复执行</span>' : ""}
      </div>`;
      toast("已提交直跑", "ok");
      await refreshUpcoming();
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      e.target.disabled = false;
    }
  });

  $("#r-submit").addEventListener("click", async (e) => {
    e.target.disabled = true;
    try {
      const body = {
        at: fromLocalInput($("#r-at").value),
        text: $("#r-text").value.trim(),
        graceMinutes: Number($("#r-grace").value) || 0,
      };
      if (!body.at || !body.text) throw new Error("时间和内容都不能为空");
      const r = await api("/remind", { method: "POST", body });
      toast(r.deduped ? "同内容同时间已登记过" : `已登记 ${r.at}`, "ok");
      $("#r-text").value = "";
      await refreshScheduleLists();
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      e.target.disabled = false;
    }
  });

  current.refresh = refreshScheduleLists;
  await refreshScheduleLists();
}

async function refreshScheduleLists() {
  await Promise.all([refreshUpcoming(), refreshReminds()]);
  markUpdated();
}

async function refreshUpcoming() {
  const data = await api("/tasks?status=pending&limit=100");
  const now = Date.now();
  const upcoming = (data.items || [])
    .filter((t) => t.run_at && toDate(t.run_at).getTime() > now)
    .sort((a, b) => String(a.run_at).localeCompare(String(b.run_at)))
    .slice(0, 8);

  const node = $("#s-upcoming");
  if (!node) return;
  node.innerHTML = upcoming.length
    ? `<div class="table-wrap"><table><tbody>${upcoming.map((t) => `
        <tr class="clickable" data-task="${esc(t.id)}">
          <td style="width:132px" class="nowrap">
            <div class="title-cell">
              <span class="title-main" style="font-variant-numeric:tabular-nums">${esc(t.run_at)}</span>
              <span class="title-sub">${esc(relTime(t.run_at))}</span>
            </div>
          </td>
          <td><span class="tag">${esc(typeLabel(t.type))}</span></td>
          <td class="ellipsis">${esc(taskTitle(t))}</td>
        </tr>`).join("")}</tbody></table></div>`
    : emptyState("没有排在未来执行的任务");
}

async function refreshReminds() {
  const data = await api("/tasks?type=remind&limit=10");
  const items = data.items || [];
  const node = $("#s-reminds");
  if (!node) return;
  node.innerHTML = items.length
    ? `<div class="table-wrap"><table>
        <thead><tr><th style="width:100px">状态</th><th style="width:150px">时间</th><th>内容</th><th style="width:132px">任务 ID</th></tr></thead>
        <tbody>${items.map((t) => {
          const p = parseJson(t.payload, {}) || {};
          return `<tr class="clickable" data-task="${esc(t.id)}">
            <td>${tag(t.status)}</td>
            <td class="nowrap"><span style="font-variant-numeric:tabular-nums">${esc(t.run_at)}</span> <span class="muted">${esc(relTime(t.run_at))}</span></td>
            <td class="ellipsis">${esc(p.text || t.title || "—")}</td>
            <td><span class="id-link">${esc(t.id.replace(/^t_/, ""))}</span></td>
          </tr>`;
        }).join("")}</tbody></table></div>`
    : emptyState("还没有登记过提醒", "calendar");
}

// ── 成本 ──────────────────────────────────────────────────────────────────

async function viewCost() {
  setPage("成本", "按天看花费与执行量，定位最贵的任务类型");
  app().innerHTML = `
    <div class="toolbar">
      <div class="segmented" id="c-range">
        ${[7, 14, 30].map((d) => `<button data-days="${d}" class="${costState.days === d ? "active" : ""}">近 ${d} 天</button>`).join("")}
      </div>
      <span class="spacer"></span>
      <span class="muted" id="c-window"></span>
    </div>
    <div class="stats" id="c-stats"></div>
    <div class="card">
      <div class="card-head"><h3>每日花费</h3><span class="hint">按 task_runs.finished_at 落天</span></div>
      <div class="card-body" id="c-chart"></div>
    </div>
    <div class="row wrap-md">
      <div class="col grow">
        <div class="card">
          <div class="card-head"><h3>今日类型花费</h3><span class="hint">Top 5</span></div>
          <div class="card-body" id="c-types"></div>
        </div>
      </div>
      <div class="col grow">
        <div class="card">
          <div class="card-head"><h3>今日失败</h3><span class="hint">终态失败</span></div>
          <div class="card-body flush" id="c-failed"></div>
        </div>
      </div>
    </div>`;

  $("#c-range").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-days]");
    if (!btn) return;
    costState.days = Number(btn.dataset.days);
    $("#c-range").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    refreshCost();
  });

  current.refresh = refreshCost;
  await refreshCost();
}

async function refreshCost() {
  const days = costState.days;
  const [series, stats] = await Promise.all([
    api(`/stats/series?days=${days}`),
    api("/stats"),
  ]);
  await loadTypes().catch(() => null);

  const items = series.items || [];
  const sum = (fn) => items.reduce((acc, it) => acc + Number(fn(it) || 0), 0);
  const totalCny = sum((i) => i.cny);
  const totalRuns = sum((i) => i.runs);
  const runsDone = sum((i) => i.runsDone);
  const runsFailed = sum((i) => i.runsFailed);
  const runsOther = Math.max(0, totalRuns - runsDone - runsFailed);
  const successRate = totalRuns ? ((runsDone / totalRuns) * 100).toFixed(1).replace(/\.0$/, "") : "0";

  $("#c-window").textContent = `${series.window?.from?.slice(0, 10) || ""} 至 ${series.window?.to?.slice(0, 10) || ""}`;

  $("#c-stats").innerHTML = [
    statCard({
      label: `近 ${days} 天花费`, value: cny(totalCny), tone: "accent",
      hint: `<span>平均每天 ${cny(totalCny / Math.max(days, 1))}</span>`,
    }),
    statCard({
      label: "执行次数", value: num(totalRuns),
      hint: `<span>平均每次 ${cny(totalRuns ? totalCny / totalRuns : 0)}</span>`,
    }),
    statCard({
      label: "成功执行", value: num(runsDone), tone: "good",
      hint: `<span>成功率 ${successRate}%</span>`,
    }),
    statCard({
      label: "失败执行", value: num(runsFailed), tone: runsFailed > 0 ? "bad" : "",
      hint: `<span>${runsOther > 0 ? `另有限流/中断 <b>${num(runsOther)}</b> 次` : `今日终态失败任务 <b>${num(stats.tasks?.failedFinal)}</b>`}</span>`,
    }),
  ].join("");

  $("#c-chart").innerHTML = items.length
    ? lineChart(items, (i) => Number(i.cny) || 0, (v) => `¥${Number(v).toFixed(2)}`)
    : emptyState("这个区间没有花费");

  const top = stats.topTypes || [];
  $("#c-types").innerHTML = barList(
    top.map((x) => ({ label: typeLabel(x.type), value: x.usd, text: `${usd(x.usd)} · ${num(x.runs)} 次` })),
  );

  const failed = stats.failed || [];
  $("#c-failed").innerHTML = failed.length
    ? `<div class="table-wrap"><table><tbody>${failed.slice(0, 6).map((f) => `
        <tr class="clickable" data-task="${esc(f.id)}">
          <td style="width:44px">${tag("failed")}</td>
          <td>
            <div class="title-cell">
              <span class="title-main ellipsis">${esc(taskTitle(f))}</span>
              <span class="title-sub ellipsis">${esc(String(f.error || "").slice(0, 90))}</span>
            </div>
          </td>
        </tr>`).join("")}</tbody></table></div>`
    : emptyState("今日没有终态失败", "check");

  markUpdated();
}

// ── 诊断 ──────────────────────────────────────────────────────────────────

async function viewSystem() {
  setPage("诊断", "服务健康、类型注册与连接信息");
  app().innerHTML = `
    <div class="card">
      <div class="card-head"><h3>体检</h3><span class="hint" id="y-hint">加载中…</span></div>
      <div class="card-body" id="y-checks"><div class="skeleton-row"></div><div class="skeleton-row" style="width:70%"></div></div>
    </div>
    <div class="row wrap-md">
      <div class="col grow">
        <div class="card">
          <div class="card-head"><h3>连接信息</h3></div>
          <div class="card-body" id="y-conn"></div>
        </div>
      </div>
      <div class="col grow">
        <div class="card">
          <div class="card-head"><h3>队列快照</h3><span class="hint">全量</span></div>
          <div class="card-body" id="y-queue"></div>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h3>任务类型</h3><span class="hint" id="y-type-hint"></span></div>
      <div class="card-body flush" id="y-types"><div class="skeleton-row" style="margin:16px"></div></div>
    </div>`;

  current.refresh = refreshSystem;
  await refreshSystem();
}

async function refreshSystem() {
  const [doctor, health, types] = await Promise.all([
    api("/doctor").catch(() => ({ checks: [] })),
    api("/health"),
    loadTypes(),
  ]);

  const checks = doctor.checks || [];
  const bad = checks.filter((c) => c.level !== "ok").length;
  $("#y-hint").textContent = bad === 0 ? "全部通过" : `${bad} 项需要关注`;

  $("#y-checks").innerHTML = checks.length
    ? `<div class="check-list">${checks.map((c) => `
        <div class="check-item">
          <span class="tag ${c.level === "ok" ? "done" : c.level === "warn" ? "warn" : "failed"}">
            ${esc(c.level === "ok" ? "正常" : c.level === "warn" ? "提醒" : "异常")}
          </span>
          <div>
            <div class="check-title">${esc(c.title)}</div>
            <div class="check-detail">${esc(c.detail)}</div>
            ${c.hint ? `<div class="check-hint">${esc(c.hint)}</div>` : ""}
          </div>
        </div>`).join("")}</div>`
    : emptyState("没有拿到体检结果");

  const q = health.queue || {};
  const consumer = health.consumer || {};
  const base = location.origin;

  $("#y-conn").innerHTML = `
    <div class="desc">
      <div class="desc-item"><div class="desc-label">服务地址</div><div class="desc-value mono-sm">${esc(base)}</div></div>
      <div class="desc-item"><div class="desc-label">已运行</div><div class="desc-value">${uptimeLabel(health.uptimeSeconds)}</div></div>
      <div class="desc-item"><div class="desc-label">消费者</div><div class="desc-value">${consumer.alive
        ? `<span class="tag done">运行中</span> pid ${num(consumer.pid)}`
        : `<span class="tag failed">未运行</span>`}</div></div>
      <div class="desc-item"><div class="desc-label">心跳</div><div class="desc-value">${consumer.at ? `${esc(consumer.at)} · ${esc(relTime(consumer.at))}` : "—"}</div></div>
      <div class="desc-item"><div class="desc-label">轮询间隔</div><div class="desc-value">${num(consumer.pollSeconds)} 秒</div></div>
      <div class="desc-item"><div class="desc-label">认证</div><div class="desc-value"><span class="tag done">已连接</span></div></div>
    </div>`;

  const queueItems = STATUS_ORDER
    .filter((s) => Number(q[s] || 0) > 0)
    .map((s) => ({ label: STATUS_TEXT[s], value: q[s], text: `${num(q[s])} 条` }));
  $("#y-queue").innerHTML = queueItems.length ? barList(queueItems) : emptyState("队列为空");

  $("#y-type-hint").textContent = `${types.length} 个已注册`;
  $("#y-types").innerHTML = `<div class="table-wrap"><table>
    <thead><tr><th style="width:160px">类型</th><th style="width:100px">执行器</th><th style="width:90px">分组</th><th style="width:90px">状态</th><th class="num" style="width:90px">超时</th><th>幂等键</th><th>下游</th></tr></thead>
    <tbody>${types.map((t) => `
      <tr>
        <td><div class="title-cell">
          <span class="title-main">${esc(t.label || t.name)}</span>
          <span class="title-sub mono-sm">${esc(t.name)}</span>
        </div></td>
        <td class="muted">${esc(t.executor)}</td>
        <td class="muted">${esc(t.group)}</td>
        <td>${t.enabled ? '<span class="tag done">启用</span>' : '<span class="tag cancelled">停用</span>'}</td>
        <td class="num">${num(t.timeoutSeconds)}s</td>
        <td class="mono-sm muted ellipsis" style="max-width:260px">${esc(t.dedupe || "—")}</td>
        <td class="mono-sm muted">${esc((t.followUps || []).join(", ") || "—")}</td>
      </tr>`).join("")}</tbody>
  </table></div>`;

  await refreshNavHealth();
  markUpdated();
}

// ── 对话（opencode 官方 UI） ───────────────────────────────────────────────

/**
 * 直接嵌入 opencode 自带的 Web UI：流式、工具调用、diff、权限确认、模型切换都由官方维护。
 * 认证链路：
 *   iframe src=/chat/open（带我们的会话 cookie）
 *     → 302 → http://host:<uiPort>/?k=<token>
 *     → 反代校验 k、下发 cookie，跳回 /
 *     → 之后同源请求由反代注入 Basic 转发给 opencode serve
 */
async function viewChat() {
  setPage("对话", "opencode 官方界面 · 会话在仓库目录里执行");
  app().innerHTML = `
    <div class="chat-frame-wrap">
      <div class="chat-frame-bar">
        <span class="chat-hint">opencode 官方界面</span>
        <span style="flex:1"></span>
        <a class="btn sm" href="/chat/open" target="_blank" rel="noopener">新标签打开</a>
      </div>
      <iframe class="chat-frame" id="chat-frame" src="/chat/open" title="opencode"></iframe>
    </div>`;
  // 预热执行引擎：冷启动时反代会返回「自动重试」页，这里顺手把 opencode 拉起来
  api("/chat/sessions?limit=1").catch(() => {});
  // 官方界面自己管刷新；这里不能注册 refresh，否则全局 10s 定时器会重载 iframe
  current.refresh = null;
}

// ── 顶部状态灯（导航上的「任务」小圆点） ──────────────────────────────────

async function refreshNavHealth() {
  try {
    const health = await api("/health");
    const q = health.queue || {};
    const pending = Number(q.pending || 0);
    const link = document.querySelector('[data-nav="tasks"]');
    if (!link) return;
    const old = link.querySelector(".badge-count");
    if (old) old.remove();
    if (pending > 0) {
      const badge = document.createElement("span");
      badge.className = "badge-count";
      badge.textContent = String(pending);
      badge.title = `${pending} 条排队中`;
      link.appendChild(badge);
    }
  } catch { /* 状态灯失败不影响主流程 */ }
}

// ── 自动刷新 ──────────────────────────────────────────────────────────────

function startTimer() {
  clearInterval(timer);
  timer = setInterval(() => {
    if (!live || document.hidden) return;
    if (!current.refresh) return;
    Promise.resolve(current.refresh()).catch(() => { /* 下一轮再试 */ });
  }, REFRESH_MS);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && current.refresh) {
    Promise.resolve(current.refresh()).catch(() => {});
  }
});

// ── 启动 ──────────────────────────────────────────────────────────────────

applyTheme(localStorage.getItem(THEME_KEY) || "light");
applyLive(live);
renderNav();
$("#btn-reload").innerHTML = icon("retry");
startTimer();
render();

window.pipeagent = { api, state: { tasksState, costState, defectState } };
