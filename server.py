"""
Servidor Web OBD2 Studio (Python stdlib ThreadingHTTPServer)
Sirve la UI web interactiva y los endpoints REST JSON para diagnóstico multi-vehículo.
"""

import csv
import hmac
import io
import json
import os
import re
import shutil
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse
from urllib.request import Request, urlopen

from can_diff import diff_can_windows, diff_session_windows
from db import DEFAULT_CATALOG_PATH, DEFAULT_CUSTOM_VIEWS, get_db
from dbc_exporter import export_dbc, generate_codec_code
from dbc_importer import import_dbc_signalset
from mcp_server import (
    OBDMcpServer,
    SUPPORTED_PROTOCOL_VERSIONS,
    SERVER_INFO,
    build_ai_capabilities,
    build_openapi_spec,
)
from obd_bridge import OBDBridge, connect_wifi_ssid, get_wifi_status, validate_connect_target
from obdb_importer import import_obdb_signalset
from pid_catalog import CATEGORIES, SENSOR_CATALOG
from protocol_engine import decode_signal, extract_response_payload
from raw_analyzer import analyze_raw, analyze_session
from release_checker import (
    APK_RELEASE_CACHE_TTL,
    APP_META_PATH,
    DEFAULT_APP_META,
    _parse_release_body_metadata,
    _remote_release_cache,
    _remote_release_lock,
    fetch_remote_release_meta as _checker_fetch_remote_release_meta,
    find_local_apk_path as _checker_find_local_apk_path,
    get_local_apk_candidates,
    load_local_app_meta as _checker_load_local_app_meta,
)
from vehicle_catalog import OfflineVehicleCatalog
from vin_lookup import autofill_vehicle_from_vin

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "docs")
VIEWS_FILE = os.path.join(BASE_DIR, "custom_views.json")
LOGS_DIR = os.environ.get("OBD_LOGS_DIR") or os.path.join(BASE_DIR, "logs")
MAX_JSON_BODY_BYTES = 2 * 1024 * 1024


class _PayloadTooLargeError(ValueError):
    pass


class _BadRequestError(ValueError):
    pass


def _parse_int_param(value, default, min_val=None, max_val=None, name="parámetro"):
    if value is None or value == "":
        return default
    try:
        parsed = int(value)
    except (TypeError, ValueError) as exc:
        raise _BadRequestError(f"{name} inválido: debe ser un entero") from exc
    if min_val is not None and parsed < min_val:
        raise _BadRequestError(f"{name} inválido: mínimo {min_val}")
    if max_val is not None and parsed > max_val:
        raise _BadRequestError(f"{name} inválido: máximo {max_val}")
    return parsed


def _parse_float_param(value, default, min_val=None, max_val=None, name="parámetro"):
    if value is None or value == "":
        return default
    try:
        parsed = float(value)
    except (TypeError, ValueError) as exc:
        raise _BadRequestError(f"{name} inválido: debe ser numérico") from exc
    if min_val is not None and parsed < min_val:
        raise _BadRequestError(f"{name} inválido: mínimo {min_val}")
    if max_val is not None and parsed > max_val:
        raise _BadRequestError(f"{name} inválido: máximo {max_val}")
    return parsed


def _validate_connect_target(host, port):
    try:
        return validate_connect_target(host, port)
    except ValueError as exc:
        raise _BadRequestError(str(exc)) from exc
def load_local_app_meta():
    return _checker_load_local_app_meta(APP_META_PATH)


def find_local_apk_path():
    return _checker_find_local_apk_path(candidates_fn=get_local_apk_candidates)


def fetch_remote_release_meta(local_meta=None, force_refresh=False):
    return _checker_fetch_remote_release_meta(local_meta=local_meta, opener=urlopen, force_refresh=force_refresh)

db = get_db()
bridge = OBDBridge(db=db)
app_logger = bridge.app_logger


def load_views(active_db=None, vehicle_slug=None):
    target_db = active_db or db
    slug = vehicle_slug or target_db.get_active_vehicle_slug()
    profile = target_db.resolve_vehicle_profile(slug)
    if profile and isinstance(profile.get("configs", {}).get("custom_views"), list):
        return profile["configs"]["custom_views"]
    if os.path.exists(VIEWS_FILE):
        try:
            with open(VIEWS_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass
    return list(DEFAULT_CUSTOM_VIEWS)


def save_views(views, active_db=None, vehicle_slug=None, catalog_path=None):
    target_db = active_db or db
    slug = vehicle_slug or target_db.get_active_vehicle_slug()
    target_db.upsert_config(slug, "custom_views", views)
    target_db.export_catalog_json(catalog_path or DEFAULT_CATALOG_PATH)
    try:
        with open(VIEWS_FILE, "w", encoding="utf-8") as f:
            json.dump(views, f, ensure_ascii=False, indent=2)
    except Exception:
        pass


def build_app_version_payload(force_refresh=False):
    local = load_local_app_meta()
    local_apk_path = find_local_apk_path()
    has_local_apk = local_apk_path is not None
    local_apk_size = os.path.getsize(local_apk_path) if has_local_apk else None
    repo = local.get("releaseRepo") or "pgtoopx/obd2-studio"
    apk_filename = local.get("apkFilename") or "obd2-studio-debug.apk"

    remote = fetch_remote_release_meta(local, force_refresh=force_refresh)
    if remote is None:
        remote = {
            "versionCode": local.get("versionCode"),
            "versionName": local.get("versionName"),
            "commit": local.get("commit"),
            "builtAt": local.get("builtAt") or "",
            "sizeBytes": local_apk_size if local_apk_size is not None else local.get("sizeBytes"),
            "apkFilename": apk_filename,
            "apkUrl": f"https://github.com/{repo}/releases/latest/download/{apk_filename}",
            "source": "local",
        }

    return {
        "ok": True,
        "local": local,
        "remote": remote,
        "hasLocalApk": has_local_apk,
        "localApkSizeBytes": local_apk_size,
        "downloadUrl": "./downloads/obd2-studio-debug.apk",
    }


class StudioHandler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".apk": "application/vnd.android.package-archive",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=STATIC_DIR, **kwargs)

    @property
    def _db(self):
        return getattr(self.server, "studio_db", db)

    @property
    def _bridge(self):
        return getattr(self.server, "studio_bridge", bridge)

    @property
    def _app_logger(self):
        logger = getattr(self.server, "app_logger", None)
        if logger is not None:
            return logger
        br = self._bridge
        if br is not None and getattr(br, "app_logger", None) is not None:
            return br.app_logger
        return app_logger

    @property
    def _catalog_path(self):
        return getattr(self.server, "catalog_path", DEFAULT_CATALOG_PATH)

    def _refresh_catalog(self):
        self._db.export_catalog_json(self._catalog_path)

    def log_message(self, format, *args):
        pass  # Silenciar logs HTTP ruidosos por cada poll

    def end_headers(self):
        # Permitir que la PWA en GitHub Pages (HTTPS) hable con el Bridge local en 127.0.0.1
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key, Mcp-Session-Id")
        self.send_header("Access-Control-Expose-Headers", "Mcp-Session-Id")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        super().end_headers()

    def _get_mcp_server(self):
        return OBDMcpServer(
            db=self._db,
            bridge=self._bridge,
            app_logger=self._app_logger,
            catalog_path=self._catalog_path,
            reference_catalog=getattr(self.server, "reference_catalog", None),
        )

    def _drain_request_body(self, max_drain=65536):
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return True
        try:
            length = int(raw_len)
        except (TypeError, ValueError):
            return False
        if length <= 0:
            return True
        if length > max_drain:
            return False
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(min(remaining, 8192))
            if not chunk:
                return False
            remaining -= len(chunk)
        return True

    def _check_auth(self, parts):
        token = os.environ.get("OBD_API_TOKEN", "").strip()
        if not token:
            return True
        is_mcp = parts == ["mcp"]
        is_api = len(parts) >= 1 and parts[0] == "api"
        auth_all = os.environ.get("OBD_API_AUTH_ALL", "").strip() == "1"
        if not is_mcp and not (auth_all and is_api):
            return True
        auth_header = (self.headers.get("Authorization") or "").strip()
        supplied = ""
        if auth_header.lower().startswith("bearer "):
            supplied = auth_header[7:].strip()
        if not supplied:
            supplied = (self.headers.get("X-API-Key") or "").strip()
        if supplied and hmac.compare_digest(
            supplied.encode("utf-8", errors="surrogateescape"),
            token.encode("utf-8", errors="surrogateescape"),
        ):
            return True
        drained = self._drain_request_body()
        if not drained:
            self.close_connection = True
        try:
            body = json.dumps({"ok": False, "error": "Unauthorized"}).encode("utf-8")
            self.send_response(401)
            if not drained:
                self.send_header("Connection", "close")
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("WWW-Authenticate", "Bearer")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            pass
        return False

    def _send_empty(self, status=202):
        try:
            self.send_response(status)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", "0")
            self.end_headers()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            pass

    def do_OPTIONS(self):
        self.send_response(204)
        self.end_headers()

    def _send_json(self, payload, status=200):
        try:
            body = json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            pass

    def _send_text(self, text, content_type="text/csv; charset=utf-8", status=200, filename=None):
        try:
            body = text.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Cache-Control", "no-store")
            if filename:
                self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            pass

    def _send_apk_download(self):
        apk_path = find_local_apk_path()
        if apk_path:
            try:
                size = os.path.getsize(apk_path)
                self.send_response(200)
                self.send_header("Content-Type", "application/vnd.android.package-archive")
                self.send_header("Content-Disposition", 'attachment; filename="obd2-studio-debug.apk"')
                self.send_header("Content-Length", str(size))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                with open(apk_path, "rb") as f:
                    shutil.copyfileobj(f, self.wfile, length=65536)
            except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
                pass
            return

        local = load_local_app_meta()
        repo = local.get("releaseRepo") or "pgtoopx/obd2-studio"
        apk_filename = local.get("apkFilename") or "obd2-studio-debug.apk"
        target_url = f"https://github.com/{repo}/releases/latest/download/{apk_filename}"
        try:
            self.send_response(302)
            self.send_header("Location", target_url)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", "0")
            self.end_headers()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            pass

    def _read_json(self, allow_list=False):
        raw_len = self.headers.get("Content-Length", "0")
        try:
            length = int(raw_len)
        except (TypeError, ValueError) as exc:
            raise _BadRequestError("Content-Length inválido") from exc
        if length < 0:
            raise _BadRequestError("Content-Length inválido")
        if length > MAX_JSON_BODY_BYTES:
            raise _PayloadTooLargeError(f"Payload excede el límite de {MAX_JSON_BODY_BYTES} bytes")
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise _BadRequestError("JSON inválido") from exc
        if not isinstance(data, dict) and not (allow_list and isinstance(data, list)):
            raise _BadRequestError("El cuerpo JSON debe ser un objeto")
        return data

    def _dispatch_safe(self, fn):
        try:
            return fn()
        except Exception as exc:
            self._app_logger.error(
                "http",
                "unhandled_error",
                f"Error inesperado en {self.command} {self.path}: {exc}",
                data={"method": self.command, "path": self.path, "error_type": type(exc).__name__},
            )
            return self._send_json({"ok": False, "error": "Error interno del servidor"}, 500)

    def do_GET(self):
        return self._dispatch_safe(self._handle_get)

    def _handle_get(self):
        parsed_url = urlparse(self.path)
        path = parsed_url.path
        qs = parse_qs(parsed_url.query)
        parts = [unquote(p) for p in path.strip("/").split("/") if p]

        if not self._check_auth(parts):
            return

        if parts == ["mcp"]:
            return self._send_json({
                **SERVER_INFO,
                "transport": "streamable-http",
                "protocolVersions": list(SUPPORTED_PROTOCOL_VERSIONS),
                "auth_required": bool(os.environ.get("OBD_API_TOKEN", "").strip()),
            })

        if path == "/api/openapi.json":
            return self._send_json(build_openapi_spec())

        if path == "/api/ai/capabilities":
            return self._send_json(
                build_ai_capabilities(
                    auth_required=bool(os.environ.get("OBD_API_TOKEN", "").strip()),
                    auth_all=os.environ.get("OBD_API_AUTH_ALL", "").strip() == "1",
                )
            )

        if path == "/" or path == "/index.html":
            self.path = "/index.html"
            return super().do_GET()

        if path in ("/downloads/obd2-studio-debug.apk", "/downloads/obd2-studio.apk"):
            return self._send_apk_download()

        if path == "/api/app-version":
            refresh_vals = qs.get("refresh", [])
            force_refresh = any(str(v).lower() in ("1", "true", "yes") for v in refresh_vals)
            return self._send_json(build_app_version_payload(force_refresh=force_refresh))

        if path == "/api/status":
            return self._send_json({
                "bridge_type": "studio_server",
                "sqlite": True,
                "obd": self._bridge.get_status(),
                "wifi": get_wifi_status(),
                "active_vehicle": self._db.get_active_vehicle_slug(),
            })

        if path == "/api/wifi":
            return self._send_json(get_wifi_status())

        if path == "/api/pids":
            profile = self._db.resolve_vehicle_profile(self._bridge.vehicle_slug)
            sig_by_key = {s["signal_key"]: s for s in (profile or {}).get("signals", [])}
            sensors = []
            seen = set()
            for s in SENSOR_CATALOG:
                seen.add(s["id"])
                sensors.append({
                    "id": s["id"],
                    "pid": s["pid"],
                    "name": s["name"],
                    "short": s["short"],
                    "unit": s["unit"],
                    "category": s["category"],
                    "min": s.get("min", 0),
                    "max": s.get("max", 100),
                    "warn_low": s.get("warn_low"),
                    "crit_low": s.get("crit_low"),
                    "warn_high": s.get("warn_high"),
                    "crit_high": s.get("crit_high"),
                    "description": s["description"],
                    "supported": s["id"] in self._bridge.supported_ids,
                    "validation_status": sig_by_key.get(s["id"], {}).get("validation_status", "verified"),
                })
            for s in (profile or {}).get("signals", []):
                if s["signal_key"] not in seen:
                    sensors.append({
                        "id": s["signal_key"],
                        "pid": s["command"],
                        "name": s["name"],
                        "short": s["short_name"],
                        "unit": s.get("unit", ""),
                        "category": s.get("category", "general"),
                        "min": s.get("min_val", 0),
                        "max": s.get("max_val", 100),
                        "warn_low": s.get("warn_low"),
                        "crit_low": s.get("crit_low"),
                        "warn_high": s.get("warn_high"),
                        "crit_high": s.get("crit_high"),
                        "description": s.get("description", ""),
                        "supported": s["signal_key"] in self._bridge.supported_ids,
                        "validation_status": s.get("validation_status", "unverified"),
                        "access_mode": s.get("access_mode", "read_only"),
                        "source": s.get("source", "user"),
                    })
            return self._send_json({
                "categories": CATEGORIES,
                "sensors": sensors,
                "supported_ids": self._bridge.supported_ids,
                "vehicle_slug": self._bridge.vehicle_slug,
            })

        if path == "/api/telemetry":
            return self._send_json(self._bridge.get_telemetry_snapshot())

        if path == "/api/scan-all":
            ok, data = self._bridge.scan_all_sensors()
            return self._send_json({"ok": ok, "data": data})

        if path == "/api/dtcs":
            return self._send_json(self._bridge.read_dtcs_and_freeze_frame())

        if path == "/api/scanner/readiness":
            res = self._bridge.read_readiness(
                include_mode06=qs.get("include_mode06", ["1"])[0] not in ("0", "false", "False"),
                include_mode09=qs.get("include_mode09", ["1"])[0] not in ("0", "false", "False"),
                vehicle_slug=qs.get("vehicle_slug", [None])[0],
            )
            return self._send_json(res, status=200 if res.get("ok") else 400)

        if path == "/api/views":
            return self._send_json({"views": load_views(self._db, self._bridge.vehicle_slug)})

        if path == "/api/monitor/status":
            try:
                since = _parse_int_param(qs.get("since", ["0"])[0], 0, min_val=0, max_val=10_000_000, name="since")
                limit = _parse_int_param(qs.get("limit", ["200"])[0], 200, min_val=1, max_val=2000, name="limit")
            except _BadRequestError as exc:
                return self._send_json({"ok": False, "error": str(exc)}, 400)
            return self._send_json(self._bridge.get_bus_monitor_status(since=since, limit=limit))

        if path == "/api/uds/status":
            return self._send_json(self._bridge.get_uds_status())

        if path == "/api/adapters/wican-status":
            target_url = qs.get("url", ["http://192.168.80.1"])[0]
            return self._send_json(self._bridge.get_wican_status(base_url=target_url))

        # --- Rutas Catálogo de Referencia Offline ---
        if path == "/api/reference/makes":
            ref = getattr(self.server, "reference_catalog", None) or OfflineVehicleCatalog()
            return self._send_json({"ok": True, "makes": ref.list_makes()})

        if path == "/api/reference/models":
            ref = getattr(self.server, "reference_catalog", None) or OfflineVehicleCatalog()
            make = qs.get("make", [""])[0]
            return self._send_json({"ok": True, "make": make, "models": ref.list_models(make)})

        if path == "/api/reference/engines":
            ref = getattr(self.server, "reference_catalog", None) or OfflineVehicleCatalog()
            make = qs.get("make", [""])[0]
            model = qs.get("model", [""])[0]
            year_raw = qs.get("year", [""])[0].strip()
            year = int(year_raw) if year_raw.isdigit() else None
            return self._send_json({
                "ok": True,
                "make": make,
                "model": model,
                "year": year,
                "engines": ref.list_engines(make, model, year=year),
            })

        # --- Rutas Multi-Vehículo ---
        if path == "/api/vehicles":
            return self._send_json({
                "ok": True,
                "active_slug": self._db.get_active_vehicle_slug(),
                "vehicles": self._db.list_vehicles(),
            })

        if len(parts) >= 3 and parts[0] == "api" and parts[1] == "vehicles":
            slug = parts[2]
            profile = self._db.resolve_vehicle_profile(slug)
            if not profile:
                return self._send_json({"ok": False, "error": f"Vehículo '{slug}' no encontrado"}, 404)
            if len(parts) == 3:
                return self._send_json({"ok": True, "vehicle": profile})
            sub = parts[3]
            if len(parts) == 4 and sub == "modules":
                return self._send_json({"ok": True, "modules": profile["modules"]})
            if len(parts) == 4 and sub == "signals":
                return self._send_json({"ok": True, "signals": profile["signals"]})
            if len(parts) == 4 and sub == "functions":
                return self._send_json({"ok": True, "functions": profile["functions"]})
            if len(parts) == 4 and sub == "configs":
                return self._send_json({"ok": True, "configs": profile["configs"], "items": profile["configs_meta"]})
            if len(parts) == 4 and sub == "export-dbc":
                dbc_text = export_dbc(profile.get("signals", []), vehicle_meta=profile)
                fmt = str(qs.get("format", [""])[0] or "").strip().lower()
                if fmt == "json":
                    return self._send_json({"ok": True, "vehicle_slug": slug, "dbc_text": dbc_text})
                safe_slug = re.sub(r"[^A-Za-z0-9_-]+", "_", slug).strip("_") or "vehicle"
                return self._send_text(
                    dbc_text,
                    content_type="text/plain; charset=utf-8",
                    filename=f"{safe_slug}.dbc",
                )

        # --- Rutas Conexiones ---
        if path == "/api/connections":
            return self._send_json({"ok": True, "connections": self._db.list_connections()})

        if path == "/api/app-logs":
            try:
                limit = _parse_int_param(qs.get("limit", ["500"])[0], 500, min_val=1, max_val=4000, name="limit")
            except _BadRequestError as exc:
                return self._send_json({"ok": False, "error": str(exc)}, 400)
            level = qs.get("level", [None])[0]
            scope = qs.get("scope", [None])[0]
            source = str(qs.get("source", [""])[0] or "").strip().lower()
            if source == "sqlite":
                standalone_only = qs.get("standalone", ["0"])[0] in ("1", "true", "True")
                logs = self._db.list_app_logs(limit=limit, level=level, scope=scope, standalone_only=standalone_only)
                return self._send_json({"ok": True, "source": "sqlite", "logs": logs})
            logs = self._app_logger.list_logs(limit=limit, level=level, scope=scope)
            return self._send_json({"ok": True, "logs": logs})

        # --- Rutas Sesiones y Logs ---
        if path == "/api/sessions":
            try:
                limit = _parse_int_param(qs.get("limit", ["50"])[0], 50, min_val=1, max_val=500, name="limit")
            except _BadRequestError as exc:
                return self._send_json({"ok": False, "error": str(exc)}, 400)
            return self._send_json({"ok": True, "sessions": self._db.list_sessions(limit=limit)})

        if len(parts) >= 3 and parts[0] == "api" and parts[1] == "sessions":
            try:
                sid = int(parts[2])
            except ValueError:
                return self._send_json({"ok": False, "error": "ID de sesión inválido"}, 400)
            session = self._db.get_session(sid)
            if not session:
                return self._send_json({"ok": False, "error": "Sesión no encontrada"}, 404)
            if len(parts) == 3:
                return self._send_json({"ok": True, "session": session})
            if len(parts) == 4 and parts[3] == "raw":
                try:
                    limit = _parse_int_param(qs.get("limit", ["500"])[0], 500, min_val=1, max_val=10000, name="limit")
                    offset = _parse_int_param(qs.get("offset", ["0"])[0], 0, min_val=0, name="offset")
                except _BadRequestError as exc:
                    return self._send_json({"ok": False, "error": str(exc)}, 400)
                logs = self._db.get_session_raw_logs(sid, limit=limit, offset=offset)
                return self._send_json({"ok": True, "session_id": sid, "logs": logs})
            if len(parts) == 4 and parts[3] == "samples":
                try:
                    limit = _parse_int_param(qs.get("limit", ["5000"])[0], 5000, min_val=1, max_val=50000, name="limit")
                    offset = _parse_int_param(qs.get("offset", ["0"])[0], 0, min_val=0, name="offset")
                except _BadRequestError as exc:
                    return self._send_json({"ok": False, "error": str(exc)}, 400)
                samples = self._db.get_session_samples(sid, limit=limit, offset=offset)
                return self._send_json({"ok": True, "session_id": sid, "samples": samples})
            if len(parts) == 4 and parts[3] == "app-logs":
                try:
                    limit = _parse_int_param(qs.get("limit", ["1000"])[0], 1000, min_val=1, max_val=10000, name="limit")
                except _BadRequestError as exc:
                    return self._send_json({"ok": False, "error": str(exc)}, 400)
                level = qs.get("level", [None])[0]
                scope = qs.get("scope", [None])[0]
                logs = self._db.get_session_app_logs(sid, limit=limit, level=level, scope=scope)
                return self._send_json({"ok": True, "session_id": sid, "logs": logs})
            if len(parts) == 4 and parts[3] == "analyze":
                try:
                    max_entries = _parse_int_param(qs.get("max_entries", ["200"])[0], 200, min_val=1, max_val=2000, name="max_entries")
                except _BadRequestError as exc:
                    return self._send_json({"ok": False, "error": str(exc)}, 400)
                include_entries = qs.get("include_entries", ["0"])[0] in ("1", "true", "True")
                vehicle_slug = qs.get("vehicle_slug", [None])[0]
                res = analyze_session(
                    self._db,
                    sid,
                    vehicle_slug=vehicle_slug,
                    include_entries=include_entries,
                    max_entries=max_entries,
                    persist_decode=False,
                )
                return self._send_json(res, status=200 if res.get("ok") else 404)
            if len(parts) == 4 and parts[3] == "export":
                fmt = qs.get("format", ["json"])[0].lower()
                if fmt == "app_jsonl":
                    app_logs = self._db.get_session_app_logs(sid, limit=50000)
                    lines = [json.dumps(row, ensure_ascii=False, default=str) for row in app_logs]
                    body = ("\n".join(lines) + "\n") if lines else ""
                    return self._send_text(
                        body,
                        content_type="application/x-ndjson; charset=utf-8",
                        filename=f"obd2_app_logs_{sid}.jsonl",
                    )
                raw_logs = self._db.get_session_raw_logs(sid, limit=10000)
                samples = self._db.get_session_samples(sid, limit=50000)
                if fmt == "jsonl":
                    lines = [json.dumps(row, ensure_ascii=False, default=str) for row in raw_logs]
                    body = ("\n".join(lines) + "\n") if lines else ""
                    return self._send_text(
                        body,
                        content_type="application/x-ndjson; charset=utf-8",
                        filename=f"obd2_session_{sid}.jsonl",
                    )
                if fmt == "csv":
                    buf = io.StringIO()
                    writer = csv.writer(buf)
                    writer.writerow(["iso_time", "signal_key", "value_num", "value_text", "unit", "raw_hex"])
                    for smp in samples:
                        writer.writerow([
                            smp["iso_time"],
                            smp["signal_key"],
                            smp["value_num"],
                            smp["value_text"],
                            smp["unit"],
                            smp["raw_hex"],
                        ])
                    return self._send_text(buf.getvalue(), filename=f"session_{sid}.csv")
                return self._send_json({
                    "ok": True,
                    "session": session,
                    "raw_logs": raw_logs,
                    "telemetry_samples": samples,
                })

        return super().do_GET()

    def do_POST(self):
        return self._dispatch_safe(self._handle_post)

    def _handle_post(self):
        path = urlparse(self.path).path
        parts = [unquote(p) for p in path.strip("/").split("/") if p]
        if not self._check_auth(parts):
            return
        if parts == ["mcp"]:
            try:
                body = self._read_json(allow_list=True)
            except _PayloadTooLargeError as exc:
                self.close_connection = True
                return self._send_json({"ok": False, "error": str(exc)}, 413)
            except Exception as exc:
                return self._send_json(
                    {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": str(exc) or "Parse error"}},
                    400,
                )
            resp = self._get_mcp_server().handle_jsonrpc(body)
            if resp is None:
                return self._send_empty(202)
            return self._send_json(resp, 200)
        try:
            body = self._read_json()
        except _PayloadTooLargeError as exc:
            self.close_connection = True
            return self._send_json({"ok": False, "error": str(exc)}, 413)
        except Exception as exc:
            return self._send_json({"ok": False, "error": str(exc) or "JSON inválido"}, 400)

        if path == "/api/analyze/raw":
            try:
                max_entries = _parse_int_param(body.get("max_entries", 200), 200, min_val=1, max_val=2000, name="max_entries")
            except _BadRequestError as exc:
                return self._send_json({"ok": False, "error": str(exc)}, 400)
            res = analyze_raw(
                body.get("content", ""),
                input_format=body.get("format", "auto"),
                db=self._db,
                vehicle_slug=body.get("vehicle_slug"),
                command=body.get("command"),
                include_entries=bool(body.get("include_entries", False)),
                max_entries=max_entries,
                persist_session=bool(body.get("persist_session", False)),
                filename=body.get("filename"),
                vin=body.get("vin"),
            )
            return self._send_json(res, status=200 if res.get("ok") else 400)

        if path == "/api/wifi/connect":
            ssid = str(body.get("ssid", "V-LINK") or "").strip()
            if not ssid or len(ssid) > 64 or ssid.startswith("-") or any(c in ssid for c in ("\r", "\n", "\0")):
                return self._send_json({"ok": False, "error": "SSID inválido"}, 400)
            ok, msg = connect_wifi_ssid(ssid)
            return self._send_json({"ok": ok, "message": msg, "wifi": get_wifi_status()})

        if path == "/api/connect":
            mode = str(body.get("mode", "live") or "live").strip().lower()
            try:
                if mode in ("live", "relay", "slcan"):
                    ip, port = _validate_connect_target(
                        body.get("ip", "192.168.0.10"), body.get("port", 35000)
                    )
                else:
                    ip = str(body.get("ip", "192.168.0.10"))
                    port = _parse_int_param(body.get("port", 35000), 35000, min_val=1, max_val=65535, name="port")
                can_baud = _parse_int_param(body.get("can_baud", 500), 500, min_val=10, max_val=2000, name="can_baud")
            except _BadRequestError as exc:
                return self._send_json({"ok": False, "error": str(exc)}, 400)
            vehicle_slug = body.get("vehicle_slug")
            connection_id = body.get("connection_id")
            replay_session_id = body.get("replay_session_id")
            replay_readonly = bool(body.get("replay_readonly", True))
            listen_only = bool(body.get("listen_only", False))
            ok, msg = self._bridge.connect(
                ip=ip,
                port=port,
                mode=mode,
                vehicle_slug=vehicle_slug,
                connection_id=connection_id,
                replay_session_id=replay_session_id,
                replay_readonly=replay_readonly,
                can_baud=can_baud,
                listen_only=listen_only,
            )
            return self._send_json({"ok": ok, "message": msg, "obd": self._bridge.get_status()})

        if path == "/api/disconnect":
            self._bridge.disconnect()
            return self._send_json({"ok": True, "obd": self._bridge.get_status()})

        if path == "/api/watch":
            ids = body.get("ids", [])
            self._bridge.set_watch_ids(ids)
            return self._send_json({"ok": True, "watch_ids": self._bridge.watch_ids})

        if path == "/api/dtcs/clear":
            force = bool(body.get("force", False))
            return self._send_json(self._bridge.clear_dtcs(force=force))

        if path == "/api/views":
            views = body.get("views")
            if not isinstance(views, list):
                return self._send_json({"ok": False, "error": "views debe ser una lista"}, 400)
            for item in views:
                if not isinstance(item, dict):
                    return self._send_json({"ok": False, "error": "Cada vista debe ser un objeto"}, 400)
                icon = item.get("icon")
                if icon is not None:
                    if not isinstance(icon, str) or len(icon) > 16 or any(ch in icon for ch in ("<", ">", '"', "'", "&")):
                        return self._send_json({"ok": False, "error": "icon inválido en vista personalizada"}, 400)
            save_views(views, self._db, self._bridge.vehicle_slug, self._catalog_path)
            return self._send_json({"ok": True, "views": views})

        if path == "/api/log/start":
            p = self._bridge.start_log()
            return self._send_json({"ok": True, "file": os.path.basename(p)})

        if path == "/api/log/stop":
            p = self._bridge.stop_log()
            return self._send_json({"ok": True, "file": os.path.basename(p) if p else None})

        if path == "/api/monitor/start":
            filter_ids = body.get("filter_ids")
            use_stm = bool(body.get("use_stm", True))
            can_baud_raw = body.get("can_baud")
            can_baud = None
            if can_baud_raw is not None:
                try:
                    can_baud = _parse_int_param(can_baud_raw, 500, min_val=10, max_val=2000, name="can_baud")
                except _BadRequestError as exc:
                    return self._send_json({"ok": False, "error": str(exc)}, 400)
            res = self._bridge.start_bus_monitor(filter_ids=filter_ids, use_stm=use_stm, can_baud=can_baud)
            return self._send_json(res, status=200 if res.get("ok") else 400)

        if path == "/api/monitor/stop":
            return self._send_json(self._bridge.stop_bus_monitor())

        if path == "/api/raw":
            cmd = str(body.get("cmd", "") or "")
            try:
                delay = _parse_float_param(body.get("delay", 0.08), 0.08, min_val=0.0, max_val=5.0, name="delay")
            except _BadRequestError as exc:
                return self._send_json({"ok": False, "error": str(exc)}, 400)
            res = self._bridge.send_raw(cmd, delay=delay, confirm=(body.get("confirm") is True))
            return self._send_json(res, status=409 if res.get("blocked") else 200)

        if path == "/api/batch":
            cmds = body.get("cmds", [])
            if not isinstance(cmds, list):
                return self._send_json({"ok": False, "error": "cmds debe ser una lista"}, 400)
            try:
                delay = _parse_float_param(body.get("delay", 0.06), 0.06, min_val=0.0, max_val=5.0, name="delay")
            except _BadRequestError as exc:
                return self._send_json({"ok": False, "error": str(exc)}, 400)
            watch_ids = body.get("watch_ids")
            module_code = body.get("module_code")
            res = self._bridge.send_batch(
                cmds,
                delay=delay,
                watch_ids=watch_ids,
                module_code=module_code,
                confirm=(body.get("confirm") is True),
            )
            return self._send_json(res, status=409 if res.get("blocked") else 200)

        # --- Scanner UDS / Multi-Módulo ---
        if path == "/api/scanner/discover-ecus":
            try:
                timeout_ms = _parse_int_param(
                    body.get("timeout_ms", 400), 400, min_val=50, max_val=5000, name="timeout_ms"
                )
            except _BadRequestError as exc:
                return self._send_json({"ok": False, "error": str(exc)}, 400)
            scan_mode = str(body.get("scan_mode") or "powertrain_11bit")
            bus_protocol = body.get("bus_protocol")
            res = self._bridge.discover_ecus(
                scan_mode=scan_mode,
                bus_protocol=bus_protocol,
                timeout_ms=timeout_ms,
            )
            if res.get("ok") and res.get("persisted_modules"):
                self._refresh_catalog()
            return self._send_json(res)

        if path == "/api/scanner/exec":
            res = self._bridge.exec_function(
                function_code=body.get("function_code"),
                commands=body.get("commands"),
                module_code=body.get("module_code"),
                vehicle_slug=body.get("vehicle_slug"),
            )
            status = 200 if res.get("ok") else 400
            return self._send_json(res, status=status)

        if path == "/api/scanner/readiness":
            res = self._bridge.read_readiness(
                include_mode06=bool(body.get("include_mode06", True)),
                include_mode09=bool(body.get("include_mode09", True)),
                vehicle_slug=body.get("vehicle_slug"),
            )
            status = 200 if res.get("ok") else 400
            return self._send_json(res, status=status)

        if path == "/api/scanner/auto-detect":
            apply_profile = bool(body.get("apply_profile", True))
            res = self._bridge.auto_detect_vehicle(apply_profile=apply_profile)
            if res.get("ok") and res.get("applied"):
                self._refresh_catalog()
            status = 200 if res.get("ok") else 400
            return self._send_json(res, status=status)

        # --- Phase 1: Passive CAN Window Diff ---
        if path == "/api/can/diff":
            wa = body.get("window_a")
            wb = body.get("window_b")
            def _is_num(x):
                return isinstance(x, (int, float)) and not isinstance(x, bool)
            if not (isinstance(wa, (list, tuple)) and len(wa) == 2 and all(_is_num(v) for v in wa)
                    and isinstance(wb, (list, tuple)) and len(wb) == 2 and all(_is_num(v) for v in wb)):
                return self._send_json({"ok": False, "error": "'window_a' and 'window_b' must be numeric [start, end] pairs"}, 400)
            try:
                min_chg = _parse_float_param(body.get("min_change_ratio", 0.5), 0.5, min_val=0.05, max_val=1.0, name="min_change_ratio")
                if body.get("session_id") is not None:
                    sid = _parse_int_param(body.get("session_id"), 0, min_val=1, name="session_id")
                    res = diff_session_windows(
                        self._db,
                        sid,
                        window_a=(wa[0], wa[1]),
                        window_b=(wb[0], wb[1]),
                        min_change_ratio=min_chg,
                        ignore_counters=bool(body.get("ignore_counters", True)),
                        ignore_checksums=bool(body.get("ignore_checksums", True)),
                    )
                else:
                    entries = body.get("entries")
                    if entries is None:
                        entries = body.get("content", "")
                    if not isinstance(entries, (list, str)):
                        return self._send_json({"ok": False, "error": "'entries' must be a list or raw text string"}, 400)
                    res = diff_can_windows(
                        entries,
                        window_a=(wa[0], wa[1]),
                        window_b=(wb[0], wb[1]),
                        min_change_ratio=min_chg,
                        ignore_counters=bool(body.get("ignore_counters", True)),
                        ignore_checksums=bool(body.get("ignore_checksums", True)),
                    )
            except (ValueError, TypeError, _BadRequestError) as exc:
                return self._send_json({"ok": False, "error": str(exc)}, 400)
            return self._send_json(res, status=200 if res.get("ok") else 400)

        # --- Phase 2: Safe UDS Bidirectional Endpoints ---
        if path == "/api/uds/session":
            action = str(body.get("action") or "open").strip().lower()
            if action == "close":
                res = self._bridge.uds_session_close()
            else:
                res = self._bridge.uds_session_open(
                    module_code=body.get("module_code"),
                    session_type=body.get("session_type", "03"),
                    keepalive=bool(body.get("keepalive", True)),
                    vehicle_slug=body.get("vehicle_slug"),
                )
            return self._send_json(res, status=200 if res.get("ok") else 400)

        if path == "/api/uds/io-control":
            res = self._bridge.uds_io_control(
                did=body.get("did"),
                control_param=body.get("control_param", "return_control"),
                option_bytes=body.get("option_bytes"),
                module_code=body.get("module_code"),
                preconditions=body.get("preconditions"),
                force=bool(body.get("force", False)),
                vehicle_slug=body.get("vehicle_slug"),
            )
            return self._send_json(res, status=200 if res.get("ok") else (409 if res.get("blocked") else 400))

        if path == "/api/uds/routine-control":
            res = self._bridge.uds_routine_control(
                routine_id=body.get("routine_id"),
                subfunction=body.get("subfunction", "results"),
                option_bytes=body.get("option_bytes"),
                module_code=body.get("module_code"),
                preconditions=body.get("preconditions"),
                force=bool(body.get("force", False)),
                vehicle_slug=body.get("vehicle_slug"),
            )
            return self._send_json(res, status=200 if res.get("ok") else (409 if res.get("blocked") else 400))

        if path == "/api/uds/write-did":
            res = self._bridge.uds_write_did(
                did=body.get("did"),
                data_bytes=body.get("data_bytes"),
                module_code=body.get("module_code"),
                preconditions=body.get("preconditions"),
                backup=bool(body.get("backup", True)),
                force=bool(body.get("force", False)),
                vehicle_slug=body.get("vehicle_slug"),
            )
            return self._send_json(res, status=200 if res.get("ok") else (409 if res.get("blocked") else 400))

        if path == "/api/uds/restore-did":
            res = self._bridge.uds_restore_did(
                did=body.get("did"),
                module_code=body.get("module_code"),
                vehicle_slug=body.get("vehicle_slug"),
            )
            return self._send_json(res, status=200 if res.get("ok") else 400)

        if path == "/api/uds/return-all":
            res = self._bridge.uds_return_all_controls()
            return self._send_json(res, status=200 if res.get("ok") else 400)

        if path == "/api/uds/probe":
            ids = body.get("ids")
            if not isinstance(ids, list) or len(ids) > 256:
                return self._send_json({"ok": False, "error": "'ids' must be a list of up to 256 hex IDs"}, 400)
            res = self._bridge.uds_probe_capabilities(
                kind=body.get("kind", "routine"),
                ids=ids,
                module_code=body.get("module_code"),
                vehicle_slug=body.get("vehicle_slug"),
            )
            return self._send_json(res, status=200 if res.get("ok") else 400)

        if path == "/api/sessions/import-jsonl":
            content = body.get("content", "")
            if not isinstance(content, str) or not content.strip():
                self._app_logger.warn("http", "import_jsonl_invalid", "Importación JSONL rechazada: contenido vacío")
                return self._send_json({"ok": False, "error": "El contenido JSONL está vacío"}, 400)
            app_logs_arg = body.get("app_logs")
            if app_logs_arg is not None and not isinstance(app_logs_arg, list):
                self._app_logger.warn("http", "import_jsonl_invalid", "Importación JSONL rechazada: app_logs inválido")
                return self._send_json({"ok": False, "error": "app_logs debe ser una lista"}, 400)
            metadata_arg = body.get("metadata")
            if metadata_arg is not None and not isinstance(metadata_arg, dict):
                self._app_logger.warn("http", "import_jsonl_invalid", "Importación JSONL rechazada: metadata inválida")
                return self._send_json({"ok": False, "error": "metadata debe ser un objeto"}, 400)
            session_id = body.get("session_id")
            if session_id is not None:
                if isinstance(session_id, bool):
                    return self._send_json({"ok": False, "error": "session_id inválido"}, 400)
                try:
                    session_id = int(session_id)
                except (TypeError, ValueError):
                    return self._send_json({"ok": False, "error": "session_id inválido"}, 400)
                if session_id <= 0:
                    return self._send_json({"ok": False, "error": "session_id inválido"}, 400)
            finalize = True if body.get("finalize") is None else bool(body.get("finalize"))
            try:
                res = self._db.import_jsonl_session(
                    content,
                    filename=body.get("filename"),
                    vehicle_slug=body.get("vehicle_slug"),
                    vin=body.get("vin"),
                    session_id=session_id,
                    finalize=finalize,
                    app_logs=app_logs_arg,
                    metadata=metadata_arg,
                    allow_duplicate=bool(body.get("allow_duplicate", False)),
                )
                self._app_logger.info(
                    "http",
                    "import_jsonl_ok",
                    f"Importación JSONL completada para sesión #{res.get('session_id')}",
                    data={
                        "session_id": res.get("session_id"),
                        "imported_count": res.get("imported_count"),
                        "app_log_count": res.get("app_log_count", 0),
                        "deduplicated": bool(res.get("deduplicated", False)),
                    },
                )
                status_code = 200 if (session_id is not None or res.get("deduplicated")) else 201
                return self._send_json(res, status=status_code)
            except LookupError as e:
                self._app_logger.warn("http", "import_jsonl_not_found", str(e))
                return self._send_json({"ok": False, "error": str(e)}, 404)
            except ValueError as e:
                self._app_logger.warn("http", "import_jsonl_error", str(e))
                return self._send_json({"ok": False, "error": str(e)}, 400)
            except Exception as e:
                self._app_logger.error("http", "import_jsonl_exception", str(e))
                return self._send_json({"ok": False, "error": "Error interno del servidor importando sesión JSONL"}, 500)

        if path == "/api/app-logs":
            entries, err_msg = self._parse_app_log_entries(body)
            if err_msg:
                return self._send_json({"ok": False, "error": err_msg}, 400)
            imported = self._db.log_app_events_batch(None, entries)
            return self._send_json({"ok": True, "session_id": None, "imported": imported})

        if len(parts) == 4 and parts[0] == "api" and parts[1] == "sessions" and parts[3] == "app-logs":
            try:
                sid = int(parts[2])
            except ValueError:
                return self._send_json({"ok": False, "error": "ID de sesión inválido"}, 400)
            if not self._db.get_session(sid):
                return self._send_json({"ok": False, "error": "Sesión no encontrada"}, 404)
            entries, err_msg = self._parse_app_log_entries(body)
            if err_msg:
                return self._send_json({"ok": False, "error": err_msg}, 400)
            imported = self._db.log_app_events_batch(sid, entries)
            return self._send_json({"ok": True, "session_id": sid, "imported": imported})

        if len(parts) == 4 and parts[0] == "api" and parts[1] == "sessions" and parts[3] == "samples":
            try:
                sid = int(parts[2])
            except ValueError:
                return self._send_json({"ok": False, "error": "ID de sesión inválido"}, 400)
            if not self._db.get_session(sid):
                return self._send_json({"ok": False, "error": "Sesión no encontrada"}, 404)
            samples = body.get("samples")
            if not isinstance(samples, list) or any(
                not isinstance(item, dict) or not str(item.get("signal_key") or "").strip()
                for item in samples
            ):
                return self._send_json({"ok": False, "error": "'samples' debe ser una lista de objetos con 'signal_key'"}, 400)
            replace = bool(body.get("replace", False))
            imported = self._db.log_telemetry_batch(sid, samples, replace=replace)
            return self._send_json({"ok": True, "session_id": sid, "imported": imported})

        if len(parts) == 4 and parts[0] == "api" and parts[1] == "sessions" and parts[3] == "analyze":
            try:
                sid = int(parts[2])
            except ValueError:
                return self._send_json({"ok": False, "error": "ID de sesión inválido"}, 400)
            try:
                max_entries = _parse_int_param(body.get("max_entries", 200), 200, min_val=1, max_val=2000, name="max_entries")
            except _BadRequestError as exc:
                return self._send_json({"ok": False, "error": str(exc)}, 400)
            res = analyze_session(
                self._db,
                sid,
                vehicle_slug=body.get("vehicle_slug"),
                include_entries=bool(body.get("include_entries", False)),
                max_entries=max_entries,
                persist_decode=bool(body.get("persist_decode", False)),
                force_redecode=bool(body.get("force_redecode", False)),
            )
            status = 200 if res.get("ok") else (404 if "not found" in str(res.get("error", "")).lower() else 400)
            return self._send_json(res, status=status)

        if len(parts) == 4 and parts[0] == "api" and parts[1] == "sessions" and parts[3] == "replay":
            try:
                sid = int(parts[2])
            except ValueError:
                return self._send_json({"ok": False, "error": "ID de sesión inválido"}, 400)
            session = self._db.get_session(sid)
            if not session:
                return self._send_json({"ok": False, "error": "Sesión no encontrada"}, 404)
            replay_readonly = bool(body.get("replay_readonly", True))
            vehicle_slug = body.get("vehicle_slug")
            ok, msg = self._bridge.connect(
                mode="replay",
                vehicle_slug=vehicle_slug,
                replay_session_id=sid,
                replay_readonly=replay_readonly,
            )
            if ok and vehicle_slug:
                self._refresh_catalog()
            return self._send_json({
                "ok": ok,
                "message": msg,
                "session": session,
                "obd": self._bridge.get_status(),
                "raw_count": len(self._bridge._replay_logs),
                "sample_count": len(self._bridge._replay_samples),
            }, status=200 if ok else 400)

        if path == "/api/scanner/ident-sheet":
            res = self._bridge.read_ecu_ident_sheet(
                module_code=body.get("module_code"),
                did_list=body.get("did_list"),
                session_cmd=body.get("session_cmd"),
                vehicle_slug=body.get("vehicle_slug"),
            )
            status = 200 if res.get("ok") else 400
            return self._send_json(res, status=status)

        if path == "/api/scanner/module-dtcs":
            res = self._bridge.read_module_dtcs(
                module_code=body.get("module_code"),
                include_details=bool(body.get("include_details", True)),
                vehicle_slug=body.get("vehicle_slug"),
            )
            status = 200 if res.get("ok") else 400
            return self._send_json(res, status=status)

        if path == "/api/scanner/module-clear-dtcs":
            res = self._bridge.clear_module_dtcs(
                module_code=body.get("module_code"),
                force=bool(body.get("force", False)),
                vehicle_slug=body.get("vehicle_slug"),
            )
            status = 200 if (res.get("ok") or res.get("koeo_warning")) else 400
            return self._send_json(res, status=status)

        if path == "/api/scanner/did-sweep":
            res = self._bridge.sweep_dids(
                module_code=body.get("module_code"),
                start_did=body.get("start_did", "F180"),
                end_did=body.get("end_did", "F19F"),
                delay_ms=body.get("delay_ms", 40),
                max_count=body.get("max_count", 256),
                session_cmd=body.get("session_cmd"),
                save_to_catalog=bool(body.get("save_to_catalog", False)),
                vehicle_slug=body.get("vehicle_slug"),
            )
            saved = res.get("saved_catalog") or {}
            if res.get("ok") and (saved.get("inserted") or saved.get("updated")):
                self._refresh_catalog()
            status = 200 if res.get("ok") else 400
            return self._send_json(res, status=status)

        # --- Test Decode Signal ---
        if path == "/api/signals/test-decode":
            sig_def = body.get("signal")
            if not sig_def and body.get("signal_key"):
                slug = body.get("vehicle_slug") or self._bridge.vehicle_slug
                prof = self._db.resolve_vehicle_profile(slug)
                if prof:
                    sig_def = next(
                        (s for s in prof["signals"] if s["signal_key"] == body["signal_key"]),
                        None,
                    )
            if not sig_def:
                return self._send_json({"ok": False, "error": "Definición de señal requerida"}, 400)

            raw_text = body.get("raw", "")
            data_bytes = body.get("data_bytes")
            parsed = None
            if data_bytes is None and raw_text:
                prefix = body.get("response_prefix") or sig_def.get("response_prefix")
                data_bytes, frame_or_nrc, parsed = extract_response_payload(raw_text, prefix)
                if not data_bytes and isinstance(frame_or_nrc, dict) and frame_or_nrc.get("nrc"):
                    return self._send_json({
                        "ok": False,
                        "error": frame_or_nrc.get("description"),
                        "nrc": frame_or_nrc,
                        "parsed": parsed,
                    })
                if not data_bytes and parsed and parsed["frames"]:
                    # Tomar payload directo si no se especificó prefijo
                    data_bytes = parsed["frames"][0]["payload"]
            val = decode_signal(sig_def, data_bytes, raw_text=raw_text)
            return self._send_json({
                "ok": val is not None,
                "value": val,
                "unit": sig_def.get("unit", ""),
                "data_bytes": data_bytes,
                "parsed": parsed,
            })

        # --- Rutas Multi-Vehículo POST ---
        if path == "/api/vehicles/autofill-vin":
            ref = getattr(self.server, "reference_catalog", None) or OfflineVehicleCatalog()
            vin = body.get("vin", "")
            res = autofill_vehicle_from_vin(vin, catalog=ref)
            target_slug = str(body.get("vehicle_slug") or "").strip()
            if res.get("ok") and body.get("apply") and target_slug:
                if not self._db.get_vehicle(target_slug):
                    return self._send_json({"ok": False, "error": f"Vehículo '{target_slug}' no encontrado"}, 404)
                selection = dict(res.get("vehicle") or {})
                selection["specs"] = res.get("specs") or {}
                applied = OfflineVehicleCatalog.apply_specs_to_vehicle(self._db, target_slug, selection)
                self._refresh_catalog()
                res["applied"] = applied
            return self._send_json(res, 200 if res.get("ok") else 400)

        if path == "/api/vehicles/select":
            slug = body.get("slug", "")
            ok, msg = self._bridge.set_vehicle(slug)
            if ok:
                self._refresh_catalog()
            return self._send_json({"ok": ok, "message": msg, "vehicle_slug": self._bridge.vehicle_slug}, 200 if ok else 404)

        if path == "/api/vehicles":
            try:
                created = self._db.create_vehicle(body)
                self._refresh_catalog()
                return self._send_json({"ok": True, "vehicle": created}, 201)
            except Exception as e:
                return self._send_json({"ok": False, "error": str(e)}, 400)

        if len(parts) >= 4 and parts[0] == "api" and parts[1] == "vehicles":
            slug = parts[2]
            sub = parts[3]
            if not self._db.get_vehicle(slug):
                return self._send_json({"ok": False, "error": f"Vehículo '{slug}' no encontrado"}, 404)

            if sub == "clone":
                new_slug = body.get("new_slug", "").strip()
                if not new_slug:
                    return self._send_json({"ok": False, "error": "'new_slug' es obligatorio"}, 400)
                try:
                    cloned = self._db.clone_vehicle(
                        slug,
                        new_slug,
                        name=body.get("name"),
                        extends_slug=body.get("extends_slug"),
                        copy_items=bool(body.get("copy_items", False)),
                    )
                    self._refresh_catalog()
                    return self._send_json({"ok": True, "vehicle": cloned}, 201)
                except Exception as e:
                    return self._send_json({"ok": False, "error": str(e)}, 400)

            if sub == "modules":
                try:
                    mod = self._db.upsert_module(slug, body)
                    self._refresh_catalog()
                    return self._send_json({"ok": True, "module": mod}, 201)
                except Exception as e:
                    return self._send_json({"ok": False, "error": str(e)}, 400)

            if sub == "signals":
                try:
                    sig = self._db.upsert_signal(slug, body)
                    self._refresh_catalog()
                    return self._send_json({"ok": True, "signal": sig}, 201)
                except Exception as e:
                    return self._send_json({"ok": False, "error": str(e)}, 400)

            if sub == "functions":
                try:
                    fn = self._db.upsert_function(slug, body)
                    self._refresh_catalog()
                    return self._send_json({"ok": True, "function": fn}, 201)
                except Exception as e:
                    return self._send_json({"ok": False, "error": str(e)}, 400)

            if sub == "import-obdb":
                signalset = body.get("signalset", body)
                try:
                    res = import_obdb_signalset(
                        self._db,
                        slug,
                        signalset,
                        base_slug=body.get("base_slug"),
                        vehicle_name=body.get("vehicle_name"),
                    )
                    self._refresh_catalog()
                    return self._send_json({"ok": True, **res}, 201)
                except Exception as e:
                    return self._send_json({"ok": False, "error": str(e)}, 400)

            if sub == "import-dbc":
                dbc_text = body.get("dbc_text")
                if dbc_text is None:
                    dbc_text = body.get("content", body.get("dbc"))
                try:
                    res = import_dbc_signalset(
                        self._db,
                        slug,
                        dbc_text,
                        base_slug=body.get("base_slug"),
                        vehicle_name=body.get("vehicle_name"),
                        module_code=body.get("module_code", "CAN_MON"),
                    )
                    self._refresh_catalog()
                    return self._send_json({"ok": True, **res}, 201)
                except Exception as e:
                    return self._send_json({"ok": False, "error": str(e)}, 400)

            if sub == "generate-codec":
                profile = self._db.resolve_vehicle_profile(slug)
                if not profile:
                    return self._send_json({"ok": False, "error": f"Vehículo '{slug}' no encontrado"}, 404)
                lang = str(body.get("language") or "python").strip().lower()
                try:
                    code = generate_codec_code(
                        profile.get("signals", []),
                        language=lang,
                        integrity_rules=body.get("integrity_rules"),
                    )
                    return self._send_json({"ok": True, "vehicle_slug": slug, "language": lang, "code": code})
                except ValueError as exc:
                    return self._send_json({"ok": False, "error": str(exc)}, 400)

            if sub == "configs":
                key = body.get("config_key")
                if not key:
                    return self._send_json({"ok": False, "error": "'config_key' es obligatorio"}, 400)
                cfg = self._db.upsert_config(slug, key, body.get("value", body.get("config_json")))
                self._refresh_catalog()
                return self._send_json({"ok": True, "config": cfg}, 201)

        # --- Conexiones POST ---
        if path == "/api/connections":
            try:
                conn = self._db.upsert_connection(body)
                return self._send_json({"ok": True, "connection": conn}, 201)
            except Exception as e:
                return self._send_json({"ok": False, "error": str(e)}, 400)

        return self._send_json({"ok": False, "error": "Endpoint no encontrado"}, 404)

    def _parse_app_log_entries(self, body):
        if "logs" in body:
            if not isinstance(body["logs"], list) or any(not isinstance(item, dict) for item in body["logs"]):
                return None, "'logs' debe ser una lista de objetos"
            return body["logs"], None
        if "content" in body:
            raw_content = body.get("content")
            if not isinstance(raw_content, str) or not raw_content.strip():
                return None, "'content' debe ser un string JSONL no vacío"
            entries = []
            for line in raw_content.splitlines():
                ln = line.strip()
                if not ln:
                    continue
                try:
                    parsed_item = json.loads(ln)
                except Exception:
                    return None, "Línea JSONL inválida en 'content'"
                if not isinstance(parsed_item, dict):
                    return None, "Cada línea JSONL debe ser un objeto JSON"
                entries.append(parsed_item)
            if not entries:
                return None, "No se encontraron entradas válidas en 'content'"
            return entries, None
        return None, "Se requiere 'logs' o 'content'"

    def do_PUT(self):
        return self._dispatch_safe(self._handle_put)

    def _handle_put(self):
        path = urlparse(self.path).path
        parts = [unquote(p) for p in path.strip("/").split("/") if p]
        if not self._check_auth(parts):
            return
        try:
            body = self._read_json()
        except _PayloadTooLargeError as exc:
            self.close_connection = True
            return self._send_json({"ok": False, "error": str(exc)}, 413)
        except Exception as exc:
            return self._send_json({"ok": False, "error": str(exc) or "JSON inválido"}, 400)

        try:
            if len(parts) == 3 and parts[0] == "api" and parts[1] == "vehicles":
                updated = self._db.update_vehicle(parts[2], body)
                if not updated:
                    return self._send_json({"ok": False, "error": "Vehículo no encontrado"}, 404)
                self._refresh_catalog()
                return self._send_json({"ok": True, "vehicle": updated})

            if len(parts) == 5 and parts[0] == "api" and parts[1] == "vehicles" and parts[3] == "modules":
                if not self._db.get_vehicle(parts[2]):
                    return self._send_json({"ok": False, "error": f"Vehículo '{parts[2]}' no encontrado"}, 404)
                updated = self._db.update_module(parts[2], parts[4], body)
                if not updated:
                    return self._send_json({"ok": False, "error": "Módulo no encontrado"}, 404)
                self._refresh_catalog()
                return self._send_json({"ok": True, "module": updated})

            if len(parts) == 5 and parts[0] == "api" and parts[1] == "vehicles" and parts[3] == "signals":
                if not self._db.get_vehicle(parts[2]):
                    return self._send_json({"ok": False, "error": f"Vehículo '{parts[2]}' no encontrado"}, 404)
                updated = self._db.update_signal(parts[2], parts[4], body)
                if not updated:
                    return self._send_json({"ok": False, "error": "Señal no encontrada"}, 404)
                self._refresh_catalog()
                return self._send_json({"ok": True, "signal": updated})

            if len(parts) == 5 and parts[0] == "api" and parts[1] == "vehicles" and parts[3] == "functions":
                slug, code = parts[2], parts[4]
                if not self._db.get_vehicle(slug):
                    return self._send_json({"ok": False, "error": f"Vehículo '{slug}' no encontrado"}, 404)
                profile = self._db.resolve_vehicle_profile(slug)
                existing_fn = next(
                    (f for f in (profile or {}).get("functions", []) if f.get("code") == code),
                    None,
                )
                merged_fn = {**(existing_fn or {}), **body, "code": code}
                fn = self._db.upsert_function(slug, merged_fn)
                self._refresh_catalog()
                return self._send_json({"ok": True, "function": fn})

            if len(parts) == 5 and parts[0] == "api" and parts[1] == "vehicles" and parts[3] == "configs":
                slug, key = parts[2], parts[4]
                if not self._db.get_vehicle(slug):
                    return self._send_json({"ok": False, "error": f"Vehículo '{slug}' no encontrado"}, 404)
                val = body.get("value", body)
                cfg = self._db.upsert_config(slug, key, val)
                self._refresh_catalog()
                return self._send_json({"ok": True, "config": cfg})

            if len(parts) == 3 and parts[0] == "api" and parts[1] == "connections":
                try:
                    conn_id = int(parts[2])
                except ValueError:
                    return self._send_json({"ok": False, "error": "ID de conexión inválido"}, 400)
                updated = self._db.upsert_connection({**body, "id": conn_id})
                if not updated:
                    return self._send_json({"ok": False, "error": "Conexión no encontrada"}, 404)
                return self._send_json({"ok": True, "connection": updated})

            if len(parts) == 3 and parts[0] == "api" and parts[1] == "sessions":
                try:
                    sid = int(parts[2])
                except ValueError:
                    return self._send_json({"ok": False, "error": "ID de sesión inválido"}, 400)
                updated = self._db.update_session(sid, body)
                if not updated:
                    return self._send_json({"ok": False, "error": "Sesión no encontrada"}, 404)
                return self._send_json({"ok": True, "session": updated})
        except ValueError as e:
            return self._send_json({"ok": False, "error": str(e)}, 400)
        except Exception as e:
            return self._send_json({"ok": False, "error": str(e)}, 400)

        return self._send_json({"ok": False, "error": "Endpoint no encontrado"}, 404)

    def do_DELETE(self):
        return self._dispatch_safe(self._handle_delete)

    def _handle_delete(self):
        path = urlparse(self.path).path
        parts = [unquote(p) for p in path.strip("/").split("/") if p]
        if not self._check_auth(parts):
            return

        if len(parts) == 3 and parts[0] == "api" and parts[1] == "vehicles":
            ok, msg = self._db.delete_vehicle(parts[2])
            active_slug = self._db.get_active_vehicle_slug()
            if ok:
                if self._bridge.vehicle_slug == parts[2]:
                    self._bridge.set_vehicle(active_slug)
                self._refresh_catalog()
                return self._send_json({"ok": True, "message": msg, "active_slug": active_slug}, 200)
            return self._send_json({"ok": False, "error": msg, "message": msg}, 400)

        if len(parts) == 5 and parts[0] == "api" and parts[1] == "vehicles" and parts[3] == "modules":
            slug, code = parts[2], parts[4]
            if not self._db.get_vehicle(slug):
                return self._send_json({"ok": False, "error": f"Vehículo '{slug}' no encontrado"}, 404)
            ok = self._db.delete_module(slug, code)
            if ok:
                self._refresh_catalog()
                return self._send_json({"ok": True}, 200)
            profile = self._db.resolve_vehicle_profile(slug)
            inherited = next(
                (m for m in (profile or {}).get("modules", []) if str(m.get("code", "")).upper() == code.upper()),
                None,
            )
            if inherited and inherited.get("inherited_from") and inherited.get("inherited_from") != slug:
                return self._send_json(
                    {
                        "ok": False,
                        "error": f"El módulo '{code.upper()}' es heredado de '{inherited['inherited_from']}' y no pertenece directamente a '{slug}'.",
                    },
                    400,
                )
            return self._send_json({"ok": False, "error": f"Módulo '{code}' no encontrado"}, 404)

        if len(parts) == 5 and parts[0] == "api" and parts[1] == "vehicles" and parts[3] == "signals":
            slug, ref = parts[2], parts[4]
            if not self._db.get_vehicle(slug):
                return self._send_json({"ok": False, "error": f"Vehículo '{slug}' no encontrado"}, 404)
            ok = self._db.delete_signal(slug, ref)
            if ok:
                self._refresh_catalog()
                return self._send_json({"ok": True}, 200)
            profile = self._db.resolve_vehicle_profile(slug)
            inherited = next(
                (
                    s
                    for s in (profile or {}).get("signals", [])
                    if s.get("signal_key") == ref or (ref.isdigit() and str(s.get("id")) == ref)
                ),
                None,
            )
            if inherited and inherited.get("inherited_from") and inherited.get("inherited_from") != slug:
                return self._send_json(
                    {
                        "ok": False,
                        "error": f"La señal '{inherited.get('signal_key')}' es heredada de '{inherited['inherited_from']}' y no pertenece directamente a '{slug}'.",
                    },
                    400,
                )
            return self._send_json({"ok": False, "error": f"Señal '{ref}' no encontrada"}, 404)

        if len(parts) == 5 and parts[0] == "api" and parts[1] == "vehicles" and parts[3] == "functions":
            slug, code = parts[2], parts[4]
            if not self._db.get_vehicle(slug):
                return self._send_json({"ok": False, "error": f"Vehículo '{slug}' no encontrado"}, 404)
            ok = self._db.delete_function(slug, code)
            if ok:
                self._refresh_catalog()
                return self._send_json({"ok": True}, 200)
            profile = self._db.resolve_vehicle_profile(slug)
            inherited = next(
                (f for f in (profile or {}).get("functions", []) if f.get("code") == code),
                None,
            )
            if inherited and inherited.get("inherited_from") and inherited.get("inherited_from") != slug:
                return self._send_json(
                    {
                        "ok": False,
                        "error": f"La función '{code}' es heredada de '{inherited['inherited_from']}' y no pertenece directamente a '{slug}'.",
                    },
                    400,
                )
            return self._send_json({"ok": False, "error": f"Función '{code}' no encontrada"}, 404)

        if len(parts) == 5 and parts[0] == "api" and parts[1] == "vehicles" and parts[3] == "configs":
            slug, key = parts[2], parts[4]
            if not self._db.get_vehicle(slug):
                return self._send_json({"ok": False, "error": f"Vehículo '{slug}' no encontrado"}, 404)
            ok = self._db.delete_config(slug, key)
            if ok:
                self._refresh_catalog()
                return self._send_json({"ok": True}, 200)
            profile = self._db.resolve_vehicle_profile(slug)
            inherited = next(
                (c for c in (profile or {}).get("configs_meta", []) if c.get("config_key") == key),
                None,
            )
            if inherited and inherited.get("inherited_from") and inherited.get("inherited_from") != slug:
                return self._send_json(
                    {
                        "ok": False,
                        "error": f"La configuración '{key}' es heredada de '{inherited['inherited_from']}' y no pertenece directamente a '{slug}'.",
                    },
                    400,
                )
            return self._send_json({"ok": False, "error": f"Configuración '{key}' no encontrada"}, 404)

        if len(parts) == 3 and parts[0] == "api" and parts[1] == "connections":
            try:
                ok = self._db.delete_connection(int(parts[2]))
            except ValueError:
                return self._send_json({"ok": False, "error": "ID inválido"}, 400)
            return self._send_json({"ok": ok}, 200 if ok else 404)

        if len(parts) == 3 and parts[0] == "api" and parts[1] == "sessions":
            try:
                sid = int(parts[2])
            except ValueError:
                return self._send_json({"ok": False, "error": "ID de sesión inválido"}, 400)
            ok = self._db.delete_session(sid)
            if ok:
                return self._send_json({"ok": True}, 200)
            return self._send_json({"ok": False, "error": "Sesión no encontrada"}, 404)

        return self._send_json({"ok": False, "error": "Endpoint no encontrado"}, 404)


if __name__ == "__main__":
    import platform
    db.export_catalog_json(DEFAULT_CATALOG_PATH)
    if platform.system().lower() == "windows":
        ThreadingHTTPServer.allow_reuse_address = False
    port = int(os.environ.get("OBD_WEB_PORT", "8080"))
    server = ThreadingHTTPServer(("0.0.0.0", port), StudioHandler)
    print(f"OBD2 Studio Server corriendo en http://127.0.0.1:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
