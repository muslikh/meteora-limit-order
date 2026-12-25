# 🎯 Meteora Limit Order Bot

Bot limit order untuk Meteora DLMM di Solana. **Terpisah total dari meridian** —
wallet sendiri, bot Telegram sendiri, folder sendiri (`/root/limitorder`).

## Konsep

Limit BUY di DLMM = posisi **single-sided quote** (SOL/USDC) yang ditaruh di
bawah harga sekarang. Selama harga turun masuk range, order keisi dan posisi
jadi LP aktif (dapat fee). Range dipatok ke **Supertrend**, bukan tebakan persen:

```
batas BAWAH range  = level Supertrend
batas ATAS  range  = batas bawah + spreadPct% (default 2%)
binsAbove          = 0  → semua likuiditas di bawah harga (limit buy)
```

Filter tambahan: **harga belum boleh pernah menyentuh garis ST** dalam N candle
terakhir (`untouchedCandles`, default 10). Ini memisahkan "masih di kaki trend"
dari "entry telat". Toleransi sentuhan bisa diatur (`touchTolerancePct`).

Kalau harga sekarang masih di atas ST, jarak `(harga − ST)` dibagi `binStep`
menjadi `binsBelow` (di-clamp `minBins..maxBins`). Order terisi saat harga
turun menyentuh level ST.

## Timeframe

API indikator Agent Meridian hanya menyediakan **5m dan 15m**. Untuk 1h/4h
candle 15m di-resample di sisi bot (1h = 4 candle, 4h = 16 candle), lalu
Supertrend (ATR10 × 3) + RSI dihitung lokal.

## Alur

```
screen (Meteora datapi)  → filter tvl/vol/mcap/holders/bin_step
   ↓
supertrend (5m/15m/1h/4h)  → wajib bullish (configurable)
   ↓
range  → binsBelow dari jarak harga→ST, binsAbove=0
   ↓
deploy → initializePositionAndAddLiquidityByStrategy (totalXAmount=0)
   ↓
monitor → TP / SL / trailing  → closePosition + claimSwapFee
```

## Setting (Telegram menu)

| Halaman | Isi |
|---|---|
| 🎯 Limit Order | **min MCap (lantai 1 juta)**, max MCap, min/max TVL, min Volume, min Holders, min/max Age, screening limit |
| ⚙️ Indikator | timeframe 5m/15m/1h/4h, spread di atas ST, arah ST, min jarak ke ST, closed-candle-only, **belum sentuh ST (N candle)**, toleransi sentuh % |
| 💰 Order | amount SOL, max orders, min/max bins, cooldown, strategi (bid_ask/spot), auto deploy on/off |
| 🎚️ Exit | **TP 10%** (default), SL %, trailing on/off + trigger/drop, auto swap, auto claim |
| ⏱️ Schedule | interval screening/management, gas reserve, trading on/off |

Tombol aksi: `🔎 Screen sekarang`, `📂 Orders`, `🛡️ Status`, `📉 Manage (cek TP/SL)`.

## Setup

```bash
cd /root/limitorder
cp .env.example .env      # isi wallet + Telegram bot token (BEDA dari meridian)
npm install
node scripts/patch-anchor.js   # wajib: patch ESM dir-import @coral-xyz/anchor
DRY_RUN=true node index.js
```

`.env`:

| Key | Isi |
|---|---|
| `WALLET_PRIVATE_KEY` | base58 secret key — **pakai wallet sendiri** |
| `RPC_URL` | RPC Solana (Helius dll) |
| `TELEGRAM_BOT_TOKEN` | bot baru dari @BotFather (kalau sama dengan meridian, `getUpdates` bentrok) |
| `TELEGRAM_CHAT_ID` | chat id tujuan |
| `INDICATOR_API_KEY` | `bWVyaWRpYW4taXMtdGhlLWJlc3QtYWdlbnRz` (public) |
| `DRY_RUN` | `true` untuk uji tanpa tx |
| `PRIORITY_FEE_MICROLAMPORTS` | 0 = tanpa priority fee |

## Service

```bash
systemctl enable --now limitorder
journalctl -u limitorder -f
```

`limitorder.service` pakai `MemoryMax=180M` (server2 RAM 801MB).

## Struktur

```
index.js            entry: cron + telegram
config.js           config dari user-config.json + default
engine.js           screening → supertrend → range → deploy → monitor
telegram.js         menu tombol + polling
state.js            orders.json (order aktif + histori)
tools/indicators.js candle → resample → supertrend/RSI
tools/range.js      level ST → binsBelow/binsAbove + harga range
tools/dlmm.js       deploy single-sided, claimSwapFee, closePosition
tools/screening.js  Meteora datapi pools + filter
scripts/patch-anchor.js  patch ESM @coral-xyz/anchor
```

## Catatan

- `orders.json` menyimpan order aktif supaya bisa dipulihkan setelah restart.
- `ageHours` dari API = umur **pool**, bukan umur token (API tidak menyediakan
  umur token di data pool) — default `maxTokenAgeHours: 0` (tidak dibatasi).
- Kalau indikator API balas 502 (sering), request di-retry 3× dengan backoff.
