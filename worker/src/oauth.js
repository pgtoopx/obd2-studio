/**
 * OBD2 Studio Worker — OAuth 2.0 / OIDC Provider Adapter & Turnstile Verifier.
 * Supports Google (OIDC RS256 JWKS) and GitHub (OAuth2 + verified primary email).
 * Fails closed when provider secrets or endpoints fail.
 */

import { verifyRs256Jwt } from "./crypto.js";

const PROVIDERS = Object.freeze({
  google: Object.freeze({
    id: "google",
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    jwksUrl: "https://www.googleapis.com/oauth2/v3/certs",
    issuer: "https://accounts.google.com",
    scopes: "openid email profile",
  }),
  github: Object.freeze({
    id: "github",
    authUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    userUrl: "https://api.github.com/user",
    emailsUrl: "https://api.github.com/user/emails",
    scopes: "read:user user:email",
  }),
});

// Read-only global cache of public Google JWKS keys (contains zero user/request data).
let cachedGoogleJwks = null;
let cachedGoogleJwksExpiresAt = 0;

export function getProviderConfig(provider) {
  if (typeof provider !== "string") return null;
  return Object.prototype.hasOwnProperty.call(PROVIDERS, provider)
    ? PROVIDERS[provider]
    : null;
}

export function getProviderCredentials(env, provider) {
  if (provider === "google") {
    const clientId = String(env.GOOGLE_CLIENT_ID || "").trim();
    const clientSecret = String(env.GOOGLE_CLIENT_SECRET || "").trim();
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  }
  if (provider === "github") {
    const clientId = String(env.GITHUB_CLIENT_ID || "").trim();
    const clientSecret = String(env.GITHUB_CLIENT_SECRET || "").trim();
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  }
  return null;
}

export function buildAuthorizationUrl({
  provider,
  clientId,
  redirectUri,
  state,
  codeChallenge,
  nonce = null,
}) {
  const cfg = getProviderConfig(provider);
  if (!cfg) throw new Error("unsupported_provider");
  const url = new URL(cfg.authUrl);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", cfg.scopes);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (provider === "google") {
    if (!nonce) throw new Error("missing_oidc_nonce");
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("prompt", "select_account");
  }
  return url.toString();
}

async function safeFetch(url, options, fetchImpl = fetch) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    return await fetchImpl(url, {
      ...options,
      redirect: "manual",
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function getGoogleJwks(fetchImpl = fetch, nowMs = Date.now()) {
  if (cachedGoogleJwks && cachedGoogleJwksExpiresAt > nowMs) {
    return cachedGoogleJwks;
  }
  const resp = await safeFetch(PROVIDERS.google.jwksUrl, { method: "GET" }, fetchImpl);
  if (resp.status !== 200) throw new Error("jwks_fetch_failed");
  const data = await resp.json();
  if (!data || !Array.isArray(data.keys)) throw new Error("invalid_jwks");
  cachedGoogleJwks = data;
  cachedGoogleJwksExpiresAt = nowMs + 60 * 60 * 1000;
  return data;
}

export function clearJwksCacheForTest() {
  cachedGoogleJwks = null;
  cachedGoogleJwksExpiresAt = 0;
}

/**
 * Exchanges an OAuth authorization code + PKCE verifier for a verified identity profile.
 * Returns { provider, providerSubject, email, emailVerified, displayName }.
 */
export async function exchangeCodeForIdentity({
  provider,
  code,
  codeVerifier,
  redirectUri,
  expectedNonce = null,
  env,
  fetchImpl = fetch,
  jwksOverride = null,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const cfg = getProviderConfig(provider);
  const creds = getProviderCredentials(env, provider);
  if (!cfg || !creds) throw new Error("auth_not_configured");
  if (typeof code !== "string" || !code.trim() || code.length > 2048) {
    throw new Error("invalid_oauth_code");
  }

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    code_verifier: codeVerifier,
  });

  const tokenResp = await safeFetch(
    cfg.tokenUrl,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    },
    fetchImpl
  );
  if (tokenResp.status !== 200) {
    throw new Error("token_exchange_failed");
  }
  const tokenData = await tokenResp.json();

  if (provider === "google") {
    if (!tokenData || typeof tokenData.id_token !== "string") {
      throw new Error("missing_id_token");
    }
    const jwks = jwksOverride || (await getGoogleJwks(fetchImpl, nowSec * 1000));
    const claims = await verifyRs256Jwt(tokenData.id_token, {
      issuer: cfg.issuer,
      audience: creds.clientId,
      nonce: expectedNonce,
      requireVerifiedEmail: true,
      jwks,
      nowSec,
    });
    return {
      provider: "google",
      providerSubject: String(claims.sub),
      email: typeof claims.email === "string" ? claims.email.trim().toLowerCase() : null,
      emailVerified: claims.email_verified === true,
      displayName: String(claims.name || claims.email || "Google User").slice(0, 80),
    };
  }

  if (provider === "github") {
    if (!tokenData || typeof tokenData.access_token !== "string") {
      throw new Error("missing_github_token");
    }
    const ghHeaders = {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "obd2-studio-worker/1.0",
    };
    const userResp = await safeFetch(cfg.userUrl, { method: "GET", headers: ghHeaders }, fetchImpl);
    if (userResp.status !== 200) throw new Error("github_user_failed");
    const ghUser = await userResp.json();
    if (!ghUser || (typeof ghUser.id !== "number" && typeof ghUser.id !== "string")) {
      throw new Error("invalid_github_user");
    }

    let email = null;
    let emailVerified = false;
    const emailsResp = await safeFetch(cfg.emailsUrl, { method: "GET", headers: ghHeaders }, fetchImpl);
    if (emailsResp.status === 200) {
      const emails = await emailsResp.json();
      if (Array.isArray(emails)) {
        const primaryVerified = emails.find(
          (e) => e && e.primary === true && e.verified === true && typeof e.email === "string"
        );
        if (primaryVerified) {
          email = primaryVerified.email.trim().toLowerCase();
          emailVerified = true;
        }
      }
    }

    return {
      provider: "github",
      providerSubject: String(ghUser.id),
      email,
      emailVerified,
      displayName: String(ghUser.name || ghUser.login || "GitHub User").slice(0, 80),
    };
  }

  throw new Error("unsupported_provider");
}

/**
 * Verifies Cloudflare Turnstile token server-side (fail-closed when TURNSTILE_SECRET_KEY is set).
 */
export async function verifyTurnstile({ token, expectedHostname, env, remoteIp = null, fetchImpl = fetch }) {
  const secret = String(env.TURNSTILE_SECRET_KEY || "").trim();
  if (!secret) {
    return { required: false, ok: true };
  }
  if (typeof token !== "string" || !token.trim()) {
    return { required: true, ok: false, error: "turnstile_required" };
  }
  try {
    const body = new URLSearchParams({ secret, response: token.trim() });
    if (remoteIp) body.set("remoteip", remoteIp);
    const resp = await safeFetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      },
      fetchImpl
    );
    if (resp.status !== 200) return { required: true, ok: false, error: "turnstile_unavailable" };
    const data = await resp.json();
    if (!data || data.success !== true) {
      return { required: true, ok: false, error: "turnstile_failed" };
    }
    if (expectedHostname && data.hostname !== expectedHostname) {
      return { required: true, ok: false, error: "turnstile_hostname_mismatch" };
    }
    return { required: true, ok: true };
  } catch {
    return { required: true, ok: false, error: "turnstile_error" };
  }
}
