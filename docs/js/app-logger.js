/**
 * OBD2 Studio — Structured Application Execution Logger (OBDAppLogger)
 * Bounded ring buffer, scoped timing spans, tight-loop deduplication,
 * external native/backend log ingestion, JSONL export, and runtime error capture.
 */

(function (global) {
  const DEFAULT_MAX_ENTRIES = 4000;
  const MAX_PINNED_ERRORS = 50;
  const MAX_FIELD_CHARS = 2048;
  const MAX_DEPTH = 5;
  const MAX_ARRAY_ITEMS = 50;
  const MAX_OBJECT_KEYS = 40;
  const MAX_SEEN_EXTERNAL = 12000;
  const MAX_RATELIMIT_KEYS = 1000;
  const VALID_LEVELS = new Set(["debug", "info", "warn", "error"]);

  function _truncateStr(val, maxLen = MAX_FIELD_CHARS) {
    const s = String(val ?? "");
    if (s.length <= maxLen) return s;
    return s.slice(0, Math.max(0, maxLen - 3)) + "...";
  }

  function _normalizeLevel(level) {
    const lv = String(level || "info").trim().toLowerCase();
    return VALID_LEVELS.has(lv) ? lv : "info";
  }

  function _isErrorLike(val) {
    if (!val || typeof val !== "object") return false;
    if (val instanceof Error) return true;
    return typeof val.message === "string" && (typeof val.stack === "string" || Object.prototype.toString.call(val) === "[object Error]");
  }

  function _sanitizeValue(val, depth = 0, seen = null) {
    if (val === null || val === undefined) return null;
    const t = typeof val;
    if (t === "string") return _truncateStr(val, MAX_FIELD_CHARS);
    if (t === "number") return Number.isFinite(val) ? val : String(val);
    if (t === "boolean") return val;
    if (t === "bigint") return _truncateStr(val.toString(), MAX_FIELD_CHARS);
    if (t === "function") return "[Function]";
    if (t === "symbol") return _truncateStr(String(val), 128);

    const tracker = seen || (typeof WeakSet !== "undefined" ? new WeakSet() : null);
    if (val instanceof Date || Object.prototype.toString.call(val) === "[object Date]") {
      return Number.isNaN(val.getTime()) ? null : val.toISOString();
    }
    if (_isErrorLike(val)) {
      const errObj = {
        name: _truncateStr(val.name || "Error", 128),
        message: _truncateStr(val.message || String(val), MAX_FIELD_CHARS),
      };
      if (val.stack) errObj.stack = _truncateStr(val.stack, MAX_FIELD_CHARS);
      if (val.code !== undefined) errObj.code = _truncateStr(val.code, 128);
      return errObj;
    }

    if (tracker && tracker.has(val)) return "[Circular]";
    if (depth >= MAX_DEPTH) return Array.isArray(val) ? `[Array(${val.length})]` : "[Object]";
    if (tracker) tracker.add(val);

    try {
      if (Array.isArray(val)) {
        const out = [];
        const limit = Math.min(val.length, MAX_ARRAY_ITEMS);
        for (let i = 0; i < limit; i++) {
          out.push(_sanitizeValue(val[i], depth + 1, tracker));
        }
        if (val.length > MAX_ARRAY_ITEMS) {
          out.push(`...(+${val.length - MAX_ARRAY_ITEMS} more)`);
        }
        return out;
      }

      const out = {};
      const keys = Object.keys(val);
      const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
      for (let i = 0; i < limit; i++) {
        const k = keys[i];
        let v;
        try {
          v = val[k];
        } catch (err) {
          v = `[Unreadable: ${err?.message || "error"}]`;
        }
        if (v !== undefined) {
          out[_truncateStr(k, 128)] = _sanitizeValue(v, depth + 1, tracker);
        }
      }
      if (keys.length > MAX_OBJECT_KEYS) {
        out._truncated_keys = keys.length - MAX_OBJECT_KEYS;
      }
      return out;
    } finally {
      if (tracker) tracker.delete(val);
    }
  }

  function _sanitizeData(data) {
    if (data === null || data === undefined) return null;
    return _sanitizeValue(data, 0, null);
  }

  function _nowPerfMs() {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return performance.now();
    }
    return Date.now();
  }

  class AppTraceBuffer {
    constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
      this.maxEntries = Math.max(1, Number(maxEntries) || DEFAULT_MAX_ENTRIES);
      this.entries = [];
      this._pinnedErrors = [];
      this._seq = 0;
      this._rateLimitMap = new Map();
      this._externalSeen = new Set();
      this._listeners = new Set();
    }

    _notify() {
      if (!this._listeners.size) return;
      const count = this.entries.length;
      for (const fn of this._listeners) {
        try {
          fn(count);
        } catch (_) {}
      }
    }

    subscribe(fn) {
      if (typeof fn !== "function") return () => {};
      this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    }

    _pushEntry(entry) {
      if ((entry.level === "warn" || entry.level === "error") && this._pinnedErrors.length < MAX_PINNED_ERRORS) {
        this._pinnedErrors.push(entry);
      }
      this.entries.push(entry);
      if (this.entries.length > this.maxEntries) {
        this.entries.shift();
      }
      this._notify();
      return entry;
    }

    _buildEntry(level, scope, event, message, data = null, meta = {}) {
      const tsMs = typeof meta.ts === "number" ? meta.ts * 1000 : Date.now();
      const tsSec = typeof meta.ts === "number" ? meta.ts : tsMs / 1000;
      const isoTime = meta.iso_time || new Date(tsMs).toISOString();
      const seq = ++this._seq;
      const dur = meta.duration_ms !== undefined && meta.duration_ms !== null
        ? Math.round(Number(meta.duration_ms) * 100) / 100
        : null;
      return {
        id: meta.id ? _truncateStr(meta.id, 128) : `js_${seq}_${Math.floor(tsMs)}`,
        ts: tsSec,
        iso_time: isoTime,
        level: _normalizeLevel(level),
        layer: _truncateStr(meta.layer || "js", 32),
        scope: _truncateStr(scope || "app", 64),
        event: _truncateStr(event || "log", 96),
        message: _truncateStr(message ?? "", MAX_FIELD_CHARS),
        duration_ms: Number.isFinite(dur) ? dur : null,
        data: _sanitizeData(data),
      };
    }

    log(level, scope, event, message, data = null, meta = {}) {
      const entry = this._buildEntry(level, scope, event, message, data, meta);
      return this._pushEntry(entry);
    }

    debug(scope, event, message, data = null, meta = {}) {
      return this.log("debug", scope, event, message, data, meta);
    }

    info(scope, event, message, data = null, meta = {}) {
      return this.log("info", scope, event, message, data, meta);
    }

    warn(scope, event, message, data = null, meta = {}) {
      return this.log("warn", scope, event, message, data, meta);
    }

    error(scope, event, message, data = null, meta = {}) {
      return this.log("error", scope, event, message, data, meta);
    }

    logOnce(key, level, scope, event, message, data = null, minIntervalMs = 60000, meta = {}) {
      const cacheKey = String(key || `${scope}:${event}`);
      const now = Date.now();
      const prev = this._rateLimitMap.get(cacheKey);
      if (prev !== undefined && now - prev < Math.max(0, Number(minIntervalMs) || 0)) {
        return null;
      }
      if (this._rateLimitMap.size >= MAX_RATELIMIT_KEYS && !this._rateLimitMap.has(cacheKey)) {
        const oldestKey = this._rateLimitMap.keys().next().value;
        if (oldestKey !== undefined) this._rateLimitMap.delete(oldestKey);
      }
      this._rateLimitMap.set(cacheKey, now);
      return this.log(level, scope, event, message, data, meta);
    }

    span(scope, event, message = "", data = null, meta = {}) {
      const t0 = _nowPerfMs();
      const baseData = data && typeof data === "object" && !Array.isArray(data) ? { ...data } : data;
      let finished = false;
      if (meta && meta.logStart) {
        this.info(scope, `${event}_start`, message, baseData, meta);
      }

      const mergeData = (extraData) => {
        if (extraData === undefined || extraData === null) return baseData;
        if (baseData && typeof baseData === "object" && !Array.isArray(baseData) &&
            typeof extraData === "object" && !Array.isArray(extraData)) {
          return { ...baseData, ...extraData };
        }
        return extraData;
      };

      return {
        end: (extraMsg = null, extraData = null) => {
          if (finished) return null;
          finished = true;
          const dur = Math.max(0, _nowPerfMs() - t0);
          return this.log(
            "info",
            scope,
            event,
            extraMsg !== null && extraMsg !== undefined ? extraMsg : message,
            mergeData(extraData),
            { ...meta, duration_ms: dur }
          );
        },
        fail: (err = null, extraData = null) => {
          if (finished) return null;
          finished = true;
          const dur = Math.max(0, _nowPerfMs() - t0);
          const isErr = _isErrorLike(err);
          const errMsg = isErr ? err.message : (typeof err === "string" ? err : (err?.message || message || "Error"));
          const errPayload = isErr ? { error: err } : (err && typeof err === "object" ? err : null);
          const merged = mergeData(errPayload ? { ...(errPayload), ...(extraData || {}) } : extraData);
          return this.log(
            "error",
            scope,
            `${event}_error`,
            errMsg,
            merged,
            { ...meta, duration_ms: dur }
          );
        },
      };
    }

    ingestExternal(entries, defaultLayer = "android") {
      const rawList = Array.isArray(entries)
        ? entries
        : (Array.isArray(entries?.logs) ? entries.logs : []);
      if (!rawList.length) return 0;

      let added = 0;
      for (const item of rawList) {
        if (!item || typeof item !== "object") continue;
        const layer = _truncateStr(item.layer || defaultLayer || "android", 32);
        const scope = _truncateStr(item.scope || "native", 64);
        const event = _truncateStr(item.event || "log", 96);
        const message = _truncateStr(item.message ?? "", MAX_FIELD_CHARS);

        let tsSec = typeof item.ts === "number" && Number.isFinite(item.ts) ? item.ts : null;
        let isoTime = item.iso_time ? String(item.iso_time) : null;
        if (tsSec === null && isoTime) {
          const parsedMs = Date.parse(isoTime);
          tsSec = Number.isNaN(parsedMs) ? Date.now() / 1000 : parsedMs / 1000;
        } else if (tsSec !== null && !isoTime) {
          isoTime = new Date(tsSec * 1000).toISOString();
        } else if (tsSec === null && !isoTime) {
          const nowMs = Date.now();
          tsSec = nowMs / 1000;
          isoTime = new Date(nowMs).toISOString();
        }

        const dedupKey = item.id !== undefined && item.id !== null && String(item.id).trim() !== ""
          ? `id:${layer}|${String(item.id)}`
          : `sig:${layer}|${isoTime}|${scope}|${event}|${message}`;

        if (this._externalSeen.has(dedupKey)) continue;
        if (this._externalSeen.size >= MAX_SEEN_EXTERNAL) {
          const first = this._externalSeen.values().next().value;
          if (first !== undefined) this._externalSeen.delete(first);
        }
        this._externalSeen.add(dedupKey);

        this.log(item.level || "info", scope, event, message, item.data ?? null, {
          id: item.id !== undefined && item.id !== null && String(item.id).trim() !== "" ? _truncateStr(item.id, 128) : undefined,
          ts: tsSec,
          iso_time: isoTime,
          layer,
          duration_ms: item.duration_ms ?? null,
        });
        added += 1;
      }
      return added;
    }

    list(filter = null) {
      let out;
      if (this._pinnedErrors.length && this.entries.length >= this.maxEntries) {
        const seen = new Set(this.entries.map((e) => e.id));
        const missingPinned = this._pinnedErrors.filter((e) => !seen.has(e.id));
        out = missingPinned.length ? missingPinned.concat(this.entries) : this.entries;
      } else {
        out = this.entries;
      }
      if (filter && typeof filter === "object") {
        const level = filter.level ? String(filter.level).toLowerCase() : null;
        const layer = filter.layer ? String(filter.layer).toLowerCase() : null;
        const scope = filter.scope ? String(filter.scope).toLowerCase() : null;
        const event = filter.event ? String(filter.event).toLowerCase() : null;
        const search = filter.search ? String(filter.search).toLowerCase() : null;
        const sinceIso = filter.sinceIso || null;
        const sinceTs = typeof filter.sinceTs === "number" ? filter.sinceTs : null;

        out = out.filter((e) => {
          if (level && level !== "all" && e.level !== level) return false;
          if (layer && layer !== "all" && String(e.layer || "").toLowerCase() !== layer) return false;
          if (scope && String(e.scope || "").toLowerCase() !== scope) return false;
          if (event && String(e.event || "").toLowerCase() !== event) return false;
          if (sinceIso && e.iso_time && e.iso_time < sinceIso) return false;
          if (sinceTs !== null && e.ts < sinceTs) return false;
          if (search) {
            const hay = `${e.scope} ${e.event} ${e.message} ${e.layer} ${e.data ? JSON.stringify(e.data) : ""}`.toLowerCase();
            if (!hay.includes(search)) return false;
          }
          return true;
        });

        if (filter.limit && Number(filter.limit) > 0 && out.length > Number(filter.limit)) {
          out = out.slice(-Number(filter.limit));
        }
      }
      return out.slice();
    }

    getStats() {
      const counts = { total: this.entries.length, debug: 0, info: 0, warn: 0, error: 0 };
      for (const e of this.entries) {
        if (counts[e.level] !== undefined) counts[e.level] += 1;
      }
      return counts;
    }

    clear() {
      this.entries = [];
      this._pinnedErrors = [];
      this._rateLimitMap.clear();
      this._externalSeen.clear();
      this._notify();
    }

    exportJsonl(entries = null) {
      const list = Array.isArray(entries) ? entries : this.entries;
      return list.map((e) => JSON.stringify(e)).join("\n");
    }
  }

  const defaultLogger = new AppTraceBuffer(DEFAULT_MAX_ENTRIES);

  function _installBrowserErrorHooks(logger) {
    if (global.__obdAppLoggerHooksInstalled) return;
    if (typeof global.addEventListener !== "function") return;
    global.__obdAppLoggerHooksInstalled = true;

    global.addEventListener("error", (ev) => {
      try {
        const msg = ev?.message || ev?.error?.message || "Uncaught runtime error";
        logger.error("runtime", "window_error", msg, {
          filename: ev?.filename || null,
          lineno: ev?.lineno ?? null,
          colno: ev?.colno ?? null,
          error: ev?.error || null,
        });
      } catch (_) {}
    });

    global.addEventListener("unhandledrejection", (ev) => {
      try {
        const reason = ev?.reason;
        const msg = _isErrorLike(reason)
          ? reason.message
          : (typeof reason === "string" ? reason : "Unhandled promise rejection");
        logger.error("runtime", "unhandled_rejection", msg, { reason });
      } catch (_) {}
    });
  }

  _installBrowserErrorHooks(defaultLogger);

  defaultLogger.AppTraceBuffer = AppTraceBuffer;
  defaultLogger.createLogger = (maxEntries = DEFAULT_MAX_ENTRIES) => new AppTraceBuffer(maxEntries);
  global.OBDAppLogger = defaultLogger;
})(typeof window !== "undefined" ? window : globalThis);
