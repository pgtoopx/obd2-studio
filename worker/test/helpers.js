/**
 * Real SQLite adapters (via Node 24 built-in `node:sqlite`) matching
 * Cloudflare D1Database and Durable Object `ctx.storage.sql` contracts.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { UserVault } from "../src/user-vault.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = path.join(__dirname, "..", "migrations", "0001_control_plane.sql");

function makeD1Statement(db, sql, params = []) {
  return {
    bind(...args) {
      return makeD1Statement(db, sql, args);
    },
    async first() {
      const stmt = db.prepare(sql);
      const row = stmt.get(...params);
      return row === undefined ? null : { ...row };
    },
    async all() {
      const stmt = db.prepare(sql);
      const rows = stmt.all(...params).map((r) => ({ ...r }));
      return { results: rows, success: true };
    },
    async run() {
      const stmt = db.prepare(sql);
      const info = stmt.run(...params);
      return { success: true, meta: { changes: Number(info.changes || 0) } };
    },
  };
}

export function createTestD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(fs.readFileSync(MIGRATION_PATH, "utf8"));
  return {
    raw: db,
    prepare(sql) {
      return makeD1Statement(db, sql);
    },
    async batch(stmts) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) {
          out.push(await s.run());
        }
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

function makeDoSql(db) {
  return {
    exec(sql, ...params) {
      if (params.length === 0 && sql.includes(";")) {
        db.exec(sql);
        return { toArray: () => [] };
      }
      const trimmed = sql.trim().toUpperCase();
      const stmt = db.prepare(sql);
      if (trimmed.startsWith("SELECT") || trimmed.includes("RETURNING")) {
        const rows = stmt.all(...params).map((r) => ({ ...r }));
        return { toArray: () => rows };
      }
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };
}

export function createTestVaultNamespace(env) {
  const instances = new Map();
  return {
    instances,
    idFromName(name) {
      return String(name);
    },
    get(id) {
      const key = String(id);
      if (!instances.has(key)) {
        const db = new DatabaseSync(":memory:");
        let alarmAt = null;
        const ctx = {
          storage: {
            sql: makeDoSql(db),
            async setAlarm(ts) {
              alarmAt = ts;
            },
            getAlarm() {
              return alarmAt;
            },
            async deleteAll() {
              const tables = db
                .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
                .all();
              for (const t of tables) {
                db.exec(`DROP TABLE IF EXISTS "${t.name}"`);
              }
              alarmAt = null;
            },
          },
        };
        instances.set(key, { db, vault: new UserVault(ctx, env), ctx });
      }
      return instances.get(key).vault;
    },
  };
}

export async function generateTestRsaKeypair() {
  const kp = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  );
  const pubJwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  pubJwk.kid = "test-google-kid-1";
  pubJwk.use = "sig";
  pubJwk.alg = "RS256";
  return { privateKey: kp.privateKey, jwks: { keys: [pubJwk] } };
}

function b64u(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(bytes);
  let bin = "";
  for (let i = 0; i < arr.length; i += 1) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function signTestJwt(payload, privateKey, headerOverrides = {}) {
  const header = { alg: "RS256", typ: "JWT", kid: "test-google-kid-1", ...headerOverrides };
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(input))
  );
  return `${input}.${b64u(sig)}`;
}
