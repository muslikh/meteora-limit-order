import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

// Resolve next to the code (not the shell's cwd) so `node /path/to/cli.js` finds the same .env.
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ENV_PATH = path.join(ROOT, ".env");
const DEFAULT_KEY_PATH = path.join(ROOT, ".envrypt");
const V2_PREFIX = "v2:";

function isEncryptedMarker(line) {
  return line.trim().toLowerCase() === "# encrypted";
}

function parseEncryptedKeys(filePath) {
  if (!fs.existsSync(filePath)) return new Set();

  const encrypted = new Set();
  let encryptedNext = false;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      encryptedNext = false;
      continue;
    }
    if (isEncryptedMarker(trimmed)) {
      encryptedNext = true;
      continue;
    }
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (match && encryptedNext) encrypted.add(match[1]);
    encryptedNext = false;
  }
  return encrypted;
}

function getEnvcryptKey(keyPath = DEFAULT_KEY_PATH) {
  const key =
    process.env.ENVRYPT_KEY ||
    process.env.ENVCRYPT_KEY ||
    (fs.existsSync(keyPath) ? fs.readFileSync(keyPath, "utf8").trim() : "");

  if (!key) return null;
  if (key.length < 8) {
    throw new Error("Envrypt encryption key must be at least 8 characters long.");
  }
  return key;
}

function shouldEncryptEnvKey(envKey) {
  return envKey.endsWith("_KEY") ||
    envKey.startsWith("ENVRIPT_") ||
    /(?:PRIVATE|SECRET|TOKEN|PASSPHRASE|PASSWORD|MNEMONIC)/i.test(envKey);
}

/**
 * v2: AES-256-GCM, key derived with scrypt and a random per-value salt.
 * Output: "v2:" + base64(salt[16] | iv[12] | tag[16] | ciphertext).
 * (The legacy format is a repeating-key XOR — readable by anyone with two encrypted values.)
 */
export function envryptEncrypt(value, key) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const k = crypto.scryptSync(String(key), salt, 32);
  const cipher = crypto.createCipheriv("aes-256-gcm", k, iv);
  const ct = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  return V2_PREFIX + Buffer.concat([salt, iv, cipher.getAuthTag(), ct]).toString("base64");
}

export function envryptDecrypt(value, key) {
  const str = String(value);
  if (!str.startsWith(V2_PREFIX)) return legacyDecrypt(str, key);
  const buf = Buffer.from(str.slice(V2_PREFIX.length), "base64");
  if (buf.length < 44) throw new Error("Encrypted env value is truncated");
  const k = crypto.scryptSync(String(key), buf.subarray(0, 16), 32);
  const decipher = crypto.createDecipheriv("aes-256-gcm", k, buf.subarray(16, 28));
  decipher.setAuthTag(buf.subarray(28, 44));
  try {
    return Buffer.concat([decipher.update(buf.subarray(44)), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Could not decrypt env value — wrong envrypt key?");
  }
}

/** Legacy XOR format — kept only so existing .env files keep working. Re-run `npm run env:encrypt` to upgrade. */
export function legacyEncrypt(value, key) {
  return Buffer.from(
    Array.from(String(value), (char, index) =>
      String.fromCharCode(char.charCodeAt(0) ^ key.charCodeAt(index % key.length))
    ).join(""),
    "ascii",
  ).toString("base64");
}

function legacyDecrypt(value, key) {
  const encrypted = Buffer.from(String(value), "base64").toString("utf8");
  return Array.from(encrypted, (char, index) =>
    String.fromCharCode(char.charCodeAt(0) ^ key.charCodeAt(index % key.length))
  ).join("");
}

export function loadEnv({ envPath = DEFAULT_ENV_PATH, keyPath = DEFAULT_KEY_PATH, override = false } = {}) {
  dotenv.config({ path: envPath, override, quiet: true });

  const encryptedKeys = parseEncryptedKeys(envPath);
  if (encryptedKeys.size === 0) return { encryptedKeys: [] };

  const key = getEnvcryptKey(keyPath);
  if (!key) {
    throw new Error(
      `Encrypted env values found in ${envPath}, but no envrypt key was provided. ` +
      "Create .envrypt or set ENVRYPT_KEY / ENVCRYPT_KEY.",
    );
  }

  for (const envKey of encryptedKeys) {
    const value = process.env[envKey];
    if (value == null || value === "") continue;
    process.env[envKey] = envryptDecrypt(value, key);
  }

  return { encryptedKeys: [...encryptedKeys] };
}

export function encryptEnvRaw({
  rawPath = path.join(ROOT, ".env.raw"),
  outPath = DEFAULT_ENV_PATH,
  keyPath = DEFAULT_KEY_PATH,
} = {}) {
  if (!fs.existsSync(rawPath)) {
    throw new Error(`No ${rawPath} file found.`);
  }

  const key = getEnvcryptKey(keyPath);
  if (!key) {
    throw new Error("Create .envrypt or set ENVRYPT_KEY / ENVCRYPT_KEY before encrypting.");
  }

  const parsed = dotenv.parse(fs.readFileSync(rawPath, "utf8"));
  const lines = ["# Envrypt managed environment file.", ""];
  for (const [envKey, value] of Object.entries(parsed)) {
    if (shouldEncryptEnvKey(envKey)) {
      lines.push("# encrypted");
      lines.push(`${envKey}=${envryptEncrypt(value, key)}`, "");
    } else {
      lines.push(`${envKey}=${value}`);
    }
  }

  fs.writeFileSync(outPath, `${lines.join("\n").replace(/\n+$/, "")}\n`);
  return { rawPath, outPath };
}

loadEnv();
