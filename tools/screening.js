// Screening kandidat pool DLMM untuk limit order.
// Sumber: Meteora data API (https://dlmm.datapi.meteora.ag/pools)
//
// Bentuk row: { address, name, tvl, volume:{30m,1h,2h,4h,12h,24h},
//   fee_tvl_ratio:{...}, pool_config:{bin_step, base_fee_pct}, token_x:{...}, token_y:{...} }

import { log } from "../logger.js";
import { config } from "../config.js";

const API = "https://dlmm.datapi.meteora.ag";

async function getJson(url, { timeoutMs = 15000 } = {}) {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${new URL(url).host} HTTP ${res.status}`);
  return res.json();
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const holderOf = (t) => num(t?.holders);
const mcapOf = (t) => num(t?.market_cap ?? t?.fdv ?? 0);

// Token yang BUKAN meme (stablecoin / blue-chip / RWA / wrapped) — selalu di-skip sebagai base.
// Simbol dicek case-insensitive. Tambah via env EXCLUDE_SYMBOLS (koma).
const DEFAULT_EXCLUDE = [
  // stablecoin / fiat
  "USDC", "USDT", "USDS", "USDE", "DAI", "FRAX", "PYUSD", "BUSD", "TUSD", "USD1",
  "USDP", "GUSD", "LUSD", "USDY", "EURC", "XSGD", "FDUSD", "USDD", "USD0", "USDG",
  // blue-chip / RWA / wrapped native
  "SOL", "WSOL", "CBTC", "WBTC", "BBTC", "ETH", "WETH", "HYPE", "JUP", "WIF",
  "BONK", "LINK", "AAVE", "ENA", "PENDLE", "ONDO", "SNX", "MKR", "LDO", "RPL",
  "TBILL", "BZERO", "GPRO", "BSOL", "JITOSOL", "MNSOL", "STSOL", "LST", "AGLD",
  // coin privacy / layer-1 / cross-chain (bukan meme)
  "XMR", "NEAR", "WNEAR", "BTC", "ZBTC", "ANT", "ARB", "OP", "MATIC", "POL",
  "DOT", "AVAX", "ATOM", "ADA", "DOGE", "SHIB", "PEPE", "FLOKI", "LTC", "XRP",
  "BCH", "APT", "SUI", "SEI", "TIA", "INJ", "TON", "UNI", "SUSHI", "CAKE",
  "CRV", "BAL", "GMX", "SNX2", "RUNE", "ORDI", "SATS", "MUBI", "AUCTION",
  "NOIA", "ZEUS", "JTO", "JNS", "KMNO", "DRIFT", "PYTH", "WORMHOLE", "W",
];
const EXCLUDE_SYMBOLS = new Set(
  [...DEFAULT_EXCLUDE, ...String(process.env.EXCLUDE_SYMBOLS || "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean)]
);

/** True kalau base token masuk daftar exclude (stable/RWA/blue-chip). */
// Wrapped/bridged aset dikenal: wBTC, zBTC, cbBTC, nBTC, eETH, bSOL, rETH, sSOL, ySOL, tBTC ...
// Prefix hanya dianggap "wrapped" kalau SISINYA = aset real (BTC/ETH/SOL/USDC/dst),
// supaya token meme yang kebetulan diawali w/z/cb (misal WOJAK, ZEBRA) tidak ikut ke-exclude.
const WRAP_SUFFIX = new Set([
  "BTC", "ETH", "SOL", "USDC", "USDT", "USD", "NEAR", "ATOM", "AVAX", "DOT",
  "LINK", "ARB", "OP", "MATIC", "POL", "TON", "SUI", "BCH", "LTC", "XRP",
  "BNB", "HYPE", "JUP", "ADA", "TIA", "INJ", "SEI", "APT", "RUNE", "GMX",
]);
const isExcludedBase = (sym) => {
  const u = String(sym || "").toUpperCase();
  if (EXCLUDE_SYMBOLS.has(u)) return true;
  // wrapped/WRAP/bridged variants: wBTC, zBTC, cbBTC, nBTC, eETH, bSOL ...
  const m = u.match(/^(W|Z|CB|N|E|B|R|S|Y|T)([A-Z0-9]{2,})$/);
  if (m && WRAP_SUFFIX.has(m[2])) return true;
  return false;
};

/** Ambil kandidat pool DLMM sesuai filter config. */
export async function screenPools({ limit = 20, pages = 10 } = {}) {
  const s = config.screening;
  // API memaksa page_size=10 (limit diabaikan), jadi ambil beberapa halaman.
  // pages default 8 → ~80 pool teratas by volume 24h.
  let rows = [];
  const wantPages = Math.max(1, Math.min(30, Number(pages) || 8));
  try {
    for (let page = 1; page <= wantPages; page++) {
      const r = await getJson(`${API}/pools?page=${page}&sort_by=volume_24h:desc`);
      const data = Array.isArray(r?.data) ? r.data : [];
      if (!data.length) break;
      rows.push(...data);
      if (data.length < 10) break;
    }
  } catch (e) {
    log("screen_warn", `meteora pools gagal: ${e.message}`);
    if (!rows.length) return { candidates: [], total: 0, filtered_examples: [{ name: "api", reason: e.message }] };
  }

  const candidates = [];
  const filtered = [];
  const quoteSyms = new Set((s.quoteAssets || ["SOL", "USDC"]).map((q) => String(q).toUpperCase()));

  const seen = new Set();
  for (const p of rows) {
    const addr = p.address;
    if (!addr || seen.has(addr)) continue;
    seen.add(addr);
    const vol24 = num(p.volume?.["24h"]);
    const tvl = num(p.tvl);
    const x = p.token_x || {};
    const y = p.token_y || {};
    const xs = String(x.symbol || "").toUpperCase();
    const ys = String(y.symbol || "").toUpperCase();
    // base = token yang BUKAN quote (yang kita beli), quote = SOL/USDC
    const quoteIsY = quoteSyms.has(ys);
    const quoteIsX = quoteSyms.has(xs);
    let base, quote;
    if (quoteIsY) { base = x; quote = y; }
    else if (quoteIsX) { base = y; quote = x; }
    else { filtered.push({ name: p.name, reason: `quote tidak cocok (${xs}/${ys})` }); continue; }

    // MODE MEME: jangan ambil stablecoin/RWA/blue-chip sebagai base.
    if (isExcludedBase(base.symbol)) {
      filtered.push({ name: p.name, reason: `exclude (${base.symbol} bukan meme)` });
      continue;
    }

    const mcap = mcapOf(base);
    const holders = holderOf(base);
    const ageHours = p.created_at
      ? (Date.now() - (Number(p.created_at) < 1e12 ? Number(p.created_at) * 1000 : Number(p.created_at))) / 3600000
      : null;
    const binStep = num(p.pool_config?.bin_step);
    const feeTvl24 = num(p.fee_tvl_ratio?.["24h"]);

    const reasons = [];
    if (tvl < s.minTvl) reasons.push(`tvl $${Math.round(tvl)} < ${s.minTvl}`);
    if (s.maxTvl != null && tvl > s.maxTvl) reasons.push(`tvl $${Math.round(tvl)} > ${s.maxTvl}`);
    if (vol24 < s.minVolume) reasons.push(`vol24 $${Math.round(vol24)} < ${s.minVolume}`);
    if (s.minMcap && mcap && mcap < s.minMcap) reasons.push(`mcap $${Math.round(mcap)} < ${s.minMcap}`);
    if (s.maxMcap && mcap && mcap > s.maxMcap) reasons.push(`mcap $${Math.round(mcap)} > ${s.maxMcap}`);
    if (s.minHolders && holders && holders < s.minHolders) reasons.push(`holders ${holders} < ${s.minHolders}`);
    if (s.minTokenAgeHours != null && ageHours != null && ageHours < s.minTokenAgeHours) reasons.push(`age ${ageHours.toFixed(1)}h < ${s.minTokenAgeHours}h`);
    if (s.maxTokenAgeHours > 0 && ageHours != null && ageHours > s.maxTokenAgeHours) reasons.push(`age ${ageHours.toFixed(1)}h > ${s.maxTokenAgeHours}h`);
    if (!(binStep > 0)) reasons.push("bin_step tidak diketahui");

    if (reasons.length) { filtered.push({ name: p.name, reason: reasons.join(", ") }); continue; }

    candidates.push({
      pool: addr,
      name: p.name,
      baseMint: base.address,
      baseSymbol: base.symbol,
      quoteMint: quote.address,
      quoteSymbol: quote.symbol,
      tvl: Math.round(tvl),
      volume24h: Math.round(vol24),
      mcap: mcap ? Math.round(mcap) : null,
      holders: holders || null,
      ageHours: ageHours != null ? Number(ageHours.toFixed(1)) : null,
      binStep,
      baseFeePct: num(p.pool_config?.base_fee_pct),
      feeTvl24: Number(feeTvl24.toFixed(4)),
      apr: num(p.apr),
      priceUsd: num(p.current_price),
      createdAt: p.created_at || null,
    });
  }

  candidates.sort((a, b) => b.volume24h - a.volume24h);
  return { candidates: candidates.slice(0, limit), total: rows.length, filtered_examples: filtered.slice(0, 8) };
}

export async function getPoolInfo(poolAddress) {
  try { return await getJson(`${API}/pools/${poolAddress}`); } catch { return null; }
}
