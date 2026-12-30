// Limit order NATIVE Meteora DLMM (bukan emulasi LP single-sided).
// SDK @meteora-ag/dlmm >= 1.9.17: pool.placeLimitOrder / cancelLimitOrder /
// closeLimitOrderIfEmpty / getLimitOrderByUserAndLbPair / quoteCreateLimitOrder.
//
// Model on-chain: limit_order account adalah KEYPAIR baru (IDL: signer: true),
// jadi tiap order punya keypair sendiri + kepemilikan owner di dalamnya.

import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { createRequire } from "module";
const _req = createRequire(import.meta.url);
const _DLMM = _req("@meteora-ag/dlmm");
const { deriveBinArray, getBinArrayInfoForNonContiguousBinIds } = _DLMM;
import BN from "bn.js";
import { log } from "../logger.js";
import { config } from "../config.js";
import { getConnection, getWallet, loadPool, invalidatePool, applyPriorityFee } from "./dlmm.js";
import { getPinnedConnection } from "./rpc-rotator.js";

async function sendAndConfirm(tx, signers, label, { retries = 3 } = {}) {
  const conn = getPinnedConnection(process.env.RPC_URL);
  if (config.ui?.dryRun) throw new Error(`DRY RUN — tx "${label || "tx"}" tidak dikirim`);
  applyPriorityFee(tx);
  tx.feePayer = getWallet().publicKey;

  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    // blockhash FINALIZED: lastValidBlockHeight jauh lebih panjang,
    // tx tidak expired sebelum sempat masuk block.
    const bh = await conn.getLatestBlockhash("finalized");
    tx.recentBlockhash = bh.blockhash;
    // JANGAN set tx.signature — di web3.js v1 itu getter-only, assignment
    // melempar "Cannot set property signature which has only a getter" dan
    // membuat close/TP-SL gagal total. Kosongkan array signatures saja.
    tx.signatures = [];
    tx.sign(...signers);
    const raw = tx.serialize();
    let sig;
    try {
      sig = await conn.sendRawTransaction(raw, { skipPreflight: attempt > 0, maxRetries: 10 });
    } catch (e) {
      // tx sudah pernah masuk tapi belum terkonfirmasi → jangan kirim ulang
      const m = String(e.message || "");
      if (/already been processed|This transaction has already been/i.test(m)) {
        log("tx", `${label || "tx"} sudah terkirim (duplikat) — lanjut tunggu`);
        lastErr = e;
        continue;
      }
      throw e;
    }
    log("tx", `${label || "tx"} sent ${sig}${attempt ? ` (retry ${attempt})` : ""}`);
    try {
      const res = await conn.confirmTransaction(
        { signature: sig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight },
        "confirmed",
      );
      if (res.value?.err) throw new Error(`tx gagal: ${JSON.stringify(res.value.err)}`);
      return sig;
    } catch (e) {
      lastErr = e;
      const m = String(e.message || "");
      if (!/block height exceeded|expired|not confirmed|was not found/i.test(m)) throw e;
      // expired ≠ gagal: tx bisa sudah confirmed tapi confirmTransaction
      // baca blockhash basi. Cek status dulu — kalau sudah muncul di chain,
      // anggap sukses, jangan kirim ulang (avoid double-spend / expired loop).
      const st = await conn.getSignatureStatus(sig).catch(() => null);
      if (st?.value?.confirmationStatus) {
        log("tx", `${label || "tx"} terkonfirmasi walau expired (${st.value.confirmationStatus})`);
        return sig;
      }
      log("tx", `${label || "tx"} expired, ulangi dengan blockhash baru (${attempt + 1}/${retries})`);
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  throw lastErr || new Error(`${label || "tx"} gagal`);
}

/**
 * Pra-buat bin array yang belum ada, di tx TERPISAH.
 *
 * Kenapa: placeLimitOrder() menambahkan initializeBinArray untuk tiap bin array
 * yang belum ada ke tx yang sama. Untuk range lebar (puluhan bin = 2+ bin array)
 * tx-nya jadi >1232 byte lalu ditolak "Transaction too large". Dengan membuat
 * bin array lebih dulu (batch 4 per tx), tx placeLimitOrder tetap kecil.
 */
async function precreateBinArrays(pool, resolvedBinIds, payer) {
  const conn = getPinnedConnection(process.env.RPC_URL);
  const { binArrayIndexes } = getBinArrayInfoForNonContiguousBinIds(
    resolvedBinIds,
    pool.program.programId,
    pool.pubkey,
  );

  const missing = [];
  for (const idx of binArrayIndexes) {
    const [key] = deriveBinArray(pool.pubkey, idx, pool.program.programId);
    const ai = await conn.getAccountInfo(key);
    if (!ai) missing.push(idx);
  }
  if (!missing.length) return 0;

  const BATCH = 4;
  let made = 0;
  for (let i = 0; i < missing.length; i += BATCH) {
    const chunk = missing.slice(i, i + BATCH);
    const tx = new Transaction();
    for (const idx of chunk) {
      const [binArrayKey] = deriveBinArray(pool.pubkey, idx, pool.program.programId);
      tx.add(
        await pool.program.methods
          .initializeBinArray(idx)
          .accountsPartial({ binArray: binArrayKey, funder: payer, lbPair: pool.pubkey })
          .instruction(),
      );
    }
    await sendAndConfirm(tx, [getWallet()], `initBinArray x${chunk.length}`);
    made += chunk.length;
    log("lo", `bin array dibuat: ${chunk.length} (total ${made}/${missing.length})`);
  }
  return made;
}

/**
 * Pasang limit order native.
 *
 * @param {object} p
 * @param {string} p.poolAddress          pool DLMM (LBUZKhRx...)
 * @param {boolean} p.isAskSide           true = jual base (ask), false = beli base (bid)
 * @param {Array<{id:number, amount:number|BN}>} p.bins  bin id + amount (raw units)
 * @param {boolean} [p.relative]          true → bin.id relatif ke active bin
 * @param {number} [p.maxActiveBinSlippage=0]
 * @returns {{limitOrder:string, nftSanity?:string, tx:string, bins:object[], isAskSide:boolean, activeBin:number}}
 */
export async function placeLimitOrderNative({ poolAddress, isAskSide = false, bins, relative = true, maxActiveBinSlippage = 0 }) {
  const { pool, activeBin, binStep, price } = await loadPool(poolAddress);
  const wallet = getWallet();
  const limitOrder = Keypair.generate();

  const parsedBins = (bins || [])
    .map((b) => ({ id: Math.round(Number(b.id)), amount: new BN(String(b.amount)) }))
    .filter((b) => Number.isFinite(b.id) && b.amount.gtn(0));
  if (!parsedBins.length) throw new Error("bins kosong — tidak ada yang bisa dipasang");

  const params = {
    isAskSide: Boolean(isAskSide),
    relativeBin: relative ? { activeId: activeBin.binId, maxActiveBinSlippage } : null,
    bins: parsedBins,
  };

  // quote biar tidak kejebak rent
  let quote = null;
  try {
    quote = await pool.quoteCreateLimitOrder({
      bins: parsedBins,
      relativeBin: relative ? { activeId: activeBin.binId } : undefined,
    });
  } catch (e) {
    log("lo", `quoteCreateLimitOrder gagal (lanjut): ${e.message}`);
  }

  // buat bin array dulu supaya tx placeLimitOrder tidak kelebihan ukuran
  const resolvedIds = parsedBins.map((b) => (relative ? b.id + activeBin.binId : b.id));
  const madeArrays = await precreateBinArrays(pool, resolvedIds, wallet.publicKey).catch((e) => {
    log("lo", `precreate bin array gagal (lanjut, SDK akan coba sendiri): ${e.message}`);
    return 0;
  });

  const tx = await pool.placeLimitOrder({
    owner: wallet.publicKey,
    payer: wallet.publicKey,
    sender: wallet.publicKey,
    limitOrder: limitOrder.publicKey,
    params,
  });

  const sig = await sendAndConfirm(tx, [wallet, limitOrder], `placeLimitOrder ${poolAddress.slice(0, 8)}`);
  invalidatePool(poolAddress);
  log("lo", `limit-order ${isAskSide ? "ASK" : "BID"} ${poolAddress.slice(0, 8)} ${parsedBins.length} bin active ${activeBin.binId} ${sig}`);

  return {
    limitOrder: limitOrder.publicKey.toString(),
    limitOrderSecret: bs58Encode(limitOrder.secretKey), // perlu utk cancel/close nanti
    tx: sig,
    isAskSide: Boolean(isAskSide),
    activeBin: activeBin.binId,
    binStep,
    price,
    bins: parsedBins.map((b) => ({ id: b.id, amount: b.amount.toString() })),
    resolvedBinIds: resolvedIds,
    binArraysCreated: madeArrays,
    quote,
  };
}

// base58 tanpa import tambahan (bs58 sudah dependency dlmm.js)
import bs58 from "bs58";
function bs58Encode(buf) { return bs58.encode(Buffer.from(buf)); }

/** Batalkan limit order (sebagian atau semua bin). */
export async function cancelLimitOrderNative({ poolAddress, limitOrderAddress, binIds }) {
  const { pool } = await loadPool(poolAddress);
  const wallet = getWallet();
  const tx = await pool.cancelLimitOrder({
    limitOrderPubkey: new PublicKey(limitOrderAddress),
    owner: wallet.publicKey,
    rentReceiver: wallet.publicKey,
    // Program LB_CLMM mewajibkan bin_ids ASCENDING. Urutan turun/acak bikin
    // AnchorError 6107 InvalidCancelLimitOrderParameters (terbukti via simulate:
    // desc = 6107, asc = lolos). Sort + dedupe di sini supaya semua caller aman.
    binIds: [...new Set((binIds || []).map((n) => Math.round(Number(n))))].sort((a, b) => a - b),
  });
  const signers = [wallet];
  const sig = await sendAndConfirm(tx, signers, `cancelLimitOrder ${limitOrderAddress.slice(0, 8)}`);
  invalidatePool(poolAddress);
  return { tx: sig };
}

/**
 * Kirim tx dengan blockhash FINALIZED + skipPreflight + retry tinggi.
 * Pola ini yang terbukti lolos di RPC lambat: cancel/close dengan
 * "confirmed" blockhash sering expired sebelum masuk block.
 */
async function sendDurable(tx, signers, label, { maxRetries = 15 } = {}) {
  const conn = getPinnedConnection(process.env.RPC_URL);
  if (config.ui?.dryRun) throw new Error(`DRY RUN — tx "${label || "tx"}" tidak dikirim`);
  applyPriorityFee(tx);
  tx.feePayer = getWallet().publicKey;
  const bh = await conn.getLatestBlockhash("finalized");
  tx.recentBlockhash = bh.blockhash;
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries });
  log("tx", `${label || "tx"} sent ${sig}`);
  try {
    const r = await conn.confirmTransaction(
      { signature: sig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight },
      "confirmed",
    );
    if (r.value?.err) throw new Error(`tx gagal: ${JSON.stringify(r.value.err)}`);
  } catch (e) {
    // confirm timeout ≠ gagal: cek status sebelum nyerah
    const st = await conn.getSignatureStatus(sig).catch(() => null);
    if (st?.value?.confirmationStatus) {
      log("tx", `${label || "tx"} masuk walau confirm timeout (${st.value.confirmationStatus})`);
      return sig;
    }
    throw e;
  }
  return sig;
}

/** Tutup akun limit order kalau semua bin sudah kosong (reclaim rent). */
export async function closeLimitOrderNative({ poolAddress, limitOrderAddress }) {
  const { pool } = await loadPool(poolAddress, { fresh: true });
  const wallet = getWallet();
  const tx = await pool.closeLimitOrderIfEmpty({
    limitOrder: new PublicKey(limitOrderAddress),
    owner: wallet.publicKey,
    rentReceiver: wallet.publicKey,
  });
  // Coba sendAndConfirm dulu. Kalau gagal, tx PERTAMA bisa saja sudah masuk.
  // Cek listing on-chain sebelum kirim ulang — kirim ulang tx close yang
  // sama = "already been processed" + loop expired (lihat log RUSH-SOL).
  let sig;
  try {
    sig = await sendAndConfirm(tx, [wallet], `closeLimitOrder ${limitOrderAddress.slice(0, 8)}`);
  } catch (e) {
    await new Promise((r) => setTimeout(r, 2500));
    const list = await pool.getLimitOrderByUserAndLbPair(wallet.publicKey).catch(() => []);
    const still = (list || []).some((x) => x.publicKey.toString() === limitOrderAddress);
    if (!still) {
      sig = "already-closed";
      log("tx", `closeLimitOrder ${limitOrderAddress.slice(0, 8)} sudah tertutup walau confirm gagal`);
    } else {
      // Fallback: kirim ulang dengan jalur durable (finalized + skipPreflight).
      log("tx", `closeLimitOrder fallback durable (${e.message})`);
      sig = await sendDurable(tx, [wallet], `closeLimitOrder ${limitOrderAddress.slice(0, 8)}`);
    }
  }
  invalidatePool(poolAddress);
  return { tx: sig };
}

/** Daftar limit order milik wallet di satu pool. */
export async function getLimitOrdersNative(poolAddress, { fresh = false } = {}) {
  if (!poolAddress || typeof poolAddress !== "string" || poolAddress.length < 32) {
    throw new Error(`pool address tidak valid: ${poolAddress}`);
  }
  const { pool } = await loadPool(poolAddress, { fresh });
  const wallet = getWallet();
  const list = await pool.getLimitOrderByUserAndLbPair(wallet.publicKey).catch(() => []);
  return (list || []).map((x) => {
    const d = x.limitOrderData || {};
    const binData = d.limitOrderBinData || [];
    return {
      limitOrder: x.publicKey.toString(),
      ...d,
      // SDK menaruh per-bin di limitOrderBinData (bukan binIds/bins)
      binIds: binData.map((b) => b.binId).filter(Number.isFinite),
      openBinIds: binData.filter((b) => !b.empty && Number(b.unfilledAmountX) + Number(b.unfilledAmountY) > 0).map((b) => b.binId),
      totalUnfilledX: d.totalUnfilledAmountX,
      totalUnfilledY: d.totalUnfilledAmountY,
    };
  });
}

// ── helper: ubah jumlah token (human) ke raw units untuk bin tertentu ────────
export function humanToRaw(amountHuman, decimals) {
  const n = Number(amountHuman);
  if (!Number.isFinite(n) || n <= 0) return new BN(0);
  // hindari floating error: kalikan dulu baru bulatkan
  return new BN(Math.round(n * 10 ** Number(decimals || 0)).toString());
}

export default {
  placeLimitOrderNative,
  cancelLimitOrderNative,
  closeLimitOrderNative,
  getLimitOrdersNative,
  humanToRaw,
};
