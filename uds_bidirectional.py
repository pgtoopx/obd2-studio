"""Safe ISO 14229 UDS bidirectional control engine and WiCAN status checker."""

import json
import os
import re
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from protocol_frames import describe_nrc, extract_response_payload, parse_elm_frames


IO_CONTROL_PARAMS = {
    "return_control": 0x00,
    "00": 0x00,
    "reset_to_default": 0x01,
    "01": 0x01,
    "freeze_current": 0x02,
    "02": 0x02,
    "short_term_adjust": 0x03,
    "03": 0x03,
}

ROUTINE_SUBFUNCTIONS = {
    "start": 0x01,
    "01": 0x01,
    "stop": 0x02,
    "02": 0x02,
    "results": 0x03,
    "request_results": 0x03,
    "03": 0x03,
}

_NRC_STATUS_MAP = {
    0x11: ("service_not_supported", False),
    0x12: ("subfunction_not_supported", False),
    0x13: ("invalid_length", False),
    0x21: ("busy_repeat", True),
    0x22: ("conditions_not_correct", True),
    0x24: ("request_sequence_error", True),
    0x31: ("out_of_range", False),
    0x33: ("security_required", True),
    0x35: ("invalid_key", True),
    0x36: ("attempts_exceeded", True),
    0x37: ("time_delay_active", True),
    0x78: ("response_pending", True),
    0x7E: ("subfunction_not_supported_in_session", True),
    0x7F: ("service_not_supported_in_session", True),
}

_HEX_CLEAN_RE = re.compile(r"^[0-9A-F]+$")


def _normalize_id_hex(raw_id, width=4, label="ID"):
    s = re.sub(r"[\s_]+", "", str(raw_id or "").strip().upper())
    if s.startswith("0X"):
        s = s[2:]
    if not s or not _HEX_CLEAN_RE.match(s) or len(s) > width:
        raise ValueError(f"Invalid {label}: {raw_id!r} (expected up to {width} hex chars)")
    return s.zfill(width)


def _normalize_bytes_hex(data_bytes, allow_empty=True):
    if data_bytes is None:
        if allow_empty:
            return ""
        raise ValueError("Payload bytes cannot be empty")
    if isinstance(data_bytes, (bytes, bytearray)):
        if not data_bytes and not allow_empty:
            raise ValueError("Payload bytes cannot be empty")
        return bytes(data_bytes).hex().upper()
    if isinstance(data_bytes, str):
        s = re.sub(r"[\s,:_-]+", "", data_bytes.strip().upper())
        if s.startswith("0X"):
            s = s[2:]
        if not s:
            if allow_empty:
                return ""
            raise ValueError("Payload bytes cannot be empty")
        if len(s) % 2 != 0 or not _HEX_CLEAN_RE.match(s):
            raise ValueError(f"Invalid hex payload: {data_bytes!r}")
        return s
    if isinstance(data_bytes, (list, tuple)):
        parts = []
        for item in data_bytes:
            if isinstance(item, int) and not isinstance(item, bool):
                if not (0 <= item <= 255):
                    raise ValueError(f"Byte out of range: {item}")
                parts.append(f"{item:02X}")
            else:
                b = str(item).strip().upper().replace("0X", "")
                if len(b) == 1:
                    b = f"0{b}"
                if len(b) != 2 or not _HEX_CLEAN_RE.match(b):
                    raise ValueError(f"Invalid byte token: {item!r}")
                parts.append(b)
        if not parts and not allow_empty:
            raise ValueError("Payload bytes cannot be empty")
        return "".join(parts)
    raise ValueError(f"Unsupported payload type: {type(data_bytes).__name__}")


def build_io_control_cmd(did, control_param, option_bytes=None):
    """Build ISO 14229 service 0x2F (InputOutputControlByIdentifier) hex request."""
    did_hex = _normalize_id_hex(did, width=4, label="DID")
    key = str(control_param or "").strip().lower()
    if key not in IO_CONTROL_PARAMS:
        raise ValueError(f"Unknown 0x2F control_param: {control_param!r}")
    cp = IO_CONTROL_PARAMS[key]
    opts_hex = _normalize_bytes_hex(option_bytes, allow_empty=True)
    return f"2F{did_hex}{cp:02X}{opts_hex}"


def build_routine_control_cmd(routine_id, subfunction, option_bytes=None):
    """Build ISO 14229 service 0x31 (RoutineControl) hex request."""
    rid_hex = _normalize_id_hex(routine_id, width=4, label="routine_id")
    key = str(subfunction or "").strip().lower()
    if key not in ROUTINE_SUBFUNCTIONS:
        raise ValueError(f"Unknown 0x31 subfunction: {subfunction!r}")
    sf = ROUTINE_SUBFUNCTIONS[key]
    opts_hex = _normalize_bytes_hex(option_bytes, allow_empty=True)
    return f"31{sf:02X}{rid_hex}{opts_hex}"


def build_write_did_cmd(did, data_bytes):
    """Build ISO 14229 service 0x2E (WriteDataByIdentifier) hex request."""
    did_hex = _normalize_id_hex(did, width=4, label="DID")
    payload_hex = _normalize_bytes_hex(data_bytes, allow_empty=False)
    return f"2E{did_hex}{payload_hex}"


def build_security_access_seed_cmd(level=1):
    """Build ISO 14229 service 0x27 requestSeed command (odd level)."""
    lvl = int(level)
    if not (1 <= lvl <= 0x7D) or (lvl % 2 == 0):
        raise ValueError(f"SecurityAccess requestSeed level must be odd (1..0x7D), got {level!r}")
    return f"27{lvl:02X}"


def build_security_access_key_cmd(level, key_bytes):
    """Build ISO 14229 service 0x27 sendKey command (even level)."""
    lvl = int(level)
    if not (2 <= lvl <= 0x7E) or (lvl % 2 != 0):
        raise ValueError(f"SecurityAccess sendKey level must be even (2..0x7E), got {level!r}")
    key_hex = _normalize_bytes_hex(key_bytes, allow_empty=False)
    return f"27{lvl:02X}{key_hex}"


def decode_uds_control_response(service_sid, raw_text, expected_id=None):
    """Decode a UDS control reply (0x2F, 0x31, 0x2E, 0x27, 0x10, 0x3E) with NRC classification."""
    sid_int = int(service_sid, 16) if isinstance(service_sid, str) else int(service_sid)
    pos_sid = f"{(sid_int + 0x40) & 0xFF:02X}"
    prefix = pos_sid
    exp_hex = None
    if expected_id and sid_int in (0x2F, 0x2E):
        exp_hex = _normalize_id_hex(expected_id, width=4, label="DID")
        prefix = f"{pos_sid}{exp_hex}"

    payload, frame_or_nrc, parsed = extract_response_payload(raw_text, expected_prefix_hex=prefix)
    # Also accept positive 0x31 replies (`71 <sf> <rid_hi> <rid_lo> ...`)
    if not payload and sid_int == 0x31 and parsed["frames"]:
        for fr in parsed["frames"]:
            if not fr["is_negative"] and fr["payload"] and fr["payload"][0] == "71":
                payload = fr["payload"][1:]
                frame_or_nrc = fr
                break

    if isinstance(frame_or_nrc, dict) and frame_or_nrc.get("nrc"):
        nrc_info = frame_or_nrc["nrc"]
        nrc_hex = nrc_info["nrc"] if isinstance(nrc_info, dict) else str(nrc_info)
        nrc_int = int(nrc_hex, 16)
        status, likely_supported = _NRC_STATUS_MAP.get(nrc_int, ("negative_response", True))
        return {
            "ok": False,
            "service_sid": f"{sid_int:02X}",
            "status": status,
            "nrc": nrc_hex,
            "nrc_description": describe_nrc(nrc_int),
            "likely_supported": likely_supported,
            "raw": raw_text or "",
        }

    if isinstance(frame_or_nrc, dict) and "payload" in frame_or_nrc:
        out = {
            "ok": True,
            "service_sid": f"{sid_int:02X}",
            "status": "positive",
            "likely_supported": True,
            "rx_id": frame_or_nrc.get("rx_id"),
            "payload_hex": "".join(payload),
            "raw": raw_text or "",
        }
        if sid_int == 0x2F and payload:
            out["control_param"] = payload[0]
            out["data_hex"] = "".join(payload[1:])
        elif sid_int == 0x31 and len(payload) >= 3:
            out["subfunction"] = payload[0]
            out["routine_id"] = "".join(payload[1:3])
            out["data_hex"] = "".join(payload[3:])
        else:
            out["data_hex"] = "".join(payload)
        return out

    # Check if there was any generic negative response even for another SID
    if parsed.get("negative_responses"):
        nrc = parsed["negative_responses"][0]
        nrc_int = int(nrc["nrc"], 16)
        status, likely_supported = _NRC_STATUS_MAP.get(nrc_int, ("negative_response", True))
        return {
            "ok": False,
            "service_sid": f"{sid_int:02X}",
            "status": status,
            "nrc": nrc["nrc"],
            "nrc_description": describe_nrc(nrc_int),
            "likely_supported": likely_supported,
            "raw": raw_text or "",
        }

    return {
        "ok": False,
        "service_sid": f"{sid_int:02X}",
        "status": "no_data",
        "likely_supported": False,
        "errors": parsed.get("errors", []),
        "raw": raw_text or "",
    }


def _valid_vehicle_voltage(val):
    return isinstance(val, (int, float)) and not isinstance(val, bool) and 9.0 <= float(val) <= 16.5


def evaluate_safety_interlocks(preconditions=None, telemetry=None):
    """
    Evaluate real-telemetry safety interlocks before running bidirectional controls.
    Explicitly ignores `ATRV` readings outside 9.0..16.5 V (common on ESP32 adapters without a 12 V divider).
    """
    pre = dict(preconditions or {})
    tel = dict(telemetry or {})
    blockers = []
    warnings = []

    rpm = tel.get("rpm")
    speed = tel.get("speed_kmh")
    brake = tel.get("brake_pressed")
    battery_v = tel.get("battery_v")
    atrv_v = tel.get("atrv_v")

    effective_voltage = None
    voltage_source = None
    if _valid_vehicle_voltage(battery_v):
        effective_voltage = float(battery_v)
        voltage_source = "0142/can"
    elif _valid_vehicle_voltage(atrv_v):
        effective_voltage = float(atrv_v)
        voltage_source = "atrv"
    elif isinstance(atrv_v, (int, float)) and not isinstance(atrv_v, bool):
        warnings.append(
            f"ATRV reading ({atrv_v:.2f} V) is outside 9.0-16.5 V (likely no 12 V divider); using 0142/CAN voltage instead."
        )

    if pre.get("require_koeo"):
        if rpm is None:
            warnings.append("RPM unavailable; verify ignition ON with engine OFF (KOEO) manually.")
        elif float(rpm) > 0:
            blockers.append(f"Engine is running ({rpm} RPM); requires KOEO (0 RPM).")

    if pre.get("max_rpm") is not None and rpm is not None and float(rpm) > float(pre["max_rpm"]):
        blockers.append(f"RPM {rpm} exceeds max allowed {pre['max_rpm']}.")
    if pre.get("min_rpm") is not None and rpm is not None and float(rpm) < float(pre["min_rpm"]):
        blockers.append(f"RPM {rpm} is below min required {pre['min_rpm']}.")

    if pre.get("require_speed_zero"):
        if speed is None:
            warnings.append("Vehicle speed unavailable; verify vehicle is stopped and in Park/Neutral.")
        elif float(speed) > 0:
            blockers.append(f"Vehicle is moving ({speed} km/h); requires 0 km/h.")

    if pre.get("max_speed_kmh") is not None and speed is not None and float(speed) > float(pre["max_speed_kmh"]):
        blockers.append(f"Speed {speed} km/h exceeds max allowed {pre['max_speed_kmh']} km/h.")

    min_v = pre.get("min_battery_v")
    if min_v is not None:
        if effective_voltage is None:
            warnings.append(f"Valid battery voltage (0142/CAN) unavailable; confirm >= {min_v} V before proceeding.")
        elif effective_voltage < float(min_v):
            blockers.append(f"Battery voltage {effective_voltage:.2f} V ({voltage_source}) is below minimum {float(min_v):.2f} V.")

    if pre.get("require_brake"):
        if brake is None:
            warnings.append("Brake pedal state unavailable; hold brake pedal firmly.")
        elif not bool(brake):
            blockers.append("Brake pedal must be pressed.")

    return {
        "allowed": len(blockers) == 0,
        "blockers": blockers,
        "warnings": warnings,
        "evaluated": {
            "rpm": rpm,
            "speed_kmh": speed,
            "brake_pressed": brake,
            "battery_v": effective_voltage,
            "battery_source": voltage_source,
        },
    }


class UdsSessionManager:
    """
    Thread-safe manager for ISO 14229 extended diagnostic sessions (`10 03`),
    periodic TesterPresent (`3E 80`) keepalive, bounded `NRC 0x78` retries,
    active `0x2F` IO control tracking with auto-return, and `0x2E` backups.
    """

    def __init__(
        self,
        transact_fn,
        keepalive_interval_s=2.0,
        pending_retry_delay_s=0.15,
        max_pending_retries=5,
        bus_lock=None,
    ):
        self._transact_fn = transact_fn
        self._keepalive_interval_s = max(0.05, float(keepalive_interval_s))
        self._pending_retry_delay_s = max(0.005, float(pending_retry_delay_s))
        self._max_pending_retries = max(1, int(max_pending_retries))
        self._bus_lock = bus_lock

        self._lock = threading.Lock()
        self._stop_event = None
        self._keepalive_thread = None

        self.session_active = False
        self.session_type = "01"
        self.active_io_controls = {}  # did_hex -> {"control_param": ..., "option_hex": ..., "ts": ...}
        self.did_backups = {}  # did_hex -> hex_str

    def _call_bus(self, cmd, timeout_ms=700):
        return self._transact_fn(cmd, timeout_ms=timeout_ms)

    def _send_with_pending_retry(self, service_sid, cmd, expected_id=None, timeout_ms=700):
        retries = 0
        raw = ""
        decoded = None
        while True:
            raw = self._call_bus(cmd, timeout_ms=timeout_ms)
            decoded = decode_uds_control_response(service_sid, raw, expected_id=expected_id)
            if decoded.get("status") == "response_pending" and retries < self._max_pending_retries:
                retries += 1
                time.sleep(self._pending_retry_delay_s)
                continue
            break
        decoded["cmd"] = cmd
        decoded["pending_retries"] = retries
        return decoded

    def _keepalive_loop(self, stop_event):
        while not stop_event.wait(self._keepalive_interval_s):
            acquired = True
            if self._bus_lock is not None:
                acquired = self._bus_lock.acquire(blocking=False)
            if not acquired:
                continue
            try:
                if stop_event.is_set() or not self.session_active:
                    break
                self._call_bus("3E80", timeout_ms=300)
            except Exception:
                # Keepalive errors must never crash the background thread
                pass
            finally:
                if self._bus_lock is not None:
                    self._bus_lock.release()

    def _stop_keepalive_thread(self):
        ev = self._stop_event
        t = self._keepalive_thread
        self._stop_event = None
        self._keepalive_thread = None
        if ev is not None:
            ev.set()
        if t is not None and t is not threading.current_thread():
            t.join(timeout=1.0)

    def reset_local_state(self):
        """Stop keepalive thread and clear local UDS state without transmitting on the bus."""
        self._stop_keepalive_thread()
        with self._lock:
            self.session_active = False
            self.session_type = "01"
            self.active_io_controls.clear()
            self.did_backups.clear()

    def open_session(self, session_type="03", start_keepalive=True):
        st_hex = _normalize_id_hex(session_type, width=2, label="session_type")
        self._stop_keepalive_thread()
        res = self._send_with_pending_retry(0x10, f"10{st_hex}", timeout_ms=700)
        with self._lock:
            if res["ok"]:
                self.session_active = st_hex != "01"
                self.session_type = st_hex
        if res["ok"] and st_hex != "01" and start_keepalive:
            stop_ev = threading.Event()
            t = threading.Thread(
                target=self._keepalive_loop,
                args=(stop_ev,),
                daemon=True,
                name="uds-keepalive",
            )
            self._stop_event = stop_ev
            self._keepalive_thread = t
            t.start()
        return res

    def io_control(self, did, control_param, option_bytes=None):
        did_hex = _normalize_id_hex(did, width=4, label="DID")
        cmd = build_io_control_cmd(did_hex, control_param, option_bytes=option_bytes)
        cp_code = IO_CONTROL_PARAMS[str(control_param).strip().lower()]
        res = self._send_with_pending_retry(0x2F, cmd, expected_id=did_hex, timeout_ms=700)
        with self._lock:
            if res["ok"]:
                if cp_code in (0x00, 0x01):
                    self.active_io_controls.pop(did_hex, None)
                else:
                    self.active_io_controls[did_hex] = {
                        "control_param": f"{cp_code:02X}",
                        "option_hex": _normalize_bytes_hex(option_bytes, allow_empty=True),
                        "ts": time.time(),
                    }
        res["did"] = did_hex
        return res

    def routine_control(self, routine_id, subfunction, option_bytes=None):
        rid_hex = _normalize_id_hex(routine_id, width=4, label="routine_id")
        cmd = build_routine_control_cmd(rid_hex, subfunction, option_bytes=option_bytes)
        res = self._send_with_pending_retry(0x31, cmd, expected_id=rid_hex, timeout_ms=900)
        res["routine_id"] = rid_hex
        return res

    def write_did(self, did, data_bytes, backup=True):
        did_hex = _normalize_id_hex(did, width=4, label="DID")
        cmd = build_write_did_cmd(did_hex, data_bytes)
        backup_hex = None
        if backup:
            raw_read = self._call_bus(f"22{did_hex}", timeout_ms=600)
            payload, _, _ = extract_response_payload(raw_read, expected_prefix_hex=f"62{did_hex}")
            if payload:
                backup_hex = "".join(payload)
                with self._lock:
                    self.did_backups[did_hex] = backup_hex
        res = self._send_with_pending_retry(0x2E, cmd, expected_id=did_hex, timeout_ms=900)
        res["did"] = did_hex
        res["backup_hex"] = backup_hex
        return res

    def restore_did(self, did):
        did_hex = _normalize_id_hex(did, width=4, label="DID")
        with self._lock:
            prev_hex = self.did_backups.get(did_hex)
        if not prev_hex:
            return {"ok": False, "did": did_hex, "error": f"No backup available for DID {did_hex}"}
        res = self.write_did(did_hex, prev_hex, backup=False)
        res["restored_from"] = prev_hex
        return res

    def return_all_io_controls(self):
        with self._lock:
            dids = list(self.active_io_controls.keys())
        returned = []
        for did_hex in dids:
            try:
                res = self.io_control(did_hex, "return_control")
                returned.append({"did": did_hex, "ok": res["ok"], "status": res["status"]})
            except Exception as exc:
                returned.append({"did": did_hex, "ok": False, "error": str(exc)})
        return returned

    def close_session(self):
        """Stop keepalive, send `2F <did> 00` for every active IO override, then return to `10 01`."""
        self._stop_keepalive_thread()
        returned = self.return_all_io_controls()
        res = {"ok": True, "status": "default_session"}
        try:
            res = self._send_with_pending_retry(0x10, "1001", timeout_ms=500)
        except Exception as exc:
            res = {"ok": False, "status": "error", "error": str(exc)}
        with self._lock:
            self.session_active = False
            self.session_type = "01"
        res["returned_controls"] = returned
        return res

    def snapshot(self):
        with self._lock:
            return {
                "session_active": self.session_active,
                "session_type": self.session_type,
                "keepalive_running": self._keepalive_thread is not None and self._keepalive_thread.is_alive(),
                "active_io_controls": dict(self.active_io_controls),
                "did_backups": dict(self.did_backups),
            }


def probe_uds_capabilities(transact_fn, kind="routine", ids=None, timeout_ms=450):
    """
    Non-destructive UDS capability discovery via NRC classification.
    NEVER sends `31 01` (StartRoutine) or `2F <did> 03` (ShortTermAdjustment):
    - `kind="routine"` uses `31 03 <rid>` (requestRoutineResults)
    - `kind="io_control"` uses `2F <did> 00` (returnControlToECU)
    """
    eff_kind = str(kind or "routine").strip().lower()
    if eff_kind not in ("routine", "io_control"):
        raise ValueError(f"Unsupported probe kind: {kind!r} (use 'routine' or 'io_control')")

    if not isinstance(ids, (list, tuple)):
        raise ValueError("'ids' must be a list of hex IDs")
    target_ids = list(ids)
    if len(target_ids) > 256:
        raise ValueError(f"Too many IDs to probe ({len(target_ids)} > max 256)")
    results = []
    for raw_id in target_ids:
        id_hex = _normalize_id_hex(raw_id, width=4, label=eff_kind)
        if eff_kind == "routine":
            cmd = f"3103{id_hex}"
            sid = 0x31
        else:
            cmd = f"2F{id_hex}00"
            sid = 0x2F
        raw = transact_fn(cmd, timeout_ms=timeout_ms)
        dec = decode_uds_control_response(sid, raw, expected_id=id_hex)
        results.append({
            "id": id_hex,
            "cmd": cmd,
            "status": dec["status"],
            "nrc": dec.get("nrc"),
            "nrc_description": dec.get("nrc_description"),
            "likely_supported": bool(dec.get("likely_supported")),
            "raw": dec.get("raw", ""),
        })

    return {
        "ok": True,
        "kind": eff_kind,
        "probed_count": len(results),
        "likely_supported_count": sum(1 for r in results if r["likely_supported"]),
        "results": results,
    }


def _is_allowed_ip(ip_obj):
    ip = ip_obj.ipv4_mapped if getattr(ip_obj, "ipv4_mapped", None) is not None else ip_obj
    return not ip.is_link_local and (ip.is_private or ip.is_loopback)


def _is_allowed_wican_host(hostname):
    import ipaddress

    host = str(hostname or "").strip().lower().strip("[]")
    if not host:
        return False
    try:
        return _is_allowed_ip(ipaddress.ip_address(host))
    except ValueError:
        pass
    if not (host == "localhost" or host == "wican" or host.endswith(".local") or host.endswith(".lan")):
        return False
    try:
        infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    except OSError:
        return False
    if not infos:
        return False
    seen = False
    for info in infos:
        raw_ip = info[4][0]
        try:
            ip = ipaddress.ip_address(raw_ip.split("%", 1)[0])
        except ValueError:
            return False
        if not _is_allowed_ip(ip):
            return False
        seen = True
    return seen


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(newurl, code, f"Redirect blocked ({code})", headers, fp)


def check_wican_status(base_url="http://192.168.80.1", timeout_s=1.5):
    """Read-only check against MeatPi wican-fw `GET /check_status` (private/loopback/local hosts only)."""
    raw_url = str(base_url or "http://192.168.80.1").strip().rstrip("/")
    if os.environ.get("OBD_DISABLE_WICAN_STATUS") == "1":
        return {
            "reachable": False,
            "ready_for_active_tx": False,
            "url": raw_url,
            "error": "WiCAN status check disabled on this server",
            "warnings": [],
        }
    parsed = urllib.parse.urlparse(raw_url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return {
            "reachable": False,
            "ready_for_active_tx": False,
            "url": raw_url,
            "error": "Invalid URL scheme (only http:// or https:// allowed)",
            "warnings": [],
        }
    if not _is_allowed_wican_host(parsed.hostname):
        return {
            "reachable": False,
            "ready_for_active_tx": False,
            "url": raw_url,
            "error": f"Host '{parsed.hostname}' is not allowed (private/loopback/local addresses only)",
            "warnings": [],
        }

    status_url = f"{raw_url}/check_status"
    try:
        opener = urllib.request.build_opener(_NoRedirectHandler())
        req = urllib.request.Request(status_url, headers={"Accept": "application/json"})
        with opener.open(req, timeout=max(0.2, float(timeout_s))) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        return {
            "reachable": False,
            "ready_for_active_tx": False,
            "url": status_url,
            "error": str(exc),
            "warnings": [],
        }

    protocol = str(data.get("protocol") or "").lower()
    can_mode = str(data.get("can_mode") or "").lower()
    ecu_protocol = str(data.get("ecu_protocol") or "")
    warnings = []
    ready = True

    if can_mode and can_mode != "normal":
        ready = False
        warnings.append(f"WiCAN can_mode is '{can_mode}'; switch to 'normal' before active UDS/OBD TX.")
    if protocol and protocol not in ("elm327", "slcan"):
        ready = False
        warnings.append(f"WiCAN protocol is '{protocol}'; expected 'elm327' or 'slcan'.")

    return {
        "reachable": True,
        "ready_for_active_tx": ready,
        "url": status_url,
        "protocol": protocol or None,
        "can_mode": can_mode or None,
        "ecu_protocol": ecu_protocol or None,
        "raw_status": data,
        "warnings": warnings,
    }
