// Guardrail jalur LIVE: preflight, exposure limit, cooldown, kill-switch.
//
// Semua cek yang WAJIB lolos sebelum tx beneran dikirim ada di sini. Dipakai
// oleh engine (auto deploy) dan telegram (tombol LIVE).

import fs from "fs";
import { log } from "../logger.js";
import { config, activeQuote, activeAmount } from "../config.js";
import { repoPath } from "../repo-root.js";

const GUARD_FILE = repoPath("live-guard.json");

// ── state persisten ─────────────────────────────────────────────────────────
function loadGuard() {
  try {
    return JSON.parse(fs.readFileSync(GUARD_FILE, "utf8"));
  } catch {
    return { enabledAt: null, lastDeployAt: 0, deploys: [], haltedReason: null };
  }
}

function saveGuard(g) {
  try {
    fs.writeFileSync(GUARD_FILE, JSON.stringify(g, null, 2));
  } catch (e) {
    log("guard_warn", `gagal simpan: ${e.message}`);
  }
}

export function getGuard() {
  return loadGuard();
}

/** Total exposure LIVE saat ini (sum amount order yang masih terbuka). */
export function liveExposure(openOrders = []) {
  return openOrders.reduce((a, o) => a + Number(o.amountBase || activeAmount() || 0), 0);
}

/**
 * Preflight lengkap sebelum LIVE dinyalakan atau tx dikirim.
 * @returns {Promise<{ok:boolean, checks:Array<{name:string,ok:boolean,detail:string}>}>}
 */
export async function preflight({ poolAddress = null, amountBase = null } = {}) {
  const { getConnection, getWallet } = await import("./dlmm.js");
  const checks = [];
  const push = (name, ok, detail) => checks.push({ name, ok, detail });

  // 1) wallet key valid
  let wallet = null;
  try {
    wallet = getWallet();
    push("wallet", true, wallet.publicKey.toBase58());
  } catch (e) {
    push("wallet", false, e.message);
  }

  const conn = getConnection();

  // 2) RPC hidup + ukur latency
  let rpcMs = null;
  try {
    const t0 = Date.now();
    const slot = await conn.getSlot();
    rpcMs = Date.now() - t0;
    push("rpc", rpcMs < 3000, `${rpcMs}ms slot ${slot}`);
  } catch (e) {
    push("rpc", false, e.message);
  }

  // 3) saldo SOL cukup untuk gas
  const gas = Number(config.risk?.gasReserve ?? 0.02);
  let solBal = 0;
  try {
    solBal = (await conn.getBalance(wallet.publicKey)) / 1e9;
    push("saldo_sol", solBal >= gas, `${solBal.toFixed(6)} SOL (reserve ${gas})`);
  } catch (e) {
    push("saldo_sol", false, e.message);
  }

  // 4) quote asset cukup untuk 1 order
  const amount = Number(amountBase ?? activeAmount() ?? 0);
  const quote = String(config.wallet.baseAsset || "SOL").toUpperCase();
  if (quote === "SOL") {
    push("saldo_order", solBal >= amount + gas, `perlu ${(amount + gas).toFixed(4)} SOL, punya ${solBal.toFixed(6)}`);
  } else if (wallet) {
    try {
      const { PublicKey } = await import("@solana/web3.js");
      const splToken = await import("@solana/spl-token");
      // cari mint USDC
      const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
      const ata = splToken.getAssociatedTokenAddressSync(new PublicKey(USDC), wallet.publicKey);
      const ti = await conn.getTokenAccountBalance(ata).catch(() => null);
      const have = Number(ti?.value?.uiAmount ?? 0);
      push("saldo_order", have >= amount, `${have.toFixed(2)} ${quote}, perlu ${amount}`);
    } catch (e) {
      push("saldo_order", false, e.message);
    }
  }

  // 5) exposure belum lewat maxDeployTotal
  const { activeOrders } = await import("../state.js");
  const open = activeOrders();
  const used = liveExposure(open);
  const cap = Number(config.risk?.maxDeployTotal ?? 1);
  push("exposure", used + amount <= cap || open.length === 0, `${used.toFixed(3)}/${cap} dipakai, order baru ${amount}`);

  // 6) slot order masih ada
  push("slot", open.length < config.order.maxOrders, `${open.length}/${config.order.maxOrders} order`);

  // 7) cooldown deploy
  const g = loadGuard();
  const cdMin = Number(config.order.cooldownMinutes ?? 30);
  const cdMs = cdMin * 60_000;
  if (cdMin <= 0) {
    push("cooldown", true, "OFF");
  } else if (!g.lastDeployAt) {
    push("cooldown", true, `belum pernah deploy (min ${Math.round(cdMin)}m antar order)`);
  } else {
    const sinceLast = Date.now() - Number(g.lastDeployAt);
    const left = Math.max(0, Math.round((cdMs - sinceLast) / 1000));
    push("cooldown", sinceLast >= cdMs, left > 0 ? `${left}s lagi` : `${Math.round(sinceLast / 60000)}m lalu — siap`);
  }

  // 8) tidak sedang di-halt
  push("halt", !g.haltedReason, g.haltedReason || "tidak di-halt");

  const ok = checks.every((c) => c.ok);
  return { ok, checks, wallet: wallet?.publicKey?.toBase58() || null, solBal };
}

/** Catat deploy supaya cooldown + exposure akurat. */
export function recordDeploy(amountBase) {
  const g = loadGuard();
  g.lastDeployAt = Date.now();
  g.deploys = [...(g.deploys || []).slice(-49), { at: new Date().toISOString(), amount: Number(amountBase) }];
  saveGuard(g);
}

/** Nyalakan LIVE: preflight wajib lolos, lalu simpan penanda. */
export async function armLive() {
  const pf = await preflight();
  if (!pf.ok) {
    const bad = pf.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
    throw new Error(`Preflight gagal — ${bad.join("; ")}`);
  }
  const g = loadGuard();
  g.enabledAt = new Date().toISOString();
  g.haltedReason = null;
  saveGuard(g);
  return pf;
}

/** Matikan LIVE dan bersihkan penanda. */
export function disarmLive(reason = null) {
  const g = loadGuard();
  g.enabledAt = null;
  if (reason) g.haltedReason = reason;
  saveGuard(g);
}

/** Hentikan semua tx (kill-switch) tanpa mengubah config. */
export function halt(reason) {
  config.ui.dryRun = true;
  disarmLive(reason || "halt manual");
  log("guard", `HALT: ${reason}`);
}
