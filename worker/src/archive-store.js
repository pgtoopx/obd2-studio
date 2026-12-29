/**
 * OBD2 Studio Worker — ArchiveStore Abstraction.
 * Default MVP backend: `do_blob` (gzip-compressed chunks inside the user's own
 * SQLite Durable Object — zero R2 required, strictly isolated per user).
 * Drop-in future backend: `r2` (strict `u/<vault_uuid>/` prefix enforced).
 */

import { gunzipBytes, gzipBytes, isUuid, randomUuid, sha256Hex } from "./crypto.js";

export const MAX_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB (well below 8 MiB DO row cap)

export class DoBlobArchiveStore {
  constructor(sql) {
    this.sql = sql;
    this.backend = "do_blob";
  }

  initSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS archive_blobs (
        ref_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        content_type TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        raw_bytes INTEGER NOT NULL,
        stored_bytes INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS archive_chunks (
        ref_key TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (ref_key, chunk_index)
      );
      CREATE INDEX IF NOT EXISTS idx_archive_blobs_session ON archive_blobs(session_id);
    `);
  }

  async put({ sessionId, dataBytes, contentType = "application/x-ndjson", alreadyGzipped = false, nowIso }) {
    const raw = dataBytes instanceof Uint8Array ? dataBytes : new Uint8Array(dataBytes);
    const compressed = alreadyGzipped ? raw : await gzipBytes(raw);
    const rawBytes = alreadyGzipped ? compressed.byteLength : raw.byteLength;
    const storedBytes = compressed.byteLength;
    const sha256 = await sha256Hex(compressed);
    const refKey = `dob:${sessionId}:${randomUuid()}`;
    const chunkCount = Math.max(1, Math.ceil(storedBytes / MAX_CHUNK_BYTES));

    this.sql.exec(
      `INSERT INTO archive_blobs (ref_key, session_id, content_type, sha256, raw_bytes, stored_bytes, chunk_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      refKey,
      String(sessionId),
      String(contentType),
      sha256,
      rawBytes,
      storedBytes,
      chunkCount,
      nowIso
    );

    for (let i = 0; i < chunkCount; i += 1) {
      const start = i * MAX_CHUNK_BYTES;
      const end = Math.min(storedBytes, start + MAX_CHUNK_BYTES);
      const slice = compressed.slice(start, end);
      this.sql.exec(
        `INSERT INTO archive_chunks (ref_key, chunk_index, data) VALUES (?, ?, ?)`,
        refKey,
        i,
        slice
      );
    }

    return { backend: this.backend, refKey, sha256, rawBytes, storedBytes, chunkCount };
  }

  async get(refKey, { decompress = true } = {}) {
    if (typeof refKey !== "string" || !refKey.startsWith("dob:")) {
      return null;
    }
    const metaRows = this.sql
      .exec(`SELECT * FROM archive_blobs WHERE ref_key = ?`, refKey)
      .toArray();
    if (!metaRows.length) return null;
    const meta = metaRows[0];

    const chunkRows = this.sql
      .exec(
        `SELECT chunk_index, data FROM archive_chunks WHERE ref_key = ? ORDER BY chunk_index ASC`,
        refKey
      )
      .toArray();

    let total = 0;
    const parts = chunkRows.map((row) => {
      const u8 =
        row.data instanceof Uint8Array
          ? row.data
          : ArrayBuffer.isView(row.data)
            ? new Uint8Array(row.data.buffer, row.data.byteOffset, row.data.byteLength)
            : new Uint8Array(row.data);
      total += u8.byteLength;
      return u8;
    });
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }

    const bytes = decompress ? await gunzipBytes(merged) : merged;
    return {
      backend: this.backend,
      refKey,
      contentType: meta.content_type,
      sha256: meta.sha256,
      rawBytes: meta.raw_bytes,
      storedBytes: meta.stored_bytes,
      bytes,
    };
  }

  async delete(refKey) {
    if (typeof refKey !== "string" || !refKey.startsWith("dob:")) return 0;
    const metaRows = this.sql
      .exec(`SELECT stored_bytes FROM archive_blobs WHERE ref_key = ?`, refKey)
      .toArray();
    const freed = metaRows.length ? Number(metaRows[0].stored_bytes || 0) : 0;
    this.sql.exec(`DELETE FROM archive_chunks WHERE ref_key = ?`, refKey);
    this.sql.exec(`DELETE FROM archive_blobs WHERE ref_key = ?`, refKey);
    return freed;
  }

  async purgeAll() {
    this.sql.exec(`DELETE FROM archive_chunks`);
    this.sql.exec(`DELETE FROM archive_blobs`);
  }
}

/**
 * Ready-to-enable R2 adapter for when R2 is activated later in Cloudflare Dashboard.
 * Strictly binds every key to `u/<vault_uuid>/`.
 */
export class R2ArchiveStore {
  constructor(bucket, vaultId) {
    if (!bucket) throw new Error("missing_r2_bucket");
    if (!isUuid(vaultId)) throw new Error("invalid_vault_id");
    this.bucket = bucket;
    this.vaultId = vaultId;
    this.prefix = `u/${vaultId}/`;
    this.backend = "r2";
  }

  _assertOwnedKey(refKey) {
    if (
      typeof refKey !== "string" ||
      !refKey.startsWith(this.prefix) ||
      refKey.includes("..") ||
      refKey.includes("\\")
    ) {
      throw new Error("forbidden_archive_key");
    }
  }

  async put({ sessionId, dataBytes, contentType = "application/x-ndjson", alreadyGzipped = false }) {
    const raw = dataBytes instanceof Uint8Array ? dataBytes : new Uint8Array(dataBytes);
    const compressed = alreadyGzipped ? raw : await gzipBytes(raw);
    const rawBytes = alreadyGzipped ? compressed.byteLength : raw.byteLength;
    const storedBytes = compressed.byteLength;
    const sha256 = await sha256Hex(compressed);
    const refKey = `${this.prefix}s/${String(sessionId).replace(/[^A-Za-z0-9_-]/g, "")}/${randomUuid()}.gz`;
    this._assertOwnedKey(refKey);
    await this.bucket.put(refKey, compressed, {
      httpMetadata: { contentType: "application/gzip" },
      customMetadata: { contentType, sha256, rawBytes: String(rawBytes) },
    });
    return { backend: this.backend, refKey, sha256, rawBytes, storedBytes, chunkCount: 1 };
  }

  async get(refKey, { decompress = true } = {}) {
    this._assertOwnedKey(refKey);
    const obj = await this.bucket.get(refKey);
    if (!obj) return null;
    const merged = new Uint8Array(await obj.arrayBuffer());
    const bytes = decompress ? await gunzipBytes(merged) : merged;
    return {
      backend: this.backend,
      refKey,
      contentType: obj.customMetadata?.contentType || "application/x-ndjson",
      sha256: obj.customMetadata?.sha256 || null,
      rawBytes: Number(obj.customMetadata?.rawBytes || merged.byteLength),
      storedBytes: merged.byteLength,
      bytes,
    };
  }

  async delete(refKey) {
    this._assertOwnedKey(refKey);
    const head = await this.bucket.head(refKey);
    const freed = head ? Number(head.size || 0) : 0;
    await this.bucket.delete(refKey);
    return freed;
  }

  async purgeAll() {
    let cursor;
    do {
      const listed = await this.bucket.list({ prefix: this.prefix, cursor });
      const keys = (listed?.objects || []).map((o) => o.key).filter((k) => k.startsWith(this.prefix));
      if (keys.length) {
        await this.bucket.delete(keys);
      }
      cursor = listed?.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
}

export function createArchiveStore({ env, sql, vaultId }) {
  if (env?.ARCHIVE_BACKEND === "r2" && env?.ARCHIVE_BUCKET) {
    return new R2ArchiveStore(env.ARCHIVE_BUCKET, vaultId);
  }
  return new DoBlobArchiveStore(sql);
}
