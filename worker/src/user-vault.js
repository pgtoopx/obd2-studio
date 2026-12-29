/**
 * OBD2 Studio Worker — Physically Isolated Per-User SQLite Durable Object (`UserVault`).
 *
 * One Durable Object instance per user account, addressed strictly via
 * `env.USER_VAULT.idFromName(authUser.vaultId)` where `vaultId` is an immutable
 * server-generated UUIDv4 mapped from the authenticated D1 control-plane record.
 *
 * Security invariants enforced inside this class:
 *   1. Self-verifying owner check on every call (`owner_user_id`, `vault_id`, `state === 'active'`).
 *   2. Per-user daily read/write/upload anti-drain budgets (protects Workers Free daily caps).
 *   3. Server-enforced storage quota accounting (`byte_usage <= quota_bytes`).
 *   4. Allowlisted writable properties (zero mass assignment).
 *   5. Parameterized SQL only + CSV formula-injection neutralization.
 *   6. Two-phase idempotent deletion with DO Alarm purge.
 */

import { createArchiveStore } from "./archive-store.js";
import { ControlPlaneDB } from "./control-plane.js";
import { csvCell, isUuid, randomUuid, utcDayKey, utcNowIso } from "./crypto.js";

export class VaultError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_ARCHIVE_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB hard ceiling per archive upload

function sanitizeSlug(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!SLUG_RE.test(s)) throw new VaultError(400, "invalid_slug", "Invalid slug format");
  return s;
}

function safeJsonStringify(val, maxBytes = 65536) {
  const str = JSON.stringify(val ?? {});
  if (str.length > maxBytes) throw new VaultError(413, "payload_too_large", "JSON payload too large");
  return str;
}

function safeParseJson(str, fallback = {}) {
  try {
    return str ? JSON.parse(str) : fallback;
  } catch {
    return fallback;
  }
}

export class UserVault {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env || {};
    this.sql = ctx.storage.sql;
    this._schemaReady = false;
  }

  _limits() {
    return {
      quotaBytes: Math.max(1024 * 1024, Number(this.env.DEFAULT_USER_QUOTA_BYTES || 52428800)),
      dailyReads: Math.max(10, Number(this.env.DAILY_USER_READ_LIMIT || 1000)),
      dailyWrites: Math.max(10, Number(this.env.DAILY_USER_WRITE_LIMIT || 200)),
      dailyUploads: Math.max(1, Number(this.env.DAILY_USER_UPLOAD_LIMIT || 30)),
    };
  }

  _ensureSchema() {
    if (this._schemaReady) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS vault_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        owner_user_id TEXT NOT NULL,
        vault_id TEXT NOT NULL,
        schema_version INTEGER NOT NULL DEFAULT 1,
        byte_usage INTEGER NOT NULL DEFAULT 0,
        quota_bytes INTEGER NOT NULL DEFAULT 52428800,
        state TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS daily_usage (
        day_key TEXT PRIMARY KEY,
        reads INTEGER NOT NULL DEFAULT 0,
        writes INTEGER NOT NULL DEFAULT 0,
        uploads INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS vehicles (
        slug TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        make TEXT,
        model TEXT,
        year INTEGER,
        engine TEXT,
        fuel_type TEXT NOT NULL DEFAULT 'universal',
        vin_pattern TEXT,
        extends_slug TEXT,
        default_protocol TEXT NOT NULL DEFAULT 'obd2_j1979',
        description TEXT,
        is_active INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vehicle_modules (
        vehicle_slug TEXT NOT NULL,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        tx_id TEXT NOT NULL,
        rx_id TEXT NOT NULL,
        protocol TEXT NOT NULL DEFAULT 'obd2_j1979',
        bus_protocol TEXT NOT NULL DEFAULT 'ATSP6',
        session_cmd TEXT,
        keepalive_cmd TEXT,
        can_baud INTEGER DEFAULT 500,
        notes TEXT,
        PRIMARY KEY (vehicle_slug, code)
      );

      CREATE TABLE IF NOT EXISTS signals (
        vehicle_slug TEXT NOT NULL,
        signal_key TEXT NOT NULL,
        module_code TEXT NOT NULL DEFAULT 'ECM',
        command TEXT NOT NULL,
        response_prefix TEXT,
        name TEXT NOT NULL,
        short_name TEXT NOT NULL,
        unit TEXT DEFAULT '',
        category TEXT NOT NULL DEFAULT 'general',
        meta_json TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (vehicle_slug, signal_key)
      );

      CREATE TABLE IF NOT EXISTS vehicle_configs (
        vehicle_slug TEXT NOT NULL,
        config_key TEXT NOT NULL,
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (vehicle_slug, config_key)
      );

      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        transport TEXT NOT NULL,
        host TEXT,
        port INTEGER,
        baud_rate INTEGER,
        device_filter TEXT,
        vehicle_slug TEXT,
        is_default INTEGER NOT NULL DEFAULT 0,
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS diagnostic_sessions (
        id TEXT PRIMARY KEY,
        vehicle_slug TEXT,
        connection_id TEXT,
        mode TEXT NOT NULL,
        adapter_version TEXT,
        protocol TEXT,
        vin TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        archive_backend TEXT,
        archive_ref_key TEXT,
        archive_sha256 TEXT,
        archive_raw_bytes INTEGER NOT NULL DEFAULT 0,
        archive_stored_bytes INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        summary_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS app_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        ts REAL NOT NULL,
        iso_time TEXT NOT NULL,
        level TEXT NOT NULL DEFAULT 'info',
        layer TEXT NOT NULL DEFAULT 'web',
        scope TEXT NOT NULL,
        event TEXT NOT NULL,
        message TEXT NOT NULL,
        data_json TEXT
      );
    `);

    const store = createArchiveStore({ env: this.env, sql: this.sql, vaultId: "00000000-0000-0000-0000-000000000000" });
    if (typeof store.initSchema === "function") store.initSchema();
    this._schemaReady = true;
  }

  _getMeta() {
    this._ensureSchema();
    const rows = this.sql.exec(`SELECT * FROM vault_meta WHERE id = 1`).toArray();
    return rows.length ? rows[0] : null;
  }

  _archive(vaultId) {
    return createArchiveStore({ env: this.env, sql: this.sql, vaultId });
  }

  _assertOwner(caller, { allowDeleting = false } = {}) {
    if (!caller || !isUuid(caller.userId) || !isUuid(caller.vaultId)) {
      throw new VaultError(403, "invalid_vault_caller", "Missing authenticated caller identity");
    }
    const meta = this._getMeta();
    if (!meta) throw new VaultError(403, "vault_not_initialized", "Vault not initialized");
    if (meta.owner_user_id !== caller.userId || meta.vault_id !== caller.vaultId) {
      throw new VaultError(403, "vault_owner_mismatch", "Vault ownership verification failed");
    }
    if (!allowDeleting && meta.state !== "active") {
      throw new VaultError(403, "vault_inactive", "Account is being deleted or inactive");
    }
    return meta;
  }

  _chargeDaily(kind, count = 1, nowMs = Date.now()) {
    const dayKey = utcDayKey(nowMs);
    const limits = this._limits();
    this.sql.exec(
      `INSERT INTO daily_usage (day_key, reads, writes, uploads) VALUES (?, 0, 0, 0)
       ON CONFLICT(day_key) DO NOTHING`,
      dayKey
    );
    const row = this.sql
      .exec(`SELECT reads, writes, uploads FROM daily_usage WHERE day_key = ?`, dayKey)
      .toArray()[0];

    const col = kind === "read" ? "reads" : kind === "upload" ? "uploads" : "writes";
    const cap = kind === "read" ? limits.dailyReads : kind === "upload" ? limits.dailyUploads : limits.dailyWrites;
    const next = Number(row[col] || 0) + count;
    if (next > cap) {
      throw new VaultError(429, "daily_quota_exceeded", `Daily ${kind} limit reached for this account`);
    }
    this.sql.exec(`UPDATE daily_usage SET ${col} = ? WHERE day_key = ?`, next, dayKey);
    // Opportunistically prune old usage counters (> 14 days).
    const cutoff = utcDayKey(nowMs - 14 * 86400 * 1000);
    this.sql.exec(`DELETE FROM daily_usage WHERE day_key < ?`, cutoff);
  }

  _adjustBytes(deltaBytes) {
    const meta = this._getMeta();
    const next = Math.max(0, Number(meta.byte_usage || 0) + Number(deltaBytes || 0));
    if (deltaBytes > 0 && next > Number(meta.quota_bytes || 0)) {
      throw new VaultError(413, "storage_quota_exceeded", "Account storage quota exceeded");
    }
    this.sql.exec(
      `UPDATE vault_meta SET byte_usage = ?, updated_at = ? WHERE id = 1`,
      next,
      utcNowIso()
    );
    return next;
  }

  initialize({ userId, vaultId, quotaBytes = null }) {
    if (!isUuid(userId) || !isUuid(vaultId)) {
      throw new VaultError(400, "invalid_ids", "Valid UUID userId and vaultId required");
    }
    const existing = this._getMeta();
    if (existing) {
      if (existing.owner_user_id === userId && existing.vault_id === vaultId) {
        return { ok: true, alreadyInitialized: true, state: existing.state };
      }
      throw new VaultError(403, "vault_already_bound", "Vault already bound to another owner");
    }
    const nowIso = utcNowIso();
    const cap = quotaBytes ? Number(quotaBytes) : this._limits().quotaBytes;
    this.sql.exec(
      `INSERT INTO vault_meta (id, owner_user_id, vault_id, schema_version, byte_usage, quota_bytes, state, created_at, updated_at)
       VALUES (1, ?, ?, 1, 0, ?, 'active', ?, ?)`,
      userId,
      vaultId,
      cap,
      nowIso,
      nowIso
    );
    return { ok: true, alreadyInitialized: false, state: "active" };
  }

  getAccountStats(caller) {
    const meta = this._assertOwner(caller);
    this._chargeDaily("read");
    const dayKey = utcDayKey();
    const usage = this.sql
      .exec(`SELECT reads, writes, uploads FROM daily_usage WHERE day_key = ?`, dayKey)
      .toArray()[0] || { reads: 0, writes: 0, uploads: 0 };
    const counts = {
      vehicles: Number(this.sql.exec(`SELECT COUNT(*) AS c FROM vehicles`).toArray()[0].c),
      connections: Number(this.sql.exec(`SELECT COUNT(*) AS c FROM connections`).toArray()[0].c),
      sessions: Number(this.sql.exec(`SELECT COUNT(*) AS c FROM diagnostic_sessions`).toArray()[0].c),
    };
    const limits = this._limits();
    return {
      vaultId: meta.vault_id,
      state: meta.state,
      archiveBackend: this._archive(meta.vault_id).backend,
      storageUsedBytes: Number(meta.byte_usage || 0),
      storageQuotaBytes: Number(meta.quota_bytes || 0),
      daily: {
        day: dayKey,
        reads: Number(usage.reads || 0),
        readLimit: limits.dailyReads,
        writes: Number(usage.writes || 0),
        writeLimit: limits.dailyWrites,
        uploads: Number(usage.uploads || 0),
        uploadLimit: limits.dailyUploads,
      },
      counts,
    };
  }

  listVehicles(caller) {
    this._assertOwner(caller);
    this._chargeDaily("read");
    return this.sql.exec(`SELECT * FROM vehicles ORDER BY updated_at DESC`).toArray();
  }

  getVehicle(caller, slug) {
    this._assertOwner(caller);
    this._chargeDaily("read");
    const clean = sanitizeSlug(slug);
    const v = this.sql.exec(`SELECT * FROM vehicles WHERE slug = ?`, clean).toArray()[0];
    if (!v) return null;
    const modules = this.sql.exec(`SELECT * FROM vehicle_modules WHERE vehicle_slug = ?`, clean).toArray();
    const signals = this.sql.exec(`SELECT * FROM signals WHERE vehicle_slug = ?`, clean).toArray();
    const configRows = this.sql.exec(`SELECT * FROM vehicle_configs WHERE vehicle_slug = ?`, clean).toArray();
    const configs = {};
    for (const row of configRows) configs[row.config_key] = safeParseJson(row.config_json, {});
    return { ...v, modules, signals, configs };
  }

  upsertVehicle(caller, input) {
    this._assertOwner(caller);
    this._chargeDaily("write");
    const slug = sanitizeSlug(input?.slug);
    const name = String(input?.name || slug).trim().slice(0, 100);
    if (!name) throw new VaultError(400, "invalid_name", "Vehicle name required");
    const nowIso = utcNowIso();
    const existing = this.sql.exec(`SELECT created_at, is_active FROM vehicles WHERE slug = ?`, slug).toArray()[0];
    const year = Number.isInteger(Number(input?.year)) ? Number(input.year) : null;
    const isActive = input?.is_active !== undefined ? (input.is_active ? 1 : 0) : (existing ? existing.is_active : 0);

    if (isActive) {
      this.sql.exec(`UPDATE vehicles SET is_active = 0 WHERE is_active = 1`);
    }

    if (existing) {
      this.sql.exec(
        `UPDATE vehicles
         SET name = ?, make = ?, model = ?, year = ?, engine = ?, fuel_type = ?,
             vin_pattern = ?, extends_slug = ?, default_protocol = ?, description = ?,
             is_active = ?, updated_at = ?
         WHERE slug = ?`,
        name,
        input?.make ? String(input.make).slice(0, 60) : null,
        input?.model ? String(input.model).slice(0, 60) : null,
        year,
        input?.engine ? String(input.engine).slice(0, 60) : null,
        String(input?.fuel_type || "universal").slice(0, 30),
        input?.vin_pattern ? String(input.vin_pattern).slice(0, 40) : null,
        input?.extends_slug ? sanitizeSlug(input.extends_slug) : null,
        String(input?.default_protocol || "obd2_j1979").slice(0, 40),
        input?.description ? String(input.description).slice(0, 500) : null,
        isActive,
        nowIso,
        slug
      );
    } else {
      this._adjustBytes(1024);
      this.sql.exec(
        `INSERT INTO vehicles (
          slug, name, make, model, year, engine, fuel_type, vin_pattern,
          extends_slug, default_protocol, description, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        slug,
        name,
        input?.make ? String(input.make).slice(0, 60) : null,
        input?.model ? String(input.model).slice(0, 60) : null,
        year,
        input?.engine ? String(input.engine).slice(0, 60) : null,
        String(input?.fuel_type || "universal").slice(0, 30),
        input?.vin_pattern ? String(input.vin_pattern).slice(0, 40) : null,
        input?.extends_slug ? sanitizeSlug(input.extends_slug) : null,
        String(input?.default_protocol || "obd2_j1979").slice(0, 40),
        input?.description ? String(input.description).slice(0, 500) : null,
        isActive,
        nowIso,
        nowIso
      );
    }
    return this.sql.exec(`SELECT * FROM vehicles WHERE slug = ?`, slug).toArray()[0];
  }

  deleteVehicle(caller, slug) {
    this._assertOwner(caller);
    this._chargeDaily("write");
    const clean = sanitizeSlug(slug);
    const exists = this.sql.exec(`SELECT slug FROM vehicles WHERE slug = ?`, clean).toArray()[0];
    if (!exists) return false;
    this.sql.exec(`DELETE FROM vehicle_modules WHERE vehicle_slug = ?`, clean);
    this.sql.exec(`DELETE FROM signals WHERE vehicle_slug = ?`, clean);
    this.sql.exec(`DELETE FROM vehicle_configs WHERE vehicle_slug = ?`, clean);
    this.sql.exec(`DELETE FROM vehicles WHERE slug = ?`, clean);
    this._adjustBytes(-1024);
    return true;
  }

  getViews(caller) {
    this._assertOwner(caller);
    this._chargeDaily("read");
    const row = this.sql
      .exec(`SELECT config_json FROM vehicle_configs WHERE vehicle_slug = '_global' AND config_key = 'custom_views'`)
      .toArray()[0];
    return row ? safeParseJson(row.config_json, []) : [];
  }

  saveViews(caller, views) {
    this._assertOwner(caller);
    this._chargeDaily("write");
    if (!Array.isArray(views)) throw new VaultError(400, "invalid_views", "views must be an array");
    const encoded = safeJsonStringify(views, 65536);
    this.sql.exec(
      `INSERT INTO vehicle_configs (vehicle_slug, config_key, config_json, updated_at)
       VALUES ('_global', 'custom_views', ?, ?)
       ON CONFLICT(vehicle_slug, config_key) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
      encoded,
      utcNowIso()
    );
    return views;
  }

  listConnections(caller) {
    this._assertOwner(caller);
    this._chargeDaily("read");
    return this.sql.exec(`SELECT * FROM connections ORDER BY created_at DESC`).toArray();
  }

  upsertConnection(caller, input) {
    this._assertOwner(caller);
    this._chargeDaily("write");
    const name = String(input?.name || "").trim().slice(0, 80);
    const transport = String(input?.transport || "").trim().slice(0, 40);
    if (!name || !transport) throw new VaultError(400, "invalid_connection", "name and transport required");
    const id = input?.id && isUuid(input.id) ? input.id : randomUuid();
    const safeCfg = safeJsonStringify(input?.config || {}, 8192);
    const nowIso = utcNowIso();
    const existing = this.sql.exec(`SELECT id FROM connections WHERE id = ?`, id).toArray()[0];
    if (existing) {
      this.sql.exec(
        `UPDATE connections
         SET name = ?, transport = ?, host = ?, port = ?, baud_rate = ?,
             device_filter = ?, vehicle_slug = ?, is_default = ?, config_json = ?
         WHERE id = ?`,
        name,
        transport,
        input?.host ? String(input.host).slice(0, 120) : null,
        Number.isInteger(Number(input?.port)) ? Number(input.port) : null,
        Number.isInteger(Number(input?.baud_rate)) ? Number(input.baud_rate) : null,
        input?.device_filter ? String(input.device_filter).slice(0, 80) : null,
        input?.vehicle_slug ? sanitizeSlug(input.vehicle_slug) : null,
        input?.is_default ? 1 : 0,
        safeCfg,
        id
      );
    } else {
      this._adjustBytes(512);
      this.sql.exec(
        `INSERT INTO connections (
          id, name, transport, host, port, baud_rate, device_filter, vehicle_slug, is_default, config_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        name,
        transport,
        input?.host ? String(input.host).slice(0, 120) : null,
        Number.isInteger(Number(input?.port)) ? Number(input.port) : null,
        Number.isInteger(Number(input?.baud_rate)) ? Number(input.baud_rate) : null,
        input?.device_filter ? String(input.device_filter).slice(0, 80) : null,
        input?.vehicle_slug ? sanitizeSlug(input.vehicle_slug) : null,
        input?.is_default ? 1 : 0,
        safeCfg,
        nowIso
      );
    }
    return this.sql.exec(`SELECT * FROM connections WHERE id = ?`, id).toArray()[0];
  }

  deleteConnection(caller, id) {
    this._assertOwner(caller);
    this._chargeDaily("write");
    const row = this.sql.exec(`SELECT id FROM connections WHERE id = ?`, String(id)).toArray()[0];
    if (!row) return false;
    this.sql.exec(`DELETE FROM connections WHERE id = ?`, String(id));
    this._adjustBytes(-512);
    return true;
  }

  listSessions(caller, { limit = 50 } = {}) {
    this._assertOwner(caller);
    this._chargeDaily("read");
    const parsed = Number(limit);
    const cap = Number.isFinite(parsed) ? Math.min(200, Math.max(1, Math.floor(parsed))) : 50;
    const rows = this.sql
      .exec(
        `SELECT id, vehicle_slug, connection_id, mode, adapter_version, protocol, vin, status,
                archive_backend, archive_sha256, archive_raw_bytes, archive_stored_bytes,
                started_at, ended_at, summary_json
         FROM diagnostic_sessions
         ORDER BY started_at DESC
         LIMIT ?`,
        cap
      )
      .toArray();
    return rows.map((r) => ({ ...r, summary: safeParseJson(r.summary_json, {}) }));
  }

  /**
   * Stores an entire diagnostic session as ONE metadata row + ONE compressed archive blob
   * (avoiding row-by-row SQLite writes on the Workers Free tier).
   */
  async createSessionWithArchive(caller, { meta = {}, archiveBytes, contentType = "application/x-ndjson", alreadyGzipped = false }) {
    const vaultMeta = this._assertOwner(caller);
    this._chargeDaily("upload");
    const raw = archiveBytes instanceof Uint8Array ? archiveBytes : new Uint8Array(archiveBytes || 0);
    if (raw.byteLength > MAX_ARCHIVE_UPLOAD_BYTES) {
      throw new VaultError(413, "archive_too_large", "Compressed/raw session archive exceeds 10 MiB limit");
    }

    // Validate all metadata fields BEFORE storing archive blobs to avoid orphaned blobs/quota leaks.
    const vehicleSlug = meta?.vehicle_slug ? sanitizeSlug(meta.vehicle_slug) : null;
    const connectionId = meta?.connection_id ? String(meta.connection_id).slice(0, 64) : null;
    const mode = String(meta?.mode || "live").slice(0, 40);
    const adapterVersion = meta?.adapter_version ? String(meta.adapter_version).slice(0, 80) : null;
    const protocol = meta?.protocol ? String(meta.protocol).slice(0, 40) : null;
    const vin = meta?.vin ? String(meta.vin).slice(0, 32) : null;
    const status = String(meta?.status || "closed").slice(0, 24);
    const summaryJson = safeJsonStringify(meta?.summary || {}, 32768);

    const sessionId = randomUuid();
    const nowIso = utcNowIso();
    const startedAt = String(meta?.started_at || nowIso);
    const endedAt = meta?.ended_at ? String(meta.ended_at) : nowIso;
    let stored = { backend: null, refKey: null, sha256: null, rawBytes: 0, storedBytes: 0 };
    const store = this._archive(vaultMeta.vault_id);

    if (raw.byteLength > 0) {
      stored = await store.put({ sessionId, dataBytes: raw, contentType, alreadyGzipped, nowIso });
      try {
        this._adjustBytes(stored.storedBytes);
      } catch (err) {
        await store.delete(stored.refKey);
        throw err;
      }
    }

    try {
      this.sql.exec(
        `INSERT INTO diagnostic_sessions (
          id, vehicle_slug, connection_id, mode, adapter_version, protocol, vin, status,
          archive_backend, archive_ref_key, archive_sha256, archive_raw_bytes, archive_stored_bytes,
          started_at, ended_at, summary_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sessionId,
        vehicleSlug,
        connectionId,
        mode,
        adapterVersion,
        protocol,
        vin,
        status,
        stored.backend,
        stored.refKey,
        stored.sha256,
        stored.rawBytes,
        stored.storedBytes,
        startedAt,
        endedAt,
        summaryJson
      );
    } catch (err) {
      if (stored.refKey) {
        await store.delete(stored.refKey).catch(() => {});
        this._adjustBytes(-Number(stored.storedBytes || 0));
      }
      throw err;
    }

    return {
      id: sessionId,
      archive_backend: stored.backend,
      archive_sha256: stored.sha256,
      archive_raw_bytes: stored.rawBytes,
      archive_stored_bytes: stored.storedBytes,
      started_at: startedAt,
      ended_at: endedAt,
    };
  }

  hasSession(caller, sessionId) {
    this._assertOwner(caller);
    this._chargeDaily("read");
    const row = this.sql
      .exec(`SELECT id FROM diagnostic_sessions WHERE id = ?`, String(sessionId))
      .toArray()[0];
    return Boolean(row);
  }

  async exportSession(caller, sessionId, format = "jsonl") {
    const vaultMeta = this._assertOwner(caller);
    this._chargeDaily("read");
    const row = this.sql
      .exec(`SELECT * FROM diagnostic_sessions WHERE id = ?`, String(sessionId))
      .toArray()[0];
    if (!row) throw new VaultError(404, "session_not_found", "Session not found");
    if (!row.archive_ref_key) {
      throw new VaultError(404, "archive_missing", "Session has no stored archive");
    }
    const store = this._archive(vaultMeta.vault_id);
    const archived = await store.get(row.archive_ref_key, { decompress: true });
    if (!archived) throw new VaultError(404, "archive_missing", "Archive blob not found");

    if (format === "jsonl") {
      return {
        filename: `obd2_session_${row.id}.jsonl`,
        contentType: "application/x-ndjson; charset=utf-8",
        bytes: archived.bytes,
      };
    }

    if (format === "csv") {
      const text = new TextDecoder().decode(archived.bytes);
      const lines = text.split(/\r?\n/).filter(Boolean);
      const out = [
        ["iso_time", "direction", "module_code", "tx_id", "rx_id", "command", "raw_response", "status"]
          .map(csvCell)
          .join(","),
      ];
      for (const line of lines) {
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (!obj || typeof obj !== "object") continue;
        out.push(
          [
            obj.iso_time ?? obj.ts ?? "",
            obj.direction ?? "",
            obj.module_code ?? "",
            obj.tx_id ?? "",
            obj.rx_id ?? "",
            obj.command ?? "",
            obj.raw_response ?? "",
            obj.status ?? "",
          ]
            .map(csvCell)
            .join(",")
        );
      }
      return {
        filename: `obd2_session_${row.id}.csv`,
        contentType: "text/csv; charset=utf-8",
        bytes: new TextEncoder().encode(`${out.join("\n")}\n`),
      };
    }

    throw new VaultError(400, "invalid_format", "Supported formats: jsonl, csv");
  }

  async deleteSession(caller, sessionId) {
    const vaultMeta = this._assertOwner(caller);
    this._chargeDaily("write");
    const row = this.sql
      .exec(`SELECT id, archive_ref_key, archive_stored_bytes FROM diagnostic_sessions WHERE id = ?`, String(sessionId))
      .toArray()[0];
    if (!row) return false;
    if (row.archive_ref_key) {
      await this._archive(vaultMeta.vault_id).delete(row.archive_ref_key);
      this._adjustBytes(-Number(row.archive_stored_bytes || 0));
    }
    this.sql.exec(`DELETE FROM app_logs WHERE session_id = ?`, String(sessionId));
    this.sql.exec(`DELETE FROM diagnostic_sessions WHERE id = ?`, String(sessionId));
    return true;
  }

  exportAccountData(caller) {
    const meta = this._assertOwner(caller);
    this._chargeDaily("read");
    return {
      schema_version: meta.schema_version,
      exported_at: utcNowIso(),
      vault_id: meta.vault_id,
      vehicles: this.sql.exec(`SELECT * FROM vehicles`).toArray(),
      vehicle_modules: this.sql.exec(`SELECT * FROM vehicle_modules`).toArray(),
      signals: this.sql.exec(`SELECT * FROM signals`).toArray(),
      vehicle_configs: this.sql.exec(`SELECT * FROM vehicle_configs`).toArray(),
      connections: this.sql.exec(`SELECT * FROM connections`).toArray(),
      diagnostic_sessions: this.sql
        .exec(
          `SELECT id, vehicle_slug, connection_id, mode, adapter_version, protocol, vin, status,
                  archive_backend, archive_sha256, archive_raw_bytes, archive_stored_bytes,
                  started_at, ended_at, summary_json
           FROM diagnostic_sessions`
        )
        .toArray(),
    };
  }

  async beginPurge(caller) {
    const meta = this._assertOwner(caller, { allowDeleting: true });
    this.sql.exec(
      `UPDATE vault_meta SET state = 'deleting', updated_at = ? WHERE id = 1`,
      utcNowIso()
    );
    if (typeof this.ctx.storage.setAlarm === "function") {
      await this.ctx.storage.setAlarm(Date.now() + 500);
    }
    return { ok: true, vaultId: meta.vault_id, state: "deleting" };
  }

  async runPurgeNow() {
    const meta = this._getMeta();
    if (!meta) return { purged: true, alreadyEmpty: true };
    if (meta.state !== "deleting") {
      throw new VaultError(409, "vault_not_marked_deleting", "Vault must enter deleting state before purge");
    }
    const ownerUserId = meta.owner_user_id;
    await this._archive(meta.vault_id).purgeAll();
    if (typeof this.ctx.storage.deleteAll === "function") {
      await this.ctx.storage.deleteAll();
    } else {
      for (const table of [
        "archive_chunks",
        "archive_blobs",
        "app_logs",
        "diagnostic_sessions",
        "connections",
        "vehicle_configs",
        "signals",
        "vehicle_modules",
        "vehicles",
        "daily_usage",
        "vault_meta",
      ]) {
        this.sql.exec(`DELETE FROM ${table}`);
      }
    }
    this._schemaReady = false;
    if (this.env?.CONTROL_DB && ownerUserId) {
      await new ControlPlaneDB(this.env.CONTROL_DB).finalizeAccountDeletion(ownerUserId);
    }
    return { purged: true, alreadyEmpty: false };
  }

  async alarm() {
    await this.runPurgeNow();
  }

  /**
   * Internal dispatch endpoint invoked solely by the authenticated Worker.
   * Never exposed directly to public internet traffic.
   */
  async fetch(request) {
    try {
      const body = await request.json();
      const { action, caller, payload } = body || {};
      let result;
      switch (action) {
        case "initialize":
          result = this.initialize(payload);
          break;
        case "getAccountStats":
          result = this.getAccountStats(caller);
          break;
        case "listVehicles":
          result = this.listVehicles(caller);
          break;
        case "getVehicle":
          result = this.getVehicle(caller, payload?.slug);
          break;
        case "upsertVehicle":
          result = this.upsertVehicle(caller, payload);
          break;
        case "deleteVehicle":
          result = this.deleteVehicle(caller, payload?.slug);
          break;
        case "getViews":
          result = this.getViews(caller);
          break;
        case "saveViews":
          result = this.saveViews(caller, payload?.views);
          break;
        case "listConnections":
          result = this.listConnections(caller);
          break;
        case "upsertConnection":
          result = this.upsertConnection(caller, payload);
          break;
        case "deleteConnection":
          result = this.deleteConnection(caller, payload?.id);
          break;
        case "listSessions":
          result = this.listSessions(caller, payload);
          break;
        case "hasSession":
          result = this.hasSession(caller, payload?.sessionId);
          break;
        case "createSessionWithArchive": {
          const bin = payload?.archiveBase64
            ? Uint8Array.from(atob(payload.archiveBase64), (c) => c.charCodeAt(0))
            : new Uint8Array(0);
          result = await this.createSessionWithArchive(caller, {
            meta: payload?.meta,
            archiveBytes: bin,
            contentType: payload?.contentType,
            alreadyGzipped: Boolean(payload?.alreadyGzipped),
          });
          break;
        }
        case "exportSession": {
          const exp = await this.exportSession(caller, payload?.sessionId, payload?.format);
          let binary = "";
          for (let i = 0; i < exp.bytes.length; i += 1) {
            binary += String.fromCharCode(exp.bytes[i]);
          }
          result = {
            filename: exp.filename,
            contentType: exp.contentType,
            bytesBase64: btoa(binary),
          };
          break;
        }
        case "deleteSession":
          result = await this.deleteSession(caller, payload?.sessionId);
          break;
        case "exportAccountData":
          result = this.exportAccountData(caller);
          break;
        case "beginPurge":
          result = await this.beginPurge(caller);
          break;
        case "runPurgeNow":
          result = await this.runPurgeNow();
          break;
        default:
          throw new VaultError(400, "unknown_vault_action", "Unknown vault action");
      }
      return new Response(JSON.stringify({ ok: true, data: result }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      if (err instanceof VaultError) {
        return new Response(
          JSON.stringify({ ok: false, error: err.code, message: err.message }),
          { status: err.status, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ ok: false, error: "vault_internal_error" }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }
}
