"""
Thread-safe structured execution logger for OBD2 Studio backend.
Maintains an in-memory bounded ring buffer, optional rotating JSONL file sink,
and an optional non-fatal database sink callback.
"""

import inspect
import json
import os
import threading
import time
from collections import deque
from datetime import datetime, timezone

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
VALID_LEVELS = ("debug", "info", "warn", "error")
_LEVEL_ALIASES = {
    "warning": "warn",
    "err": "error",
    "fatal": "error",
    "critical": "error",
    "trace": "debug",
}


def normalize_level(level):
    """Normalize log level to one of debug|info|warn|error."""
    raw = str(level or "info").strip().lower()
    mapped = _LEVEL_ALIASES.get(raw, raw)
    return mapped if mapped in VALID_LEVELS else "info"


def _truncate_str(value, max_len=1024):
    text = str(value)
    if len(text) <= max_len:
        return text
    return f"{text[:max_len]}...(truncated,{len(text)} chars)"


def sanitize_json_value(value, depth=0, max_depth=5, max_str=1024, max_items=50):
    """Recursively normalize and bound arbitrary Python values for safe JSON serialization."""
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            return str(value)
        return value
    if isinstance(value, str):
        return _truncate_str(value, max_len=max_str)
    if isinstance(value, bytes):
        return _truncate_str(value.decode("utf-8", errors="replace"), max_len=max_str)
    if depth >= max_depth:
        return _truncate_str(repr(value), max_len=max_str)
    if isinstance(value, dict):
        out = {}
        for idx, (k, v) in enumerate(value.items()):
            if idx >= max_items:
                out["__truncated_keys__"] = len(value) - max_items
                break
            out[_truncate_str(k, max_len=128)] = sanitize_json_value(
                v, depth=depth + 1, max_depth=max_depth, max_str=max_str, max_items=max_items
            )
        return out
    if isinstance(value, (list, tuple, set)):
        items = list(value)
        out = [
            sanitize_json_value(
                item, depth=depth + 1, max_depth=max_depth, max_str=max_str, max_items=max_items
            )
            for item in items[:max_items]
        ]
        if len(items) > max_items:
            out.append(f"...(+{len(items) - max_items} more)")
        return out
    return _truncate_str(repr(value), max_len=max_str)


def normalize_log_data(data):
    """Normalize log payload metadata into a bounded JSON-safe dict or None."""
    if data is None:
        return None
    sanitized = sanitize_json_value(data)
    if isinstance(sanitized, dict):
        return sanitized
    return {"value": sanitized}


class AppExecutionLogger:
    """Thread-safe execution logger with ring buffer, bounded JSONL sink, and DB callback."""

    def __init__(
        self,
        maxlen=4000,
        logs_dir=None,
        file_name="app_trace.jsonl",
        max_file_bytes=2 * 1024 * 1024,
        db_sink=None,
    ):
        self._lock = threading.RLock()
        self._buffer = deque(maxlen=max(1, int(maxlen)))
        self._seq = 0
        self._rate_limit_ts = {}
        self._file_name = str(file_name or "app_trace.jsonl")
        self._max_file_bytes = max(1024, int(max_file_bytes))
        self._logs_dir = self._resolve_logs_dir(logs_dir)
        self._db_sink = None
        self._db_sink_accepts_sid = False
        if db_sink is not None:
            self.set_db_sink(db_sink)

    @staticmethod
    def _resolve_logs_dir(logs_dir):
        if logs_dir is False or logs_dir == "":
            return None
        if logs_dir is not None:
            return str(logs_dir)
        return os.environ.get("OBD_LOGS_DIR") or os.path.join(BASE_DIR, "logs")

    def set_logs_dir(self, logs_dir):
        with self._lock:
            self._logs_dir = self._resolve_logs_dir(logs_dir)

    def set_db_sink(self, fn):
        """Attach an optional DB persistence callback `fn(entry)` or `fn(entry, session_id)`."""
        accepts_sid = False
        if fn is not None:
            try:
                sig = inspect.signature(fn)
                params = list(sig.parameters.values())
                has_varargs = any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params)
                positional = [
                    p
                    for p in params
                    if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
                ]
                accepts_sid = has_varargs or len(positional) >= 2
            except (TypeError, ValueError):
                accepts_sid = False
        with self._lock:
            self._db_sink = fn
            self._db_sink_accepts_sid = accepts_sid

    def _write_file_line(self, entry):
        if not self._logs_dir:
            return
        try:
            os.makedirs(self._logs_dir, exist_ok=True)
            path = os.path.join(self._logs_dir, self._file_name)
            if os.path.exists(path) and os.path.getsize(path) >= self._max_file_bytes:
                rotated = f"{path}.1"
                try:
                    os.replace(path, rotated)
                except OSError:
                    with open(path, "w", encoding="utf-8"):
                        pass
            line = json.dumps(entry, ensure_ascii=False, default=str) + "\n"
            with open(path, "a", encoding="utf-8") as fh:
                fh.write(line)
        except Exception:
            # Never fail application logic if the log directory is read-only or unavailable.
            pass

    def log(
        self,
        level="info",
        scope="app",
        event="log",
        message="",
        data=None,
        duration_ms=None,
        layer="python",
        session_id=None,
    ):
        now_ts = time.time()
        iso_time = datetime.fromtimestamp(now_ts, tz=timezone.utc).isoformat()
        dur_val = None
        if isinstance(duration_ms, (int, float)) and not isinstance(duration_ms, bool):
            dur_val = round(float(duration_ms), 3)

        norm_data = normalize_log_data(data)
        norm_level = normalize_level(level)

        with self._lock:
            self._seq += 1
            entry = {
                "id": self._seq,
                "ts": now_ts,
                "iso_time": iso_time,
                "level": norm_level,
                "layer": str(layer or "python"),
                "scope": _truncate_str(scope or "app", max_len=128),
                "event": _truncate_str(event or "log", max_len=128),
                "message": _truncate_str(message or "", max_len=1024),
                "duration_ms": dur_val,
                "data": norm_data,
            }
            self._buffer.append(entry)
            self._write_file_line(entry)
            sink = self._db_sink
            accepts_sid = self._db_sink_accepts_sid

        if sink is not None:
            try:
                if accepts_sid:
                    sink(entry, session_id)
                else:
                    sink(entry)
            except Exception:
                pass

        return dict(entry)

    def debug(self, scope, event, message="", data=None, duration_ms=None, **kwargs):
        return self.log("debug", scope, event, message, data=data, duration_ms=duration_ms, **kwargs)

    def info(self, scope, event, message="", data=None, duration_ms=None, **kwargs):
        return self.log("info", scope, event, message, data=data, duration_ms=duration_ms, **kwargs)

    def warn(self, scope, event, message="", data=None, duration_ms=None, **kwargs):
        return self.log("warn", scope, event, message, data=data, duration_ms=duration_ms, **kwargs)

    def error(self, scope, event, message="", data=None, duration_ms=None, **kwargs):
        return self.log("error", scope, event, message, data=data, duration_ms=duration_ms, **kwargs)

    def log_once(
        self,
        key,
        level="warn",
        scope="app",
        event="log",
        message="",
        data=None,
        duration_ms=None,
        cooldown_s=15.0,
        **kwargs,
    ):
        """Emit an event at most once per `cooldown_s` seconds for a given rate-limit key."""
        now = time.monotonic()
        with self._lock:
            last = self._rate_limit_ts.get(key)
            if last is not None and (now - last) < float(cooldown_s):
                return None
            self._rate_limit_ts[key] = now
            if len(self._rate_limit_ts) > 512:
                cutoff = now - max(60.0, float(cooldown_s) * 2)
                self._rate_limit_ts = {k: v for k, v in self._rate_limit_ts.items() if v >= cutoff}
        return self.log(level, scope, event, message, data=data, duration_ms=duration_ms, **kwargs)

    def list_logs(self, limit=500, level=None, scope=None):
        lim = max(1, int(limit)) if limit is not None else 500
        lvl_filter = normalize_level(level) if level else None
        scope_filter = str(scope).strip() if scope else None
        with self._lock:
            items = list(self._buffer)
        if lvl_filter:
            items = [e for e in items if e.get("level") == lvl_filter]
        if scope_filter:
            items = [e for e in items if e.get("scope") == scope_filter]
        return [dict(e) for e in items[-lim:]]

    def clear(self):
        with self._lock:
            self._buffer.clear()
            self._rate_limit_ts.clear()
