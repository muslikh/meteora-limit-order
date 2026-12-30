// Config untuk bot limit order Meteora.
// Semua nilai bisa diubah lewat user-config.json (dan dari menu Telegram).
import fs from "fs";
import { REPO_ROOT, repoPath } from "./repo-root.js";

export { REPO_ROOT, repoPath };

const USER_CONFIG_PATH = repoPath("user-config.json");

// Lantai minimum MCap: token kecil (<1M) terlalu rawan rug, jadi tidak boleh
// diset di bawah ini lewat menu maupun config.
export const MIN_MCAP_FLOOR = 1_000_000;

function readJsonIfExists(p) {
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new Error(`${p} bukan JSON valid (${e.message}). Perbaiki dulu.`);
  }
}

const u = readJsonIfExists(USER_CONFIG_PATH);
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
// null = OFF (mis. stopLossPct: null untuk matikan SL). undefined/absen = pakai default.
const numOrNull = (v, d) => (v === null ? null : num(v, d));
const bool = (v, d) => (v === undefined ? d : !!v);

export const config = {
  wallet: {
    baseAsset: String(u.baseAsset || "SOL").toUpperCase(), // SOL | USDC
  },

  screening: {
    source: String(u.screeningSource || "meteora").toLowerCase(), // meteora | gmgn
    minMcap: Math.max(MIN_MCAP_FLOOR, num(u.minMcap, MIN_MCAP_FLOOR)), // lantai 1 juta
    maxMcap: u.maxMcap === null ? null : num(u.maxMcap, 10_000_000),
    minTvl: num(u.minTvl, 10_000),
    maxTvl: u.maxTvl === null ? null : num(u.maxTvl, 1_000_000),
    minVolume: num(u.minVolume, 1_000),
    minHolders: num(u.minHolders, 200),
    minTokenAgeHours: num(u.minTokenAgeHours, 2),
    maxTokenAgeHours: u.maxTokenAgeHours === null ? null : num(u.maxTokenAgeHours, 0), // 0 = tidak dibatasi (pool age di API = umur pool, bukan token)
    minFeeTvlRatio: num(u.minFeeTvlRatio, 0.01),
    quoteAssets: Array.isArray(u.quoteAssets) ? u.quoteAssets : ["SOL", "USDC"],
    maxBundlerPct: num(u.maxBundlerPct, 40),
    maxTop10Pct: num(u.maxTop10Pct, 60),
    enrichLimit: num(u.enrichLimit, 20),
    // ── meridian-grade anti-scam (optional, all default off/null) ──
    minOrganic: u.minOrganic === undefined ? 40 : num(u.minOrganic, 40),
    minQuoteOrganic: u.minQuoteOrganic === undefined ? 40 : num(u.minQuoteOrganic, 40),
    minFeeActiveTvlRatio: num(u.minFeeActiveTvlRatio, 0),
    excludeHighSupplyConcentration: u.excludeHighSupplyConcentration !== false,
    maxBundlePct: num(u.maxBundlePct, 40),
    maxBotHoldersPct: num(u.maxBotHoldersPct, 30),
    minBinStep: u.minBinStep === undefined ? 0 : num(u.minBinStep, 0),
    maxBinStep: u.maxBinStep === undefined ? 1000 : num(u.maxBinStep, 1000),
    allowedLaunchpads: Array.isArray(u.allowedLaunchpads) ? u.allowedLaunchpads : [],
    blockedLaunchpads: Array.isArray(u.blockedLaunchpads) ? u.blockedLaunchpads : [],
    gmgnEnrich: u.gmgnEnrich !== false,
    timeframe: String(u.screeningTimeframe || "1h"),
    category: String(u.screeningCategory || "trending"),
  },

  // ── GMGN anti-scam enrich (key: GMGN_API_KEY) ──
  gmgn: {
    apiKey: String(u.gmgnApiKey || process.env.GMGN_API_KEY || ""),
    baseUrl: String(u.gmgnBaseUrl || "https://openapi.gmgn.ai"),
    requestDelayMs: num(u.gmgnRequestDelayMs, 350),
    maxRetries: num(u.gmgnMaxRetries, 2),
    minHolders: num(u.gmgnMinHolders ?? u.minHolders, 300),
    minTotalFeeSol: num(u.gmgnMinTotalFeeSol, 20),
    maxTop10HolderRate: num(u.gmgnMaxTop10HolderRate, 0.6),
    maxBundlerRate: num(u.gmgnMaxBundlerRate, 0.5),
    maxRatTraderRate: num(u.gmgnMaxRatTraderRate, 0.2),
    maxBotDegenRate: num(u.gmgnMaxBotDegenRate, 0.4),
    maxDevTeamHoldRate: num(u.gmgnMaxDevTeamHoldRate, 0.05),
    maxFreshWalletRate: u.gmgnMaxFreshWalletRate === undefined ? 0.3 : num(u.gmgnMaxFreshWalletRate, 0.3),
    maxRugRatio: num(u.gmgnMaxRugRatio, 0.3),
    maxSniperCount: num(u.gmgnMaxSniperCount, 20),
  },

  // ── Inti fitur: range order dipatok ke Supertrend ──
  supertrend: {
    timeframe: String(u.supertrendTimeframe || "15_MINUTE").toUpperCase(), // 5_MINUTE | 15_MINUTE | 1_HOUR | 4_HOUR
    // Batas BAWAH range = level Supertrend (harga acuan).
    // Batas ATAS range = ST + spreadPct% (default 2%) supaya order tetap kena
    // walau harga sedikit naik sebelum turun.
    spreadPct: num(u.supertrendSpreadPct, 2),
    // Filter arah: "bullish" = hanya saat ST naik, "any" = abaikan arah.
    direction: String(u.supertrendDirection || "bullish").toLowerCase(),
    // Minimal jarak harga sekarang ke ST (%) — kalau terlalu dekat, range jadi
    // sempit dan bins < 1. 0 = tidak dicek.
    minDistancePct: num(u.supertrendMinDistancePct, 0),
    // Buffer: ST dihitung dari candle yang sudah close (bukan yang jalan).
    closedCandleOnly: bool(u.supertrendClosedCandleOnly, true),
    // "belum sentuh Supertrend": dalam N candle close terakhir, LOW harga tidak
    // pernah menyentuh/menembus garis ST. Makin besar N, makin ketat.
    // 0 = filter off.
    untouchedCandles: num(u.supertrendUntouchedCandles, 10),
    // Toleransi sentuhan (persen dari level ST) — ATR-based range sering
    // "hampir" bersentuhan; 0 = harus benar-benar tidak melewati.
    touchTolerancePct: num(u.supertrendTouchTolerancePct, 0),
  },

  order: {
    amountSol: num(u.orderAmountSol ?? u.deployAmountSol, 0.05), // modal saat quote = SOL
    amountUsdc: num(u.orderAmountUsdc, 10),                       // modal saat quote = USDC
    binsAbove: num(u.orderBinsAbove, 0), // limit BUY: 0 bins di atas harga
    minBins: num(u.orderMinBins, 1),
    maxBins: num(u.orderMaxBins, 69),
    maxOrders: num(u.maxOrders, 3),
    cooldownMinutes: num(u.orderCooldownMinutes, 30), // 0 = cooldown OFF
    slippagePct: num(u.orderSlippagePct, 1),
    strategyType: String(u.orderStrategy || "bid_ask").toLowerCase(), // bid_ask | spot
    // native = limit order DLMM asli (placeLimitOrder, bid/ask per bin)
    // lp     = emulasi lama: posisi LP single-sided (deployLimitBuy)
    mode: String(u.orderMode || "native").toLowerCase(),
  },

  exit: {
    takeProfitPct: numOrNull(u.takeProfitPct, 10),
    stopLossPct: numOrNull(u.stopLossPct, -5),
    trailingEnabled: bool(u.trailingEnabled, true),
    trailingTriggerPct: numOrNull(u.trailingTriggerPct, 3),
    trailingDropPct: numOrNull(u.trailingDropPct, 1.5),
    autoSwap: bool(u.autoSwap, true), // swap hasil saat close
    autoClaim: bool(u.autoClaim, false),
    minProfitSwapUsd: num(u.minProfitSwapUsd, 0.5),
  },

  schedule: {
    screeningIntervalMin: num(u.screeningIntervalMin, 15),
    managementIntervalMin: num(u.managementIntervalMin, 5),
    autoDeploy: bool(u.autoDeploy, false), // false = manual lewat Telegram
    autoTradingEnabled: bool(u.autoTradingEnabled, true),
  },

  risk: {
    gasReserve: num(u.gasReserve, 0.02),
    maxDeployTotal: num(u.maxDeployTotal, 1),
  },

  telegram: {
    pollTimeoutSec: num(u.telegramPollTimeoutSec, 30),
  },

  ui: {
    // LIVE tooling: nilai persisted (user-config.json) menang; env DRY_RUN
    // hanya jadi default. Sebelumnya dihitung mentah dari env tiap boot,
    // jadi kalau user nyalain LIVE lewat Telegram terus service restart,
    // balik lagi ke DRY RUN (env .env = true).
    dryRun: bool(u.dryRun, process.env.DRY_RUN === "true"),
    // LIVE butuh penanda arm (live-guard.json). dryRun=false tanpa armLive()
    // berarti state tidak konsisten → paksa balik ke DRY RUN saat boot.
    requireArmForLive: bool(u.requireArmForLive, true),
  },
};

/** Mata uang quote aktif: SOL atau USDC. */
export function activeQuote() {
  return String(config.wallet.baseAsset || "SOL").toUpperCase() === "USDC" ? "USDC" : "SOL";
}

/** Modal order sesuai quote aktif (SOL vs USDC punya setting terpisah). */
export function activeAmount() {
  return activeQuote() === "USDC" ? Number(config.order.amountUsdc) : Number(config.order.amountSol);
}

/** Ganti quote aktif; dipanggil menu Telegram. */
export function setActiveQuote(quote) {
  config.wallet.baseAsset = String(quote).toUpperCase() === "USDC" ? "USDC" : "SOL";
  return config.wallet.baseAsset;
}

export default config;
