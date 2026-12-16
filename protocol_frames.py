"""Pure ELM327 / ISO-TP / KWP2000 frame parser and bus protocol metadata (zero catalog dependencies)."""

import re

NRC_DESCRIPTIONS = {
    0x10: "Rechazo general del servicio (General Reject)",
    0x11: "Servicio no soportado por el módulo (Service Not Supported)",
    0x12: "Subfunción no soportada (Sub-Function Not Supported)",
    0x13: "Longitud de mensaje incorrecta o formato inválido (Incorrect Message Length)",
    0x14: "Respuesta demasiado larga (Response Too Long)",
    0x21: "Módulo ocupado, reintentar solicitud (Busy Repeat Request)",
    0x22: "Condiciones no correctas para ejecutar el servicio (Conditions Not Correct)",
    0x24: "Error de secuencia de solicitud (Request Sequence Error)",
    0x25: "Sin respuesta de componente de subred (No Response From Subnet Component)",
    0x26: "Falla impide la ejecución de la acción solicitada",
    0x31: "Solicitud fuera de rango — DID o parámetro no soportado (Request Out Of Range)",
    0x33: "Acceso de seguridad denegado (Security Access Denied)",
    0x35: "Llave de seguridad inválida (Invalid Key)",
    0x36: "Cantidad máxima de intentos de seguridad excedida",
    0x37: "Tiempo de retardo de seguridad aún no expirado",
    0x70: "Carga o descarga no aceptada (Upload Download Not Accepted)",
    0x71: "Transferencia de datos suspendida (Transfer Data Suspended)",
    0x72: "Falla general de programación (General Programming Failure)",
    0x73: "Contador de secuencia de bloque incorrecto",
    0x78: "Solicitud recibida correctamente — respuesta pendiente (Response Pending)",
    0x7E: "Subfunción no soportada en la sesión de diagnóstico activa",
    0x7F: "Servicio no soportado en la sesión de diagnóstico activa",
}

_ELM_IGNORE_LINES = {
    "OK",
    "SEARCHING...",
    "BUS INIT...",
    "BUS INIT: ...OK",
    "ACT ALERT",
    "LV RESET",
}

_ELM_ERROR_MARKERS = (
    "NO DATA",
    "UNABLE TO CONNECT",
    "CAN ERROR",
    "BUS INIT: ERROR",
    "BUS ERROR",
    "DATA ERROR",
    "BUFFER FULL",
    "STOPPED",
    "?",
)

_HEX_PAIR_RE = re.compile(r"^[0-9A-Fa-f]{2}$")
_CAN_ID_RE = re.compile(r"^(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{8})$")
_INDEXED_LINE_RE = re.compile(r"^([0-9A-Fa-f]+):\s*(.*)$")

BUS_PROTOCOLS = {
    "ATSP0": {
        "code": "ATSP0",
        "name": "Auto (Detección Automática ELM327)",
        "family": "auto",
        "can_bits": None,
        "baud_kbps": None,
        "protocol": "obd2_j1979",
    },
    "ATSP1": {
        "code": "ATSP1",
        "name": "SAE J1850 PWM (41.6 kbps)",
        "family": "j1850_pwm",
        "can_bits": None,
        "baud_kbps": 41.6,
        "protocol": "j1850",
    },
    "ATSP2": {
        "code": "ATSP2",
        "name": "SAE J1850 VPW (10.4 kbps)",
        "family": "j1850_vpw",
        "can_bits": None,
        "baud_kbps": 10.4,
        "protocol": "j1850",
    },
    "ATSP3": {
        "code": "ATSP3",
        "name": "ISO 9141-2 (5 baud init, 10.4 kbps)",
        "family": "iso9141",
        "can_bits": None,
        "baud_kbps": 10.4,
        "protocol": "kwp2000_iso14230",
    },
    "ATSP4": {
        "code": "ATSP4",
        "name": "ISO 14230-4 KWP2000 (5 baud init, 10.4 kbps)",
        "family": "kwp2000",
        "can_bits": None,
        "baud_kbps": 10.4,
        "protocol": "kwp2000_iso14230",
    },
    "ATSP5": {
        "code": "ATSP5",
        "name": "ISO 14230-4 KWP2000 (Fast init, 10.4 kbps)",
        "family": "kwp2000",
        "can_bits": None,
        "baud_kbps": 10.4,
        "protocol": "kwp2000_iso14230",
    },
    "ATSP6": {
        "code": "ATSP6",
        "name": "ISO 15765-4 CAN (11-bit, 500 kbps)",
        "family": "can_11bit",
        "can_bits": 11,
        "baud_kbps": 500,
        "protocol": "uds_iso14229",
    },
    "ATSP7": {
        "code": "ATSP7",
        "name": "ISO 15765-4 CAN (29-bit, 500 kbps)",
        "family": "can_29bit",
        "can_bits": 29,
        "baud_kbps": 500,
        "protocol": "uds_iso14229",
    },
    "ATSP8": {
        "code": "ATSP8",
        "name": "ISO 15765-4 CAN (11-bit, 250 kbps)",
        "family": "can_11bit",
        "can_bits": 11,
        "baud_kbps": 250,
        "protocol": "uds_iso14229",
    },
    "ATSP9": {
        "code": "ATSP9",
        "name": "ISO 15765-4 CAN (29-bit, 250 kbps)",
        "family": "can_29bit",
        "can_bits": 29,
        "baud_kbps": 250,
        "protocol": "uds_iso14229",
    },
    "ATSPA": {
        "code": "ATSPA",
        "name": "SAE J1939 CAN (29-bit, 250 kbps)",
        "family": "j1939",
        "can_bits": 29,
        "baud_kbps": 250,
        "protocol": "j1939",
    },
    "ATSPB": {
        "code": "ATSPB",
        "name": "CAN User1 (11-bit, 125 kbps)",
        "family": "can_user1",
        "can_bits": 11,
        "baud_kbps": 125,
        "protocol": "uds_iso14229",
    },
    "ATSPC": {
        "code": "ATSPC",
        "name": "CAN User2 (11-bit, 50 kbps)",
        "family": "can_user2",
        "can_bits": 11,
        "baud_kbps": 50,
        "protocol": "uds_iso14229",
    },
    "STP53": {
        "code": "STP53",
        "name": "STN MS-CAN ISO 15765 (11-bit, 125 kbps)",
        "family": "ms_can",
        "can_bits": 11,
        "baud_kbps": 125,
        "protocol": "uds_iso14229",
        "requires_stn": True,
    },
    "STP54": {
        "code": "STP54",
        "name": "STN MS-CAN ISO 15765 (29-bit, 125 kbps)",
        "family": "ms_can_29bit",
        "can_bits": 29,
        "baud_kbps": 125,
        "protocol": "uds_iso14229",
        "requires_stn": True,
    },
    "STP63": {
        "code": "STP63",
        "name": "STN SW-CAN GMLAN ISO 15765 (11-bit, 33.3 kbps)",
        "family": "sw_can",
        "can_bits": 11,
        "baud_kbps": 33.3,
        "protocol": "uds_iso14229",
        "requires_stn": True,
    },
    "STP64": {
        "code": "STP64",
        "name": "STN SW-CAN GMLAN ISO 15765 (29-bit, 33.3 kbps)",
        "family": "sw_can_29bit",
        "can_bits": 29,
        "baud_kbps": 33.3,
        "protocol": "uds_iso14229",
        "requires_stn": True,
    },
}


def normalize_bus_protocol(code):
    """Normaliza códigos de protocolo ('STP 53' -> 'STP53', 'atsp6' -> 'ATSP6')."""
    compact = re.sub(r"\s+", "", str(code or "").strip().upper())
    return compact


def format_bus_protocol_cmd(code):
    """Formatea un código normalizado como comando AT/STN ejecutable ('STP53' -> 'STP 53')."""
    norm = normalize_bus_protocol(code)
    if norm.startswith("STP") and len(norm) > 3:
        return f"STP {norm[3:]}"
    return norm or "ATSP6"


def describe_nrc(nrc):
    """Devuelve descripción técnica legible para un código NRC ISO 14229."""
    nrc_int = int(nrc, 16) if isinstance(nrc, str) else int(nrc)
    return NRC_DESCRIPTIONS.get(
        nrc_int,
        f"Código de respuesta negativa UDS desconocido (0x{nrc_int:02X})",
    )


def _is_hex_byte(token):
    return bool(_HEX_PAIR_RE.match(token))


def _is_can_id(token):
    return bool(_CAN_ID_RE.match(token))


def _finalize_payload(rx_id, payload_hex, isotp_valid, frame_count, raw_frames):
    payload_upper = [b.upper() for b in payload_hex]
    payload_bytes = bytes(int(b, 16) for b in payload_upper)
    sid = payload_upper[0] if payload_upper else None
    is_negative = len(payload_upper) >= 3 and payload_upper[0] == "7F"
    nrc_info = None
    if is_negative:
        nrc_hex = payload_upper[2]
        nrc_info = {
            "request_sid": payload_upper[1],
            "nrc": nrc_hex,
            "nrc_int": int(nrc_hex, 16),
            "description": describe_nrc(nrc_hex),
        }
    return {
        "rx_id": rx_id,
        "payload": payload_upper,
        "payload_bytes": payload_bytes,
        "sid": sid,
        "is_negative": is_negative,
        "nrc": nrc_info,
        "isotp_valid": isotp_valid,
        "frame_count": frame_count,
        "raw_frames": raw_frames,
    }


def _split_lines_or_flat_frames(raw_text):
    """
    Divide texto ELM327 en líneas lógicas de trama.
    Soporta saltos de línea reales (\\r / \\n) y también salidas previamente aplanadas con espacios.
    """
    cleaned = raw_text.replace("\r\n", "\n").replace("\r", "\n").replace(">", "")
    raw_lines = [ln.strip() for ln in cleaned.split("\n") if ln.strip()]

    expanded = []
    for ln in raw_lines:
        upper = ln.upper()
        if upper in _ELM_IGNORE_LINES or any(err == upper or err in upper for err in _ELM_ERROR_MARKERS):
            expanded.append(ln)
            continue
        if ":" in ln:
            expanded.append(ln)
            continue
        tokens = ln.split()
        can_positions = [idx for idx, tok in enumerate(tokens) if _is_can_id(tok)]
        if len(can_positions) > 1 and can_positions[0] == 0:
            for pos_idx, start in enumerate(can_positions):
                end = can_positions[pos_idx + 1] if pos_idx + 1 < len(can_positions) else len(tokens)
                expanded.append(" ".join(tokens[start:end]))
        else:
            expanded.append(ln)
    return expanded


_J1850_PWM_VALID_SIDS = frozenset({
    0x41, 0x42, 0x43, 0x44, 0x46, 0x47, 0x49, 0x4A, 0x50, 0x5A, 0x62, 0x7F,
})


def _extract_legacy_bus_frame(hex_only):
    """Extrae (rx_id, payload) para tramas KWP2000, ISO 9141-2 y SAE J1850 PWM/VPW con header de 3 bytes y checksum."""
    if len(hex_only) < 5:
        return "DEFAULT", hex_only
    b0 = int(hex_only[0], 16)
    b1 = hex_only[1]
    b1_int = int(b1, 16)
    kwp_len = b0 & 0x3F
    if (b0 & 0xC0) in (0x80, 0xC0) and b1 == "F1":
        if kwp_len > 0 and len(hex_only) == kwp_len + 4:
            return hex_only[2], hex_only[3:-1]
        if kwp_len == 0 and len(hex_only) >= 6 and len(hex_only) == int(hex_only[3], 16) + 5:
            return hex_only[2], hex_only[4:-1]
    elif (b0, b1_int) in ((0x48, 0x6B), (0x68, 0x6A), (0x61, 0x6A)):
        return hex_only[2], hex_only[3:-1]
    elif (b0, b1_int) == (0x41, 0x6B):
        # Disambiguate J1850 PWM OBD-II header (41 6B <src> <sid> ... <crc>) from unheadered ATH0 PID 016B (41 6B <mask> <temp...>)
        b3_int = int(hex_only[3], 16)
        if len(hex_only) >= 6 and b3_int in _J1850_PWM_VALID_SIDS and (b3_int != 0x41 or len(hex_only) >= 7):
            return hex_only[2], hex_only[3:-1]
    elif b0 == 0x6C and b1 == "F1":
        return hex_only[2], hex_only[3:-1]
    return "DEFAULT", hex_only


def parse_elm_frames(raw_text):
    """
    Parsea respuestas ELM327 con encabezados CAN (ATH1: 11-bit y 29-bit) o sin ellos (ATH0 / líneas '0:').
    Agrupa por `rx_id`, reensambla tramas ISO-TP simples y multiframe (SF/FF/CF),
    y extrae respuestas negativas UDS (`7F <SID> <NRC>`).
    """
    result = {
        "frames": [],
        "by_rx_id": {},
        "negative_responses": [],
        "errors": [],
    }
    if not raw_text or not isinstance(raw_text, str):
        return result

    lines = _split_lines_or_flat_frames(raw_text)
    isotp_state = {}
    indexed_chunks = []
    indexed_expected_len = None

    def flush_indexed():
        nonlocal indexed_chunks, indexed_expected_len
        if not indexed_chunks:
            return
        flat = []
        for chunk in indexed_chunks:
            flat.extend(chunk)
        valid = True
        if indexed_expected_len is not None:
            if len(flat) < indexed_expected_len:
                valid = False
            else:
                flat = flat[:indexed_expected_len]
        frame_obj = _finalize_payload(
            rx_id="DEFAULT",
            payload_hex=flat,
            isotp_valid=valid,
            frame_count=len(indexed_chunks),
            raw_frames=[],
        )
        result["frames"].append(frame_obj)
        result["by_rx_id"]["DEFAULT"] = frame_obj
        if frame_obj["is_negative"]:
            result["negative_responses"].append({"rx_id": "DEFAULT", **frame_obj["nrc"]})
        indexed_chunks = []
        indexed_expected_len = None

    def commit_isotp(rx_id, state):
        payload = state["buffer"]
        expected = state["expected_len"]
        valid = state["valid"] and (len(payload) >= expected)
        final_bytes = payload[:expected] if expected is not None else payload
        frame_obj = _finalize_payload(
            rx_id=rx_id,
            payload_hex=final_bytes,
            isotp_valid=valid,
            frame_count=state["frame_count"],
            raw_frames=state["raw_frames"],
        )
        result["frames"].append(frame_obj)
        result["by_rx_id"][rx_id] = frame_obj
        if frame_obj["is_negative"]:
            result["negative_responses"].append({"rx_id": rx_id, **frame_obj["nrc"]})

    for ln in lines:
        upper = ln.strip().upper()
        if not upper or upper in _ELM_IGNORE_LINES:
            continue

        matched_err = None
        for marker in _ELM_ERROR_MARKERS:
            if upper == marker or upper.startswith(marker):
                matched_err = upper
                break
        if matched_err:
            result["errors"].append(matched_err)
            continue

        m_idx = _INDEXED_LINE_RE.match(upper)
        if m_idx:
            rest_tokens = [t for t in m_idx.group(2).split() if _is_hex_byte(t)]
            if rest_tokens:
                indexed_chunks.append(rest_tokens)
            continue

        tokens = upper.split()
        if len(tokens) == 1 and _is_can_id(tokens[0]) and len(tokens[0]) == 3:
            try:
                indexed_expected_len = int(tokens[0], 16)
                continue
            except ValueError:
                pass

        if len(tokens) >= 2 and _is_can_id(tokens[0]) and all(_is_hex_byte(t) for t in tokens[1:]):
            flush_indexed()
            rx_id = tokens[0]
            frame_bytes = tokens[1:]
            pci = int(frame_bytes[0], 16)
            pci_type = (pci & 0xF0) >> 4

            if pci_type == 0:
                sf_len = pci & 0x0F
                if sf_len == 0 and len(frame_bytes) >= 2:
                    sf_len = int(frame_bytes[1], 16)
                    data_slice = frame_bytes[2:]
                else:
                    data_slice = frame_bytes[1:]
                valid = sf_len > 0 and len(data_slice) >= sf_len
                payload = data_slice[:sf_len] if sf_len > 0 else data_slice
                frame_obj = _finalize_payload(
                    rx_id=rx_id,
                    payload_hex=payload,
                    isotp_valid=valid,
                    frame_count=1,
                    raw_frames=[ln],
                )
                result["frames"].append(frame_obj)
                result["by_rx_id"][rx_id] = frame_obj
                if frame_obj["is_negative"]:
                    result["negative_responses"].append({"rx_id": rx_id, **frame_obj["nrc"]})

            elif pci_type == 1:
                if len(frame_bytes) < 2:
                    continue
                total_len = ((pci & 0x0F) << 8) | int(frame_bytes[1], 16)
                if rx_id in isotp_state:
                    commit_isotp(rx_id, isotp_state.pop(rx_id))
                first_data = frame_bytes[2:]
                isotp_state[rx_id] = {
                    "expected_len": total_len,
                    "buffer": list(first_data),
                    "next_seq": 1,
                    "valid": total_len > 0,
                    "frame_count": 1,
                    "raw_frames": [ln],
                }
                if len(isotp_state[rx_id]["buffer"]) >= total_len:
                    commit_isotp(rx_id, isotp_state.pop(rx_id))

            elif pci_type == 2:
                seq = pci & 0x0F
                state = isotp_state.get(rx_id)
                if state is None:
                    frame_obj = _finalize_payload(
                        rx_id=rx_id,
                        payload_hex=frame_bytes[1:],
                        isotp_valid=False,
                        frame_count=1,
                        raw_frames=[ln],
                    )
                    result["frames"].append(frame_obj)
                    result["by_rx_id"][rx_id] = frame_obj
                    continue
                if seq != state["next_seq"]:
                    state["valid"] = False
                state["next_seq"] = (seq + 1) & 0x0F
                state["buffer"].extend(frame_bytes[1:])
                state["frame_count"] += 1
                state["raw_frames"].append(ln)
                if len(state["buffer"]) >= state["expected_len"]:
                    commit_isotp(rx_id, isotp_state.pop(rx_id))

            elif pci_type == 3:
                continue

            else:
                frame_obj = _finalize_payload(
                    rx_id=rx_id,
                    payload_hex=frame_bytes,
                    isotp_valid=False,
                    frame_count=1,
                    raw_frames=[ln],
                )
                result["frames"].append(frame_obj)
                result["by_rx_id"][rx_id] = frame_obj
            continue

        hex_only = [t.upper() for t in tokens if _is_hex_byte(t)]
        if hex_only:
            flush_indexed()
            frame_rx_id, frame_payload = _extract_legacy_bus_frame(hex_only)
            frame_obj = _finalize_payload(
                rx_id=frame_rx_id,
                payload_hex=frame_payload,
                isotp_valid=True,
                frame_count=1,
                raw_frames=[ln],
            )
            result["frames"].append(frame_obj)
            result["by_rx_id"][frame_rx_id] = frame_obj
            if frame_obj["is_negative"]:
                result["negative_responses"].append({"rx_id": frame_rx_id, **frame_obj["nrc"]})

    flush_indexed()
    for rx_id, state in list(isotp_state.items()):
        commit_isotp(rx_id, state)

    return result


def extract_response_payload(raw_text, expected_prefix_hex=None):
    """
    Extrae bytes útiles de una respuesta ELM327 usando `parse_elm_frames`.
    Si `expected_prefix_hex` (ej. '4105', '62F190') coincide al inicio del payload,
    devuelve los bytes posteriores al prefijo junto al frame y posible error NRC.
    """
    parsed = parse_elm_frames(raw_text)
    prefix_bytes = []
    if expected_prefix_hex:
        clean_p = expected_prefix_hex.replace(" ", "").upper()
        prefix_bytes = [clean_p[i : i + 2] for i in range(0, len(clean_p), 2)]

    for frame in parsed["frames"]:
        if frame["is_negative"]:
            continue
        payload = frame["payload"]
        if not prefix_bytes:
            return payload, frame, parsed
        if len(payload) >= len(prefix_bytes) and payload[: len(prefix_bytes)] == prefix_bytes:
            return payload[len(prefix_bytes) :], frame, parsed

    first_nrc = parsed["negative_responses"][0] if parsed["negative_responses"] else None
    return [], first_nrc, parsed


SLCAN_BAUD_CMDS = {
    10: "S0",
    20: "S1",
    50: "S2",
    100: "S3",
    125: "S4",
    250: "S5",
    500: "S6",
    800: "S7",
    1000: "S8",
}

_SLCAN_HEX_RE = re.compile(r"^[0-9A-F]+$")


def parse_slcan_frame(line):
    """
    Parsea una trama Lawicel SLCAN (`t<III><L><D...>`, `T<IIIIIIII><L><D...>`, `r`, `R`)
    con timestamp opcional de 4 dígitos hex (`Z1`). Devuelve dict o None si no es una trama CAN.
    """
    raw = str(line or "").strip().replace("\r", "").replace("\n", "")
    if len(raw) < 5:
        return None
    kind = raw[0]
    if kind not in ("t", "T", "r", "R"):
        return None
    extended = kind in ("T", "R")
    rtr = kind in ("r", "R")
    id_len = 8 if extended else 3
    if len(raw) < 1 + id_len + 1:
        return None

    can_id = raw[1 : 1 + id_len].upper()
    if not _SLCAN_HEX_RE.match(can_id):
        return None
    dlc_ch = raw[1 + id_len]
    if dlc_ch not in "012345678":
        return None
    dlc = int(dlc_ch)

    rest = raw[1 + id_len + 1 :].upper()
    if rest and not _SLCAN_HEX_RE.match(rest):
        return None

    if rtr:
        if len(rest) not in (0, 4):
            return None
        ts_hex = rest if len(rest) == 4 else None
        return {
            "kind": kind,
            "can_id": can_id,
            "extended": extended,
            "rtr": True,
            "dlc": dlc,
            "data": [],
            "payload_hex": "",
            "timestamp_hex": ts_hex,
            "raw": raw,
        }

    expected_hex_len = dlc * 2
    if len(rest) == expected_hex_len:
        ts_hex = None
    elif len(rest) == expected_hex_len + 4:
        ts_hex = rest[expected_hex_len:]
    else:
        return None

    data_hex = rest[:expected_hex_len]
    data = [data_hex[i : i + 2] for i in range(0, expected_hex_len, 2)]
    return {
        "kind": kind,
        "can_id": can_id,
        "extended": extended,
        "rtr": False,
        "dlc": dlc,
        "data": data,
        "payload_hex": " ".join(data),
        "timestamp_hex": ts_hex,
        "raw": raw,
    }


def encode_slcan_frame(can_id, data_bytes=None, extended=None, rtr=False):
    """Codifica una trama CAN al formato Lawicel SLCAN (`t`/`T`/`r`/`R`)."""
    cid_clean = re.sub(r"\s+", "", str(can_id or "").strip().upper())
    if cid_clean.startswith("0X"):
        cid_clean = cid_clean[2:]
    if not cid_clean or not _SLCAN_HEX_RE.match(cid_clean):
        raise ValueError(f"CAN ID inválido para SLCAN: {can_id!r}")

    is_ext = (len(cid_clean) > 3) if extended is None else bool(extended)
    cid_fmt = cid_clean.zfill(8) if is_ext else cid_clean.zfill(3)
    if len(cid_fmt) != (8 if is_ext else 3):
        raise ValueError(f"CAN ID fuera de rango para SLCAN: {can_id!r}")

    raw_items = list(data_bytes or [])
    if len(raw_items) > 8:
        raise ValueError(f"DLC CAN máximo es 8 bytes (recibido {len(raw_items)})")
    dlc = len(raw_items)

    if rtr:
        kind = "R" if is_ext else "r"
        return f"{kind}{cid_fmt}{dlc}"

    hex_bytes = []
    for item in raw_items:
        if isinstance(item, int):
            if not (0 <= item <= 255):
                raise ValueError(f"Byte fuera de rango: {item}")
            hex_bytes.append(f"{item:02X}")
        else:
            b_str = str(item).strip().upper()
            if len(b_str) == 1:
                b_str = f"0{b_str}"
            if not _is_hex_byte(b_str):
                raise ValueError(f"Byte hex inválido para SLCAN: {item!r}")
            hex_bytes.append(b_str)

    kind = "T" if is_ext else "t"
    return f"{kind}{cid_fmt}{dlc}{''.join(hex_bytes)}"


def parse_elm_monitor_line(line):
    """
    Parsea una línea cruda de monitor pasivo ELM/STN (`ATMA` / `STM` con `ATH1`),
    ej. `0CF 80 12 34 00 FF 1A 2B 3C` o `18FEF100 FF 00 4A ...`.
    Devuelve dict o None si la línea es un marcador de control/error.
    """
    raw = str(line or "").strip().replace(">", "").strip()
    if not raw:
        return None
    upper = raw.upper()
    if upper in _ELM_IGNORE_LINES or any(upper == m or upper.startswith(m) for m in _ELM_ERROR_MARKERS):
        return None

    has_data_error = "<DATA ERROR>" in upper
    clean_upper = upper.replace("<DATA ERROR>", "").strip()
    tokens = clean_upper.split()
    if not tokens or not _is_can_id(tokens[0]):
        return None

    can_id = tokens[0]
    data = [t for t in tokens[1:] if _is_hex_byte(t)]
    if len(data) != len(tokens) - 1 or len(data) > 8:
        return None

    return {
        "can_id": can_id,
        "extended": len(can_id) == 8,
        "dlc": len(data),
        "data": data,
        "payload_hex": " ".join(data),
        "error": "DATA ERROR" if has_data_error else None,
        "raw": raw,
    }
