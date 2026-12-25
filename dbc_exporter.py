"""Vector CANdb++ (.dbc) exporter and Python/JavaScript CAN codec generator."""

from collections import defaultdict
import json
import math
import pprint
import re


_SAFE_IDENT_RE = re.compile(r"[^A-Za-z0-9_]+")


def _safe_ident(raw, fallback="Sig"):
    cleaned = _SAFE_IDENT_RE.sub("_", str(raw or "").strip()).strip("_")
    if not cleaned:
        return fallback
    if cleaned[0].isdigit():
        return f"S_{cleaned}"
    return cleaned


def _format_num(val):
    f = float(val)
    if math.isfinite(f) and f.is_integer():
        return str(int(f))
    return f"{f:.12g}"


def _parse_can_command(sig):
    cmd = str(sig.get("command") or "").strip().upper()
    if not cmd.startswith("CAN:"):
        return None
    hex_part = cmd[4:].strip()
    if hex_part.startswith("0X"):
        hex_part = hex_part[2:]
    if not hex_part or not re.match(r"^[0-9A-F]+$", hex_part):
        return None
    can_id_int = int(hex_part, 16)
    extended = len(hex_part) > 3 or can_id_int > 0x7FF
    can_id_hex = f"{can_id_int:08X}" if extended else f"{can_id_int:03X}"
    raw_id = (can_id_int & 0x1FFFFFFF) | (0x80000000 if extended else 0)
    return can_id_hex, can_id_int, extended, raw_id


def _dbc_start_bit(bix, endian):
    """Exact inverse of `dbc_importer.parse_dbc` bit-order conversion."""
    bix_int = max(0, int(bix))
    if str(endian or "big").lower() == "big":
        return (bix_int // 8) * 8 + (7 - (bix_int % 8))
    return bix_int


def _group_can_signals(signals):
    groups = defaultdict(list)
    meta = {}
    for sig in signals or []:
        parsed = _parse_can_command(sig)
        if not parsed:
            continue
        can_id_hex, can_id_int, extended, raw_id = parsed
        groups[can_id_hex].append(sig)
        if can_id_hex not in meta:
            meta[can_id_hex] = {
                "can_id": can_id_hex,
                "can_id_int": can_id_int,
                "extended": extended,
                "raw_id": raw_id,
                "dlc": 8,
            }
        bix = int(sig.get("bix") or 0)
        bit_len = max(1, int(sig.get("bit_len") or 8))
        needed_bytes = max(1, math.ceil((bix + bit_len) / 8))
        if needed_bytes > meta[can_id_hex]["dlc"]:
            meta[can_id_hex]["dlc"] = min(8, needed_bytes)
    return groups, meta


def export_dbc(signals, vehicle_meta=None, include_comments=True, include_val_tables=True, message_comments=None):
    """
    Export OBD2 Studio `CAN:<CAN_ID>` signals into a Vector `.dbc` string.
    Designed to round-trip losslessly through `dbc_importer.parse_dbc()`.
    """
    groups, meta_map = _group_can_signals(signals)
    header_name = _safe_ident((vehicle_meta or {}).get("name") or (vehicle_meta or {}).get("slug") or "OBD2Studio", "OBD2Studio")

    lines = [
        'VERSION ""',
        "",
        "NS_ :",
        "\tNS_DESC_",
        "\tCM_",
        "\tBA_DEF_",
        "\tBA_",
        "\tVAL_",
        "\tVAL_TABLE_",
        "",
        "BS_:",
        "",
        f"BU_: {header_name} Vector__XXX",
        "",
    ]

    val_lines = []
    cm_lines = []

    for can_id_hex in sorted(groups.keys(), key=lambda cid: meta_map[cid]["can_id_int"]):
        m = meta_map[can_id_hex]
        msg_name = f"MSG_{can_id_hex}"
        dlc = m["dlc"]
        lines.append(f"BO_ {m['raw_id']} {msg_name}: {dlc} {header_name}")
        if include_comments and message_comments:
            bo_comment = (
                message_comments.get(can_id_hex)
                or message_comments.get(f"0x{can_id_hex}")
                or message_comments.get(f"0X{can_id_hex}")
            )
            if bo_comment:
                escaped_bo = str(bo_comment).strip().replace('"', '\\"')
                if escaped_bo:
                    cm_lines.append(f'CM_ BO_ {m["raw_id"]} "{escaped_bo}";')

        seen_names = set()
        for sig in groups[can_id_hex]:
            sig_name = _safe_ident(sig.get("name") or sig.get("signal_key"), "Signal")
            if sig_name in seen_names:
                suffix = 2
                while f"{sig_name}_{suffix}" in seen_names:
                    suffix += 1
                sig_name = f"{sig_name}_{suffix}"
            seen_names.add(sig_name)

            bix = max(0, int(sig.get("bix") or 0))
            bit_len = max(1, int(sig.get("bit_len") or 8))
            endian = str(sig.get("endian") or "big").lower()
            byte_order = "0" if endian == "big" else "1"
            start_bit = _dbc_start_bit(bix, endian)
            sign_char = "-" if sig.get("signed") else "+"

            mul = float(sig.get("mul") if sig.get("mul") is not None else 1.0)
            div = float(sig.get("div") if sig.get("div") not in (None, 0, 0.0) else 1.0)
            factor = mul / div
            offset = float(sig.get("add_offset") or 0.0)
            min_val = float(sig.get("min_val") if sig.get("min_val") is not None else 0.0)
            max_val = float(sig.get("max_val") if sig.get("max_val") is not None else 100.0)
            unit = str(sig.get("unit") or "").replace('"', '\\"')

            lines.append(
                f" SG_ {sig_name} : {start_bit}|{bit_len}@{byte_order}{sign_char} "
                f"({_format_num(factor)},{_format_num(offset)}) "
                f"[{_format_num(min_val)}|{_format_num(max_val)}] "
                f'"{unit}" Vector__XXX'
            )

            desc = str(sig.get("description") or "").strip()
            if include_comments and desc:
                escaped_desc = desc.replace('"', '\\"')
                cm_lines.append(f'CM_ SG_ {m["raw_id"]} {sig_name} "{escaped_desc}";')

            enum_map = sig.get("enum_map")
            if isinstance(enum_map, str) and enum_map.strip():
                try:
                    enum_map = json.loads(enum_map)
                except ValueError:
                    enum_map = None
            if include_val_tables and isinstance(enum_map, dict) and enum_map:
                pairs = []
                for k, v in sorted(enum_map.items(), key=lambda kv: int(kv[0]) if str(kv[0]).lstrip("-").isdigit() else 0):
                    if not str(k).lstrip("-").isdigit():
                        continue
                    label = str(v).replace('"', "'")
                    pairs.append(f'{int(k)} "{label}"')
                if pairs:
                    val_lines.append(f"VAL_ {m['raw_id']} {sig_name} {' '.join(pairs)} ;")

        lines.append("")

    if cm_lines:
        lines.extend(cm_lines)
        lines.append("")
    if val_lines:
        lines.extend(val_lines)
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def _build_codec_spec(signals, integrity_rules=None):
    groups, meta_map = _group_can_signals(signals)
    spec = {}
    for can_id_hex in sorted(groups.keys(), key=lambda cid: meta_map[cid]["can_id_int"]):
        sigs = []
        for s in groups[can_id_hex]:
            mul = float(s.get("mul") if s.get("mul") is not None else 1.0)
            div = float(s.get("div") if s.get("div") not in (None, 0, 0.0) else 1.0)
            sigs.append({
                "name": str(s.get("name") or s.get("signal_key") or "Signal"),
                "bix": max(0, int(s.get("bix") or 0)),
                "bit_len": max(1, int(s.get("bit_len") or 8)),
                "endian": "little" if str(s.get("endian") or "big").lower() == "little" else "big",
                "signed": bool(s.get("signed")),
                "factor": mul / div,
                "offset": float(s.get("add_offset") or 0.0),
                "unit": str(s.get("unit") or ""),
            })
        spec[can_id_hex] = {
            "dlc": meta_map[can_id_hex]["dlc"],
            "extended": meta_map[can_id_hex]["extended"],
            "signals": sigs,
        }
    clean_rules = {}
    for k, v in (integrity_rules or {}).items():
        if isinstance(v, dict):
            clean_rules[str(k).upper().replace("0X", "")] = v
    return spec, clean_rules


def generate_codec_code(signals, language="python", integrity_rules=None):
    """
    Generate zero-dependency Python or JavaScript CAN frame decoder/encoder code
    with optional integrity helpers (`xor_nibble_high`, `even_parity_bit`, `rolling_counter_mod`).
    """
    lang = str(language or "python").strip().lower()
    if lang in ("js", "mjs", "node"):
        lang = "javascript"
    if lang not in ("python", "javascript"):
        raise ValueError(f"Unsupported codec language: {language!r} (use 'python' or 'javascript')")

    spec, rules = _build_codec_spec(signals, integrity_rules=integrity_rules)
    spec_json = json.dumps(spec, indent=2)
    rules_json = json.dumps(rules, indent=2)

    if lang == "python":
        py_spec = pprint.pformat(spec, indent=2, sort_dicts=False)
        py_rules = pprint.pformat(rules, indent=2, sort_dicts=False)
        return f'''"""Auto-generated CAN codec (OBD2 Studio)."""

FRAME_SPECS = {py_spec}

INTEGRITY_RULES = {py_rules}


def _extract_bits(buf, bix, bit_len, endian="big", signed=False):
    val = 0
    if endian == "little":
        for i in range(bit_len):
            bit_pos = bix + i
            byte_i, bit_i = divmod(bit_pos, 8)
            if byte_i < len(buf) and ((buf[byte_i] >> bit_i) & 1):
                val |= (1 << i)
    else:
        for i in range(bit_len):
            bit_pos = bix + i
            byte_i, off = divmod(bit_pos, 8)
            bit_i = 7 - off
            bit = ((buf[byte_i] >> bit_i) & 1) if byte_i < len(buf) else 0
            val = (val << 1) | bit
    if signed and val >= (1 << (bit_len - 1)):
        val -= (1 << bit_len)
    return val


def _insert_bits(buf, bix, bit_len, raw_val, endian="big"):
    mask = (1 << bit_len) - 1
    uval = int(raw_val) & mask
    if endian == "little":
        for i in range(bit_len):
            bit_pos = bix + i
            byte_i, bit_i = divmod(bit_pos, 8)
            if byte_i < len(buf):
                if (uval >> i) & 1:
                    buf[byte_i] |= (1 << bit_i)
                else:
                    buf[byte_i] &= ~(1 << bit_i) & 0xFF
    else:
        for i in range(bit_len):
            bit_pos = bix + i
            byte_i, off = divmod(bit_pos, 8)
            bit_i = 7 - off
            if byte_i < len(buf):
                shift = bit_len - 1 - i
                if (uval >> shift) & 1:
                    buf[byte_i] |= (1 << bit_i)
                else:
                    buf[byte_i] &= ~(1 << bit_i) & 0xFF


def _apply_integrity(can_id, buf, counter=None):
    rule = INTEGRITY_RULES.get(can_id)
    if not rule:
        return buf
    kind = rule.get("kind")
    b_idx = int(rule.get("byte", len(buf) - 1))
    if kind == "rolling_counter_mod":
        mod = int(rule.get("mod", 16))
        bit_start = int(rule.get("bit_start", 0))
        bit_len = int(rule.get("bit_len", 8))
        if counter is not None and b_idx < len(buf):
            mask = ((1 << bit_len) - 1) << bit_start
            buf[b_idx] = (buf[b_idx] & (~mask & 0xFF)) | (((int(counter) % mod) << bit_start) & mask)
    elif kind == "xor_nibble_high":
        c_bits = int(rule.get("counter_bits", 4))
        c_mask = (1 << c_bits) - 1
        if counter is not None and b_idx < len(buf):
            buf[b_idx] = (buf[b_idx] & (~c_mask & 0xFF)) | (int(counter) & c_mask)
        chk = 0
        for j in range(b_idx):
            chk ^= (buf[j] >> 4) & 0x0F
            chk ^= buf[j] & 0x0F
        chk ^= buf[b_idx] & 0x0F
        buf[b_idx] = ((chk & 0x0F) << 4) | (buf[b_idx] & 0x0F)
    elif kind == "even_parity_bit":
        pbit = int(rule.get("parity_bit", 6))
        pmask = int(rule.get("mask", (1 << pbit) - 1))
        parity = bin(buf[b_idx] & pmask).count("1") & 1
        buf[b_idx] = (buf[b_idx] & (~(1 << pbit) & 0xFF)) | (parity << pbit)
    elif kind == "xor8":
        xv = 0
        for j, v in enumerate(buf):
            if j != b_idx:
                xv ^= v
        buf[b_idx] = xv & 0xFF
    return buf


def decode_frame(can_id, data_bytes):
    cid = str(can_id).upper().replace("0X", "")
    spec = FRAME_SPECS.get(cid)
    if not spec:
        return {{}}
    buf = list(data_bytes)
    out = {{}}
    for sig in spec["signals"]:
        raw = _extract_bits(buf, sig["bix"], sig["bit_len"], sig["endian"], sig["signed"])
        out[sig["name"]] = raw * sig["factor"] + sig["offset"]
    return out


def encode_frame(can_id, values, counter=None):
    cid = str(can_id).upper().replace("0X", "")
    spec = FRAME_SPECS.get(cid)
    if not spec:
        raise ValueError(f"Unknown CAN ID: {{can_id}}")
    buf = [0] * int(spec["dlc"])
    for sig in spec["signals"]:
        if sig["name"] not in values:
            continue
        phys = float(values[sig["name"]])
        raw = round((phys - sig["offset"]) / sig["factor"]) if sig["factor"] else 0
        _insert_bits(buf, sig["bix"], sig["bit_len"], raw, sig["endian"])
    return _apply_integrity(cid, buf, counter=counter)
'''

    return f"""// Auto-generated CAN codec (OBD2 Studio).

export const FRAME_SPECS = {spec_json};

export const INTEGRITY_RULES = {rules_json};

function extractBits(buf, bix, bitLen, endian = "big", signed = false) {{
  let val = 0;
  if (endian === "little") {{
    for (let i = 0; i < bitLen; i++) {{
      const bitPos = bix + i;
      const byteI = Math.floor(bitPos / 8);
      const bitI = bitPos % 8;
      if (byteI < buf.length && ((buf[byteI] >> bitI) & 1)) val |= (1 << i);
    }}
  }} else {{
    for (let i = 0; i < bitLen; i++) {{
      const bitPos = bix + i;
      const byteI = Math.floor(bitPos / 8);
      const bitI = 7 - (bitPos % 8);
      const bit = byteI < buf.length ? ((buf[byteI] >> bitI) & 1) : 0;
      val = (val << 1) | bit;
    }}
  }}
  if (signed && val >= (1 << (bitLen - 1))) val -= (1 << bitLen);
  return val;
}}

function insertBits(buf, bix, bitLen, rawVal, endian = "big") {{
  const mask = (1 << bitLen) - 1;
  const uval = Math.trunc(rawVal) & mask;
  if (endian === "little") {{
    for (let i = 0; i < bitLen; i++) {{
      const bitPos = bix + i;
      const byteI = Math.floor(bitPos / 8);
      const bitI = bitPos % 8;
      if (byteI < buf.length) {{
        if ((uval >> i) & 1) buf[byteI] |= (1 << bitI);
        else buf[byteI] &= ~(1 << bitI) & 0xFF;
      }}
    }}
  }} else {{
    for (let i = 0; i < bitLen; i++) {{
      const bitPos = bix + i;
      const byteI = Math.floor(bitPos / 8);
      const bitI = 7 - (bitPos % 8);
      if (byteI < buf.length) {{
        const shift = bitLen - 1 - i;
        if ((uval >> shift) & 1) buf[byteI] |= (1 << bitI);
        else buf[byteI] &= ~(1 << bitI) & 0xFF;
      }}
    }}
  }}
}}

function applyIntegrity(canId, buf, counter = null) {{
  const rule = INTEGRITY_RULES[canId];
  if (!rule) return buf;
  const bIdx = Number.isInteger(rule.byte) ? rule.byte : buf.length - 1;
  if (rule.kind === "rolling_counter_mod" && bIdx < buf.length) {{
    const mod = rule.mod || 16;
    const bitStart = rule.bit_start || 0;
    const bitLen = rule.bit_len || 8;
    if (counter !== null) {{
      const mask = ((1 << bitLen) - 1) << bitStart;
      buf[bIdx] = (buf[bIdx] & (~mask & 0xFF)) | (((Math.trunc(counter) % mod) << bitStart) & mask);
    }}
  }} else if (rule.kind === "xor_nibble_high" && bIdx < buf.length) {{
    const cBits = rule.counter_bits || 4;
    const cMask = (1 << cBits) - 1;
    if (counter !== null) buf[bIdx] = (buf[bIdx] & (~cMask & 0xFF)) | (counter & cMask);
    let chk = 0;
    for (let j = 0; j < bIdx; j++) {{
      chk ^= (buf[j] >> 4) & 0x0F;
      chk ^= buf[j] & 0x0F;
    }}
    chk ^= buf[bIdx] & 0x0F;
    buf[bIdx] = ((chk & 0x0F) << 4) | (buf[bIdx] & 0x0F);
  }} else if (rule.kind === "even_parity_bit" && bIdx < buf.length) {{
    const pbit = rule.parity_bit ?? 6;
    const pmask = rule.mask ?? ((1 << pbit) - 1);
    let v = buf[bIdx] & pmask;
    let ones = 0;
    while (v) {{ ones += v & 1; v >>= 1; }}
    buf[bIdx] = (buf[bIdx] & (~(1 << pbit) & 0xFF)) | ((ones & 1) << pbit);
  }} else if (rule.kind === "xor8" && bIdx < buf.length) {{
    let xv = 0;
    for (let j = 0; j < buf.length; j++) {{
      if (j !== bIdx) xv ^= buf[j];
    }}
    buf[bIdx] = xv & 0xFF;
  }}
  return buf;
}}

export function decodeFrame(canId, dataBytes) {{
  const cid = String(canId).toUpperCase().replace(/^0X/, "");
  const spec = FRAME_SPECS[cid];
  if (!spec) return {{}};
  const buf = Array.from(dataBytes);
  const out = {{}};
  for (const sig of spec.signals) {{
    const raw = extractBits(buf, sig.bix, sig.bit_len, sig.endian, sig.signed);
    out[sig.name] = raw * sig.factor + sig.offset;
  }}
  return out;
}}

export function encodeFrame(canId, values, counter = null) {{
  const cid = String(canId).toUpperCase().replace(/^0X/, "");
  const spec = FRAME_SPECS[cid];
  if (!spec) throw new Error(`Unknown CAN ID: ${{canId}}`);
  const buf = new Array(spec.dlc).fill(0);
  for (const sig of spec.signals) {{
    if (!(sig.name in values)) continue;
    const phys = Number(values[sig.name]);
    const raw = sig.factor ? Math.round((phys - sig.offset) / sig.factor) : 0;
    insertBits(buf, sig.bix, sig.bit_len, raw, sig.endian);
  }}
  return applyIntegrity(cid, buf, counter);
}}
"""
