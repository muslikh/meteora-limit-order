/**
 * Convert a UI amount (e.g. 1.5 tokens) into the token's smallest unit as a decimal string.
 * Truncates (never rounds up past the wallet balance) and avoids float artefacts.
 */
export function toRawAmount(amount, decimals) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid amount: ${amount}`);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error(`Invalid decimals: ${decimals}`);
  const [intPart, fracPart = ""] = n.toFixed(Math.min(decimals + 4, 100)).split(".");
  return BigInt(intPart + fracPart.slice(0, decimals).padEnd(decimals, "0")).toString();
}
