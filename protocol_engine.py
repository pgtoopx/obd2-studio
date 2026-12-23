"""
Motor de protocolo OBD-II / ISO-TP / UDS (ISO 14229) para OBD2 Studio.
Implementación pura con biblioteca estándar de Python 3.14 (sin dependencias externas obligatorias).
"""

import json
import re
import time

from pid_catalog import (
    dec_cac_temp_77,
    dec_dpf_aftertreatment_status,
    dec_dpf_deltap,
    dec_dpf_inlet_p,
    dec_dpf_outlet_p,
    dec_dpf_regen_avgd,
    dec_dpf_regen_avgt,
    dec_dpf_regen_trigger,
    dec_egr_69_act_a,
    dec_egr_69_act_b,
    dec_egr_69_cmd_a,
    dec_egr_69_cmd_b,
    dec_egr_temp_6b,
    dec_egt_78,
    dec_egt_78_s2,
    dec_egt_78_s3,
    dec_o2_8c_s1,
    dec_o2_8c_s2,
    dec_rail_6d_act,
    dec_rail_6d_cmd,
    dec_turbo_inlet_6f,
    dec_turbo_temp_75,
    dec_vgt_act,
    dec_vgt_pos,
    decode_dtc_pair,
    describe_dtc,
)
from protocol_frames import (
    BUS_PROTOCOLS,
    NRC_DESCRIPTIONS,
    _CAN_ID_RE,
    _ELM_ERROR_MARKERS,
    _ELM_IGNORE_LINES,
    _HEX_PAIR_RE,
    _INDEXED_LINE_RE,
    _finalize_payload,
    _is_can_id,
    _is_hex_byte,
    _split_lines_or_flat_frames,
    describe_nrc,
    extract_response_payload,
    format_bus_protocol_cmd,
    normalize_bus_protocol,
    parse_elm_frames,
)

_STANDARD_CAN_11BIT_EXTRA = (
    "700", "710", "720", "726", "730", "740",
    "750", "760", "780", "7A0", "7C0", "7D0",
)
_SW_CAN_11BIT_IDS = ("241", "244", "24C", "252", "640", "7E0", "7E1", "7E2")
_CAN_29BIT_ECU_IDS = ("00", "10", "11", "18", "28", "30", "40", "50", "60", "70", "F1")
_KWP2000_TARGET_ADDRS = ("10", "11", "28", "33", "40")
_J1850_TARGET_ADDRS = ("10", "11", "28", "40", "58", "60")


def _normalize_data_bytes(data_bytes):
    """Normaliza entrada (bytes, bytearray, list[int], list[str]) a (list[int], list[str])."""
    if data_bytes is None:
        return [], []
    if isinstance(data_bytes, (bytes, bytearray)):
        ints = list(data_bytes)
        return ints, [f"{b:02X}" for b in ints]
    if isinstance(data_bytes, str):
        tokens = [t for t in data_bytes.replace(":", " ").split() if _is_hex_byte(t)]
        ints = [int(t, 16) for t in tokens]
        return ints, [t.upper() for t in tokens]
    ints = []
    hexs = []
    for item in data_bytes:
        if isinstance(item, int):
            v = item & 0xFF
            ints.append(v)
            hexs.append(f"{v:02X}")
        elif isinstance(item, str):
            v = int(item, 16) & 0xFF
            ints.append(v)
            hexs.append(f"{v:02X}")
    return ints, hexs


def _extract_bits(bytes_int, bix, bit_len, endian="big", signed=False):
    """Extrae un campo entero de `bit_len` bits desde el desplazamiento `bix`."""
    if bit_len <= 0 or bix < 0:
        return None
    total_bits = len(bytes_int) * 8
    if bix + bit_len > total_bits:
        return None

    if bix % 8 == 0 and bit_len % 8 == 0:
        byte_start = bix // 8
        byte_count = bit_len // 8
        chunk = bytes(bytes_int[byte_start : byte_start + byte_count])
        byteorder = "little" if str(endian).lower() == "little" else "big"
        return int.from_bytes(chunk, byteorder=byteorder, signed=bool(signed))

    # Extracción a nivel de bit (orden MSB-first estándar CAN / Motorola o little-endian)
    if str(endian).lower() == "little":
        total = int.from_bytes(bytes(bytes_int), byteorder="little", signed=False)
        raw_val = (total >> bix) & ((1 << bit_len) - 1)
    else:
        total = int.from_bytes(bytes(bytes_int), byteorder="big", signed=False)
        shift = total_bits - (bix + bit_len)
        raw_val = (total >> shift) & ((1 << bit_len) - 1)

    if signed and (raw_val & (1 << (bit_len - 1))):
        raw_val -= 1 << bit_len
    return raw_val


_FUEL_SYSTEM_STATUS_BITS = (
    (0x01, "Open loop (insufficient engine temp)"),
    (0x02, "Closed loop (O2 sensor feedback)"),
    (0x04, "Open loop (engine load / decel fuel cut)"),
    (0x08, "Open loop (system failure)"),
    (0x10, "Closed loop (O2 feedback fault)"),
)


def _decode_fuel_system_byte(byte_val):
    if byte_val == 0:
        return "Off / Inactive"
    parts = [label for mask, label in _FUEL_SYSTEM_STATUS_BITS if byte_val & mask]
    if parts:
        return " + ".join(parts)
    return f"Unknown (0x{byte_val:02X})"


_ATRV_LINE_RE = re.compile(r"^(\d+(?:\.\d+)?)V$", re.IGNORECASE)


def parse_atrv_voltage(raw_text):
    """Parse ELM327 ATRV responses strictly matching ^\\d+(\\.\\d+)?V$ per line."""
    if raw_text is None:
        return None
    cleaned = str(raw_text).replace(">", "").replace("\r", "\n")
    for line in cleaned.split("\n"):
        line = line.strip()
        if not line or line.upper() == "ATRV":
            continue
        m = _ATRV_LINE_RE.match(line)
        if m:
            return round(float(m.group(1)), 2)
    return None


def _run_special_decoder(name, ints, hexs, raw_text=None):
    if name == "fuel_system_03":
        if not ints:
            return None
        s1 = _decode_fuel_system_byte(ints[0])
        if len(ints) >= 2 and ints[1] != 0:
            s2 = _decode_fuel_system_byte(ints[1])
            return f"S1: {s1} | S2: {s2}"
        return s1
    if name == "egr_temp_6b":
        return dec_egr_temp_6b(hexs)
    if name == "cac_temp_77":
        return dec_cac_temp_77(hexs)
    if name == "turbo_temp_75":
        return dec_turbo_temp_75(hexs)
    if name == "vgt_pos":
        return dec_vgt_pos(hexs)
    if name == "vgt_act":
        return dec_vgt_act(hexs)
    if name == "dpf_deltap":
        return dec_dpf_deltap(hexs)
    if name == "dpf_inlet_p":
        return dec_dpf_inlet_p(hexs)
    if name == "dpf_outlet_p":
        return dec_dpf_outlet_p(hexs)
    if name in ("o2_wide_8c_s1", "dpf_soot"):
        return dec_o2_8c_s1(hexs)
    if name == "o2_wide_8c_s2":
        return dec_o2_8c_s2(hexs)
    if name == "egt_78_s1":
        return dec_egt_78(hexs)
    if name == "egt_78_s2":
        return dec_egt_78_s2(hexs)
    if name == "egt_78_s3":
        return dec_egt_78_s3(hexs)
    if name == "egr_69_cmd_a":
        return dec_egr_69_cmd_a(hexs)
    if name == "egr_69_act_a":
        return dec_egr_69_act_a(hexs)
    if name == "egr_69_cmd_b":
        return dec_egr_69_cmd_b(hexs)
    if name == "egr_69_act_b":
        return dec_egr_69_act_b(hexs)
    if name == "rail_6d_cmd":
        return dec_rail_6d_cmd(hexs)
    if name == "rail_6d_act":
        return dec_rail_6d_act(hexs)
    if name == "turbo_inlet_6f":
        return dec_turbo_inlet_6f(hexs)
    if name == "dpf_aftertreatment_status":
        return dec_dpf_aftertreatment_status(hexs)
    if name == "dpf_regen_trigger":
        return dec_dpf_regen_trigger(hexs)
    if name == "dpf_regen_avgt":
        return dec_dpf_regen_avgt(hexs)
    if name == "dpf_regen_avgd":
        return dec_dpf_regen_avgd(hexs)
    if name == "atrv":
        return parse_atrv_voltage(raw_text)
    if name == "ascii":
        if not ints:
            return None
        chars = [chr(b) for b in ints if 32 <= b <= 126]
        text = "".join(chars).strip()
        return text if text else None
    if name == "hex":
        return " ".join(hexs) if hexs else None
    return None


def decode_signal(signal_def, data_bytes, raw_text=None):
    """
    Decodifica una señal usando campos declarativos (`bix`, `bit_len`, `endian`,
    `signed`, `mul`, `div`, `add_offset`, `round_digits`, `enum_map`, `special_decoder`).
    Mantiene paridad exacta con los decodificadores de `pid_catalog.py`.
    """
    ints, hexs = _normalize_data_bytes(data_bytes)
    min_bytes = int(signal_def.get("min_bytes") or 0)
    special = signal_def.get("special_decoder")

    if special:
        if min_bytes and len(ints) < min_bytes:
            return None
        return _run_special_decoder(special, ints, hexs, raw_text=raw_text)

    if min_bytes and len(ints) < min_bytes:
        return None

    bix = int(signal_def.get("bix", 0))
    bit_len = int(signal_def.get("bit_len", 8))
    endian = signal_def.get("endian", "big")
    signed = bool(signal_def.get("signed", False))

    raw_val = _extract_bits(ints, bix, bit_len, endian=endian, signed=signed)
    if raw_val is None:
        return None

    enum_map = signal_def.get("enum_map")
    if enum_map:
        if isinstance(enum_map, str):
            try:
                enum_map = json.loads(enum_map)
            except Exception:
                enum_map = None
        if isinstance(enum_map, dict):
            key_str = str(raw_val)
            if key_str in enum_map:
                return enum_map[key_str]
            if raw_val in enum_map:
                return enum_map[raw_val]

    mul = float(signal_def.get("mul", 1.0))
    div = float(signal_def.get("div", 1.0))
    add_offset = float(signal_def.get("add_offset", 0.0))
    if div == 0:
        div = 1.0

    # Preservar aritmética entera exacta cuando la fórmula es puramente aditiva
    if mul == 1.0 and div == 1.0 and add_offset.is_integer():
        return int(raw_val + int(add_offset))

    val = (raw_val * mul) / div + add_offset
    round_digits = signal_def.get("round_digits")
    if round_digits is not None:
        round_digits = int(round_digits)
        if round_digits == 0:
            return int(round(val))
        return round(val, round_digits)
    return val


def _decode_uds_status_flags(status):
    return {
        "test_failed": bool(status & 0x01),
        "test_failed_this_cycle": bool(status & 0x02),
        "pending": bool(status & 0x04),
        "confirmed": bool(status & 0x08),
        "not_completed_since_clear": bool(status & 0x10),
        "failed_since_clear": bool(status & 0x20),
        "not_completed_this_cycle": bool(status & 0x40),
        "warning_indicator": bool(status & 0x80),
    }


def decode_uds_dtcs(payload_bytes):
    """
    Decodifica respuesta UDS Service 0x19 subfunción 0x02:
    `59 02 <DTCStatusAvailabilityMask> [<B1> <B2> <B3> <STATUS>]*`
    """
    ints, hexs = _normalize_data_bytes(payload_bytes)
    if len(ints) < 3:
        return {"ok": False, "error": "Payload UDS 0x59 demasiado corto", "dtcs": []}
    if ints[0] != 0x59 or ints[1] != 0x02:
        return {
            "ok": False,
            "error": f"Se esperaba respuesta 59 02, se recibió {hexs[0]} {hexs[1]}",
            "dtcs": [],
        }

    avail_mask = ints[2]
    dtcs = []
    for i in range(3, len(ints) - 3, 4):
        b1, b2, b3, status = ints[i], ints[i + 1], ints[i + 2], ints[i + 3]
        code = decode_dtc_pair(f"{b1:02X}", f"{b2:02X}")
        if not code:
            continue
        ftb = f"{b3:02X}"
        dtcs.append({
            "code": code,
            "ftb": ftb,
            "full_code": f"{code}-{ftb}" if b3 else code,
            "dtc_bytes_hex": f"{b1:02X}{b2:02X}{b3:02X}",
            "status_hex": f"{status:02X}",
            "status_flags": _decode_uds_status_flags(status),
            "description": describe_dtc(code),
        })

    return {
        "ok": True,
        "availability_mask": f"{avail_mask:02X}",
        "dtcs": dtcs,
    }


ISO14229_IDENT_DIDS = {
    "F180": {"did": "F180", "label": "Boot Software Identification", "mode": "ascii"},
    "F181": {"did": "F181", "label": "Application Software Identification", "mode": "ascii"},
    "F182": {"did": "F182", "label": "Application Data Identification", "mode": "hex_or_ascii"},
    "F186": {"did": "F186", "label": "Active Diagnostic Session", "mode": "session"},
    "F187": {"did": "F187", "label": "Vehicle Manufacturer Spare Part Number", "mode": "ascii"},
    "F188": {"did": "F188", "label": "Vehicle Manufacturer ECU Software Number", "mode": "ascii"},
    "F189": {"did": "F189", "label": "Vehicle Manufacturer ECU Software Version", "mode": "ascii"},
    "F18A": {"did": "F18A", "label": "System Supplier Identifier", "mode": "ascii"},
    "F18B": {"did": "F18B", "label": "ECU Manufacturing Date", "mode": "hex_or_ascii"},
    "F18C": {"did": "F18C", "label": "ECU Serial Number", "mode": "ascii"},
    "F190": {"did": "F190", "label": "Vehicle Identification Number (VIN)", "mode": "ascii"},
    "F191": {"did": "F191", "label": "Vehicle Manufacturer ECU Hardware Number", "mode": "ascii"},
    "F192": {"did": "F192", "label": "System Supplier ECU Hardware Number", "mode": "ascii"},
    "F194": {"did": "F194", "label": "System Supplier ECU Software Number", "mode": "ascii"},
    "F195": {"did": "F195", "label": "System Supplier ECU Software Version", "mode": "ascii"},
    "F197": {"did": "F197", "label": "System Name or Engine Type", "mode": "ascii"},
    "F19D": {"did": "F19D", "label": "ECU Installation Date", "mode": "hex_or_ascii"},
    "F19E": {"did": "F19E", "label": "ODX File Identifier", "mode": "ascii"},
}

_UDS_SESSION_NAMES = {
    0x01: "Default Session",
    0x02: "Programming Session",
    0x03: "Extended Diagnostic Session",
    0x04: "Safety System Diagnostic Session",
}

_STANDARD_SNAPSHOT_DIDS = {
    "F404": {"label": "Calculated Engine Load", "unit": "%", "byte_len": 1, "bix": 0, "bit_len": 8, "mul": 100.0, "div": 255.0, "round_digits": 1},
    "F405": {"label": "Engine Coolant Temp (ECT)", "unit": "°C", "byte_len": 1, "bix": 0, "bit_len": 8, "add_offset": -40.0},
    "F40B": {"label": "Intake Manifold Pressure (MAP)", "unit": "kPa", "byte_len": 1, "bix": 0, "bit_len": 8},
    "F40C": {"label": "Engine RPM", "unit": "RPM", "byte_len": 2, "bix": 0, "bit_len": 16, "div": 4.0, "round_digits": 0},
    "F40D": {"label": "Vehicle Speed", "unit": "km/h", "byte_len": 1, "bix": 0, "bit_len": 8},
    "F40F": {"label": "Intake Air Temp (IAT)", "unit": "°C", "byte_len": 1, "bix": 0, "bit_len": 8, "add_offset": -40.0},
    "F410": {"label": "Mass Air Flow (MAF)", "unit": "g/s", "byte_len": 2, "bix": 0, "bit_len": 16, "div": 100.0, "round_digits": 2},
    "F411": {"label": "Throttle Position", "unit": "%", "byte_len": 1, "bix": 0, "bit_len": 8, "mul": 100.0, "div": 255.0, "round_digits": 1},
    "F423": {"label": "Fuel Rail Pressure", "unit": "kPa", "byte_len": 2, "bix": 0, "bit_len": 16, "mul": 10.0, "round_digits": 0},
    "F442": {"label": "Control Module Voltage", "unit": "V", "byte_len": 2, "bix": 0, "bit_len": 16, "div": 1000.0, "round_digits": 2},
    "F446": {"label": "Ambient Air Temp", "unit": "°C", "byte_len": 1, "bix": 0, "bit_len": 8, "add_offset": -40.0},
    "F186": {"label": "Active Diagnostic Session", "unit": "", "byte_len": 1},
    "F190": {"label": "VIN", "unit": "", "byte_len": 17, "special_decoder": "ascii"},
}


def _decode_ident_did_value(data_bytes, mode="hex_or_ascii"):
    ints, hexs = _normalize_data_bytes(data_bytes)
    if not ints:
        return None
    if mode == "session":
        sid = ints[0]
        sname = _UDS_SESSION_NAMES.get(sid, f"Vendor/Custom Session")
        return f"{sname} (0x{sid:02X})"
    non_null = [b for b in ints if b != 0]
    printable = [chr(b) for b in non_null if 32 <= b <= 126]
    if mode == "ascii":
        if non_null and len(printable) == len(non_null):
            text = "".join(printable).strip()
            if text:
                return text
        if printable and len(printable) >= max(2, len(non_null) // 2):
            text = "".join(printable).strip()
            if text:
                return text
        return " ".join(hexs)
    # hex_or_ascii
    if non_null and len(printable) == len(non_null) and len(printable) >= 3:
        # Si parece fecha/identificador ASCII legible (incluye letras o separadores), devolver ASCII
        if any(ch.isalpha() or ch in "-_./:" for ch in printable):
            return "".join(printable).strip()
    return " ".join(hexs)


def _format_ascii_preview(hex_tokens):
    chars = []
    for tok in hex_tokens:
        try:
            v = int(tok, 16)
        except ValueError:
            continue
        if 32 <= v <= 126:
            chars.append(chr(v))
    return "".join(chars).strip()


def decode_uds_snapshot(payload_bytes, signal_catalog=None):
    """
    Decodifica respuesta UDS Service 0x19 subfunción 0x04 (Snapshot / Freeze Frame):
    `59 04 <DTC_B1> <DTC_B2> <DTC_B3> <STATUS> [<REC_NUM> <NUM_DIDS> [<DID_HI> <DID_LO> <DATA...>]*]*`
    """
    ints, hexs = _normalize_data_bytes(payload_bytes)
    if len(ints) < 6:
        return {"ok": False, "error": "Payload UDS 59 04 demasiado corto", "records": []}
    if ints[0] != 0x59 or ints[1] != 0x04:
        return {
            "ok": False,
            "error": f"Se esperaba respuesta 59 04, se recibió {hexs[0]} {hexs[1]}",
            "records": [],
        }

    b1, b2, b3, status = ints[2], ints[3], ints[4], ints[5]
    code = decode_dtc_pair(f"{b1:02X}", f"{b2:02X}") or f"{b1:02X}{b2:02X}"
    ftb = f"{b3:02X}"

    catalog_by_did = {}
    if isinstance(signal_catalog, dict):
        for k, sig in signal_catalog.items():
            did_k = str(k).strip().upper()
            if did_k.startswith("22") and len(did_k) == 6:
                did_k = did_k[2:]
            catalog_by_did[did_k] = sig
    elif isinstance(signal_catalog, (list, tuple)):
        for sig in signal_catalog:
            if not isinstance(sig, dict):
                continue
            cmd = str(sig.get("command") or sig.get("signal_key") or "").strip().upper()
            if cmd.startswith("22") and len(cmd) == 6:
                catalog_by_did.setdefault(cmd[2:], sig)
            elif len(cmd) == 4:
                catalog_by_did.setdefault(cmd, sig)

    records = []
    pos = 6
    while pos + 1 < len(ints):
        rec_num = ints[pos]
        num_dids = ints[pos + 1]
        pos += 2
        items = []
        unparsed_hex = None

        for did_idx in range(num_dids):
            if pos + 1 >= len(ints):
                break
            did_hex = f"{ints[pos]:02X}{ints[pos + 1]:02X}"
            pos += 2

            sig_def = catalog_by_did.get(did_hex)
            std_def = _STANDARD_SNAPSHOT_DIDS.get(did_hex)
            byte_len = None

            if sig_def:
                if sig_def.get("byte_len"):
                    byte_len = int(sig_def["byte_len"])
                elif sig_def.get("special_decoder") == "ascii" and std_def:
                    byte_len = std_def.get("byte_len")
                else:
                    bix = int(sig_def.get("bix") or 0)
                    blen = int(sig_def.get("bit_len") or 8)
                    min_b = int(sig_def.get("min_bytes") or 1)
                    byte_len = max(min_b, (bix + blen + 7) // 8) if blen > 0 else min_b
            elif std_def and std_def.get("byte_len"):
                byte_len = int(std_def["byte_len"])
            elif did_idx == num_dids - 1:
                byte_len = len(ints) - pos

            if byte_len is None or byte_len <= 0 or pos + byte_len > len(ints):
                rem = hexs[pos:]
                unparsed_hex = " ".join(rem) if rem else None
                items.append({
                    "did": did_hex,
                    "label": (sig_def or std_def or {}).get("name") or (std_def or {}).get("label") or f"DID {did_hex}",
                    "data_hex": unparsed_hex or "",
                    "value": None,
                    "unit": (sig_def or std_def or {}).get("unit", ""),
                    "unparsed": True,
                })
                pos = len(ints)
                break

            slice_hexs = hexs[pos : pos + byte_len]
            pos += byte_len

            decoded_val = None
            label = f"DID {did_hex}"
            unit = ""
            if sig_def:
                label = sig_def.get("name") or label
                unit = sig_def.get("unit", "")
                decoded_val = decode_signal(sig_def, slice_hexs)
            elif std_def:
                label = std_def.get("label") or label
                unit = std_def.get("unit", "")
                if did_hex == "F186":
                    decoded_val = _decode_ident_did_value(slice_hexs, "session")
                elif "bit_len" in std_def or std_def.get("special_decoder"):
                    decoded_val = decode_signal(std_def, slice_hexs)

            if decoded_val is None:
                ascii_p = _format_ascii_preview(slice_hexs)
                decoded_val = ascii_p if ascii_p and len(ascii_p) == len(slice_hexs) else " ".join(slice_hexs)

            items.append({
                "did": did_hex,
                "label": label,
                "data_hex": " ".join(slice_hexs),
                "byte_length": byte_len,
                "value": decoded_val,
                "unit": unit,
            })

        records.append({
            "record_number": f"{rec_num:02X}",
            "num_dids": num_dids,
            "items": items,
            "unparsed_hex": unparsed_hex,
        })

    return {
        "ok": True,
        "code": code,
        "ftb": ftb,
        "full_code": f"{code}-{ftb}" if b3 else code,
        "dtc_bytes_hex": f"{b1:02X}{b2:02X}{b3:02X}",
        "status_hex": f"{status:02X}",
        "status_flags": _decode_uds_status_flags(status),
        "description": describe_dtc(code),
        "records": records,
    }


def decode_uds_extended_data(payload_bytes):
    """
    Decodifica respuesta UDS Service 0x19 subfunción 0x06 (DTC Extended Data):
    `59 06 <DTC_B1> <DTC_B2> <DTC_B3> <STATUS> [<REC_NUM> <DATA...>]*`
    """
    ints, hexs = _normalize_data_bytes(payload_bytes)
    if len(ints) < 6:
        return {"ok": False, "error": "Payload UDS 59 06 demasiado corto", "records": []}
    if ints[0] != 0x59 or ints[1] != 0x06:
        return {
            "ok": False,
            "error": f"Se esperaba respuesta 59 06, se recibió {hexs[0]} {hexs[1]}",
            "records": [],
        }

    b1, b2, b3, status = ints[2], ints[3], ints[4], ints[5]
    code = decode_dtc_pair(f"{b1:02X}", f"{b2:02X}") or f"{b1:02X}{b2:02X}"
    ftb = f"{b3:02X}"

    records = []
    tail_ints = ints[6:]
    tail_hexs = hexs[6:]
    if tail_ints:
        rec_num = tail_ints[0]
        data_ints = tail_ints[1:]
        data_hexs = tail_hexs[1:]
        uint_be = 0
        for b in data_ints:
            uint_be = (uint_be << 8) | b
        records.append({
            "record_number": f"{rec_num:02X}",
            "data_hex": " ".join(data_hexs),
            "byte_length": len(data_ints),
            "bytes": data_ints,
            "uint_be": uint_be if data_ints else None,
        })

    return {
        "ok": True,
        "code": code,
        "ftb": ftb,
        "full_code": f"{code}-{ftb}" if b3 else code,
        "dtc_bytes_hex": f"{b1:02X}{b2:02X}{b3:02X}",
        "status_hex": f"{status:02X}",
        "status_flags": _decode_uds_status_flags(status),
        "description": describe_dtc(code),
        "raw_data_hex": " ".join(tail_hexs),
        "records": records,
    }


_READINESS_CONTINUOUS = (
    (0, "misfire", "Misfire", 0x01, 0x10),
    (1, "fuel_system", "Fuel System", 0x02, 0x20),
    (2, "components", "Comprehensive Components", 0x04, 0x40),
)

_READINESS_SPARK_NON_CONTINUOUS = (
    (0, "catalyst", "Catalyst"),
    (1, "heated_catalyst", "Heated Catalyst"),
    (2, "evap_system", "Evaporative System"),
    (3, "secondary_air", "Secondary Air System"),
    (4, "ac_refrigerant", "A/C Refrigerant"),
    (5, "o2_sensor", "Oxygen Sensor"),
    (6, "o2_sensor_heater", "Oxygen Sensor Heater"),
    (7, "egr_vvt", "EGR / VVT System"),
)

_READINESS_COMPRESSION_NON_CONTINUOUS = (
    (0, "nmhc_catalyst", "NMHC Catalyst"),
    (1, "nox_scr_monitor", "NOx / SCR Aftertreatment"),
    (3, "boost_pressure", "Boost Pressure System"),
    (5, "exhaust_gas_sensor", "Exhaust Gas Sensor"),
    (6, "pm_filter", "PM Filter (DPF)"),
    (7, "egr_vvt", "EGR / VVT System"),
)


def _strip_mode01_readiness_header(ints):
    if len(ints) >= 6 and ints[0] == 0x41 and ints[1] in (0x01, 0x41):
        return ints[2:]
    return ints


def _decode_readiness_block(data_ints, forced_ignition_type=None):
    if len(data_ints) < 4:
        return None
    b = data_ints[1]
    c = data_ints[2]
    d = data_ints[3]
    ign_type = forced_ignition_type or ("compression" if (b & 0x08) else "spark")

    continuous = []
    non_continuous = []
    monitors = {}

    for _, key, label, sup_mask, inc_mask in _READINESS_CONTINUOUS:
        supported = bool(b & sup_mask)
        ready = bool(supported and not (b & inc_mask))
        status = "na" if not supported else ("ready" if ready else "not_ready")
        entry = {
            "key": key,
            "label": label,
            "group": "continuous",
            "supported": supported,
            "ready": ready,
            "status": status,
        }
        continuous.append(entry)
        monitors[key] = entry

    table = (
        _READINESS_COMPRESSION_NON_CONTINUOUS
        if ign_type == "compression"
        else _READINESS_SPARK_NON_CONTINUOUS
    )
    for bit_idx, key, label in table:
        mask = 1 << bit_idx
        supported = bool(c & mask)
        ready = bool(supported and not (d & mask))
        status = "na" if not supported else ("ready" if ready else "not_ready")
        entry = {
            "key": key,
            "label": label,
            "group": "non_continuous",
            "supported": supported,
            "ready": ready,
            "status": status,
        }
        non_continuous.append(entry)
        monitors[key] = entry

    all_mons = continuous + non_continuous
    supported_count = sum(1 for m in all_mons if m["supported"])
    ready_count = sum(1 for m in all_mons if m["supported"] and m["ready"])
    pending_count = supported_count - ready_count
    return {
        "ignition_type": ign_type,
        "continuous": continuous,
        "non_continuous": non_continuous,
        "monitors": monitors,
        "supported_count": supported_count,
        "ready_count": ready_count,
        "pending_count": pending_count,
    }


def decode_im_readiness(pid0101_bytes, pid0141_bytes=None):
    """
    Decodifica monitores de disponibilidad I/M SAE J1979 para PID 0101 (desde borrado)
    y opcionalmente PID 0141 (ciclo de conducción actual), diferenciando encendido Spark vs Diesel.
    """
    ints_01, _ = _normalize_data_bytes(pid0101_bytes)
    ints_01 = _strip_mode01_readiness_header(ints_01)
    if len(ints_01) < 4:
        return {
            "ok": False,
            "error": "Payload PID 0101 requiere al menos 4 bytes",
            "mil_on": False,
            "dtc_count": 0,
            "ignition_type": "spark",
            "since_clear": None,
            "this_cycle": None,
        }

    a = ints_01[0]
    mil_on = bool(a & 0x80)
    dtc_count = a & 0x7F
    since_clear = _decode_readiness_block(ints_01)
    ign_type = since_clear["ignition_type"]

    this_cycle = None
    if pid0141_bytes is not None:
        ints_41, _ = _normalize_data_bytes(pid0141_bytes)
        ints_41 = _strip_mode01_readiness_header(ints_41)
        if len(ints_41) >= 4:
            this_cycle = _decode_readiness_block(ints_41, forced_ignition_type=ign_type)

    return {
        "ok": True,
        "mil_on": mil_on,
        "dtc_count": dtc_count,
        "ignition_type": ign_type,
        "since_clear": since_clear,
        "this_cycle": this_cycle,
    }


_MODE06_UASID_TABLE = {
    0x01: (1.0, 0.0, "count", 0),
    0x02: (0.1, 0.0, "count", 1),
    0x03: (0.01, 0.0, "count", 2),
    0x04: (0.001, 0.0, "count", 3),
    0x05: (0.0000305, 0.0, "count", 6),
    0x06: (0.000305, 0.0, "count", 5),
    0x07: (0.25, 0.0, "RPM", 2),
    0x08: (0.01, 0.0, "km/h", 2),
    0x09: (1.0, 0.0, "km/h", 0),
    0x0A: (0.122, 0.0, "mV", 2),
    0x0B: (0.001, 0.0, "V", 3),
    0x0C: (0.01, 0.0, "V", 2),
    0x0D: (0.00390625, 0.0, "mA", 4),
    0x0E: (0.001, 0.0, "A", 3),
    0x0F: (0.01, 0.0, "A", 2),
    0x10: (1.0, 0.0, "ms", 0),
    0x11: (100.0, 0.0, "ms", 0),
    0x12: (1.0, 0.0, "s", 0),
    0x13: (1.0, 0.0, "mΩ", 0),
    0x14: (1.0, 0.0, "Ω", 0),
    0x15: (1.0, 0.0, "kΩ", 0),
    0x16: (0.1, -40.0, "°C", 1),
    0x17: (0.01, 0.0, "kPa", 2),
    0x18: (0.0117, 0.0, "kPa", 3),
    0x19: (0.079, 0.0, "kPa", 3),
    0x1A: (1.0, 0.0, "kPa", 0),
    0x1B: (10.0, 0.0, "kPa", 0),
    0x1C: (0.01, 0.0, "°", 2),
    0x1D: (0.5, 0.0, "°", 1),
    0x1E: (0.0000305, 0.0, "ratio", 6),
    0x1F: (0.05, 0.0, "ratio", 2),
    0x20: (0.00390625, 0.0, "ratio", 4),
    0x21: (1.0, 0.0, "mHz", 0),
    0x22: (1.0, 0.0, "Hz", 0),
    0x23: (1.0, 0.0, "kHz", 0),
    0x24: (1.0, 0.0, "counts", 0),
    0x25: (1.0, 0.0, "km", 0),
    0x26: (0.1, 0.0, "mV/ms", 1),
    0x27: (0.01, 0.0, "g/s", 2),
    0x28: (1.0, 0.0, "g/s", 0),
    0x29: (0.25, 0.0, "Pa", 2),
    0x2A: (0.001, 0.0, "kg/h", 3),
    0x2B: (1.0, 0.0, "switches", 0),
    0x2C: (0.01, 0.0, "g", 2),
    0x2D: (0.01, 0.0, "mg/stroke", 2),
    0x2E: (1.0, 0.0, "%", 0),
    0x2F: (0.01, 0.0, "%", 2),
    0x30: (0.001526, 0.0, "%", 4),
    0x81: (1.0, 0.0, "count", 0),
    0x82: (0.1, 0.0, "count", 1),
    0x83: (0.01, 0.0, "count", 2),
    0x84: (0.001, 0.0, "count", 3),
    0x8A: (0.122, 0.0, "mV", 2),
    0x8B: (0.001, 0.0, "V", 3),
    0x8C: (0.01, 0.0, "V", 2),
    0x8D: (0.00390625, 0.0, "mA", 4),
    0x8E: (0.001, 0.0, "A", 3),
    0x90: (1.0, 0.0, "ms", 0),
    0x96: (0.1, 0.0, "°C", 1),
    0x97: (0.01, 0.0, "kPa", 2),
    0x98: (0.0117, 0.0, "kPa", 3),
    0x99: (0.079, 0.0, "kPa", 3),
    0x9C: (0.01, 0.0, "°", 2),
    0x9D: (0.5, 0.0, "°", 1),
    0xA7: (0.01, 0.0, "g/s", 2),
    0xA9: (0.25, 0.0, "Pa", 2),
    0xAD: (0.01, 0.0, "mg/stroke", 2),
    0xAE: (0.01, 0.0, "%", 2),
    0xAF: (0.01, 0.0, "%", 2),
    0xB0: (0.003052, 0.0, "%", 4),
    0xFC: (0.01, 0.0, "kPa", 2),
    0xFD: (0.001, 0.0, "kPa", 3),
    0xFE: (0.25, 0.0, "Pa", 2),
}

_MODE06_MID_LABELS = {
    0x01: "O2 Sensor Monitor B1S1",
    0x02: "O2 Sensor Monitor B1S2",
    0x05: "O2 Sensor Monitor B2S1",
    0x06: "O2 Sensor Monitor B2S2",
    0x21: "Catalyst Monitor Bank 1",
    0x22: "Catalyst Monitor Bank 2",
    0x31: "EGR Monitor Bank 1",
    0x35: "VVT Monitor Bank 1",
    0x3A: "EVAP Monitor (0.090\")",
    0x3B: "EVAP Monitor (0.040\")",
    0x3C: "EVAP Monitor (0.020\")",
    0x3D: "Purge Flow Monitor",
    0x41: "O2 Sensor Heater B1S1",
    0x42: "O2 Sensor Heater B1S2",
    0x71: "Boost Pressure Control B1",
    0x81: "Fuel System Monitor B1",
    0xA1: "Misfire Monitor General",
    0xA2: "Misfire Cylinder 1",
    0xA3: "Misfire Cylinder 2",
    0xA4: "Misfire Cylinder 3",
    0xA5: "Misfire Cylinder 4",
    0xB2: "PM Filter Monitor Bank 1",
}

_MODE06_TID_LABELS = {
    0x01: "Rich to lean sensor threshold",
    0x02: "Lean to rich sensor threshold",
    0x03: "Low sensor voltage for switch time",
    0x04: "High sensor voltage for switch time",
    0x05: "Rich to lean sensor switch time",
    0x06: "Lean to rich sensor switch time",
    0x07: "Minimum sensor voltage",
    0x08: "Maximum sensor voltage",
    0x09: "Time between sensor transitions",
    0x0A: "Sensor period",
}


def _scale_mode06_value(raw_u16, uasid):
    is_signed = bool(uasid & 0x80)
    raw = raw_u16 - 65536 if (is_signed and raw_u16 >= 32768) else raw_u16
    scale, offset, unit, round_digits = _MODE06_UASID_TABLE.get(uasid, (1.0, 0.0, "", None))
    if scale == 1.0 and offset == 0.0:
        return int(raw), unit
    val = raw * scale + offset
    if round_digits is not None:
        val = int(round(val)) if round_digits == 0 else round(val, round_digits)
    return val, unit


def decode_mode06_results(payload_bytes):
    """
    Decodifica resultados CAN Modo 06 SAE J1979:
    - Bitmask MIDs soportados (`46 00/20/... <4 bytes>`)
    - Registros de prueba de 9 bytes (`46 <MID> <TID> <UASID> <VAL_HI> <VAL_LO> <MIN_HI> <MIN_LO> <MAX_HI> <MAX_LO>`).
    """
    ints, hexs = _normalize_data_bytes(payload_bytes)
    if len(ints) < 2 or ints[0] != 0x46:
        return {
            "ok": False,
            "error": "Payload Modo 06 inválido (se esperaba encabezado 0x46)",
            "results": [],
            "supported_mids": [],
        }

    # Respuesta de disponibilidad de MIDs (ej. 46 00 C0 00 00 00)
    if len(ints) == 6 and ints[1] in (0x00, 0x20, 0x40, 0x60, 0x80, 0xA0, 0xC0, 0xE0):
        base_mid = ints[1]
        supported_mids = []
        for byte_idx in range(4):
            val = ints[2 + byte_idx]
            for bit in range(8):
                if val & (1 << (7 - bit)):
                    mid_num = base_mid + (byte_idx * 8) + bit + 1
                    supported_mids.append(f"{mid_num:02X}")
        return {"ok": True, "supported_mids": supported_mids, "results": []}

    results = []
    for i in range(1, len(ints) - 8, 9):
        mid = ints[i]
        tid = ints[i + 1]
        uasid = ints[i + 2]
        raw_val = (ints[i + 3] << 8) | ints[i + 4]
        raw_min = (ints[i + 5] << 8) | ints[i + 6]
        raw_max = (ints[i + 7] << 8) | ints[i + 8]

        val, unit = _scale_mode06_value(raw_val, uasid)
        min_val, _ = _scale_mode06_value(raw_min, uasid)
        max_val, _ = _scale_mode06_value(raw_max, uasid)
        passed = bool(min_val <= val <= max_val)

        results.append({
            "mid": f"{mid:02X}",
            "mid_label": _MODE06_MID_LABELS.get(mid, f"Monitor 0x{mid:02X}"),
            "tid": f"{tid:02X}",
            "tid_label": _MODE06_TID_LABELS.get(tid, f"Test 0x{tid:02X}"),
            "uasid": f"{uasid:02X}",
            "unit": unit,
            "value": val,
            "min": min_val,
            "max": max_val,
            "passed": passed,
            "raw_value": raw_val,
            "raw_min": raw_min,
            "raw_max": raw_max,
        })

    return {"ok": True, "results": results, "supported_mids": []}


def decode_mode09_cvn(payload_bytes):
    """Decodifica PID SAE J1979 0906 (Calibration Verification Numbers, 4 bytes por CVN)."""
    ints, hexs = _normalize_data_bytes(payload_bytes)
    if len(ints) < 6 or ints[0] != 0x49 or ints[1] != 0x06:
        return {
            "ok": False,
            "error": "Payload Modo 0906 inválido (se esperaba encabezado 49 06)",
            "cvns": [],
            "count": 0,
        }

    # Determinar si byte 2 es NODI (estándar CAN: 49 06 <NODI> <4 bytes>...)
    rem_with_nodi = len(ints) - 3
    rem_no_nodi = len(ints) - 2
    if rem_with_nodi >= 4 and (rem_with_nodi % 4 == 0 or (ints[2] > 0 and ints[2] * 4 <= rem_with_nodi)):
        start = 3
    elif rem_no_nodi >= 4 and rem_no_nodi % 4 == 0:
        start = 2
    else:
        start = 3

    cvns = []
    for i in range(start, len(hexs) - 3, 4):
        cvns.append("".join(hexs[i : i + 4]))

    return {"ok": True, "cvns": cvns, "count": len(cvns)}


_MODE09_IPT_LABELS = (
    ("OBDCOND", "OBD Monitoring Conditions Encountered"),
    ("IGNCNTR", "Ignition Cycle Counter"),
    ("CATCOMP1", "Catalyst Monitor Completion Counts B1"),
    ("CATCOND1", "Catalyst Monitor Conditions Encountered B1"),
    ("CATCOMP2", "Catalyst Monitor Completion Counts B2"),
    ("CATCOND2", "Catalyst Monitor Conditions Encountered B2"),
    ("O2SCOMP1", "O2 Sensor Monitor Completion Counts B1"),
    ("O2SCOND1", "O2 Sensor Monitor Conditions Encountered B1"),
    ("O2SCOMP2", "O2 Sensor Monitor Completion Counts B2"),
    ("O2SCOND2", "O2 Sensor Monitor Conditions Encountered B2"),
    ("EGRCOMP", "EGR / VVT Monitor Completion Counts"),
    ("EGRCOND", "EGR / VVT Monitor Conditions Encountered"),
    ("AIRCOMP", "Secondary Air Monitor Completion Counts"),
    ("AIRCOND", "Secondary Air Monitor Conditions Encountered"),
    ("EVAPCOMP", "EVAP Monitor Completion Counts"),
    ("EVAPCOND", "EVAP Monitor Conditions Encountered"),
    ("SO2SCOMP1", "Secondary O2 Sensor Completion Counts B1"),
    ("SO2SCOND1", "Secondary O2 Sensor Conditions Encountered B1"),
    ("SO2SCOMP2", "Secondary O2 Sensor Completion Counts B2"),
    ("SO2SCOND2", "Secondary O2 Sensor Conditions Encountered B2"),
)


def decode_mode09_ipt(payload_bytes):
    """Decodifica PID SAE J1979 0908 (In-Use Performance Tracking, contadores 16-bit)."""
    ints, _ = _normalize_data_bytes(payload_bytes)
    if len(ints) < 5 or ints[0] != 0x49 or ints[1] != 0x08:
        return {
            "ok": False,
            "error": "Payload Modo 0908 inválido (se esperaba encabezado 49 08)",
            "nodi": 0,
            "counters": [],
        }

    nodi = ints[2]
    data = ints[3:]
    if nodi > 0 and len(data) >= nodi * 2:
        data = data[: nodi * 2]

    counters = []
    for idx, i in enumerate(range(0, len(data) - 1, 2)):
        val = (data[i] << 8) | data[i + 1]
        if idx < len(_MODE09_IPT_LABELS):
            code, label = _MODE09_IPT_LABELS[idx]
        else:
            code, label = f"IPT_{idx + 1}", f"IPT Counter {idx + 1}"
        counters.append({
            "index": idx,
            "code": code,
            "label": label,
            "value": val,
        })

    return {"ok": True, "nodi": nodi, "counters": counters}


def _resolve_bus_protocol(module_def):
    if not module_def:
        return "ATSP6"
    raw_bp = normalize_bus_protocol(module_def.get("bus_protocol") or "")
    if raw_bp in BUS_PROTOCOLS:
        return raw_bp
    proto = str(module_def.get("protocol") or "obd2_j1979").strip().lower()
    tx_id = str(module_def.get("tx_id") or "").strip().upper()
    can_baud = int(module_def.get("can_baud") or 500)
    if proto in ("j1850_pwm",):
        return "ATSP1"
    if proto in ("j1850_vpw", "j1850"):
        return "ATSP2"
    if proto in ("kwp2000_iso14230", "kwp2000", "iso9141", "iso9141_2"):
        return "ATSP3" if proto in ("iso9141", "iso9141_2") else "ATSP5"
    if proto == "j1939":
        return "ATSPA"
    if proto == "ms_can":
        return "STP54" if len(tx_id) == 8 else "STP53"
    if proto == "sw_can":
        return "STP64" if len(tx_id) == 8 else "STP63"
    if len(tx_id) == 8:
        return "ATSP9" if can_baud == 250 else "ATSP7"
    return "ATSP8" if can_baud == 250 else "ATSP6"


def build_module_switch_cmds(module_def, adapter_caps=None):
    """
    Genera la secuencia segura de comandos ELM327/STN para direccionar un módulo
    sobre CAN 11-bit, CAN 29-bit, MS-CAN, SW-CAN, J1939, KWP2000/ISO 9141 o J1850.
    """
    if not module_def:
        return ["ATSP6", "ATH1", "ATAL", "ATCAF1", "ATSH 7DF", "ATAR"]

    proto = str(module_def.get("protocol") or "obd2_j1979").strip().lower()
    bus_protocol = _resolve_bus_protocol(module_def)
    if (
        adapter_caps is not None
        and adapter_caps.get("supports_stn") is False
        and bus_protocol in ("STP53", "STP54")
    ):
        bus_protocol = "ATSPB"

    is_kwp = bus_protocol in ("ATSP3", "ATSP4", "ATSP5") or proto in (
        "kwp2000_iso14230",
        "kwp2000",
        "iso9141",
        "iso9141_2",
    )
    is_j1850 = bus_protocol in ("ATSP1", "ATSP2") or proto in ("j1850", "j1850_pwm", "j1850_vpw")
    default_tx = "10" if (is_kwp or is_j1850) else "7DF"
    tx_id = str(module_def.get("tx_id") or module_def.get("tx_header") or default_tx).strip().upper()
    rx_id = str(module_def.get("rx_id") or module_def.get("rx_header") or "").strip().upper()
    session_cmd = str(module_def.get("session_cmd") or "").strip().upper()
    bp_cmd = format_bus_protocol_cmd(bus_protocol)

    if is_kwp:
        cmds = [bp_cmd, "ATH1"]
        if len(tx_id) == 2:
            cmds.append(f"ATIIA {tx_id}")
            if bus_protocol in ("ATSP4", "ATSP5"):
                cmds.append(f"ATSH 81{tx_id}F1")
            else:
                cmds.append("ATSH 686AF1")
        elif len(tx_id) == 6:
            cmds.append(f"ATSH {tx_id}")
        else:
            cmds.append(f"ATSH {tx_id}")
        cmds.append("ATSW 96")
        if bus_protocol == "ATSP5":
            cmds.append("ATFI")
        if session_cmd:
            cmds.append(session_cmd)
        return cmds

    if is_j1850:
        default_hdr = "616AF1" if bus_protocol == "ATSP1" else "686AF1"
        if len(tx_id) == 2:
            j_hdr = f"6C{tx_id}F1"
        elif len(tx_id) == 6:
            j_hdr = tx_id
        else:
            j_hdr = default_hdr
        cmds = [bp_cmd, "ATH1", "ATAL", f"ATSH {j_hdr}"]
        if session_cmd:
            cmds.append(session_cmd)
        return cmds

    is_29bit = len(tx_id) == 8 or bus_protocol in ("ATSP7", "ATSP9", "ATSPA", "STP54", "STP64")
    if is_29bit:
        if bus_protocol not in ("ATSP7", "ATSP9", "ATSPA", "STP54", "STP64"):
            bus_protocol = "ATSP9" if int(module_def.get("can_baud") or 500) == 250 else "ATSP7"
            bp_cmd = format_bus_protocol_cmd(bus_protocol)
        cmds = [bp_cmd, "ATH1", "ATAL", "ATCAF1"]
        if len(tx_id) == 8:
            cmds.append(f"ATCP {tx_id[:2]}")
            cmds.append(f"ATSH {tx_id[2:]}")
        else:
            cmds.append(f"ATSH {tx_id}")
        if len(rx_id) == 8 and tx_id not in ("18DB33F1", "18EAFFFE"):
            cmds.append(f"ATCRA {rx_id}")
        else:
            cmds.append("ATAR")
        if session_cmd:
            cmds.append(session_cmd)
        return cmds

    cmds = [bp_cmd, "ATH1", "ATAL", "ATCAF1", f"ATSH {tx_id}"]
    if rx_id and tx_id != "7DF":
        cmds.append(f"ATCRA {rx_id}")
    else:
        cmds.append("ATAR")

    if session_cmd:
        cmds.append(session_cmd)
    return cmds


def _decode_vin_from_frames(parsed_frames):
    for frame in parsed_frames.get("frames", []):
        if frame["is_negative"]:
            continue
        payload = frame["payload"]
        # UDS 22 F1 90 -> 62 F1 90 <VIN ASCII>
        if len(payload) > 3 and payload[:3] == ["62", "F1", "90"]:
            vin_chars = [chr(int(b, 16)) for b in payload[3:] if 32 <= int(b, 16) <= 126]
            vin = "".join(vin_chars).strip()
            if vin:
                return vin
        # SAE J1979 09 02 -> 49 02 <count> <VIN ASCII>
        if len(payload) > 3 and payload[:2] == ["49", "02"]:
            vin_chars = [chr(int(b, 16)) for b in payload[3:] if 32 <= int(b, 16) <= 126]
            vin = "".join(vin_chars).strip()
            if vin:
                return vin
        # KWP2000 1A 90 -> 5A 90 <VIN ASCII>
        if len(payload) > 2 and payload[:2] == ["5A", "90"]:
            vin_chars = [chr(int(b, 16)) for b in payload[2:] if 32 <= int(b, 16) <= 126]
            vin = "".join(vin_chars).strip()
            if vin:
                return vin
    return None


def _decode_ascii_did(parsed_frames, did_hi, did_lo):
    for frame in parsed_frames.get("frames", []):
        if frame["is_negative"]:
            continue
        payload = frame["payload"]
        if len(payload) > 3 and payload[:3] == ["62", did_hi.upper(), did_lo.upper()]:
            chars = [chr(int(b, 16)) for b in payload[3:] if 32 <= int(b, 16) <= 126]
            text = "".join(chars).strip()
            if text:
                return text
    return None


def _decode_kwp_ident(parsed_frames, option_hex):
    opt = option_hex.upper()
    for frame in parsed_frames.get("frames", []):
        if frame["is_negative"]:
            continue
        payload = frame["payload"]
        if len(payload) > 2 and payload[:2] == ["5A", opt]:
            chars = [chr(int(b, 16)) for b in payload[2:] if 32 <= int(b, 16) <= 126]
            text = "".join(chars).strip()
            if text:
                return text
            return " ".join(payload[2:])
    return None


def _suggest_module_code(tx_id, rx_id=None, system_name=None, part_number=None, protocol=None):
    tx = str(tx_id or "").strip().upper()
    rx = str(rx_id or "").strip().upper()
    combined = f"{system_name or ''} {part_number or ''}".upper()
    if tx in ("7E0", "7DF", "18DA00F1", "18DA10F1", "10") or (tx in ("686AF1", "616AF1") and rx in ("10", "00")):
        return "ECM"
    if tx in ("7E1", "18DA18F1", "11") or rx == "11":
        return "TCM"
    if "ABS" in combined or "ESP" in combined or tx in ("7D0", "760", "18DA28F1", "28") or rx == "28":
        return "ABS"
    if "BCM" in combined or "BODY" in combined or tx in ("726", "740", "18DA40F1", "40") or rx == "40":
        return "BCM"
    if "IPC" in combined or "CLUSTER" in combined or tx in ("720", "7C0"):
        return "IPC"
    if "EPS" in combined or "STEER" in combined or tx in ("730", "18DA30F1"):
        return "EPS"
    if "SRS" in combined or "AIRBAG" in combined or tx in ("750", "18DA50F1"):
        return "SRS"
    if "HVAC" in combined or tx == "7A0":
        return "HVAC"
    return f"ECU_{tx}" if tx else "ECU"


def discover_ecus(transact_fn, scan_mode="powertrain_11bit", bus_protocol=None, timeout_ms=400):
    """
    Descubrimiento seguro de ECUs de solo lectura para CAN 11-bit, CAN 29-bit,
    MS-CAN, SW-CAN, J1939, KWP2000/ISO 9141-2 y SAE J1850.
    """
    mode = str(scan_mode or "powertrain_11bit").strip().lower()
    raw_bp = normalize_bus_protocol(bus_protocol or "")
    if raw_bp in BUS_PROTOCOLS:
        eff_bp = raw_bp
    elif mode in ("can_29bit",):
        eff_bp = "ATSP7"
    elif mode == "j1939":
        eff_bp = "ATSPA"
    elif mode == "ms_can":
        eff_bp = "STP53"
    elif mode == "sw_can":
        eff_bp = "STP63"
    elif mode == "j1850_legacy":
        eff_bp = "ATSP2"
    elif mode == "kwp2000_legacy":
        eff_bp = "ATSP5"
    else:
        eff_bp = "ATSP6"
    eff_bp_cmd = format_bus_protocol_cmd(eff_bp)

    raw_logs = []
    atst_units = max(0x10, min(0xFF, round(int(timeout_ms) / 4)))
    atst_cmd = "ATST19" if mode == "full_11bit_700_7ff" else f"ATST{atst_units:02X}"

    def run_cmd(cmd):
        raw = transact_fn(cmd, timeout_ms)
        parsed = parse_elm_frames(raw)
        raw_logs.append({
            "cmd": cmd,
            "raw": raw,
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
        })
        return raw, parsed

    ecus_by_key = {}
    broadcast_vin = None

    def upsert_found(tx_id, rx_id, frames, proto_name, vin=None, part_num=None, sys_name=None, obd0902=False, bp_override=None):
        nonlocal broadcast_vin
        if vin and not broadcast_vin:
            broadcast_vin = vin
        key = f"{tx_id}->{rx_id}"
        existing = ecus_by_key.get(key) or ecus_by_key.get(f"7DF->{rx_id}") or {}
        if f"7DF->{rx_id}" in ecus_by_key and key != f"7DF->{rx_id}":
            ecus_by_key.pop(f"7DF->{rx_id}", None)
        if f"18DB33F1->{rx_id}" in ecus_by_key and key != f"18DB33F1->{rx_id}":
            ecus_by_key.pop(f"18DB33F1->{rx_id}", None)

        supports_uds = existing.get("supports_uds", False) or (
            proto_name == "uds_iso14229"
            and any(
                (not f.get("is_negative")) or ((f.get("nrc") or {}).get("nrc_int") not in (None, 0x11))
                for f in frames
            )
        )
        nrcs = list(existing.get("nrcs", [])) + [
            f["nrc"] for f in frames if f.get("is_negative") and f.get("nrc")
        ]
        eff_vin = vin or existing.get("vin") or broadcast_vin
        eff_part = part_num or existing.get("part_number")
        eff_sys = sys_name or existing.get("system_name")
        code = _suggest_module_code(tx_id, rx_id, eff_sys, eff_part, proto_name)
        mod_name = eff_sys or (f"{code} ({eff_part})" if eff_part else f"Módulo {code}")

        ecus_by_key[key] = {
            "bus_protocol": bp_override or eff_bp,
            "protocol": proto_name,
            "tx_id": tx_id,
            "rx_id": rx_id,
            "suggested_code": code,
            "name": mod_name,
            "vin": eff_vin,
            "part_number": eff_part,
            "system_name": eff_sys,
            "discovery_status": "discovered",
            "supports_obd2_0902": bool(existing.get("supports_obd2_0902") or obd0902),
            "supports_uds": bool(supports_uds) if proto_name not in ("kwp2000_iso14230", "j1850") else False,
            "nrcs": nrcs,
        }

    try:
        if mode == "kwp2000_legacy":
            for setup_cmd in (eff_bp_cmd, "ATH1", atst_cmd, "ATSW 96"):
                run_cmd(setup_cmd)

            for addr in _KWP2000_TARGET_ADDRS:
                run_cmd(f"ATIIA {addr}")
                if eff_bp in ("ATSP4", "ATSP5"):
                    run_cmd(f"ATSH 81{addr}F1")
                if eff_bp == "ATSP5":
                    run_cmd("ATFI")

                _, p_id = run_cmd("1A80")
                _, p_vin = run_cmd("1A90")
                all_frames = p_id["frames"] + p_vin["frames"]
                if not all_frames:
                    continue

                resp_rx = next((f["rx_id"] for f in all_frames if f["rx_id"] != "DEFAULT"), addr)
                vin = _decode_vin_from_frames(p_vin)
                part_num = _decode_kwp_ident(p_id, "80")
                upsert_found(
                    tx_id=addr,
                    rx_id=resp_rx,
                    frames=all_frames,
                    proto_name="kwp2000_iso14230",
                    vin=vin,
                    part_num=part_num,
                    sys_name=part_num,
                )

            if not ecus_by_key:
                for setup_cmd in ("ATSP3", "ATH1", atst_cmd, "ATSH 686AF1", "ATAR"):
                    run_cmd(setup_cmd)
                _, p_0100 = run_cmd("0100")
                _, p_0902 = run_cmd("0902")
                iso_vin = _decode_vin_from_frames(p_0902)
                for frame in p_0100["frames"] + p_0902["frames"]:
                    rx_id = frame["rx_id"]
                    if rx_id == "DEFAULT":
                        continue
                    upsert_found(
                        tx_id=rx_id,
                        rx_id=rx_id,
                        frames=[frame],
                        proto_name="obd2_j1979",
                        vin=iso_vin,
                        obd0902=any(f.get("payload", [])[:2] == ["49", "02"] for f in p_0902["frames"] if f["rx_id"] == rx_id),
                        bp_override="ATSP3",
                    )

        elif mode == "j1850_legacy":
            func_hdr = "616AF1" if eff_bp == "ATSP1" else "686AF1"
            for setup_cmd in (eff_bp_cmd, "ATH1", "ATAL", atst_cmd, f"ATSH {func_hdr}", "ATAR"):
                run_cmd(setup_cmd)

            _, p_0100 = run_cmd("0100")
            _, p_0902 = run_cmd("0902")
            broadcast_vin = _decode_vin_from_frames(p_0902)
            for frame in p_0100["frames"] + p_0902["frames"]:
                rx_id = frame["rx_id"]
                if rx_id == "DEFAULT":
                    continue
                upsert_found(
                    tx_id=func_hdr,
                    rx_id=rx_id,
                    frames=[frame],
                    proto_name="j1850",
                    vin=broadcast_vin,
                    obd0902=any(f.get("payload", [])[:2] == ["49", "02"] for f in p_0902["frames"] if f["rx_id"] == rx_id),
                )

            for addr in _J1850_TARGET_ADDRS:
                run_cmd(f"ATSH 6C{addr}F1")
                _, p_sess = run_cmd("1001")
                if not p_sess["frames"]:
                    continue
                _, p_vin = run_cmd("22F190")
                all_frames = p_sess["frames"] + p_vin["frames"]
                resp_rx = next((f["rx_id"] for f in all_frames if f["rx_id"] != "DEFAULT"), addr)
                upsert_found(
                    tx_id=addr,
                    rx_id=resp_rx,
                    frames=all_frames,
                    proto_name="j1850",
                    vin=_decode_vin_from_frames(p_vin) or broadcast_vin,
                )

        elif mode in ("can_29bit", "j1939"):
            for setup_cmd in (eff_bp_cmd, "ATH1", "ATAL", "ATCAF1", atst_cmd, "ATCP 18", "ATSH DB33F1", "ATAR"):
                run_cmd(setup_cmd)

            _, parsed_0902 = run_cmd("0902")
            broadcast_vin = _decode_vin_from_frames(parsed_0902)
            proto_29 = "j1939" if mode == "j1939" else "obd2_j1979"
            for frame in parsed_0902["frames"]:
                rx_id = frame["rx_id"]
                if rx_id == "DEFAULT":
                    continue
                inferred_tx = (
                    f"18DA{rx_id[6:8]}F1" if len(rx_id) == 8 and rx_id.startswith("18DAF1") else "18DB33F1"
                )
                upsert_found(
                    tx_id=inferred_tx,
                    rx_id=rx_id,
                    frames=[frame],
                    proto_name=proto_29,
                    vin=broadcast_vin,
                    obd0902=not frame["is_negative"],
                )

            if mode == "j1939":
                run_cmd("ATCP 18")
                run_cmd("ATSH EAFFFE")
                run_cmd("00FEEC")

            for ecu_id in _CAN_29BIT_ECU_IDS:
                tx_id = f"18DA{ecu_id}F1"
                run_cmd("ATCP 18")
                run_cmd(f"ATSH DA{ecu_id}F1")
                run_cmd("ATAR")

                _, p_sess = run_cmd("1001")
                _, p_part = run_cmd("22F187") if not p_sess["frames"] else (None, {"frames": []})
                if not p_sess["frames"] and not p_part["frames"]:
                    continue

                _, p_vin = run_cmd("22F190")
                if p_sess["frames"]:
                    _, p_part = run_cmd("22F187")
                _, p_sys = run_cmd("22F197")

                all_frames = p_sess["frames"] + p_vin["frames"] + p_part["frames"] + p_sys["frames"]
                resp_rx = next((f["rx_id"] for f in all_frames if f["rx_id"] != "DEFAULT"), f"18DAF1{ecu_id}")
                vin = _decode_vin_from_frames(p_vin) or broadcast_vin
                part_num = _decode_ascii_did(p_part, "F1", "87")
                sys_name = _decode_ascii_did(p_sys, "F1", "97")
                upsert_found(
                    tx_id=tx_id,
                    rx_id=resp_rx,
                    frames=all_frames,
                    proto_name="j1939" if mode == "j1939" else "uds_iso14229",
                    vin=vin,
                    part_num=part_num,
                    sys_name=sys_name,
                )

        else:
            # 11-bit CAN modes: powertrain_11bit | standard_can_11bit | full_11bit_700_7ff | ms_can | sw_can
            for setup_cmd in (eff_bp_cmd, "ATH1", "ATAL", "ATCAF1", atst_cmd, "ATSH 7DF", "ATAR"):
                run_cmd(setup_cmd)

            _, parsed_0902 = run_cmd("0902")
            broadcast_vin = _decode_vin_from_frames(parsed_0902)
            for frame in parsed_0902["frames"]:
                rx_id = frame["rx_id"]
                if rx_id == "DEFAULT":
                    continue
                inferred_tx = f"{int(rx_id, 16) - 8:03X}" if len(rx_id) == 3 and rx_id.startswith("7E") else "7DF"
                upsert_found(
                    tx_id=inferred_tx,
                    rx_id=rx_id,
                    frames=[frame],
                    proto_name="obd2_j1979",
                    vin=broadcast_vin,
                    obd0902=not frame["is_negative"],
                )

            if mode == "full_11bit_700_7ff":
                probe_tx_ids = [f"{cid:03X}" for cid in range(0x700, 0x800) if cid != 0x7DF]
            elif mode in ("standard_can_11bit", "ms_can"):
                probe_tx_ids = [f"7E{i:X}" for i in range(8)] + list(_STANDARD_CAN_11BIT_EXTRA)
            elif mode == "sw_can":
                probe_tx_ids = list(_SW_CAN_11BIT_IDS)
            else:
                probe_tx_ids = [f"7E{i:X}" for i in range(8)]

            for tx_id in probe_tx_ids:
                run_cmd(f"ATSH {tx_id}")
                run_cmd("ATAR")

                _, p_sess = run_cmd("1001")
                if mode == "full_11bit_700_7ff":
                    if not p_sess["frames"]:
                        continue
                    _, p_vin = run_cmd("22F190")
                    _, p_part = run_cmd("22F187")
                    _, p_sys = run_cmd("22F197")
                else:
                    if not p_sess["frames"]:
                        _, p_part = run_cmd("22F187")
                        if not p_part["frames"]:
                            continue
                        _, p_vin = run_cmd("22F190")
                        _, p_sys = run_cmd("22F197")
                    else:
                        _, p_vin = run_cmd("22F190")
                        _, p_part = run_cmd("22F187")
                        _, p_sys = run_cmd("22F197")

                all_frames = p_sess["frames"] + p_vin["frames"] + p_part["frames"] + p_sys["frames"]
                if not all_frames:
                    continue

                default_rx = f"{int(tx_id, 16) + 8:03X}"
                resp_rx = next((f["rx_id"] for f in all_frames if f["rx_id"] != "DEFAULT"), default_rx)
                vin = _decode_vin_from_frames(p_vin) or broadcast_vin
                part_num = _decode_ascii_did(p_part, "F1", "87")
                sys_name = _decode_ascii_did(p_sys, "F1", "97")
                upsert_found(
                    tx_id=tx_id,
                    rx_id=resp_rx,
                    frames=all_frames,
                    proto_name="uds_iso14229",
                    vin=vin,
                    part_num=part_num,
                    sys_name=sys_name,
                )
    finally:
        if mode == "full_11bit_700_7ff":
            run_cmd("ATST32")
        if mode in ("can_29bit", "j1939"):
            run_cmd("ATCP 18")
            run_cmd("ATSH DB33F1")
            run_cmd("ATAR")
        elif mode == "j1850_legacy":
            func_hdr = "616AF1" if eff_bp == "ATSP1" else "686AF1"
            run_cmd(f"ATSH {func_hdr}")
            run_cmd("ATAR")
        elif mode != "kwp2000_legacy":
            run_cmd("ATSH 7DF")
            run_cmd("ATAR")

    ecus = sorted(ecus_by_key.values(), key=lambda e: (e["rx_id"], e["tx_id"]))
    top_vin = broadcast_vin or next((e["vin"] for e in ecus if e.get("vin")), None)

    return {
        "ok": True,
        "scan_mode": mode,
        "bus_protocol": eff_bp,
        "ecus": ecus,
        "vin": top_vin,
        "raw_logs": raw_logs,
    }


def _invoke_transact(transact_fn, cmd, timeout_ms=400):
    try:
        return transact_fn(cmd, timeout_ms)
    except TypeError:
        return transact_fn(cmd)


def _parse_did_hex(val):
    if isinstance(val, int):
        if 0 <= val <= 0xFFFF:
            return val
        return None
    s = str(val or "").strip().upper()
    if s.startswith("0X"):
        s = s[2:]
    if s.startswith("22") and len(s) == 6:
        s = s[2:]
    if not s or len(s) > 4 or not re.match(r"^[0-9A-F]{1,4}$", s):
        return None
    return int(s, 16)


def read_ecu_ident_sheet(transact_fn, module_def=None, did_list=None, session_cmd=None, timeout_ms=400):
    """
    Lee la Ficha completa de Identificación ISO 14229 (DIDs F180..F19E por defecto)
    para un módulo ECU, cambiando de direccionamiento, enviando sesión opcional
    y decodificando ASCII / sesión / hex o NRC 7F limpiamente.
    """
    eff_mod = dict(module_def or {})
    if session_cmd is not None:
        sc_clean = str(session_cmd).strip().upper()
        if sc_clean:
            eff_mod["session_cmd"] = sc_clean
        else:
            eff_mod.pop("session_cmd", None)

    switch_cmds = build_module_switch_cmds(eff_mod if eff_mod else None)
    raw_logs = []
    switch_logs = []

    def run_logged(cmd):
        raw = _invoke_transact(transact_fn, cmd, timeout_ms)
        parsed = parse_elm_frames(raw)
        entry = {
            "cmd": cmd,
            "raw": raw,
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
        }
        raw_logs.append(entry)
        return raw, parsed

    for sc in switch_cmds:
        raw_s, _ = run_logged(sc)
        switch_logs.append({"cmd": sc, "raw": raw_s})

    target_dids = []
    for raw_did in (did_list or list(ISO14229_IDENT_DIDS.keys())):
        d_int = _parse_did_hex(raw_did)
        if d_int is not None:
            target_dids.append(f"{d_int:04X}")

    entries = []
    values = {}
    supported_count = 0
    unsupported_count = 0

    for did in target_dids:
        hi, lo = did[:2], did[2:]
        meta = ISO14229_IDENT_DIDS.get(did, {"did": did, "label": f"DID {did}", "mode": "hex_or_ascii"})
        cmd = f"22{did}"
        raw, parsed = run_logged(cmd)

        pos_frame = next(
            (
                f for f in parsed["frames"]
                if not f["is_negative"] and len(f["payload"]) > 3 and f["payload"][:3] == ["62", hi, lo]
            ),
            None,
        )
        if pos_frame:
            data_hex = pos_frame["payload"][3:]
            decoded_val = _decode_ident_did_value(data_hex, meta.get("mode", "hex_or_ascii"))
            supported_count += 1
            if decoded_val is not None:
                values[did] = decoded_val
            entries.append({
                "did": did,
                "command": cmd,
                "label": meta["label"],
                "mode": meta.get("mode", "hex_or_ascii"),
                "ok": True,
                "value": decoded_val,
                "raw_hex": " ".join(data_hex),
                "byte_length": len(data_hex),
                "rx_id": pos_frame["rx_id"],
                "nrc": None,
                "error": None,
            })
        else:
            unsupported_count += 1
            neg_frame = next((f for f in parsed["frames"] if f["is_negative"] and f["nrc"]), None)
            nrc = neg_frame["nrc"] if neg_frame else None
            err_msg = (
                f"NRC 0x{nrc['nrc']}: {nrc['description']}"
                if nrc
                else (", ".join(parsed["errors"]) if parsed["errors"] else "Sin respuesta")
            )
            entries.append({
                "did": did,
                "command": cmd,
                "label": meta["label"],
                "mode": meta.get("mode", "hex_or_ascii"),
                "ok": False,
                "value": None,
                "raw_hex": "",
                "byte_length": 0,
                "rx_id": neg_frame["rx_id"] if neg_frame else None,
                "nrc": nrc,
                "error": err_msg,
            })

    return {
        "ok": True,
        "module": eff_mod or None,
        "dids": entries,
        "values": values,
        "supported_count": supported_count,
        "unsupported_count": unsupported_count,
        "switch_logs": switch_logs,
        "raw_logs": raw_logs,
    }


def sweep_uds_dids(
    transact_fn,
    module_def=None,
    start_did="F180",
    end_did="F19F",
    delay_ms=40,
    max_count=256,
    session_cmd=None,
    timeout_ms=400,
):
    """
    Barrido controlado de solo lectura (ReadDataByIdentifier 22 <HI><LO>) sobre un rango acotado.
    Valida `0 <= start <= end <= 0xFFFF`, limita a `max_count <= 256` por ejecución y clasifica
    respuestas positivas `62` vs negativas `7F 22 <NRC>`.
    """
    start_int = _parse_did_hex(start_did)
    end_int = _parse_did_hex(end_did)
    if start_int is None or end_int is None:
        return {
            "ok": False,
            "error": "Rango de DID inválido: use hexadecimal de 4 dígitos (0000..FFFF).",
            "hits": [],
            "nrc_responses": [],
        }
    if start_int < 0 or end_int > 0xFFFF or start_int > end_int:
        return {
            "ok": False,
            "error": f"Rango inválido: {start_int:04X}..{end_int:04X} (debe cumplir 0000 <= start <= end <= FFFF).",
            "hits": [],
            "nrc_responses": [],
        }

    try:
        req_max = int(max_count if max_count is not None else 256)
    except (TypeError, ValueError):
        req_max = 256
    if req_max <= 0:
        return {
            "ok": False,
            "error": "max_count debe ser mayor que 0.",
            "hits": [],
            "nrc_responses": [],
        }
    eff_max = min(256, req_max)
    eff_delay_ms = max(0, float(delay_ms if delay_ms is not None else 40))

    total_requested = end_int - start_int + 1
    truncated = total_requested > eff_max
    eff_end_int = min(end_int, start_int + eff_max - 1)

    eff_mod = dict(module_def or {})
    if session_cmd is not None:
        sc_clean = str(session_cmd).strip().upper()
        if sc_clean:
            eff_mod["session_cmd"] = sc_clean
        else:
            eff_mod.pop("session_cmd", None)

    switch_cmds = build_module_switch_cmds(eff_mod if eff_mod else None)
    raw_logs = []
    switch_logs = []

    def run_logged(cmd):
        raw = _invoke_transact(transact_fn, cmd, timeout_ms)
        parsed = parse_elm_frames(raw)
        raw_logs.append({
            "cmd": cmd,
            "raw": raw,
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
        })
        return raw, parsed

    for sc in switch_cmds:
        raw_s, _ = run_logged(sc)
        switch_logs.append({"cmd": sc, "raw": raw_s})

    hits = []
    nrc_responses = []
    nrc_counts = {}
    no_data_count = 0

    for idx, did_int in enumerate(range(start_int, eff_end_int + 1)):
        if idx > 0 and eff_delay_ms > 0:
            time.sleep(eff_delay_ms / 1000.0)
        did = f"{did_int:04X}"
        hi, lo = did[:2], did[2:]
        cmd = f"22{did}"
        raw, parsed = run_logged(cmd)

        pos_frame = next(
            (
                f for f in parsed["frames"]
                if not f["is_negative"] and len(f["payload"]) > 3 and f["payload"][:3] == ["62", hi, lo]
            ),
            None,
        )
        if pos_frame:
            data_hex = pos_frame["payload"][3:]
            meta = ISO14229_IDENT_DIDS.get(did)
            hits.append({
                "did": did,
                "command": cmd,
                "rx_id": pos_frame["rx_id"],
                "payload_hex": " ".join(data_hex),
                "byte_length": len(data_hex),
                "ascii_preview": _format_ascii_preview(data_hex),
                "known_label": meta["label"] if meta else None,
            })
            continue

        neg_frame = next((f for f in parsed["frames"] if f["is_negative"] and f["nrc"]), None)
        if neg_frame:
            nrc_obj = neg_frame["nrc"]
            nrc_code = nrc_obj["nrc"]
            nrc_counts[nrc_code] = nrc_counts.get(nrc_code, 0) + 1
            nrc_responses.append({
                "did": did,
                "command": cmd,
                "rx_id": neg_frame["rx_id"],
                "nrc": nrc_code,
                "description": nrc_obj["description"],
            })
        else:
            no_data_count += 1

    return {
        "ok": True,
        "start_did": f"{start_int:04X}",
        "end_did": f"{eff_end_int:04X}",
        "requested_end_did": f"{end_int:04X}",
        "truncated": truncated,
        "max_count": eff_max,
        "delay_ms": eff_delay_ms,
        "scanned_count": eff_end_int - start_int + 1,
        "hits": hits,
        "hit_count": len(hits),
        "nrc_responses": nrc_responses,
        "nrc_count": len(nrc_responses),
        "nrc_counts": nrc_counts,
        "no_data_count": no_data_count,
        "switch_logs": switch_logs,
        "raw_logs": raw_logs,
    }


def _parse_fuel_type_code(val):
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, int):
        return val
    s = str(val).strip()
    if not s:
        return None
    if s.lower().startswith("0x"):
        try:
            return int(s, 16)
        except ValueError:
            return None
    if s.isdigit():
        return int(s, 10)
    if re.fullmatch(r"[0-9A-Fa-f]{1,2}", s):
        return int(s, 16)
    return None


def _match_vin_pattern(clean_vin, raw_pattern):
    if not clean_vin or not raw_pattern:
        return None
    tokens = raw_pattern if isinstance(raw_pattern, (list, tuple)) else re.split(r"[,;\s]+", str(raw_pattern))
    best_pat = None
    for tok in tokens:
        pat = str(tok or "").strip().upper()
        if not pat:
            continue
        matched = False
        if "*" in pat or "?" in pat:
            regex = "^" + "".join(".*" if ch == "*" else ("." if ch == "?" else re.escape(ch)) for ch in pat)
            matched = bool(re.match(regex, clean_vin))
        else:
            matched = clean_vin.startswith(pat)
        if matched and (best_pat is None or len(pat) > len(best_pat)):
            best_pat = pat
    return best_pat


_GASOLINE_FUEL_CODES = frozenset({1, 2, 3, 5, 6, 7, 9, 10, 11, 12, 13, 14, 17, 18, 19, 20, 21, 22, 23})


def match_vehicle_profile(profiles, vin=None, fuel_type_code=None, ignition_type=None, supported_pids=None):
    """
    Resuelve el mejor perfil de vehículo en cascada determinística:
      1) `vin_pattern` por prefijo/patrón (confidence='vin_pattern')
      2) `0151` Fuel Type: 4 -> generic_diesel, 1/2/3/5/6/17..23 -> generic_gasoline (confidence='fuel_type')
      3) `0101` ignition_type: compression -> generic_diesel, spark -> generic_gasoline (confidence='ignition_type')
      4) Fallback a generic_obd2 (confidence='fallback')
    """
    if isinstance(profiles, dict):
        profile_map = {str(k): v for k, v in profiles.items() if isinstance(v, dict)}
        for k, v in profile_map.items():
            v.setdefault("slug", k)
    else:
        profile_map = {
            str(p["slug"]): p
            for p in (profiles or [])
            if isinstance(p, dict) and p.get("slug")
        }

    def pick_target(preferred_slug, fallback_fuel=None):
        if preferred_slug in profile_map:
            return preferred_slug, profile_map[preferred_slug]
        if fallback_fuel:
            for s, p in profile_map.items():
                if str(p.get("fuel_type") or "").lower() == fallback_fuel:
                    return s, p
        if "generic_obd2" in profile_map:
            return "generic_obd2", profile_map["generic_obd2"]
        first_slug = next(iter(profile_map), preferred_slug)
        return first_slug, profile_map.get(first_slug)

    clean_vin = str(vin or "").strip().upper()
    if clean_vin:
        candidates = []
        for slug, prof in profile_map.items():
            pat = _match_vin_pattern(clean_vin, prof.get("vin_pattern"))
            if pat:
                is_specific = 0 if slug.startswith("generic_") else 1
                candidates.append((is_specific, len(pat), slug, prof, pat))
        if candidates:
            candidates.sort(key=lambda item: (-item[0], -item[1], item[2]))
            _, _, best_slug, best_prof, best_pat = candidates[0]
            return {
                "slug": best_slug,
                "vehicle": best_prof,
                "confidence": "vin_pattern",
                "reason": f"VIN '{clean_vin}' coincide con patrón '{best_pat}'",
                "matched_pattern": best_pat,
            }

    ft_code = _parse_fuel_type_code(fuel_type_code)
    if ft_code is not None:
        if ft_code == 4:
            slug, prof = pick_target("generic_diesel", "diesel")
            return {
                "slug": slug,
                "vehicle": prof,
                "confidence": "fuel_type",
                "reason": f"PID 0151={ft_code} (Diésel)",
                "matched_pattern": None,
            }
        if ft_code in _GASOLINE_FUEL_CODES:
            slug, prof = pick_target("generic_gasoline", "gasoline")
            return {
                "slug": slug,
                "vehicle": prof,
                "confidence": "fuel_type",
                "reason": f"PID 0151={ft_code} (Gasolina/Spark)",
                "matched_pattern": None,
            }

    ign = str(ignition_type or "").strip().lower()
    if ign in ("compression", "diesel", "ci"):
        slug, prof = pick_target("generic_diesel", "diesel")
        return {
            "slug": slug,
            "vehicle": prof,
            "confidence": "ignition_type",
            "reason": "PID 0101 encendido por compresión (Diésel)",
            "matched_pattern": None,
        }
    if ign in ("spark", "gasoline", "si"):
        slug, prof = pick_target("generic_gasoline", "gasoline")
        return {
            "slug": slug,
            "vehicle": prof,
            "confidence": "ignition_type",
            "reason": "PID 0101 encendido por chispa (Gasolina)",
            "matched_pattern": None,
        }

    slug, prof = pick_target("generic_obd2")
    return {
        "slug": slug,
        "vehicle": prof,
        "confidence": "fallback",
        "reason": "Sin coincidencia de VIN, combustible o encendido; usando perfil universal OBD-II",
        "matched_pattern": None,
    }


_VIN_ISO3779_RE = re.compile(r"^[A-HJ-NPR-Z0-9]{17}$")


def normalize_and_validate_vin(raw_vin):
    """Normaliza y valida un VIN según ISO 3779 (17 caracteres alfanuméricos sin I/O/Q)."""
    if raw_vin is None:
        return None
    cleaned = re.sub(r"[\x00-\x20]", "", str(raw_vin)).upper()
    if not cleaned:
        return None
    return cleaned if _VIN_ISO3779_RE.match(cleaned) else None


def classify_bus_status(raw_response, has_nrc=False):
    """Clasifica el estado real de una respuesta ELM327/CAN."""
    if has_nrc:
        return "nrc"
    text = str(raw_response or "").strip()
    if not text:
        return "empty"
    if re.search(r"BUS INIT|UNABLE TO CONNECT|CAN ERROR", text, re.IGNORECASE):
        return "bus_error"
    if re.search(r"NO DATA", text, re.IGNORECASE):
        return "no_data"
    if re.search(r"^\s*\?\s*$|STOPPED|BUFFER FULL|\bERROR\b", text, re.IGNORECASE):
        return "elm_error"
    if re.search(r"\b7F\s+[0-9A-F]{2}\s+[0-9A-F]{2}\b", text, re.IGNORECASE):
        return "nrc"
    return "ok"
