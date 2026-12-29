import assert from "node:assert/strict";
import test from "node:test";
import { createWorkerHandler } from "../src/index.js";
import {
  csvCell,
  decryptAead,
  encryptAead,
  gunzipBytes,
  gzipBytes,
  pkceChallengeS256,
  randomToken,
  verifyRs256Jwt,
} from "../src/crypto.js";
import { R2ArchiveStore } from "../src/archive-store.js";
import {
  createTestD1,
  createTestVaultNamespace,
  generateTestRsaKeypair,
  signTestJwt,
} from "./helpers.js";

const APP_ORIGIN = "https://obd2.cognifycl.online";
const BASE_ENV = {
  APP_ORIGIN,
  ANDROID_PACKAGE_NAME: "com.obd2studio.app",
  ARCHIVE_BACKEND: "do_blob",
  DEFAULT_USER_QUOTA_BYTES: "52428800",
  DAILY_USER_READ_LIMIT: "50",
  DAILY_USER_WRITE_LIMIT: "20",
  DAILY_USER_UPLOAD_LIMIT: "5",
  SESSION_TTL_SECONDS: "1800",
  REFRESH_TTL_SECONDS: "2592000",
  ALLOWED_CORS_ORIGINS: "https://localhost",
  SESSION_SECRET: "s".repeat(48),
  OAUTH_TX_ENC_KEY: "k".repeat(48),
  GOOGLE_CLIENT_ID: "google-client-id-123",
  GOOGLE_CLIENT_SECRET: "google-client-secret-456",
  GITHUB_CLIENT_ID: "github-client-id-123",
  GITHUB_CLIENT_SECRET: "github-client-secret-456",
};

function makeFixture(extraEnv = {}) {
  const env = { ...BASE_ENV, ...extraEnv };
  env.CONTROL_DB = createTestD1();
  env.USER_VAULT = createTestVaultNamespace(env);
  env.ASSETS = {
    async fetch(req) {
      return new Response(`STATIC:${new URL(req.url).pathname}`, { status: 200 });
    },
  };
  return env;
}

function extractCookieValue(setCookieHeader, name) {
  const headers = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const h of headers) {
    if (h && h.startsWith(`${name}=`)) {
      return h.slice(name.length + 1).split(";")[0];
    }
  }
  return "";
}

async function loginWebUser(handler, env, { provider = "google", sub, email, name, privateKey, jwks }) {
  const startResp = await handler.fetch(new Request(`${APP_ORIGIN}/auth/login/${provider}`), env);
  assert.equal(startResp.status, 302);
  const authUrl = new URL(startResp.headers.get("Location"));
  const state = authUrl.searchParams.get("state");
  const nonce = authUrl.searchParams.get("nonce");
  const oauthCookie = extractCookieValue(startResp.headers.getSetCookie(), "__Host-obd2_oauth");
  assert.ok(state && oauthCookie);

  const nowSec = Math.floor(Date.now() / 1000);
  const idToken =
    provider === "google"
      ? await signTestJwt(
          {
            iss: "https://accounts.google.com",
            aud: env.GOOGLE_CLIENT_ID,
            sub,
            email,
            email_verified: true,
            name,
            nonce,
            iat: nowSec,
            exp: nowSec + 300,
          },
          privateKey
        )
      : null;

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("oauth2.googleapis.com/token")) {
      return new Response(JSON.stringify({ id_token: idToken }), { status: 200 });
    }
    if (u.includes("github.com/login/oauth/access_token")) {
      return new Response(JSON.stringify({ access_token: "gh_tok_test" }), { status: 200 });
    }
    if (u === "https://api.github.com/user") {
      return new Response(JSON.stringify({ id: Number(sub), login: name, name }), { status: 200 });
    }
    if (u === "https://api.github.com/user/emails") {
      return new Response(
        JSON.stringify([{ email, primary: true, verified: true }]),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const cbHandler = createWorkerHandler({ fetchImpl: mockFetch, jwksOverride: jwks });
  const cbReq = new Request(
    `${APP_ORIGIN}/auth/callback?code=code_${sub}&state=${encodeURIComponent(state)}`,
    { headers: { Cookie: `__Host-obd2_oauth=${oauthCookie}` } }
  );
  const cbResp = await cbHandler.fetch(cbReq, env);
  return {
    startResp,
    cbResp,
    state,
    oauthCookie,
    sidCookie: extractCookieValue(cbResp.headers.getSetCookie(), "__Host-obd2_sid"),
  };
}

test("crypto: AEAD rejects tampered AAD and RS256 rejects alg confusion/embedded keys", async () => {
  const ct = await encryptAead("secret-verifier", BASE_ENV.OAUTH_TX_ENC_KEY, "ctx:A");
  assert.equal(await decryptAead(ct, BASE_ENV.OAUTH_TX_ENC_KEY, "ctx:A"), "secret-verifier");
  await assert.rejects(() => decryptAead(ct, BASE_ENV.OAUTH_TX_ENC_KEY, "ctx:B"));

  const { privateKey, jwks } = await generateTestRsaKeypair();
  const nowSec = Math.floor(Date.now() / 1000);
  const good = await signTestJwt(
    {
      iss: "https://accounts.google.com",
      aud: "cid",
      sub: "123",
      nonce: "n1",
      email_verified: true,
      iat: nowSec,
      exp: nowSec + 300,
    },
    privateKey
  );
  const ok = await verifyRs256Jwt(good, {
    issuer: "https://accounts.google.com",
    audience: "cid",
    nonce: "n1",
    requireVerifiedEmail: true,
    jwks,
    nowSec,
  });
  assert.equal(ok.sub, "123");

  const badAlg = await signTestJwt({ iss: "https://accounts.google.com", aud: "cid", sub: "123", exp: nowSec + 300 }, privateKey, {
    alg: "HS256",
  });
  await assert.rejects(() =>
    verifyRs256Jwt(badAlg, { issuer: "https://accounts.google.com", audience: "cid", jwks, nowSec })
  );

  const embeddedJwk = await signTestJwt(
    { iss: "https://accounts.google.com", aud: "cid", sub: "123", exp: nowSec + 300 },
    privateKey,
    { jwk: jwks.keys[0] }
  );
  await assert.rejects(() =>
    verifyRs256Jwt(embeddedJwk, { issuer: "https://accounts.google.com", audience: "cid", jwks, nowSec })
  );
});

test("crypto: CSV formula neutralization escapes leading formula triggers", () => {
  assert.equal(csvCell("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
  assert.equal(csvCell(" +SUM(A1:A2)"), "' +SUM(A1:A2)");
  assert.equal(csvCell("@malicious"), "'@malicious");
  assert.equal(csvCell("normal,val"), '"normal,val"');
});

test("security: fails closed when secrets missing and hides assetlinks without fingerprint", async () => {
  const env = makeFixture({ SESSION_SECRET: "", OAUTH_TX_ENC_KEY: "" });
  const handler = createWorkerHandler();
  const r1 = await handler.fetch(new Request(`${APP_ORIGIN}/auth/login/google`), env);
  assert.equal(r1.status, 503);
  const r2 = await handler.fetch(new Request(`${APP_ORIGIN}/.well-known/assetlinks.json`), env);
  assert.equal(r2.status, 404);
});

test("security: static assets pass straight through and path confusion is blocked", async () => {
  const env = makeFixture();
  const handler = createWorkerHandler();
  const asset = await handler.fetch(new Request(`${APP_ORIGIN}/js/app.js`), env);
  assert.equal(await asset.text(), "STATIC:/js/app.js");

  const trav = await handler.fetch(new Request(`${APP_ORIGIN}/api/vehicles/..%2fadmin`), env);
  assert.equal(trav.status, 400);
});

test("oauth + csrf + isolation: two users get physically isolated UserVault DOs", async () => {
  const env = makeFixture();
  const kp = await generateTestRsaKeypair();
  const handler = createWorkerHandler({ jwksOverride: kp.jwks });

  const alice = await loginWebUser(handler, env, {
    provider: "google",
    sub: "alice-sub-1",
    email: "alice@example.com",
    name: "Alice",
    ...kp,
  });
  assert.equal(alice.cbResp.status, 302);
  assert.ok(alice.sidCookie);
  const setCookie = alice.cbResp.headers.getSetCookie().find((c) => c.startsWith("__Host-obd2_sid="));
  assert.ok(setCookie.includes("HttpOnly") && setCookie.includes("Secure") && setCookie.includes("SameSite=Lax"));

  // Replaying same OAuth state + binding cookie fails.
  const replay = await handler.fetch(
    new Request(`${APP_ORIGIN}/auth/callback?code=code_alice&state=${encodeURIComponent(alice.state)}`, {
      headers: { Cookie: `__Host-obd2_oauth=${alice.oauthCookie}` },
    }),
    env
  );
  assert.equal(replay.status, 400);

  // Cross-provider same-email signup MUST NOT silently merge accounts.
  const ghCollision = await loginWebUser(handler, env, {
    provider: "github",
    sub: "999001",
    email: "alice@example.com",
    name: "AliceGH",
    ...kp,
  });
  assert.equal(ghCollision.cbResp.status, 302);
  assert.match(ghCollision.cbResp.headers.get("Location"), /auth_error=account_exists_link_required/);

  const bob = await loginWebUser(handler, env, {
    provider: "google",
    sub: "bob-sub-2",
    email: "bob@example.com",
    name: "Bob",
    ...kp,
  });
  assert.ok(bob.sidCookie);

  // CSRF check: cookie-authenticated mutation without matching Origin is rejected.
  const badCsrf = await handler.fetch(
    new Request(`${APP_ORIGIN}/api/vehicles`, {
      method: "POST",
      headers: {
        Cookie: `__Host-obd2_sid=${alice.sidCookie}`,
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ slug: "alice-car", name: "Alice Car" }),
    }),
    env
  );
  assert.equal(badCsrf.status, 403);

  // Alice creates a vehicle; Bob MUST NOT see it, even trying direct slug lookup or delete.
  const createResp = await handler.fetch(
    new Request(`${APP_ORIGIN}/api/vehicles`, {
      method: "POST",
      headers: {
        Cookie: `__Host-obd2_sid=${alice.sidCookie}`,
        Origin: APP_ORIGIN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ slug: "alice-car", name: "Alice Musso", make: "SsangYong" }),
    }),
    env
  );
  assert.equal(createResp.status, 201);
  assert.equal(createResp.headers.get("Cache-Control"), "private, no-store");
  assert.equal(createResp.headers.get("Access-Control-Allow-Origin"), null);

  const bobList = await handler.fetch(
    new Request(`${APP_ORIGIN}/api/vehicles`, {
      headers: { Cookie: `__Host-obd2_sid=${bob.sidCookie}` },
    }),
    env
  );
  const bobData = await bobList.json();
  assert.equal(bobData.vehicles.length, 0);

  const bobDirect = await handler.fetch(
    new Request(`${APP_ORIGIN}/api/vehicles/alice-car`, {
      headers: { Cookie: `__Host-obd2_sid=${bob.sidCookie}` },
    }),
    env
  );
  assert.equal(bobDirect.status, 404);

  const bobDel = await handler.fetch(
    new Request(`${APP_ORIGIN}/api/vehicles/alice-car`, {
      method: "DELETE",
      headers: { Cookie: `__Host-obd2_sid=${bob.sidCookie}`, Origin: APP_ORIGIN },
    }),
    env
  );
  assert.equal(bobDel.status, 404);

  // Physically distinct DO instances exist in namespace.
  assert.equal(env.USER_VAULT.instances.size, 2);

  // Direct owner mismatch assertion inside Alice's DO rejects Bob's caller identity.
  const aliceMe = await (
    await handler.fetch(new Request(`${APP_ORIGIN}/auth/me`, { headers: { Cookie: `__Host-obd2_sid=${alice.sidCookie}` } }), env)
  ).json();
  const bobMe = await (
    await handler.fetch(new Request(`${APP_ORIGIN}/auth/me`, { headers: { Cookie: `__Host-obd2_sid=${bob.sidCookie}` } }), env)
  ).json();
  const aliceStub = env.USER_VAULT.get(aliceMe.user.vault_id);
  const spoofResp = await aliceStub.fetch(
    new Request("https://user-vault.internal/dispatch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "listVehicles",
        caller: { userId: bobMe.user.id, vaultId: bobMe.user.vault_id },
      }),
    })
  );
  assert.equal(spoofResp.status, 403);
});

test("archive (no R2): gzip BLOB session upload, CSV formula escaping, ticket export, and single-device logout", async () => {
  const env = makeFixture();
  const kp = await generateTestRsaKeypair();
  const handler = createWorkerHandler({ jwksOverride: kp.jwks });
  const user = await loginWebUser(handler, env, {
    provider: "google",
    sub: "arch-sub-1",
    email: "arch@example.com",
    name: "Arch",
    ...kp,
  });

  const jsonl = [
    JSON.stringify({ iso_time: "2026-12-29T12:00:00Z", command: "010C", raw_response: "=1+1", status: "ok" }),
    JSON.stringify({ iso_time: "2026-12-29T12:00:01Z", command: "0105", raw_response: "41 05 7A", status: "ok" }),
  ].join("\n");

  const imp = await handler.fetch(
    new Request(`${APP_ORIGIN}/api/sessions/import-archive`, {
      method: "POST",
      headers: {
        Cookie: `__Host-obd2_sid=${user.sidCookie}`,
        Origin: APP_ORIGIN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ meta: { vehicle_slug: "musso", mode: "live" }, jsonl }),
    }),
    env
  );
  assert.equal(imp.status, 201);
  const impData = await imp.json();
  assert.equal(impData.session.archive_backend, "do_blob");
  assert.ok(impData.session.archive_stored_bytes > 0);

  // CSV export neutralizes `=1+1` formula injection.
  const csvResp = await handler.fetch(
    new Request(`${APP_ORIGIN}/api/sessions/${impData.session.id}/export?format=csv`, {
      headers: { Cookie: `__Host-obd2_sid=${user.sidCookie}` },
    }),
    env
  );
  assert.equal(csvResp.status, 200);
  assert.equal(csvResp.headers.get("X-Content-Type-Options"), "nosniff");
  const csvText = await csvResp.text();
  assert.ok(csvText.includes("'=1+1"), `Expected escaped formula in CSV: ${csvText}`);

  // Single-use download ticket works once and fails on replay.
  const ticketResp = await handler.fetch(
    new Request(`${APP_ORIGIN}/api/sessions/${impData.session.id}/download-ticket`, {
      method: "POST",
      headers: {
        Cookie: `__Host-obd2_sid=${user.sidCookie}`,
        Origin: APP_ORIGIN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ format: "jsonl" }),
    }),
    env
  );
  const { url: ticketUrl } = await ticketResp.json();
  const dl1 = await handler.fetch(new Request(`${APP_ORIGIN}${ticketUrl}`), env);
  assert.equal(dl1.status, 200);
  assert.equal(await dl1.text(), jsonl);
  const dl2 = await handler.fetch(new Request(`${APP_ORIGIN}${ticketUrl}`), env);
  assert.equal(dl2.status, 401);

  // Single-device logout revokes session immediately (zero-write hot-path still catches it).
  const out = await handler.fetch(
    new Request(`${APP_ORIGIN}/auth/logout`, {
      method: "POST",
      headers: {
        Cookie: `__Host-obd2_sid=${user.sidCookie}`,
        Origin: APP_ORIGIN,
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    env
  );
  assert.equal(out.status, 204);
  const afterLogout = await handler.fetch(
    new Request(`${APP_ORIGIN}/auth/me`, {
      headers: { Cookie: `__Host-obd2_sid=${user.sidCookie}` },
    }),
    env
  );
  assert.equal(afterLogout.status, 401);
});

test("mobile pkce + rotating refresh token reuse revokes family and session", async () => {
  const env = makeFixture();
  const kp = await generateTestRsaKeypair();
  const clientVerifier = randomToken(48);
  const clientChallenge = await pkceChallengeS256(clientVerifier);
  const handler = createWorkerHandler({ jwksOverride: kp.jwks });

  const startResp = await handler.fetch(
    new Request(`${APP_ORIGIN}/auth/mobile/start?provider=google&challenge=${clientChallenge}&state=appstate1`),
    env
  );
  assert.equal(startResp.status, 302);
  const authUrl = new URL(startResp.headers.get("Location"));
  const state = authUrl.searchParams.get("state");
  const nonce = authUrl.searchParams.get("nonce");
  const oauthCookie = extractCookieValue(startResp.headers.getSetCookie(), "__Host-obd2_oauth");
  const nowSec = Math.floor(Date.now() / 1000);
  const idToken = await signTestJwt(
    {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: "mobile-sub-1",
      email: "mob@example.com",
      email_verified: true,
      name: "Mob",
      nonce,
      iat: nowSec,
      exp: nowSec + 300,
    },
    kp.privateKey
  );
  const cbHandler = createWorkerHandler({
    fetchImpl: async () => new Response(JSON.stringify({ id_token: idToken }), { status: 200 }),
    jwksOverride: kp.jwks,
  });
  const cbResp = await cbHandler.fetch(
    new Request(`${APP_ORIGIN}/auth/callback?code=mcode1&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: `__Host-obd2_oauth=${oauthCookie}` },
    }),
    env
  );
  const mobUrl = new URL(cbResp.headers.get("Location"));
  assert.equal(mobUrl.pathname, "/mobile-callback");
  const handoffCode = mobUrl.searchParams.get("code");

  // Exchange with wrong verifier fails.
  const badEx = await handler.fetch(
    new Request(`${APP_ORIGIN}/auth/mobile/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: handoffCode, code_verifier: randomToken(48) }),
    }),
    env
  );
  assert.equal(badEx.status, 401);

  // Hand-off code is already consumed after failed attempt (single-use anti-brute-force).
  const retry = await handler.fetch(
    new Request(`${APP_ORIGIN}/auth/mobile/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: handoffCode, code_verifier: clientVerifier }),
    }),
    env
  );
  assert.equal(retry.status, 401);

  // Now complete a clean exchange + rotation + reuse revocation.
  const s2 = await handler.fetch(
    new Request(`${APP_ORIGIN}/auth/mobile/start?provider=google&challenge=${clientChallenge}&state=appstate2`),
    env
  );
  const u2 = new URL(s2.headers.get("Location"));
  const c2 = extractCookieValue(s2.headers.getSetCookie(), "__Host-obd2_oauth");
  const idToken2 = await signTestJwt(
    {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: "mobile-sub-1",
      email: "mob@example.com",
      email_verified: true,
      name: "Mob",
      nonce: u2.searchParams.get("nonce"),
      iat: nowSec,
      exp: nowSec + 300,
    },
    kp.privateKey
  );
  const cb2 = await createWorkerHandler({
    fetchImpl: async () => new Response(JSON.stringify({ id_token: idToken2 }), { status: 200 }),
    jwksOverride: kp.jwks,
  }).fetch(
    new Request(`${APP_ORIGIN}/auth/callback?code=mcode2&state=${encodeURIComponent(u2.searchParams.get("state"))}`, {
      headers: { Cookie: `__Host-obd2_oauth=${c2}` },
    }),
    env
  );
  const code2 = new URL(cb2.headers.get("Location")).searchParams.get("code");
  const ex2 = await (
    await handler.fetch(
      new Request(`${APP_ORIGIN}/auth/mobile/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code2, code_verifier: clientVerifier }),
      }),
      env
    )
  ).json();
  assert.ok(ex2.access_token && ex2.refresh_token);

  // Rotate once — succeeds.
  const rot1 = await (
    await handler.fetch(
      new Request(`${APP_ORIGIN}/auth/mobile/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: ex2.refresh_token }),
      }),
      env
    )
  ).json();
  assert.ok(rot1.access_token && rot1.refresh_token);

  // Reuse old refresh token — MUST revoke entire family + reject new refresh token too!
  const reuse = await handler.fetch(
    new Request(`${APP_ORIGIN}/auth/mobile/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: ex2.refresh_token }),
    }),
    env
  );
  assert.equal(reuse.status, 401);

  const afterReuse = await handler.fetch(
    new Request(`${APP_ORIGIN}/auth/mobile/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: rot1.refresh_token }),
    }),
    env
  );
  assert.equal(afterReuse.status, 401);
});

test("free-tier daily budget + two-phase deletion alarm purge vault completely", async () => {
  const env = makeFixture({ DAILY_USER_UPLOAD_LIMIT: "2" });
  const kp = await generateTestRsaKeypair();
  const handler = createWorkerHandler({ jwksOverride: kp.jwks });
  const user = await loginWebUser(handler, env, {
    provider: "google",
    sub: "quota-sub-1",
    email: "quota@example.com",
    name: "Quota",
    ...kp,
  });

  const upload = () =>
    handler.fetch(
      new Request(`${APP_ORIGIN}/api/sessions/import-archive`, {
        method: "POST",
        headers: {
          Cookie: `__Host-obd2_sid=${user.sidCookie}`,
          Origin: APP_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ meta: { mode: "live" }, jsonl: "{\"command\":\"010C\"}" }),
      }),
      env
    );

  assert.equal((await upload()).status, 201);
  assert.equal((await upload()).status, 201);
  assert.equal((await upload()).status, 429);

  const me = await (
    await handler.fetch(new Request(`${APP_ORIGIN}/auth/me`, { headers: { Cookie: `__Host-obd2_sid=${user.sidCookie}` } }), env)
  ).json();

  const del = await handler.fetch(
    new Request(`${APP_ORIGIN}/api/account`, {
      method: "DELETE",
      headers: {
        Cookie: `__Host-obd2_sid=${user.sidCookie}`,
        Origin: APP_ORIGIN,
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    env
  );
  assert.equal(del.status, 202);

  // Immediately after phase 1, session is rejected.
  const denied = await handler.fetch(
    new Request(`${APP_ORIGIN}/api/vehicles`, {
      headers: { Cookie: `__Host-obd2_sid=${user.sidCookie}` },
    }),
    env
  );
  assert.equal(denied.status, 401);

  // Trigger DO alarm (phase 2 purge).
  const vaultEntry = env.USER_VAULT.instances.get(me.user.vault_id);
  assert.ok(vaultEntry.ctx.storage.getAlarm() !== null);
  await vaultEntry.vault.alarm();
  const remaining = vaultEntry.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all();
  assert.equal(remaining.length, 0);

  // D1 control-plane record MUST be finalized and scrubbed of PII.
  const row = env.CONTROL_DB.raw.prepare("SELECT status, email_normalized, display_name FROM users WHERE id = ?").get(me.user.id);
  assert.equal(row.status, "deleted");
  assert.equal(row.email_normalized, null);
  assert.equal(row.display_name, "Deleted User");
});

test("security regressions: Turnstile at login start, gzip cap, pre-store validation, download-ticket check", async () => {
  // 1. Turnstile enforced on BOTH /auth/login/google AND /auth/mobile/start (not broken callback).
  const tsEnv = makeFixture({ TURNSTILE_SECRET_KEY: "ts-secret" });
  const tsHandler = createWorkerHandler();
  const blocked = await tsHandler.fetch(new Request(`${APP_ORIGIN}/auth/login/google`), tsEnv);
  assert.equal(blocked.status, 403);
  const blockedMob = await tsHandler.fetch(
    new Request(`${APP_ORIGIN}/auth/mobile/start?provider=google&challenge=${await pkceChallengeS256(randomToken(48))}`),
    tsEnv
  );
  assert.equal(blockedMob.status, 403);
  const txCount = tsEnv.CONTROL_DB.raw.prepare("SELECT COUNT(*) AS c FROM auth_transactions").get().c;
  assert.equal(txCount, 0);

  // 2. Bounded gzip decompression rejects bombs exceeding maxBytes.
  const big = new Uint8Array(64 * 1024).fill(65);
  const gz = await gzipBytes(big);
  await assert.rejects(() => gunzipBytes(gz, 1024), /decompressed_archive_too_large/);

  // 3. Invalid vehicle_slug rejected before storing blob/charging quota.
  const env = makeFixture();
  const kp = await generateTestRsaKeypair();
  const handler = createWorkerHandler({ jwksOverride: kp.jwks });
  const user = await loginWebUser(handler, env, {
    provider: "google",
    sub: "reg-sub-1",
    email: "reg@example.com",
    name: "Reg",
    ...kp,
  });
  const badSlug = await handler.fetch(
    new Request(`${APP_ORIGIN}/api/sessions/import-archive`, {
      method: "POST",
      headers: {
        Cookie: `__Host-obd2_sid=${user.sidCookie}`,
        Origin: APP_ORIGIN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ meta: { vehicle_slug: "../bad!" }, jsonl: "{\"command\":\"010C\"}" }),
    }),
    env
  );
  assert.equal(badSlug.status, 400);
  const stats = await (
    await handler.fetch(new Request(`${APP_ORIGIN}/api/account`, { headers: { Cookie: `__Host-obd2_sid=${user.sidCookie}` } }), env)
  ).json();
  assert.equal(stats.account.storageUsedBytes, 0);

  // 4. download-ticket returns 404 for nonexistent session and writes no D1 ticket row.
  const missingTicket = await handler.fetch(
    new Request(`${APP_ORIGIN}/api/sessions/nonexistent/download-ticket`, {
      method: "POST",
      headers: {
        Cookie: `__Host-obd2_sid=${user.sidCookie}`,
        Origin: APP_ORIGIN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ format: "jsonl" }),
    }),
    env
  );
  assert.equal(missingTicket.status, 404);
  const ticketCount = env.CONTROL_DB.raw.prepare("SELECT COUNT(*) AS c FROM download_tickets").get().c;
  assert.equal(ticketCount, 0);
});

test("R2ArchiveStore enforces strict vault prefix isolation", async () => {
  const vaultA = "11111111-1111-4111-8111-111111111111";
  const vaultB = "22222222-2222-4222-8222-222222222222";
  const fakeBucket = {
    put: async () => {},
    get: async () => null,
    head: async () => null,
    delete: async () => {},
    list: async () => ({ objects: [], truncated: false }),
  };
  const storeA = new R2ArchiveStore(fakeBucket, vaultA);
  await assert.rejects(() => storeA.get(`u/${vaultB}/s/sess/file.gz`));
  await assert.rejects(() => storeA.delete(`u/${vaultA}/../${vaultB}/s/sess/file.gz`));
});
