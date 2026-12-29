// Screening kandidat pool DLMM untuk limit order.
//
// Sumber: Meteora Pool Discovery API (https://pool-discovery-api.datapi.meteora.ag/pools)
//   → server-side filter: critical warnings, high supply concentration, organic score,
//     holders, mcap, tvl, volume, fee/active-TVL, umur token, bin step, launchpad.
// Lalu di-enrich GMGN (/v1/token/info) untuk cek anti-scam: top10, bundler, insider,
// bot-degen, dev-team hold, fresh wallet, sniper, rug ratio, honeypot, wash trading.
//
// Mode MEME ONLY: stablecoin / RWA / blue-chip / wrapped (wBTC, zBTC, cbBTC, wSOL, ...)
// tidak pernah dijadikan base token.
//
// Bentuk kandidat (kompatibel engine.js):
//   { pool, name, baseMint, baseSymbol, quoteMint, quoteSymbol, binStep, ... }

import { log } from "../logger.js";
import { config } from "../config.js";
import { isBlacklisted, isSymbolBlacklisted } from "./token-blacklist.js";
import { enrichWithGmgn } from "./gmgn.js";

const API = "https://pool-discovery-api.datapi.meteora.ag";

async function getJson(url, { timeoutMs = 20000 } = {}) {
  const res = await fetch(url, {
    headers: {
      accept: "application/json",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} HTTP ${res.status}`);
  return res.json();
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const optNum = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

// ─── MEME-ONLY exclude ────────────────────────────────────────────
// Stablecoin / fiat / blue-chip / RWA / wrapped native — tidak boleh jadi base.
// Tambah via env EXCLUDE_SYMBOLS (koma) kalau perlu.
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
  "CRV", "BAL", "GMX", "RUNE", "ORDI", "SATS", "MUBI", "AUCTION",
  "NOIA", "ZEUS", "JTO", "JNS", "KMNO", "DRIFT", "PYTH", "WORMHOLE",
];
const EXCLUDE_SYMBOLS = new Set(
  [
    ...DEFAULT_EXCLUDE,
    ...String(process.env.EXCLUDE_SYMBOLS || "")
      .split(",")
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean),
  ]
);

// Prefix wrapped/bridged hanya dianggap "wrapped" kalau sisinya aset real
// (BTC/ETH/SOL/USDC/...), supaya meme yang kebetulan diawali W/Z/CB (WOJAK, ZEBRA)
// tidak ikut ke-exclude.
const WRAP_SUFFIX = new Set([
  "BTC", "ETH", "SOL", "USDC", "USDT", "USD", "NEAR", "ATOM", "AVAX", "DOT",
  "LINK", "ARB", "OP", "MATIC", "POL", "TON", "SUI", "BCH", "LTC", "XRP",
  "BNB", "HYPE", "JUP", "ADA", "TIA", "INJ", "SEI", "APT", "RUNE", "GMX",
]);

function isExcludedBase(sym) {
  const u = String(sym || "").toUpperCase();
  if (!u) return false;
  if (EXCLUDE_SYMBOLS.has(u)) return true;
  const m = u.match(/^(W|Z|CB|N|E|B|R|S|Y|T)([A-Z0-9]{2,})$/);
  if (m && WRAP_SUFFIX.has(m[2])) return true;
  return false;
}

const quoteSymsOf = (s) => new Set((s.quoteAssets || ["SOL"]).map((q) => String(q).toUpperCase()));

// ─── Filter string untuk Pool Discovery API ───────────────────────
function buildFilters(s, timeframe) {
  const f = [
    "pool_type=dlmm",
    "base_token_has_critical_warnings=false",
    "quote_token_has_critical_warnings=false",
    "base_token_has_high_single_ownership=false",
    s.excludeHighSupplyConcentration ? "base_token_has_high_supply_concentration=false" : null,
    s.minMcap ? `base_token_market_cap>=${s.minMcap}` : null,
    s.maxMcap != null ? `base_token_market_cap<=${s.maxMcap}` : null,
    s.minHolders ? `base_token_holders>=${s.minHolders}` : null,
    s.minVolume ? `volume>=${s.minVolume}` : null,
    s.minTvl ? `tvl>=${s.minTvl}` : null,
    s.maxTvl != null ? `tvl<=${s.maxTvl}` : null,
    s.minFeeActiveTvlRatio > 0 ? `fee_active_tvl_ratio>=${s.minFeeActiveTvlRatio}` : null,
    s.minOrganic ? `base_token_organic_score>=${s.minOrganic}` : null,
    s.minQuoteOrganic ? `quote_token_organic_score>=${s.minQuoteOrganic}` : null,
    s.minTokenAgeHours != null
      ? `base_token_created_at<=${Date.now() - s.minTokenAgeHours * 3_600_000}`
      : null,
    s.maxTokenAgeHours > 0
      ? `base_token_created_at>=${Date.now() - s.maxTokenAgeHours * 3_600_000}`
      : null,
    s.minBinStep > 0 ? `dlmm_bin_step>=${s.minBinStep}` : null,
    s.maxBinStep && s.maxBinStep < 1000 ? `dlmm_bin_step<=${s.maxBinStep}` : null,
    Array.isArray(s.allowedLaunchpads) && s.allowedLaunchpads.length > 0
      ? `base_token_launchpad=[${s.allowedLaunchpads.join(",")}]`
      : null,
  ].filter(Boolean);
  return f.join("&&");
}

// ─── Screening utama ─────────────────────────────────────────────
export async function screenPools({ limit = 20, pages = 3 } = {}) {
  const s = config.screening;
  const timeframe = String(s.timeframe || "1h");
  const filters = buildFilters(s, timeframe);
  const wantPages = Math.max(1, Math.min(10, Number(pages) || 3));

  let rows = [];
  try {
    for (let page = 1; page <= wantPages; page++) {
      const url =
        `${API}/pools?page_size=50&page=${page}` +
        `&filter_by=${encodeURIComponent(filters)}` +
        `&timeframe=${encodeURIComponent(timeframe)}` +
        `&category=${encodeURIComponent(s.category || "trending")}`;
      const r = await getJson(url);
      const data = Array.isArray(r?.data) ? r.data : [];
      if (!data.length) break;
      rows.push(...data);
      if (data.length < 50) break;
    }
  } catch (e) {
    log("screen_warn", `pool discovery gagal: ${e.message}`);
    if (!rows.length)
      return { candidates: [], total: 0, filtered_examples: [{ name: "api", reason: e.message }] };
  }

  const quoteSyms = quoteSymsOf(s);
  const seen = new Set();
  const filtered = [];
  const pre = [];

  for (const p of rows) {
    const addr = p?.pool_address;
    if (!addr || seen.has(addr)) continue;
    seen.add(addr);

    const x = p.token_x || {};
    const y = p.token_y || {};
    const xs = String(x.symbol || "").toUpperCase();
    const ys = String(y.symbol || "").toUpperCase();
    const quoteIsY = quoteSyms.has(ys);
    const quoteIsX = quoteSyms.has(xs);
    let base, quote;
    if (quoteIsY) { base = x; quote = y; }
    else if (quoteIsX) { base = y; quote = x; }
    else {
      filtered.push({ name: p.name, reason: `quote tidak cocok (${xs}/${ys})` });
      continue;
    }

    // ── MEME ONLY ──
    if (isExcludedBase(base.symbol)) {
      filtered.push({ name: p.name, reason: `exclude (${base.symbol} bukan meme)` });
      continue;
    }
    if (p.is_blacklisted === true) {
      filtered.push({ name: p.name, reason: "pool ditandai blacklist oleh Meteora" });
      continue;
    }
    if (isBlacklisted(base.address) || isSymbolBlacklisted(base.symbol)) {
      filtered.push({ name: p.name, reason: `blacklist (${base.symbol})` });
      continue;
    }

    const launchpad = p.base_token_launchpad || base.launchpad || "";
    if (Array.isArray(s.blockedLaunchpads) && s.blockedLaunchpads.length > 0) {
      const lp = String(launchpad).toLowerCase();
      if (lp && s.blockedLaunchpads.map((b) => String(b).toLowerCase()).includes(lp)) {
        filtered.push({ name: p.name, reason: `launchpad diblok (${launchpad})` });
        continue;
      }
    }

    const tvl = num(p.tvl);
    const volume = num(p.volume); // volume window (sesuai timeframe)
    const mcap = num(base.market_cap ?? base.fdv);
    const holders = num(p.base_token_holders ?? base.holders);
    const binStep = num(p.dlmm_params?.bin_step);
    const createdMs = num(base.created_at ?? p.pool_created_at) || null;
    const ageHours = createdMs ? (Date.now() - createdMs) / 3_600_000 : null;

    // Double-check (API filter kadang longgar) ──
    const reasons = [];
    if (s.minTvl && tvl < s.minTvl) reasons.push(`tvl $${Math.round(tvl)} < ${s.minTvl}`);
    if (s.maxTvl != null && tvl > s.maxTvl) reasons.push(`tvl $${Math.round(tvl)} > ${s.maxTvl}`);
    if (s.minVolume && volume < s.minVolume) reasons.push(`vol $${Math.round(volume)} < ${s.minVolume}`);
    if (s.minMcap && mcap && mcap < s.minMcap) reasons.push(`mcap $${Math.round(mcap)} < ${s.minMcap}`);
    if (s.maxMcap && mcap && mcap > s.maxMcap) reasons.push(`mcap $${Math.round(mcap)} > ${s.maxMcap}`);
    if (s.minHolders && holders && holders < s.minHolders) reasons.push(`holders ${holders} < ${s.minHolders}`);
    if (s.minTokenAgeHours != null && ageHours != null && ageHours < s.minTokenAgeHours)
      reasons.push(`umur ${ageHours.toFixed(1)}j < ${s.minTokenAgeHours}j`);
    if (!(binStep > 0)) reasons.push("bin_step tidak diketahui");
    if (reasons.length) { filtered.push({ name: p.name, reason: reasons.join(", ") }); continue; }

    pre.push({
      pool: addr,
      name: p.name,
      baseMint: base.address,
      baseSymbol: base.symbol,
      quoteMint: quote.address,
      quoteSymbol: quote.symbol,
      tvl: Math.round(tvl),
      activeTvl: Math.round(num(p.active_tvl)),
      volume24h: Math.round(volume), // window volume (timeframe)
      volumeWindow: Math.round(volume),
      mcap: mcap ? Math.round(mcap) : null,
      holders: holders || null,
      ageHours: ageHours != null ? Number(ageHours.toFixed(1)) : null,
      binStep,
      baseFeePct: num(p.fee_pct),
      feeTvl24: Number(num(p.fee_active_tvl_ratio).toFixed(4)),
      feeActiveTvlRatio: optNum(p.fee_active_tvl_ratio),
      volatility: optNum(p.volatility),
      organicScore: Math.round(num(base.organic_score)),
      launchpad,
      poolType: p.pool_type,
      apr: null,
      priceUsd: num(p.pool_price),
      createdAt: createdMs,
      liquidityActive: Math.round(num(p.active_tvl)),
      uniqueLps: optNum(p.unique_lps),
      priceChangePct: optNum(p.pool_price_change_pct),
      // audit meta (dari API, tanpa request tambahan)
      topHoldersPct: optNum(base.top_holders_pct),
      devBalancePct: optNum(base.dev_balance_pct),
      isVerified: base.is_verified === true,
      mintDisabled: base.has_mint_authority === false,
      freezeDisabled: base.has_freeze_authority === false,
    });
  }

  pre.sort((a, b) => b.volumeWindow - a.volumeWindow);

  // ─── GMGN anti-scam enrich (top N) ───────────────────────────────
  // Dedupe per base token — satu token cuma boleh muncul sekali (pool paling ramai).
  const seenMint = new Set();
  const deduped = [];
  for (const c of pre) {
    const key = String(c.baseMint || "").toLowerCase();
    if (key && seenMint.has(key)) {
      filtered.push({ name: c.name, reason: `duplikat base token ${c.baseSymbol}` });
      continue;
    }
    if (key) seenMint.add(key);
    deduped.push(c);
  }

  let candidates = deduped.slice(0, Math.max(limit, 0) + 5);
  if (s.gmgnEnrich !== false && (config.gmgn?.apiKey || process.env.GMGN_API_KEY) && candidates.length) {
    const enriched = [];
    for (const c of candidates) {
      await enrichWithGmgn(c);
      const g = c.gmgn;
      if (g && !g.passed) {
        filtered.push({ name: c.name, reason: `gmgn: ${g.reasons.join(", ")}` });
        log("screen_gmgn", `${c.name}: reject (${g.reasons.join(", ")})`);
        continue;
      }
      if (!g) c.gmgnMissing = true; // data GMGN gagal — tetap lolos, ditandai
      enriched.push(c);
    }
    candidates = enriched;
  }

  candidates = candidates.slice(0, limit);

  return {
    candidates,
    total: rows.length,
    filtered_examples: filtered.slice(0, 8),
  };
}

/** Detail satu pool dari Pool Discovery API (opsional). */
export async function getPoolInfo(poolAddress) {
  try {
    const url =
      `${API}/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}` +
      `&timeframe=${encodeURIComponent(String(config.screening.timeframe || "1h"))}`;
    const r = await getJson(url);
    return (r?.data || [])[0] ?? null;
  } catch {
    return null;
  }
}
