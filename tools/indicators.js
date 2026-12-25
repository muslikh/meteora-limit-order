// Indikator untuk bot limit order.
// sumber candle: API Agent Meridian (hanya 5_MINUTE / 15_MINUTE).
// Untuk timeframe lebih besar (1h, 4h) candle 15m di-resample di sisi bot.

const API_BASE = () => String(process.env.INDICATOR_API_BASE || "https://api.agentmeridian.xyz/api").replace(/\/+$/, "");
const API_KEY = () => process.env.INDICATOR_API_KEY || process.env.LPAGENT_API_KEY || "";

export const TIMEFRAMES = {
  "5_MINUTE": { label: "5m", seconds: 300, base: "5_MINUTE", factor: 1 },
  "15_MINUTE": { label: "15m", seconds: 900, base: "15_MINUTE", factor: 1 },
  "1_HOUR": { label: "1h", seconds: 3600, base: "15_MINUTE", factor: 4 },
  "4_HOUR": { label: "4h", seconds: 14400, base: "15_MINUTE", factor: 16 },
};

export function normalizeTimeframe(tf) {
  const k = String(tf || "15_MINUTE").toUpperCase().replace(/[\s-]/g, "_");
  if (TIMEFRAMES[k]) return k;
  const alias = { "1H": "1_HOUR", "4H": "4_HOUR", "5M": "5_MINUTE", "15M": "15_MINUTE" };
  if (alias[k]) return alias[k];
  return "15_MINUTE";
}

async function getJson(url, { timeoutMs = 12000, retries = 3 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json", ...(API_KEY() ? { "x-api-key": API_KEY() } : {}) },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return res.json();
      lastErr = new Error(`${new URL(url).host} HTTP ${res.status}`);
      // 4xx (kecuali 429) tidak akan sembuh dengan retry
      if (res.status >= 400 && res.status < 500 && res.status !== 429) throw lastErr;
    } catch (e) {
      lastErr = e;
      if (/HTTP 4/.test(e.message) && !/429/.test(e.message)) throw e;
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
  throw lastErr;
}

/** Candle mentah dari API (5m atau 15m). */
export async function fetchCandles(mint, interval) {
  const search = new URLSearchParams({ interval, candles: "500" });
  const payload = await getJson(`${API_BASE()}/chart-indicators/${mint}?${search}`);
  const candles = Array.isArray(payload?.candles) ? payload.candles : [];
  if (!candles.length) throw new Error(`tidak ada candle untuk ${mint.slice(0, 8)} @${interval}`);
  return candles.map((c) => ({
    time: Number(c.time),
    open: Number(c.open),
    high: Number(c.high),
    low: Number(c.low),
    close: Number(c.close),
    volume: Number(c.volume || 0),
  }));
}

/** Gabungkan candle base (15m) menjadi timeframe lebih besar. */
export function resample(candles, factor) {
  const n = Math.max(1, Math.round(Number(factor) || 1));
  if (n === 1) return candles;
  const out = [];
  for (let i = 0; i < candles.length; i += n) {
    const group = candles.slice(i, i + n);
    if (!group.length) break;
    out.push({
      time: group[0].time,
      open: group[0].open,
      high: Math.max(...group.map((c) => c.high)),
      low: Math.min(...group.map((c) => c.low)),
      close: group[group.length - 1].close,
      volume: group.reduce((s, c) => s + (c.volume || 0), 0),
    });
  }
  return out;
}

/**
 * Supertrend klasik: ATR(period) + band.
 * returns { series: [{time, value, direction}], last: {value, direction} }
 */
export function computeSupertrend(candles, { period = 10, multiplier = 3 } = {}) {
  if (!Array.isArray(candles) || candles.length < period + 2) {
    throw new Error(`butuh ≥${period + 2} candle untuk Supertrend (punya ${candles?.length ?? 0})`);
  }
  const tr = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    tr.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }
  // ATR (SMA sederhana; cukup stabil untuk tahap ini)
  const atr = (i) => {
    const slice = tr.slice(i - period + 1, i + 1);
    return slice.reduce((a, b) => a + b, 0) / slice.length;
  };

  const series = [];
  let upper = null, lower = null, dir = "bullish", st = null;

  for (let i = period; i < candles.length; i++) {
    const c = candles[i];
    const a = atr(i - 1);
    const hl2 = (c.high + c.low) / 2;
    const basicUpper = hl2 + multiplier * a;
    const basicLower = hl2 - multiplier * a;

    if (upper == null) { upper = basicUpper; lower = basicLower; }
    // band pengikat
    upper = (basicUpper < upper || candles[i - 1].close > upper) ? basicUpper : upper;
    lower = (basicLower > lower || candles[i - 1].close < lower) ? basicLower : lower;

    if (st == null) {
      dir = c.close > (basicUpper + basicLower) / 2 ? "bullish" : "bearish";
      st = dir === "bullish" ? lower : upper;
    } else if (dir === "bullish" && c.close < lower) {
      dir = "bearish"; st = upper;
    } else if (dir === "bearish" && c.close > upper) {
      dir = "bullish"; st = lower;
    } else {
      st = dir === "bullish" ? lower : upper;
    }
    series.push({ time: c.time, value: st, direction: dir });
  }
  const last = series[series.length - 1];
  return { series, last };
}

/** Dapatkan candle + Supertrend untuk timeframe yang diminta (resample bila perlu). */
export async function getSupertrend(mint, timeframe, { period = 10, multiplier = 3, closedCandleOnly = true } = {}) {
  const tf = normalizeTimeframe(timeframe);
  const meta = TIMEFRAMES[tf];
  const raw = await fetchCandles(mint, meta.base);
  // buang candle yang belum close (kecuali diminta lain)
  const src = closedCandleOnly ? raw.slice(0, -1) : raw;
  const candles = resample(src, meta.factor);
  const st = computeSupertrend(candles, { period, multiplier });
  const lastCandle = candles[candles.length - 1];
  return {
    timeframe: tf,
    meta,
    candles,
    supertrend: st.last,
    series: st.series,
    price: lastCandle.close,
    candleCount: candles.length,
  };
}

/** RSI sederhana untuk konfirmasi. */
export function computeRsi(candles, period = 14) {
  if (candles.length < period + 1) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = candles[i].close - candles[i - 1].close;
    if (d >= 0) gain += d; else loss -= d;
  }
  let avgGain = gain / period, avgLoss = loss / period;
  for (let i = period + 1; i < candles.length; i++) {
    const d = candles[i].close - candles[i - 1].close;
    const g = d > 0 ? d : 0, l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/**
 * Cek apakah harga BELUM pernah menyentuh/menembus garis Supertrend dalam
 * `lookback` candle terakhir (yang sudah close).
 *
 * Aturan: pada tiap candle i di rentang lookback, low(i) harus DI ATAS garis ST(i).
 * Kalau ada satu candle saja yang low-nya <= ST, dianggap "sudah sentuh".
 *
 * @param {Array} candles  candle hasil resample (punya high/low/close)
 * @param {Array} series   series Supertrend [{time, value, direction}]
 * @param {number} lookback jumlah candle ke belakang yang dicek
 * @param {number} tolerancePct toleransi sentuhan dalam persen (0 = ketat)
 * @returns {{untouched:boolean, touchedIndex:number|null, minGapPct:number|null, checked:number}}
 */
export function checkUntouchedSupertrend(candles, series, lookback = 10, tolerancePct = 0) {
  if (!Array.isArray(candles) || !Array.isArray(series) || !series.length) {
    return { untouched: false, touchedIndex: null, minGapPct: null, checked: 0 };
  }
  // series dan candles punya time yang sama (series mulai setelah periode ATR)
  const byTime = new Map(series.map((s) => [s.time, s]));
  const aligned = candles.filter((c) => byTime.has(c.time)).map((c) => ({ c, st: byTime.get(c.time) }));
  const n = Math.max(0, Math.min(Number(lookback) || 0, aligned.length));
  if (n === 0) return { untouched: true, touchedIndex: null, minGapPct: null, checked: 0 };

  const slice = aligned.slice(-n);
  let touched = null;
  let minGapPct = null;
  const tol = Math.abs(Number(tolerancePct) || 0) / 100;

  for (let i = 0; i < slice.length; i++) {
    const { c, st } = slice[i];
    const level = st.value * (1 - tol);
    const gapPct = st.value > 0 ? ((c.low - st.value) / st.value) * 100 : null;
    if (gapPct != null && (minGapPct == null || gapPct < minGapPct)) minGapPct = gapPct;
    if (c.low <= level) {
      touched = aligned.length - slice.length + i;
      break;
    }
  }
  return {
    untouched: touched == null,
    touchedIndex: touched,
    minGapPct: minGapPct != null ? Number(minGapPct.toFixed(3)) : null,
    checked: slice.length,
  };
}
