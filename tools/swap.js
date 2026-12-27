// Swap token → quote via Jupiter aggregator (lite-api, tanpa API key).
// Dipakai menu Manage posisi: "Close + Swap" — tutup limit order lalu jual
// sisa token base jadi SOL/USDC.

import { VersionedTransaction } from "@solana/web3.js";
import { log } from "../logger.js";
import { config } from "../config.js";
import { getWallet } from "./dlmm.js";
import { getPinnedConnection } from "./rpc-rotator.js";

const BASE = "https://lite-api.jup.ag/swap/v1";

export const QUOTE_MINT = {
  SOL: "So11111111111111111111111111111111111111112",
  USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
};

async function jget(path) {
  const res = await fetch(`${BASE}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`jupiter HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return res.json();
}

/** Quote saja — untuk preview di Telegram (tanpa kirim tx). */
export async function quoteSwap({ inputMint, outputMint, amountRaw, slippageBps = null }) {
  const slip = Number(slippageBps ?? Math.round(Number(config.order?.slippagePct || 1) * 100));
  const q = await jget(`/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw}&slippageBps=${slip}`);
  return {
    inAmount: q.inAmount,
    outAmount: q.outAmount,
    priceImpactPct: Number(q.priceImpactPct || 0),
    slippageBps: slip,
    route: (q.routePlan || []).map((r) => r.swapInfo?.label).filter(Boolean).join(" → "),
    raw: q,
  };
}

/**
 * Eksekusi swap ExactIn.
 * @returns {{signature:string, inAmount:string, outAmount:string, route:string, priceImpactPct:number}}
 */
export async function executeSwap({ inputMint, outputMint, amountRaw, slippageBps = null }) {
  if (!(Number(amountRaw) > 0)) throw new Error(`amount swap tidak valid: ${amountRaw}`);
const conn = getPinnedConnection(process.env.RPC_URL);

  // Retry: Jupiter quote + tx bisa kedaluwarsa saat RPC lambat. Ambil blockhash
  // SEBELUM kirim (bukan sesudah) supaya lastValidBlockHeight sesuai dengan tx.
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const q = await quoteSwap({ inputMint, outputMint, amountRaw, slippageBps });

      const res = await fetch(`${BASE}/swap`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          quoteResponse: q.raw,
          userPublicKey: getWallet().publicKey.toBase58(),
          wrapAndUnwrapSol: true,
          dynamicComputeUnitLimit: true,
          prioritizationFeeLamports: "auto",
        }),
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) throw new Error(`jupiter swap HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
      const { swapTransaction } = await res.json();
      if (!swapTransaction) throw new Error("jupiter tidak mengembalikan swapTransaction");

      const bh = await conn.getLatestBlockhash("confirmed");
      const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
      tx.message.recentBlockhash = bh.blockhash;
      tx.sign([getWallet()]);

      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 2 });
      log("swap", `sent ${sig} ${q.inAmount} -> ${q.outAmount} via ${q.route}`);

      const cf = await conn.confirmTransaction({ signature: sig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }, "confirmed");
      if (cf.value?.err) throw new Error(`swap gagal: ${JSON.stringify(cf.value.err)}`);

      return {
        signature: sig,
        inAmount: q.inAmount,
        outAmount: q.outAmount,
        route: q.route,
        priceImpactPct: q.priceImpactPct,
      };
    } catch (e) {
      lastErr = e;
      const msg = String(e?.message || e);
      const retryable = /expired|blockheight|blockhash|timeout|429|503|502/i.test(msg);
      if (!retryable || attempt === 2) break;
      log("swap_warn", `attempt ${attempt + 1}/3 gagal (${msg.slice(0, 100)}), ulangi dengan quote & blockhash baru`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw lastErr;
}

export default { quoteSwap, executeSwap, QUOTE_MINT };
