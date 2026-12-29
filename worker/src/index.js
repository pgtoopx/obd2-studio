/**
 * OBD2 Studio — Cloudflare Worker Entrypoint (OAuth BFF + Isolated Per-User API).
 *
 * Security invariants:
 *   - Same-origin Web PWA (`__Host-obd2_sid`, HttpOnly, Secure, SameSite=Lax, Path=/).
 *   - Strict CSRF Origin check on every cookie-authenticated unsafe method.
 *   - Zero mutable module-level request/user state (safe across reused isolates).
 *   - Zero wildcard CORS and zero PNA header on cloud API.
 *   - Every UserVault call is addressed solely by immutable server-mapped `authUser.vault_id`.
 *   - Zero-write authenticated read path (signed short-lived token + indexed D1 auth state read).
 *   - Fail closed whenever signing secrets, OAuth creds, or bindings are absent.
 */

import { ControlPlaneDB } from "./control-plane.js";
import {
  decryptAead,
  encryptAead,
  pkceChallengeS256,
  randomToken,
  sha256Base64Url,
  sha256Hex,
  signSessionToken,
  timingSafeEqual,
  verifySessionToken,
} from "./crypto.js";
import {
  buildAuthorizationUrl,
  exchangeCodeForIdentity,
  getProviderConfig,
  getProviderCredentials,
  verifyTurnstile,
} from "./oauth.js";
import { UserVault } from "./user-vault.js";

export { UserVault };

const WEB_COOKIE_NAME = "__Host-obd2_sid";
const OAUTH_COOKIE_NAME = "__Host-obd2_oauth";
const MAX_JSON_BODY_BYTES = 256 * 1024;
const MAX_UPLOAD_BODY_BYTES = 10 * 1024 * 1024;

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== "string") return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && !(key in out)) {
      out[key] = val;
    }
  }
  return out;
}

function buildCookie(name, value, { maxAge = 0, path = "/" } = {}) {
  const attrs = [
    `${name}=${value}`,
    `Path=${path}`,
    `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ];
  return attrs.join("; ");
}

function getAppOrigin(env) {
  const raw = String(env.APP_ORIGIN || "https://obd2.cognifycl.online").trim().replace(/\/+$/, "");
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.hostname !== "127.0.0.1" && u.hostname !== "localhost") {
      throw new Error("invalid_origin");
    }
    return u.origin;
  } catch {
    return "https://obd2.cognifycl.online";
  }
}

function getAllowedCorsOrigins(env) {
  const appOrigin = getAppOrigin(env);
  const set = new Set([appOrigin]);
  const extra = String(env.ALLOWED_CORS_ORIGINS || "");
  for (const item of extra.split(",")) {
    const clean = item.trim().replace(/\/+$/, "");
    if (!clean || clean === "*") continue;
    try {
      set.add(new URL(clean).origin);
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return set;
}

function baseSecurityHeaders(extra = {}) {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Cache-Control": "private, no-store",
    Vary: "Cookie, Authorization, Origin",
    ...extra,
  };
}

function applyCors(headers, request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return headers;
  const allowed = getAllowedCorsOrigins(env);
  if (allowed.has(origin) && origin !== getAppOrigin(env)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Credentials"] = "true";
    headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Turnstile-Token";
    headers["Access-Control-Expose-Headers"] = "ETag, Content-Disposition";
  }
  return headers;
}

function jsonResponse(request, env, payload, status = 200, extraHeaders = {}) {
  const headers = applyCors(
    baseSecurityHeaders({
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    }),
    request,
    env
  );
  return new Response(JSON.stringify(payload), { status, headers });
}

function errorResponse(request, env, status, error, message = undefined, extraHeaders = {}) {
  const body = message ? { ok: false, error, message } : { ok: false, error };
  return jsonResponse(request, env, body, status, extraHeaders);
}

function redirectResponse(location, extraHeaders = []) {
  const headers = new Headers(
    baseSecurityHeaders({
      Location: location,
    })
  );
  for (const [k, v] of extraHeaders) {
    headers.append(k, v);
  }
  return new Response(null, { status: 302, headers });
}

function hasPathConfusion(rawPathname) {
  const lower = rawPathname.toLowerCase();
  if (lower.includes("%2f") || lower.includes("%5c") || rawPathname.includes("\\")) return true;
  if (rawPathname.includes("//")) return true;
  const segs = rawPathname.split("/");
  return segs.some((s) => s === "." || s === "..");
}

function requireSecrets(env) {
  const sessionSecret = String(env.SESSION_SECRET || "").trim();
  const txEncKey = String(env.OAUTH_TX_ENC_KEY || "").trim();
  if (sessionSecret.length < 32 || txEncKey.length < 32) return null;
  return { sessionSecret, txEncKey };
}

async function readJsonBody(request, maxBytes = MAX_JSON_BODY_BYTES) {
  const ctype = (request.headers.get("Content-Type") || "").toLowerCase();
  if (!ctype.startsWith("application/json")) {
    throw Object.assign(new Error("unsupported_media_type"), { status: 415 });
  }
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > maxBytes) {
    throw Object.assign(new Error("payload_too_large"), { status: 413 });
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw Object.assign(new Error("payload_too_large"), { status: 413 });
  }
  if (buf.byteLength === 0) return {};
  try {
    const parsed = JSON.parse(new TextDecoder().decode(buf));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid_json");
    }
    return parsed;
  } catch {
    throw Object.assign(new Error("invalid_json"), { status: 400 });
  }
}

async function authenticateRequest(request, env, controlDb, secrets) {
  const authHeader = (request.headers.get("Authorization") || "").trim();
  let token = "";
  let authSource = null;

  if (authHeader.toLowerCase().startsWith("bearer ")) {
    token = authHeader.slice(7).trim();
    authSource = "bearer";
  } else {
    const cookies = parseCookies(request.headers.get("Cookie"));
    if (cookies[WEB_COOKIE_NAME]) {
      token = cookies[WEB_COOKIE_NAME];
      authSource = "cookie";
    }
  }
  if (!token) return { ok: false, error: "unauthorized" };

  const claims = await verifySessionToken(token, secrets.sessionSecret);
  if (!claims) return { ok: false, error: "invalid_session" };

  const user = await controlDb.getAuthState(claims.sub, claims.sid);
  if (!user || user.status !== "active") return { ok: false, error: "account_inactive" };
  if (user.vault_id !== claims.vid || user.session_version !== claims.sv) {
    return { ok: false, error: "session_revoked" };
  }

  return {
    ok: true,
    authSource,
    claims,
    user,
    caller: { userId: user.id, vaultId: user.vault_id, sessionId: claims.sid },
  };
}

function checkCookieCsrf(request, env, authSource) {
  if (authSource !== "cookie") return true;
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  const origin = (request.headers.get("Origin") || "").trim();
  if (!origin) return false;
  return origin === getAppOrigin(env);
}

async function callVault(env, vaultId, action, caller, payload = {}) {
  const id = env.USER_VAULT.idFromName(vaultId);
  const stub = env.USER_VAULT.get(id);
  const req = new Request("https://user-vault.internal/dispatch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, caller, payload }),
  });
  const resp = await stub.fetch(req);
  const data = await resp.json();
  if (!resp.ok || !data.ok) {
    return {
      ok: false,
      status: resp.status || 500,
      error: data?.error || "vault_error",
      message: data?.message,
    };
  }
  return { ok: true, status: 200, data: data.data };
}

function encodeBytesBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeBase64Bytes(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function createWorkerHandler({ fetchImpl = fetch, jwksOverride = null } = {}) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const rawPath = url.pathname;
      const method = request.method.toUpperCase();

      // Only handle API, OAuth, mobile callback, and assetlinks directly.
      const isHandled =
        rawPath.startsWith("/api/") ||
        rawPath.startsWith("/auth/") ||
        rawPath === "/mobile-callback" ||
        rawPath === "/.well-known/assetlinks.json";

      if (!isHandled) {
        if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
          return env.ASSETS.fetch(request);
        }
        return new Response("Not Found", { status: 404, headers: baseSecurityHeaders() });
      }

      if (hasPathConfusion(rawPath)) {
        return errorResponse(request, env, 400, "invalid_path");
      }

      if (method === "OPTIONS") {
        const headers = applyCors(baseSecurityHeaders(), request, env);
        return new Response(null, { status: 204, headers });
      }

      // ─── Android Digital Asset Links ──────────────────────────────────────
      if (rawPath === "/.well-known/assetlinks.json" && method === "GET") {
        const pkg = String(env.ANDROID_PACKAGE_NAME || "").trim();
        const fps = String(env.ANDROID_SHA256_CERT_FINGERPRINTS || "")
          .split(",")
          .map((s) => s.trim())
          .filter((s) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/i.test(s));
        if (!pkg || !fps.length) {
          return errorResponse(request, env, 404, "assetlinks_not_configured");
        }
        return new Response(
          JSON.stringify([
            {
              relation: ["delegate_permission/common.handle_all_urls"],
              target: {
                namespace: "android_app",
                package_name: pkg,
                sha256_cert_fingerprints: fps,
              },
            },
          ]),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "public, max-age=300",
              "X-Content-Type-Options": "nosniff",
            },
          }
        );
      }

      // ─── Mobile App Link placeholder landing (intercepted by Android App Links) ─
      if (rawPath === "/mobile-callback" && method === "GET") {
        return new Response(
          "<!doctype html><meta charset='utf-8'><title>OBD2 Studio</title><p>Return to the OBD2 Studio Android app to finish signing in.</p>",
          { status: 200, headers: baseSecurityHeaders({ "Content-Type": "text/html; charset=utf-8" }) }
        );
      }

      const secrets = requireSecrets(env);
      if (!secrets || !env.CONTROL_DB || !env.USER_VAULT) {
        return errorResponse(request, env, 503, "auth_not_configured");
      }

      const controlDb = new ControlPlaneDB(env.CONTROL_DB);
      const appOrigin = getAppOrigin(env);
      const callbackUri = `${appOrigin}/auth/callback`;
      const sessionTtlSec = Math.max(300, Math.min(3600, Number(env.SESSION_TTL_SECONDS || 1800)));
      const refreshTtlSec = Math.max(3600, Number(env.REFRESH_TTL_SECONDS || 2592000));

      // ─── Public OAuth Start (Web Login & Mobile Start) ────────────────────
      if (
        (rawPath.startsWith("/auth/login/") || rawPath.startsWith("/auth/link/")) &&
        method === "GET"
      ) {
        const isLink = rawPath.startsWith("/auth/link/");
        const provider = rawPath.slice(isLink ? "/auth/link/".length : "/auth/login/".length);
        if (!getProviderConfig(provider)) {
          return errorResponse(request, env, 404, "unsupported_provider");
        }
        const creds = getProviderCredentials(env, provider);
        if (!creds) {
          return errorResponse(request, env, 503, "provider_not_configured");
        }

        let initiatingSessionHash = null;
        let initiatingUserId = null;
        if (isLink) {
          const auth = await authenticateRequest(request, env, controlDb, secrets);
          if (!auth.ok) return errorResponse(request, env, 401, auth.error);
          const sfs = request.headers.get("Sec-Fetch-Site");
          if (auth.authSource === "cookie" && sfs && sfs !== "same-origin" && sfs !== "none") {
            return errorResponse(request, env, 403, "csrf_blocked");
          }
          const sessHash = auth.claims.sid;
          if (Math.floor(Date.now() / 1000) - Number(auth.user.auth_time || 0) > 300) {
            return errorResponse(request, env, 403, "step_up_required");
          }
          initiatingSessionHash = sessHash;
          initiatingUserId = auth.user.id;
        } else {
          // Verify Turnstile BEFORE creating auth_transactions (Google/GitHub redirects never carry Turnstile tokens).
          const turnstile = await verifyTurnstile({
            token: url.searchParams.get("cf-turnstile-response") || request.headers.get("X-Turnstile-Token"),
            expectedHostname: new URL(appOrigin).hostname,
            env,
            remoteIp: request.headers.get("CF-Connecting-IP"),
            fetchImpl,
          });
          if (!turnstile.ok) {
            return errorResponse(request, env, 403, turnstile.error);
          }
        }

        const state = randomToken(32);
        const stateHash = await sha256Base64Url(state);
        const bindingId = randomToken(32);
        const bindingHash = await sha256Base64Url(bindingId);
        const pkceVerifier = randomToken(48);
        const codeChallenge = await pkceChallengeS256(pkceVerifier);
        const nonce = provider === "google" ? randomToken(32) : null;
        const nonceHash = nonce ? await sha256Base64Url(nonce) : null;
        const pkceVerifierEnc = await encryptAead(
          JSON.stringify({ verifier: pkceVerifier, nonce }),
          secrets.txEncKey,
          `oauth_tx:${stateHash}:${provider}`
        );

        await controlDb.createAuthTransaction({
          stateHash,
          bindingHash,
          pkceVerifierEnc,
          nonceHash,
          provider,
          mode: isLink ? "link" : "login",
          clientType: "web",
          initiatingSessionHash,
          initiatingUserId,
        });

        const authUrl = buildAuthorizationUrl({
          provider,
          clientId: creds.clientId,
          redirectUri: callbackUri,
          state,
          codeChallenge,
          nonce,
        });

        return redirectResponse(authUrl, [
          ["Set-Cookie", buildCookie(OAUTH_COOKIE_NAME, bindingId, { maxAge: 600, path: "/auth/callback" })],
        ]);
      }

      if (rawPath === "/auth/mobile/start" && method === "GET") {
        const provider = (url.searchParams.get("provider") || "").trim();
        const clientChallenge = (url.searchParams.get("challenge") || "").trim();
        const clientState = (url.searchParams.get("state") || "").trim();
        if (!getProviderConfig(provider)) {
          return errorResponse(request, env, 404, "unsupported_provider");
        }
        const creds = getProviderCredentials(env, provider);
        if (!creds) return errorResponse(request, env, 503, "provider_not_configured");
        if (!/^[A-Za-z0-9\-_]{43,128}$/.test(clientChallenge)) {
          return errorResponse(request, env, 400, "invalid_pkce_challenge");
        }
        if (clientState.length > 128) {
          return errorResponse(request, env, 400, "invalid_client_state");
        }
        const turnstile = await verifyTurnstile({
          token: url.searchParams.get("cf-turnstile-response") || request.headers.get("X-Turnstile-Token"),
          expectedHostname: new URL(appOrigin).hostname,
          env,
          remoteIp: request.headers.get("CF-Connecting-IP"),
          fetchImpl,
        });
        if (!turnstile.ok) {
          return errorResponse(request, env, 403, turnstile.error);
        }

        const state = randomToken(32);
        const stateHash = await sha256Base64Url(state);
        const bindingId = randomToken(32);
        const bindingHash = await sha256Base64Url(bindingId);
        const pkceVerifier = randomToken(48);
        const codeChallenge = await pkceChallengeS256(pkceVerifier);
        const nonce = provider === "google" ? randomToken(32) : null;
        const nonceHash = nonce ? await sha256Base64Url(nonce) : null;
        const pkceVerifierEnc = await encryptAead(
          JSON.stringify({ verifier: pkceVerifier, nonce }),
          secrets.txEncKey,
          `oauth_tx:${stateHash}:${provider}`
        );

        await controlDb.createAuthTransaction({
          stateHash,
          bindingHash,
          pkceVerifierEnc,
          nonceHash,
          provider,
          mode: "login",
          clientType: "mobile",
          clientChallenge,
          clientState: clientState || null,
        });

        const authUrl = buildAuthorizationUrl({
          provider,
          clientId: creds.clientId,
          redirectUri: callbackUri,
          state,
          codeChallenge,
          nonce,
        });

        return redirectResponse(authUrl, [
          ["Set-Cookie", buildCookie(OAUTH_COOKIE_NAME, bindingId, { maxAge: 600, path: "/auth/callback" })],
        ]);
      }

      // ─── OAuth Callback (Web & Mobile) ────────────────────────────────────
      if (rawPath === "/auth/callback" && method === "GET") {
        const clearOAuthCookie = [
          "Set-Cookie",
          buildCookie(OAUTH_COOKIE_NAME, "", { maxAge: 0, path: "/auth/callback" }),
        ];
        if (url.searchParams.get("error")) {
          return redirectResponse(`${appOrigin}/app.html?auth_error=provider_denied`, [clearOAuthCookie]);
        }
        const state = url.searchParams.get("state") || "";
        const code = url.searchParams.get("code") || "";
        const cookies = parseCookies(request.headers.get("Cookie"));
        const bindingId = cookies[OAUTH_COOKIE_NAME] || "";
        if (!state || !code || !bindingId) {
          return errorResponse(request, env, 400, "invalid_oauth_callback", undefined, {
            "Set-Cookie": clearOAuthCookie[1],
          });
        }

        const stateHash = await sha256Base64Url(state);
        const bindingHash = await sha256Base64Url(bindingId);
        const tx = await controlDb.consumeAuthTransaction(stateHash, bindingHash);
        if (!tx) {
          await controlDb.logAudit({ eventType: "oauth_callback", result: "invalid_or_replayed_state" });
          return errorResponse(request, env, 400, "invalid_or_expired_state", undefined, {
            "Set-Cookie": clearOAuthCookie[1],
          });
        }

        let verifierPayload;
        try {
          const decrypted = await decryptAead(
            tx.pkce_verifier_enc,
            secrets.txEncKey,
            `oauth_tx:${stateHash}:${tx.provider}`
          );
          verifierPayload = JSON.parse(decrypted);
        } catch {
          return errorResponse(request, env, 400, "corrupt_oauth_transaction", undefined, {
            "Set-Cookie": clearOAuthCookie[1],
          });
        }

        let identity;
        try {
          identity = await exchangeCodeForIdentity({
            provider: tx.provider,
            code,
            codeVerifier: verifierPayload.verifier,
            redirectUri: callbackUri,
            expectedNonce: verifierPayload.nonce || null,
            env,
            fetchImpl,
            jwksOverride,
          });
        } catch (err) {
          await controlDb.logAudit({
            eventType: "oauth_exchange",
            result: "failed",
            clientType: tx.client_type,
            detail: `${tx.provider}:${err?.message || "err"}`,
          });
          return errorResponse(request, env, 401, "oauth_exchange_failed", undefined, {
            "Set-Cookie": clearOAuthCookie[1],
          });
        }

        if (tx.mode === "link") {
          const activeSession = await controlDb.getSessionByHash(tx.initiating_session_hash);
          if (!activeSession || activeSession.user_id !== tx.initiating_user_id) {
            return errorResponse(request, env, 403, "link_session_invalid", undefined, {
              "Set-Cookie": clearOAuthCookie[1],
            });
          }
          const linked = await controlDb.linkIdentity({
            userId: tx.initiating_user_id,
            provider: identity.provider,
            providerSubject: identity.providerSubject,
            email: identity.email,
          });
          if (!linked.ok) {
            return redirectResponse(`${appOrigin}/app.html?auth_error=identity_already_linked`, [clearOAuthCookie]);
          }
          await controlDb.logAudit({
            userId: tx.initiating_user_id,
            eventType: "oauth_link",
            result: "ok",
            clientType: "web",
            detail: identity.provider,
          });
          return redirectResponse(`${appOrigin}/app.html?auth_linked=${encodeURIComponent(identity.provider)}`, [
            clearOAuthCookie,
          ]);
        }

        // Login or self-service signup (strictly keyed on immutable provider + subject).
        let user = await controlDb.findIdentity(identity.provider, identity.providerSubject);
        if (user && user.status !== "active") {
          return errorResponse(request, env, 403, "account_inactive", undefined, {
            "Set-Cookie": clearOAuthCookie[1],
          });
        }
        if (!user) {
          // Never auto-merge accounts by email across providers.
          if (identity.email && identity.emailVerified) {
            const collision = await controlDb.findUserByVerifiedEmail(identity.email);
            if (collision) {
              await controlDb.logAudit({
                userId: collision.id,
                eventType: "oauth_signup_collision",
                result: "blocked",
                clientType: tx.client_type,
                detail: identity.provider,
              });
              if (tx.client_type === "mobile") {
                const errUrl = new URL(`${appOrigin}/mobile-callback`);
                errUrl.searchParams.set("error", "account_exists_link_required");
                if (tx.client_state) errUrl.searchParams.set("state", tx.client_state);
                return redirectResponse(errUrl.toString(), [clearOAuthCookie]);
              }
              return redirectResponse(`${appOrigin}/app.html?auth_error=account_exists_link_required`, [
                clearOAuthCookie,
              ]);
            }
          }

          const quotaBytes = Number(env.DEFAULT_USER_QUOTA_BYTES || 52428800);
          user = await controlDb.createUserWithIdentity({
            provider: identity.provider,
            providerSubject: identity.providerSubject,
            email: identity.email,
            emailVerified: identity.emailVerified,
            displayName: identity.displayName,
            storageQuotaBytes: quotaBytes,
          });
          const initRes = await callVault(env, user.vault_id, "initialize", null, {
            userId: user.id,
            vaultId: user.vault_id,
            quotaBytes,
          });
          if (!initRes.ok) {
            return errorResponse(request, env, 500, "vault_init_failed", undefined, {
              "Set-Cookie": clearOAuthCookie[1],
            });
          }
          await controlDb.logAudit({
            userId: user.id,
            eventType: "account_created",
            result: "ok",
            clientType: tx.client_type,
            detail: identity.provider,
          });
        }

        if (tx.client_type === "mobile") {
          const handoff = await controlDb.createMobileHandoffCode({
            userId: user.id,
            provider: tx.provider,
            clientChallenge: tx.client_challenge,
            clientState: tx.client_state,
          });
          const target = new URL(`${appOrigin}/mobile-callback`);
          target.searchParams.set("code", handoff.code);
          if (tx.client_state) target.searchParams.set("state", tx.client_state);
          return redirectResponse(target.toString(), [clearOAuthCookie]);
        }

        const session = await controlDb.createSession({
          userId: user.id,
          clientType: "web",
          ttlSec: sessionTtlSec,
        });
        const nowSec = Math.floor(Date.now() / 1000);
        const signed = await signSessionToken(
          {
            sub: user.id,
            vid: user.vault_id,
            sid: session.idHash,
            sv: user.session_version,
            typ: "web",
            iat: nowSec,
            exp: nowSec + sessionTtlSec,
          },
          secrets.sessionSecret
        );
        await controlDb.logAudit({
          userId: user.id,
          eventType: "login",
          result: "ok",
          clientType: "web",
          detail: tx.provider,
        });
        return redirectResponse(`${appOrigin}/app.html`, [
          clearOAuthCookie,
          ["Set-Cookie", buildCookie(WEB_COOKIE_NAME, signed, { maxAge: sessionTtlSec, path: "/" })],
        ]);
      }

      // ─── Mobile PKCE Code Exchange & Refresh Token Rotation ───────────────
      if (rawPath === "/auth/mobile/exchange" && method === "POST") {
        let body;
        try {
          body = await readJsonBody(request);
        } catch (err) {
          return errorResponse(request, env, err.status || 400, err.message);
        }
        const code = String(body.code || "").trim();
        const verifier = String(body.code_verifier || "").trim();
        if (!code || !verifier) {
          return errorResponse(request, env, 400, "missing_code_or_verifier");
        }
        const handoff = await controlDb.consumeMobileHandoffCode(code);
        if (!handoff) {
          return errorResponse(request, env, 401, "invalid_or_expired_code");
        }
        let computed;
        try {
          computed = await pkceChallengeS256(verifier);
        } catch {
          return errorResponse(request, env, 400, "invalid_pkce_verifier");
        }
        if (!(await timingSafeEqual(computed, handoff.client_challenge))) {
          return errorResponse(request, env, 401, "pkce_mismatch");
        }
        const user = await controlDb.getUserAuthState(handoff.user_id);
        if (!user || user.status !== "active") {
          return errorResponse(request, env, 403, "account_inactive");
        }
        const session = await controlDb.createSession({
          userId: user.id,
          clientType: "mobile",
          deviceLabel: body.device_label || null,
          ttlSec: refreshTtlSec,
        });
        const refresh = await controlDb.issueRefreshToken({
          userId: user.id,
          sessionIdHash: session.idHash,
          ttlSec: refreshTtlSec,
        });
        const nowSec = Math.floor(Date.now() / 1000);
        const accessToken = await signSessionToken(
          {
            sub: user.id,
            vid: user.vault_id,
            sid: session.idHash,
            sv: user.session_version,
            typ: "mobile",
            iat: nowSec,
            exp: nowSec + sessionTtlSec,
          },
          secrets.sessionSecret
        );
        return jsonResponse(request, env, {
          ok: true,
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: sessionTtlSec,
          refresh_token: refresh.rawRefresh,
          user: {
            id: user.id,
            vault_id: user.vault_id,
            display_name: user.display_name,
            email: user.email_normalized,
          },
        });
      }

      if (rawPath === "/auth/mobile/refresh" && method === "POST") {
        let body;
        try {
          body = await readJsonBody(request);
        } catch (err) {
          return errorResponse(request, env, err.status || 400, err.message);
        }
        const rotated = await controlDb.rotateRefreshToken(body.refresh_token, { ttlSec: refreshTtlSec });
        if (!rotated.ok) {
          return errorResponse(request, env, 401, rotated.error);
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const accessToken = await signSessionToken(
          {
            sub: rotated.user.id,
            vid: rotated.user.vault_id,
            sid: rotated.sessionIdHash,
            sv: rotated.user.session_version,
            typ: "mobile",
            iat: nowSec,
            exp: nowSec + sessionTtlSec,
          },
          secrets.sessionSecret
        );
        return jsonResponse(request, env, {
          ok: true,
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: sessionTtlSec,
          refresh_token: rotated.refresh.rawRefresh,
        });
      }

      // ─── Ticket-based Session Export (single-use 30s ticket for APK/share) ─
      if (rawPath === "/api/sessions/export-by-ticket" && method === "GET") {
        const ticket = url.searchParams.get("ticket") || "";
        const consumed = await controlDb.consumeDownloadTicket(ticket);
        if (!consumed) return errorResponse(request, env, 401, "invalid_or_expired_ticket");
        const user = await controlDb.getUserAuthState(consumed.user_id);
        if (!user || user.status !== "active" || user.vault_id !== consumed.vault_id) {
          return errorResponse(request, env, 403, "account_inactive");
        }
        const exp = await callVault(
          env,
          user.vault_id,
          "exportSession",
          { userId: user.id, vaultId: user.vault_id, sessionId: "ticket" },
          { sessionId: consumed.session_ref, format: consumed.format }
        );
        if (!exp.ok) return errorResponse(request, env, exp.status, exp.error, exp.message);
        return new Response(decodeBase64Bytes(exp.data.bytesBase64), {
          status: 200,
          headers: baseSecurityHeaders({
            "Content-Type": exp.data.contentType,
            "Content-Disposition": `attachment; filename="${exp.data.filename.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
          }),
        });
      }

      // ─── Provider Discovery (public, non-secret) ──────────────────────────
      if (rawPath === "/auth/providers" && method === "GET") {
        return jsonResponse(request, env, {
          ok: true,
          providers: {
            google: Boolean(getProviderCredentials(env, "google")),
            github: Boolean(getProviderCredentials(env, "github")),
          },
          turnstile_site_key: env.TURNSTILE_SITE_KEY || null,
        });
      }

      // ─── Authenticated Endpoints ──────────────────────────────────────────
      const auth = await authenticateRequest(request, env, controlDb, secrets);
      if (!auth.ok) {
        return errorResponse(request, env, 401, auth.error, undefined, {
          "WWW-Authenticate": "Bearer",
        });
      }
      if (!checkCookieCsrf(request, env, auth.authSource)) {
        return errorResponse(request, env, 403, "csrf_origin_mismatch");
      }

      if (rawPath === "/auth/me" && method === "GET") {
        const identities = await controlDb.listUserIdentities(auth.user.id);
        return jsonResponse(request, env, {
          ok: true,
          user: {
            id: auth.user.id,
            vault_id: auth.user.vault_id,
            display_name: auth.user.display_name,
            email: auth.user.email_normalized,
            email_verified: Boolean(auth.user.email_verified),
            role: auth.user.role,
            identities: identities.map((i) => ({ provider: i.provider, created_at: i.created_at })),
          },
        });
      }

      if (rawPath === "/auth/logout" && method === "POST") {
        await controlDb.revokeSessionByHash(auth.claims.sid);
        await controlDb.logAudit({
          userId: auth.user.id,
          eventType: "logout",
          result: "ok",
          clientType: auth.claims.typ,
        });
        return new Response(null, {
          status: 204,
          headers: applyCors(
            baseSecurityHeaders({
              "Set-Cookie": buildCookie(WEB_COOKIE_NAME, "", { maxAge: 0, path: "/" }),
            }),
            request,
            env
          ),
        });
      }

      if (rawPath === "/auth/logout-all" && method === "POST") {
        await controlDb.revokeAllUserSessions(auth.user.id);
        await controlDb.logAudit({
          userId: auth.user.id,
          eventType: "logout_all",
          result: "ok",
          clientType: auth.claims.typ,
        });
        return new Response(null, {
          status: 204,
          headers: applyCors(
            baseSecurityHeaders({
              "Set-Cookie": buildCookie(WEB_COOKIE_NAME, "", { maxAge: 0, path: "/" }),
            }),
            request,
            env
          ),
        });
      }

      // ─── Account API (Stats, Export, Two-Phase Delete) ────────────────────
      if (rawPath === "/api/account" && method === "GET") {
        const res = await callVault(env, auth.user.vault_id, "getAccountStats", auth.caller);
        if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
        return jsonResponse(request, env, { ok: true, account: res.data });
      }

      if (rawPath === "/api/account/export" && method === "GET") {
        const res = await callVault(env, auth.user.vault_id, "exportAccountData", auth.caller);
        if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
        const body = JSON.stringify(res.data, null, 2);
        return new Response(body, {
          status: 200,
          headers: applyCors(
            baseSecurityHeaders({
              "Content-Type": "application/json; charset=utf-8",
              "Content-Disposition": `attachment; filename="obd2_account_${auth.user.vault_id.slice(0, 8)}.json"`,
            }),
            request,
            env
          ),
        });
      }

      if (rawPath === "/api/account" && method === "DELETE") {
        await controlDb.beginAccountDeletion(auth.user.id);
        const purge = await callVault(env, auth.user.vault_id, "beginPurge", auth.caller);
        if (!purge.ok) return errorResponse(request, env, purge.status, purge.error, purge.message);
        await controlDb.logAudit({
          userId: auth.user.id,
          eventType: "account_deletion_started",
          result: "ok",
          clientType: auth.claims.typ,
        });
        return jsonResponse(
          request,
          env,
          { ok: true, status: "deleting" },
          202,
          { "Set-Cookie": buildCookie(WEB_COOKIE_NAME, "", { maxAge: 0, path: "/" }) }
        );
      }

      // ─── Vehicles ─────────────────────────────────────────────────────────
      if (rawPath === "/api/vehicles" && method === "GET") {
        const res = await callVault(env, auth.user.vault_id, "listVehicles", auth.caller);
        if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
        const etag = `"${(await sha256Hex(JSON.stringify(res.data))).slice(0, 16)}"`;
        if (request.headers.get("If-None-Match") === etag) {
          return new Response(null, { status: 304, headers: applyCors(baseSecurityHeaders({ ETag: etag }), request, env) });
        }
        return jsonResponse(request, env, { ok: true, vehicles: res.data }, 200, { ETag: etag });
      }

      if (rawPath === "/api/vehicles" && method === "POST") {
        let body;
        try {
          body = await readJsonBody(request);
        } catch (err) {
          return errorResponse(request, env, err.status || 400, err.message);
        }
        const res = await callVault(env, auth.user.vault_id, "upsertVehicle", auth.caller, body);
        if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
        return jsonResponse(request, env, { ok: true, vehicle: res.data }, 201);
      }

      const vehicleMatch = rawPath.match(/^\/api\/vehicles\/([a-z0-9][a-z0-9_-]{0,63})$/i);
      if (vehicleMatch) {
        const slug = vehicleMatch[1];
        if (method === "GET") {
          const res = await callVault(env, auth.user.vault_id, "getVehicle", auth.caller, { slug });
          if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
          if (!res.data) return errorResponse(request, env, 404, "vehicle_not_found");
          return jsonResponse(request, env, { ok: true, vehicle: res.data });
        }
        if (method === "PUT") {
          let body;
          try {
            body = await readJsonBody(request);
          } catch (err) {
            return errorResponse(request, env, err.status || 400, err.message);
          }
          const res = await callVault(env, auth.user.vault_id, "upsertVehicle", auth.caller, { ...body, slug });
          if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
          return jsonResponse(request, env, { ok: true, vehicle: res.data });
        }
        if (method === "DELETE") {
          const res = await callVault(env, auth.user.vault_id, "deleteVehicle", auth.caller, { slug });
          if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
          if (!res.data) return errorResponse(request, env, 404, "vehicle_not_found");
          return jsonResponse(request, env, { ok: true });
        }
      }

      // ─── Custom Views ─────────────────────────────────────────────────────
      if (rawPath === "/api/views" && method === "GET") {
        const res = await callVault(env, auth.user.vault_id, "getViews", auth.caller);
        if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
        return jsonResponse(request, env, { ok: true, views: res.data });
      }
      if (rawPath === "/api/views" && method === "POST") {
        let body;
        try {
          body = await readJsonBody(request);
        } catch (err) {
          return errorResponse(request, env, err.status || 400, err.message);
        }
        const res = await callVault(env, auth.user.vault_id, "saveViews", auth.caller, { views: body.views });
        if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
        return jsonResponse(request, env, { ok: true, views: res.data });
      }

      // ─── Connections ──────────────────────────────────────────────────────
      if (rawPath === "/api/connections" && method === "GET") {
        const res = await callVault(env, auth.user.vault_id, "listConnections", auth.caller);
        if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
        return jsonResponse(request, env, { ok: true, connections: res.data });
      }
      if (rawPath === "/api/connections" && method === "POST") {
        let body;
        try {
          body = await readJsonBody(request);
        } catch (err) {
          return errorResponse(request, env, err.status || 400, err.message);
        }
        const res = await callVault(env, auth.user.vault_id, "upsertConnection", auth.caller, body);
        if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
        return jsonResponse(request, env, { ok: true, connection: res.data }, 201);
      }
      const connMatch = rawPath.match(/^\/api\/connections\/([A-Za-z0-9_-]{1,64})$/);
      if (connMatch && method === "DELETE") {
        const res = await callVault(env, auth.user.vault_id, "deleteConnection", auth.caller, { id: connMatch[1] });
        if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
        if (!res.data) return errorResponse(request, env, 404, "connection_not_found");
        return jsonResponse(request, env, { ok: true });
      }

      // ─── Diagnostic Sessions (Coarse Blob Archives) ───────────────────────
      if (rawPath === "/api/sessions" && method === "GET") {
        const limit = Number(url.searchParams.get("limit") || 50);
        const res = await callVault(env, auth.user.vault_id, "listSessions", auth.caller, { limit });
        if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
        return jsonResponse(request, env, { ok: true, sessions: res.data });
      }

      if (rawPath === "/api/sessions/import-archive" && method === "POST") {
        const ctype = (request.headers.get("Content-Type") || "").toLowerCase();
        // Only treat raw body as pre-gzipped when Content-Type explicitly says application/gzip
        // (Content-Encoding: gzip may already be auto-decompressed by the edge runtime).
        const isGzip = ctype.startsWith("application/gzip");
        const declared = Number(request.headers.get("Content-Length") || 0);
        if (declared > MAX_UPLOAD_BODY_BYTES) {
          return errorResponse(request, env, 413, "archive_too_large");
        }
        let meta = {};
        let archiveBytes;
        if (ctype.startsWith("application/json")) {
          let body;
          try {
            body = await readJsonBody(request, MAX_UPLOAD_BODY_BYTES);
          } catch (err) {
            return errorResponse(request, env, err.status || 400, err.message);
          }
          meta = body.meta && typeof body.meta === "object" ? body.meta : {};
          const rawStr = typeof body.jsonl === "string" ? body.jsonl : "";
          archiveBytes = new TextEncoder().encode(rawStr);
        } else if (isGzip || ctype.startsWith("application/octet-stream") || ctype.startsWith("application/x-ndjson")) {
          const buf = await request.arrayBuffer();
          if (buf.byteLength > MAX_UPLOAD_BODY_BYTES) {
            return errorResponse(request, env, 413, "archive_too_large");
          }
          archiveBytes = new Uint8Array(buf);
          const rawMeta = request.headers.get("X-Session-Meta");
          if (rawMeta) {
            try {
              meta = JSON.parse(rawMeta);
            } catch {
              return errorResponse(request, env, 400, "invalid_session_meta");
            }
          }
        } else {
          return errorResponse(request, env, 415, "unsupported_media_type");
        }

        const res = await callVault(env, auth.user.vault_id, "createSessionWithArchive", auth.caller, {
          meta,
          archiveBase64: encodeBytesBase64(archiveBytes),
          contentType: "application/x-ndjson",
          alreadyGzipped: isGzip,
        });
        if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
        return jsonResponse(request, env, { ok: true, session: res.data }, 201);
      }

      const ticketMatch = rawPath.match(/^\/api\/sessions\/([A-Za-z0-9_-]{1,64})\/download-ticket$/);
      if (ticketMatch && method === "POST") {
        let body = {};
        try {
          body = await readJsonBody(request);
        } catch (err) {
          return errorResponse(request, env, err.status || 400, err.message);
        }
        const format = body.format === "csv" ? "csv" : body.format === "jsonl" ? "jsonl" : null;
        if (!format) return errorResponse(request, env, 400, "invalid_format");
        const exists = await callVault(env, auth.user.vault_id, "hasSession", auth.caller, {
          sessionId: ticketMatch[1],
        });
        if (!exists.ok) return errorResponse(request, env, exists.status, exists.error, exists.message);
        if (!exists.data) return errorResponse(request, env, 404, "session_not_found");
        const t = await controlDb.createDownloadTicket({
          userId: auth.user.id,
          vaultId: auth.user.vault_id,
          sessionRef: ticketMatch[1],
          format,
        });
        return jsonResponse(request, env, {
          ok: true,
          ticket: t.ticket,
          expires_at: t.expiresAt,
          url: `/api/sessions/export-by-ticket?ticket=${encodeURIComponent(t.ticket)}`,
        });
      }

      const exportMatch = rawPath.match(/^\/api\/sessions\/([A-Za-z0-9_-]{1,64})\/export$/);
      if (exportMatch && method === "GET") {
        const format = url.searchParams.get("format") || "jsonl";
        const exp = await callVault(env, auth.user.vault_id, "exportSession", auth.caller, {
          sessionId: exportMatch[1],
          format,
        });
        if (!exp.ok) return errorResponse(request, env, exp.status, exp.error, exp.message);
        return new Response(decodeBase64Bytes(exp.data.bytesBase64), {
          status: 200,
          headers: applyCors(
            baseSecurityHeaders({
              "Content-Type": exp.data.contentType,
              "Content-Disposition": `attachment; filename="${exp.data.filename.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
            }),
            request,
            env
          ),
        });
      }

      const sessMatch = rawPath.match(/^\/api\/sessions\/([A-Za-z0-9_-]{1,64})$/);
      if (sessMatch && method === "DELETE") {
        const res = await callVault(env, auth.user.vault_id, "deleteSession", auth.caller, {
          sessionId: sessMatch[1],
        });
        if (!res.ok) return errorResponse(request, env, res.status, res.error, res.message);
        if (!res.data) return errorResponse(request, env, 404, "session_not_found");
        return jsonResponse(request, env, { ok: true });
      }

      return errorResponse(request, env, 404, "not_found");
    },
  };
}

export default createWorkerHandler();
