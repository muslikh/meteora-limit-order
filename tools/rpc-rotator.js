import { Connection } from "@solana/web3.js";

// Helper to wait
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Parses a comma-separated string of URLs or API keys into an array.
 */
function parseList(envStr, defaultItem) {
  const items = (envStr || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (items.length === 0 && defaultItem) items.push(defaultItem);
  return items;
}

// Shared cooldown state across all Connection instances
const rpcCooldowns = new Map();
const RPC_COOLDOWN_DURATION = 7 * 24 * 60 * 60 * 1000; // 7 days
const RPC_ERROR_COOLDOWN = 10000; // 10 seconds for network errors

// Shared round-robin state keyed by serialized RPC URLs list
const rpcIndices = new Map();

function getNextAvailableRpcIndex(rpcUrls) {
  const key = rpcUrls.join('|');
  const now = Date.now();
  let currentIndex = rpcIndices.get(key) || 0;

  for (let i = 0; i < rpcUrls.length; i++) {
    const candidateIndex = (currentIndex + i) % rpcUrls.length;
    const url = rpcUrls[candidateIndex];
    if (!rpcCooldowns.has(url) || rpcCooldowns.get(url) < now) {
      rpcIndices.set(key, (candidateIndex + 1) % rpcUrls.length);
      return candidateIndex;
    }
  }

  // If all are on cooldown, fallback to current index to keep trying
  const fallback = currentIndex % rpcUrls.length;
  rpcIndices.set(key, (fallback + 1) % rpcUrls.length);
  return fallback;
}

/**
 * Creates a Solana Connection that intercepts `fetch` calls and automatically
 * rotates across available RPC URLs using Round-Robin load balancing,
 * with automatic failover and cooldown if a 429 Too Many Requests or network error occurs.
 */
export function createRotatingConnection(rpcEnvStr) {
  const rpcUrls = parseList(rpcEnvStr, "https://api.mainnet-beta.solana.com");
  if (rpcUrls.length > 1) {
    console.log(`[RPC Rotator] Configured ${rpcUrls.length} RPC endpoint(s) with Round-Robin load balancing.`);
  }

  const customFetch = async (url, options) => {
    let attempts = 0;
    let selectedIndex = getNextAvailableRpcIndex(rpcUrls);

    while (attempts < rpcUrls.length) {
      const targetUrl = rpcUrls[selectedIndex];
      
      try {
        const res = await fetch(targetUrl, options);
        if (res.status === 429) {
          console.log(`[RPC Rotator] 429 Rate limit on ${targetUrl}, putting on cooldown for 7 days...`);
          rpcCooldowns.set(targetUrl, Date.now() + RPC_COOLDOWN_DURATION);
          attempts++;
          selectedIndex = getNextAvailableRpcIndex(rpcUrls);
          await sleep(200); // small delay before retry
          continue;
        }
        return res;
      } catch (err) {
        console.log(`[RPC Rotator] Fetch error on ${targetUrl} (${err.message}), putting on cooldown for 10s...`);
        rpcCooldowns.set(targetUrl, Date.now() + RPC_ERROR_COOLDOWN);
        attempts++;
        selectedIndex = getNextAvailableRpcIndex(rpcUrls);
        await sleep(200);
      }
    }
    // If all fail, try one last time and return the final promise (which may throw)
    return fetch(rpcUrls[selectedIndex], options);
  };

  const conn = new Connection(rpcUrls[0], {
    commitment: "confirmed",
    confirmTransactionInitialTimeout: 60000,
    disableRetryOnRateLimit: false,
    fetch: customFetch,
  });
  // Prevent @solana/web3.js from reusing a 30s-old cached 'finalized' blockhash
  // across multi-step operations (e.g. close -> create -> addLiquidity).
  conn._disableBlockhashCaching = true;
  return conn;
}

// Global state for Helius rotator
let heliusCurrentIndex = 0;
const heliusCooldowns = new Map();

/**
 * Performs a fetch to Helius for wallet balances, automatically rotating
 * through a list of Helius API keys using Round-Robin, with failover
 * if 429, 401, or 403 errors occur.
 */
export async function fetchWithHeliusRotation(walletAddress, heliusKeysStr) {
  const keys = parseList(heliusKeysStr);
  if (keys.length === 0) {
    throw new Error("HELIUS_API_KEY not set in .env");
  }

  const getNextHeliusIndex = () => {
    const now = Date.now();
    for (let i = 0; i < keys.length; i++) {
      const index = (heliusCurrentIndex + i) % keys.length;
      const key = keys[index];
      if (!heliusCooldowns.has(key) || heliusCooldowns.get(key) < now) {
         heliusCurrentIndex = (index + 1) % keys.length;
         return index;
      }
    }
    const fallback = heliusCurrentIndex % keys.length;
    heliusCurrentIndex = (fallback + 1) % keys.length;
    return fallback;
  };

  let attempts = 0;
  let selectedIndex = getNextHeliusIndex();

  while (attempts < keys.length) {
    const key = keys[selectedIndex];
    const url = `https://api.helius.xyz/v1/wallet/${walletAddress}/balances?api-key=${key}`;
    
    try {
      const res = await fetch(url);
      if (res.status === 429 || res.status === 401 || res.status === 403) {
        console.log(`[Helius Rotator] HTTP ${res.status} on key ending in ${key.slice(-4)}, cooldown 7 days...`);
        heliusCooldowns.set(key, Date.now() + (7 * 24 * 60 * 60 * 1000));
        attempts++;
        selectedIndex = getNextHeliusIndex();
        await sleep(200);
        continue;
      }
      return res;
    } catch (err) {
      console.log(`[Helius Rotator] Network error with key ending in ${key.slice(-4)} (${err.message}), cooldown 10s...`);
      heliusCooldowns.set(key, Date.now() + 10000);
      attempts++;
      selectedIndex = getNextHeliusIndex();
      await sleep(200);
    }
  }

  // If all failed, throw an error
  throw new Error(`Helius API failed after trying ${keys.length} keys.`);
}

/**
 * FIX: koneksi PIN ke SATU endpoint, tanpa rotasi.
 * Rotasi round-robin aman untuk read, tapi FATAL untuk alur transaksi:
 * getLatestBlockhash bisa dari node A sementara send/confirm ke node B yang
 * belum melihat blockhash itu → "block height exceeded" / signature not found.
 * Semua jalur kirim tx WAJIB pakai koneksi ini.
 */
let _pinned = null;
export function getPinnedConnection(rpcEnvStr) {
  if (_pinned) return _pinned;
  const urls = parseList(rpcEnvStr, "https://api.mainnet-beta.solana.com");
  _pinned = new Connection(urls[0], {
    commitment: "confirmed",
    confirmTransactionInitialTimeout: 90000,
    disableRetryOnRateLimit: false,
  });
  _pinned._disableBlockhashCaching = true;
  return _pinned;
}
