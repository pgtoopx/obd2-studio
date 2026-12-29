"""
Model Context Protocol (MCP) Server for OBD2 Studio (Python stdlib, zero external deps).

Supports three execution modes:
  1. Local stdio (`python mcp_server.py`) backed directly by SQLite + OBDBridge.
  2. Remote stdio proxy (`python mcp_server.py --url https://obd2.cognifycl.online`)
     forwarding JSON-RPC requests to `/mcp` with optional `OBD_API_TOKEN` bearer auth.
  3. Embedded HTTP handler mounted at `/mcp` inside `server.py`.
"""

import argparse
import csv
import io
import json
import os
import sys
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from can_diff import diff_can_windows, diff_session_windows
from db import DEFAULT_CATALOG_PATH, DEFAULT_CUSTOM_VIEWS, get_db
from dbc_exporter import export_dbc, generate_codec_code
from dbc_importer import import_dbc_signalset
from obd_bridge import (
    OBDBridge,
    connect_wifi_ssid,
    get_wifi_status,
    validate_connect_target,
)
from obdb_importer import import_obdb_signalset
from pid_catalog import CATEGORIES, SENSOR_CATALOG
from protocol_engine import decode_signal, extract_response_payload
from protocol_frames import parse_elm_frames
from raw_analyzer import analyze_raw, analyze_session
from vehicle_catalog import OfflineVehicleCatalog
from vin_lookup import autofill_vehicle_from_vin


SUPPORTED_PROTOCOL_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
SERVER_INFO = {"name": "obd2-studio", "version": "1.0.0"}


def _jsonrpc_ok(req_id, result):
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _jsonrpc_err(req_id, code, message, data=None):
    err = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return {"jsonrpc": "2.0", "id": req_id, "error": err}


def _tool_result(payload, is_error=None):
    if is_error is None:
        is_error = isinstance(payload, dict) and payload.get("ok") is False
    return {
        "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False, indent=2, default=str)}],
        "isError": bool(is_error),
    }


def _clamp_int(value, default, min_val, max_val, name="parameter"):
    if value is None or value == "":
        return default
    if isinstance(value, bool):
        raise ValueError(f"Invalid {name}: expected integer")
    parsed = int(value)
    if parsed < min_val or parsed > max_val:
        raise ValueError(f"Invalid {name}: allowed range {min_val}..{max_val}")
    return parsed


def _clamp_float(value, default, min_val, max_val, name="parameter"):
    if value is None or value == "":
        return default
    if isinstance(value, bool):
        raise ValueError(f"Invalid {name}: expected number")
    parsed = float(value)
    if parsed < min_val or parsed > max_val:
        raise ValueError(f"Invalid {name}: allowed range {min_val}..{max_val}")
    return parsed


def _ro_ann(read_only=True, destructive=False, idempotent=True):
    return {
        "readOnlyHint": read_only,
        "destructiveHint": destructive,
        "idempotentHint": idempotent,
    }


class OBDMcpServer:
    """JSON-RPC 2.0 MCP server exposing all OBD2 Studio diagnostic, raw analysis, and DB controls."""

    def __init__(
        self,
        db=None,
        bridge=None,
        app_logger=None,
        catalog_path=None,
        reference_catalog=None,
        remote_url=None,
        api_token=None,
    ):
        self.remote_url = str(remote_url or "").strip().rstrip("/") or None
        self.api_token = str(api_token or "").strip() or None
        self._db = db
        self._bridge = bridge
        self._app_logger = app_logger
        self._catalog_path = catalog_path or DEFAULT_CATALOG_PATH
        self._reference_catalog = reference_catalog

    def _ensure_local(self):
        if self._db is None:
            self._db = get_db()
        if self._bridge is None:
            self._bridge = OBDBridge(db=self._db, app_logger=self._app_logger)
        if self._app_logger is None:
            self._app_logger = self._bridge.app_logger
        if self._reference_catalog is None:
            self._reference_catalog = OfflineVehicleCatalog()

    def _refresh_catalog(self):
        self._ensure_local()
        self._db.export_catalog_json(self._catalog_path)

    def _proxy_remote(self, payload):
        url = f"{self.remote_url}/mcp"
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.api_token:
            headers["Authorization"] = f"Bearer {self.api_token}"
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = Request(url, data=body, headers=headers, method="POST")
        try:
            with urlopen(req, timeout=30) as resp:
                raw = resp.read().decode("utf-8").strip()
                if not raw:
                    return None
                return json.loads(raw)
        except HTTPError as err:
            raw_err = err.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw_err)
                if isinstance(parsed, dict) and "jsonrpc" in parsed:
                    return parsed
                msg = parsed.get("error") or raw_err
            except Exception:
                msg = raw_err or f"HTTP {err.code}"
            req_id = payload.get("id") if isinstance(payload, dict) else None
            return _jsonrpc_err(req_id, -32000, f"Remote MCP error ({err.code}): {msg}")
        except URLError as err:
            req_id = payload.get("id") if isinstance(payload, dict) else None
            return _jsonrpc_err(req_id, -32000, f"Remote MCP connection failed: {err.reason}")

    def handle_jsonrpc(self, payload):
        """Processes a single JSON-RPC 2.0 request/notification or batch list."""
        if self.remote_url:
            return self._proxy_remote(payload)

        if isinstance(payload, list):
            if not payload:
                return _jsonrpc_err(None, -32600, "Invalid Request: empty batch")
            responses = []
            for item in payload:
                resp = self._handle_single(item)
                if resp is not None:
                    responses.append(resp)
            return responses if responses else None

        return self._handle_single(payload)

    def _handle_single(self, req):
        if not isinstance(req, dict) or req.get("jsonrpc") != "2.0" or not isinstance(req.get("method"), str):
            req_id = req.get("id") if isinstance(req, dict) else None
            return _jsonrpc_err(req_id, -32600, "Invalid Request")

        method = req["method"]
        req_id = req.get("id")
        params = req.get("params") or {}
        if not isinstance(params, dict):
            return _jsonrpc_err(req_id, -32602, "Invalid params: must be an object")

        # Notifications carry no id (or notifications/*) and must produce no response
        if "id" not in req or method.startswith("notifications/"):
            return None

        if method == "initialize":
            client_proto = str(params.get("protocolVersion") or "")
            proto = client_proto if client_proto in SUPPORTED_PROTOCOL_VERSIONS else SUPPORTED_PROTOCOL_VERSIONS[0]
            return _jsonrpc_ok(req_id, {
                "protocolVersion": proto,
                "capabilities": {
                    "tools": {"listChanged": False},
                    "resources": {"subscribe": False, "listChanged": False},
                    "prompts": {"listChanged": False},
                },
                "serverInfo": SERVER_INFO,
                "instructions": (
                    "OBD2 Studio MCP server. Use `analyze_raw` / `analyze_session` for offline raw ELM327/JSONL "
                    "diagnostics, `connect_obd(mode='demo'|'live'|'replay')` and `scanner_*` tools for ECU "
                    "diagnostics, and `list_vehicles` / `manage_vehicle_item` for multi-vehicle signal definitions. "
                    "Clear-DTC commands enforce KOEO (0 RPM) unless force=true."
                ),
            })

        if method == "ping":
            return _jsonrpc_ok(req_id, {})

        if method == "tools/list":
            tools = [
                {
                    "name": spec["name"],
                    "description": spec["description"],
                    "inputSchema": spec["inputSchema"],
                    "annotations": spec["annotations"],
                }
                for spec in _TOOL_SPECS
            ]
            return _jsonrpc_ok(req_id, {"tools": tools})

        if method == "tools/call":
            tool_name = params.get("name")
            args = params.get("arguments") or {}
            if not isinstance(args, dict):
                return _jsonrpc_err(req_id, -32602, "Invalid params: arguments must be an object")
            spec = _TOOLS_BY_NAME.get(tool_name)
            if not spec:
                return _jsonrpc_err(req_id, -32602, f"Unknown tool: {tool_name}")
            try:
                self._ensure_local()
                result = spec["handler"](self, args)
                return _jsonrpc_ok(req_id, _tool_result(result))
            except (ValueError, KeyError, LookupError) as exc:
                return _jsonrpc_ok(req_id, _tool_result({"ok": False, "error": str(exc)}, is_error=True))
            except Exception as exc:
                return _jsonrpc_ok(
                    req_id,
                    _tool_result({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, is_error=True),
                )

        if method == "resources/list":
            return _jsonrpc_ok(req_id, {"resources": _RESOURCES})

        if method == "resources/read":
            uri = str(params.get("uri") or "")
            try:
                self._ensure_local()
                text, mime = self._read_resource(uri)
                return _jsonrpc_ok(req_id, {
                    "contents": [{"uri": uri, "mimeType": mime, "text": text}],
                })
            except KeyError:
                return _jsonrpc_err(req_id, -32602, f"Unknown resource URI: {uri}")

        if method == "prompts/list":
            return _jsonrpc_ok(req_id, {"prompts": _PROMPTS})

        if method == "prompts/get":
            pname = str(params.get("name") or "")
            pargs = params.get("arguments") or {}
            prompt_payload = _render_prompt(pname, pargs)
            if prompt_payload is None:
                return _jsonrpc_err(req_id, -32602, f"Unknown prompt: {pname}")
            return _jsonrpc_ok(req_id, prompt_payload)

        return _jsonrpc_err(req_id, -32601, f"Method not found: {method}")

    def _read_resource(self, uri):
        if uri == "obd2://status":
            data = {
                "bridge_type": "mcp_server",
                "sqlite": True,
                "obd": self._bridge.get_status(),
                "wifi": get_wifi_status(),
                "active_vehicle": self._db.get_active_vehicle_slug(),
            }
            return json.dumps(data, ensure_ascii=False, indent=2, default=str), "application/json"
        if uri == "obd2://vehicles":
            data = {
                "active_slug": self._db.get_active_vehicle_slug(),
                "vehicles": self._db.list_vehicles(),
            }
            return json.dumps(data, ensure_ascii=False, indent=2, default=str), "application/json"
        if uri == "obd2://sessions":
            data = {"sessions": self._db.list_sessions(limit=50)}
            return json.dumps(data, ensure_ascii=False, indent=2, default=str), "application/json"
        if uri == "obd2://catalog/pids":
            data = {
                "categories": CATEGORIES,
                "sensors": [
                    {k: v for k, v in s.items() if k != "decoder"}
                    for s in SENSOR_CATALOG
                ],
            }
            return json.dumps(data, ensure_ascii=False, indent=2, default=str), "application/json"
        if uri == "obd2://api-usage":
            usage_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "API_USAGE.md")
            if os.path.exists(usage_path):
                with open(usage_path, "r", encoding="utf-8") as f:
                    return f.read(), "text/markdown"
            return "# OBD2 Studio API Usage\nUse tools/list or GET /api/openapi.json for schemas.", "text/markdown"
        raise KeyError(uri)

    # --- Tool Handlers ---

    def _t_analyze_raw(self, args):
        return analyze_raw(
            args.get("content", ""),
            input_format=args.get("format", "auto"),
            db=self._db,
            vehicle_slug=args.get("vehicle_slug"),
            command=args.get("command"),
            include_entries=bool(args.get("include_entries", False)),
            max_entries=_clamp_int(args.get("max_entries"), 200, 1, 2000, "max_entries"),
            persist_session=bool(args.get("persist_session", False)),
            filename=args.get("filename"),
            vin=args.get("vin"),
        )

    def _t_analyze_session(self, args):
        return analyze_session(
            self._db,
            args.get("session_id"),
            vehicle_slug=args.get("vehicle_slug"),
            include_entries=bool(args.get("include_entries", False)),
            max_entries=_clamp_int(args.get("max_entries"), 200, 1, 2000, "max_entries"),
            persist_decode=bool(args.get("persist_decode", False)),
            force_redecode=bool(args.get("force_redecode", False)),
        )

    def _t_decode_raw_frames(self, args):
        raw = str(args.get("raw") or "")
        if not raw.strip():
            raise ValueError("'raw' is required")
        parsed = parse_elm_frames(raw)
        out = {"ok": True, "parsed": parsed}
        if args.get("response_prefix"):
            payload, frame, _ = extract_response_payload(raw, args["response_prefix"])
            out["extracted_bytes"] = payload
            out["matched_frame"] = frame
        return out

    def _t_test_signal_decode(self, args):
        sig_def = args.get("signal")
        if not sig_def and args.get("signal_key"):
            slug = args.get("vehicle_slug") or self._bridge.vehicle_slug
            prof = self._db.resolve_vehicle_profile(slug)
            if prof:
                sig_def = next((s for s in prof["signals"] if s["signal_key"] == args["signal_key"]), None)
        if not sig_def:
            raise ValueError("Signal definition or valid signal_key is required")

        raw_text = str(args.get("raw") or "")
        data_bytes = args.get("data_bytes")
        parsed = None
        if data_bytes is None and raw_text:
            prefix = args.get("response_prefix") or sig_def.get("response_prefix")
            data_bytes, frame_or_nrc, parsed = extract_response_payload(raw_text, prefix)
            if not data_bytes and isinstance(frame_or_nrc, dict) and frame_or_nrc.get("nrc"):
                return {
                    "ok": False,
                    "error": frame_or_nrc.get("description"),
                    "nrc": frame_or_nrc,
                    "parsed": parsed,
                }
            if not data_bytes and parsed and parsed["frames"]:
                data_bytes = parsed["frames"][0]["payload"]
        val = decode_signal(sig_def, data_bytes, raw_text=raw_text)
        return {
            "ok": val is not None,
            "value": val,
            "unit": sig_def.get("unit", ""),
            "data_bytes": data_bytes,
            "parsed": parsed,
        }

    def _t_get_status(self, _args):
        return {
            "ok": True,
            "bridge_type": "mcp_server",
            "sqlite": True,
            "obd": self._bridge.get_status(),
            "wifi": get_wifi_status(),
            "active_vehicle": self._db.get_active_vehicle_slug(),
        }

    def _t_connect_obd(self, args):
        mode = str(args.get("mode", "live") or "live").strip().lower()
        if mode in ("live", "relay"):
            ip, port = validate_connect_target(args.get("ip", "192.168.0.10"), args.get("port", 35000))
        else:
            ip = str(args.get("ip", "192.168.0.10"))
            port = _clamp_int(args.get("port"), 35000, 1, 65535, "port")
        ok, msg = self._bridge.connect(
            ip=ip,
            port=port,
            mode=mode,
            vehicle_slug=args.get("vehicle_slug"),
            connection_id=args.get("connection_id"),
            replay_session_id=args.get("replay_session_id"),
            replay_readonly=bool(args.get("replay_readonly", True)),
        )
        return {"ok": ok, "message": msg, "obd": self._bridge.get_status()}

    def _t_disconnect_obd(self, _args):
        self._bridge.disconnect()
        return {"ok": True, "obd": self._bridge.get_status()}

    def _t_get_wifi_status(self, _args):
        return {"ok": True, "wifi": get_wifi_status()}

    def _t_connect_wifi(self, args):
        ssid = str(args.get("ssid", "V-LINK") or "").strip()
        if not ssid or len(ssid) > 64 or ssid.startswith("-") or any(c in ssid for c in ("\r", "\n", "\0")):
            raise ValueError("Invalid SSID")
        ok, msg = connect_wifi_ssid(ssid)
        return {"ok": ok, "message": msg, "wifi": get_wifi_status()}

    def _t_send_raw_command(self, args):
        cmd = str(args.get("cmd", "") or "").strip()
        if not cmd:
            raise ValueError("'cmd' is required")
        delay = _clamp_float(args.get("delay"), 0.08, 0.0, 5.0, "delay")
        return self._bridge.send_raw(cmd, delay=delay, confirm=(args.get("confirm") is True))

    def _t_send_raw_batch(self, args):
        cmds = args.get("cmds")
        if not isinstance(cmds, list) or not cmds:
            raise ValueError("'cmds' must be a non-empty list")
        delay = _clamp_float(args.get("delay"), 0.06, 0.0, 5.0, "delay")
        return self._bridge.send_batch(
            cmds,
            delay=delay,
            watch_ids=args.get("watch_ids"),
            module_code=args.get("module_code"),
            confirm=(args.get("confirm") is True),
        )

    def _t_list_pids(self, _args):
        slug = self._bridge.vehicle_slug
        profile = self._db.resolve_vehicle_profile(slug)
        profile_sigs = {s["signal_key"]: s for s in profile["signals"]} if profile else {}
        sensors = []
        seen = set()
        for s in SENSOR_CATALOG:
            sig = profile_sigs.get(s["id"], {})
            sensors.append({
                "id": s["id"],
                "pid": s["pid"],
                "name": sig.get("name", s["name"]),
                "short": sig.get("short_name", s["short"]),
                "unit": sig.get("unit", s["unit"]),
                "category": sig.get("category", s["category"]),
                "min": sig.get("min_val", s["min"]),
                "max": sig.get("max_val", s["max"]),
                "warn_low": sig.get("warn_low", s.get("warn_low")),
                "warn_high": sig.get("warn_high", s.get("warn_high")),
                "crit_low": sig.get("crit_low", s.get("crit_low")),
                "crit_high": sig.get("crit_high", s.get("crit_high")),
                "module_code": sig.get("module_code", "ECM"),
                "command": sig.get("command", s["pid"]),
            })
            seen.add(s["id"])
        for skey, sig in profile_sigs.items():
            if skey not in seen:
                sensors.append({
                    "id": skey,
                    "pid": sig["command"],
                    "name": sig["name"],
                    "short": sig.get("short_name") or sig["name"],
                    "unit": sig.get("unit", ""),
                    "category": sig.get("category", "custom"),
                    "min": sig.get("min_val"),
                    "max": sig.get("max_val"),
                    "warn_low": sig.get("warn_low"),
                    "warn_high": sig.get("warn_high"),
                    "crit_low": sig.get("crit_low"),
                    "crit_high": sig.get("crit_high"),
                    "module_code": sig.get("module_code", "ECM"),
                    "command": sig["command"],
                })
        return {
            "ok": True,
            "categories": CATEGORIES,
            "sensors": sensors,
            "supported_ids": self._bridge.supported_ids,
            "vehicle_slug": slug,
        }

    def _t_set_watch_pids(self, args):
        ids = args.get("ids")
        if not isinstance(ids, list):
            raise ValueError("'ids' must be a list of signal keys")
        self._bridge.set_watch_ids(ids)
        return {"ok": True, "watch_ids": self._bridge.watch_ids}

    def _t_get_telemetry(self, _args):
        return {"ok": True, **self._bridge.get_telemetry_snapshot()}

    def _t_scan_all_pids(self, _args):
        ok, data = self._bridge.scan_all_sensors()
        return {"ok": ok, "data": data}

    def _t_read_dtcs(self, _args):
        return self._bridge.read_dtcs_and_freeze_frame()

    def _t_clear_dtcs(self, args):
        return self._bridge.clear_dtcs(force=bool(args.get("force", False)))

    def _t_manage_csv_log(self, args):
        action = str(args.get("action") or "").strip().lower()
        if action == "start":
            path = self._bridge.start_log()
            return {"ok": True, "action": "start", "file": os.path.basename(path)}
        if action == "stop":
            path = self._bridge.stop_log()
            return {"ok": True, "action": "stop", "file": os.path.basename(path) if path else None}
        raise ValueError("Invalid action: expected 'start' or 'stop'")

    def _t_scanner_readiness(self, args):
        return self._bridge.read_readiness(
            include_mode06=bool(args.get("include_mode06", True)),
            include_mode09=bool(args.get("include_mode09", True)),
            vehicle_slug=args.get("vehicle_slug"),
        )

    def _t_scanner_discover_ecus(self, args):
        timeout_ms = _clamp_int(args.get("timeout_ms"), 400, 50, 5000, "timeout_ms")
        res = self._bridge.discover_ecus(
            scan_mode=str(args.get("scan_mode") or "powertrain_11bit"),
            bus_protocol=args.get("bus_protocol"),
            timeout_ms=timeout_ms,
        )
        if res.get("ok") and res.get("persisted_modules"):
            self._refresh_catalog()
        return res

    def _t_scanner_auto_detect(self, args):
        res = self._bridge.auto_detect_vehicle(apply_profile=bool(args.get("apply_profile", True)))
        if res.get("ok") and res.get("applied"):
            self._refresh_catalog()
        return res

    def _t_scanner_exec(self, args):
        return self._bridge.exec_function(
            function_code=args.get("function_code"),
            commands=args.get("commands"),
            module_code=args.get("module_code"),
            vehicle_slug=args.get("vehicle_slug"),
        )

    def _t_scanner_ident_sheet(self, args):
        return self._bridge.read_ecu_ident_sheet(
            module_code=args.get("module_code"),
            did_list=args.get("did_list"),
            session_cmd=args.get("session_cmd"),
            vehicle_slug=args.get("vehicle_slug"),
        )

    def _t_scanner_module_dtcs(self, args):
        return self._bridge.read_module_dtcs(
            module_code=args.get("module_code"),
            include_details=bool(args.get("include_details", True)),
            vehicle_slug=args.get("vehicle_slug"),
        )

    def _t_scanner_clear_module_dtcs(self, args):
        return self._bridge.clear_module_dtcs(
            module_code=args.get("module_code"),
            force=bool(args.get("force", False)),
            vehicle_slug=args.get("vehicle_slug"),
        )

    def _t_scanner_did_sweep(self, args):
        res = self._bridge.sweep_dids(
            module_code=args.get("module_code"),
            start_did=args.get("start_did", "F180"),
            end_did=args.get("end_did", "F19F"),
            delay_ms=_clamp_int(args.get("delay_ms"), 40, 0, 2000, "delay_ms"),
            max_count=_clamp_int(args.get("max_count"), 256, 1, 256, "max_count"),
            session_cmd=args.get("session_cmd"),
            save_to_catalog=bool(args.get("save_to_catalog", False)),
            vehicle_slug=args.get("vehicle_slug"),
        )
        saved = res.get("saved_catalog") or {}
        if res.get("ok") and (saved.get("inserted") or saved.get("updated")):
            self._refresh_catalog()
        return res

    def _t_list_vehicles(self, _args):
        return {
            "ok": True,
            "active_slug": self._db.get_active_vehicle_slug(),
            "vehicles": self._db.list_vehicles(),
        }

    def _t_get_vehicle(self, args):
        slug = str(args.get("vehicle_slug") or self._bridge.vehicle_slug or "").strip()
        prof = self._db.resolve_vehicle_profile(slug)
        if not prof:
            raise LookupError(f"Vehicle '{slug}' not found")
        return {"ok": True, "profile": prof}

    def _t_select_vehicle(self, args):
        slug = str(args.get("vehicle_slug") or "").strip()
        ok, msg = self._bridge.set_vehicle(slug)
        if ok:
            self._refresh_catalog()
        return {"ok": ok, "message": msg, "vehicle_slug": self._bridge.vehicle_slug}

    def _t_manage_vehicle(self, args):
        action = str(args.get("action") or "").strip().lower()
        slug = str(args.get("vehicle_slug") or "").strip()
        data = args.get("data") or {}
        if action == "create":
            created = self._db.create_vehicle(data)
            self._refresh_catalog()
            return {"ok": True, "vehicle": created}
        if action == "update":
            if not slug:
                raise ValueError("'vehicle_slug' is required for update")
            updated = self._db.update_vehicle(slug, data)
            if not updated:
                raise LookupError(f"Vehicle '{slug}' not found")
            self._refresh_catalog()
            return {"ok": True, "vehicle": updated}
        if action == "clone":
            if not slug:
                raise ValueError("'vehicle_slug' is required for clone")
            new_slug = str(args.get("new_slug") or data.get("new_slug") or "").strip()
            if not new_slug:
                raise ValueError("'new_slug' is required for clone")
            cloned = self._db.clone_vehicle(
                slug,
                new_slug,
                name=args.get("name") or data.get("name"),
                extends_slug=args.get("extends_slug") or data.get("extends_slug"),
                copy_items=bool(args.get("copy_items", data.get("copy_items", False))),
            )
            self._refresh_catalog()
            return {"ok": True, "vehicle": cloned}
        if action == "delete":
            if not slug:
                raise ValueError("'vehicle_slug' is required for delete")
            ok, msg = self._db.delete_vehicle(slug)
            active_slug = self._db.get_active_vehicle_slug()
            if ok:
                if self._bridge.vehicle_slug == slug:
                    self._bridge.set_vehicle(active_slug)
                self._refresh_catalog()
            return {"ok": ok, "message": msg, "active_slug": active_slug}
        raise ValueError("Invalid action: expected 'create', 'update', 'clone', or 'delete'")

    def _t_manage_vehicle_item(self, args):
        slug = str(args.get("vehicle_slug") or "").strip()
        kind = str(args.get("kind") or "").strip().lower()
        action = str(args.get("action") or "").strip().lower()
        item_key = args.get("item_key")
        data = args.get("data") or {}
        if not slug or not self._db.get_vehicle(slug):
            raise LookupError(f"Vehicle '{slug}' not found")

        if kind == "module":
            if action == "create":
                res = self._db.upsert_module(slug, data)
                self._refresh_catalog()
                return {"ok": True, "module": res}
            if action == "update":
                code = str(item_key or data.get("code") or "").strip()
                res = self._db.update_module(slug, code, data)
                if not res:
                    raise LookupError(f"Module '{code}' not found")
                self._refresh_catalog()
                return {"ok": True, "module": res}
            if action == "delete":
                code = str(item_key or data.get("code") or "").strip()
                ok = self._db.delete_module(slug, code)
                if not ok:
                    raise LookupError(f"Module '{code}' not directly owned by '{slug}'")
                self._refresh_catalog()
                return {"ok": True}

        elif kind == "signal":
            if action == "create":
                res = self._db.upsert_signal(slug, data)
                self._refresh_catalog()
                return {"ok": True, "signal": res}
            if action == "update":
                ref = str(item_key or data.get("signal_key") or "").strip()
                res = self._db.update_signal(slug, ref, data)
                if not res:
                    raise LookupError(f"Signal '{ref}' not found")
                self._refresh_catalog()
                return {"ok": True, "signal": res}
            if action == "delete":
                ref = str(item_key or data.get("signal_key") or "").strip()
                ok = self._db.delete_signal(slug, ref)
                if not ok:
                    raise LookupError(f"Signal '{ref}' not directly owned by '{slug}'")
                self._refresh_catalog()
                return {"ok": True}

        elif kind == "function":
            if action in ("create", "update"):
                code = str(item_key or data.get("code") or "").strip()
                if action == "update" and code:
                    prof = self._db.resolve_vehicle_profile(slug)
                    existing = next((f for f in (prof or {}).get("functions", []) if f.get("code") == code), {})
                    data = {**existing, **data, "code": code}
                res = self._db.upsert_function(slug, data)
                self._refresh_catalog()
                return {"ok": True, "function": res}
            if action == "delete":
                code = str(item_key or data.get("code") or "").strip()
                ok = self._db.delete_function(slug, code)
                if not ok:
                    raise LookupError(f"Function '{code}' not directly owned by '{slug}'")
                self._refresh_catalog()
                return {"ok": True}

        elif kind == "config":
            key = str(item_key or data.get("config_key") or "").strip()
            if not key:
                raise ValueError("'item_key' or 'config_key' is required")
            if action in ("create", "update"):
                val = data.get("value", data.get("config_json", data))
                res = self._db.upsert_config(slug, key, val)
                self._refresh_catalog()
                return {"ok": True, "config": res}
            if action == "delete":
                ok = self._db.delete_config(slug, key)
                if not ok:
                    raise LookupError(f"Config '{key}' not directly owned by '{slug}'")
                self._refresh_catalog()
                return {"ok": True}

        raise ValueError("Invalid kind/action (kind: module|signal|function|config; action: create|update|delete)")

    def _t_import_obdb_signalset(self, args):
        slug = str(args.get("vehicle_slug") or "").strip()
        if not slug or not self._db.get_vehicle(slug):
            raise LookupError(f"Vehicle '{slug}' not found")
        signalset = args.get("signalset")
        if signalset is None:
            raise ValueError("'signalset' is required")
        res = import_obdb_signalset(
            self._db,
            slug,
            signalset,
            base_slug=args.get("base_slug"),
            vehicle_name=args.get("vehicle_name"),
        )
        self._refresh_catalog()
        return {"ok": True, **res}

    def _t_import_dbc(self, args):
        slug = str(args.get("vehicle_slug") or "").strip()
        if not slug or not self._db.get_vehicle(slug):
            raise LookupError(f"Vehicle '{slug}' not found")
        dbc_text = args.get("dbc_text")
        if not isinstance(dbc_text, str) or not dbc_text.strip():
            raise ValueError("'dbc_text' is required")
        res = import_dbc_signalset(
            self._db,
            slug,
            dbc_text,
            base_slug=args.get("base_slug"),
            vehicle_name=args.get("vehicle_name"),
            module_code=args.get("module_code", "CAN_MON"),
        )
        self._refresh_catalog()
        return {"ok": True, **res}

    def _t_diff_can_windows(self, args):
        wa = args.get("window_a")
        wb = args.get("window_b")
        def _is_num(x):
            return isinstance(x, (int, float)) and not isinstance(x, bool)
        if not (isinstance(wa, list) and len(wa) == 2 and all(_is_num(v) for v in wa)
                and isinstance(wb, list) and len(wb) == 2 and all(_is_num(v) for v in wb)):
            raise ValueError("'window_a' and 'window_b' must be numeric [start, end] pairs")
        min_chg = max(0.05, min(1.0, float(args.get("min_change_ratio", 0.5))))
        if args.get("session_id") is not None:
            sid = int(args["session_id"])
            if sid < 1:
                raise ValueError("'session_id' must be >= 1")
            return diff_session_windows(
                self._db,
                sid,
                window_a=(wa[0], wa[1]),
                window_b=(wb[0], wb[1]),
                min_change_ratio=min_chg,
                ignore_counters=bool(args.get("ignore_counters", True)),
                ignore_checksums=bool(args.get("ignore_checksums", True)),
            )
        return diff_can_windows(
            args.get("entries") or args.get("content") or "",
            window_a=(wa[0], wa[1]),
            window_b=(wb[0], wb[1]),
            min_change_ratio=min_chg,
            ignore_counters=bool(args.get("ignore_counters", True)),
            ignore_checksums=bool(args.get("ignore_checksums", True)),
        )

    def _t_export_dbc(self, args):
        slug = str(args.get("vehicle_slug") or "").strip()
        profile = self._db.resolve_vehicle_profile(slug)
        if not profile:
            raise LookupError(f"Vehicle '{slug}' not found")
        return {
            "ok": True,
            "vehicle_slug": slug,
            "dbc_text": export_dbc(profile.get("signals", []), vehicle_meta=profile),
        }

    def _t_generate_can_codec(self, args):
        slug = str(args.get("vehicle_slug") or "").strip()
        profile = self._db.resolve_vehicle_profile(slug)
        if not profile:
            raise LookupError(f"Vehicle '{slug}' not found")
        lang = str(args.get("language") or "python").strip().lower()
        return {
            "ok": True,
            "vehicle_slug": slug,
            "language": lang,
            "code": generate_codec_code(
                profile.get("signals", []),
                language=lang,
                integrity_rules=args.get("integrity_rules"),
            ),
        }

    def _t_uds_control_status(self, args):
        res = self._bridge.get_uds_status()
        if args.get("wican_url"):
            res["wican"] = self._bridge.get_wican_status(base_url=args["wican_url"])
        return res

    def _t_uds_probe_capabilities(self, args):
        ids = args.get("ids")
        if not isinstance(ids, list) or len(ids) > 256:
            raise ValueError("'ids' must be a list of up to 256 hex IDs")
        return self._bridge.uds_probe_capabilities(
            kind=args.get("kind", "routine"),
            ids=ids,
            module_code=args.get("module_code"),
            vehicle_slug=args.get("vehicle_slug"),
        )

    def _t_uds_io_control(self, args):
        cp = str(args.get("control_param") or "return_control").strip().lower()
        if cp not in ("return_control", "00", "reset_to_default", "01") and args.get("confirm") is not True:
            return {"ok": False, "error": "Explicit confirm=true is required for active 0x2F IO control"}
        return self._bridge.uds_io_control(
            did=args.get("did"),
            control_param=cp,
            option_bytes=args.get("option_bytes"),
            module_code=args.get("module_code"),
            preconditions=args.get("preconditions"),
            force=bool(args.get("force", False)),
            vehicle_slug=args.get("vehicle_slug"),
        )

    def _t_uds_routine_control(self, args):
        sf = str(args.get("subfunction") or "results").strip().lower()
        if sf not in ("results", "request_results", "03", "stop", "02") and args.get("confirm") is not True:
            return {"ok": False, "error": "Explicit confirm=true is required for 0x31 routine start"}
        return self._bridge.uds_routine_control(
            routine_id=args.get("routine_id"),
            subfunction=sf,
            option_bytes=args.get("option_bytes"),
            module_code=args.get("module_code"),
            preconditions=args.get("preconditions"),
            force=bool(args.get("force", False)),
            vehicle_slug=args.get("vehicle_slug"),
        )

    def _t_uds_write_did(self, args):
        if args.get("confirm") is not True:
            return {"ok": False, "error": "Explicit confirm=true is required for 0x2E write DID"}
        return self._bridge.uds_write_did(
            did=args.get("did"),
            data_bytes=args.get("data_bytes"),
            module_code=args.get("module_code"),
            preconditions=args.get("preconditions"),
            backup=bool(args.get("backup", True)),
            force=bool(args.get("force", False)),
            vehicle_slug=args.get("vehicle_slug"),
        )

    def _t_autofill_vin(self, args):
        vin = str(args.get("vin") or "").strip()
        res = autofill_vehicle_from_vin(vin, catalog=self._reference_catalog)
        target_slug = str(args.get("vehicle_slug") or "").strip()
        if res.get("ok") and args.get("apply") and target_slug:
            if not self._db.get_vehicle(target_slug):
                raise LookupError(f"Vehicle '{target_slug}' not found")
            selection = dict(res.get("vehicle") or {})
            selection["specs"] = res.get("specs") or {}
            res["applied"] = OfflineVehicleCatalog.apply_specs_to_vehicle(self._db, target_slug, selection)
            self._refresh_catalog()
        return res

    def _t_search_reference_catalog(self, args):
        kind = str(args.get("kind") or "makes").strip().lower()
        make = args.get("make")
        model = args.get("model")
        year = args.get("year")
        if kind == "makes":
            return {"ok": True, "makes": self._reference_catalog.list_makes()}
        if kind == "models":
            if not make:
                raise ValueError("'make' is required for kind='models'")
            return {"ok": True, "make": make, "models": self._reference_catalog.list_models(make)}
        if kind == "engines":
            if not make or not model:
                raise ValueError("'make' and 'model' are required for kind='engines'")
            year_int = _clamp_int(year, None, 1950, 2100, "year") if year is not None else None
            return {
                "ok": True,
                "make": make,
                "model": model,
                "engines": self._reference_catalog.list_engines(make, model, year=year_int),
            }
        raise ValueError("Invalid kind: expected 'makes', 'models', or 'engines'")

    def _t_manage_views(self, args):
        action = str(args.get("action") or "get").strip().lower()
        slug = str(args.get("vehicle_slug") or self._bridge.vehicle_slug or self._db.get_active_vehicle_slug())
        if action == "get":
            prof = self._db.resolve_vehicle_profile(slug)
            views = (
                prof["configs"]["custom_views"]
                if prof and isinstance(prof.get("configs", {}).get("custom_views"), list)
                else list(DEFAULT_CUSTOM_VIEWS)
            )
            return {"ok": True, "vehicle_slug": slug, "views": views}
        if action == "save":
            views = args.get("views")
            if not isinstance(views, list):
                raise ValueError("'views' must be a list")
            self._db.upsert_config(slug, "custom_views", views)
            self._refresh_catalog()
            return {"ok": True, "vehicle_slug": slug, "views": views}
        raise ValueError("Invalid action: expected 'get' or 'save'")

    def _t_manage_sessions(self, args):
        action = str(args.get("action") or "list").strip().lower()
        if action == "list":
            limit = _clamp_int(args.get("limit"), 50, 1, 500, "limit")
            return {"ok": True, "sessions": self._db.list_sessions(limit=limit)}

        if action == "import_jsonl":
            content = args.get("content", "")
            res = self._db.import_jsonl_session(
                content,
                filename=args.get("filename"),
                vehicle_slug=args.get("vehicle_slug"),
                vin=args.get("vin"),
                session_id=args.get("session_id"),
                finalize=True if args.get("finalize") is None else bool(args.get("finalize")),
                app_logs=args.get("app_logs"),
            )
            return res

        sid = _clamp_int(args.get("session_id"), None, 1, 10**9, "session_id") if args.get("session_id") is not None else None
        if sid is None:
            raise ValueError("'session_id' is required")
        session = self._db.get_session(sid)
        if not session:
            raise LookupError(f"Session #{sid} not found")

        if action == "get":
            return {"ok": True, "session": session}
        if action == "update":
            updated = self._db.update_session(sid, args.get("data") or {})
            return {"ok": True, "session": updated}
        if action == "delete":
            ok = self._db.delete_session(sid)
            return {"ok": ok}
        if action == "raw_logs":
            limit = _clamp_int(args.get("limit"), 500, 1, 10000, "limit")
            offset = _clamp_int(args.get("offset"), 0, 0, 10**8, "offset")
            return {"ok": True, "session_id": sid, "logs": self._db.get_session_raw_logs(sid, limit=limit, offset=offset)}
        if action == "samples":
            limit = _clamp_int(args.get("limit"), 1000, 1, 50000, "limit")
            offset = _clamp_int(args.get("offset"), 0, 0, 10**8, "offset")
            return {"ok": True, "session_id": sid, "samples": self._db.get_session_samples(sid, limit=limit, offset=offset)}
        if action == "replay":
            ok, msg = self._bridge.connect(
                mode="replay",
                vehicle_slug=args.get("vehicle_slug") or session.get("vehicle_slug"),
                replay_session_id=sid,
                replay_readonly=bool(args.get("replay_readonly", True)),
            )
            return {
                "ok": ok,
                "message": msg,
                "obd": self._bridge.get_status(),
                "raw_count": len(self._bridge._replay_logs),
                "sample_count": len(self._bridge._replay_samples),
            }
        if action == "export":
            fmt = str(args.get("format") or "json").strip().lower()
            if fmt == "app_jsonl":
                logs = self._db.get_session_app_logs(sid, limit=50000)
                return {"ok": True, "format": fmt, "content": "\n".join(json.dumps(r, ensure_ascii=False, default=str) for r in logs)}
            raw_logs = self._db.get_session_raw_logs(sid, limit=10000)
            samples = self._db.get_session_samples(sid, limit=50000)
            if fmt == "jsonl":
                return {"ok": True, "format": fmt, "content": "\n".join(json.dumps(r, ensure_ascii=False, default=str) for r in raw_logs)}
            if fmt == "csv":
                buf = io.StringIO()
                writer = csv.writer(buf)
                writer.writerow(["iso_time", "signal_key", "value_num", "value_text", "unit", "raw_hex"])
                for smp in samples:
                    writer.writerow([smp["iso_time"], smp["signal_key"], smp["value_num"], smp["value_text"], smp["unit"], smp["raw_hex"]])
                return {"ok": True, "format": fmt, "content": buf.getvalue()}
            return {"ok": True, "format": "json", "session": session, "raw_logs": raw_logs, "telemetry_samples": samples}

        raise ValueError(f"Unsupported session action: {action}")

    def _t_manage_app_logs(self, args):
        action = str(args.get("action") or "get_live").strip().lower()
        limit = _clamp_int(args.get("limit"), 500, 1, 10000, "limit")
        level = args.get("level")
        scope = args.get("scope")
        if action == "get_live":
            return {"ok": True, "logs": self._app_logger.list_logs(limit=limit, level=level, scope=scope)}
        sid = _clamp_int(args.get("session_id"), None, 1, 10**9, "session_id") if args.get("session_id") is not None else None
        if sid is None or not self._db.get_session(sid):
            raise LookupError(f"Session #{sid} not found")
        if action == "get_session":
            return {"ok": True, "session_id": sid, "logs": self._db.get_session_app_logs(sid, limit=limit, level=level, scope=scope)}
        if action == "append_session":
            logs = args.get("logs")
            if logs is None and isinstance(args.get("content"), str):
                logs = []
                for ln in args["content"].splitlines():
                    ln = ln.strip()
                    if ln:
                        logs.append(json.loads(ln))
            if not isinstance(logs, list):
                raise ValueError("'logs' list or JSONL 'content' is required")
            inserted = self._db.log_app_events_batch(sid, logs)
            return {"ok": True, "session_id": sid, "inserted": inserted}
        raise ValueError("Invalid action: expected 'get_live', 'get_session', or 'append_session'")

    def _t_manage_connections(self, args):
        action = str(args.get("action") or "list").strip().lower()
        if action == "list":
            return {"ok": True, "connections": self._db.list_connections()}
        data = args.get("data") or {}
        if action == "create":
            conn = self._db.upsert_connection(data)
            return {"ok": True, "connection": conn}
        cid = _clamp_int(args.get("connection_id"), None, 1, 10**9, "connection_id") if args.get("connection_id") is not None else None
        if cid is None:
            raise ValueError("'connection_id' is required")
        if action == "update":
            conn = self._db.upsert_connection({**data, "id": cid})
            if not conn:
                raise LookupError(f"Connection #{cid} not found")
            return {"ok": True, "connection": conn}
        if action == "delete":
            ok = self._db.delete_connection(cid)
            return {"ok": ok}
        raise ValueError("Invalid action: expected 'list', 'create', 'update', or 'delete'")


_TOOL_SPECS = [
    {
        "name": "analyze_raw",
        "description": "Analyze raw ELM327 text captures, JSON/JSONL session exports, or single raw bus responses offline. Decodes ISO-TP/KWP frames, NRCs, OBD/UDS DTCs, Freeze Frames, I/M Readiness, Mode 06/09, VIN, ECU ident sheets, profile signals with threshold alerts, and app logs.",
        "annotations": _ro_ann(read_only=False, destructive=False, idempotent=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "content": {"type": "string", "description": "Raw ELM327 text (>CMD + responses), JSON export, or JSONL lines."},
                "format": {"type": "string", "enum": ["auto", "elm_text", "jsonl", "json"], "default": "auto"},
                "vehicle_slug": {"type": "string", "description": "Optional vehicle profile slug for signal decoding."},
                "command": {"type": "string", "description": "Default command if content is a bare raw hex response."},
                "include_entries": {"type": "boolean", "default": False},
                "max_entries": {"type": "integer", "default": 200, "minimum": 1, "maximum": 2000},
                "persist_session": {"type": "boolean", "default": False},
                "filename": {"type": "string"},
                "vin": {"type": "string"},
            },
            "required": ["content"],
        },
        "handler": OBDMcpServer._t_analyze_raw,
    },
    {
        "name": "analyze_session",
        "description": "Analyze an existing SQLite diagnostic session by session_id (raw_bus_logs + app_logs). Optionally backfills parsed_json and telemetry_samples (persist_decode=true).",
        "annotations": _ro_ann(read_only=False, destructive=False, idempotent=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "session_id": {"type": "integer"},
                "vehicle_slug": {"type": "string"},
                "include_entries": {"type": "boolean", "default": False},
                "max_entries": {"type": "integer", "default": 200},
                "persist_decode": {"type": "boolean", "default": False},
                "force_redecode": {"type": "boolean", "default": False},
            },
            "required": ["session_id"],
        },
        "handler": OBDMcpServer._t_analyze_session,
    },
    {
        "name": "decode_raw_frames",
        "description": "Parse a raw ELM327 response string into ISO-TP/KWP frames, negative responses (7F <SID> <NRC>), and adapter errors, optionally extracting payload bytes after response_prefix.",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "raw": {"type": "string"},
                "response_prefix": {"type": "string", "description": "Optional hex prefix to strip (e.g. '4105', '62F190')."},
            },
            "required": ["raw"],
        },
        "handler": OBDMcpServer._t_decode_raw_frames,
    },
    {
        "name": "test_signal_decode",
        "description": "Decode a declarative signal definition or existing signal_key from raw ELM327 text or explicit hex data_bytes.",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "signal": {"type": "object", "description": "Declarative signal definition dict."},
                "signal_key": {"type": "string"},
                "vehicle_slug": {"type": "string"},
                "raw": {"type": "string"},
                "data_bytes": {"type": "array", "items": {"type": "string"}},
                "response_prefix": {"type": "string"},
            },
        },
        "handler": OBDMcpServer._t_test_signal_decode,
    },
    {
        "name": "get_status",
        "description": "Get OBD2 Studio server, SQLite active vehicle, OBD bridge connection, and Wi-Fi status.",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {"type": "object", "properties": {}},
        "handler": OBDMcpServer._t_get_status,
    },
    {
        "name": "connect_obd",
        "description": "Connect the OBD bridge in live (TCP ELM327), demo (built-in simulator), relay, or replay (from SQLite session_id) mode.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "mode": {"type": "string", "enum": ["live", "demo", "relay", "replay"], "default": "live"},
                "ip": {"type": "string", "default": "192.168.0.10"},
                "port": {"type": "integer", "default": 35000},
                "vehicle_slug": {"type": "string"},
                "connection_id": {"type": "integer"},
                "replay_session_id": {"type": "integer"},
                "replay_readonly": {"type": "boolean", "default": True},
            },
        },
        "handler": OBDMcpServer._t_connect_obd,
    },
    {
        "name": "disconnect_obd",
        "description": "Disconnect the active OBD bridge, stopping background polling and CSV logging.",
        "annotations": _ro_ann(read_only=False, idempotent=True),
        "inputSchema": {"type": "object", "properties": {}},
        "handler": OBDMcpServer._t_disconnect_obd,
    },
    {
        "name": "get_wifi_status",
        "description": "Check OS Wi-Fi adapter state and visible SSIDs.",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {"type": "object", "properties": {}},
        "handler": OBDMcpServer._t_get_wifi_status,
    },
    {
        "name": "connect_wifi",
        "description": "Connect OS Wi-Fi to an ELM327 adapter SSID (e.g. V-LINK).",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {"ssid": {"type": "string", "default": "V-LINK"}},
        },
        "handler": OBDMcpServer._t_connect_wifi,
    },
    {
        "name": "send_raw_command",
        "description": "Send a single raw AT, OBD-II, or UDS hex command to the connected adapter and return raw + parsed ISO-TP frames. Mutating commands (04, 14, 11, 27, 28, 2E, 2F, 31, 1002, raw TX frames, or O from listen-only) require confirm=true.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "cmd": {"type": "string"},
                "delay": {"type": "number", "default": 0.08, "minimum": 0.0, "maximum": 5.0},
                "confirm": {"type": "boolean", "default": False},
            },
            "required": ["cmd"],
        },
        "handler": OBDMcpServer._t_send_raw_command,
    },
    {
        "name": "send_raw_batch",
        "description": "Execute a sequence of raw commands, optionally targeting a module_code and updating watch_ids. Mutating commands require confirm=true.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "cmds": {"type": "array", "items": {"type": "string"}},
                "delay": {"type": "number", "default": 0.06, "minimum": 0.0, "maximum": 5.0},
                "watch_ids": {"type": "array", "items": {"type": "string"}},
                "module_code": {"type": "string"},
                "confirm": {"type": "boolean", "default": False},
            },
            "required": ["cmds"],
        },
        "handler": OBDMcpServer._t_send_raw_batch,
    },
    {
        "name": "list_pids",
        "description": "List SAE + active vehicle profile signals, categories, and discovered supported_ids.",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {"type": "object", "properties": {}},
        "handler": OBDMcpServer._t_list_pids,
    },
    {
        "name": "set_watch_pids",
        "description": "Set watched sensor keys (watch_ids) for live/demo/replay background polling.",
        "annotations": _ro_ann(read_only=False, idempotent=True),
        "inputSchema": {
            "type": "object",
            "properties": {"ids": {"type": "array", "items": {"type": "string"}}},
            "required": ["ids"],
        },
        "handler": OBDMcpServer._t_set_watch_pids,
    },
    {
        "name": "get_telemetry",
        "description": "Read latest decoded sensor values and 180-point rolling history for watched signals.",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {"type": "object", "properties": {}},
        "handler": OBDMcpServer._t_get_telemetry,
    },
    {
        "name": "scan_all_pids",
        "description": "Perform a one-shot sweep of all supported_ids on the active connection.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {"type": "object", "properties": {}},
        "handler": OBDMcpServer._t_scan_all_pids,
    },
    {
        "name": "read_dtcs",
        "description": "Read MIL status, readiness monitors, Mode 03/07/0A DTCs, and Mode 02 Freeze Frame.",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {"type": "object", "properties": {}},
        "handler": OBDMcpServer._t_read_dtcs,
    },
    {
        "name": "clear_dtcs",
        "description": "Clear standard OBD-II DTCs (Mode 04). Enforces KOEO (0 RPM) guard unless force=true.",
        "annotations": _ro_ann(read_only=False, destructive=True, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {"force": {"type": "boolean", "default": False}},
        },
        "handler": OBDMcpServer._t_clear_dtcs,
    },
    {
        "name": "manage_csv_log",
        "description": "Start or stop CSV telemetry file logging in OBD_LOGS_DIR.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {"action": {"type": "string", "enum": ["start", "stop"]}},
            "required": ["action"],
        },
        "handler": OBDMcpServer._t_manage_csv_log,
    },
    {
        "name": "scanner_readiness",
        "description": "Read I/M Readiness (0101/0141), fuel type (0151), Mode 06 test results, and Mode 09 CVN/IPT.",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "include_mode06": {"type": "boolean", "default": True},
                "include_mode09": {"type": "boolean", "default": True},
                "vehicle_slug": {"type": "string"},
            },
        },
        "handler": OBDMcpServer._t_scanner_readiness,
    },
    {
        "name": "scanner_discover_ecus",
        "description": "Probe CAN/KWP ECUs across the bus and persist newly discovered modules into the active vehicle profile.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "scan_mode": {
                    "type": "string",
                    "enum": ["powertrain_11bit", "standard_can_11bit", "full_11bit_700_7ff", "can_29bit", "kwp2000_legacy"],
                    "default": "powertrain_11bit",
                },
                "bus_protocol": {"type": "string"},
                "timeout_ms": {"type": "integer", "default": 400, "minimum": 50, "maximum": 5000},
            },
        },
        "handler": OBDMcpServer._t_scanner_discover_ecus,
    },
    {
        "name": "scanner_auto_detect",
        "description": "Auto-detect VIN (0902/22F190), fuel type (0151), and ignition type (0101), matching and optionally applying the best vehicle profile.",
        "annotations": _ro_ann(read_only=False, idempotent=True),
        "inputSchema": {
            "type": "object",
            "properties": {"apply_profile": {"type": "boolean", "default": True}},
        },
        "handler": OBDMcpServer._t_scanner_auto_detect,
    },
    {
        "name": "scanner_exec",
        "description": "Execute a vehicle catalog function_code or explicit command list against a target ECU module_code with UDS/OBD/signal decoding.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "function_code": {"type": "string"},
                "commands": {"type": "array", "items": {"type": "string"}},
                "module_code": {"type": "string"},
                "vehicle_slug": {"type": "string"},
            },
        },
        "handler": OBDMcpServer._t_scanner_exec,
    },
    {
        "name": "scanner_ident_sheet",
        "description": "Read ISO 14229 ECU identification DIDs (F180..F19E) for a target module_code.",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "module_code": {"type": "string"},
                "did_list": {"type": "array", "items": {"type": "string"}},
                "session_cmd": {"type": "string"},
                "vehicle_slug": {"type": "string"},
            },
        },
        "handler": OBDMcpServer._t_scanner_ident_sheet,
    },
    {
        "name": "scanner_module_dtcs",
        "description": "Read UDS DTCs (19 02 AF + 19 04 snapshot / 19 06 extended data) or OBD/KWP DTCs for a specific ECU module_code.",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "module_code": {"type": "string"},
                "include_details": {"type": "boolean", "default": True},
                "vehicle_slug": {"type": "string"},
            },
        },
        "handler": OBDMcpServer._t_scanner_module_dtcs,
    },
    {
        "name": "scanner_clear_module_dtcs",
        "description": "Clear UDS DTCs (14 FF FF FF) on a specific ECU module_code. Enforces KOEO (0 RPM) guard unless force=true.",
        "annotations": _ro_ann(read_only=False, destructive=True, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "module_code": {"type": "string"},
                "force": {"type": "boolean", "default": False},
                "vehicle_slug": {"type": "string"},
            },
        },
        "handler": OBDMcpServer._t_scanner_clear_module_dtcs,
    },
    {
        "name": "scanner_did_sweep",
        "description": "Sweep a range of UDS DIDs (start_did..end_did, max 256) on a module_code, optionally saving discovered DIDs to the vehicle catalog.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "module_code": {"type": "string"},
                "start_did": {"type": "string", "default": "F180"},
                "end_did": {"type": "string", "default": "F19F"},
                "delay_ms": {"type": "integer", "default": 40, "minimum": 0, "maximum": 2000},
                "max_count": {"type": "integer", "default": 256, "minimum": 1, "maximum": 256},
                "session_cmd": {"type": "string"},
                "save_to_catalog": {"type": "boolean", "default": False},
                "vehicle_slug": {"type": "string"},
            },
        },
        "handler": OBDMcpServer._t_scanner_did_sweep,
    },
    {
        "name": "list_vehicles",
        "description": "List all configured vehicle profiles and the currently active vehicle slug.",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {"type": "object", "properties": {}},
        "handler": OBDMcpServer._t_list_vehicles,
    },
    {
        "name": "get_vehicle",
        "description": "Resolve and return a complete vehicle profile (with inherited modules, signals, functions, and configs).",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {
            "type": "object",
            "properties": {"vehicle_slug": {"type": "string"}},
        },
        "handler": OBDMcpServer._t_get_vehicle,
    },
    {
        "name": "select_vehicle",
        "description": "Switch the active vehicle profile in SQLite and OBDBridge.",
        "annotations": _ro_ann(read_only=False, idempotent=True),
        "inputSchema": {
            "type": "object",
            "properties": {"vehicle_slug": {"type": "string"}},
            "required": ["vehicle_slug"],
        },
        "handler": OBDMcpServer._t_select_vehicle,
    },
    {
        "name": "manage_vehicle",
        "description": "Create, update, clone, or delete a vehicle profile.",
        "annotations": _ro_ann(read_only=False, destructive=True, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["create", "update", "clone", "delete"]},
                "vehicle_slug": {"type": "string"},
                "data": {"type": "object"},
                "new_slug": {"type": "string"},
                "name": {"type": "string"},
                "extends_slug": {"type": "string"},
                "copy_items": {"type": "boolean", "default": False},
            },
            "required": ["action"],
        },
        "handler": OBDMcpServer._t_manage_vehicle,
    },
    {
        "name": "manage_vehicle_item",
        "description": "Create, update, or delete a module, signal, function, or config belonging to a vehicle profile.",
        "annotations": _ro_ann(read_only=False, destructive=True, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "vehicle_slug": {"type": "string"},
                "kind": {"type": "string", "enum": ["module", "signal", "function", "config"]},
                "action": {"type": "string", "enum": ["create", "update", "delete"]},
                "item_key": {"type": "string"},
                "data": {"type": "object"},
            },
            "required": ["vehicle_slug", "kind", "action"],
        },
        "handler": OBDMcpServer._t_manage_vehicle_item,
    },
    {
        "name": "import_obdb_signalset",
        "description": "Import an OBDb signalsets/v3 JSON definition into a vehicle profile.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "vehicle_slug": {"type": "string"},
                "signalset": {"type": "object"},
                "base_slug": {"type": "string"},
                "vehicle_name": {"type": "string"},
            },
            "required": ["vehicle_slug", "signalset"],
        },
        "handler": OBDMcpServer._t_import_obdb_signalset,
    },
    {
        "name": "import_dbc",
        "description": "Parse a Vector .dbc file/text and import passive CAN bus signals into a vehicle profile.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "vehicle_slug": {"type": "string"},
                "dbc_text": {"type": "string"},
                "module_code": {"type": "string", "default": "CAN_MON"},
                "base_slug": {"type": "string"},
                "vehicle_name": {"type": "string"},
            },
            "required": ["vehicle_slug", "dbc_text"],
        },
        "handler": OBDMcpServer._t_import_dbc,
    },
    {
        "name": "diff_can_windows",
        "description": "Compare two time windows on passive CAN frames, detect rolling counters/checksums, and rank changed bits/bytes/words.",
        "annotations": _ro_ann(read_only=True, idempotent=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "session_id": {"type": "integer"},
                "content": {"type": "string"},
                "window_a": {"type": "array", "items": {"type": "number"}, "minItems": 2, "maxItems": 2},
                "window_b": {"type": "array", "items": {"type": "number"}, "minItems": 2, "maxItems": 2},
                "min_change_ratio": {"type": "number", "default": 0.5},
                "ignore_counters": {"type": "boolean", "default": True},
                "ignore_checksums": {"type": "boolean", "default": True},
            },
            "required": ["window_a", "window_b"],
        },
        "handler": OBDMcpServer._t_diff_can_windows,
    },
    {
        "name": "export_dbc",
        "description": "Export a vehicle profile's CAN:<ID> signals as a Vector .dbc file string.",
        "annotations": _ro_ann(read_only=True, idempotent=True),
        "inputSchema": {
            "type": "object",
            "properties": {"vehicle_slug": {"type": "string"}},
            "required": ["vehicle_slug"],
        },
        "handler": OBDMcpServer._t_export_dbc,
    },
    {
        "name": "generate_can_codec",
        "description": "Generate zero-dependency Python or JavaScript CAN frame decoder/encoder code with optional integrity helpers.",
        "annotations": _ro_ann(read_only=True, idempotent=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "vehicle_slug": {"type": "string"},
                "language": {"type": "string", "enum": ["python", "javascript"], "default": "python"},
                "integrity_rules": {"type": "object"},
            },
            "required": ["vehicle_slug"],
        },
        "handler": OBDMcpServer._t_generate_can_codec,
    },
    {
        "name": "uds_control_status",
        "description": "Inspect active UDS bidirectional session, active 0x2F IO overrides, 0x2E backups, telemetry interlock snapshot, and optional WiCAN status.",
        "annotations": _ro_ann(read_only=True, idempotent=True),
        "inputSchema": {
            "type": "object",
            "properties": {"wican_url": {"type": "string"}},
        },
        "handler": OBDMcpServer._t_uds_control_status,
    },
    {
        "name": "uds_probe_capabilities",
        "description": "Non-destructively probe UDS routine (31 03) or IO control (2F 00) capability via NRC classification. Never sends 31 01 or 2F 03.",
        "annotations": _ro_ann(read_only=True, idempotent=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": ["routine", "io_control"], "default": "routine"},
                "ids": {"type": "array", "items": {"type": "string"}},
                "module_code": {"type": "string"},
                "vehicle_slug": {"type": "string"},
            },
            "required": ["ids"],
        },
        "handler": OBDMcpServer._t_uds_probe_capabilities,
    },
    {
        "name": "uds_io_control",
        "description": "Send ISO 14229 service 0x2F (InputOutputControlByIdentifier) with telemetry safety interlocks. Active overrides require confirm=true.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "did": {"type": "string"},
                "control_param": {"type": "string", "enum": ["return_control", "reset_to_default", "freeze_current", "short_term_adjust"]},
                "option_bytes": {"type": "string"},
                "module_code": {"type": "string"},
                "preconditions": {"type": "object"},
                "confirm": {"type": "boolean", "default": False},
                "force": {"type": "boolean", "default": False},
            },
            "required": ["did", "control_param"],
        },
        "handler": OBDMcpServer._t_uds_io_control,
    },
    {
        "name": "uds_routine_control",
        "description": "Send ISO 14229 service 0x31 (RoutineControl) with telemetry safety interlocks. Starting a routine requires confirm=true.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "routine_id": {"type": "string"},
                "subfunction": {"type": "string", "enum": ["start", "stop", "results"]},
                "option_bytes": {"type": "string"},
                "module_code": {"type": "string"},
                "preconditions": {"type": "object"},
                "confirm": {"type": "boolean", "default": False},
                "force": {"type": "boolean", "default": False},
            },
            "required": ["routine_id", "subfunction"],
        },
        "handler": OBDMcpServer._t_uds_routine_control,
    },
    {
        "name": "uds_write_did",
        "description": "Write an ISO 14229 DID (0x2E) after automatically backing up current value via 0x22. Requires confirm=true.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "did": {"type": "string"},
                "data_bytes": {"type": "string"},
                "module_code": {"type": "string"},
                "preconditions": {"type": "object"},
                "backup": {"type": "boolean", "default": True},
                "confirm": {"type": "boolean", "default": False},
                "force": {"type": "boolean", "default": False},
            },
            "required": ["did", "data_bytes"],
        },
        "handler": OBDMcpServer._t_uds_write_did,
    },
    {
        "name": "autofill_vin",
        "description": "Decode a 17-char VIN via NHTSA vPIC and offline WMI/catalog fallback, optionally applying specs to a vehicle_slug.",
        "annotations": _ro_ann(read_only=False, idempotent=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "vin": {"type": "string"},
                "apply": {"type": "boolean", "default": False},
                "vehicle_slug": {"type": "string"},
            },
            "required": ["vin"],
        },
        "handler": OBDMcpServer._t_autofill_vin,
    },
    {
        "name": "search_reference_catalog",
        "description": "Search offline vehicle reference catalog for makes, models, or engines.",
        "annotations": _ro_ann(read_only=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": ["makes", "models", "engines"], "default": "makes"},
                "make": {"type": "string"},
                "model": {"type": "string"},
                "year": {"type": "integer"},
            },
        },
        "handler": OBDMcpServer._t_search_reference_catalog,
    },
    {
        "name": "manage_views",
        "description": "Get or save dashboard custom_views for a vehicle profile.",
        "annotations": _ro_ann(read_only=False, idempotent=True),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["get", "save"], "default": "get"},
                "vehicle_slug": {"type": "string"},
                "views": {"type": "array", "items": {"type": "object"}},
            },
        },
        "handler": OBDMcpServer._t_manage_views,
    },
    {
        "name": "manage_sessions",
        "description": "List, inspect, update, delete, import JSONL, export (json/jsonl/csv/app_jsonl), replay, or read raw_logs/samples for diagnostic sessions.",
        "annotations": _ro_ann(read_only=False, destructive=True, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "get", "update", "delete", "import_jsonl", "export", "replay", "raw_logs", "samples"],
                    "default": "list",
                },
                "session_id": {"type": "integer"},
                "limit": {"type": "integer"},
                "offset": {"type": "integer"},
                "format": {"type": "string", "enum": ["json", "jsonl", "csv", "app_jsonl"], "default": "json"},
                "content": {"type": "string"},
                "filename": {"type": "string"},
                "vehicle_slug": {"type": "string"},
                "vin": {"type": "string"},
                "finalize": {"type": "boolean"},
                "app_logs": {"type": "array", "items": {"type": "object"}},
                "replay_readonly": {"type": "boolean", "default": True},
                "data": {"type": "object"},
            },
        },
        "handler": OBDMcpServer._t_manage_sessions,
    },
    {
        "name": "manage_app_logs",
        "description": "Read live in-memory Python execution logs or read/append structured app_logs for a diagnostic session.",
        "annotations": _ro_ann(read_only=False, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["get_live", "get_session", "append_session"], "default": "get_live"},
                "session_id": {"type": "integer"},
                "limit": {"type": "integer", "default": 500},
                "level": {"type": "string"},
                "scope": {"type": "string"},
                "logs": {"type": "array", "items": {"type": "object"}},
                "content": {"type": "string"},
            },
        },
        "handler": OBDMcpServer._t_manage_app_logs,
    },
    {
        "name": "manage_connections",
        "description": "List, create, update, or delete saved OBD adapter connection profiles.",
        "annotations": _ro_ann(read_only=False, destructive=True, idempotent=False),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "create", "update", "delete"], "default": "list"},
                "connection_id": {"type": "integer"},
                "data": {"type": "object"},
            },
        },
        "handler": OBDMcpServer._t_manage_connections,
    },
]

_TOOLS_BY_NAME = {spec["name"]: spec for spec in _TOOL_SPECS}

_RESOURCES = [
    {"uri": "obd2://status", "name": "Server & Bridge Status", "mimeType": "application/json", "description": "Current bridge connection, active vehicle, and Wi-Fi status."},
    {"uri": "obd2://vehicles", "name": "Vehicle Profiles", "mimeType": "application/json", "description": "Configured vehicle profiles and active slug."},
    {"uri": "obd2://sessions", "name": "Diagnostic Sessions", "mimeType": "application/json", "description": "Recent SQLite diagnostic sessions."},
    {"uri": "obd2://catalog/pids", "name": "SAE PID Catalog", "mimeType": "application/json", "description": "Built-in SAE J1979 sensor catalog and categories."},
    {"uri": "obd2://api-usage", "name": "API & MCP Usage Guide", "mimeType": "text/markdown", "description": "Usage documentation for AI agents and REST callers."},
]

_PROMPTS = [
    {
        "name": "analyze_raw_log",
        "description": "Guide the AI through analyzing a raw ELM327 text dump or JSONL capture with OBD2 Studio.",
        "arguments": [
            {"name": "raw_content", "description": "Raw ELM327 text or JSONL capture", "required": True},
            {"name": "vehicle_slug", "description": "Optional vehicle profile slug", "required": False},
        ],
    },
    {
        "name": "diagnose_session",
        "description": "Inspect a stored SQLite diagnostic session (raw frames, DTCs, alerts, and app logs).",
        "arguments": [
            {"name": "session_id", "description": "SQLite diagnostic session ID", "required": True},
        ],
    },
    {
        "name": "live_vehicle_triage",
        "description": "Step-by-step live ECU triage workflow (connect, auto-detect VIN/profile, readiness, DTCs, telemetry).",
        "arguments": [
            {"name": "mode", "description": "live or demo", "required": False},
        ],
    },
]


def _render_prompt(name, args):
    if name == "analyze_raw_log":
        raw_content = args.get("raw_content", "")
        slug = args.get("vehicle_slug", "")
        hint = f" using vehicle_slug='{slug}'" if slug else ""
        return {
            "description": "Analyze raw OBD-II/UDS capture and summarize faults, alerts, and anomalies.",
            "messages": [
                {
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": (
                            f"Call `analyze_raw`{hint} on the raw capture below, then summarize: "
                            "(1) detected VIN/vehicle profile, (2) confirmed/pending/UDS DTCs & Freeze Frame, "
                            "(3) signal threshold alerts & anomalies, and (4) NRC/bus errors.\n\n"
                            f"{raw_content}"
                        ),
                    },
                }
            ],
        }
    if name == "diagnose_session":
        sid = args.get("session_id", "")
        return {
            "description": "Analyze a stored diagnostic session.",
            "messages": [
                {
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": (
                            f"Call `analyze_session(session_id={sid}, include_entries=false)` and "
                            "`manage_app_logs(action='get_session', session_id="
                            f"{sid})` to produce a full root-cause diagnostic summary."
                        ),
                    },
                }
            ],
        }
    if name == "live_vehicle_triage":
        mode = args.get("mode", "demo")
        return {
            "description": "Run a safe non-destructive live/demo triage sequence.",
            "messages": [
                {
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": (
                            f"1. Call `connect_obd(mode='{mode}')`. "
                            "2. Call `scanner_auto_detect()`. "
                            "3. Call `scanner_readiness()` and `read_dtcs()`. "
                            "4. Call `scan_all_pids()`. "
                            "5. Summarize findings without clearing DTCs unless explicitly asked."
                        ),
                    },
                }
            ],
        }
    return None


def build_ai_capabilities(auth_required=False, auth_all=False):
    """Returns a machine-readable overview of OBD2 Studio MCP tools, resources, and AI HTTP endpoints."""
    return {
        "ok": True,
        "server": SERVER_INFO,
        "protocol_versions": list(SUPPORTED_PROTOCOL_VERSIONS),
        "mcp_endpoint": "/mcp",
        "openapi_endpoint": "/api/openapi.json",
        "auth": {
            "mcp_token_configured": bool(auth_required),
            "api_auth_all": bool(auth_all),
            "schemes": ["Authorization: Bearer <OBD_API_TOKEN>", "X-API-Key: <OBD_API_TOKEN>"],
        },
        "ai_endpoints": [
            {"method": "POST", "path": "/api/analyze/raw", "description": "Offline raw ELM327/JSON/JSONL diagnostic analyzer"},
            {"method": "GET", "path": "/api/sessions/{id}/analyze", "description": "Analyze an existing SQLite session"},
            {"method": "POST", "path": "/api/sessions/{id}/analyze", "description": "Analyze session and optionally backfill telemetry_samples"},
            {"method": "GET", "path": "/api/openapi.json", "description": "OpenAPI 3.1.0 specification"},
            {"method": "POST", "path": "/mcp", "description": "MCP Streamable HTTP JSON-RPC 2.0 endpoint"},
        ],
        "mcp_tools": [
            {
                "name": s["name"],
                "description": s["description"],
                "annotations": s["annotations"],
                "inputSchema": s["inputSchema"],
            }
            for s in _TOOL_SPECS
        ],
        "mcp_resources": _RESOURCES,
        "mcp_prompts": _PROMPTS,
    }


def build_openapi_spec(server_url="/"):
    """Generates an OpenAPI 3.1.0 specification covering OBD2 Studio REST and MCP endpoints."""
    def op(summary, tag, req_body=None, params=None, responses=None):
        entry = {
            "summary": summary,
            "tags": [tag],
            "responses": responses or {"200": {"description": "JSON response"}},
        }
        if params:
            entry["parameters"] = params
        if req_body is not None:
            entry["requestBody"] = {
                "required": True,
                "content": {"application/json": {"schema": req_body}},
            }
        return entry

    slug_param = {"name": "slug", "in": "path", "required": True, "schema": {"type": "string"}}
    sid_param = {"name": "session_id", "in": "path", "required": True, "schema": {"type": "integer"}}
    cid_param = {"name": "connection_id", "in": "path", "required": True, "schema": {"type": "integer"}}

    paths = {
        "/mcp": {
            "get": op("MCP endpoint metadata", "AI & MCP"),
            "post": op(
                "MCP JSON-RPC 2.0 Streamable HTTP endpoint (exposes all tools, resources, and prompts)",
                "AI & MCP",
                req_body={
                    "type": "object",
                    "properties": {
                        "jsonrpc": {"type": "string", "example": "2.0"},
                        "id": {"type": ["integer", "string"]},
                        "method": {"type": "string", "example": "tools/list"},
                        "params": {"type": "object"},
                    },
                    "required": ["jsonrpc", "method"],
                },
            ),
        },
        "/api/openapi.json": {"get": op("OpenAPI 3.1 specification", "AI & MCP")},
        "/api/ai/capabilities": {"get": op("MCP tool schemas and AI endpoints manifest", "AI & MCP")},
        "/api/analyze/raw": {
            "post": op(
                "Analyze raw ELM327 text, JSON, or JSONL capture offline",
                "AI & Raw Analysis",
                req_body={
                    "type": "object",
                    "properties": {
                        "content": {"type": "string"},
                        "format": {"type": "string", "enum": ["auto", "elm_text", "jsonl", "json"]},
                        "vehicle_slug": {"type": "string"},
                        "command": {"type": "string"},
                        "include_entries": {"type": "boolean"},
                        "max_entries": {"type": "integer"},
                        "persist_session": {"type": "boolean"},
                        "filename": {"type": "string"},
                        "vin": {"type": "string"},
                    },
                    "required": ["content"],
                },
            )
        },
        "/api/sessions/{session_id}/analyze": {
            "get": op("Analyze an existing SQLite diagnostic session", "AI & Raw Analysis", params=[sid_param]),
            "post": op(
                "Analyze an existing SQLite diagnostic session (with optional persist_decode backfill)",
                "AI & Raw Analysis",
                params=[sid_param],
                req_body={
                    "type": "object",
                    "properties": {
                        "vehicle_slug": {"type": "string"},
                        "include_entries": {"type": "boolean"},
                        "max_entries": {"type": "integer"},
                        "persist_decode": {"type": "boolean"},
                        "force_redecode": {"type": "boolean"},
                    },
                },
            ),
        },
        "/api/status": {"get": op("Server, SQLite, OBD bridge, and Wi-Fi status", "Bridge & Telemetry")},
        "/api/wifi": {"get": op("List Wi-Fi status and visible SSIDs", "Bridge & Telemetry")},
        "/api/wifi/connect": {"post": op("Connect Wi-Fi to an ELM327 SSID", "Bridge & Telemetry", req_body={"type": "object", "properties": {"ssid": {"type": "string"}}})},
        "/api/connect": {"post": op("Connect OBD bridge (live, demo, relay, replay)", "Bridge & Telemetry", req_body={"type": "object"})},
        "/api/disconnect": {"post": op("Disconnect OBD bridge", "Bridge & Telemetry", req_body={"type": "object"})},
        "/api/pids": {"get": op("List SAE + active vehicle signals and supported PIDs", "Bridge & Telemetry")},
        "/api/watch": {"post": op("Set watched sensor IDs for polling", "Bridge & Telemetry", req_body={"type": "object", "properties": {"ids": {"type": "array", "items": {"type": "string"}}}})},
        "/api/telemetry": {"get": op("Read latest sensor values and 180-point history", "Bridge & Telemetry")},
        "/api/scan-all": {"get": op("One-shot sweep of all supported PIDs", "Bridge & Telemetry")},
        "/api/dtcs": {"get": op("Read MIL, monitors, Mode 03/07/0A DTCs, and Mode 02 Freeze Frame", "DTCs")},
        "/api/dtcs/clear": {"post": op("Clear OBD-II DTCs (Mode 04, KOEO guarded)", "DTCs", req_body={"type": "object", "properties": {"force": {"type": "boolean"}}})},
        "/api/raw": {"post": op("Execute raw AT/OBD/UDS command", "Bus Raw", req_body={"type": "object", "properties": {"cmd": {"type": "string"}, "delay": {"type": "number"}}})},
        "/api/batch": {"post": op("Execute batch of commands with optional module switch", "Bus Raw", req_body={"type": "object", "properties": {"cmds": {"type": "array", "items": {"type": "string"}}, "delay": {"type": "number"}, "module_code": {"type": "string"}, "watch_ids": {"type": "array", "items": {"type": "string"}}}})},
        "/api/log/start": {"post": op("Start CSV telemetry logging", "Logging", req_body={"type": "object"})},
        "/api/log/stop": {"post": op("Stop CSV telemetry logging", "Logging", req_body={"type": "object"})},
        "/api/views": {
            "get": op("Get custom dashboard views", "Views"),
            "post": op("Save custom dashboard views", "Views", req_body={"type": "object", "properties": {"views": {"type": "array", "items": {"type": "object"}}}}),
        },
        "/api/scanner/readiness": {
            "get": op("Read I/M readiness, Mode 06, and Mode 09", "ECU Scanner"),
            "post": op("Read I/M readiness, Mode 06, and Mode 09", "ECU Scanner", req_body={"type": "object"}),
        },
        "/api/scanner/discover-ecus": {"post": op("Discover CAN/KWP ECU modules", "ECU Scanner", req_body={"type": "object"})},
        "/api/scanner/auto-detect": {"post": op("Auto-detect VIN and match vehicle profile", "ECU Scanner", req_body={"type": "object"})},
        "/api/scanner/exec": {"post": op("Execute vehicle function or command list on a module", "ECU Scanner", req_body={"type": "object"})},
        "/api/scanner/ident-sheet": {"post": op("Read ISO 14229 F180..F19E identification sheet", "ECU Scanner", req_body={"type": "object"})},
        "/api/scanner/module-dtcs": {"post": op("Read module UDS/OBD/KWP DTCs and snapshots", "ECU Scanner", req_body={"type": "object"})},
        "/api/scanner/module-clear-dtcs": {"post": op("Clear module UDS DTCs (KOEO guarded)", "ECU Scanner", req_body={"type": "object"})},
        "/api/scanner/did-sweep": {"post": op("Sweep UDS DID range (max 256)", "ECU Scanner", req_body={"type": "object"})},
        "/api/signals/test-decode": {"post": op("Test signal decoding from raw hex or bytes", "Vehicles & Signals", req_body={"type": "object"})},
        "/api/reference/makes": {"get": op("List offline reference vehicle makes", "Reference Catalog")},
        "/api/reference/models": {"get": op("List offline reference vehicle models", "Reference Catalog")},
        "/api/reference/engines": {"get": op("List offline reference vehicle engines", "Reference Catalog")},
        "/api/vehicles": {
            "get": op("List all vehicle profiles", "Vehicles & Signals"),
            "post": op("Create a new vehicle profile", "Vehicles & Signals", req_body={"type": "object"}),
        },
        "/api/vehicles/select": {"post": op("Select active vehicle profile", "Vehicles & Signals", req_body={"type": "object", "properties": {"slug": {"type": "string"}}})},
        "/api/vehicles/autofill-vin": {"post": op("Decode VIN via NHTSA vPIC and offline WMI/catalog", "Vehicles & Signals", req_body={"type": "object", "properties": {"vin": {"type": "string"}, "apply": {"type": "boolean"}, "vehicle_slug": {"type": "string"}}})},
        "/api/vehicles/{slug}": {
            "get": op("Get resolved vehicle profile", "Vehicles & Signals", params=[slug_param]),
            "put": op("Update vehicle profile", "Vehicles & Signals", params=[slug_param], req_body={"type": "object"}),
            "delete": op("Delete non-system vehicle profile", "Vehicles & Signals", params=[slug_param]),
        },
        "/api/vehicles/{slug}/clone": {"post": op("Clone vehicle profile", "Vehicles & Signals", params=[slug_param], req_body={"type": "object"})},
        "/api/vehicles/{slug}/import-obdb": {"post": op("Import OBDb v3 signalset", "Vehicles & Signals", params=[slug_param], req_body={"type": "object"})},
        "/api/vehicles/{slug}/modules": {"get": op("List modules", "Vehicles & Signals", params=[slug_param]), "post": op("Upsert module", "Vehicles & Signals", params=[slug_param], req_body={"type": "object"})},
        "/api/vehicles/{slug}/signals": {"get": op("List signals", "Vehicles & Signals", params=[slug_param]), "post": op("Upsert signal", "Vehicles & Signals", params=[slug_param], req_body={"type": "object"})},
        "/api/vehicles/{slug}/functions": {"get": op("List functions", "Vehicles & Signals", params=[slug_param]), "post": op("Upsert function", "Vehicles & Signals", params=[slug_param], req_body={"type": "object"})},
        "/api/vehicles/{slug}/configs": {"get": op("List configs", "Vehicles & Signals", params=[slug_param]), "post": op("Upsert config", "Vehicles & Signals", params=[slug_param], req_body={"type": "object"})},
        "/api/connections": {"get": op("List saved connections", "Connections"), "post": op("Create connection", "Connections", req_body={"type": "object"})},
        "/api/connections/{connection_id}": {"put": op("Update connection", "Connections", params=[cid_param], req_body={"type": "object"}), "delete": op("Delete connection", "Connections", params=[cid_param])},
        "/api/app-logs": {"get": op("Get live in-memory Python execution logs", "Logging")},
        "/api/sessions": {"get": op("List diagnostic sessions", "Sessions")},
        "/api/sessions/import-jsonl": {"post": op("Import or chunk-append JSONL session and app_logs", "Sessions", req_body={"type": "object"})},
        "/api/sessions/{session_id}": {
            "get": op("Get session details", "Sessions", params=[sid_param]),
            "put": op("Update session metadata", "Sessions", params=[sid_param], req_body={"type": "object"}),
            "delete": op("Delete session", "Sessions", params=[sid_param]),
        },
        "/api/sessions/{session_id}/raw": {"get": op("Get paginated raw bus logs", "Sessions", params=[sid_param])},
        "/api/sessions/{session_id}/samples": {"get": op("Get paginated decoded telemetry samples", "Sessions", params=[sid_param])},
        "/api/sessions/{session_id}/app-logs": {
            "get": op("Get session execution logs", "Sessions", params=[sid_param]),
            "post": op("Append structured app_logs to session", "Sessions", params=[sid_param], req_body={"type": "object"}),
        },
        "/api/sessions/{session_id}/export": {"get": op("Export session as json, jsonl, csv, or app_jsonl", "Sessions", params=[sid_param])},
        "/api/sessions/{session_id}/replay": {"post": op("Activate session replay mode on bridge", "Sessions", params=[sid_param], req_body={"type": "object"})},
    }

    return {
        "openapi": "3.1.0",
        "info": {
            "title": "OBD2 Studio API & MCP",
            "version": SERVER_INFO["version"],
            "description": "REST API + Streamable HTTP MCP interface for OBD2 Studio diagnostics, raw capture analysis, multi-vehicle catalog management, and ECU scanning.",
        },
        "servers": [{"url": server_url}],
        "components": {
            "securitySchemes": {
                "BearerAuth": {"type": "http", "scheme": "bearer"},
                "ApiKeyAuth": {"type": "apiKey", "in": "header", "name": "X-API-Key"},
            }
        },
        "paths": paths,
    }


def run_stdio_loop(mcp_server, stdin=None, stdout=None):
    """Runs newline-delimited JSON-RPC 2.0 MCP loop over stdin/stdout."""
    in_stream = stdin or sys.stdin
    out_stream = stdout or sys.stdout
    for line in in_stream:
        stripped = line.strip()
        if not stripped:
            continue
        try:
            payload = json.loads(stripped)
        except Exception as exc:
            resp = _jsonrpc_err(None, -32700, f"Parse error: {exc}")
        else:
            resp = mcp_server.handle_jsonrpc(payload)
        if resp is not None:
            out_stream.write(json.dumps(resp, ensure_ascii=False, default=str) + "\n")
            out_stream.flush()


def main(argv=None):
    parser = argparse.ArgumentParser(description="OBD2 Studio MCP Server (stdio local or remote HTTP proxy)")
    parser.add_argument(
        "--url",
        default=os.environ.get("OBD_STUDIO_URL", ""),
        help="Optional remote OBD2 Studio base URL (e.g. https://obd2.cognifycl.online) to proxy /mcp calls.",
    )
    parser.add_argument(
        "--token",
        default=os.environ.get("OBD_API_TOKEN", ""),
        help="Optional bearer token (defaults to OBD_API_TOKEN env var).",
    )
    args = parser.parse_args(argv)
    server = OBDMcpServer(remote_url=args.url or None, api_token=args.token or None)
    run_stdio_loop(server)


if __name__ == "__main__":
    main()
