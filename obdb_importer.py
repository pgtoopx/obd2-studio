"""Importer for OBDb signalsets/v3/*.json into StudioDB modules and signals."""

import json
import math

_STD_HEADER_CODES = {
    "7E0": ("ECM", "Engine Control Module", "7E8"),
    "7E1": ("TCM", "Transmission Control Module", "7E9"),
    "7E2": ("HYB", "Hybrid / Powertrain Module", "7EA"),
    "7E3": ("BECM", "Battery Energy Control Module", "7EB"),
}


def _parse_cmd(cmd_value):
    """Return (command_hex, response_prefix_hex, protocol_name) from OBDb cmd."""
    if isinstance(cmd_value, dict):
        if not cmd_value:
            raise ValueError("Empty OBDb cmd object")
        service, pid = next(iter(cmd_value.items()))
        svc_clean = str(service).strip().upper().zfill(2)
        pid_clean = str(pid).strip().upper()
    else:
        raw = str(cmd_value or "").strip().upper().replace(" ", "")
        if len(raw) < 2:
            raise ValueError(f"Invalid OBDb cmd: {cmd_value!r}")
        svc_clean, pid_clean = raw[:2], raw[2:]

    svc_int = int(svc_clean, 16)
    resp_svc = f"{(svc_int + 0x40) & 0xFF:02X}"
    command = f"{svc_clean}{pid_clean}"
    response_prefix = f"{resp_svc}{pid_clean}"
    protocol = "obd2_j1979" if 0x01 <= svc_int <= 0x0A else "uds_iso14229"
    return command, response_prefix, protocol


def _infer_rx_id(tx_id):
    tx_upper = str(tx_id or "7E0").strip().upper()
    if tx_upper in _STD_HEADER_CODES:
        return _STD_HEADER_CODES[tx_upper][2]
    try:
        tx_int = int(tx_upper, 16)
        if 0x700 <= tx_int <= 0x7EF and tx_int != 0x7DF:
            return f"{tx_int + 8:03X}"
    except ValueError:
        pass
    return tx_upper


def _module_code_for_header(tx_id, module_prefix="ECU"):
    tx_upper = str(tx_id or "7E0").strip().upper()
    if tx_upper in _STD_HEADER_CODES:
        return _STD_HEADER_CODES[tx_upper][0], _STD_HEADER_CODES[tx_upper][1]
    return f"{module_prefix}_{tx_upper}", f"ECU {tx_upper}"


def import_obdb_signalset(
    studio_db,
    vehicle_slug,
    signalset,
    base_slug=None,
    vehicle_name=None,
    module_prefix="ECU",
    assume_bix_includes_prefix=True,
):
    """
    Import an OBDb v3 signalset JSON/dict into StudioDB.

    Normalizes `fmt.bix` relative to post-prefix `data_bytes` expected by
    `protocol_engine.decode_signal()`.
    """
    payload = json.loads(signalset) if isinstance(signalset, str) else signalset
    commands = payload.get("commands") if isinstance(payload, dict) else payload
    if not isinstance(commands, list):
        raise ValueError("OBDb signalset must contain a 'commands' list")

    if not studio_db.get_vehicle(vehicle_slug):
        studio_db.create_vehicle(
            {
                "slug": vehicle_slug,
                "name": vehicle_name or vehicle_slug,
                "extends_slug": base_slug,
            }
        )

    seen_modules = set()
    modules_imported = 0
    signals_imported = 0

    for entry in commands:
        tx_id = str(entry.get("hdr") or "7E0").strip().upper()
        rx_id = str(entry.get("rax") or _infer_rx_id(tx_id)).strip().upper()
        command, response_prefix, protocol = _parse_cmd(entry.get("cmd"))
        prefix_bits = (len(response_prefix) // 2) * 8

        mod_code, mod_name = _module_code_for_header(tx_id, module_prefix=module_prefix)
        if mod_code not in seen_modules:
            studio_db.upsert_module(
                vehicle_slug,
                {
                    "code": mod_code,
                    "name": mod_name,
                    "tx_id": tx_id,
                    "rx_id": rx_id,
                    "protocol": protocol,
                    "discovery_status": "community",
                    "notes": "Imported from OBDb v3 signalset",
                },
            )
            seen_modules.add(mod_code)
            modules_imported += 1

        for sig in entry.get("signals") or []:
            sig_id = str(sig.get("id") or sig.get("signal_key") or "").strip()
            if not sig_id:
                continue
            fmt = sig.get("fmt") or {}
            raw_bix = int(fmt.get("bix", 0))
            if assume_bix_includes_prefix and raw_bix >= prefix_bits:
                norm_bix = raw_bix - prefix_bits
            else:
                norm_bix = raw_bix

            bit_len = int(fmt.get("len", fmt.get("bit_len", 8)))
            min_bytes = max(1, math.ceil((norm_bix + bit_len) / 8))

            signal_data = {
                "signal_key": sig_id,
                "module_code": mod_code,
                "command": command,
                "response_prefix": response_prefix,
                "name": sig.get("name") or sig_id,
                "short_name": sig.get("short") or sig.get("short_name") or sig_id[:18],
                "unit": fmt.get("unit", sig.get("unit", "")),
                "category": sig.get("category") or "general",
                "min_val": fmt.get("min", 0),
                "max_val": fmt.get("max", 100),
                "description": sig.get("description") or entry.get("description"),
                "bix": norm_bix,
                "bit_len": bit_len,
                "endian": "little" if fmt.get("endian") == "little" else "big",
                "signed": 1 if fmt.get("sign") or fmt.get("signed") else 0,
                "mul": float(fmt.get("mul", 1.0)),
                "div": float(fmt.get("div", 1.0)),
                "add_offset": float(fmt.get("add", fmt.get("add_offset", 0.0))),
                "round_digits": fmt.get("round_digits"),
                "min_bytes": min_bytes,
                "enum_map": fmt.get("map") or fmt.get("enum_map"),
                "validation_status": "community",
                "access_mode": "read_only",
                "source": "obdb",
            }
            studio_db.upsert_signal(vehicle_slug, signal_data)
            signals_imported += 1

    return {
        "vehicle_slug": vehicle_slug,
        "modules_imported": modules_imported,
        "signals_imported": signals_imported,
    }
