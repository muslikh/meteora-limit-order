// Entry point bot limit order Meteora.
import "./envcrypt.js";
import cron from "node-cron";
import { config, activeQuote, activeAmount } from "./config.js";
import { log } from "./logger.js";
import { startTelegram } from "./telegram.js";
import { runScreeningCycle, runManagementCycle, notifyNoOpenPosition } from "./engine.js";
import { getGuard } from "./tools/liveguard.js";

// FIX: sumber kebenaran mode = config.ui.dryRun (persisted di user-config.json),
// bukan env DRY_RUN. Sebelumnya log bilang DRY RUN padahal config sudah LIVE.
//
// Rekonsiliasi boot: LIVE hanya sah kalau ada penanda arm di live-guard.json
// (enabledAt). Kalau config bilang LIVE tapi guard tidak pernah di-arm (mis.
// file guard terhapus / edit user-config manual), paksa balik ke DRY RUN supaya
// tidak ada tx yang jalan tanpa preflight.
if (!config.ui.dryRun && config.ui.requireArmForLive) {
  const g = getGuard();
  if (!g || !g.enabledAt) {
    config.ui.dryRun = true;
    process.env.DRY_RUN = "true";
    log("startup", "LIVE tanpa arm marker — dipaksa DRY RUN (nyalakan LIVE dari Telegram)");
  } else if (g.haltedReason) {
    config.ui.dryRun = true;
    process.env.DRY_RUN = "true";
    log("startup", `HALT aktif (${g.haltedReason}) — dipaksa DRY RUN`);
  }
}

log("startup", `Meteora Limit Order bot mulai — ${config.ui.dryRun ? "DRY RUN" : "LIVE"}`);
if (config.ui.dryRun) log("startup", "DRY RUN aktif — semua tx DITOLAK di sendAndConfirm");
else log("startup", "LIVE — tx akan dikirim on-chain (guard exposure/cooldown aktif)");
log("startup", `TF ${config.supertrend.timeframe} | arah ${config.supertrend.direction} | spread ${config.supertrend.spreadPct}% | order ${activeAmount()} ${activeQuote()} | max ${config.order.maxOrders}`);

startTelegram();

const scr = Math.max(1, Number(config.schedule.screeningIntervalMin || 15));
const mgmt = Math.max(1, Number(config.schedule.managementIntervalMin || 5));

cron.schedule(`*/${scr} * * * *`, async () => {
  try {
    const r = await runScreeningCycle();
    if (!r.skipped) log("cron", `screening: ${r.candidates} kandidat / ${r.total} pool`);
  } catch (e) { log("cron_error", `screening: ${e.message}`); }
});

cron.schedule(`*/${mgmt} * * * *`, async () => {
  try {
    const r = await runManagementCycle();
    if (!r.skipped) log("cron", `management: ${r.orders} order`);
    await notifyNoOpenPosition().catch(() => {});
  } catch (e) { log("cron_error", `management: ${e.message}`); }
});

log("startup", `Cron aktif — screening tiap ${scr}m, management tiap ${mgmt}m`);
notifyNoOpenPosition().catch(() => {});
