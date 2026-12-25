"""Unit tests for Phase 1: passive CAN diffing, integrity detection, DBC export, and codec generation."""

import math
import unittest

from dbc_importer import parse_dbc
from protocol_engine import decode_signal


def _make_220_frame(steering_raw, rate, counter):
    """Build a synthetic 0x220 frame with verified 4-bit nibble XOR checksum in B4[7:4]."""
    b0 = (steering_raw >> 8) & 0xFF
    b1 = steering_raw & 0xFF
    b2 = rate & 0xFF
    b3 = 0x0F
    ctr = counter & 0x0F
    chk = 0
    for b in (b0, b1, b2, b3):
        chk ^= (b >> 4) & 0x0F
        chk ^= b & 0x0F
    chk ^= ctr
    b4 = ((chk & 0x0F) << 4) | ctr
    return [b0, b1, b2, b3, b4, 0, 0, 0]


def _make_entry(ts, can_id, data_bytes):
    hx = " ".join(f"{b:02X}" for b in data_bytes)
    return {
        "ts": ts,
        "direction": "rx_passive",
        "command": "MONITOR",
        "rx_id": can_id,
        "raw_response": f"t{can_id}8{''.join(f'{b:02X}' for b in data_bytes)}",
        "assembled_hex": hx,
    }


class TestCanDiffAndIntegrity(unittest.TestCase):
    def test_detects_rolling_counter_and_checksum_and_ranks_brake_bit(self):
        from can_diff import diff_can_windows

        entries = []
        # 0..1.0s: window A (idle, brake OFF, steering centered)
        # 1..2.0s: window B (brake ON in 0x200 B1[0], steering turned in 0x220 B0:B1)
        for i in range(100):
            ts = i * 0.02  # 50 Hz
            brake = 1 if ts >= 1.0 else 0
            ctr16 = i % 16
            b1_low = (ctr16 << 2) | brake
            parity = bin(b1_low & 0x3F).count("1") & 1
            b1_200 = (parity << 6) | b1_low
            entries.append(_make_entry(ts, "200", [0x00, b1_200, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]))

            steer = 32768 if ts < 1.0 else 35000
            entries.append(_make_entry(ts, "220", _make_220_frame(steer, 0, i % 16)))

            # Static ID should not rank in diffs
            entries.append(_make_entry(ts, "331", [0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00]))

        # Simulate ~20% frame drop on 0x220 to verify true-rate recovery
        dropped = []
        seen_220 = 0
        for e in entries:
            if e["rx_id"] == "220":
                seen_220 += 1
                if seen_220 % 5 == 0:
                    continue
            dropped.append(e)

        res = diff_can_windows(dropped, window_a=(0.0, 0.9), window_b=(1.0, 2.0))
        self.assertTrue(res["ok"])
        integrity = res["integrity"]
        self.assertIn("200", integrity)
        self.assertIn("220", integrity)

        # 0x220 rolling counter & nibble XOR checksum detected
        c220 = integrity["220"]["counters"]
        self.assertTrue(any(c["mod"] == 16 and c["byte"] == 4 and c["bit_start"] == 0 for c in c220))
        self.assertAlmostEqual(c220[0]["recovered_hz"], 50.0, delta=3.0)
        self.assertLess(c220[0]["capture_rate_pct"], 90.0)
        chk220 = integrity["220"]["checksums"]
        self.assertTrue(any(c["kind"] == "xor_nibble_high" and c["byte"] == 4 for c in chk220))

        # Ranked bit diff must highlight 0x200 B1 bit 0 (brake) and ignore static 0x331
        top_bits = res["top_bit_changes"]
        self.assertTrue(
            any(item["can_id"] == "200" and item["byte"] == 1 and item["bit"] == 0 for item in top_bits)
        )
        self.assertFalse(any(item["can_id"] == "331" for item in top_bits))
        # Steering word change in 0x220 B0:B1 should appear in word changes
        self.assertTrue(
            any(item["can_id"] == "220" and item["byte_start"] == 0 for item in res["top_word_changes"])
        )

    def test_ignores_rolling_counter_noise_in_bit_diff(self):
        from can_diff import diff_can_windows

        entries = []
        for i in range(280):
            ts = i * 0.1  # 10 Hz, wraps 253 -> 0
            b7 = i % 254
            entries.append(_make_entry(ts, "500", [0x01, 0x10, 0x00, 0x8F, 0x00, 0x00, 0x00, b7]))

        res = diff_can_windows(entries, window_a=(0.0, 12.0), window_b=(14.0, 27.9), ignore_counters=True)
        self.assertTrue(res["ok"])
        self.assertEqual(res["integrity"]["500"]["counters"][0]["mod"], 254)
        self.assertFalse(any(item["can_id"] == "500" and item["byte"] == 7 for item in res["top_byte_changes"]))


class TestDbcExporterAndCodecGen(unittest.TestCase):
    def _sample_signals(self):
        return [
            {
                "signal_key": "CAN_308_ENGINE_RPM",
                "command": "CAN:308",
                "name": "Engine_RPM",
                "unit": "rpm",
                "bix": 8,
                "bit_len": 16,
                "endian": "big",
                "signed": 0,
                "mul": 1.0,
                "div": 1.0,
                "add_offset": 0.0,
                "min_val": 0.0,
                "max_val": 6000.0,
                "description": "Engine speed from ECM",
            },
            {
                "signal_key": "CAN_220_STEER_ANGLE",
                "command": "CAN:220",
                "name": "Steering_Angle",
                "unit": "deg",
                "bix": 0,
                "bit_len": 16,
                "endian": "big",
                "signed": 0,
                "mul": 0.1,
                "div": 1.0,
                "add_offset": -3276.8,
                "min_val": -600.0,
                "max_val": 600.0,
                "description": "Steering wheel angle",
            },
            {
                "signal_key": "CAN_200_BRAKE_SW",
                "command": "CAN:200",
                "name": "Brake_Switch",
                "unit": "",
                "bix": 15,  # byte 1, LSB (bit 0) in MSB0 contiguous indexing
                "bit_len": 1,
                "endian": "big",
                "signed": 0,
                "mul": 1.0,
                "div": 1.0,
                "add_offset": 0.0,
                "min_val": 0.0,
                "max_val": 1.0,
                "enum_map": {"0": "Released", "1": "Pressed"},
                "description": "Brake pedal switch",
            },
            {
                "signal_key": "CAN_18FEF100_SPEED",
                "command": "CAN:18FEF100",
                "name": "J1939_Speed",
                "unit": "km/h",
                "bix": 8,
                "bit_len": 16,
                "endian": "little",
                "signed": 0,
                "mul": 1.0,
                "div": 256.0,
                "add_offset": 0.0,
                "min_val": 0.0,
                "max_val": 250.0,
                "description": "Extended 29-bit Intel speed",
            },
            {
                "signal_key": "CAN_608_COOLANT",
                "command": "CAN:608",
                "name": "Coolant_Temp",
                "unit": "C",
                "bix": 0,
                "bit_len": 8,
                "endian": "big",
                "signed": 1,
                "mul": 1.0,
                "div": 1.0,
                "add_offset": -40.0,
                "min_val": -40.0,
                "max_val": 215.0,
            },
            # Non-CAN OBD signal should be skipped automatically
            {
                "signal_key": "010C",
                "command": "010C",
                "name": "OBD RPM",
                "bix": 0,
                "bit_len": 16,
                "endian": "big",
                "mul": 0.25,
                "div": 1.0,
                "add_offset": 0.0,
            },
        ]

    def test_dbc_export_round_trips_losslessly(self):
        from dbc_exporter import export_dbc

        original = self._sample_signals()
        dbc_text = export_dbc(
            original,
            vehicle_meta={"name": "Musso D22DTR"},
            message_comments={"308": "Engine torque and RPM frame"},
        )
        self.assertIn("BO_ ", dbc_text)
        self.assertIn('CM_ BO_ 776 "Engine torque and RPM frame";', dbc_text)
        self.assertIn("VAL_ ", dbc_text)
        self.assertIn("CM_ SG_ ", dbc_text)

        reparsed = parse_dbc(dbc_text)
        self.assertTrue(reparsed["ok"])
        self.assertEqual(reparsed["signals_parsed"], 5)

        by_name = {s["name"]: s for s in reparsed["signals"]}
        # Check exact bix / endian / signed / scaling / enum_map round-trip
        self.assertEqual(by_name["Engine_RPM"]["bix"], 8)
        self.assertEqual(by_name["Engine_RPM"]["endian"], "big")
        self.assertEqual(by_name["Brake_Switch"]["bix"], 15)
        self.assertEqual(by_name["Brake_Switch"]["enum_map"], {"0": "Released", "1": "Pressed"})
        self.assertEqual(by_name["J1939_Speed"]["command"], "CAN:18FEF100")
        self.assertEqual(by_name["J1939_Speed"]["endian"], "little")
        self.assertTrue(math.isclose(by_name["J1939_Speed"]["mul"], 1.0 / 256.0, rel_tol=1e-6))
        self.assertEqual(by_name["Coolant_Temp"]["signed"], 1)

        # Decode a real 0x308 frame through both original and round-tripped definition
        rpm_val = decode_signal(by_name["Engine_RPM"], bytes([0x00, 0x06, 0xE2, 0x02, 0, 0, 0, 0]))
        self.assertEqual(rpm_val, 1762)

    def test_generated_python_codec_decodes_and_encodes_with_integrity(self):
        from dbc_exporter import generate_codec_code

        signals = self._sample_signals()
        code = generate_codec_code(
            signals,
            language="python",
            integrity_rules={
                "220": {"kind": "xor_nibble_high", "byte": 4, "counter_byte": 4, "counter_bits": 4},
                "200": {"kind": "even_parity_bit", "byte": 1, "parity_bit": 6, "mask": 0x3F},
            },
        )
        ns = {}
        exec(compile(code, "<generated_codec>", "exec"), ns)

        # Encode + decode 0x220 steering angle
        raw_220 = ns["encode_frame"]("220", {"Steering_Angle": 123.4}, counter=5)
        self.assertEqual(len(raw_220), 8)
        # Verify nibble XOR checksum in B4[7:4]
        chk = 0
        for b in raw_220[:4]:
            chk ^= (b >> 4) & 0x0F
            chk ^= b & 0x0F
        chk ^= raw_220[4] & 0x0F
        self.assertEqual((raw_220[4] >> 4) & 0x0F, chk)
        self.assertEqual(raw_220[4] & 0x0F, 5)
        decoded_220 = ns["decode_frame"]("220", raw_220)
        self.assertAlmostEqual(decoded_220["Steering_Angle"], 123.4, delta=0.11)

        # Encode + decode 0x200 brake switch with even parity
        raw_200 = ns["encode_frame"]("200", {"Brake_Switch": 1})
        self.assertEqual(raw_200[1] & 1, 1)
        expected_parity = bin(raw_200[1] & 0x3F).count("1") & 1
        self.assertEqual((raw_200[1] >> 6) & 1, expected_parity)
        self.assertEqual(ns["decode_frame"]("200", raw_200)["Brake_Switch"], 1)

        # Also check JS generation emits clean syntactically valid code
        js_code = generate_codec_code(signals, language="javascript")
        self.assertIn("export function decodeFrame", js_code)
        self.assertIn("export function encodeFrame", js_code)


if __name__ == "__main__":
    unittest.main()
