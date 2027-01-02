// Orkestrasi bot limit order: screening → supertrend → range → deploy → monitor → exit.

import { config, activeQuote, activeAmount } from "./config.js";
import fs from "fs";
import { repoPath } from "./repo-root.js";
import { log } from "./logger.js";
import { screenPools } from "./tools/screening.js";
import { getSupertrend, normalizeTimeframe, TIMEFRAMES, checkUntouchedSupertrend } from "./tools/indicators.js";
import { computeRange } from "./tools/range.js";
import { deployLimitBuy, closePosition, claimFee, loadPool, getWallet, getPriceOfBinByBinId } from "./tools/dlmm.js";
import { placeLimitOrderNative, cancelLimitOrderNative, closeLimitOrderNative, getLimitOrdersNative, humanToRaw } from "./tools/limitOrderNative.js";
import { activeOrders, addOrder, updateOrder, closeOrder, closedOrders } from "./state.js";
import { preflight, recordDeploy, liveExposure, getGuard } from "./tools/liveguard.js";

const inFlight = new Set();
const CLOSE_LABEL = {
  takeProfit: "\ud83c\udfaf Take Profit",
  stopLoss: "\ud83d\uded1 Stop Loss",
  trailing: "\ud83d\udcc9 Trailing Stop",
  manual: "\ud83d\udd34 Manual Close",
  "manual-close-swap": "\ud83d\udd04 Manual Close + Swap",
  "close-error": "\u26a0\ufe0f Gagal Tutup Posisi",
};

/** Kirim notifikasi ke Telegram saat posisi tertutup (auto atau manual). */
async function notifyClosed({ id, name, reason, pnlPct, txs = [], swap = null, error = null }) {
  try {
    const { sendMessage } = await import("./telegram.js");
    // "close-error xN" = percobaan close GAGAL, posisi masih terbuka on-chain.
    // Jangan pernah ditulis "Posisi ditutup" (bikin panik: di Meteora masih
    // merah tapi dikira udah nutup).
    const reasonStr = String(reason || "");
    const isErr = reasonStr.startsWith("close-error");
    const label = isErr ? "Gagal Tutup Posisi" : (CLOSE_LABEL[reasonStr] || reasonStr || "Posisi ditutup");
    const pnl = pnlPct != null && Number.isFinite(Number(pnlPct))
      ? (Number(pnlPct) >= 0 ? "\ud83d\udfe2 +" : "\ud83d\udd34 ") + Number(pnlPct).toFixed(2) + "%"
      : "-";
    const lines = [
      isErr
        ? `<b>Close gagal</b> — ${label} (${reasonStr.replace("close-error ", "")}), posisi MASIH terbuka, retry otomatis`
        : `<b>Posisi ditutup</b> — ${label}`,
      "",
      `#${id} <b>${name}</b>`,
      `PnL: ${pnl}`,
    ];
    if (swap) lines.push(`Swap: OK ${String(swap.signature || "").slice(0, 12)}...`);
    if (error) lines.push(`Catatan: ${String(error).slice(0, 160)}`);
    if (txs && txs.length) lines.push(`Tx: <code>${String(txs[0]).slice(0, 16)}...</code>`);
    await sendMessage(lines.join("\n"));
  } catch (e) {
    log("notify_error", `gagal kirim notifikasi close #${id}: ${e.message}`);
  }
}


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


/**
 * Bobot alokasi amount per bin sesuai strategi.
 *  - bid_ask : berat di bin TERDEKAT harga (entry cepat, sisa cadangan di bawah)
 *  - spot    : rata di semua bin
 *  - curve   : lonceng, puncak di tengah range (isi merata saat harga turun pelan)
 * Index 0 = bin terdekat harga sekarang.
 */
export function binWeights(strategy, n) {
  const s = String(strategy || "bid_ask").toLowerCase();
  const w = [];
  for (let i = 0; i < n; i++) {
    const t = n === 1 ? 0.5 : i / (n - 1); // 0 = dekat, 1 = jauh
    if (s === "spot") w.push(1);
    else if (s === "curve") w.push(0.30 + 1.70 * Math.sin(Math.PI * (0.18 + 0.64 * t)));
    else w.push(1.95 - 1.35 * t);
  }
  const sum = w.reduce((a, b) => a + b, 0) || 1;
  return w.map((x) => x / sum);
}

/** Bagi totalRaw ke n bin sesuai bobot; sisa pembulatan dibagikan rata. */
function splitByWeights(totalRaw, weights) {
  const BN = totalRaw.constructor;
  const n = weights.length;
  const parts = weights.map((w) => totalRaw.muln(Math.round(w * 1e6)).divn(1e6));
  const used = parts.reduce((a, b) => a.add(b), new BN(0));
  const rest = totalRaw.sub(used);
  if (rest.gtn(0)) {
    const per = rest.divn(n);
    const rem = rest.modn(n);
    for (let i = 0; i < n; i++) {
      parts[i] = parts[i].add(per).add(new (BN)(i < rem ? 1 : 0));
    }
  }
  return parts;
}

/**
 * Deploy order untuk satu kandidat.
 * Mode "native" (default): limit order NATIVE DLMM — pasang bid/ask di bin tertentu.
 * Mode "lp": emulasi lama, posisi LP single-sided (deployLimitBuy).
 */
export async function deployOrder({ poolAddress, candidate, ev, amountBase }) {
  const mode = String(config.order.mode || "native").toLowerCase();
  const quote = String(config.wallet.baseAsset || "SOL").toUpperCase();

  if (mode !== "native") {
    const res = await deployLimitBuy({
      poolAddress,
      binsBelow: ev.range.binsBelow,
      binsAbove: ev.range.binsAbove,
      amountBase,
      strategy: config.order.strategyType,
    });
    return { ...res, pool: poolAddress, mode: "lp", depositAmount: Number(amountBase) };
  }

  const { pool, activeBin, binStep } = await loadPool(poolAddress);
  const X = pool.tokenX.mint, Y = pool.tokenY.mint;
  const xAddr = String(X.address), yAddr = String(Y.address);
  const xSym = String(X.symbol || "").toUpperCase();
  const ySym = String(Y.symbol || "").toUpperCase();

  // FIX: simbol mint di DLMM sering kosong ("undefined"), jadi perbandingan
  // simbol saja bisa membalik sisi bid/ask dan mendeposit TOKEN YANG SALAH.
  // Utamakan alamat mint; simbol cuma fallback.
  const KNOWN = {
    SOL: "So11111111111111111111111111111111111111112",
    USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  };
  const wantQuote = String(candidate?.quoteMint || KNOWN[quote] || "").trim();
  let quoteIsY;
  if (wantQuote && (wantQuote === xAddr || wantQuote === yAddr)) {
    quoteIsY = wantQuote === yAddr;
  } else if (xSym || ySym) {
    quoteIsY = ySym === quote;
  } else {
    quoteIsY = [KNOWN.SOL, KNOWN.USDC, KNOWN.USDT].includes(yAddr);
  }

  // Orientasi deposit:
  //  - quote di tokenY  → bid side (deposit Y), isi bin DI BAWAH harga (id negatif)
  //  - quote di tokenX  → ask side (deposit X), isi bin DI ATAS harga (id positif);
  //    saat harga naik ke bin itu, X ditukar jadi base (base murah per X).
  const isAskSide = !quoteIsY;
  const depositMint = quoteIsY ? pool.tokenY.mint : pool.tokenX.mint;
  const totalRaw = humanToRaw(amountBase, Number(depositMint.decimals));

  // Batas atas jumlah bin: tiap bin array menampung 70 bin, dan makin banyak bin
  // makin besar tx (dulu bisa "Transaction too large"). 40 bin aman + cukup
  // untuk range supertrend normal.
  const hardCap = Math.min(Number(config.order.maxBins || 69), 40);
  const nBins = Math.max(1, Math.min(hardCap, Number(ev.range.binsBelow) || 1));
  // Alokasi per bin mengikuti strategi (bid_ask / spot / curve).
  const weights = binWeights(config.order.strategyType, nBins);
  const parts = splitByWeights(totalRaw, weights);
  if (parts.every((x) => x.isZero())) throw new Error(`amount ${amountBase} ${quote} terlalu kecil untuk ${nBins} bin`);

  const bins = [];
  for (let i = 0; i < nBins; i++) {
    if (parts[i].isZero()) continue;
    bins.push({ id: isAskSide ? (i + 1) : -(i + 1), amount: parts[i].toString() });
  }
  bins.sort((a, b) => a.id - b.id); // SDK minta ascending

  const res = await placeLimitOrderNative({
    poolAddress,
    isAskSide,
    bins,
    relative: true,
  });

  return {
    ...res,
    pool: poolAddress,          // WAJIB: tanpa ini record state tanpa pool → crash saat management
    mode: "native",
    strategy: String(config.order.strategyType || "bid_ask"),
    side: isAskSide ? "ask" : "bid",
    position: res.limitOrder,   // dipakai sebagai kunci state (cancel target)
    binIds: bins.map((b) => b.id),
    binsBelow: isAskSide ? 0 : nBins,
    binsAbove: isAskSide ? nBins : 0,
    binStep,
    quoteMint: String(depositMint.address),
    quoteDecimals: Number(depositMint.decimals),
    depositAmount: Number(amountBase),  // dipakai hitung PnL settlement
  };
}




/**
 * Guard tambahan khusus jalur LIVE. Dipisah dari assertDeployFundsSafe supaya
 * DRY RUN tetap bisa mensimulasikan tanpa terblokir exposure/cooldown.
 */
export async function assertLiveGuards(candidate, amountBase) {
  const g = getGuard();
  if (g.haltedReason) throw new Error(`bot di-halt: ${g.haltedReason}`);

  const cap = Number(config.risk?.maxDeployTotal ?? 1);
  const open = activeOrders();
  const used = liveExposure(open);
  // FIX: dulu `open.length > 0 &&` bikin order PERTAMA selalu lolos cap
  // berapa pun besarnya. Cap harus berlaku mutlak.
  if (used + Number(amountBase) > cap) {
    throw new Error(`exposure ${used.toFixed(3)}+${amountBase} > cap ${cap}`);
  }

  const cdMs = Number(config.order.cooldownMinutes ?? 30) * 60_000;
  const since = Date.now() - Number(g.lastDeployAt || 0);
  // 0 menit = cooldown OFF (user bisa matikan dari menu Order)
  if (cdMs > 0 && g.lastDeployAt && since < cdMs) {
    throw new Error(`cooldown ${Math.round((cdMs - since) / 1000)}s lagi`);
  }

  const pf = await preflight({ poolAddress: candidate?.pool, amountBase });
  const bad = pf.checks.filter((x) => !x.ok);
  if (bad.length) throw new Error(`preflight: ${bad.map((x) => `${x.name} (${x.detail})`).join("; ")}`);
}

/** Guard balance sebelum deploy LIVE: solde quote + gas harus cukup. */
export async function assertDeployFundsSafe(candidate, ev, amountBase) {
  const { getConnection, getWallet, loadPool } = await import("./tools/dlmm.js");
  const { config } = await import("./config.js");
  const conn = getConnection();
  const wallet = getWallet();
  const bal = await conn.getBalance(wallet.publicKey);
  const gas = Number(config.risk?.gasReserve ?? 0.02);
  // order native: butuh quote token (bukan SOL) → cek ATA quote
  const quote = String(config.wallet.baseAsset || "SOL").toUpperCase();
  let enough = true;
  if (quote === "SOL") {
    enough = bal / 1e9 >= Number(amountBase) + gas;
  } else {
    const { pool: p } = await loadPool(candidate.pool).catch(() => ({}));
    // quote bisa di tokenX (orientasi ask) atau tokenY (orientasi bid) — pilih mint
    // yang simbolnya cocok dengan baseAsset; kalau simbol tidak tersedia pakai
    // tokenY lalu tokenX.
    const symOf = (t) => String(t?.mint?.symbol || "").toUpperCase();
    const match = [p?.tokenY, p?.tokenX].find((t) => symOf(t) === quote) || p?.tokenY || p?.tokenX;
    const quoteMint = match?.mint;
    if (quoteMint?.address) {
      const ata = (await import("@solana/spl-token")).getAssociatedTokenAddressSync(new (await import("@solana/web3.js")).PublicKey(quoteMint.address), wallet.publicKey);
      const ti = await conn.getTokenAccountBalance(ata).catch(() => null);
      const have = ti ? Number(ti.value?.uiAmount ?? 0) : 0;
      enough = have >= Number(amountBase);
    } else enough = false;
  }
  if (!enough) throw new Error(`saldo ${quote} tidak cukup untuk deploy ${amountBase} ${quote} (perlu +${gas} SOL gas)`);
  return { enough };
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
      // auto deploy — limit order NATIVE (mode=single-sided LP kalau config.order.mode = "lp")
      if (!config.ui.dryRun) {
        await assertDeployFundsSafe(c, ev, activeAmount());
        await assertLiveGuards(c, activeAmount());
      }
      const res = await deployOrder({ poolAddress: c.pool, candidate: c, ev, amountBase: activeAmount() });
      if (!config.ui.dryRun) recordDeploy(activeAmount());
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
      log("deploy", `AUTO DEPLOY ${c.name} ${res.mode} ${(res.position||"").slice(0, 8)} binsBelow ${res.binsBelow}`);
    } catch (e) {
      log("deploy_error", `${c.name}: ${e.message}`);
      results.push({ name: c.name, pool: c.pool, ok: false, reason: e.message });
    } finally {
      inFlight.delete(mint);
    }
  }
  return { total, candidates: candidates.length, filtered_examples, results };
}


/** Tutup limit order native: cancel semua bin lalu close akun (reclaim rent). */
export async function closeNativeOrder({ poolAddress, limitOrderAddress, order = null }) {
  const txs = [];
  // Batch: refresh on-chain supaya hanya bin yang MASIH unfilled di-cancel.
  // Bin yang sudah terisi penuh akan error "InvalidCancelLimitOrderParameters".
  const list = await getLimitOrdersNative(poolAddress, { fresh: true }).catch(() => []);
  const mine = list.find((x) => x.limitOrder === limitOrderAddress);
  // CLOSE = cancel SEMUA bin yang ada di akun limit order, bukan sebagian.
  // Sumber daftar: binData on-chain (semua bin, apa pun statusnya) → fallback
  // resolvedBinIds (absolut). JANGAN pernah pakai order.binIds (itu offset
  // relatif thd activeBin → bukan bin id pool).
  // Bin yang kelewatan -> akun tidak kosong -> closeLimitOrderIfEmpty gagal ->
  // sisa bin nyangkut & kelihatan "masih terbuka" di Meteora.
  const binData = mine?.limitOrderBinData || [];
  const chainAll = (mine?.binIds || binData.map((b) => b.binId) || [])
    .map((n) => Number(n)).filter((n) => Number.isFinite(n));
  const chainAllFilled = binData
    .filter((b) => !b.empty && Number(b.swappedAmountX) + Number(b.swappedAmountY) > 0).length;
  const chainAllOpen = binData
    .filter((b) => !b.empty && Number(b.unfilledAmountX) + Number(b.unfilledAmountY) > 0).length;
  const fallbackIds = (order?.resolvedBinIds || []).map((n) => Number(n)).filter((n) => Number.isFinite(n));
  const filledBinIds = binData
    .filter((b) => !b.empty && Number(b.swappedAmountX) + Number(b.swappedAmountY) > 0).map((b) => Number(b.binId));
  const unfilledBinIds = binData
    .filter((b) => !b.empty && Number(b.unfilledAmountX) + Number(b.unfilledAmountY) > 0).map((b) => Number(b.binId));
  // WAJIB ascending (program LB_CLMM: turun/acak = AnchorError 6107).
  const binIds = [...new Set(chainAll.length ? chainAll : fallbackIds)].sort((a, b) => a - b);
  if (binIds.length) {
    log("exit", `cancel ${binIds.length} bin (SEMUA) @${binIds.join(",")} of ${limitOrderAddress.slice(0, 8)} (filled ${chainAllFilled} + open ${chainAllOpen}, from ${chainAll.length ? "on-chain binData" : "resolvedBinIds"})`);
    try {
      const c = await cancelLimitOrderNative({ poolAddress, limitOrderAddress, binIds });
      txs.push(c.tx);
    } catch (e) {
      // expired ≠ gagal: cancel bisa sudah finalized on-chain. Kalau akun
      // masih listed, retry; kalau sudah hilang, lanjut close.
      const still = await getLimitOrdersNative(poolAddress, { fresh: true }).catch(() => []);
      if (still.some((x) => x.limitOrder === limitOrderAddress)) {
        const c2 = await cancelLimitOrderNative({ poolAddress, limitOrderAddress, binIds });
        txs.push(c2.tx);
      } else {
        log("exit", `cancel ${limitOrderAddress.slice(0, 8)} sebenarnya sudah masuk (expired tapi finalized)`);
      }
    }
  } else {
    log("exit", `tidak ada bin berisi di ${limitOrderAddress.slice(0, 8)} — langsung close`);
  }
  // Belt-and-braces: kalau masih ada bin dengan sisa unfilled (cancel parsial),
  // cancel sisanya SEBELUM close supaya akun benar-benar kosong.
  for (let pass = 0; pass < 2; pass++) {
    const fresh = await getLimitOrdersNative(poolAddress, { fresh: true }).catch(() => []);
    const cur = fresh.find((x) => x.limitOrder === limitOrderAddress);
    if (!cur) break;
    const left = (cur.openBinIds || []).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    if (!left.length) break;
    log("exit", `cancel sisa ${left.length} bin @${left.join(",")} (pass ${pass + 2})`);
    try {
      const c3 = await cancelLimitOrderNative({ poolAddress, limitOrderAddress, binIds: left });
      txs.push(c3.tx);
    } catch (e) {
      log("exit", `cancel sisa gagal: ${String(e.message).slice(0, 120)}`);
      break;
    }
  }
  try {
    const cl = await closeLimitOrderNative({ poolAddress, limitOrderAddress });
    txs.push(cl.tx);
  } catch (e) {
    log("exit", `closeLimitOrderIfEmpty dilewati: ${e.message}`);
  }
  // VERIFIKASI: order boleh dianggap closed hanya kalau akunnya
  // benar-benar hilang dari pool. Kalau masih ada, lempar error —
  // management akan retry, bukan nyimpen "closed" palsu.
  await new Promise((r) => setTimeout(r, 2500));
  const recheck = await getLimitOrdersNative(poolAddress, { fresh: true }).catch(() => []);
  if (recheck.some((x) => x.limitOrder === limitOrderAddress)) {
    throw new Error(`closeNativeOrder: akun ${limitOrderAddress.slice(0, 8)} masih listed di pool setelah cancel+close`);
  }
  return { txs };
}

/**
 * PnL nyata satu limit order native, dihitung dari state ON-CHAIN
 * (bukan cuma harga pool). Inilah angka yang dipakai TP/SL.
 *
 * returnedPct = (quote yang sudah didapat + sisa quote kalau dibatalkan)
 *               / quote yang didepositkan - 1, dalam persen.
 */
/**
 * Harga dari SDK (getPriceOfBinByBinId / pool.getActiveBin) dihitung dari
 * ratio RAW unit: Y_raw per X_raw. Untuk dipakai bersama angka human
 * (swapped 29.19 token, deposit 0.05 SOL) harus dikoreksi desimal:
 *   price_human = price_raw * 10^(decX - decY)
 * Tanpa koreksi ini nilai X terdongkrak 10^3 dan PnL meledak (7363%).
 */
export function humanPrice(priceRaw, decX, decY) {
  const v = Number(priceRaw);
  if (!Number.isFinite(v) || v <= 0) return null;
  return v * Math.pow(10, Number(decX) - Number(decY));
}

export async function settlementOfNative(order) {
  const poolAddress = order.pool;
  const limitOrderAddress = order.limitOrder || order.position;
  const list = await getLimitOrdersNative(poolAddress).catch(() => []);
  const mine = list.find((x) => x.limitOrder === limitOrderAddress);
  if (!mine) return null;

  const { pool, price } = await loadPool(poolAddress);
  const X = pool.tokenX.mint, Y = pool.tokenY.mint;
  // settlementOfNative adalah fungsi pure-ish: order.quoteMint tidak selalu
  // diisi saat deploy native, tapi engine deployOrder menyimpan totalDeposit.
  // Jangan menebak quote dari dX/dY mentah (bug TDZ lama). Tentukan dari
  // simbol wallet base asset via config, fallback ke sisi bertanda deposit.
  let qMint = String(order.quoteMint || "");
  if (!qMint) {
    const quoteSym = String(config.wallet.baseAsset || "SOL").toUpperCase();
    const symOf = (t) => String(t?.mint?.symbol || "").toUpperCase();
    if (symOf(X) === quoteSym) qMint = String(X.address);
    else if (symOf(Y) === quoteSym) qMint = String(Y.address);
  }
  // harga human = quote per base (sudah dikoreksi desimal X vs Y)
  const priceXY = humanPrice(price, X.decimals, Y.decimals);
  if (!priceXY) return null;

  // FIX: swapped/unfilled datang dalam DUA satuan berbeda (token X dan Y).
  // Sebelumnya dicampur apa adanya (29 token base + 0.05 SOL) sehingga PnL
  // meledak jadi 58385%. Semua dinilai dulu ke satuan QUOTE pakai harga pool.
  const n = (v) => Number(v || 0);
  const sX = n(mine.totalSwappedAmountX), sY = n(mine.totalSwappedAmountY);
  const uX = n(mine.totalUnfilledAmountX), uY = n(mine.totalUnfilledAmountY);
  const dX = n(mine.totalDepositAmountX), dY = n(mine.totalDepositAmountY);
  const fX = n(mine.totalFilledAmountX), fY = n(mine.totalFilledAmountY);
  const feeX = n(mine.totalFeeAmountX), feeY = n(mine.totalFeeAmountY);

  // nilai dalam quote (Y): X dikonversi via priceXY
  const inQuote = (x, y) => (qMint === String(Y.address) || !qMint ? y + x * priceXY : x + y / priceXY);

  const depositQuote = inQuote(dX, dY);
  const valueQuote = inQuote(sX + uX, sY + uY);
  const filledQuote = inQuote(fX, fY);
  const feeQuote = inQuote(feeX, feeY);
  if (!(depositQuote > 0)) return null;

  const pct = ((valueQuote - depositQuote) / depositQuote) * 100;
  return {
    depositQuote: Number(depositQuote.toFixed(6)),
    valueQuote: Number(valueQuote.toFixed(6)),
    filledQuote: Number(filledQuote.toFixed(6)),
    feeQuote: Number(feeQuote.toFixed(6)),
    returnedPct: Number(pct.toFixed(3)),
    filledPct: Number(((filledQuote / depositQuote) * 100).toFixed(2)),
    priceXY,
    limitOrderData: mine,
  };
}


/**
 * Tutup order secara MANUAL dari Telegram.
 * @param {number} id            id order di state
 * @param {object} opts
 * @param {boolean} [opts.swap]  true = setelah tutup, jual sisa token base ke quote
 * @param {string} [opts.reason]
 * @returns {Promise<{closed:boolean, txs:string[], swap:object|null, pnlPct:number|null, error?:string}>}
 */
export async function closeOrderManual(id, { swap = false, reason = "manual" } = {}) {
  const { getState } = await import("./state.js");
  const all = Object.values(getState().orders || {});
  const o = all.find((x) => Number(x.id) === Number(id));
  if (!o) throw new Error(`order #${id} tidak ditemukan`);
  if (o.closed) throw new Error(`order #${id} sudah ditutup`);

  const settlement = o.mode === "native" ? await settlementOfNative(o).catch(() => null) : null;

  // 1) tutup posisi / limit order
  const res = o.mode === "native"
    ? await closeNativeOrder({ poolAddress: o.pool, limitOrderAddress: o.limitOrder || o.position, order: o })
    : await closePosition({ positionAddress: o.position, poolAddress: o.pool });

  // 2) opsional: swap sisa token base → quote
  let swapRes = null;
  let swapError = null;
  if (swap) {
    try {
      swapRes = await swapBaseTokenToQuote(o);
    } catch (e) {
      swapError = e.message;
      log("swap_error", `order #${o.id}: ${e.message}`);
    }
  }

  // PnL REAL: kalau swap sukses, hitung dari quote yang benar2 kembali ke wallet
  // (bandingkan dengan deposit). Kalau swap tidak diminta/tidak ada, pakai settlement MTM.
  const pnlPct = computeRealizedPnl(o, swapRes, settlement);

  const result = { txs: res.txs, pnlPct, settlement, swap: swapRes };
  closeOrder(o.id, reason, result);
  log("exit", `order #${o.id} ${o.name} ditutup manual${swapRes ? ` + swap ${swapRes.signature.slice(0, 12)}` : swapError ? ` (swap gagal: ${swapError})` : ""}`);
  await notifyClosed({ id: o.id, name: o.name, reason, pnlPct, txs: res.txs, swap: swapRes, error: swapError });
  return { closed: true, txs: res.txs, swap: swapRes, swapError, pnlPct, settlement };
}

/** Cari total saldo satu mint di semua token account milik wallet (bukan cuma ATA default). */
async function walletBalanceForMint(conn, wallet, mint) {
  const { PublicKey } = await import("@solana/web3.js");
  const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
  const ata = getAssociatedTokenAddressSync(new PublicKey(mint), wallet.publicKey);
  try {
    const b = await conn.getTokenAccountBalance(ata);
    if (Number(b?.value?.amount || 0) > 0) return { ata, raw: b.value.amount, ui: b.value.uiAmount };
  } catch { /* ATA belum ada */ }
  const accs = await conn.getTokenAccountsByOwner(wallet.publicKey, { mint: new PublicKey(mint) }).catch(() => ({ value: [] }));
  for (const a of accs.value) {
    const b = await conn.getTokenAccountBalance(a.pubkey).catch(() => null);
    if (b && Number(b.value?.amount || 0) > 0) return { ata: a.pubkey, raw: b.value.amount, ui: b.value.uiAmount };
  }
  return null;
}

/** PnL realisasi dari hasil swap (kalau swap sukses), selain itu fallback settlement MTM. */
function computeRealizedPnl(order, swapRes, settlement) {
  if (swapRes && Number(swapRes.outAmount) > 0 && Number(swapRes.inAmount) > 0) {
    const dep = Number(order.depositAmount || 0);
    const dec = Number(order.quoteDecimals || 9);
    const outUi = Number(swapRes.outAmount) / (10 ** dec);
    if (dep > 0 && outUi > 0) return Number((((outUi - dep) / dep) * 100).toFixed(2));
  }
  return settlement && Number.isFinite(Number(settlement.returnedPct)) ? Number(settlement.returnedPct) : null;
}

/** Jual seluruh saldo token base milik pool ke quote (SOL/USDC) via Jupiter. */
export async function swapBaseTokenToQuote(order) {
  const { executeSwap, QUOTE_MINT } = await import("./tools/swap.js");
  const { getConnection } = await import("./tools/dlmm.js");
  const { pool } = await loadPool(order.pool);

  const quoteSym = String(config.wallet.baseAsset || "SOL").toUpperCase();
// Quote HARUS dari order (bisa USDC walau config sekarang SOL), bukan config global.
  const qMintOrder = String(order.quoteMint || "");
  const fallbackQuote = String(QUOTE_MINT[quoteSym] || QUOTE_MINT.SOL);
  const quoteAddr = qMintOrder || fallbackQuote;
  const quoteLabel = qMintOrder === QUOTE_MINT.USDC ? "USDC" : qMintOrder === QUOTE_MINT.SOL ? "SOL" : quoteSym;
  const baseMint = String(order.baseMint || (String(pool.tokenX.mint.address) === quoteAddr ? pool.tokenY.mint.address : pool.tokenX.mint.address));
  if (baseMint === quoteAddr) throw new Error("token base sama dengan quote — tidak perlu swap");

  const conn = getConnection();
  const wallet = getWallet();
  // Saldo base token bisa mendarat di ATA mana pun (tergantung SDK/token-2022), jadi
  // scan SEMUA token account wallet, bukan cuma ATA default. Baca ulang beberapa kali
  // karena saldo baru muncul SETELAH tx close terkonfirmasi (RPC mungkin masih state lama).
  let found = null;
  for (let i = 0; i < 5 && !found; i++) {
    found = await walletBalanceForMint(conn, wallet, baseMint);
    if (!found && i < 4) await new Promise((r) => setTimeout(r, 1500));
  }
  if (!found) {
    throw new Error("saldo token base 0 setelah close — tidak ada yang bisa di-swap (mungkin order belum terisi sama sekali)");
  }
  const raw = found.raw;

  log("swap", `order #${order.id}: jual ${raw} raw token base ${baseMint.slice(0, 8)} → ${quoteLabel}`);
  return executeSwap({ inputMint: baseMint, outputMint: quoteAddr, amountRaw: raw });
}

/**
 * Ubah TP/SL satu order (persen). Nilai disimpan per order sehingga tidak
 * mengubah setting global maupun order lain.
 */
export async function setOrderTPSL(id, { takeProfitPct = null, stopLossPct = null } = {}) {
  const { getState } = await import("./state.js");
  const o = Object.values(getState().orders || {}).find((x) => Number(x.id) === Number(id));
  if (!o) throw new Error(`order #${id} tidak ditemukan`);

  const patch = {};
  if (takeProfitPct != null) {
    const v = Number(takeProfitPct);
    if (!Number.isFinite(v) || v <= 0) throw new Error("TP harus angka > 0");
    patch.takeProfitPct = v;
  }
  if (stopLossPct != null) {
    const v = Number(stopLossPct);
    if (!Number.isFinite(v)) throw new Error("SL harus angka");
    if (v >= 0) throw new Error("SL harus negatif (mis. -5)");
    patch.stopLossPct = v;
  }
  if (!Object.keys(patch).length) throw new Error("tidak ada nilai TP/SL yang diubah");

  await updateOrder(o.id, patch);
  log("exit", `order #${o.id} TP/SL → ${patch.takeProfitPct ?? o.takeProfitPct}% / ${patch.stopLossPct ?? o.stopLossPct}%`);
  return { id: o.id, takeProfitPct: patch.takeProfitPct ?? o.takeProfitPct, stopLossPct: patch.stopLossPct ?? o.stopLossPct };
}

/**
 * Deteksi strategi bin dari DISTRIBUSI NYATA on-chain, bukan dari label/config.
 * Dipakai untuk order yang dibuat sebelum fitur strategi ada (tidak punya
 * jejak `strategy` di record). Menebak dari config saat ini menyesatkan.
 *
 *   spot    : semua bin deposit sama (rasio max/min < 1.05)
 *   bid_ask : menurun dari bin terdekat harga ke terjauh
 *   curve   : puncak di tengah, turun ke dua ujung
 */
export function detectStrategy(bins, { tolerance = 0.05 } = {}) {
  const rows = (bins || []).filter((b) => Number(b.deposit) > 0);
  if (rows.length < 3) return null;

  const dep = rows.map((b) => Number(b.deposit));
  const min = Math.min(...dep), max = Math.max(...dep);
  if (!(max > 0)) return null;

  // 1) rata?
  if (max / min <= 1 + tolerance) return "spot";

  // urutkan per binId (harga naik). Tanpa tahu harga aktif, bid_ask dikenali
  // dari bentuk MONOTON: berat mengumpul di satu ujung, menurun ke ujung lain.
  const sorted = [...rows].sort((a, b) => a.binId - b.binId);
  const w = sorted.map((b) => Number(b.deposit));
  const n = w.length;

  const monotonic = (arr) => {
    let inc = 0, dec = 0;
    for (let i = 1; i < arr.length; i++) {
      if (arr[i] >= arr[i - 1] * 0.98) inc++;
      if (arr[i] <= arr[i - 1] * 1.02) dec++;
    }
    return { inc: inc / (arr.length - 1), dec: dec / (arr.length - 1) };
  };

  const { inc, dec } = monotonic(w);
  const edgeRatio = Math.max(w[0], w[n - 1]) / Math.min(w[0], w[n - 1]);

  // 2) berat di satu ujung = bid_ask
  if ((dec >= 0.8 || inc >= 0.8) && edgeRatio > 1.15) return "bid_ask";

  // 3) lonceng: puncak di TENGAH dan menurun ke DUA ujung (curve).
  //    Syarat diperketat supaya data tak beraturan tidak salah dikira curve.
  const peakIdx = w.indexOf(Math.max(...w));
  const peak = w[peakIdx];
  const centerLo = Math.floor(n * 0.3), centerHi = Math.ceil(n * 0.7);
  const bothEdgesLow = w[0] < peak * 0.9 && w[n - 1] < peak * 0.9;

  const sideDescends = (arr) => {
    if (arr.length < 2) return true;
    let ok = 0;
    for (let i = 1; i < arr.length; i++) if (arr[i] <= arr[i - 1] * 1.05) ok++;
    return ok / (arr.length - 1) >= 0.7;
  };
  const left = w.slice(0, peakIdx + 1).reverse(); // dari puncak ke kiri
  const right = w.slice(peakIdx);                 // dari puncak ke kanan

  if (peakIdx >= centerLo && peakIdx <= centerHi && bothEdgesLow
      && sideDescends(left) && sideDescends(right)) return "curve";

  return null;
}

/**
 * Snapshot lengkap satu order untuk tampilan Telegram: harga range, status fill,
 * PnL on-chain, jarak ke range, umur order.
 */
export async function orderSnapshot(order) {
  const out = {
    id: order.id, name: order.name, mode: order.mode || "lp",
    // Order lama (dibuat sebelum dukungan strategi) tidak punya jejak strategi.
    // Jangan pakai config saat ini — itu menyesatkan, karena isi bin on-chain
    // mengikuti setting SAAT DEPLOY. Tampilkan null agar UI menulis "?".
    side: order.side || null,
    strategy: order.strategy || null,   // diisi deteksi setelah data bin terbaca
    depositAmount: Number(order.depositAmount ?? order.amountBase ?? 0),
    quote: String(config.wallet.baseAsset || "SOL").toUpperCase(),
    createdAt: order.createdAt, pool: order.pool,
    limitOrder: order.limitOrder || order.position,
    supertrend: order.supertrend, entryPrice: order.entryPrice,
    timeframe: order.timeframe, highestPnlPct: order.highestPnlPct ?? 0,
    binStep: null, activeBinId: null, priceNow: null,
    rangeLow: null, rangeHigh: null, distancePct: null,
    filledPct: null, pnlPct: null, binsPlaced: order.binIds?.length ?? null,
    pnlQuote: null, pnlQuoteUnit: "SOL",
    takeProfitPct: (order.takeProfitPct ?? config.exit.takeProfitPct) != null ? Number(order.takeProfitPct ?? config.exit.takeProfitPct) : null,
    stopLossPct: (order.stopLossPct ?? config.exit.stopLossPct) != null ? Number(order.stopLossPct ?? config.exit.stopLossPct) : null,
    binsBelow: order.binsBelow, binsAbove: order.binsAbove, error: null,
  };

  try {
    const { pool, activeBin, binStep, price } = await loadPool(order.pool);
    out.binStep = binStep;
    out.activeBinId = activeBin.binId;
    out.priceNow = price;

    out.priceNow = humanPrice(price, pool.tokenX.mint.decimals, pool.tokenY.mint.decimals);

    if (order.mode === "native") {
      const st = await settlementOfNative(order).catch(() => null);
      if (st) { out.pnlPct = st.returnedPct; out.filledPct = st.filledPct; out.settlement = st; }
      // PnL dalam satuan quote (SOL/USDC) dari settlement on-chain
        const pnlQuote = st && Number.isFinite(st.valueQuote)
          ? Number((st.valueQuote - st.depositQuote).toFixed(6))
          : (s.pnlPct != null ? Number((s.depositAmount * s.pnlPct / 100).toFixed(6)) : null);
        out.pnlQuote = pnlQuote;
const qSym = String(order.quoteMint || "").toLowerCase() === String(pool.tokenY.mint.address).toLowerCase() ? "USDC" : "SOL";
        out.pnlQuoteUnit = String(order.quoteUnit || qSym).toUpperCase();

      // Peta per bin untuk bar visual: mana yang sudah terisi, mana yang belum.
      // Sumbernya limitOrderBinData on-chain (bukan estimasi).
      const decX = pool.tokenX.mint.decimals, decY = pool.tokenY.mint.decimals;
      const priceOfBin = (id) => humanPrice(getPriceOfBinByBinId(id, binStep).toString(), decX, decY);
      const bd = (st?.limitOrderData?.limitOrderBinData || [])
        .map((b) => {
          const dep = Number(b.depositAmountX || 0) + Number(b.depositAmountY || 0);
          const unf = Number(b.unfilledAmountX || 0) + Number(b.unfilledAmountY || 0);
          const filled = Math.max(0, dep - unf);
          const binId = Number(b.binId);
          return {
            binId,
            deposit: dep,           // jumlah yang dialokasikan ke bin ini
            filledPct: dep > 0 ? Math.round((filled / dep) * 100) : 0,
            empty: Boolean(b.empty) || unf <= 0,
            price: Number.isFinite(binId) ? priceOfBin(binId) : null,
            isActive: binId === activeBin.binId,
          };
        })
        .filter((b) => Number.isFinite(b.binId))
        .sort((a, b) => a.binId - b.binId);

      out.bins = bd;
      // record lama tidak menyimpan strategi → simpulkan dari distribusi nyata
      if (!out.strategy) out.strategy = detectStrategy(bd);
      out.strategyDetected = !order.strategy && Boolean(out.strategy);
      out.binsFilled = bd.filter((b) => b.filledPct >= 100).length;
      out.binsPartial = bd.filter((b) => b.filledPct > 0 && b.filledPct < 100).length;
      // indeks bin terdekat dengan active bin (posisi harga sekarang di dalam bar)
      const act = activeBin.binId;
      out.activeBinPos = bd.length
        ? bd.reduce((best, b, i) => (Math.abs(b.binId - act) < Math.abs(bd[best].binId - act) ? i : best), 0)
        : 0;
      // harga di atas range = belum masuk (BID belum kena); di bawah = sudah lewat
      out.priceAboveRange = bd.length ? act > bd[bd.length - 1].binId : null;
      out.priceBelowRange = bd.length ? act < bd[0].binId : null;

      // Range HARUS dari harga bin ABSOLUT (bd sudah berisi harga per bin).
      // order.binIds disimpan relatif terhadap active bin SAAT DEPLOY, dan
      // active bin bergeser seiring harga — memakai activeBin.binId + offset
      // membuat label atas/bawah meleset beberapa bin.
      const absPrices = bd.map((b) => b.price).filter((x) => Number.isFinite(x) && x > 0);
      if (absPrices.length) {
        out.rangeLow = Math.min(...absPrices);
        out.rangeHigh = Math.max(...absPrices);
        const nearest = bd.reduce(
          (best, b) => (Math.abs(b.binId - act) < Math.abs(best.binId - act) ? b : best),
          bd[0],
        );
        if (out.priceNow > 0 && Number.isFinite(nearest?.price)) {
          out.distancePct = Number((((nearest.price - out.priceNow) / out.priceNow) * 100).toFixed(3));
        }
      }

      // Harga acuan TP/SL: hanya bagian yang SUDAH terisi yang ikut bergerak.
      // Modal yang belum terpakai tetap utuh sebagai quote, jadi TP/SL butuh
      // pergerakan harga yang jauh lebih besar kalau fill masih kecil.
      if (st && st.filledQuote > 0 && out.priceNow > 0) {
        const unfilled = Math.max(0, st.depositQuote - st.filledQuote);
        const fracFor = (targetPct) => (st.depositQuote * (1 + targetPct / 100) - unfilled) / st.filledQuote - 1;
        const tp = out.takeProfitPct, sl = out.stopLossPct;
        if (tp != null) {
          out.tpMovePct = Number((fracFor(tp) * 100).toFixed(2));
          out.tpPrice = out.priceNow * (1 + fracFor(tp));
        } else { out.tpMovePct = null; out.tpPrice = null; }
        if (sl != null) {
          out.slMovePct = Number((fracFor(sl) * 100).toFixed(2));
          out.slPrice = out.priceNow * (1 + fracFor(sl));
        } else { out.slMovePct = null; out.slPrice = null; }
      }
    }
    if (out.pnlPct == null && Number(order.entryPrice) > 0 && out.priceNow > 0) {
      out.pnlPct = Number((((out.priceNow - Number(order.entryPrice)) / Number(order.entryPrice)) * 100).toFixed(3));
    }
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

/** Monitor order aktif: hitung PnL kasar, cek TP/SL/trailing. */


const NOTIFY_STATE_PATH = repoPath("notify-state.json");

/**
 * Notifikasi saat TIDAK ADA posisi terbuka (slot kosong).
 * Edge-triggered: kirim SEKALI saat transisi ada -> kosong (atau saat boot
 * dalam kondisi kosong), lalu reset penanda begitu ada posisi baru.
 * Mencegah spam tiap 5 menit dari cron management.
 */
export async function notifyNoOpenPosition({ force = false } = {}) {
  try {
    const { activeOrders } = await import("./state.js");
    const open = activeOrders();
    let st = {};
    try { st = JSON.parse(fs.readFileSync(NOTIFY_STATE_PATH, "utf8")); } catch { st = {}; }

    if (open.length > 0) {
      if (st.noOpenNotifiedAt) {
        st.noOpenNotifiedAt = null;
        fs.writeFileSync(NOTIFY_STATE_PATH, JSON.stringify(st, null, 2));
      }
      return { sent: false, reason: "has-open" };
    }
    if (!force && st.noOpenNotifiedAt) return { sent: false, reason: "already-notified" };

    const { sendMessage } = await import("./telegram.js");
    const quote = String(config.wallet.baseAsset || "SOL").toUpperCase();
    const text = [
      `📂 <b>Belum ada posisi terbuka</b>`,
      ``,
      `Slot: 0/${config.order.maxOrders} · modal ${activeAmount()} ${quote} per order`,
      `Screening aktif cari pair ${(config.screening.quoteAssets || [quote]).join("/")} volume rame yang belum sentuh Supertrend (${config.supertrend.untouchedCandles} candle, ${normalizeTimeframe(config.supertrend.timeframe)}).`,
      ``,
      `Notifikasi ini hanya dikirim sekali sampai ada posisi baru.`,
    ].join("\n");
    await sendMessage(text);
    st.noOpenNotifiedAt = new Date().toISOString();
    fs.writeFileSync(NOTIFY_STATE_PATH, JSON.stringify(st, null, 2));
    log("notify", "posisi kosong — notifikasi dikirim");
    return { sent: true };
  } catch (e) {
    log("notify_error", `gagal notifikasi posisi kosong: ${e.message}`);
    return { sent: false, reason: e.message };
  }
}

export async function runManagementCycle() {
  if (!config.schedule.autoTradingEnabled) return { skipped: true };
  const orders = activeOrders();
  const reports = [];
  for (const o of orders) {
    try {
      const { pool, price } = await loadPool(o.pool);
      const entry = Number(o.entryPrice || 0);
      // loadPool.price adalah harga RAW SDK (Y_raw/X_raw). entryPrice
      // tersimpan sebagai harga HUMAN dari indikator. Sebelum patch, engine
      // membandingkan raw vs human: TTWO 3501 vs 3.53 = +99,852% → TP palsu.
      const priceHuman = humanPrice(price, pool.tokenX.mint.decimals, pool.tokenY.mint.decimals);
      if (!(entry > 0) || !(priceHuman > 0)) continue;

      // PnL: untuk limit order native pakai settlement on-chain (uang nyata);
      // kalau belum fully filled, fallback mark-to-market HUMAN.
      let pnlPct = ((priceHuman - entry) / entry) * 100;
      let settlement = null;
      if (o.mode === "native") {
        settlement = await settlementOfNative(o).catch(() => null);
        if (settlement) {
          // returnedPct = (sisa quote dibatalkan + hasil swap) / deposit - 1.
          // Kalau order BELUM fill penuh, angka ini didominasi sisa quote yang
          // belum dipakai → selalu ~0%, bikin TP/SL tak pernah kena.
          // Untuk order belum terisi penuh: pakai mark-to-market harga pool
          // terhadap entry (konsisten dengan def PnL bot limit order).
          if (Number(settlement.filledPct) >= 100) pnlPct = settlement.returnedPct;
        }
      }

      // update trailing high
      let highest = Math.max(Number(o.highestPnlPct || 0), pnlPct);
      if (highest !== o.highestPnlPct) await updateOrder(o.id, { highestPnlPct: highest });

      // TP/SL per order (bisa diubah dari menu Manage), fallback ke config global.
      // null = OFF. JANGAN pakai Number(null) -> 0: itu bikin SL "off" malah
      // menutup posisi tiap kali pnl <= 0 (kasus TTWO-SOL #20, pnl -0.058%).
      const pctOf = (v, fb) => { const x = v != null ? v : fb; return x == null ? null : Number(x); };
      const tpRaw = pctOf(o.takeProfitPct, config.exit.takeProfitPct);
      const slRaw = pctOf(o.stopLossPct, config.exit.stopLossPct);
      const tp = Number.isFinite(tpRaw) ? tpRaw : null;
      const sl = Number.isFinite(slRaw) ? slRaw : null;

      let shouldClose = null;
      if (tp != null && pnlPct >= tp) shouldClose = "takeProfit";
      else if (sl != null && pnlPct <= sl) shouldClose = "stopLoss";
      else if (config.exit.trailingEnabled && config.exit.trailingTriggerPct != null && highest >= config.exit.trailingTriggerPct && (highest - pnlPct) >= config.exit.trailingDropPct) {
        shouldClose = "trailing";
      }

      if (shouldClose) {
        const res = o.mode === "native"
          ? await closeNativeOrder({ poolAddress: o.pool, limitOrderAddress: o.limitOrder || o.position, order: o })
          : await closePosition({ positionAddress: o.position, poolAddress: o.pool });
        // Auto-close juga harus menguangkan token base (swap) kalau diaktifkan,
        // biar PnL yang dilaporkan = realisasi, bukan mark-to-market.
        let swapRes = null, swapError = null;
        // autoSwap berlaku untuk SEMUA mode (native & lp): LP yang ditutup
        // mengembalikan token base ke wallet juga, jadi wajib dijual biar PnL
        // yang dilaporkan = realisasi.
        if (config.exit.autoSwap) {
          try {
            swapRes = await swapBaseTokenToQuote(o);
          } catch (e) {
            swapError = e.message;
            log("swap_error", `order #${o.id} ${o.name}: ${e.message}`);
          }
        }
        const realizedPnl = computeRealizedPnl(o, swapRes, settlement);
        const result = { txs: res.txs, pnlPct: realizedPnl, settlement, swap: swapRes, swapError };
        closeOrder(o.id, shouldClose, result);
        const pnlShow = realizedPnl != null ? Number(realizedPnl) : pnlPct;
        reports.push({ id: o.id, name: o.name, closed: shouldClose, pnlPct: pnlShow, txs: res.txs, settlement, swapError });
        log("exit", `${o.name} closed by ${shouldClose} pnl ${pnlShow}%${swapError ? ` (swap gagal: ${swapError})` : ""}`);
        await notifyClosed({ id: o.id, name: o.name, reason: shouldClose, pnlPct: pnlShow, txs: res.txs, swap: swapRes, error: swapError });
      } else {
        reports.push({
          id: o.id, name: o.name, pnlPct: Number(pnlPct.toFixed(2)), highest: Number(highest.toFixed(2)),
          native: o.mode === "native", filledPct: settlement?.filledPct ?? null,
          takeProfitPct: tp, stopLossPct: sl,
        });
      }
    } catch (e) {
      log("mgmt_error", `order #${o.id} ${o.name}: ${e.message}`);
      reports.push({ id: o.id, name: o.name, error: e.message });
      const fails = Number(o.close_fail_count || 0) + 1;
      await updateOrder(o.id, { close_fail_count: fails });
      // Anti-spam: notif close-error cuma sekali per 3 kegagalan beruntun.
      if (fails === 1 || fails % 3 === 0) {
        await notifyClosed({ id: o.id, name: o.name, reason: `close-error x${fails}`, pnlPct: null, error: e.message });
      }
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

  const ev = { range, price: ind.price, supertrend: ind.supertrend.value, timeframe: tf, direction: ind.supertrend.direction };
  if (!config.ui.dryRun) {
    await assertDeployFundsSafe(pool, ev, amount ?? activeAmount());
    await assertLiveGuards(pool, amount ?? activeAmount());
  }
  const res = await deployOrder({ poolAddress: address, candidate: pool, ev, amountBase: amount ?? activeAmount() });
  if (!config.ui.dryRun) recordDeploy(amount ?? activeAmount());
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
      id: o.id, name: o.name, pool: o.pool.slice(0, 10), position: String(o.position || "").slice(0, 10),
      mode: o.mode || "lp", side: o.side || null,
      binsBelow: o.binsBelow, binsAbove: o.binsAbove, supertrend: o.supertrend,
      entryPrice: o.entryPrice, timeframe: o.timeframe, highestPnlPct: o.highestPnlPct,
    })),
    recentClosed: closedOrders(5).map((o) => ({ id: o.id, name: o.name, reason: o.closeReason, pnl: o.closeResult?.pnlPct ?? null })),
  };
}
