/**
 * GMGN enrich — anti-scam deep check untuk screening limit order.
 * Ambil /v1/token/info + /v1/market/rank dari GMGN OpenAPI.
 * Key: GMGN_API_KEY di .env.
 */
import { config } from "../config.js";
import { log } from "../logger.js";

const SUPPORTED_INTERVALS = new Set(["1m", "5m", "1h", "6h", "24h"]);
let lastRequestAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function paceRequest() {
  const delayMs = Number(config.gmgn?.requestDelayMs ?? 350);
  if (!delayMs) return;
  const elapsed = Date.now() - lastRequestAt;
  if (elapsed < delayMs) await sleep(delayMs - elapsed);
  lastRequestAt = Date.now();
}

function getApiKey() {
  const key = config.gmgn?.apiKey || process.env.GMGN_API_KEY;
  if (!key) throw new Error("GMGN_API_KEY required");
  return key;
}

function appendParams(url, params = {}) {
  for (const [key, value] of Object.entries(params)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      for (const entry of value.filter((x) => x != null && x !== "")) url.searchParams.append(key, String(entry));
    } else {
      url.searchParams.set(key, String(value));
    }
  }
}

async function gmgnFetch(pathname, { params = {} } = {}) {
  const baseUrl = String(config.gmgn?.baseUrl || "https://openapi.gmgn.ai").replace(/\/+$/, "");
  const maxRetries = Math.max(0, Number(config.gmgn?.maxRetries ?? 2));
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await paceRequest();
    // URL di-rebuild tiap attempt: timestamp harus fresh, kalau tidak GMGN balas
    // "timestamp expired" setelah backoff retry.
    const url = new URL(`${baseUrl}${pathname}`);
    appendParams(url, { ...params, timestamp: Math.floor(Date.now() / 1000), client_id: crypto.randomUUID() });
    const res = await fetch(url, {
      headers: { "X-APIKEY": getApiKey(), "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text().catch(() => "");
    let payload = {};
    try { payload = text ? JSON.parse(text) : {}; } catch { payload = { raw: text }; }
    const message = payload?.message || payload?.error || payload?.raw || `GMGN ${pathname} ${res.status}`;
    const rateLimited = res.status === 429 || /rate limit|temporarily banned/i.test(String(message));
    if (res.ok) return payload;
    if (rateLimited && attempt < maxRetries) {
      const retryAfter = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(retryAfter) ? retryAfter * 1000 : Math.min(30000, 3000 * 2 ** attempt));
      continue;
    }
    throw new Error(message);
  }
  throw new Error(`GMGN ${pathname} failed`);
}

function unwrapList(payload, keys = ["list", "rank", "data"]) {
  if (Array.isArray(payload)) return payload;
  for (const key of keys) {
    if (Array.isArray(payload?.[key])) return payload[key];
    if (Array.isArray(payload?.data?.[key])) return payload.data[key];
    if (Array.isArray(payload?.data?.data?.[key])) return payload.data.data[key];
  }
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.data?.data)) return payload.data.data;
  return [];
}

const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const optionalNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const ratioPct = (v) => { const n = optionalNum(v); return n == null ? null : Number((n * 100).toFixed(2)); };

/** Ambil info token (keamanan, holder, fee). Return null kalau gagal. */
export async function getTokenInfo(mint) {
  try {
    const payload = await gmgnFetch("/v1/token/info", { params: { chain: "sol", address: mint } });
    const info = payload?.data?.data || payload?.data || payload;
    if (!info?.address && !info?.symbol) return null;
    return info;
  } catch (e) {
    log("gmgn_warn", `token/info ${mint.slice(0, 8)}: ${e.message}`);
    return null;
  }
}

/** Cek anti-scam dari token info. Return { passed, reasons, flags } — null kalau data ga ada. */
export function analyzeTokenInfo(info = {}) {
  const g = config.gmgn;
  const stat = info.stat || {};
  const tags = info.wallet_tags_stat || {};
  const reasons = [];
  const flags = {};

  const totalFeeSol = num(info.total_fee);
  if (num(info.holder_count) < g.minHolders) reasons.push(`holders ${num(info.holder_count)} < ${g.minHolders}`);
  if (g.minTotalFeeSol && totalFeeSol < g.minTotalFeeSol) reasons.push(`total fee ${totalFeeSol.toFixed(1)} SOL < ${g.minTotalFeeSol} SOL`);
  if (num(stat.top_10_holder_rate) > g.maxTop10HolderRate) reasons.push(`top10 ${ratioPct(stat.top_10_holder_rate)}%`);
  if (num(stat.bot_degen_rate) > g.maxBotDegenRate) reasons.push(`bot degen ${ratioPct(stat.bot_degen_rate)}%`);
  if (num(stat.top_bundler_trader_percentage) > g.maxBundlerRate) reasons.push(`bundler ${ratioPct(stat.top_bundler_trader_percentage)}%`);
  if (num(stat.top_rat_trader_percentage) > g.maxRatTraderRate) reasons.push(`insider ${ratioPct(stat.top_rat_trader_percentage)}%`);
  if (g.maxDevTeamHoldRate != null && num(stat.dev_team_hold_rate) > g.maxDevTeamHoldRate) reasons.push(`dev team ${ratioPct(stat.dev_team_hold_rate)}%`);
  if (g.maxFreshWalletRate != null && num(stat.fresh_wallet_rate) > g.maxFreshWalletRate) reasons.push(`fresh wallets ${ratioPct(stat.fresh_wallet_rate)}%`);

  flags.top10HolderPct = ratioPct(stat.top_10_holder_rate);
  flags.bundlerPct = ratioPct(stat.top_bundler_trader_percentage);
  flags.insiderPct = ratioPct(stat.top_rat_trader_percentage);
  flags.botDegenPct = ratioPct(stat.bot_degen_rate);
  flags.devTeamHoldPct = ratioPct(stat.dev_team_hold_rate);
  flags.freshWalletPct = ratioPct(stat.fresh_wallet_rate);
  flags.totalFeeSol = totalFeeSol;
  flags.holderCount = num(info.holder_count);
  flags.renouncedMint = !info.security?.renounced_mint === false ? null : !(info.security?.renounced_mint === false);
  flags.isHoneypot = String(info.security?.is_honeypot || "").toLowerCase() === "yes";
  flags.isWashTrading = info.security?.is_wash_trading === true || String(info.security?.is_wash_trading || "").toLowerCase() === "yes";
  flags.rugRatio = optionalNum(info.security?.rug_ratio);
  flags.sniperCount = num(tags.sniper_wallets);
  flags.bundlerWallets = num(tags.bundler_wallets);
  flags.smartWallets = num(tags.smart_wallets);

  if (flags.isHoneypot) reasons.push("honeypot");
  if (flags.isWashTrading) reasons.push("wash trading");
  if (flags.rugRatio != null && flags.rugRatio > g.maxRugRatio) reasons.push(`rug ratio ${ratioPct(flags.rugRatio)}%`);
  if (flags.sniperCount > g.maxSniperCount) reasons.push(`snipers ${flags.sniperCount}`);

  return { passed: reasons.length === 0, reasons, flags };
}

/** Enrich sebuah candidate (mint) dengan info GMGN. Attach ke objek. */
export async function enrichWithGmgn(candidate) {
  const mint = candidate.baseMint || candidate.mint;
  if (!mint) return candidate;
  const info = await getTokenInfo(mint);
  if (!info) return candidate;
  const analysis = analyzeTokenInfo(info);
  candidate.gmgn = analysis;
  candidate.gmgnInfo = info;
  return candidate;
}
