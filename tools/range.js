// Hitung range bin dari level Supertrend.
//
// Aturan (sesuai permintaan operator):
//   - batas BAWAH range = level Supertrend (harga acuan)
//   - batas ATAS range = batas bawah + spreadPct% (default 2%)
//   - limit BUY single-sided: semua likuiditas di BAWAH harga sekarang, beds_above = 0
//
// Jadi order terisi kalau harga turun masuk ke [ST, ST+spread].

import { config } from "../config.js";

/**
 * @param {object} args
 * @param {number} args.price            harga sekarang (token per quote)
 * @param {number} args.supertrend       level supertrend (harga)
 * @param {number} args.binStep          bin step pool (basis poin, mis. 20 = 0.2%)
 * @param {number} [args.spreadPct]      lebar range di atas ST, persen
 * @param {number} [args.binsAbove]      default 0
 * @returns {{minBinId:number,maxBinId:number,binsBelow:number,binsAbove:number,lowerPrice:number,upperPrice:number,distPct:number,reason:string|null}}
 */
export function computeRange({ price, supertrend, binStep, spreadPct = null, binsAbove = null }) {
  const cfg = config;
  const spread = spreadPct == null ? cfg.supertrend.spreadPct : Number(spreadPct);
  const binsAboveCfg = binsAbove == null ? cfg.order.binsAbove : Number(binsAbove);

  if (!Number.isFinite(price) || price <= 0) throw new Error("harga tidak valid");
  if (!Number.isFinite(supertrend) || supertrend <= 0) throw new Error("supertrend tidak valid");
  if (!Number.isFinite(binStep) || binStep <= 0) throw new Error("binStep tidak valid");

  const lowerPrice = supertrend;
  const upperPrice = supertrend * (1 + spread / 100);

  // Bin step dalam persen per bin: binStep = basis point (20 → 0.20%)
  const stepPct = binStep / 100;

  // Bins di bawah harga sekarang sampai batas bawah range
  const distPct = ((price - lowerPrice) / price) * 100; // seberapa dalam harga di atas ST
  const rawBins = Math.round(((price - lowerPrice) / price) * 100 / stepPct);
  const binsBelow = Math.max(cfg.order.minBins, Math.min(cfg.order.maxBins, rawBins));

  // Batas atas dalam bin (dari harga sekarang ke atas): 0 = limit buy
  const upperBins = Math.max(0, Math.round(((upperPrice - price) / price) * 100 / stepPct));

  let reason = null;
  if (price <= lowerPrice) reason = `harga (${price}) sudah di bawah/level ST (${lowerPrice})`;
  else if (distPct < cfg.supertrend.minDistancePct) reason = `jarak ke ST ${distPct.toFixed(2)}% < min ${cfg.supertrend.minDistancePct}%`;
  else if (rawBins < cfg.order.minBins) reason = `bins ${rawBins} < min ${cfg.order.minBins}`;

  return {
    minBinId: 0, // diisi pemanggil dari active bin
    maxBinId: 0,
    binsBelow,
    binsAbove: Math.max(binsAboveCfg, upperBins),
    lowerPrice,
    upperPrice,
    distPct: Number(distPct.toFixed(3)),
    reason,
  };
}
