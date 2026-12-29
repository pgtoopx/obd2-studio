/**
 * OBD2 Studio Worker — WebCrypto Helpers (zero external dependencies).
 * Works identically in Cloudflare Workers runtime and Node.js 24.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function bytesToBase64Url(bytes) {
  let binary = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 1) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(str) {
  if (typeof str !== "string" || !/^[A-Za-z0-9\-_]*$/.test(str)) {
    throw new Error("invalid_base64url");
  }
  const padLen = (4 - (str.length % 4)) % 4;
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToHex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < arr.length; i += 1) {
    out += arr[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function randomToken(byteLength = 32) {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return bytesToBase64Url(buf);
}

export function randomUuid() {
  return crypto.randomUUID();
}

export function isUuid(val) {
  return (
    typeof val === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val)
  );
}

export async function sha256Bytes(input) {
  const data = typeof input === "string" ? textEncoder.encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

export async function sha256Base64Url(input) {
  return bytesToBase64Url(await sha256Bytes(input));
}

export async function sha256Hex(input) {
  return bytesToHex(await sha256Bytes(input));
}

/**
 * Constant-time equality over SHA-256 digests so neither length nor prefix leaks.
 */
export async function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const [da, db] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < da.length; i += 1) {
    diff |= da[i] ^ db[i];
  }
  return diff === 0;
}

export async function pkceChallengeS256(verifier) {
  if (typeof verifier !== "string" || verifier.length < 43 || verifier.length > 128) {
    throw new Error("invalid_pkce_verifier");
  }
  return sha256Base64Url(verifier);
}

async function deriveKey(secret, domainLabel, usage) {
  if (typeof secret !== "string" || secret.length < 16) {
    throw new Error("missing_or_weak_secret");
  }
  const raw = await sha256Bytes(`${domainLabel}:${secret}`);
  if (usage === "hmac") {
    return crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"]
    );
  }
  if (usage === "aes-gcm") {
    return crypto.subtle.importKey(
      "raw",
      raw,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }
  throw new Error("unsupported_key_usage");
}

export async function encryptAead(plaintext, secret, aad = "") {
  const key = await deriveKey(secret, "obd2-aead-v1", "aes-gcm");
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const additionalData = textEncoder.encode(String(aad));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData, tagLength: 128 },
    key,
    textEncoder.encode(String(plaintext))
  );
  return `v1.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(ct))}`;
}

export async function decryptAead(encoded, secret, aad = "") {
  if (typeof encoded !== "string") throw new Error("invalid_ciphertext");
  const parts = encoded.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") throw new Error("invalid_ciphertext");
  const iv = base64UrlToBytes(parts[1]);
  const ct = base64UrlToBytes(parts[2]);
  if (iv.length !== 12 || ct.length < 16) throw new Error("invalid_ciphertext");
  const key = await deriveKey(secret, "obd2-aead-v1", "aes-gcm");
  const additionalData = textEncoder.encode(String(aad));
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData, tagLength: 128 },
    key,
    ct
  );
  return textDecoder.decode(pt);
}

/**
 * Compact HMAC-SHA256 signed token (no alg header, no key selector).
 * Format: v1.<payloadB64Url>.<sigB64Url>
 */
export async function signSessionToken(payload, secret) {
  const key = await deriveKey(secret, "obd2-session-v1", "hmac");
  const body = bytesToBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const signingInput = `v1.${body}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, textEncoder.encode(signingInput))
  );
  return `${signingInput}.${bytesToBase64Url(sig)}`;
}

export async function verifySessionToken(token, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  let key;
  try {
    key = await deriveKey(secret, "obd2-session-v1", "hmac");
  } catch {
    return null;
  }
  const signingInput = `v1.${parts[1]}`;
  let sigBytes;
  try {
    sigBytes = base64UrlToBytes(parts[2]);
  } catch {
    return null;
  }
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    textEncoder.encode(signingInput)
  );
  if (!ok) return null;
  let payload;
  try {
    payload = JSON.parse(textDecoder.decode(base64UrlToBytes(parts[1])));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowSec
  ) {
    return null;
  }
  if (
    typeof payload.iat !== "number" ||
    !Number.isFinite(payload.iat) ||
    payload.iat > nowSec + 30
  ) {
    return null;
  }
  if (
    !isUuid(payload.sub) ||
    !isUuid(payload.vid) ||
    typeof payload.sid !== "string" ||
    payload.sid.length < 16 ||
    typeof payload.sv !== "number" ||
    !Number.isInteger(payload.sv) ||
    payload.sv < 1 ||
    (payload.typ !== "web" && payload.typ !== "mobile")
  ) {
    return null;
  }
  return payload;
}

/**
 * Strictly verifies an OIDC RS256 ID Token against server-fetched JWKS.
 * Rejects alg confusion, embedded keys (jwk/jku/x5u), wrong issuer/audience/nonce,
 * expired tokens, and unverified email when required.
 */
export async function verifyRs256Jwt(
  jwt,
  {
    issuer,
    audience,
    nonce = null,
    requireVerifiedEmail = false,
    jwks,
    nowSec = Math.floor(Date.now() / 1000),
  } = {}
) {
  if (typeof jwt !== "string" || jwt.length > 16384) {
    throw new Error("invalid_jwt");
  }
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new Error("invalid_jwt");

  const header = JSON.parse(textDecoder.decode(base64UrlToBytes(parts[0])));
  if (!header || typeof header !== "object" || Array.isArray(header)) {
    throw new Error("invalid_jwt_header");
  }
  if (header.alg !== "RS256") throw new Error("disallowed_jwt_alg");
  if ("jwk" in header || "jku" in header || "x5u" in header) {
    throw new Error("forbidden_jwt_header_key");
  }
  if (!jwks || !Array.isArray(jwks.keys)) throw new Error("invalid_jwks");

  const jwk = jwks.keys.find(
    (k) =>
      k &&
      k.kty === "RSA" &&
      (k.use === undefined || k.use === "sig") &&
      (k.alg === undefined || k.alg === "RS256") &&
      typeof header.kid === "string" &&
      k.kid === header.kid
  );
  if (!jwk) throw new Error("unknown_jwt_kid");

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );

  const signingInput = textEncoder.encode(`${parts[0]}.${parts[1]}`);
  const signature = base64UrlToBytes(parts[2]);
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    signature,
    signingInput
  );
  if (!valid) throw new Error("invalid_jwt_signature");

  const payload = JSON.parse(textDecoder.decode(base64UrlToBytes(parts[1])));
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("invalid_jwt_payload");
  }
  if (payload.iss !== issuer) throw new Error("invalid_jwt_issuer");

  if (typeof payload.aud === "string") {
    if (payload.aud !== audience) throw new Error("invalid_jwt_audience");
  } else if (Array.isArray(payload.aud)) {
    if (!payload.aud.includes(audience)) throw new Error("invalid_jwt_audience");
    if (payload.aud.length > 1 && payload.azp !== audience) {
      throw new Error("invalid_jwt_azp");
    }
  } else {
    throw new Error("invalid_jwt_audience");
  }

  const skew = 30;
  if (typeof payload.exp !== "number" || payload.exp <= nowSec - skew) {
    throw new Error("jwt_expired");
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf > nowSec + skew)) {
    throw new Error("jwt_not_yet_valid");
  }
  if (typeof payload.sub !== "string" || !payload.sub.trim()) {
    throw new Error("missing_jwt_sub");
  }
  if (nonce !== null) {
    if (typeof payload.nonce !== "string" || !(await timingSafeEqual(payload.nonce, nonce))) {
      throw new Error("invalid_jwt_nonce");
    }
  }
  if (requireVerifiedEmail && payload.email_verified !== true) {
    throw new Error("email_not_verified");
  }
  return payload;
}

/**
 * Neutralize spreadsheet formula injection and RFC 4180 quote a CSV cell.
 */
export function csvCell(value) {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[\s]*[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    s = `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function utcDayKey(tsMs = Date.now()) {
  return new Date(tsMs).toISOString().slice(0, 10);
}

export function utcNowIso(tsMs = Date.now()) {
  return new Date(tsMs).toISOString();
}

export async function gzipBytes(input) {
  const bytes = typeof input === "string" ? textEncoder.encode(input) : input;
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const ab = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(ab);
}

export async function gunzipBytes(input, maxBytes = 25 * 1024 * 1024) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close());
  // Prevent unhandled rejection when aborting early on oversized input.
  writePromise.catch(() => {});
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        const overflowErr = new Error("decompressed_archive_too_large");
        reader.cancel(overflowErr).catch(() => {});
        writer.abort(overflowErr).catch(() => {});
        throw overflowErr;
      }
      chunks.push(value);
    }
    await writePromise;
  } catch (err) {
    writer.abort(err).catch(() => {});
    throw err;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    merged.set(ch, offset);
    offset += ch.byteLength;
  }
  return merged;
}
