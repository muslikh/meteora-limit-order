// Lapisan DLMM (Meteora) untuk bot limit order.
// API mengikuti SDK @meteora-ag/dlmm yang terpasang:
//   pool.getActiveBin(), pool.initializePositionAndAddLiquidityByStrategy,
//   pool.claimSwapFee({owner, position}), pool.closePosition({owner, position})
//   sdk.getPriceOfBinByBinId(binId, binStep)

import { Connection, Keypair, PublicKey, ComputeBudgetProgram } from "@solana/web3.js";
// @meteora-ag/dlmm 1.9.17: build ESM-nya `import { BN } from "@coral-xyz/anchor"` (CJS)
// → Node 23 melempar SyntaxError. Muat lewat require() supaya pakai build CJS.
import { createRequire } from "module";
const _require = createRequire(import.meta.url);
const DLMMPkg = _require("@meteora-ag/dlmm");
const StrategyType = DLMMPkg.StrategyType;
const getPriceOfBinByBinId = DLMMPkg.getPriceOfBinByBinId;
export { getPriceOfBinByBinId };
import BN from "bn.js";
import bs58 from "bs58";
import { createRotatingConnection, getPinnedConnection } from "./rpc-rotator.js";
import { log } from "../logger.js";
import { config } from "../config.js";
import { toRawAmount } from "../amount.js";

const DLMM = DLMMPkg?.default || DLMMPkg;

let _conn = null;
let _wallet = null;
const poolCache = new Map();

export function getConnection() {
  if (!_conn) _conn = createRotatingConnection(process.env.RPC_URL);
  return _conn;
}

export function getWallet() {
  if (!_wallet) {
    if (!process.env.WALLET_PRIVATE_KEY) throw new Error("WALLET_PRIVATE_KEY belum diset");
    _wallet = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY));
  }
  return _wallet;
}

export function applyPriorityFee(tx) {
  const micro = Number(config.order?.priorityFeeMicroLamports ?? process.env.PRIORITY_FEE_MICROLAMPORTS ?? 0);
  if (!micro || micro <= 0) return tx;
  const has = (tx.instructions || []).some(
    (ix) => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 3,
  );
  if (!has) tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: micro }));
  return tx;
}

async function confirmSignature(sig) {
  const conn = getConnection();
  const bh = await conn.getLatestBlockhash();
  const res = await conn.confirmTransaction(
    { signature: sig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight },
    "confirmed",
  );
  if (res.value?.err) throw new Error(`tx gagal: ${JSON.stringify(res.value.err)}`);
  return sig;
}

async function sendAndConfirm(tx, signers, label) {
  // pinned: getLatestBlockhash + send + confirm harus di node yang SAMA
  const conn = getPinnedConnection(process.env.RPC_URL);
  if (config.ui?.dryRun) throw new Error(`DRY RUN — tx "${label || "tx"}" tidak dikirim`);
  applyPriorityFee(tx);
  tx.feePayer = getWallet().publicKey;
  const bh = await conn.getLatestBlockhash();
  tx.recentBlockhash = bh.blockhash;
  tx.sign(...signers);
  const raw = tx.serialize();
  const sig = await conn.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
  log("tx", `${label || "tx"} sent ${sig}`);
  await confirmSignature(sig);
  return sig;
}

const POOL_CACHE_TTL_MS = 15_000; // harga/activeBin basi bikin TP/SL salah baca
export async function loadPool(poolAddress, { fresh = false } = {}) {
  const hit = poolCache.get(poolAddress);
  if (!fresh && hit && Date.now() - hit.at < POOL_CACHE_TTL_MS) return hit;
  const conn = getConnection();
  const pool = await DLMM.create(conn, new PublicKey(poolAddress));
  const activeBin = await pool.getActiveBin();
  const binStep = Number(pool.lbPair.binStep);
  const price = Number(getPriceOfBinByBinId(activeBin.binId, binStep).toString());
  const entry = { pool, activeBin, binStep, price, at: Date.now() };
  poolCache.set(poolAddress, entry);
  return entry;
}

export function invalidatePool(poolAddress) {
  poolCache.delete(poolAddress);
}

/** Deploy single-sided LIMIT BUY: hanya quote (SOL/USDC), semua likuiditas di bawah harga. */
export async function deployLimitBuy({ poolAddress, binsBelow, binsAbove = 0, amountBase, strategy = "bid_ask" }) {
  const conn = getConnection();
  const wallet = getWallet();
  const { pool, activeBin, binStep, price } = await loadPool(poolAddress);

  const binsBelowInt = Math.max(1, Math.round(Number(binsBelow)));
  const binsAboveInt = Math.max(0, Math.round(Number(binsAbove)));
  const minBinId = activeBin.binId - binsBelowInt;
  const maxBinId = activeBin.binId + binsAboveInt;

  const map = { spot: StrategyType.Spot, curve: StrategyType.Curve, bid_ask: StrategyType.BidAsk };
  const strategyType = map[String(strategy).toLowerCase()] ?? StrategyType.BidAsk;

  const newPosition = Keypair.generate();

  // FIX: jangan asumsikan quote = tokenY. Di banyak pool (mis. SOL/USDC) SOL
  // justru tokenX. Deposit ke mint yang benar, kalau tidak tx akan memasukkan
  // token yang salah ke bin.
  const quoteSym = String(config.wallet.baseAsset || "SOL").toUpperCase();
  const symOf = (t) => String(t?.mint?.symbol || t?.mint?.name || "").toUpperCase();
  const yIsQuote = symOf(pool.tokenY) === quoteSym;
  const xIsQuote = symOf(pool.tokenX) === quoteSym;
  if (!yIsQuote && !xIsQuote) {
    throw new Error(`quote ${quoteSym} tidak ada di pool (X=${symOf(pool.tokenX) || "?"} Y=${symOf(pool.tokenY) || "?"})`);
  }
  const quoteIsY = yIsQuote;
  const quoteDecimals = Number((quoteIsY ? pool.tokenY : pool.tokenX).mint.decimals);
  if (!Number.isInteger(quoteDecimals) || quoteDecimals < 0 || quoteDecimals > 18) {
    throw new Error(`decimals quote tidak valid: ${quoteDecimals}`);
  }
  // toRawAmount memotong (tidak membulatkan ke atas) supaya tidak pernah minta
  // lebih dari saldo karena float artefak.
  const rawQuote = toRawAmount(amountBase, quoteDecimals);

  const tx = await pool.initializePositionAndAddLiquidityByStrategy({
    positionPubKey: newPosition.publicKey,
    user: wallet.publicKey,
    totalXAmount: quoteIsY ? new BN(0) : new BN(rawQuote),
    totalYAmount: quoteIsY ? new BN(rawQuote) : new BN(0),
    strategy: { maxBinId, minBinId, strategyType },
    slippage: Math.round(Number(config.order.slippagePct || 1) * 100),
  });

  const sig = await sendAndConfirm(tx, [wallet, newPosition], `deploy ${poolAddress.slice(0, 8)}`);
  invalidatePool(poolAddress);
  log("deploy", `limit-buy ${poolAddress.slice(0, 8)} bins ${minBinId}→${maxBinId} amount ${amountBase} @ ${price}`);

  // baseMint/quoteMint WAJIB dibawa ke record order: swapBaseTokenToQuote
  // menentukannya dari sini. Tanpa ini swap menebak dari tokenX/tokenY +
  // config, dan bisa salah arah kalau pool-nya USDC sementara config SOL.
  const quoteToken = quoteIsY ? pool.tokenY : pool.tokenX;
  const baseToken = quoteIsY ? pool.tokenX : pool.tokenY;
  return {
    position: newPosition.publicKey.toString(),
    pool: poolAddress,
    minBinId, maxBinId, binsBelow: binsBelowInt, binsAbove: binsAboveInt,
    activeBinId: activeBin.binId, binStep, price, amountBase, tx: sig,
    baseMint: String(baseToken.mint.address),
    quoteMint: String(quoteToken.mint.address),
    quoteDecimals,
  };
}

/** Daftar posisi milik wallet (semua pool DLMM). */
export async function getWalletPositions() {
  const conn = getConnection();
  const wallet = getWallet();
  const out = [];
  const pairs = await DLMM.getAllLbPairs(conn).catch(() => null);
  if (Array.isArray(pairs)) {
    for (const p of pairs) {
      try {
        const pool = await DLMM.create(conn, p.publicKey);
        const { userPositions } = await pool.getPositionsByUserAndLbPair(wallet.publicKey);
        for (const up of userPositions || []) out.push(up);
      } catch { /* skip pool */ }
    }
  }
  return out;
}

export async function claimFee({ positionAddress, poolAddress }) {
  const conn = getConnection();
  const wallet = getWallet();
  const pool = await DLMM.create(conn, new PublicKey(poolAddress));
  const position = await pool.getPosition(new PublicKey(positionAddress));
  const txs = await pool.claimSwapFee({ owner: wallet.publicKey, position });
  const sigs = [];
  for (const [i, tx] of (txs || []).entries()) {
    sigs.push(await sendAndConfirm(tx, [wallet], `claim ${i + 1}`));
  }
  return { txs: sigs };
}

export async function closePosition({ positionAddress, poolAddress }) {
  const conn = getConnection();
  const wallet = getWallet();
  const pool = await DLMM.create(conn, new PublicKey(poolAddress));
  const position = await pool.getPosition(new PublicKey(positionAddress));

  // 1) tarik fee dulu, 2) tutup posisi
  const feeTxs = await pool.claimSwapFee({ owner: wallet.publicKey, position }).catch(() => []);
  const sigs = [];
  for (const [i, tx] of (feeTxs || []).entries()) {
    sigs.push(await sendAndConfirm(tx, [wallet], `claim-before-close ${i + 1}`));
  }
  const closeTx = await pool.closePosition({ owner: wallet.publicKey, position });
  sigs.push(await sendAndConfirm(closeTx, [wallet], "close"));
  invalidatePool(poolAddress);
  return { txs: sigs };
}

export function getPoolPrice(poolAddress) {
  const e = poolCache.get(poolAddress);
  return e ? e.price : null;
}
