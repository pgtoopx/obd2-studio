/**
 * OBD2 Studio Worker — D1 Control Plane Repository.
 * Stores ONLY identity, sessions, OAuth transactions, rotating refresh tokens,
 * single-use tickets, and minimal security audit events.
 * Zero vehicle/telemetry/CAN data ever touches D1.
 */

import { randomToken, randomUuid, sha256Base64Url, utcNowIso } from "./crypto.js";

export class ControlPlaneDB {
  constructor(d1) {
    if (!d1) throw new Error("missing_control_db");
    this.db = d1;
  }

  async logAudit({ userId = null, eventType, result, clientType = null, detail = null }) {
    const safeDetail = detail ? String(detail).slice(0, 240) : null;
    try {
      await this.db
        .prepare(
          `INSERT INTO audit_events (user_id, event_type, result, client_type, detail, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(userId, String(eventType), String(result), clientType, safeDetail, utcNowIso())
        .run();
    } catch {
      // Audit logging must not bypass caller failure paths; swallow only non-security insert failure.
    }
  }

  async createAuthTransaction({
    stateHash,
    bindingHash,
    pkceVerifierEnc,
    nonceHash = null,
    provider,
    mode = "login",
    clientType = "web",
    clientChallenge = null,
    clientState = null,
    initiatingSessionHash = null,
    initiatingUserId = null,
    ttlMs = 10 * 60 * 1000,
    nowMs = Date.now(),
  }) {
    await this.db
      .prepare(
        `INSERT INTO auth_transactions (
          state_hash, binding_hash, pkce_verifier_enc, nonce_hash, provider,
          mode, client_type, client_challenge, client_state,
          initiating_session_hash, initiating_user_id, expires_at, consumed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
      )
      .bind(
        stateHash,
        bindingHash,
        pkceVerifierEnc,
        nonceHash,
        provider,
        mode,
        clientType,
        clientChallenge,
        clientState,
        initiatingSessionHash,
        initiatingUserId,
        nowMs + ttlMs,
        utcNowIso(nowMs)
      )
      .run();
  }

  async consumeAuthTransaction(stateHash, bindingHash, nowMs = Date.now()) {
    const row = await this.db
      .prepare(
        `UPDATE auth_transactions
         SET consumed_at = ?
         WHERE state_hash = ?
           AND binding_hash = ?
           AND consumed_at IS NULL
           AND expires_at > ?
         RETURNING *`
      )
      .bind(nowMs, stateHash, bindingHash, nowMs)
      .first();
    return row || null;
  }

  async findIdentity(provider, providerSubject) {
    return (
      (await this.db
        .prepare(
          `SELECT u.id, u.vault_id, u.email_normalized, u.email_verified,
                  u.display_name, u.role, u.status, u.session_version,
                  u.storage_quota_bytes, u.created_at, u.updated_at, u.deleted_at,
                  oi.provider, oi.provider_subject
           FROM oauth_identities oi
           JOIN users u ON u.id = oi.user_id
           WHERE oi.provider = ? AND oi.provider_subject = ?`
        )
        .bind(provider, String(providerSubject))
        .first()) || null
    );
  }

  async findUserByVerifiedEmail(emailNormalized) {
    if (!emailNormalized) return null;
    return (
      (await this.db
        .prepare(
          `SELECT id, vault_id, status FROM users
           WHERE email_normalized = ? AND email_verified = 1 AND status != 'deleted'
           LIMIT 1`
        )
        .bind(emailNormalized)
        .first()) || null
    );
  }

  /**
   * Zero-write hot-path lookup used on every authenticated API call.
   * Does NOT update last_seen_at to protect the Workers Free 100k rows/day write cap.
   */
  /**
   * Zero-write hot-path lookup used on every authenticated API call.
   * Verifies BOTH user.status/session_version AND session non-revocation/expiry
   * in a single indexed SELECT (0 SQL writes to protect Free-Tier 100k writes/day).
   */
  async getAuthState(userId, sessionIdHash, nowMs = Date.now()) {
    return (
      (await this.db
        .prepare(
          `SELECT u.id, u.vault_id, u.email_normalized, u.email_verified, u.display_name,
                  u.role, u.status, u.session_version, u.storage_quota_bytes,
                  s.id_hash AS session_id_hash, s.auth_time, s.revoked_at, s.expires_at
           FROM users u
           JOIN sessions s ON s.user_id = u.id
           WHERE u.id = ? AND s.id_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`
        )
        .bind(userId, sessionIdHash, nowMs)
        .first()) || null
    );
  }

  async getUserAuthState(userId) {
    return (
      (await this.db
        .prepare(
          `SELECT id, vault_id, email_normalized, email_verified, display_name,
                  role, status, session_version, storage_quota_bytes
           FROM users WHERE id = ?`
        )
        .bind(userId)
        .first()) || null
    );
  }

  async listUserIdentities(userId) {
    const res = await this.db
      .prepare(
        `SELECT provider, email_at_link, created_at
         FROM oauth_identities WHERE user_id = ? ORDER BY created_at ASC`
      )
      .bind(userId)
      .all();
    return res?.results || [];
  }

  async createUserWithIdentity({
    provider,
    providerSubject,
    email = null,
    emailVerified = false,
    displayName,
    storageQuotaBytes = 52428800,
    nowMs = Date.now(),
  }) {
    const userId = randomUuid();
    const vaultId = randomUuid();
    const nowIso = utcNowIso(nowMs);
    const emailNorm = email ? String(email).trim().toLowerCase() : null;
    const safeName = String(displayName || emailNorm || `${provider} user`).trim().slice(0, 80);

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO users (
            id, vault_id, email_normalized, email_verified, display_name,
            role, status, session_version, storage_quota_bytes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'user', 'active', 1, ?, ?, ?)`
        )
        .bind(
          userId,
          vaultId,
          emailNorm,
          emailVerified ? 1 : 0,
          safeName,
          storageQuotaBytes,
          nowIso,
          nowIso
        ),
      this.db
        .prepare(
          `INSERT INTO oauth_identities (provider, provider_subject, user_id, email_at_link, created_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(provider, String(providerSubject), userId, emailNorm, nowIso),
    ]);

    return {
      id: userId,
      vault_id: vaultId,
      email_normalized: emailNorm,
      email_verified: emailVerified ? 1 : 0,
      display_name: safeName,
      role: "user",
      status: "active",
      session_version: 1,
      storage_quota_bytes: storageQuotaBytes,
      created_at: nowIso,
      updated_at: nowIso,
    };
  }

  async linkIdentity({ userId, provider, providerSubject, email = null, nowMs = Date.now() }) {
    const existing = await this.db
      .prepare(`SELECT user_id FROM oauth_identities WHERE provider = ? AND provider_subject = ?`)
      .bind(provider, String(providerSubject))
      .first();
    if (existing) {
      if (existing.user_id === userId) return { ok: true, alreadyLinked: true };
      return { ok: false, error: "identity_already_linked" };
    }
    const emailNorm = email ? String(email).trim().toLowerCase() : null;
    await this.db
      .prepare(
        `INSERT INTO oauth_identities (provider, provider_subject, user_id, email_at_link, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(provider, String(providerSubject), userId, emailNorm, utcNowIso(nowMs))
      .run();
    return { ok: true, alreadyLinked: false };
  }

  async createSession({
    userId,
    clientType = "web",
    deviceLabel = null,
    ttlSec = 1800,
    nowMs = Date.now(),
  }) {
    const rawSessionId = randomToken(32);
    const idHash = await sha256Base64Url(rawSessionId);
    const authTime = Math.floor(nowMs / 1000);
    const expiresAt = nowMs + ttlSec * 1000;
    await this.db
      .prepare(
        `INSERT INTO sessions (
          id_hash, user_id, client_type, device_label, auth_level,
          auth_time, created_at, expires_at, revoked_at
        ) VALUES (?, ?, ?, ?, 'oauth', ?, ?, ?, NULL)`
      )
      .bind(
        idHash,
        userId,
        clientType,
        deviceLabel ? String(deviceLabel).slice(0, 80) : null,
        authTime,
        utcNowIso(nowMs),
        expiresAt
      )
      .run();
    return { rawSessionId, idHash, authTime, expiresAt };
  }

  async getSessionByHash(idHash, nowMs = Date.now()) {
    if (!idHash) return null;
    return (
      (await this.db
        .prepare(
          `SELECT id_hash, user_id, client_type, auth_time, expires_at, revoked_at
           FROM sessions
           WHERE id_hash = ? AND revoked_at IS NULL AND expires_at > ?`
        )
        .bind(idHash, nowMs)
        .first()) || null
    );
  }

  async revokeSessionByHash(idHash, nowMs = Date.now()) {
    if (!idHash) return;
    await this.db.batch([
      this.db
        .prepare(`UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL`)
        .bind(nowMs, idHash),
      this.db
        .prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE session_id_hash = ? AND revoked_at IS NULL`)
        .bind(nowMs, idHash),
    ]);
  }

  async revokeAllUserSessions(userId, nowMs = Date.now()) {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE users SET session_version = session_version + 1, updated_at = ? WHERE id = ?`
        )
        .bind(utcNowIso(nowMs), userId),
      this.db
        .prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
        .bind(nowMs, userId),
      this.db
        .prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
        .bind(nowMs, userId),
    ]);
  }

  async createMobileHandoffCode({
    userId,
    provider,
    clientChallenge,
    clientState = null,
    ttlMs = 60 * 1000,
    nowMs = Date.now(),
  }) {
    const code = randomToken(32);
    const codeHash = await sha256Base64Url(code);
    await this.db
      .prepare(
        `INSERT INTO mobile_handoff_codes (
          code_hash, user_id, provider, client_challenge, client_state,
          expires_at, consumed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
      )
      .bind(codeHash, userId, provider, clientChallenge, clientState, nowMs + ttlMs, utcNowIso(nowMs))
      .run();
    return { code, codeHash };
  }

  async consumeMobileHandoffCode(code, nowMs = Date.now()) {
    const codeHash = await sha256Base64Url(code);
    return (
      (await this.db
        .prepare(
          `UPDATE mobile_handoff_codes
           SET consumed_at = ?
           WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ?
           RETURNING *`
        )
        .bind(nowMs, codeHash, nowMs)
        .first()) || null
    );
  }

  async issueRefreshToken({
    userId,
    sessionIdHash,
    familyId = randomUuid(),
    parentHash = null,
    ttlSec = 30 * 24 * 3600,
    nowMs = Date.now(),
  }) {
    const rawRefresh = randomToken(40);
    const tokenHash = await sha256Base64Url(rawRefresh);
    const expiresAt = nowMs + ttlSec * 1000;
    await this.db
      .prepare(
        `INSERT INTO refresh_tokens (
          token_hash, family_id, parent_hash, session_id_hash, user_id,
          expires_at, rotated_at, revoked_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)`
      )
      .bind(tokenHash, familyId, parentHash, sessionIdHash, userId, expiresAt, utcNowIso(nowMs))
      .run();
    return { rawRefresh, tokenHash, familyId, expiresAt };
  }

  /**
   * Single-use atomic refresh token rotation with family revocation on reuse.
   */
  async rotateRefreshToken(rawRefresh, { ttlSec = 30 * 24 * 3600, nowMs = Date.now() } = {}) {
    if (typeof rawRefresh !== "string" || rawRefresh.length < 32) {
      return { ok: false, error: "invalid_refresh_token" };
    }
    const tokenHash = await sha256Base64Url(rawRefresh);
    const row = await this.db
      .prepare(
        `SELECT rt.*, s.revoked_at AS session_revoked_at, s.expires_at AS session_expires_at
         FROM refresh_tokens rt
         JOIN sessions s ON s.id_hash = rt.session_id_hash
         WHERE rt.token_hash = ?`
      )
      .bind(tokenHash)
      .first();
    if (!row) return { ok: false, error: "invalid_refresh_token" };

    if (row.rotated_at !== null) {
      // Replay / stolen refresh token reuse detected: revoke entire family + session.
      await this.db.batch([
        this.db
          .prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL`)
          .bind(nowMs, row.family_id),
        this.db
          .prepare(`UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL`)
          .bind(nowMs, row.session_id_hash),
        this.db
          .prepare(`UPDATE users SET session_version = session_version + 1, updated_at = ? WHERE id = ?`)
          .bind(utcNowIso(nowMs), row.user_id),
      ]);
      await this.logAudit({
        userId: row.user_id,
        eventType: "refresh_reuse_detected",
        result: "revoked_family",
        clientType: "mobile",
        detail: `family=${row.family_id}`,
      });
      return { ok: false, error: "refresh_token_reused", reuseDetected: true };
    }

    if (row.revoked_at !== null || row.expires_at <= nowMs || row.session_revoked_at !== null) {
      return { ok: false, error: "refresh_token_expired" };
    }

    const claimed = await this.db
      .prepare(
        `UPDATE refresh_tokens
         SET rotated_at = ?
         WHERE token_hash = ? AND rotated_at IS NULL AND revoked_at IS NULL AND expires_at > ?
         RETURNING token_hash`
      )
      .bind(nowMs, tokenHash, nowMs)
      .first();
    if (!claimed) {
      // Concurrent rotation race — revoke entire family + session defensively.
      await this.db.batch([
        this.db
          .prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL`)
          .bind(nowMs, row.family_id),
        this.db
          .prepare(`UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL`)
          .bind(nowMs, row.session_id_hash),
        this.db
          .prepare(`UPDATE users SET session_version = session_version + 1, updated_at = ? WHERE id = ?`)
          .bind(utcNowIso(nowMs), row.user_id),
      ]);
      return { ok: false, error: "refresh_token_reused", reuseDetected: true };
    }

    const user = await this.getUserAuthState(row.user_id);
    if (!user || user.status !== "active") {
      return { ok: false, error: "account_inactive" };
    }

    const next = await this.issueRefreshToken({
      userId: row.user_id,
      sessionIdHash: row.session_id_hash,
      familyId: row.family_id,
      parentHash: tokenHash,
      ttlSec,
      nowMs,
    });
    return { ok: true, user, sessionIdHash: row.session_id_hash, refresh: next };
  }

  async createDownloadTicket({ userId, vaultId, sessionRef, format, ttlMs = 30 * 1000, nowMs = Date.now() }) {
    const ticket = randomToken(24);
    const ticketHash = await sha256Base64Url(ticket);
    await this.db
      .prepare(
        `INSERT INTO download_tickets (
          ticket_hash, user_id, vault_id, session_ref, format, expires_at, consumed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
      )
      .bind(ticketHash, userId, vaultId, String(sessionRef), String(format), nowMs + ttlMs, utcNowIso(nowMs))
      .run();
    return { ticket, expiresAt: nowMs + ttlMs };
  }

  async consumeDownloadTicket(ticket, nowMs = Date.now()) {
    if (typeof ticket !== "string" || ticket.length < 16) return null;
    const ticketHash = await sha256Base64Url(ticket);
    return (
      (await this.db
        .prepare(
          `UPDATE download_tickets
           SET consumed_at = ?
           WHERE ticket_hash = ? AND consumed_at IS NULL AND expires_at > ?
           RETURNING *`
        )
        .bind(nowMs, ticketHash, nowMs)
        .first()) || null
    );
  }

  async beginAccountDeletion(userId, nowMs = Date.now()) {
    const nowIso = utcNowIso(nowMs);
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE users
           SET status = 'deleting', session_version = session_version + 1, updated_at = ?, deleted_at = ?
           WHERE id = ?`
        )
        .bind(nowIso, nowIso, userId),
      this.db
        .prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
        .bind(nowMs, userId),
      this.db
        .prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
        .bind(nowMs, userId),
      this.db.prepare(`DELETE FROM oauth_identities WHERE user_id = ?`).bind(userId),
      this.db.prepare(`DELETE FROM download_tickets WHERE user_id = ?`).bind(userId),
      this.db.prepare(`DELETE FROM mobile_handoff_codes WHERE user_id = ?`).bind(userId),
    ]);
  }

  async finalizeAccountDeletion(userId, nowMs = Date.now()) {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE users
           SET status = 'deleted', email_normalized = NULL, email_verified = 0,
               display_name = 'Deleted User', updated_at = ?, deleted_at = COALESCE(deleted_at, ?)
           WHERE id = ?`
        )
        .bind(utcNowIso(nowMs), utcNowIso(nowMs), userId),
    ]);
  }
}
