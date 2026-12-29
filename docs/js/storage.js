/**
 * OBD2 Studio — Persistent Browser Storage (IndexedDB with localStorage fallback).
 * Namespaces recordings and raw chunks by authenticated account scope (`guest` by default,
 * or `u_<vault_id>` when signed in) so switching accounts never leaks local data.
 */

(function (global) {
  const BASE_DB_NAME = "obd2_studio_db";
  const DB_VERSION = 2;
  const STORE_NAME = "recordings";
  const CHUNK_STORE_NAME = "raw_chunks";
  const LEGACY_LS_KEY = "obd2_recordings_fallback";
  const LEGACY_LS_CHUNK_PREFIX = "obd2_raw_chunks_";

  let activeScope = "guest";
  let openDbPromise = null;
  let openDbHandle = null;

  function sanitizeScope(scope) {
    const s = String(scope || "").trim().toLowerCase();
    if (!s || s === "guest") return "guest";
    return s.replace(/[^a-z0-9_-]/g, "").slice(0, 48) || "guest";
  }

  function currentDbName() {
    // Keep legacy DB name for guest/unauthenticated offline mode so existing recordings stay intact.
    return activeScope === "guest" ? BASE_DB_NAME : `obd2_studio_${activeScope}`;
  }

  function currentLsKey() {
    return activeScope === "guest" ? LEGACY_LS_KEY : `obd2:u:${activeScope}:recordings_fallback`;
  }

  function currentChunkPrefix() {
    return activeScope === "guest" ? LEGACY_LS_CHUNK_PREFIX : `obd2:u:${activeScope}:raw_chunks_`;
  }

  function scopedKey(baseKey) {
    const clean = String(baseKey || "").trim();
    return activeScope === "guest" ? clean : `obd2:u:${activeScope}:${clean}`;
  }

  function setScope(nextScope) {
    const normalized = sanitizeScope(nextScope);
    if (normalized === activeScope) return activeScope;
    if (openDbHandle && typeof openDbHandle.close === "function") {
      try {
        openDbHandle.close();
      } catch (_) {}
    }
    openDbHandle = null;
    openDbPromise = null;
    activeScope = normalized;
    return activeScope;
  }

  function getScope() {
    return activeScope;
  }

  function openDB() {
    if (openDbPromise) return openDbPromise;
    const scopeAtOpen = activeScope;
    const pendingPromise = new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        if (openDbPromise === pendingPromise) openDbPromise = null;
        return reject(new Error("IndexedDB unavailable"));
      }
      const req = global.indexedDB.open(currentDbName(), DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(CHUNK_STORE_NAME)) {
          const cs = db.createObjectStore(CHUNK_STORE_NAME, { keyPath: "chunkId", autoIncrement: true });
          cs.createIndex("recId", "recId", { unique: false });
        }
      };
      req.onsuccess = () => {
        if (activeScope !== scopeAtOpen) {
          try {
            req.result.close();
          } catch (_) {}
          return reject(new Error("storage_scope_changed"));
        }
        openDbHandle = req.result;
        resolve(req.result);
      };
      req.onerror = () => {
        if (openDbPromise === pendingPromise) openDbPromise = null;
        reject(req.error);
      };
    });
    openDbPromise = pendingPromise;
    return openDbPromise;
  }

  function lsReadAll() {
    try {
      return JSON.parse(global.localStorage.getItem(currentLsKey()) || "[]");
    } catch (_) {
      return [];
    }
  }

  function lsWriteAll(list) {
    try {
      global.localStorage.setItem(currentLsKey(), JSON.stringify(list));
      return true;
    } catch (_) {
      if (typeof global.showConnAlert === "function") {
        global.showConnAlert(
          "Almacenamiento local lleno: exporta o elimina grabaciones antiguas para evitar pérdida de datos.",
          "error"
        );
      }
      return false;
    }
  }

  async function saveRecording(rec) {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(rec);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {
      const list = lsReadAll().filter((r) => r.id !== rec.id);
      list.push(rec);
      return lsWriteAll(list);
    }
  }

  async function listRecordings() {
    try {
      const db = await openDB();
      const items = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      return items.sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""));
    } catch (_) {
      return lsReadAll().sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""));
    }
  }

  async function getRecording(id) {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (_) {
      return lsReadAll().find((r) => r.id === id) || null;
    }
  }

  async function appendRawChunk(recId, entries) {
    const cleanId = String(recId || "").trim();
    const list = Array.isArray(entries) ? entries : [];
    if (!cleanId || !list.length) return 0;
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(CHUNK_STORE_NAME, "readwrite");
        tx.objectStore(CHUNK_STORE_NAME).add({ recId: cleanId, ts: Date.now(), entries: list });
        tx.oncomplete = () => resolve(list.length);
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {
      try {
        const key = currentChunkPrefix() + cleanId;
        const prev = JSON.parse(global.localStorage.getItem(key) || "[]");
        const next = Array.isArray(prev) ? prev.concat(list) : list.slice();
        global.localStorage.setItem(key, JSON.stringify(next));
        return list.length;
      } catch (_) {
        return 0;
      }
    }
  }

  async function getRawChunks(recId) {
    const cleanId = String(recId || "").trim();
    if (!cleanId) return [];
    try {
      const db = await openDB();
      const chunks = await new Promise((resolve, reject) => {
        const tx = db.transaction(CHUNK_STORE_NAME, "readonly");
        const store = tx.objectStore(CHUNK_STORE_NAME);
        const req = store.index("recId").getAll(cleanId);
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      chunks.sort((a, b) => (a.chunkId || 0) - (b.chunkId || 0));
      const out = [];
      for (const ch of chunks) {
        if (Array.isArray(ch?.entries)) out.push(...ch.entries);
      }
      return out;
    } catch (_) {
      try {
        const prev = JSON.parse(global.localStorage.getItem(currentChunkPrefix() + cleanId) || "[]");
        return Array.isArray(prev) ? prev : [];
      } catch (__) {
        return [];
      }
    }
  }

  async function deleteRawChunks(recId) {
    const cleanId = String(recId || "").trim();
    if (!cleanId) return true;
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(CHUNK_STORE_NAME, "readwrite");
        const store = tx.objectStore(CHUNK_STORE_NAME);
        const req = store.index("recId").getAllKeys(cleanId);
        req.onsuccess = () => {
          for (const k of req.result || []) {
            store.delete(k);
          }
        };
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) {
      try {
        global.localStorage.removeItem(currentChunkPrefix() + cleanId);
      } catch (__) {}
      return true;
    }
  }

  async function deleteRecording(id) {
    await deleteRawChunks(id);
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(id);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {
      lsWriteAll(lsReadAll().filter((r) => r.id !== id));
      return true;
    }
  }

  async function clearAllRecordings() {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const storeNames = db.objectStoreNames.contains(CHUNK_STORE_NAME)
          ? [STORE_NAME, CHUNK_STORE_NAME]
          : [STORE_NAME];
        const tx = db.transaction(storeNames, "readwrite");
        for (const name of storeNames) {
          tx.objectStore(name).clear();
        }
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {
      global.localStorage.removeItem(currentLsKey());
      try {
        const prefix = currentChunkPrefix();
        for (let i = global.localStorage.length - 1; i >= 0; i -= 1) {
          const k = global.localStorage.key(i);
          if (k && k.startsWith(prefix)) global.localStorage.removeItem(k);
        }
      } catch (__) {}
      return true;
    }
  }

  global.OBDStorage = {
    setScope,
    getScope,
    scopedKey,
    currentDbName,
    saveRecording,
    listRecordings,
    getRecording,
    deleteRecording,
    clearAllRecordings,
    appendRawChunk,
    getRawChunks,
    deleteRawChunks,
  };
})(window);
