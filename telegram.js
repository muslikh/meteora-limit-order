// Telegram bot: polling + menu tombol (tanpa dependency).
import fs from "fs";
import { config, MIN_MCAP_FLOOR, activeQuote, activeAmount } from "./config.js";
import { log } from "./logger.js";
import { getOverview, runScreeningCycle, runManagementCycle, deployForPool, orderSnapshot, binWeights, closeOrderManual, setOrderTPSL } from "./engine.js";
import { preflight, armLive, disarmLive, halt, getGuard, liveExposure } from "./tools/liveguard.js";
import { activeOrders, closedOrders } from "./state.js";
import { closePosition } from "./tools/dlmm.js";
import { normalizeTimeframe } from "./tools/indicators.js";

const TOKEN = () => process.env.TELEGRAM_BOT_TOKEN;
const API = () => `https://api.telegram.org/bot${TOKEN()}`;
const ALLOWED = () => (process.env.TELEGRAM_ALLOWED_USER_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
const CHAT = () => process.env.TELEGRAM_CHAT_ID || null;

let offset = 0;
const OFFSET_FILE = "./.tg-offset";
try { offset = Number(fs.readFileSync(OFFSET_FILE, "utf8").trim()) || 0; } catch {}
function saveOffset(v) { try { fs.writeFileSync(OFFSET_FILE, String(v)); } catch {} }

async function tg(method, payload) {
  const res = await fetch(`${API()}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`telegram ${method}: ${data.description || res.status}`);
  return data.result;
}

/**
 * Kirim ATAU edit pesan yang sama. Refresh tidak boleh menumpuk pesan baru —
 * kalau msgId ada, edit pesan itu (sama seperti menu config).
 */
export async function editOrSend(chatId, msgId, text, keyboard = null) {
  const markup = keyboard ? { inline_keyboard: keyboard } : undefined;
  if (chatId && msgId) {
    try {
      await tg("editMessageText", { chat_id: chatId, message_id: msgId, text, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: markup });
      return true;
    } catch (e) {
      // pesan lama tidak bisa diedit (mis. terlalu tua / isi sama) → kirim baru
      if (!/message is not modified/i.test(String(e.message))) {
        try { return await sendMessage(text, keyboard); } catch {}
      } else return true;
    }
  }
  return sendMessage(text, keyboard);
}

export async function sendMessage(text, keyboard = null) {
  const chatId = CHAT();
  if (!chatId) return null;
  const payload = { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true };
  if (keyboard) payload.reply_markup = { inline_keyboard: keyboard };
  try { return await tg("sendMessage", payload); } catch (e) { log("tg_error", e.message); return null; }
}

function btn(label, data) { return { text: label, callback_data: data }; }
const STRAT_LABEL = { bid_ask: "Bid-Ask", spot: "Spot", curve: "Curve" };
const stratName = (v) => STRAT_LABEL[v] || String(v || "?");
function toggle(key, label) { return btn(`${label}: ${config[key.section][key.field] ? "on" : "off"}`, `cfg:toggle:${key.name}`); }

// ── peta key → lokasi di config ─────────────────────────────────────────────
const KEYS = {
  supertrendTimeframe: ["supertrend", "timeframe"],
  supertrendSpreadPct: ["supertrend", "spreadPct"],
  supertrendDirection: ["supertrend", "direction"],
  supertrendMinDistancePct: ["supertrend", "minDistancePct"],
  supertrendClosedCandleOnly: ["supertrend", "closedCandleOnly"],
  supertrendUntouchedCandles: ["supertrend", "untouchedCandles"],
  supertrendTouchTolerancePct: ["supertrend", "touchTolerancePct"],
  minMcap: ["screening", "minMcap"],
  maxMcap: ["screening", "maxMcap"],
  minTvl: ["screening", "minTvl"],
  maxTvl: ["screening", "maxTvl"],
  minVolume: ["screening", "minVolume"],
  minHolders: ["screening", "minHolders"],
  minTokenAgeHours: ["screening", "minTokenAgeHours"],
  maxTokenAgeHours: ["screening", "maxTokenAgeHours"],
  enrichLimit: ["screening", "enrichLimit"],
  baseAsset: ["wallet", "baseAsset"],
  orderAmountSol: ["order", "amountSol"],
  orderAmountUsdc: ["order", "amountUsdc"],
  minBins: ["order", "minBins"],
  maxBins: ["order", "maxBins"],
  maxOrders: ["order", "maxOrders"],
  orderCooldownMinutes: ["order", "cooldownMinutes"],
  orderStrategy: ["order", "strategyType"],
  orderMode: ["order", "mode"],
  dryRun: ["ui", "dryRun"],
  takeProfitPct: ["exit", "takeProfitPct"],
  stopLossPct: ["exit", "stopLossPct"],
  trailingEnabled: ["exit", "trailingEnabled"],
  trailingTriggerPct: ["exit", "trailingTriggerPct"],
  trailingDropPct: ["exit", "trailingDropPct"],
  autoSwap: ["exit", "autoSwap"],
  autoClaim: ["exit", "autoClaim"],
  autoDeploy: ["schedule", "autoDeploy"],
  autoTradingEnabled: ["schedule", "autoTradingEnabled"],
  screeningIntervalMin: ["schedule", "screeningIntervalMin"],
  managementIntervalMin: ["schedule", "managementIntervalMin"],
  gasReserve: ["risk", "gasReserve"],
  maxDeployTotal: ["risk", "maxDeployTotal"],
  orderSlippagePct: ["order", "slippagePct"],
};

function getVal(name) {
  const [s, f] = KEYS[name] || [];
  return s ? config[s][f] : undefined;
}
// Batas bawah per key (lewat menu TIDAK boleh di bawah ini)
const MIN_VALUES = {
  minMcap: MIN_MCAP_FLOOR,   // 1 juta
  minTvl: 1000,
  minVolume: 0,
  minBins: 1,
  maxOrders: 1,
};
const MAX_VALUES = { stopLossPct: 0 };

function setVal(name, value) {
  const [s, f] = KEYS[name] || [];
  if (!s) return false;
  // clamp ke batas aman — user input lewat chat tidak bisa menembus lantai
  if (value != null && Number.isFinite(Number(value))) {
    const min = MIN_VALUES[name];
    const max = MAX_VALUES[name];
    if (min != null) value = Math.max(min, Number(value));
    if (max != null) value = Math.min(max, Number(value));
  }
  config[s][f] = value;
  persist();
  return true;
}

const USER_CONFIG_PATH = "./user-config.json";
function persist() {
  try {
    const cur = fs.existsSync(USER_CONFIG_PATH) ? JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8")) : {};
    for (const [name, [s, f]] of Object.entries(KEYS)) cur[name] = config[s][f];
    cur._lastChange = new Date().toISOString();
    fs.writeFileSync(USER_CONFIG_PATH, JSON.stringify(cur, null, 2));
  } catch (e) { log("config_warn", `gagal persist: ${e.message}`); }
}

function fmt(v) {
  if (Array.isArray(v)) return v.join(",");
  if (typeof v === "boolean") return v ? "on" : "off";
  return String(v);
}

function inputBtn(name, label, digits = 0) {
  const v = getVal(name);
  const shown = v == null ? "off" : Number.isFinite(Number(v)) ? String(parseFloat(Number(v).toFixed(digits))) : String(v);
  return btn(`${label}: ${shown} ✏`, `cfg:input:${name}`);
}

function renderMenu(page = "main") {
  const rows = [];
  if (page === "main") {
    rows.push([btn("🎯 Limit Order", "cfg:page:screening"), btn("⚙️ Indikator", "cfg:page:indicators")]);
    rows.push([btn("💰 Order", "cfg:page:order"), btn("🎚️ Exit (TP/SL)", "cfg:page:exit")]);
    rows.push([btn("⏱️ Schedule", "cfg:page:schedule")]);
    rows.push([btn("🔎 Screen sekarang", "act:screen"), btn("📂 Orders", "act:orders")]);
    rows.push([btn("🛡️ Status", "act:status"), btn("🛠️ Manage posisi", "act:manageList")]);
    rows.push([btn("📉 Cek TP/SL", "act:manage"), btn("📂 Orders", "act:orders")]);
    rows.push([btn(config.ui.dryRun ? "🔴 LIVE: NYALA (aktifkan)" : "🟢 LIVE: ON (matikan)", "act:toggleLive")]);
  } else if (page === "screening") {
    rows.push([inputBtn("minMcap", "Min MCap $ (≥1M)"), inputBtn("maxMcap", "Max MCap $")]);
    rows.push([inputBtn("minTvl", "Min TVL $"), inputBtn("maxTvl", "Max TVL $")]);
    rows.push([inputBtn("minVolume", "Min Volume $")]);
    rows.push([inputBtn("minHolders", "Min Holders"), inputBtn("minTokenAgeHours", "Min Age (h)")]);
    rows.push([inputBtn("maxTokenAgeHours", "Max Age (h)"), inputBtn("enrichLimit", "Screening limit")]);
rows.push([btn(`Quote pair: ${(config.screening.quoteAssets || []).join("/")}`, "cfg:toggleQuoteAssets")]);
    rows.push([btn("⬅️ Main", "cfg:page:main"), btn("🔄 Refresh", "cfg:page:screening")]);
  } else if (page === "indicators") {
    rows.push([
      btn(`${normalizeTimeframe(config.supertrend.timeframe) === "5_MINUTE" ? "✅ " : ""}5m`, "cfg:set:supertrendTimeframe:5_MINUTE"),
      btn(`${normalizeTimeframe(config.supertrend.timeframe) === "15_MINUTE" ? "✅ " : ""}15m`, "cfg:set:supertrendTimeframe:15_MINUTE"),
      btn(`${normalizeTimeframe(config.supertrend.timeframe) === "1_HOUR" ? "✅ " : ""}1h`, "cfg:set:supertrendTimeframe:1_HOUR"),
      btn(`${normalizeTimeframe(config.supertrend.timeframe) === "4_HOUR" ? "✅ " : ""}4h`, "cfg:set:supertrendTimeframe:4_HOUR"),
    ]);
    rows.push([inputBtn("supertrendSpreadPct", "Range atas (% di atas ST)", 2)]);
    rows.push([btn(`Arah ST: ${config.supertrend.direction}`, "cfg:toggleVal:supertrendDirection:bullish:any")]);
    rows.push([inputBtn("supertrendMinDistancePct", "Min jarak ke ST (%)", 2)]);
    rows.push([btn(`Candle close-only: ${config.supertrend.closedCandleOnly ? "on" : "off"}`, "cfg:toggle:supertrendClosedCandleOnly")]);
    rows.push([inputBtn("supertrendUntouchedCandles", "Belum sentuh ST (N candle)", 0)]);
    rows.push([inputBtn("supertrendTouchTolerancePct", "Toleransi sentuh (%)", 2)]);
    rows.push([btn("⬅️ Main", "cfg:page:main"), btn("🔄 Refresh", "cfg:page:indicators")]);
  } else if (page === "order") {
    rows.push([
      btn(`${activeQuote() === "SOL" ? "✅ " : ""}SOL`, "cfg:set:baseAsset:SOL"),
      btn(`${activeQuote() === "USDC" ? "✅ " : ""}USDC`, "cfg:set:baseAsset:USDC"),
    ]);
    rows.push([
      activeQuote() === "USDC"
        ? inputBtn("orderAmountUsdc", "Modal (USDC)", 2)
        : inputBtn("orderAmountSol", "Modal (SOL)", 3),
      inputBtn("maxOrders", "Max posisi"),
    ]);
    rows.push([inputBtn("minBins", "Min bins"), inputBtn("maxBins", "Max bins")]);
    rows.push([inputBtn("orderCooldownMinutes", "Cooldown (m)"), btn(`Cooldown: ${Number(config.order.cooldownMinutes || 0) > 0 ? "on" : "off"}`, "cfg:toggleCooldown")]);
    rows.push([
      btn(`${config.order.strategyType === "bid_ask" ? "✅ " : ""}Bid-Ask`, "cfg:set:orderStrategy:bid_ask"),
      btn(`${config.order.strategyType === "spot" ? "✅ " : ""}Spot`, "cfg:set:orderStrategy:spot"),
      btn(`${config.order.strategyType === "curve" ? "✅ " : ""}Curve`, "cfg:set:orderStrategy:curve"),
    ]);
    rows.push([btn(`📊 Lihat distribusi bin (${config.order.strategyType})`, "act:strategy")]);
    rows.push([
      btn(`${config.order.mode === "native" ? "✅ " : ""}Native LO`, "cfg:set:orderMode:native"),
      btn(`${config.order.mode === "lp" ? "✅ " : ""}LP emulasi`, "cfg:set:orderMode:lp"),
    ]);
    rows.push([inputBtn("orderSlippagePct", "Slippage %", 2), inputBtn("maxDeployTotal", "Max exposure", 2)]);
    rows.push([btn(`Auto deploy: ${config.schedule.autoDeploy ? "on" : "off"}`, "act:toggleAutoDeploy")]);
    rows.push([btn(`🟢 LIVE: ${config.ui.dryRun ? "off (DRY RUN)" : "ON"}`, "act:toggleLive")]);
    rows.push([btn("🔍 Preflight LIVE", "act:preflight"), btn("⛔ HALT", "act:halt")]);
    rows.push([btn("⬅️ Main", "cfg:page:main"), btn("🔄 Refresh", "cfg:page:order")]);
  } else if (page === "exit") {
    rows.push([inputBtn("takeProfitPct", "TP %", 2), inputBtn("stopLossPct", "SL %", 2)]);
    rows.push([btn(`Trailing: ${config.exit.trailingEnabled ? "on" : "off"}`, "cfg:toggle:trailingEnabled")]);
    rows.push([inputBtn("trailingTriggerPct", "Trail trigger %", 2), inputBtn("trailingDropPct", "Trail drop %", 2)]);
    rows.push([btn(`Auto swap: ${config.exit.autoSwap ? "on" : "off"}`, "cfg:toggle:autoSwap")]);
    rows.push([btn(`Auto claim: ${config.exit.autoClaim ? "on" : "off"}`, "cfg:toggle:autoClaim")]);
    rows.push([btn("⬅️ Main", "cfg:page:main"), btn("🔄 Refresh", "cfg:page:exit")]);
  } else if (page === "schedule") {
    rows.push([inputBtn("screeningIntervalMin", "Screen interval (m)"), inputBtn("managementIntervalMin", "Manage interval (m)")]);
    rows.push([inputBtn("gasReserve", "Gas reserve (SOL)", 4)]);
    rows.push([btn(`Trading: ${config.schedule.autoTradingEnabled ? "on" : "off"}`, "cfg:toggle:autoTradingEnabled")]);
    rows.push([btn("⬅️ Main", "cfg:page:main"), btn("🔄 Refresh", "cfg:page:schedule")]);
  }
  const header = `🎯 <b>Meteora Limit Order</b>\n` +
    `TF: ${config.supertrend.timeframe} | Arah: ${config.supertrend.direction} | spread ${config.supertrend.spreadPct}% | ` +
    `bin ${config.order.minBins}–${config.order.maxBins}\n` +
    `MCap $${config.screening.minMcap}–${config.screening.maxMcap ?? "∞"} | TVL $${config.screening.minTvl} | vol $${config.screening.minVolume}\n` +
    `Order ${activeAmount()} ${activeQuote()} × ${config.order.maxOrders} | TP ${config.exit.takeProfitPct}% / SL ${config.exit.stopLossPct}%\n` +
    `Auto deploy: ${config.schedule.autoDeploy ? "on" : "off"} | Trading: ${config.schedule.autoTradingEnabled ? "on" : "off"}\n` +
    `Mode ${config.order.mode}/${STRAT_LABEL[config.order.strategyType] || config.order.strategyType} | <b>${config.ui.dryRun ? "🔴 DRY RUN" : "🟢 LIVE"}</b>`;
  return { text: header, keyboard: rows };

}

function fmtNum(v, d = 6) {
  if (v == null || !Number.isFinite(Number(v))) return "-";
  const n = Number(v);
  if (n === 0) return "0";
  if (Math.abs(n) >= 1000) return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (Math.abs(n) >= 1) return n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  return n.toPrecision(4);
}

/**
 * Chart bin horizontal, ringkas (maks 4 baris).
 *   █ penuh · ▓ sebagian · ░ kosong · ▼ posisi harga
 * Kiri = harga bawah, kanan = harga atas.
 */
function binChart(s, maxW = 28) {
  const bins = s.bins || [];
  if (!bins.length) return null;

  const step = Math.max(1, Math.ceil(bins.length / maxW));
  const cells = [];
  for (let i = 0; i < bins.length; i += step) {
    const slice = bins.slice(i, i + step);
    const avg = slice.reduce((a, b) => a + b.filledPct, 0) / slice.length;
    cells.push(avg >= 99 ? "█" : avg > 0 ? "▓" : "░");
  }

  const inside = !s.priceAboveRange && !s.priceBelowRange;
  const idx = Math.min(cells.length - 1, Math.max(0, Math.floor((s.activeBinPos ?? 0) / step)));

  const out = [`  <code>${cells.join("")}</code>`];
  if (inside) out.push(`  <code>${" ".repeat(idx)}▼</code>`);
  out.push(`  ${fmtNum(s.rangeLow)} → ${fmtNum(s.rangeHigh)}`);
  out.push(`  harga ${fmtNum(s.priceNow)} ${inside ? "" : s.priceAboveRange ? "▲ di atas range" : "▼ di bawah range"} · ${s.binsFilled || 0}/${bins.length} bin terisi`);
  return "\n" + out.join("\n");
}

/** Baris TP/SL dengan harga trigger (kalau sudah bisa dihitung). */
function tpslLine(s) {
  const tp = s.takeProfitPct ?? config.exit.takeProfitPct;
  const sl = s.stopLossPct ?? config.exit.stopLossPct;
  let line = `  TP/SL    : +${tp}% / ${sl}%`;
  if (s.tpPrice != null && s.slPrice != null) {
    line += `\n  trigger  : TP ~${fmtNum(s.tpPrice)} (${s.tpMovePct > 0 ? "+" : ""}${s.tpMovePct}%) · SL ~${fmtNum(s.slPrice)} (${s.slMovePct}%)`;
  } else if (s.filledPct != null && s.filledPct < 1) {
    line += `\n  trigger  : belum bisa dihitung (baru terisi ${s.filledPct}%)`;
  }
  return line;
}

function fmtAge(iso) {
  if (!iso) return "-";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "-";
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}


/** Builder teks+tombol menu Manage satu posisi (dipisah agar bisa diuji). */
export async function manageOrderText(id) {
  const { getState } = await import("./state.js");
  const o = Object.values(getState().orders || {}).find((x) => Number(x.id) === Number(id));
  if (!o) {
    return {
      text: `⚠️ Order #${id} tidak ditemukan (mungkin sudah ditutup).`,
      keyboard: [[btn("📂 Orders", "act:orders"), btn("🏠 Menu", "cfg:page:main")]],
    };
  }
  const s = await orderSnapshot(o).catch((e) => ({ id: o.id, name: o.name, error: e.message }));
  const q = String(config.wallet.baseAsset || "SOL").toUpperCase();
  const tp = s.takeProfitPct ?? config.exit.takeProfitPct;
  const sl = s.stopLossPct ?? config.exit.stopLossPct;
  const side = s.mode === "native" ? (s.side === "ask" ? "ASK" : "BID") : "LP";

  const body = [
    `🛠️ <b>Manage #${s.id} ${s.name}</b>`,
    ``,
    `${side} · ${stratName(s.strategy)} · modal ${s.depositAmount} ${q}`,
    `PnL: ${(s.pnlPct ?? 0) >= 0 ? "🟢" : "🔴"} ${s.pnlPct ?? 0}% (peak ${Number(s.highestPnlPct || 0).toFixed(2)}%)`,
    s.filledPct != null ? `Terisi: ${s.filledPct}%` : null,
    `<b>Chart bin</b> · harga ${fmtNum(s.priceNow)}` + binChart(s),
    tpslLine(s).replace(/^  /, "").replace(`\n  trigger  :`, `\nTrigger   :`),
    ``,
    `<i>Close = batalkan limit order. Close+Swap = tutup lalu jual sisa token ke ${q}.</i>`,
  ].filter((x) => x != null && x !== false).join("\n");

  return {
    text: body,
    keyboard: [
      [btn("🔴 Close", `act:closeAsk:${s.id}`), btn("🔄 Close + Swap", `act:closeSwapAsk:${s.id}`)],
      [btn(`Ubah TP (${tp}%)`, `act:tpAsk:${s.id}`), btn(`Ubah SL (${sl}%)`, `act:slAsk:${s.id}`)],
      [btn("📉 Cek TP/SL", "act:manage"), btn("⬅️ Orders", "act:orders")],
      [btn("🏠 Menu", "cfg:page:main")],
    ],
  };
}

/** Kirim menu Manage satu posisi. */
async function manageOrderView(id, chatId, msgId) {
  const m = await manageOrderText(id);
  return editOrSend(chatId, msgId, m.text, m.keyboard);
}

/** Builder daftar posisi untuk menu Manage. */
export async function manageListText() {
  const open = activeOrders();
  if (!open.length) {
    return {
      text: `🛠️ <b>Manage</b>\n\n<i>Tidak ada posisi aktif.</i>`,
      keyboard: [[btn("🔎 Screen", "act:screen"), btn("🏠 Menu", "cfg:page:main")]],
    };
  }
  const rows = open.map((o) => [btn(`🛠️ #${o.id} ${o.name} (${o.mode === "native" ? (o.side || "native").toUpperCase() : "LP"})`, `act:manageOne:${o.id}`)]);
  return {
    text: `🛠️ <b>Manage posisi</b> — ${open.length} aktif\n\nPilih posisi:`,
    keyboard: [...rows, [btn("⬅️ Orders", "act:orders"), btn("🏠 Menu", "cfg:page:main")]],
  };
}

/** Kirim daftar posisi menu Manage. */
async function manageListView(chatId, msgId) {
  const m = await manageListText();
  return editOrSend(chatId, msgId, m.text, m.keyboard);
}

export async function ordersText() {
  const ov = getOverview();
  const q = String(config.wallet.baseAsset || "SOL").toUpperCase();
  const head = `📂 <b>Posisi</b> — ${ov.open}/${ov.max} slot` +
    (ov.open >= ov.max ? " (penuh)" : "");

  if (!ov.orders.length) {
    const closed = ov.recentClosed.map((c) => `  • ${c.name} #${c.id} ${c.reason}${c.pnl != null ? ` ${c.pnl}%` : ""}`);
    return head + `\n\n<i>Belum ada order aktif.</i>\n` +
      `Auto deploy: ${config.schedule.autoDeploy ? "on" : "off"} | Mode ${config.order.mode}/${config.order.strategyType}\n` +
      (closed.length ? `\n<b>Terakhir ditutup</b>\n${closed.join("\n")}` : "");
  }

  const snaps = [];
  for (const o of activeOrders()) snaps.push(await orderSnapshot(o).catch((e) => ({ id: o.id, name: o.name, error: e.message })));

  const blocks = snaps.map((s) => {
    if (s.error) return `⚠️ <b>#${s.id} ${s.name}</b> — error: ${s.error}`;
    const side = s.mode === "native" ? (s.side === "ask" ? "ASK" : "BID") : "LP";
    const pnlEmoji = (s.pnlPct ?? 0) >= 0 ? "🟢" : "🔴";
    const fillBar = s.filledPct == null ? "" :
      `\n  isi      : ${s.filledPct}% (${(s.depositAmount * s.filledPct / 100).toFixed(4)}/${s.depositAmount} ${s.quote})`;
    return [
      `#${s.id} <b>${s.name}</b>  ·  ${side} · ${stratName(s.strategy)}`,
      `  modal    : ${s.depositAmount} ${s.quote}`,
      `  PnL      : ${pnlEmoji} ${s.pnlPct ?? 0}%  (peak ${Number(s.highestPnlPct || 0).toFixed(2)}%)` + fillBar,
s.pnlQuote != null ? `  PnL SOL  : ${s.pnlQuote >= 0 ? "+" : ""}${s.pnlQuote.toFixed(6)} SOL` : null,
      binChart(s) ? `  chart    :` + binChart(s) : null,
      `  ST       : ${fmtNum(s.supertrend)} (${s.timeframe || "-"})  ·  bin ${s.activeBinId ?? "-"}  ·  jarak ${s.distancePct == null ? "-" : s.distancePct + "%"}`,
      tpslLine(s) +
        (config.exit.trailingEnabled ? `\n  trailing : ${config.exit.trailingTriggerPct}% → drop ${config.exit.trailingDropPct}%` : ""),
      `  umur     : ${fmtAge(s.createdAt)}  ·  ${s.limitOrder ? "<code>" + String(s.limitOrder).slice(0, 8) + "…</code>" : "-"}`,
    ].filter((x) => x != null).join("\n");
  });

  const closed = ov.recentClosed.slice(0, 3).map((c) => `  • ${c.name} #${c.id} ${c.reason}${c.pnl != null ? ` ${c.pnl}%` : ""}`);
  return head + "\n\n" + blocks.join("\n\n") +
    (closed.length ? `\n\n<b>Terakhir ditutup</b>\n${closed.join("\n")}` : "");
}

let pendingInput = null; // { name } untuk config, atau { orderId, field } untuk TP/SL posisi

async function handleCallback(cb) {
  const data = cb.data || "";
  const chatId = String(cb.message?.chat?.id || "");
  const msgId = cb.message?.message_id;
  const answer = (t) => tg("answerCallbackQuery", { callback_query_id: cb.id, text: t }).catch(() => {});

  if (!data.startsWith("cfg:") && !data.startsWith("act:")) return answer("?");
  if (ALLOWED().length && !ALLOWED().includes(String(cb.from?.id))) return answer("not allowed");

  const parts = data.split(":");
  const kind = parts[0], action = parts[1];

  if (kind === "act") {
    await answer(action);
    if (action === "screen") {
      await editOrSend(chatId, msgId, "🔎 Mencari kandidat…");
      let r = {};
      try { r = await runScreeningCycle(); } catch (e) { r = { error: e.message }; }
      if (r.error) return editOrSend(chatId, msgId, `⚠️ screening gagal: ${r.error}`, [[btn("🔄 Coba lagi", "act:screen")], [btn("🏠 Menu", "cfg:page:main")]]);
      const results = r.results || [];
      const dep = results.filter((x) => x.deployed);
      const ok = results.filter((x) => x.ok && !x.deployed);
      const bad = results.filter((x) => !x.ok);
      const lines = [
        ...dep.map((x) => `✅ <b>${x.name}</b> — deployed ${(x.tx || "").slice(0, 8)}…`),
        ...ok.slice(0, 6).map((x) => `⏸ ${x.name} — siap${config.schedule.autoDeploy ? " (slot penuh)" : " (auto off)"}`),
        ...bad.slice(0, 6).map((x) => `✖ ${x.name} — ${x.reason}`),
      ];
      const head = `🔎 <b>Screening</b> — ${r.candidates ?? 0} kandidat / ${r.total ?? 0} pool` +
        (r.skipped ? `\n<i>skipped: ${r.reason}</i>` : "");
      return editOrSend(chatId, msgId, `${head}\n\n${lines.join("\n") || "(kosong)"}`, [
        [btn("🔄 Screen lagi", "act:screen"), btn("📂 Orders", "act:orders")],
        [btn("🏠 Menu", "cfg:page:main")],
      ]);
    }
    if (action === "orders") {
      const text = await ordersText().catch((e) => `⚠️ gagal baca posisi: ${e.message}`);
      return editOrSend(chatId, msgId, text, [
        [btn("🔄 Refresh", "act:orders"), btn("🛠️ Manage posisi", "act:manageList")],
        [btn("📉 Cek TP/SL", "act:manage"), btn("🏠 Menu", "cfg:page:main")],
      ]);
    }
    if (action === "status") {
      const liveWallet = (await import("./tools/dlmm.js")).getWallet().publicKey.toBase58();
      const g = getGuard();
      const open = activeOrders();
      const used = liveExposure(open);
      const cap = Number(config.risk?.maxDeployTotal ?? 1);
      const cdLeft = g.lastDeployAt ? Math.max(0, Math.round((Number(config.order.cooldownMinutes ?? 30) * 60_000 - (Date.now() - g.lastDeployAt)) / 1000)) : 0;
      const lines = [
        `Mode: <b>${config.ui.dryRun ? "DRY RUN" : "LIVE"}</b>${g.haltedReason ? ` (HALT: ${g.haltedReason})` : ""}`,
        `Wallet: <code>${liveWallet}</code>`,
        `TF: ${config.supertrend.timeframe} | arah ${config.supertrend.direction}`,
        `Order: ${activeAmount()} ${activeQuote()} × ${config.order.maxOrders} | mode ${config.order.mode}`,
        `Exposure: ${used.toFixed(3)}/${cap} ${config.wallet.baseAsset}`,
        `Open: ${open.length}/${config.order.maxOrders}`,
        `Cooldown: ${cdLeft > 0 ? `${cdLeft}s lagi` : "siap"}`,
        `Trading: ${config.schedule.autoTradingEnabled ? "on" : "off"} | Auto deploy: ${config.schedule.autoDeploy ? "on" : "off"}`,
      ];
      return editOrSend(chatId, msgId, `🛡️ <b>Status</b>\n\n${lines.join("\n")}`, [[btn("🔄 Refresh", "act:status"), btn("🔍 Preflight", "act:preflight")], [btn("📂 Orders", "act:orders")], [btn("🏠 Menu", "cfg:page:main")]]);
    }
    if (action === "toggleLive") {
      if (!config.ui.dryRun) {
        config.ui.dryRun = true;
        disarmLive("dimatikan dari Telegram");
        persist();
        return sendMessage("🔴 Mode DRY RUN aktif — tx tidak akan dikirim.", [[btn("🏠 Menu", "cfg:page:main")]]);
      }
      // preflight WAJIB lolos sebelum tombol konfirmasi muncul
      const pf = await preflight().catch((e) => ({ ok: false, checks: [{ name: "preflight", ok: false, detail: e.message }] }));
      const lines = pf.checks.map((c) => `${c.ok ? "✅" : "❌"} ${c.name}: ${c.detail}`).join("\n");
      if (!pf.ok) {
        return sendMessage(
          `⛔ <b>Preflight GAGAL — LIVE tidak dinyalakan</b>\n\n${lines}\n\nPerbaiki dulu, lalu coba lagi.`,
          [[btn("🔄 Preflight ulang", "act:preflight")], [btn("🏠 Menu", "cfg:page:main")]]
        );
      }
      return sendMessage(
        `⚠️ <b>Aktifkan LIVE?</b>\n\n${lines}\n\nWallet <code>${pf.wallet}</code>\nOrder ${activeAmount()} ${activeQuote()} × ${config.order.maxOrders} | max exposure ${config.risk.maxDeployTotal}`,
        [[btn("✅ Ya, LIVE", "act:liveConfirm")], [btn("❌ Batal", "cfg:page:order")]]
      );
    }
    if (action === "liveConfirm") {
      let pf;
      try {
        pf = await armLive();   // preflight dijalankan ulang di sini (bukan hanya UI)
      } catch (e) {
        return sendMessage(`⛔ LIVE dibatalkan — ${e.message}`, [[btn("🔄 Preflight", "act:preflight")], [btn("🏠 Menu", "cfg:page:main")]]);
      }
      config.ui.dryRun = false;
      process.env.DRY_RUN = "false";
      persist();
      log("mode", `LIVE diaktifkan dari Telegram (${pf.wallet})`);
      return sendMessage(
        `🟢 <b>LIVE aktif</b>\nTx akan dikirim on-chain.\n\nWallet <code>${pf.wallet}</code>\nTF ${config.supertrend.timeframe} | ${activeAmount()} ${activeQuote()} × ${config.order.maxOrders} | mode ${config.order.mode}\nExposure cap ${config.risk.maxDeployTotal} | cooldown ${config.order.cooldownMinutes}m`,
        [[btn("🏠 Menu", "cfg:page:main")]]
      );
    }
    if (action === "preflight") {
      const pf = await preflight().catch((e) => ({ ok: false, checks: [{ name: "preflight", ok: false, detail: e.message }], wallet: "-", solBal: 0 }));
      const lines = pf.checks.map((c) => `${c.ok ? "✅" : "❌"} ${c.name}: ${c.detail}`).join("\n");
      return sendMessage(
        `${pf.ok ? "🟢" : "🔴"} <b>Preflight ${pf.ok ? "LULUS" : "GAGAL"}</b>\n\n${lines}\n\nSOL ${Number(pf.solBal || 0).toFixed(6)} | Mode ${config.ui.dryRun ? "DRY RUN" : "LIVE"}`,
        [[btn("🔄 Ulang", "act:preflight")], [btn("🏠 Menu", "cfg:page:main")]]
      );
    }
    if (action === "halt") {
      halt("halt manual dari Telegram");
      persist();
      log("guard", "HALT dari Telegram — semua tx diblokir");
      return sendMessage("⛔ <b>HALT</b> — bot berhenti kirim tx (DRY RUN). Order terbuka TIDAK ditutup otomatis.", [[btn("🏠 Menu", "cfg:page:main")]]);
    }
    if (action === "strategy") {
      const n = Math.max(1, Math.min(20, Number(config.order.maxBins || 10)));
      const rowsW = binWeights(config.order.strategyType, n);
      const bar = (w) => "█".repeat(Math.max(1, Math.round(w * 60 / Math.max(...rowsW))));
      const table = rowsW.map((w, i) => `${String(i + 1).padStart(2)}: ${bar(w)} ${(w * 100).toFixed(1)}%`).join("\n");
      const desc = {
        bid_ask: "Berat di bin TERDEKAT harga — cepat terisi kalau harga langsung turun, sisa cadangan makin ke bawah.",
        spot: "Rata di semua bin — konsisten, tidak ada bin yang dominan.",
        curve: "Lonceng, puncak di tengah range — isi merata saat harga turun bertahap.",
      }[config.order.strategyType] || "";
      return editOrSend(chatId, msgId,
        `📊 <b>Distribusi bin</b> — ${STRAT_LABEL[config.order.strategyType] || config.order.strategyType}\n\n` +
        `<i>${desc}</i>\n\n<code>${table}</code>\n\n` +
        `Order ${activeAmount()} ${activeQuote()} dibagi ${n} bin (mode ${config.order.mode}).\n` +
        `Bin 1 = paling dekat harga sekarang.`,
        [
          [btn("Bid-Ask", "cfg:set:orderStrategy:bid_ask"), btn("Spot", "cfg:set:orderStrategy:spot"), btn("Curve", "cfg:set:orderStrategy:curve")],
          [btn("⬅️ Order", "cfg:page:order"), btn("🏠 Menu", "cfg:page:main")],
        ]);
    }
    if (action === "manageList") {
      return manageListView(chatId, msgId);
    }
    if (action === "manageOne") {
      return manageOrderView(parts[2], chatId, msgId);
    }
    if (action === "closeAsk" || action === "closeSwapAsk") {
      const id = parts[2];
      const withSwap = action === "closeSwapAsk";
      return editOrSend(chatId, msgId,
        (withSwap
          ? `⚠️ <b>Close + Swap #${id}?</b>\n\nLimit order dibatalkan, lalu SISA TOKEN dijual ke ${config.wallet.baseAsset} via Jupiter.`
          : `⚠️ <b>Close #${id}?</b>\n\nLimit order dibatalkan, dana quote kembali ke wallet (token base TIDAK dijual).`) +
        `\n\nTidak bisa dibatalkan setelah dijalankan.`,
        [
          [btn(withSwap ? "✅ Ya, Close + Swap" : "✅ Ya, Close", `act:${withSwap ? "closeSwapDo" : "closeDo"}:${id}`)],
          [btn("❌ Batal", `act:manageOne:${id}`)],
        ]);
    }
    if (action === "closeDo" || action === "closeSwapDo") {
      const id = parts[2];
      const withSwap = action === "closeSwapDo";
      await editOrSend(chatId, msgId, `⏳ Menutup #${id}${withSwap ? " + swap" : ""}…`);
      let r;
      try {
        r = await closeOrderManual(Number(id), { swap: withSwap, reason: withSwap ? "manual-close-swap" : "manual-close" });
      } catch (e) {
        return editOrSend(chatId, msgId, `⛔ Gagal menutup #${id}: ${e.message}`, [
          [btn("🔄 Coba lagi", `act:manageOne:${id}`), btn("📂 Orders", "act:orders")],
          [btn("🏠 Menu", "cfg:page:main")],
        ]);
      }
      const lines = [
        `✅ <b>Posisi #${id} ditutup</b>`,
        ``,
        `PnL: ${r.pnlPct ?? "-"}%`,
        `Tx close: <code>${(r.txs?.[0] || "-").slice(0, 20)}…</code>`,
      ];
      if (withSwap) {
        if (r.swap) lines.push(`Swap: ${r.swap.inAmount} → ${r.swap.outAmount} via ${r.swap.route || "-"}\n<code>${r.swap.signature.slice(0, 20)}…</code>`);
        else lines.push(`⚠️ Swap gagal: ${r.swapError || "tidak ada saldo token"}`);
      }
      return editOrSend(chatId, msgId, lines.join("\n"), [
        [btn("📂 Orders", "act:orders"), btn("🏠 Menu", "cfg:page:main")],
      ]);
    }
    if (action === "tpAsk" || action === "slAsk") {
      const id = parts[2];
      const isTp = action === "tpAsk";
      pendingInput = { orderId: Number(id), field: isTp ? "takeProfitPct" : "stopLossPct" };
      return editOrSend(chatId, msgId,
        `Ketik nilai <b>${isTp ? "TP" : "SL"}</b> untuk posisi #${id}.\n\n` +
        (isTp ? "Contoh: <code>15</code> artinya tutup otomatis saat PnL +15%." : "Contoh: <code>-8</code> artinya tutup otomatis saat PnL -8% (harus negatif).") +
        `\n\nKetik /cancel untuk membatalkan.`,
        [[btn("❌ Batal", `act:manageOne:${id}`)]]);
    }
    if (action === "manage") {
      const r = await runManagementCycle();
      const lines = (r.reports || []).map((x) => {
        if (x.error) return `• #${x.id}: ${x.error}`;
        const fill = x.filledPct != null ? ` | isi ${x.filledPct}%` : "";
        const tp = x.takeProfitPct != null ? ` | TP +${x.takeProfitPct}% SL ${x.stopLossPct}%` : "";
        return `• #${x.id} ${x.name}: PnL ${x.pnlPct}%${fill}${tp}${x.closed ? ` → CLOSED (${x.closed})` : ""}`;
      });
      return editOrSend(chatId, msgId, `📉 <b>Management</b> — ${r.orders ?? 0} order\n\n${lines.join("\n") || "(tidak ada)"}`, [
        [btn("🔄 Manage lagi", "act:manage"), btn("🛠️ Manage posisi", "act:manageList")],
        [btn("📂 Orders", "act:orders"), btn("🏠 Menu", "cfg:page:main")],
      ]);
    }
    if (action === "toggleAutoDeploy") {
      config.schedule.autoDeploy = !config.schedule.autoDeploy;
      persist();
      const m = renderMenu("order");
      return tg("editMessageText", { chat_id: chatId, message_id: msgId, text: m.text, parse_mode: "HTML", reply_markup: { inline_keyboard: m.keyboard } }).catch(() => {});
    }
    return;
  }

  if (action === "toggleCooldown") {
    const cur = Number(config.order.cooldownMinutes || 0);
    setVal("orderCooldownMinutes", cur > 0 ? 0 : 30);
    await answer(`cooldown ${cur > 0 ? "off" : "on (30m)"}`);
    const m = renderMenu("order");
    return tg("editMessageText", { chat_id: chatId, message_id: msgId, text: m.text, parse_mode: "HTML", reply_markup: { inline_keyboard: m.keyboard } }).catch(() => {});
  }
  if (action === "toggleQuoteAssets") {
    const cur = (config.screening.quoteAssets || []).join("/");
    config.screening.quoteAssets = cur === "SOL" ? ["SOL", "USDC"] : ["SOL"];
    persist();
    await answer(`Quote pair → ${config.screening.quoteAssets.join("/")}`);
    const m = renderMenu("screening");
    return tg("editMessageText", { chat_id: chatId, message_id: msgId, text: m.text, parse_mode: "HTML", reply_markup: { inline_keyboard: m.keyboard } }).catch(() => {});
  }
  if (action === "page") {
    await answer();
    const m = renderMenu(parts[2] || "main");
    return tg("editMessageText", { chat_id: chatId, message_id: msgId, text: m.text, parse_mode: "HTML", reply_markup: { inline_keyboard: m.keyboard } }).catch(() => {});
  }
  if (action === "toggle") {
    const name = parts[2];
    setVal(name, !getVal(name));
    await answer(`${name} → ${getVal(name)}`);
    const m = renderMenu(pageFor(name));
    return tg("editMessageText", { chat_id: chatId, message_id: msgId, text: m.text, parse_mode: "HTML", reply_markup: { inline_keyboard: m.keyboard } }).catch(() => {});
  }
  if (action === "set") {
    const name = parts[2], val = parts.slice(3).join(":");
    setVal(name, val);
    await answer(`${name} → ${val}`);
    const m = renderMenu(pageFor(name));
    return tg("editMessageText", { chat_id: chatId, message_id: msgId, text: m.text, parse_mode: "HTML", reply_markup: { inline_keyboard: m.keyboard } }).catch(() => {});
  }
  if (action === "toggleVal") {
    const name = parts[2]; const a = parts[3]; const b = parts[4];
    const cur = getVal(name);
    setVal(name, cur === a ? b : a);
    await answer(`${name} → ${getVal(name)}`);
    const m = renderMenu(pageFor(name));
    return tg("editMessageText", { chat_id: chatId, message_id: msgId, text: m.text, parse_mode: "HTML", reply_markup: { inline_keyboard: m.keyboard } }).catch(() => {});
  }
  if (action === "input") {
    const name = parts[2];
    pendingInput = { name };
    await answer("kirim angka");
    return sendMessage(`Ketik nilai baru untuk <b>${name}</b> (sekarang: ${fmt(getVal(name))}). Kirim angka, atau "off" untuk null.`);
  }
  await answer();
}

function pageFor(name) {
  if (name.startsWith("supertrend")) return "indicators";
  if (["minMcap", "maxMcap", "minTvl", "maxTvl", "minVolume", "minHolders", "minTokenAgeHours", "maxTokenAgeHours", "enrichLimit"].includes(name)) return "screening";
  if (["orderAmountSol", "minBins", "maxBins", "maxOrders", "orderCooldownMinutes", "orderStrategy", "orderMode", "autoDeploy", "orderSlippagePct"].includes(name)) return "order";
  if (["takeProfitPct", "stopLossPct", "trailingEnabled", "trailingTriggerPct", "trailingDropPct", "autoSwap", "autoClaim"].includes(name)) return "exit";
  return "schedule";
}

async function handleMessage(msg) {
  const text = (msg.text || "").trim();
  if (!text) return;
  const chatId = String(msg.chat?.id || "");
  if (ALLOWED().length && !ALLOWED().includes(String(msg.from?.id))) return;

  if (pendingInput && !text.startsWith("/")) {
    // konteks TP/SL posisi (bukan config global)
    if (pendingInput.orderId != null) {
      const { orderId, field } = pendingInput;
      pendingInput = null;
      const v = Number(text);
      if (!Number.isFinite(v)) return sendMessage(`Nilai "${text}" tidak valid — harus angka.`, [[btn("🛠️ Manage posisi", "act:manageList")]]);
      try {
        const r = await setOrderTPSL(orderId, field === "takeProfitPct" ? { takeProfitPct: v } : { stopLossPct: v });
        return sendMessage(
          `✅ Posisi #${orderId} diupdate\nTP: <b>+${r.takeProfitPct}%</b> · SL: <b>${r.stopLossPct}%</b>`,
          [[btn("🛠️ Manage posisi ini", `act:manageOne:${orderId}`)], [btn("📂 Orders", "act:orders"), btn("🏠 Menu", "cfg:page:main")]],
        );
      } catch (e) {
        return sendMessage(`⛔ ${e.message}`, [[btn("🔄 Ulangi", `act:manageOne:${orderId}`)]]);
      }
    }

    const name = pendingInput.name;
    pendingInput = null;
    let v = text.toLowerCase() === "off" ? null : Number(text);
    if (text.toLowerCase() !== "off" && !Number.isFinite(v)) {
      return sendMessage(`Nilai "${text}" tidak valid — harus angka.`);
    }
    setVal(name, v);
    const applied = getVal(name);
    const note = v != null && applied != null && Number(applied) !== Number(v)
      ? `\n(nilai disesuaikan ke ${fmt(applied)} — batas minimum)` : "";
    return sendMessage(`✅ ${name} = ${fmt(applied)}${note}`, [[btn("⬅️ Menu", "cfg:page:main")]]);
  }

  if (text === "/cancel") {
    pendingInput = null;
    return sendMessage("Dibatalkan.", [[btn("🏠 Menu", "cfg:page:main")]]);
  }
  if (text === "/start" || text === "/menu") {
    const m = renderMenu("main");
    return sendMessage(m.text, m.keyboard);
  }
  if (text === "/status") {
    return sendMessage(`🛡️ ${config.ui.dryRun ? "DRY RUN" : "LIVE"} | TF ${config.supertrend.timeframe} | ${activeOrders().length}/${config.order.maxOrders} order aktif`);
  }
  if (text === "/orders") return sendMessage(ordersText());
  if (text === "/screen") {
    await sendMessage("🔎 Screening…");
    const r = await runScreeningCycle();
    return sendMessage(`Selesai: ${r.candidates ?? 0} kandidat / ${r.total ?? 0} pool\n${(r.results || []).slice(0, 8).map((x) => `• ${x.name}: ${x.ok ? "OK" : x.reason}`).join("\n")}`);
  }
}

export function startTelegram() {
  if (!TOKEN()) { log("tg", "TELEGRAM_BOT_TOKEN kosong — polling tidak jalan"); return; }
  log("tg", "Bot polling started");
  const loop = async () => {
    try {
      const updates = await tg("getUpdates", { offset: offset + 1, timeout: 25, allowed_updates: ["message", "callback_query"] });
      for (const u of updates) {
        offset = u.update_id; saveOffset(offset);
        if (u.callback_query) await handleCallback(u.callback_query).catch((e) => log("tg_error", e.message));
        else if (u.message) await handleMessage(u.message).catch((e) => log("tg_error", e.message));
      }
    } catch (e) {
      if (!/timeout|aborted/i.test(String(e.message))) log("tg_warn", e.message);
    }
    setTimeout(loop, 1200);
  };
  loop();
}
