/**
 * Token blacklist — mints yang tidak boleh di-deploy.
 * Screening menolak token ada di daftar ini sebelum kandidat dipakai.
 * Bisa dikelola lewat Telegram ("blacklist <symbol/mint> ...").
 */
import fs from "fs";
import { log } from "../logger.js";
import { repoPath } from "../repo-root.js";

const BLACKLIST_FILE = repoPath("token-blacklist.json");

function load() {
  if (!fs.existsSync(BLACKLIST_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(BLACKLIST_FILE, "utf8"));
  } catch {
    return {};
  }
}

function save(data) {
  fs.writeFileSync(BLACKLIST_FILE, JSON.stringify(data, null, 2));
}

/** True kalau mint ada di blacklist. */
export function isBlacklisted(mint) {
  if (!mint) return false;
  const db = load();
  return !!db[String(mint).toLowerCase()];
}

/** True kalau simbol (uppercase) ada di blacklist berdasarkan symbol. */
export function isSymbolBlacklisted(symbol) {
  if (!symbol) return false;
  const u = String(symbol).toUpperCase();
  const db = load();
  return Object.values(db).some((e) => String(e.symbol || "").toUpperCase() === u);
}

export function addToBlacklist({ mint, symbol, reason }) {
  if (!mint) return { error: "mint required" };
  const db = load();
  const m = String(mint).toLowerCase();
  if (db[m]) return { already_blacklisted: true, mint, symbol: db[m].symbol, reason: db[m].reason };
  db[m] = { symbol: symbol || "UNKNOWN", reason: reason || "no reason", added_at: new Date().toISOString(), added_by: "agent" };
  save(db);
  log("blacklist", `Blacklisted ${symbol || mint}: ${reason}`);
  return { blacklisted: true, mint, symbol, reason };
}

export function removeFromBlacklist({ mint }) {
  if (!mint) return { error: "mint required" };
  const db = load();
  const m = String(mint).toLowerCase();
  if (!db[m]) return { error: `Mint ${mint} not on blacklist` };
  const entry = db[m];
  delete db[m];
  save(db);
  log("blacklist", `Removed ${entry.symbol || mint} from blacklist`);
  return { removed: true, mint, was: entry };
}

export function listBlacklist() {
  const db = load();
  const entries = Object.entries(db).map(([mint, info]) => ({ mint, ...info }));
  return { count: entries.length, blacklist: entries };
}
