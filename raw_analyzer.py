"""
Offline Raw Bus & Diagnostic Session Analyzer for OBD2 Studio.

Supports analyzing:
  1. Plain-text ELM327 captures (`>CMD` + multi-line/ISO-TP/KWP responses)
  2. JSON / JSONL recordings exported from the PWA, Android APK, or server
  3. Existing SQLite sessions (`diagnostic_sessions`, `raw_bus_logs`, `app_logs`)

Reuses `protocol_frames`, `protocol_engine`, `pid_catalog`, and `vehicle_catalog`
so offline AI analysis matches live decoding behavior.
"""

from collections import Counter, defaultdict
import json
import re

from pid_catalog import ALL_SAE_CATALOG, decode_dtc_pair, describe_dtc, parse_bitmask_pids
from protocol_engine import (
    ISO14229_IDENT_DIDS,
    _decode_ident_did_value,
    _decode_vin_from_frames,
    decode_im_readiness,
    decode_mode06_results,
    decode_mode09_cvn,
    decode_mode09_ipt,
    decode_signal,
    decode_uds_dtcs,
    decode_uds_extended_data,
    decode_uds_snapshot,
    match_vehicle_profile,
)
from protocol_frames import parse_elm_frames, parse_elm_monitor_line, parse_slcan_frame
from vehicle_catalog import lookup_wmi


_HEX_RE = re.compile(r"^[0-9A-F]+$")
_BITMASK_CMDS = {
    "0100": 0x00,
    "0120": 0x20,
    "0140": 0x40,
    "0160": 0x60,
    "0180": 0x80,
    "01A0": 0xA0,
    "01C0": 0xC0,
}
_DTC_MODE_MAP = {
    "43": "stored",
    "47": "pending",
    "4A": "permanent",
}
_ELM_NOISE_LINES = {"", ">", "SEARCHING...", "BUS INIT: ...OK"}


def _compact_cmd(cmd):
    return re.sub(r"\s+", "", str(cmd or "").strip().upper())


def _is_hex_token(tok):
    return len(tok) == 2 and bool(_HEX_RE.match(tok))


def _sae_fallback_signals():
    """Converts `ALL_SAE_CATALOG` entries into declarative signal dicts when no DB is attached."""
    signals = []
    for item in ALL_SAE_CATALOG:
        pid = str(item.get("pid") or item.get("id") or "").strip().upper()
        if not pid:
            continue
        resp_prefix = f"41{pid[2:]}" if pid.startswith("01") and len(pid) == 4 else None
        signals.append({
            "signal_key": item.get("id") or pid,
            "name": item.get("name") or pid,
            "short_name": item.get("short") or pid,
            "unit": item.get("unit") or "",
            "command": pid,
            "response_prefix": resp_prefix,
            "min_val": item.get("min"),
            "max_val": item.get("max"),
            "warn_low": item.get("warn_low"),
            "warn_high": item.get("warn_high"),
            "crit_low": item.get("crit_low"),
            "crit_high": item.get("crit_high"),
            "min_bytes": item.get("min_bytes", 1),
            "special_decoder": "atrv" if pid == "ATRV" else None,
            "legacy_decoder": item.get("decoder"),
        })
    return signals


def _normalize_raw_entry(obj, idx, default_ts=0.0):
    cmd_raw = obj.get("command")
    if cmd_raw is None:
        cmd_raw = obj.get("cmd")
    if cmd_raw is None:
        cmd_raw = obj.get("request_cmd")
    cmd = str(cmd_raw or "").strip()

    raw_val = obj.get("raw_response")
    if raw_val is None:
        raw_val = obj.get("raw")
    raw_response = str(raw_val or "").strip()

    ts_raw = obj.get("ts")
    ts_val = float(ts_raw) if isinstance(ts_raw, (int, float)) and not isinstance(ts_raw, bool) else (default_ts + idx * 0.001)
    return {
        "index": idx,
        "ts": ts_val,
        "iso_time": str(obj.get("iso_time") or "").strip() or None,
        "direction": str(obj.get("direction") or "").strip().lower() or None,
        "command": cmd,
        "raw_response": raw_response,
        "assembled_hex": str(obj.get("assembled_hex") or "").strip() or None,
        "module_code": str(obj.get("module_code") or "").strip() or None,
        "tx_id": str(obj.get("tx_id") or "").strip().upper() or None,
        "rx_id": str(obj.get("rx_id") or "").strip().upper() or None,
        "dialect": str(obj.get("dialect") or "").strip().lower() or None,
        "bus_protocol": str(obj.get("bus_protocol") or "").strip().upper() or None,
        "status": str(obj.get("status") or "").strip().lower() or None,
        "latency_ms": obj.get("latency_ms"),
    }


def _parse_passive_can_entry(entry, cmd_compact):
    """Parse raw passive CAN monitor or Lawicel SLCAN frames without ISO-TP PCI assumptions."""
    raw_resp = (entry.get("raw_response") or "").strip()
    is_explicit_passive = entry.get("direction") == "rx_passive" or cmd_compact == "MONITOR"
    lines = [ln.strip() for ln in raw_resp.splitlines() if ln.strip()]

    # Also recognize plain Lawicel SLCAN stream dumps pasted as raw text
    slcan_first = parse_slcan_frame(lines[0]) if len(lines) == 1 else None
    if not is_explicit_passive and not (cmd_compact in ("", "RAW") and slcan_first):
        return None

    frames = []
    for ln in lines:
        fr = parse_slcan_frame(ln)
        if not fr:
            fr = parse_elm_monitor_line(ln)
        if fr and not fr.get("error"):
            frames.append({
                "rx_id": fr["can_id"],
                "payload": list(fr.get("data") or []),
                "is_negative": False,
                "nrc": None,
                "passive": True,
                "raw": fr.get("raw") or ln,
            })
    if not frames and is_explicit_passive and entry.get("rx_id") and entry.get("assembled_hex"):
        hex_tokens = [tok.upper() for tok in entry["assembled_hex"].split() if _is_hex_token(tok.upper())]
        if hex_tokens:
            frames.append({
                "rx_id": entry["rx_id"],
                "payload": hex_tokens,
                "is_negative": False,
                "nrc": None,
                "passive": True,
                "raw": raw_resp,
            })

    if not frames and not is_explicit_passive:
        return None
    return {
        "frames": frames,
        "negative_responses": [],
        "errors": [],
        "passive": True,
    }


def _looks_like_app_log(obj):
    return isinstance(obj, dict) and (
        ("level" in obj and "event" in obj)
        or ("layer" in obj and "message" in obj and "command" not in obj and "cmd" not in obj and "raw_response" not in obj)
    )


def _parse_elm_text_dump(text, default_command=None):
    """
    Parses plain-text ELM327 captures into structured command/response entries,
    tracking `ATSH` / `ATCRA` / `ATSP` headers across sequential lines.
    """
    entries = []
    cur_cmd = None
    cur_lines = []
    cur_tx = None
    cur_rx = None
    cur_proto = None

    def flush():
        nonlocal cur_cmd, cur_lines, cur_tx, cur_rx, cur_proto
        if cur_cmd is None:
            return
        resp_lines = [ln for ln in cur_lines if ln.strip() not in _ELM_NOISE_LINES]
        raw_resp = "\n".join(resp_lines).strip()
        entries.append({
            "index": len(entries),
            "ts": float(len(entries)),
            "iso_time": None,
            "command": cur_cmd,
            "raw_response": raw_resp,
            "module_code": None,
            "tx_id": cur_tx,
            "rx_id": cur_rx,
            "bus_protocol": cur_proto,
            "status": None,
            "latency_ms": None,
        })
        compact = _compact_cmd(cur_cmd)
        if compact.startswith("ATSH") and len(compact) > 4:
            cur_tx = compact[4:]
        elif compact.startswith("ATCRA") and len(compact) > 5:
            cur_rx = compact[5:]
        elif compact == "ATCRA" or compact == "ATAR":
            cur_rx = None
        elif compact.startswith("ATSP") and len(compact) >= 5:
            cur_proto = compact
        cur_cmd = None
        cur_lines = []

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line == ">":
            continue
        if line.startswith(">"):
            flush()
            after = line[1:].strip()
            if not after:
                continue
            cur_cmd = after
            cur_lines = []
            continue

        # Support inline `CMD -> RAW` or `CMD | RAW` dumps when no `>` prompt is used
        if cur_cmd is None and (" -> " in line or " => " in line):
            sep = " -> " if " -> " in line else " => "
            left, right = line.split(sep, 1)
            cur_cmd = left.strip()
            cur_lines = [right.strip()]
            flush()
            continue

        if cur_cmd is not None:
            cur_lines.append(line)
        else:
            cur_cmd = str(default_command or "RAW").strip()
            cur_lines = [line]
            flush()

    flush()
    return entries


def parse_raw_input(content, input_format="auto", command=None):
    """
    Normalizes raw text, JSON, or JSONL input into `(detected_format, entries, app_logs, session_meta)`.
    """
    if not isinstance(content, str) or not content.strip():
        raise ValueError("Raw content is empty")

    fmt = str(input_format or "auto").strip().lower()
    trimmed = content.strip()
    entries = []
    app_logs = []
    session_meta = {}

    if fmt in ("auto", "json") and (trimmed.startswith("{") or trimmed.startswith("[")):
        try:
            parsed = json.loads(trimmed)
        except Exception:
            parsed = None

        if isinstance(parsed, dict):
            if isinstance(parsed.get("session"), dict):
                session_meta = dict(parsed["session"])
            if isinstance(parsed.get("app_logs"), list):
                app_logs.extend(x for x in parsed["app_logs"] if isinstance(x, dict))
            raw_list = parsed.get("raw_logs")
            if not isinstance(raw_list, list) and isinstance(parsed.get("entries"), list):
                raw_list = parsed["entries"]
            if isinstance(raw_list, list):
                for idx, item in enumerate(raw_list):
                    if isinstance(item, dict):
                        entries.append(_normalize_raw_entry(item, idx))
                return "json", entries, app_logs, session_meta
            if any(k in parsed for k in ("command", "cmd", "request_cmd", "raw_response", "raw")):
                entries.append(_normalize_raw_entry(parsed, 0))
                return "json", entries, app_logs, session_meta
        elif isinstance(parsed, list):
            for idx, item in enumerate(parsed):
                if not isinstance(item, dict):
                    continue
                if _looks_like_app_log(item):
                    app_logs.append(item)
                else:
                    entries.append(_normalize_raw_entry(item, len(entries)))
            return "json", entries, app_logs, session_meta

    if fmt in ("auto", "jsonl"):
        jsonl_entries = []
        jsonl_app_logs = []
        valid_json_lines = 0
        non_empty_lines = [ln.strip() for ln in trimmed.splitlines() if ln.strip()]
        for ln in non_empty_lines:
            if not ln.startswith("{"):
                continue
            try:
                obj = json.loads(ln)
            except Exception:
                continue
            if not isinstance(obj, dict):
                continue
            valid_json_lines += 1
            if _looks_like_app_log(obj):
                jsonl_app_logs.append(obj)
            elif any(k in obj for k in ("command", "cmd", "request_cmd", "raw_response", "raw")):
                jsonl_entries.append(_normalize_raw_entry(obj, len(jsonl_entries)))
        if valid_json_lines > 0 and (jsonl_entries or jsonl_app_logs):
            return "jsonl", jsonl_entries, jsonl_app_logs, session_meta

    if fmt == "json":
        raise ValueError("Invalid JSON raw payload")
    if fmt == "jsonl":
        raise ValueError("No valid JSONL entries found")

    elm_entries = _parse_elm_text_dump(content, default_command=command)
    if not elm_entries:
        raise ValueError("No recognizable commands or frames found in raw input")
    return "elm_text", elm_entries, app_logs, session_meta


def _decode_obd_dtcs_from_payload(payload):
    """Decodes OBD Modes 03/07/0A payloads (`43`/`47`/`4A` followed by 2-byte DTC pairs)."""
    if len(payload) < 3:
        return []
    # Skip optional CAN DTC count byte when odd length remains after service byte
    rem = payload[1:]
    if len(rem) % 2 == 1:
        rem = rem[1:]
    dtcs = []
    for i in range(0, len(rem) - 1, 2):
        code = decode_dtc_pair(rem[i], rem[i + 1])
        if code:
            dtcs.append({"code": code, "description": describe_dtc(code)})
    return dtcs


def _decode_mode09_ascii(payload, expected_pid_hex):
    if len(payload) < 4 or payload[0] != "49" or payload[1] != expected_pid_hex:
        return None
    chars = [chr(int(b, 16)) for b in payload[3:] if 32 <= int(b, 16) <= 126]
    text = "".join(chars).strip()
    return text or None


def _evaluate_thresholds(sig_def, value):
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    crit_high = sig_def.get("crit_high")
    crit_low = sig_def.get("crit_low")
    warn_high = sig_def.get("warn_high")
    warn_low = sig_def.get("warn_low")
    if crit_high is not None and value >= float(crit_high):
        return {"severity": "critical", "bound": "crit_high", "threshold": float(crit_high)}
    if crit_low is not None and value <= float(crit_low):
        return {"severity": "critical", "bound": "crit_low", "threshold": float(crit_low)}
    if warn_high is not None and value >= float(warn_high):
        return {"severity": "warning", "bound": "warn_high", "threshold": float(warn_high)}
    if warn_low is not None and value <= float(warn_low):
        return {"severity": "warning", "bound": "warn_low", "threshold": float(warn_low)}
    return None


def _summarize_app_logs(app_logs):
    by_level = Counter()
    by_scope = Counter()
    recent_issues = []
    for entry in app_logs or []:
        if not isinstance(entry, dict):
            continue
        lvl = str(entry.get("level") or "info").lower()
        scope = str(entry.get("scope") or "app")
        by_level[lvl] += 1
        by_scope[scope] += 1
        if lvl in ("warn", "error") and len(recent_issues) < 25:
            recent_issues.append({
                "iso_time": entry.get("iso_time"),
                "level": lvl,
                "layer": entry.get("layer") or "python",
                "scope": scope,
                "event": entry.get("event"),
                "message": entry.get("message"),
                "duration_ms": entry.get("duration_ms"),
            })
    return {
        "total": sum(by_level.values()),
        "by_level": dict(by_level),
        "by_scope": dict(by_scope),
        "recent_issues": recent_issues,
    }


def _match_signals_for_entry(signals_by_cmd, cmd_compact, module_code):
    candidates = signals_by_cmd.get(cmd_compact, [])
    if not candidates or not module_code:
        return candidates
    exact = [s for s in candidates if s.get("module_code") == module_code]
    return exact or candidates


def _decode_signal_value(sig_def, data_bytes, raw_response):
    legacy = sig_def.get("legacy_decoder")
    if callable(legacy) and not sig_def.get("special_decoder") and sig_def.get("bix") is None:
        if sig_def.get("command") == "ATRV":
            return decode_signal({"special_decoder": "atrv"}, [], raw_text=raw_response)
        min_bytes = int(sig_def.get("min_bytes") or 0)
        if len(data_bytes) < min_bytes:
            return None
        return legacy(data_bytes)
    return decode_signal(sig_def, data_bytes, raw_text=raw_response)


def _strip_prefix(payload, prefix_hex):
    if not prefix_hex:
        return payload
    clean_p = _compact_cmd(prefix_hex)
    if not clean_p or len(clean_p) % 2 != 0:
        return None
    prefix_bytes = [clean_p[i : i + 2] for i in range(0, len(clean_p), 2)]
    if len(payload) >= len(prefix_bytes) and payload[: len(prefix_bytes)] == prefix_bytes:
        return payload[len(prefix_bytes) :]
    return None


def _build_findings(report):
    findings = []
    veh = report["vehicle"]
    if veh.get("vin"):
        prof_slug = (veh.get("matched_profile") or {}).get("slug") or veh.get("requested_vehicle_slug")
        findings.append(f"VIN detected: {veh['vin']} (profile: {prof_slug or 'unknown'}).")

    rd = report.get("readiness")
    if rd and rd.get("ok"):
        findings.append(
            f"MIL {'ON' if rd['mil_on'] else 'OFF'}, ECU reports {rd['dtc_count']} DTC(s), ignition: {rd['ignition_type']}."
        )

    dtcs = report["dtcs"]
    total_obd_dtcs = len(dtcs["stored"]) + len(dtcs["pending"]) + len(dtcs["permanent"])
    if total_obd_dtcs:
        codes = [d["code"] for d in dtcs["stored"] + dtcs["pending"] + dtcs["permanent"]]
        findings.append(f"OBD-II DTCs found ({total_obd_dtcs}): {', '.join(codes)}.")

    if report["uds_dtcs"]:
        uds_codes = [d.get("full_code") or d["code"] for d in report["uds_dtcs"]]
        findings.append(f"UDS DTCs found ({len(uds_codes)}): {', '.join(uds_codes)}.")

    if report["alerts"]:
        crit = [a for a in report["alerts"] if a["severity"] == "critical"]
        warn = [a for a in report["alerts"] if a["severity"] == "warning"]
        findings.append(
            f"Signal threshold alerts: {len(crit)} critical, {len(warn)} warning ({', '.join(a['signal_key'] for a in report['alerts'][:5])})."
        )

    if report["negative_responses"]:
        nrc_counts = Counter(f"{n['service_id']}:{n['nrc']}" for n in report["negative_responses"])
        top = ", ".join(f"{k} x{v}" for k, v in nrc_counts.most_common(4))
        findings.append(f"UDS/OBD negative responses ({len(report['negative_responses'])}): {top}.")

    if report["bus_errors"]:
        err_counts = Counter(e["error"] for e in report["bus_errors"])
        top = ", ".join(f"{k} x{v}" for k, v in err_counts.most_common(4))
        findings.append(f"Adapter/bus errors ({len(report['bus_errors'])}): {top}.")

    app_sum = report["app_logs_summary"]
    if app_sum["by_level"].get("error", 0) or app_sum["by_level"].get("warn", 0):
        findings.append(
            f"App execution logs: {app_sum['by_level'].get('error', 0)} error(s), {app_sum['by_level'].get('warn', 0)} warning(s)."
        )

    if not findings:
        findings.append(
            f"Analyzed {report['summary']['total_entries']} bus transaction(s) and {len(report['signals'])} decoded signal(s) with no faults or alerts."
        )
    return findings


def _analyze_entries(
    raw_entries,
    app_logs=None,
    session_meta=None,
    db=None,
    vehicle_slug=None,
    include_entries=False,
    max_entries=200,
    input_format="unknown",
):
    session_meta = dict(session_meta or {})
    explicit_slug = str(vehicle_slug or session_meta.get("vehicle_slug") or "").strip() or None

    # Pass 1: parse frames and gather identity clues (VIN, 0151 fuel type, 0101 readiness, supported PIDs)
    parsed_records = []
    detected_vin = str(session_meta.get("vin") or "").strip().upper() or None
    fuel_type_code = None
    ignition_type = None
    supported_pids = set()
    pid0101_bytes = None
    pid0141_bytes = None

    for entry in raw_entries:
        raw_resp = entry.get("raw_response") or ""
        cmd_compact = _compact_cmd(entry.get("command"))
        passive_parsed = _parse_passive_can_entry(entry, cmd_compact)
        parsed = passive_parsed if passive_parsed is not None else parse_elm_frames(raw_resp)
        parsed_records.append((entry, cmd_compact, parsed))

        if not detected_vin:
            vin_found = _decode_vin_from_frames(parsed)
            if vin_found:
                detected_vin = vin_found.strip().upper()

        for frame in parsed["frames"]:
            if frame.get("is_negative"):
                continue
            payload = frame["payload"]
            if len(payload) >= 6 and payload[0] == "41" and f"01{payload[1]}" in _BITMASK_CMDS:
                base_pid = int(payload[1], 16)
                for p in parse_bitmask_pids(base_pid, payload[2:6]):
                    supported_pids.add(p)
            if len(payload) >= 6 and payload[:2] == ["41", "01"]:
                pid0101_bytes = payload
                rd = decode_im_readiness(payload)
                if rd.get("ok"):
                    ignition_type = rd["ignition_type"]
            elif len(payload) >= 6 and payload[:2] == ["41", "41"]:
                pid0141_bytes = payload
            elif len(payload) >= 3 and payload[:2] == ["41", "51"] and fuel_type_code is None:
                try:
                    fuel_type_code = int(payload[2], 16)
                except ValueError:
                    pass

    # Resolve vehicle profile
    all_profiles = []
    matched_profile = None
    resolved_profile = None
    if db is not None:
        vehicles = db.list_vehicles()
        for v in vehicles:
            prof = db.resolve_vehicle_profile(v["slug"])
            if prof:
                all_profiles.append(prof)
        if explicit_slug:
            resolved_profile = db.resolve_vehicle_profile(explicit_slug)
        if resolved_profile is None and all_profiles:
            match_res = match_vehicle_profile(
                all_profiles,
                vin=detected_vin,
                fuel_type_code=fuel_type_code,
                ignition_type=ignition_type,
                supported_pids=sorted(supported_pids),
            )
            matched_profile = {
                "slug": match_res.get("slug"),
                "confidence": match_res.get("confidence"),
                "reason": match_res.get("reason"),
            }
            resolved_profile = match_res.get("vehicle") or db.resolve_vehicle_profile(match_res.get("slug"))
        elif resolved_profile is not None:
            matched_profile = {
                "slug": resolved_profile["slug"],
                "confidence": "explicit",
                "reason": f"Profile '{resolved_profile['slug']}' explicitly selected",
            }
            if detected_vin and all_profiles:
                auto_match = match_vehicle_profile(
                    all_profiles,
                    vin=detected_vin,
                    fuel_type_code=fuel_type_code,
                    ignition_type=ignition_type,
                )
                if auto_match.get("confidence") == "vin_pattern":
                    matched_profile = {
                        "slug": auto_match.get("slug"),
                        "confidence": auto_match.get("confidence"),
                        "reason": auto_match.get("reason"),
                    }
                    resolved_profile = auto_match.get("vehicle") or resolved_profile

    profile_signals = (resolved_profile or {}).get("signals") or _sae_fallback_signals()
    signals_by_cmd = defaultdict(list)
    for sig in profile_signals:
        c = _compact_cmd(sig.get("command"))
        if c:
            signals_by_cmd[c].append(sig)

    sae_by_cmd = defaultdict(list)
    for sig in _sae_fallback_signals():
        c = _compact_cmd(sig.get("command"))
        if c:
            sae_by_cmd[c].append(sig)

    # Pass 2: decode signals, DTCs, UDS, Mode 06/09, ident sheets, errors, and alerts
    signal_stats = {}
    alerts_seen = {}
    obd_dtcs = {"stored": [], "pending": [], "permanent": []}
    seen_obd_dtcs = {"stored": set(), "pending": set(), "permanent": set()}
    freeze_frame = {"dtc": None, "signals": {}}
    uds_dtcs = []
    seen_uds_dtcs = set()
    uds_snapshots = []
    uds_ext_data = []
    mode06_results = []
    mode06_supported_mids = []
    mode09_cvns = []
    mode09_ipt = []
    mode09_cal_ids = []
    mode09_ecu_names = []
    ident_sheets = defaultdict(dict)
    negative_responses = []
    bus_errors = []
    rx_ids_seen = set()
    tx_ids_seen = set()
    decoded_samples_to_persist = []
    entry_summaries = []
    parsed_updates = []
    passive_can_summary = {}
    passive_frame_count = 0

    for entry, cmd_compact, parsed in parsed_records:
        raw_resp = entry.get("raw_response") or ""
        if entry.get("tx_id"):
            tx_ids_seen.add(entry["tx_id"])
        if entry.get("rx_id"):
            rx_ids_seen.add(entry["rx_id"])

        entry_decoded = []

        for err in parsed["errors"]:
            bus_errors.append({
                "index": entry["index"],
                "command": entry["command"],
                "error": err,
                "raw_response": raw_resp[:160],
            })

        for nrc in parsed["negative_responses"]:
            negative_responses.append({
                "index": entry["index"],
                "command": entry["command"],
                "rx_id": nrc.get("rx_id") or entry.get("rx_id"),
                "service_id": nrc.get("service_id"),
                "service_name": nrc.get("service_name"),
                "nrc": nrc.get("nrc"),
                "description": nrc.get("description"),
            })

        # Special AT command: ATRV
        if cmd_compact == "ATRV":
            atrv_sig = next(iter(signals_by_cmd.get("ATRV", [])), None) or {
                "signal_key": "ATRV",
                "name": "Battery Voltage",
                "unit": "V",
                "special_decoder": "atrv",
            }
            val = decode_signal(atrv_sig, [], raw_text=raw_resp)
            if val is not None:
                _record_signal_stat(signal_stats, alerts_seen, atrv_sig, val, entry, "")
                entry_decoded.append({"signal_key": atrv_sig["signal_key"], "value": val, "unit": atrv_sig.get("unit", "V")})
                decoded_samples_to_persist.append({
                    "ts": entry["ts"],
                    "signal_key": atrv_sig["signal_key"],
                    "value": val,
                    "unit": atrv_sig.get("unit", "V"),
                    "raw_hex": "",
                })

        for frame in parsed["frames"]:
            rx_id = frame.get("rx_id") or entry.get("rx_id") or "DEFAULT"
            if rx_id and rx_id != "DEFAULT":
                rx_ids_seen.add(rx_id)
            if frame.get("is_negative"):
                continue
            payload = frame["payload"]
            if frame.get("passive"):
                passive_frame_count += 1
                cid_up = str(rx_id).upper()
                p_rec = passive_can_summary.get(cid_up)
                if p_rec is None:
                    p_rec = {
                        "can_id": cid_up,
                        "count": 0,
                        "dlc": len(payload),
                        "last_hex": " ".join(payload),
                        "known_signals": set(),
                    }
                    passive_can_summary[cid_up] = p_rec
                p_rec["count"] += 1
                p_rec["last_hex"] = " ".join(payload)

                passive_sigs = list(signals_by_cmd.get(f"CAN:{cid_up}", []))
                for mon_sig in signals_by_cmd.get("MONITOR", []):
                    if str(mon_sig.get("response_prefix") or "").strip().upper() == cid_up:
                        passive_sigs.append(mon_sig)
                for sig in passive_sigs:
                    val = _decode_signal_value(sig, payload, raw_resp)
                    if val is None:
                        continue
                    p_rec["known_signals"].add(sig["signal_key"])
                    raw_hex = " ".join(payload)
                    _record_signal_stat(signal_stats, alerts_seen, sig, val, entry, raw_hex)
                    entry_decoded.append({
                        "signal_key": sig["signal_key"],
                        "value": val,
                        "unit": sig.get("unit", ""),
                    })
                    decoded_samples_to_persist.append({
                        "ts": entry["ts"],
                        "signal_key": sig["signal_key"],
                        "value": val,
                        "unit": sig.get("unit", ""),
                        "raw_hex": raw_hex,
                    })
                continue
            if not payload:
                continue

            svc = payload[0]

            # OBD DTCs (03/07/0A)
            if svc in _DTC_MODE_MAP:
                bucket = _DTC_MODE_MAP[svc]
                for dtc in _decode_obd_dtcs_from_payload(payload):
                    if dtc["code"] not in seen_obd_dtcs[bucket]:
                        seen_obd_dtcs[bucket].add(dtc["code"])
                        obd_dtcs[bucket].append({**dtc, "rx_id": rx_id})

            # Mode 02 Freeze Frame
            elif svc == "42" and len(payload) >= 3:
                ff_pid = payload[1]
                if ff_pid == "02" and len(payload) >= 4:
                    b1, b2 = (payload[3], payload[4]) if len(payload) >= 5 else (payload[2], payload[3])
                    code = decode_dtc_pair(b1, b2)
                    if code:
                        freeze_frame["dtc"] = {"code": code, "description": describe_dtc(code), "rx_id": rx_id}
                else:
                    equiv_cmd = f"01{ff_pid}"
                    cand = next(iter(signals_by_cmd.get(equiv_cmd, []) or sae_by_cmd.get(equiv_cmd, [])), None)
                    if cand:
                        data_bytes = payload[3:] if len(payload) >= 4 else payload[2:]
                        val = _decode_signal_value(cand, data_bytes, raw_resp)
                        if val is not None:
                            freeze_frame["signals"][equiv_cmd] = {
                                "signal_key": cand["signal_key"],
                                "name": cand.get("name"),
                                "value": val,
                                "unit": cand.get("unit", ""),
                            }

            # Mode 06 Results
            elif svc == "46":
                m06 = decode_mode06_results(payload)
                if m06.get("ok"):
                    mode06_results.extend(m06.get("results") or [])
                    for mid in m06.get("supported_mids") or []:
                        if mid not in mode06_supported_mids:
                            mode06_supported_mids.append(mid)

            # Mode 09 CVN / IPT / Calibration ID / ECU Name
            elif svc == "49" and len(payload) >= 2:
                pid09 = payload[1]
                if pid09 == "06":
                    cvn_res = decode_mode09_cvn(payload)
                    if cvn_res.get("ok"):
                        for c in cvn_res["cvns"]:
                            if c not in mode09_cvns:
                                mode09_cvns.append(c)
                elif pid09 == "08":
                    ipt_res = decode_mode09_ipt(payload)
                    if ipt_res.get("ok"):
                        mode09_ipt.extend(ipt_res["counters"])
                elif pid09 == "04":
                    cal = _decode_mode09_ascii(payload, "04")
                    if cal and cal not in mode09_cal_ids:
                        mode09_cal_ids.append(cal)
                elif pid09 == "0A":
                    ecu_name = _decode_mode09_ascii(payload, "0A")
                    if ecu_name and ecu_name not in mode09_ecu_names:
                        mode09_ecu_names.append(ecu_name)

            # UDS Service 0x59 (ReadDTCInformation)
            elif svc == "59" and len(payload) >= 2:
                sub = payload[1]
                if sub == "02":
                    res_59 = decode_uds_dtcs(payload)
                    if res_59.get("ok"):
                        for d in res_59["dtcs"]:
                            key = (rx_id, d.get("full_code") or d["code"])
                            if key not in seen_uds_dtcs:
                                seen_uds_dtcs.add(key)
                                uds_dtcs.append({**d, "rx_id": rx_id})
                elif sub == "04":
                    snap = decode_uds_snapshot(payload)
                    if snap.get("ok"):
                        uds_snapshots.append({"rx_id": rx_id, **snap})
                elif sub == "06":
                    ext = decode_uds_extended_data(payload)
                    if ext.get("ok"):
                        uds_ext_data.append({"rx_id": rx_id, **ext})

            # UDS ReadDataByIdentifier (0x62): check ISO 14229 ident sheet DIDs F180..F19E
            elif svc == "62" and len(payload) >= 4:
                did_hex = f"{payload[1]}{payload[2]}"
                if did_hex in ISO14229_IDENT_DIDS:
                    meta = ISO14229_IDENT_DIDS[did_hex]
                    data_hex = payload[3:]
                    ident_sheets[rx_id][did_hex] = {
                        "did": did_hex,
                        "label": meta["label"],
                        "value": _decode_ident_did_value(data_hex, meta.get("mode", "hex_or_ascii")),
                        "raw_hex": " ".join(data_hex),
                    }

            # Profile & SAE signals matching
            matched_sigs = _match_signals_for_entry(signals_by_cmd, cmd_compact, entry.get("module_code"))
            if not matched_sigs and cmd_compact in sae_by_cmd:
                matched_sigs = sae_by_cmd[cmd_compact]
            # Also allow matching by payload prefix if command wasn't specified (e.g. "RAW")
            if not matched_sigs and cmd_compact in ("", "RAW"):
                for sig_list in signals_by_cmd.values():
                    for sig in sig_list:
                        pref = sig.get("response_prefix")
                        if pref and _strip_prefix(payload, pref) is not None:
                            matched_sigs.append(sig)

            for sig in matched_sigs:
                pref = sig.get("response_prefix")
                if not pref and sig["command"].upper().startswith("01") and len(sig["command"]) == 4:
                    pref = f"41{sig['command'][2:].upper()}"
                data_bytes = _strip_prefix(payload, pref) if pref else payload
                if data_bytes is None:
                    continue
                val = _decode_signal_value(sig, data_bytes, raw_resp)
                if val is None:
                    continue
                raw_hex = " ".join(data_bytes)
                _record_signal_stat(signal_stats, alerts_seen, sig, val, entry, raw_hex)
                entry_decoded.append({
                    "signal_key": sig["signal_key"],
                    "value": val,
                    "unit": sig.get("unit", ""),
                })
                decoded_samples_to_persist.append({
                    "ts": entry["ts"],
                    "signal_key": sig["signal_key"],
                    "value": val,
                    "unit": sig.get("unit", ""),
                    "raw_hex": raw_hex,
                })

        if entry.get("id") is not None:
            parsed_updates.append((
                entry["id"],
                {
                    "frames": [
                        {
                            "rx_id": f["rx_id"],
                            "payload": f["payload"],
                            "is_negative": f["is_negative"],
                            "nrc": f["nrc"],
                        }
                        for f in parsed["frames"]
                    ],
                    "errors": parsed["errors"],
                },
                "nrc" if parsed["negative_responses"] else ("error" if parsed["errors"] else "ok"),
            ))

        if include_entries and len(entry_summaries) < max_entries:
            entry_summaries.append({
                "index": entry["index"],
                "ts": entry["ts"],
                "iso_time": entry["iso_time"],
                "command": entry["command"],
                "module_code": entry.get("module_code"),
                "tx_id": entry.get("tx_id"),
                "rx_id": entry.get("rx_id"),
                "raw_response": raw_resp,
                "frames_count": len(parsed["frames"]),
                "negative_responses": parsed["negative_responses"],
                "errors": parsed["errors"],
                "decoded_signals": entry_decoded,
            })

    readiness = decode_im_readiness(pid0101_bytes, pid0141_bytes) if pid0101_bytes else None
    wmi_info = lookup_wmi(detected_vin) if detected_vin else None
    app_summary = _summarize_app_logs(app_logs)

    report = {
        "ok": True,
        "input_format": input_format,
        "session": session_meta or None,
        "vehicle": {
            "requested_vehicle_slug": explicit_slug,
            "vin": detected_vin,
            "wmi": wmi_info,
            "fuel_type_code": fuel_type_code,
            "ignition_type": ignition_type,
            "matched_profile": matched_profile,
        },
        "summary": {
            "total_entries": len(raw_entries),
            "decoded_signal_count": len(signal_stats),
            "total_samples_decoded": len(decoded_samples_to_persist),
            "passive_frame_count": passive_frame_count,
            "obd_dtc_count": sum(len(v) for v in obd_dtcs.values()),
            "uds_dtc_count": len(uds_dtcs),
            "alert_count": len(alerts_seen),
            "negative_response_count": len(negative_responses),
            "bus_error_count": len(bus_errors),
            "tx_ids": sorted(tx_ids_seen),
            "rx_ids": sorted(rx_ids_seen),
            "supported_pid_count": len(supported_pids),
        },
        "findings": [],
        "signals": signal_stats,
        "passive_can": {
            k: {**v, "known_signals": sorted(v["known_signals"])}
            for k, v in sorted(passive_can_summary.items())
        },
        "alerts": list(alerts_seen.values()),
        "dtcs": obd_dtcs,
        "freeze_frame": freeze_frame if (freeze_frame["dtc"] or freeze_frame["signals"]) else None,
        "uds_dtcs": uds_dtcs,
        "uds_snapshots": uds_snapshots,
        "uds_extended_data": uds_ext_data,
        "readiness": readiness,
        "mode06_results": mode06_results,
        "mode06_supported_mids": mode06_supported_mids,
        "mode09": {
            "cvns": mode09_cvns,
            "ipt_counters": mode09_ipt,
            "calibration_ids": mode09_cal_ids,
            "ecu_names": mode09_ecu_names,
        },
        "ident_sheets": dict(ident_sheets),
        "supported_pids": sorted(supported_pids),
        "negative_responses": negative_responses[:100],
        "bus_errors": bus_errors[:100],
        "app_logs_summary": app_summary,
        "entries": entry_summaries,
        "_decoded_samples": decoded_samples_to_persist,
        "_parsed_updates": parsed_updates,
    }
    report["findings"] = _build_findings(report)
    return report


def _record_signal_stat(signal_stats, alerts_seen, sig_def, value, entry, raw_hex):
    key = sig_def["signal_key"]
    stat = signal_stats.get(key)
    is_num = isinstance(value, (int, float)) and not isinstance(value, bool)
    if stat is None:
        stat = {
            "signal_key": key,
            "name": sig_def.get("name") or key,
            "unit": sig_def.get("unit") or "",
            "command": sig_def.get("command") or "",
            "module_code": sig_def.get("module_code") or entry.get("module_code"),
            "count": 0,
            "first": value,
            "last": value,
            "min": value if is_num else None,
            "max": value if is_num else None,
            "avg": value if is_num else None,
            "_sum": float(value) if is_num else 0.0,
            "_num_count": 1 if is_num else 0,
            "last_raw_hex": raw_hex,
        }
        signal_stats[key] = stat
    else:
        stat["last"] = value
        stat["last_raw_hex"] = raw_hex
        if is_num:
            stat["min"] = value if stat["min"] is None else min(stat["min"], value)
            stat["max"] = value if stat["max"] is None else max(stat["max"], value)
            stat["_sum"] += float(value)
            stat["_num_count"] += 1
            stat["avg"] = round(stat["_sum"] / stat["_num_count"], 3)
    stat["count"] += 1

    thresh = _evaluate_thresholds(sig_def, value)
    if thresh:
        existing = alerts_seen.get(key)
        if existing is None or (thresh["severity"] == "critical" and existing["severity"] != "critical"):
            alerts_seen[key] = {
                "signal_key": key,
                "name": sig_def.get("name") or key,
                "unit": sig_def.get("unit") or "",
                "value": value,
                "severity": thresh["severity"],
                "bound": thresh["bound"],
                "threshold": thresh["threshold"],
                "index": entry["index"],
            }


def _strip_internal_fields(report):
    for stat in report["signals"].values():
        stat.pop("_sum", None)
        stat.pop("_num_count", None)
    report.pop("_decoded_samples", None)
    report.pop("_parsed_updates", None)
    return report


def analyze_raw(
    content,
    input_format="auto",
    db=None,
    vehicle_slug=None,
    command=None,
    include_entries=False,
    max_entries=200,
    persist_session=False,
    filename=None,
    vin=None,
):
    """
    Analyzes raw ELM327 text, JSON, or JSONL input offline without a live vehicle connection.
    Optionally persists the parsed entries as a new SQLite session when `persist_session=True`.
    """
    try:
        detected_format, entries, app_logs, session_meta = parse_raw_input(
            content, input_format=input_format, command=command
        )
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}

    if vin is not None and not isinstance(vin, str):
        vin = str(vin)
    if vin and not session_meta.get("vin"):
        session_meta["vin"] = vin

    max_cap = max(1, min(int(max_entries or 200), 2000))
    report = _analyze_entries(
        entries,
        app_logs=app_logs,
        session_meta=session_meta,
        db=db,
        vehicle_slug=vehicle_slug,
        include_entries=bool(include_entries),
        max_entries=max_cap,
        input_format=detected_format,
    )

    if persist_session and db is not None:
        jsonl_payload = "\n".join(
            json.dumps({
                "ts": e["ts"],
                "iso_time": e["iso_time"],
                "command": e["command"],
                "raw_response": e["raw_response"],
                "module_code": e.get("module_code"),
                "tx_id": e.get("tx_id"),
                "rx_id": e.get("rx_id"),
            }, ensure_ascii=False)
            for e in entries
        )
        imp = db.import_jsonl_session(
            jsonl_payload,
            filename=filename or f"raw_analysis.{detected_format}",
            vehicle_slug=(report["vehicle"].get("matched_profile") or {}).get("slug") or vehicle_slug,
            vin=report["vehicle"].get("vin") or vin,
            app_logs=app_logs or None,
        )
        sid = imp["session_id"]
        persisted_samples = 0
        if report["_decoded_samples"]:
            persisted_samples = db.log_telemetry_batch(sid, report["_decoded_samples"])
        report["persisted_session"] = {
            "session_id": sid,
            "imported_count": imp.get("imported_count", 0),
            "persisted_samples": persisted_samples,
        }

    return _strip_internal_fields(report)


def analyze_session(
    db,
    session_id,
    vehicle_slug=None,
    include_entries=False,
    max_entries=200,
    persist_decode=False,
    force_redecode=False,
):
    """
    Analyzes an existing SQLite diagnostic session (`raw_bus_logs` + `app_logs`).
    When `persist_decode=True`, backfills missing `parsed_json` and `telemetry_samples`.
    """
    if db is None:
        return {"ok": False, "error": "Database instance is required"}
    try:
        sid = int(session_id)
    except (TypeError, ValueError):
        return {"ok": False, "error": "Invalid session_id"}

    sess = db.get_session(sid)
    if not sess:
        return {"ok": False, "error": f"Session #{sid} not found"}

    raw_rows = db.get_session_raw_logs(sid, limit=50000, offset=0)
    app_rows = db.get_session_app_logs(sid, limit=10000)
    entries = []
    for idx, row in enumerate(raw_rows):
        norm = _normalize_raw_entry(row, idx)
        norm["id"] = row.get("id")
        norm["existing_parsed_json"] = row.get("parsed_json")
        entries.append(norm)

    max_cap = max(1, min(int(max_entries or 200), 2000))
    report = _analyze_entries(
        entries,
        app_logs=app_rows,
        session_meta=sess,
        db=db,
        vehicle_slug=vehicle_slug,
        include_entries=bool(include_entries),
        max_entries=max_cap,
        input_format="sqlite_session",
    )

    persisted_samples = 0
    updated_raw_rows = 0
    if persist_decode:
        existing_samples = db.get_session_samples(sid, limit=1, offset=0)
        decoded_samples = report["_decoded_samples"]
        if decoded_samples and (force_redecode or not existing_samples):
            persisted_samples = db.log_telemetry_batch(
                sid,
                decoded_samples,
                replace=bool(force_redecode and existing_samples),
            )

        updates = []
        for row, (_, parsed_obj, status_val) in zip(raw_rows, report["_parsed_updates"]):
            if force_redecode or not row.get("parsed_json"):
                updates.append((
                    json.dumps(parsed_obj, ensure_ascii=False, default=str),
                    status_val,
                    row["id"],
                ))
        if updates:
            with db._lock:
                with db._connect() as conn:
                    conn.executemany(
                        "UPDATE raw_bus_logs SET parsed_json = ?, status = ? WHERE id = ?",
                        updates,
                    )
            updated_raw_rows = len(updates)

    report["persisted_samples"] = persisted_samples
    report["updated_raw_rows"] = updated_raw_rows
    return _strip_internal_fields(report)
