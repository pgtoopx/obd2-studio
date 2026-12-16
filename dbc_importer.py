"""Lightweight Vector CANdb++ (.dbc) parser and importer for OBD2 Studio."""

import math
import re

_BO_RE = re.compile(
    r"^\s*BO_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(\d+)\s+([A-Za-z0-9_]+)"
)
_SG_RE = re.compile(
    r"^\s*SG_\s+([A-Za-z0-9_]+)(?:\s+(M|m\d+))?\s*:\s*"
    r"(\d+)\|(\d+)@([01])([+-])\s*"
    r"\(\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*,\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*\)\s*"
    r"\[\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*\|\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*\]\s*"
    r'"([^"]*)"'
)
_VAL_BLOCK_RE = re.compile(
    r'VAL_\s+(\d+)\s+([A-Za-z0-9_]+)\s+((?:-?\d+\s+"[^"]*"\s*)+)\s*;',
    re.MULTILINE,
)
_VAL_PAIR_RE = re.compile(r'(-?\d+)\s+"([^"]*)"')
_CM_SG_RE = re.compile(
    r'CM_\s+SG_\s+(\d+)\s+([A-Za-z0-9_]+)\s+"((?:[^"\\]|\\.)*)"\s*;',
    re.MULTILINE | re.DOTALL,
)


def _infer_dbc_category(name, unit):
    text = f"{name} {unit}".lower()
    if "rpm" in text or "engine" in text or "torque" in text:
        return "engine"
    if "temp" in text or "coolant" in text or unit.strip() in ("C", "°C", "degC", "F"):
        return "thermal"
    if "volt" in text or "amp" in text or "batt" in text or "soc" in text or unit.strip() in ("V", "A", "mV"):
        return "electrical"
    if "press" in text or "boost" in text or "map" in text or "kpa" in text or "bar" in text:
        return "air_fuel"
    if "speed" in text or "km/h" in text or "mph" in text or "wheel" in text:
        return "vehicle"
    return "can_dbc"


def _format_dbc_can_id(raw_id):
    extended = bool(raw_id & 0x80000000)
    can_id_int = raw_id & 0x1FFFFFFF
    can_id_hex = (
        f"{can_id_int:08X}" if (extended or can_id_int > 0x7FF) else f"{can_id_int:03X}"
    )
    return can_id_hex, can_id_int, extended


def parse_dbc(dbc_text, module_code="CAN_MON"):
    """
    Parse a Vector `.dbc` text into normalized OBD2 Studio signal definitions.

    Converts Motorola `@0` Vector bit numbering to contiguous MSB0 `bix` used
    by `protocol_engine.decode_signal()`, leaving Intel `@1` `start_bit` as-is.
    """
    if not isinstance(dbc_text, str) or not dbc_text.strip():
        raise ValueError("DBC text cannot be empty")

    eff_module = str(module_code or "CAN_MON").strip().upper() or "CAN_MON"
    messages = []
    signals = []
    warnings = []
    signals_by_lookup = {}
    current_msg = None

    for line in dbc_text.splitlines():
        bo_m = _BO_RE.match(line)
        if bo_m:
            raw_id = int(bo_m.group(1))
            msg_name = bo_m.group(2)
            dlc = int(bo_m.group(3))
            tx_node = bo_m.group(4)
            if msg_name == "VECTOR__INDEPENDENT_SIG_MSG" or raw_id == 0xC0000000:
                current_msg = None
                warnings.append(f"Skipped pseudo-message {msg_name}")
                continue
            can_id_hex, can_id_int, extended = _format_dbc_can_id(raw_id)
            current_msg = {
                "raw_id": raw_id,
                "can_id": can_id_hex,
                "can_id_int": can_id_int,
                "extended": extended,
                "name": msg_name,
                "dlc": dlc,
                "transmitter": tx_node,
            }
            messages.append(current_msg)
            continue

        sg_m = _SG_RE.match(line)
        if sg_m:
            if current_msg is None:
                continue
            sig_name = sg_m.group(1)
            mux = sg_m.group(2)
            start_bit = int(sg_m.group(3))
            bit_len = max(1, int(sg_m.group(4)))
            byte_order = sg_m.group(5)
            sign_char = sg_m.group(6)
            factor = float(sg_m.group(7))
            offset = float(sg_m.group(8))
            min_val = float(sg_m.group(9))
            max_val = float(sg_m.group(10))
            unit = sg_m.group(11).strip()

            if mux:
                warnings.append(
                    f"Signal {sig_name} ({current_msg['can_id']}) uses multiplexer '{mux}'; imported with direct bit layout."
                )

            if byte_order == "0":
                endian = "big"
                bix = (start_bit // 8) * 8 + (7 - (start_bit % 8))
            else:
                endian = "little"
                bix = start_bit

            if min_val == 0.0 and max_val == 0.0:
                max_val = 100.0

            dlc_cap = current_msg["dlc"] if current_msg["dlc"] > 0 else 8
            min_bytes = max(1, min(dlc_cap, math.ceil((bix + bit_len) / 8)))
            clean_key = re.sub(r"[^A-Z0-9]+", "_", sig_name.upper()).strip("_") or "SIG"
            signal_key = f"CAN_{current_msg['can_id']}_{clean_key}"

            sig_obj = {
                "signal_key": signal_key,
                "module_code": eff_module,
                "command": f"CAN:{current_msg['can_id']}",
                "response_prefix": current_msg["can_id"],
                "name": sig_name,
                "short_name": sig_name[:18],
                "unit": unit,
                "category": _infer_dbc_category(sig_name, unit),
                "min_val": min_val,
                "max_val": max_val,
                "description": f"DBC {current_msg['name']} (0x{current_msg['can_id']})",
                "bix": bix,
                "bit_len": bit_len,
                "endian": endian,
                "signed": 1 if sign_char == "-" else 0,
                "mul": factor,
                "div": 1.0,
                "add_offset": offset,
                "round_digits": None,
                "min_bytes": min_bytes,
                "enum_map": None,
                "validation_status": "community",
                "access_mode": "read_only",
                "source": "dbc",
            }
            signals.append(sig_obj)
            signals_by_lookup[(current_msg["raw_id"], sig_name)] = sig_obj
            continue

        if current_msg is not None and not line.strip():
            current_msg = None

    for val_m in _VAL_BLOCK_RE.finditer(dbc_text):
        raw_id = int(val_m.group(1))
        sig_name = val_m.group(2)
        target = signals_by_lookup.get((raw_id, sig_name))
        if not target:
            continue
        enum_map = {}
        for pair_m in _VAL_PAIR_RE.finditer(val_m.group(3)):
            enum_map[str(int(pair_m.group(1)))] = pair_m.group(2)
        if enum_map:
            target["enum_map"] = enum_map

    for cm_m in _CM_SG_RE.finditer(dbc_text):
        raw_id = int(cm_m.group(1))
        sig_name = cm_m.group(2)
        target = signals_by_lookup.get((raw_id, sig_name))
        if not target:
            continue
        desc = cm_m.group(3).replace('\\"', '"').strip()
        if desc:
            target["description"] = desc

    return {
        "ok": True,
        "messages_parsed": len(messages),
        "signals_parsed": len(signals),
        "messages": messages,
        "signals": signals,
        "warnings": warnings,
    }


def import_dbc_signalset(
    studio_db,
    vehicle_slug,
    dbc_text,
    base_slug=None,
    vehicle_name=None,
    module_code="CAN_MON",
):
    """Parse a `.dbc` file/string and upsert its passive CAN signals into StudioDB."""
    parsed = parse_dbc(dbc_text, module_code=module_code)
    if not studio_db.get_vehicle(vehicle_slug):
        studio_db.create_vehicle(
            {
                "slug": vehicle_slug,
                "name": vehicle_name or vehicle_slug,
                "extends_slug": base_slug,
            }
        )

    eff_module = str(module_code or "CAN_MON").strip().upper() or "CAN_MON"
    modules_imported = 0
    if parsed["signals"]:
        studio_db.upsert_module(
            vehicle_slug,
            {
                "code": eff_module,
                "name": "Monitor Pasivo CAN (DBC)",
                "tx_id": "7DF",
                "rx_id": "",
                "protocol": "can_passive",
                "discovery_status": "community",
                "notes": "Imported from Vector DBC definition",
            },
        )
        modules_imported = 1

    saved_signals = []
    for sig in parsed["signals"]:
        saved = studio_db.upsert_signal(vehicle_slug, sig)
        saved_signals.append(saved)

    return {
        "vehicle_slug": vehicle_slug,
        "messages_parsed": parsed["messages_parsed"],
        "modules_imported": modules_imported,
        "signals_imported": len(saved_signals),
        "signals": saved_signals,
        "warnings": parsed["warnings"],
    }
