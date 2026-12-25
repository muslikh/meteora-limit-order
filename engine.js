// Orkestrasi bot limit order: screening → supertrend → range → deploy → monitor → exit.

import { config } from "./config.js";
import { log } from "./logger.js";
import { screenPools } from "./tools/screening.js";
import { getSupertrend, normalizeTimeframe, TIMEFRAMES, checkUntouchedSupertrend } from "./tools/indicators.js";
import { computeRange } from "./tools/range.js";
import { deployLimitBuy, closePosition, claimFee, loadPool, getWallet } from "./tools/dlmm.js";
import { activeOrders, addOrder, updateOrder, closeOrder, closedOrders } from "./state.js";

const inFlight = new Set();

/**
 * Nilai satu kandidat: hitung supertrend, lalu range bin.
 * Mengembalikan {ok, ...} atau {ok:false, reason}
 */
export async function evaluateCandidate(candidate) {
  const st = config.supertrend;
  const tf = normalizeTimeframe(st.timeframe);

  // mint base token (yang harganya kita ukur). screening.js → baseMint;
  // fallback ke mintX (format lama) supaya tetap kompatibel.
  const mint = candidate.baseMint || candidate.mint || candidate.mintX;

  let ind;
  try {
    ind = await getSupertrend(mint, tf, {
      closedCandleOnly: st.closedCandleOnly,
    });
  } catch (e) {
    return { ok: false, reason: `indikator gagal: ${e.message}` };
  }

  const price = ind.price;
  const stVal = ind.supertrend.value;
  const direction = ind.supertrend.direction;

  if (!Number.isFinite(price) || !Number.isFinite(stVal) || stVal <= 0) {
    return { ok: false, reason: `ST tidak valid (price ${price}, st ${stVal})` };
  }
  if (direction !== "bullish" && st.direction === "bullish") {
    return { ok: false, reason: `supertrend ${direction} (butuh bullish)` };
  }

  // ── Filter "belum sentuh Supertrend" ──────────────────────────────
  // Harga harus BELUM pernah turun menyentuh garis ST dalam N candle terakhir.
  // Ini yang memisahkan "masih di kaki trend" (entry bagus) dari "sudah di
  // dekat/bawah ST" (entry telat).
  let untouchedInfo = null;
  const lookback = Number(st.untouchedCandles || 0);
  if (lookback > 0) {
    untouchedInfo = checkUntouchedSupertrend(ind.candles, ind.series, lookback, st.touchTolerancePct);
    if (!untouchedInfo.untouched) {
      return {
        ok: false,
        reason: `harga sudah sentuh ST dalam ${lookback} candle (min gap ${untouchedInfo.minGapPct}%)`,
        untouched: untouchedInfo,
      };
    }
  }

  const binStep = Number(candidate.binStep || 20);
  const range = computeRange({ price, supertrend: stVal, binStep });
  if (range.reason) return { ok: false, reason: range.reason, range };

  return {
    ok: true,
    price, supertrend: stVal, direction, timeframe: tf,
    range, binStep,
    candles: ind.candleCount,
    untouched: untouchedInfo,
  };
}

/** Cari order yang bisa dipasang sekarang. */
export async function runScreeningCycle({ silent = false } = {}) {
  if (!config.schedule.autoTradingEnabled) {
    log("screen", "auto trading disabled — skip");
    return { skipped: true, reason: "autoTradingEnabled=false" };
  }
  const open = activeOrders();
  if (open.length >= config.order.maxOrders) {
    log("screen", `max orders reached (${open.length}/${config.order.maxOrders})`);
    return { skipped: true, reason: "maxOrders" };
  }

  const { candidates, total, filtered_examples } = await screenPools({ limit: config.screening.enrichLimit });
  const results = [];
  const cooldownTokens = new Set(closedOrders(50).filter((o) => o.closeReason === "cooldown").map((o) => o.mint));

  for (const c of candidates) {
    if (open.length + results.filter((r) => r.deployed).length >= config.order.maxOrders) break;
    const mint = c.baseMint || c.mint || c.mintX;
    if (cooldownTokens.has(mint) || inFlight.has(mint)) continue;
    inFlight.add(mint);
    try {
      const ev = await evaluateCandidate(c);
      if (!ev.ok) {
        log("screen", `${c.name}: ${ev.reason}`);
        results.push({ name: c.name, pool: c.pool, ok: false, reason: ev.reason });
        continue;
      }
      if (!config.schedule.autoDeploy) {
        results.push({ name: c.name, pool: c.pool, ok: true, ...ev, deployable: true });
        log("screen", `${c.name}: OK → ST ${ev.supertrend.toFixed(6)} price ${ev.price.toFixed(6)} bins ${ev.range.binsBelow}`);
        continue;
      }
      // auto deploy
      const res = await deployLimitBuy({
        poolAddress: c.pool,
        binsBelow: ev.range.binsBelow,
        binsAbove: ev.range.binsAbove,
        amountBase: config.order.amountSol,
        strategy: config.order.strategyType,
      });
      addOrder({
        ...res,
        name: c.name, mint,
        supertrend: ev.supertrend, timeframe: ev.timeframe,
        entryPrice: ev.price,
        takeProfitPct: config.exit.takeProfitPct,
        stopLossPct: config.exit.stopLossPct,
        highestPnlPct: 0,
      });
      results.push({ name: c.name, pool: c.pool, ok: true, deployed: true, position: res.position, tx: res.tx, ...ev });
      log("deploy", `AUTO DEPLOY ${c.name} pos ${res.position.slice(0, 8)} binsBelow ${res.binsBelow}`);
    } catch (e) {
      log("deploy_error", `${c.name}: ${e.message}`);
      results.push({ name: c.name, pool: c.pool, ok: false, reason: e.message });
    } finally {
      inFlight.delete(mint);
    }
  }
  return { total, candidates: candidates.length, filtered_examples, results };
}

/** Monitor order aktif: hitung PnL kasar, cek TP/SL/trailing. */
export async function runManagementCycle() {
  if (!config.schedule.autoTradingEnabled) return { skipped: true };
  const orders = activeOrders();
  const reports = [];
  for (const o of orders) {
    try {
      const { pool, price } = await loadPool(o.pool);
      const entry = Number(o.entryPrice || 0);
      if (!(entry > 0) || !(price > 0)) continue;
      const pnlPct = ((price - entry) / entry) * 100;

      // update trailing high
      let highest = Math.max(Number(o.highestPnlPct || 0), pnlPct);
      if (highest !== o.highestPnlPct) await updateOrder(o.id, { highestPnlPct: highest });

      let shouldClose = null;
      if (pnlPct >= config.exit.takeProfitPct) shouldClose = "takeProfit";
      else if (pnlPct <= config.exit.stopLossPct) shouldClose = "stopLoss";
      else if (config.exit.trailingEnabled && highest >= config.exit.trailingTriggerPct && (highest - pnlPct) >= config.exit.trailingDropPct) {
        shouldClose = "trailing";
      }

      if (shouldClose) {
        const res = await closePosition({ positionAddress: o.position, poolAddress: o.pool });
        closeOrder(o.id, shouldClose, { txs: res.txs, pnlPct: Number(pnlPct.toFixed(2)) });
        reports.push({ id: o.id, name: o.name, closed: shouldClose, pnlPct: Number(pnlPct.toFixed(2)), txs: res.txs });
        log("exit", `${o.name} closed by ${shouldClose} pnl ${pnlPct.toFixed(2)}%`);
      } else {
        reports.push({ id: o.id, name: o.name, pnlPct: Number(pnlPct.toFixed(2)), highest: Number(highest.toFixed(2)) });
      }
    } catch (e) {
      log("mgmt_error", `order #${o.id} ${o.name}: ${e.message}`);
      reports.push({ id: o.id, name: o.name, error: e.message });
    }
  }
  return { orders: orders.length, reports };
}

/** Manual: pasang order untuk satu pool. */
export async function deployForPool(pool, { amount = null } = {}) {
  const st = config.supertrend;
  const tf = normalizeTimeframe(st.timeframe);
  const { pool: address, name, binStep, baseMint, mint, mintX } = pool;
  const mintToUse = baseMint || mint || mintX;
  const ind = await getSupertrend(mintToUse, tf, { closedCandleOnly: st.closedCandleOnly });
  const range = computeRange({ price: ind.price, supertrend: ind.supertrend.value, binStep: binStep || 20 });
  if (range.reason) throw new Error(range.reason);

  const res = await deployLimitBuy({
    poolAddress: address,
    binsBelow: range.binsBelow,
    binsAbove: range.binsAbove,
    amountBase: amount ?? config.order.amountSol,
    strategy: config.order.strategyType,
  });
  const rec = addOrder({
    ...res, name, mint: mintToUse, supertrend: ind.supertrend.value, timeframe: tf,
    entryPrice: ind.price, takeProfitPct: config.exit.takeProfitPct,
    stopLossPct: config.exit.stopLossPct, highestPnlPct: 0,
  });
  return rec;
}

export function getOverview() {
  const open = activeOrders();
  return {
    open: open.length,
    max: config.order.maxOrders,
    orders: open.map((o) => ({
      id: o.id, name: o.name, pool: o.pool.slice(0, 10), position: o.position.slice(0, 10),
      binsBelow: o.binsBelow, binsAbove: o.binsAbove, supertrend: o.supertrend,
      entryPrice: o.entryPrice, timeframe: o.timeframe, highestPnlPct: o.highestPnlPct,
    })),
    recentClosed: closedOrders(5).map((o) => ({ id: o.id, name: o.name, reason: o.closeReason, pnl: o.closeResult?.pnlPct ?? null })),
  };
}
