"""Passive CAN window diffing, rolling-counter recovery, and checksum detection."""

from collections import defaultdict
import math

from raw_analyzer import _normalize_raw_entry, _parse_passive_can_entry, parse_raw_input


def _compact_cmd(cmd):
    return "".join(str(cmd or "").upper().split())


def _extract_frames_from_entries(entries):
    """Extract ordered (ts, can_id, list[int]) passive CAN frames reusing raw_analyzer."""
    frames_by_id = defaultdict(list)
    min_ts = None
    max_ts = None

    for idx, raw_obj in enumerate(entries or []):
        entry = _normalize_raw_entry(raw_obj, idx) if isinstance(raw_obj, dict) else None
        if not entry:
            continue
        parsed = _parse_passive_can_entry(entry, _compact_cmd(entry.get("command")))
        if not parsed or not parsed.get("frames"):
            continue
        ts = float(entry["ts"])
        if min_ts is None or ts < min_ts:
            min_ts = ts
        if max_ts is None or ts > max_ts:
            max_ts = ts
        for fr in parsed["frames"]:
            cid = str(fr.get("rx_id") or "").upper()
            payload = fr.get("payload") or []
            if not cid or not payload:
                continue
            try:
                data = [int(b, 16) for b in payload]
            except (ValueError, TypeError):
                continue
            frames_by_id[cid].append((ts, data))

    for cid in frames_by_id:
        frames_by_id[cid].sort(key=lambda item: item[0])

    return frames_by_id, min_ts, max_ts


def _check_counter_sequence(values, timestamps, bit_width):
    """Return counter stats dict if a sequence behaves like a rolling mod-N counter."""
    n = len(values)
    if n < 8:
        return None
    uniq = set(values)
    min_v = min(values)
    max_v = max(values)
    mod_candidate = max_v + 1
    max_possible = 1 << bit_width
    # Require wrapping from near-top back to 0 and enough distinct values
    if min_v != 0 or mod_candidate < 4 or mod_candidate > max_possible:
        return None
    if len(uniq) < max(4, min(mod_candidate // 2, 16)):
        return None

    forward_steps = 0
    step_one_count = 0
    zero_steps = 0
    total_ticks = 0
    wraps = 0
    for i in range(1, n):
        d = (values[i] - values[i - 1]) % mod_candidate
        if d == 0:
            zero_steps += 1
        else:
            # Allow occasional frame drops (up to half modulus)
            if 1 <= d <= max(2, mod_candidate // 2):
                forward_steps += 1
                total_ticks += d
                if d == 1:
                    step_one_count += 1
                if values[i] < values[i - 1]:
                    wraps += 1

    # Require at least one genuine wrap-around so partial ramps are not misclassified
    if wraps == 0:
        return None
    # Dominant step must be +1 (allowing dropped frames), distinguishing true counters from shifted fields
    step_one_ratio = step_one_count / max(1, forward_steps)
    if step_one_ratio < 0.50:
        return None
    step_ratio = forward_steps / max(1, (n - 1) - zero_steps)
    if step_ratio < 0.90:
        return None
    # Reject static or slow-drifting signals where > 35% transitions don't change
    if zero_steps / max(1, n - 1) > 0.35:
        return None

    elapsed = timestamps[-1] - timestamps[0]
    if elapsed <= 0:
        return None
    observed_hz = (n - 1) / elapsed
    recovered_hz = total_ticks / elapsed
    # Sanity cap: recovered rate should not be absurdly larger than observed
    if recovered_hz < observed_hz * 0.85 or recovered_hz > observed_hz * 6.0:
        return None
    capture_rate_pct = min(100.0, (observed_hz / recovered_hz) * 100.0) if recovered_hz > 0 else 100.0
    return {
        "mod": mod_candidate,
        "observed_hz": round(observed_hz, 2),
        "recovered_hz": round(recovered_hz, 2),
        "capture_rate_pct": round(capture_rate_pct, 1),
        "wraps": wraps,
        "consistency_pct": round(step_ratio * 100.0, 2),
    }


def detect_counters_and_integrity(frames):
    """
    Detect rolling counters, constant bytes, and simple checksums/parity bits
    on a single CAN ID's ordered frame list `[(ts, [int, ...]), ...]`.
    """
    if not frames:
        return {"counters": [], "checksums": [], "constant_bytes": [], "dynamic_bytes": []}

    timestamps = [f[0] for f in frames]
    dlc = min(len(f[1]) for f in frames)
    payloads = [f[1][:dlc] for f in frames]
    n = len(payloads)

    constant_bytes = []
    dynamic_bytes = []
    for b_idx in range(dlc):
        vals = {p[b_idx] for p in payloads}
        if len(vals) == 1:
            constant_bytes.append({"byte": b_idx, "value": f"0x{next(iter(vals)):02X}"})
        else:
            dynamic_bytes.append(b_idx)

    counters = []
    counter_masks = [0] * dlc  # bits belonging to detected counters
    # Candidate slices checked widest-first per byte so sub-slices don't duplicate
    candidate_slices = [
        (0, 8),  # full byte
        (0, 6),  # 6-bit LSB (e.g. 0x300 B0[5:0])
        (0, 4),  # low nibble (e.g. 0x220 B4[3:0])
        (4, 4),  # high nibble
        (2, 4),  # shifted 4-bit (e.g. 0x200 B1[5:2])
        (1, 4),
    ]
    for b_idx in dynamic_bytes:
        col = [p[b_idx] for p in payloads]
        for bit_start, bit_len in candidate_slices:
            mask = ((1 << bit_len) - 1) << bit_start
            if counter_masks[b_idx] & mask:
                continue
            vals = [(v >> bit_start) & ((1 << bit_len) - 1) for v in col]
            stat = _check_counter_sequence(vals, timestamps, bit_len)
            if stat:
                counters.append({
                    "byte": b_idx,
                    "bit_start": bit_start,
                    "bit_len": bit_len,
                    "mask": f"0x{mask:02X}",
                    **stat,
                })
                counter_masks[b_idx] |= mask

    checksums = []
    sample = payloads[: min(n, 500)]
    ns = len(sample)
    if ns >= 8 and dlc >= 2:
        for b_idx in dynamic_bytes:
            # 1) Full-byte XOR-8 over all other bytes
            xor_hits = 0
            sum_hits = 0
            for p in sample:
                others = [p[j] for j in range(dlc) if j != b_idx]
                xv = 0
                for ov in others:
                    xv ^= ov
                if xv == p[b_idx]:
                    xor_hits += 1
                if (sum(others) & 0xFF) == p[b_idx]:
                    sum_hits += 1
            if xor_hits / ns >= 0.99:
                checksums.append({
                    "kind": "xor8",
                    "byte": b_idx,
                    "bit_start": 0,
                    "bit_len": 8,
                    "match_pct": round((xor_hits / ns) * 100.0, 2),
                })
                continue
            if sum_hits / ns >= 0.99:
                checksums.append({
                    "kind": "sum8",
                    "byte": b_idx,
                    "bit_start": 0,
                    "bit_len": 8,
                    "match_pct": round((sum_hits / ns) * 100.0, 2),
                })
                continue

            # 2) 4-bit nibble XOR in high or low nibble (matches e.g. 0x220 B4[7:4])
            # Only test bytes with <= b_idx range first, then full frame
            hi_hits = 0
            lo_hits = 0
            hi_vals = set()
            lo_vals = set()
            for p in sample:
                hi_vals.add((p[b_idx] >> 4) & 0x0F)
                lo_vals.add(p[b_idx] & 0x0F)
                # XOR of all preceding bytes' nibbles plus the sibling nibble
                prev_xor = 0
                for j in range(b_idx):
                    prev_xor ^= (p[j] >> 4) & 0x0F
                    prev_xor ^= p[j] & 0x0F
                if ((prev_xor ^ (p[b_idx] & 0x0F)) & 0x0F) == ((p[b_idx] >> 4) & 0x0F):
                    hi_hits += 1
                if ((prev_xor ^ ((p[b_idx] >> 4) & 0x0F)) & 0x0F) == (p[b_idx] & 0x0F):
                    lo_hits += 1
            if len(hi_vals) >= 4 and hi_hits / ns >= 0.99:
                checksums.append({
                    "kind": "xor_nibble_high",
                    "byte": b_idx,
                    "bit_start": 4,
                    "bit_len": 4,
                    "match_pct": round((hi_hits / ns) * 100.0, 2),
                })
            elif len(lo_vals) >= 4 and lo_hits / ns >= 0.99:
                checksums.append({
                    "kind": "xor_nibble_low",
                    "byte": b_idx,
                    "bit_start": 0,
                    "bit_len": 4,
                    "match_pct": round((lo_hits / ns) * 100.0, 2),
                })

            # 3) Single-byte even parity bit (e.g. 0x200 B1[6] == popcount(B1[5:0]) & 1)
            for pbit in (7, 6):
                if counter_masks[b_idx] & (1 << pbit):
                    continue
                low_mask = (1 << pbit) - 1
                low_vals = {p[b_idx] & low_mask for p in sample}
                if len(low_vals) < 6:
                    continue
                hits = 0
                ones = 0
                for p in sample:
                    bit_val = (p[b_idx] >> pbit) & 1
                    ones += bit_val
                    if bit_val == (bin(p[b_idx] & low_mask).count("1") & 1):
                        hits += 1
                if 0 < ones < ns and hits / ns >= 0.99:
                    checksums.append({
                        "kind": "even_parity_bit",
                        "byte": b_idx,
                        "bit_start": pbit,
                        "bit_len": 1,
                        "mask": f"0x{low_mask:02X}",
                        "match_pct": round((hits / ns) * 100.0, 2),
                    })
                    break

    return {
        "counters": counters,
        "checksums": checksums,
        "constant_bytes": constant_bytes,
        "dynamic_bytes": dynamic_bytes,
    }


def _resolve_window_bounds(window, base_ts):
    start, end = float(window[0]), float(window[1])
    if start > end:
        raise ValueError(f"Invalid window bounds: start ({start}) > end ({end})")
    # Interpret small numbers as relative seconds from capture start
    if end < 1_000_000 and base_ts is not None and base_ts > 1_000_000:
        return base_ts + start, base_ts + end
    return start, end


def _filter_window(frames, start_ts, end_ts):
    return [p for ts, p in frames if start_ts <= ts <= end_ts]


def diff_can_windows(
    entries,
    window_a,
    window_b,
    min_change_ratio=0.5,
    ignore_counters=True,
    ignore_checksums=True,
    max_results=50,
):
    """
    Compare two time windows `(start, end)` on passive CAN frames and rank
    the bits, bytes, and 16-bit big-endian words that best separate Window B from Window A.
    """
    if isinstance(entries, str):
        entries = parse_raw_input(entries, input_format="auto")

    frames_by_id, min_ts, max_ts = _extract_frames_from_entries(entries)
    if not frames_by_id or min_ts is None:
        return {
            "ok": False,
            "error": "No passive CAN frames found in input",
            "can_ids_seen": 0,
            "integrity": {},
            "top_bit_changes": [],
            "top_byte_changes": [],
            "top_word_changes": [],
        }

    wa_start, wa_end = _resolve_window_bounds(window_a, min_ts)
    wb_start, wb_end = _resolve_window_bounds(window_b, min_ts)

    integrity_map = {}
    bit_changes = []
    byte_changes = []
    word_changes = []
    window_counts = {}

    for cid, frames in sorted(frames_by_id.items()):
        integ = detect_counters_and_integrity(frames)
        integrity_map[cid] = integ

        dlc = min(len(f[1]) for f in frames)
        masked_bits = [0] * dlc
        if ignore_counters:
            for c in integ["counters"]:
                masked_bits[c["byte"]] |= int(c["mask"], 16)
        if ignore_checksums:
            for chk in integ["checksums"]:
                m = ((1 << chk["bit_len"]) - 1) << chk["bit_start"]
                masked_bits[chk["byte"]] |= m

        pa = _filter_window(frames, wa_start, wa_end)
        pb = _filter_window(frames, wb_start, wb_end)
        window_counts[cid] = {"window_a": len(pa), "window_b": len(pb), "total": len(frames)}
        if not pa or not pb:
            continue

        # Bit-level separation score: |P(bit=1|B) - P(bit=1|A)|
        for b_idx in range(dlc):
            for bit in range(8):
                if masked_bits[b_idx] & (1 << bit):
                    continue
                rate_a = sum((p[b_idx] >> bit) & 1 for p in pa) / len(pa)
                rate_b = sum((p[b_idx] >> bit) & 1 for p in pb) / len(pb)
                delta = abs(rate_b - rate_a)
                if delta >= min_change_ratio:
                    bit_changes.append({
                        "can_id": cid,
                        "byte": b_idx,
                        "bit": bit,
                        "bix_msb0": b_idx * 8 + (7 - bit),
                        "rate_a": round(rate_a, 3),
                        "rate_b": round(rate_b, 3),
                        "score": round(delta, 3),
                    })

        # Byte-level diff (skipping fully masked bytes)
        for b_idx in range(dlc):
            if masked_bits[b_idx] == 0xFF:
                continue
            unmask = (~masked_bits[b_idx]) & 0xFF
            va = [p[b_idx] & unmask for p in pa]
            vb = [p[b_idx] & unmask for p in pb]
            mean_a = sum(va) / len(va)
            mean_b = sum(vb) / len(vb)
            if mean_a == mean_b and set(va) == set(vb):
                continue
            span = max(max(va), max(vb)) - min(min(va), min(vb))
            sep = abs(mean_b - mean_a) / span if span > 0 else 0.0
            if sep >= min_change_ratio or (len(set(va)) == 1 and len(set(vb)) == 1 and va[0] != vb[0]):
                byte_changes.append({
                    "can_id": cid,
                    "byte": b_idx,
                    "mask": f"0x{unmask:02X}",
                    "min_a": min(va),
                    "max_a": max(va),
                    "mean_a": round(mean_a, 2),
                    "min_b": min(vb),
                    "max_b": max(vb),
                    "mean_b": round(mean_b, 2),
                    "delta_mean": round(mean_b - mean_a, 2),
                    "score": round(sep, 3),
                })

        # 16-bit big-endian word diff (for unmasked adjacent byte pairs)
        for b_idx in range(dlc - 1):
            if masked_bits[b_idx] != 0 or masked_bits[b_idx + 1] != 0:
                continue
            wa = [(p[b_idx] << 8) | p[b_idx + 1] for p in pa]
            wb = [(p[b_idx] << 8) | p[b_idx + 1] for p in pb]
            mean_a = sum(wa) / len(wa)
            mean_b = sum(wb) / len(wb)
            span = max(max(wa), max(wb)) - min(min(wa), min(wb))
            if span <= 0 or math.isclose(mean_a, mean_b):
                continue
            sep = abs(mean_b - mean_a) / span
            if sep >= min_change_ratio:
                word_changes.append({
                    "can_id": cid,
                    "byte_start": b_idx,
                    "endian": "big",
                    "min_a": min(wa),
                    "max_a": max(wa),
                    "mean_a": round(mean_a, 2),
                    "min_b": min(wb),
                    "max_b": max(wb),
                    "mean_b": round(mean_b, 2),
                    "delta_mean": round(mean_b - mean_a, 2),
                    "score": round(sep, 3),
                })

    bit_changes.sort(key=lambda x: (-x["score"], x["can_id"], x["byte"], x["bit"]))
    byte_changes.sort(key=lambda x: (-x["score"], -abs(x["delta_mean"]), x["can_id"], x["byte"]))
    word_changes.sort(key=lambda x: (-x["score"], -abs(x["delta_mean"]), x["can_id"], x["byte_start"]))

    return {
        "ok": True,
        "can_ids_seen": len(frames_by_id),
        "duration_s": round(max_ts - min_ts, 3),
        "window_a": {"start": window_a[0], "end": window_a[1]},
        "window_b": {"start": window_b[0], "end": window_b[1]},
        "window_counts": window_counts,
        "integrity": integrity_map,
        "top_bit_changes": bit_changes[:max_results],
        "top_byte_changes": byte_changes[:max_results],
        "top_word_changes": word_changes[:max_results],
    }


def diff_session_windows(
    studio_db,
    session_id,
    window_a,
    window_b,
    min_change_ratio=0.5,
    ignore_counters=True,
    ignore_checksums=True,
    max_raw_rows=100000,
    max_results=50,
):
    """Load passive CAN rows from a stored SQLite session and run `diff_can_windows`."""
    sess = studio_db.get_session(session_id)
    if not sess:
        raise ValueError(f"Session #{session_id} not found")

    all_rows = []
    offset = 0
    chunk = 5000
    while len(all_rows) < max_raw_rows:
        batch = studio_db.get_session_raw_logs(
            session_id, limit=min(chunk, max_raw_rows - len(all_rows)), offset=offset
        )
        if not batch:
            break
        all_rows.extend(batch)
        if len(batch) < chunk:
            break
        offset += len(batch)

    res = diff_can_windows(
        all_rows,
        window_a=window_a,
        window_b=window_b,
        min_change_ratio=min_change_ratio,
        ignore_counters=ignore_counters,
        ignore_checksums=ignore_checksums,
        max_results=max_results,
    )
    res["session_id"] = session_id
    res["rows_scanned"] = len(all_rows)
    return res
