// Telegram bot: polling + menu tombol (tanpa dependency).
import fs from "fs";
import { config, MIN_MCAP_FLOOR } from "./config.js";
import { log } from "./logger.js";
import { getOverview, runScreeningCycle, runManagementCycle, deployForPool } from "./engine.js";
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

export async function sendMessage(text, keyboard = null) {
  const chatId = CHAT();
  if (!chatId) return null;
  const payload = { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true };
  if (keyboard) payload.reply_markup = { inline_keyboard: keyboard };
  try { return await tg("sendMessage", payload); } catch (e) { log("tg_error", e.message); return null; }
}

function btn(label, data) { return { text: label, callback_data: data }; }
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
  orderAmountSol: ["order", "amountSol"],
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
    rows.push([btn("🛡️ Status", "act:status"), btn("📉 Manage (cek TP/SL)", "act:manage")]);
    rows.push([btn(config.ui.dryRun ? "🔴 LIVE: NYALA (aktifkan)" : "🟢 LIVE: ON (matikan)", "act:toggleLive")]);
  } else if (page === "screening") {
    rows.push([inputBtn("minMcap", "Min MCap $ (≥1M)"), inputBtn("maxMcap", "Max MCap $")]);
    rows.push([inputBtn("minTvl", "Min TVL $"), inputBtn("maxTvl", "Max TVL $")]);
    rows.push([inputBtn("minVolume", "Min Volume $")]);
    rows.push([inputBtn("minHolders", "Min Holders"), inputBtn("minTokenAgeHours", "Min Age (h)")]);
    rows.push([inputBtn("maxTokenAgeHours", "Max Age (h)"), inputBtn("enrichLimit", "Screening limit")]);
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
    rows.push([inputBtn("orderAmountSol", "Amount (SOL)", 3), inputBtn("maxOrders", "Max orders")]);
    rows.push([inputBtn("minBins", "Min bins"), inputBtn("maxBins", "Max bins")]);
    rows.push([inputBtn("orderCooldownMinutes", "Cooldown (m)")]);
    rows.push([
      btn(`${config.order.strategyType === "bid_ask" ? "✅ " : ""}Bid-Ask`, "cfg:set:orderStrategy:bid_ask"),
      btn(`${config.order.strategyType === "spot" ? "✅ " : ""}Spot`, "cfg:set:orderStrategy:spot"),
    ]);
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
    `Order ${config.order.amountSol} SOL × ${config.order.maxOrders} | TP ${config.exit.takeProfitPct}% / SL ${config.exit.stopLossPct}%\n` +
    `Auto deploy: ${config.schedule.autoDeploy ? "on" : "off"} | Trading: ${config.schedule.autoTradingEnabled ? "on" : "off"}\nMode: ${config.order.mode} | <b>${config.ui.dryRun ? "🔴 DRY RUN" : "🟢 LIVE"}</b>`;
  return { text: header, keyboard: rows };
}

function ordersText() {
  const ov = getOverview();
  if (!ov.orders.length) return `📂 Tidak ada order aktif (max ${ov.max}).`;
  const lines = ov.orders.map((o, i) =>
    `${i + 1}. ${o.name} (#${o.id}) — ${o.mode === "native" ? `native ${o.side || ""}` : "lp"} pool ${o.pool}\n` +
    `   bins ${o.binsBelow}↓/${o.binsAbove}↑ | ST ${o.supertrend} | entry ${o.entryPrice} | high ${o.highestPnlPct}%`
  );
  const closed = ov.recentClosed.map((c) => `• ${c.name} (#${c.id}) ${c.reason}${c.pnl != null ? ` ${c.pnl}%` : ""}`);
  return `📂 Order aktif: ${ov.open}/${ov.max}\n\n${lines.join("\n")}` +
    (closed.length ? `\n\nTerakhir ditutup:\n${closed.join("\n")}` : "");
}

let pendingInput = null;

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
      await sendMessage("🔎 Mencari kandidat…");
      const r = await runScreeningCycle();
      const lines = (r.results || []).slice(0, 8).map((x) => `• ${x.name}: ${x.deployed ? "deployed" : x.ok ? "siap" : x.reason}`);
      await sendMessage(`Screening selesai (${r.candidates ?? 0} kandidat dari ${r.total ?? 0})\n\n${lines.join("\n") || "(kosong)"}`, [[btn("🔄 Screen lagi", "act:screen")], [btn("🏠 Menu", "cfg:page:main")]]);
      return;
    }
    if (action === "orders") {
      return sendMessage(ordersText(), [[btn("🔄", "act:orders")], [btn("🏠 Menu", "cfg:page:main")]]);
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
        `Order: ${config.order.amountSol} ${config.wallet.baseAsset} × ${config.order.maxOrders} | mode ${config.order.mode}`,
        `Exposure: ${used.toFixed(3)}/${cap} ${config.wallet.baseAsset}`,
        `Open: ${open.length}/${config.order.maxOrders}`,
        `Cooldown: ${cdLeft > 0 ? `${cdLeft}s lagi` : "siap"}`,
        `Trading: ${config.schedule.autoTradingEnabled ? "on" : "off"} | Auto deploy: ${config.schedule.autoDeploy ? "on" : "off"}`,
      ];
      return sendMessage(`🛡️ Status\n\n${lines.join("\n")}`, [[btn("🔍 Preflight", "act:preflight"), btn("📂 Orders", "act:orders")], [btn("🏠 Menu", "cfg:page:main")]]);
    }
    if (action === "manage") {
      const r = await runManagementCycle();
      const lines = (r.reports || []).map((x) => {
        if (x.error) return `• #${x.id}: ${x.error}`;
        const fill = x.filledPct != null ? ` | filled ${x.filledPct}%` : "";
        return `• #${x.id} ${x.name}: PnL ${x.pnlPct}%${fill}${x.closed ? ` → CLOSED (${x.closed})` : ""}`;
      });
      return sendMessage(`📉 Management: ${r.orders ?? 0} order\n\n${lines.join("\n") || "(tidak ada)"}`, [[btn("🏠 Menu", "cfg:page:main")]]);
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
        `⚠️ <b>Aktifkan LIVE?</b>\n\n${lines}\n\nWallet <code>${pf.wallet}</code>\nOrder ${config.order.amountSol} ${config.wallet.baseAsset} × ${config.order.maxOrders} | max exposure ${config.risk.maxDeployTotal}`,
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
        `🟢 <b>LIVE aktif</b>\nTx akan dikirim on-chain.\n\nWallet <code>${pf.wallet}</code>\nTF ${config.supertrend.timeframe} | ${config.order.amountSol} ${config.wallet.baseAsset} × ${config.order.maxOrders} | mode ${config.order.mode}\nExposure cap ${config.risk.maxDeployTotal} | cooldown ${config.order.cooldownMinutes}m`,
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
    if (action === "toggleAutoDeploy") {
      config.schedule.autoDeploy = !config.schedule.autoDeploy;
      persist();
      const m = renderMenu("order");
      return tg("editMessageText", { chat_id: chatId, message_id: msgId, text: m.text, parse_mode: "HTML", reply_markup: { inline_keyboard: m.keyboard } }).catch(() => {});
    }
    return;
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
  if (["orderAmountSol", "minBins", "maxBins", "maxOrders", "orderCooldownMinutes", "orderStrategy", "autoDeploy"].includes(name)) return "order";
  if (["takeProfitPct", "stopLossPct", "trailingEnabled", "trailingTriggerPct", "trailingDropPct", "autoSwap", "autoClaim"].includes(name)) return "exit";
  return "schedule";
}

async function handleMessage(msg) {
  const text = (msg.text || "").trim();
  if (!text) return;
  const chatId = String(msg.chat?.id || "");
  if (ALLOWED().length && !ALLOWED().includes(String(msg.from?.id))) return;

  if (pendingInput && !text.startsWith("/")) {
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
