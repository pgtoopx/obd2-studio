"""Unit tests for Phase 2: Safe ISO 14229 UDS bidirectional engine and WiCAN status check."""

import io
import json
import threading
import time
import unittest
from unittest.mock import patch


class FakeEcuTransport:
    """Thread-safe fake ELM327/UDS responder for unit testing UdsSessionManager."""

    def __init__(self, handlers=None):
        self.handlers = handlers or {}
        self.commands = []
        self.lock = threading.Lock()
        self.pending_once = {}

    def __call__(self, cmd, timeout_ms=500):
        c_up = "".join(str(cmd).upper().split())
        with self.lock:
            self.commands.append(c_up)
            if self.pending_once.get(c_up, 0) > 0:
                self.pending_once[c_up] -= 1
                return "7E8 03 7F 31 78 00 00 00 00"
            if c_up in self.handlers:
                val = self.handlers[c_up]
                return val(c_up) if callable(val) else val
            if c_up == "1003":
                return "7E8 06 50 03 00 32 01 F4 00"
            if c_up == "1001":
                return "7E8 06 50 01 00 32 01 F4 00"
            if c_up == "3E80":
                return "NO DATA"
            return "NO DATA"


class TestUdsBuildersAndDecoders(unittest.TestCase):
    def test_builders_format_valid_uds_commands(self):
        from uds_bidirectional import (
            build_io_control_cmd,
            build_routine_control_cmd,
            build_security_access_key_cmd,
            build_security_access_seed_cmd,
            build_write_did_cmd,
        )

        self.assertEqual(build_io_control_cmd("D101", "return_control"), "2FD10100")
        self.assertEqual(build_io_control_cmd("0xD101", "short_term_adjust", [0x01, 0xFF]), "2FD1010301FF")
        self.assertEqual(build_routine_control_cmd("0301", "start", "01 02"), "310103010102")
        self.assertEqual(build_routine_control_cmd("0301", "results"), "31030301")
        self.assertEqual(build_write_did_cmd("F190", "414243"), "2EF190414243")
        self.assertEqual(build_security_access_seed_cmd(1), "2701")
        self.assertEqual(build_security_access_key_cmd(2, [0xAA, 0xBB]), "2702AABB")

        with self.assertRaises(ValueError):
            build_io_control_cmd("ZZ", "return_control")
        with self.assertRaises(ValueError):
            build_write_did_cmd("F190", [])

    def test_decoder_handles_positive_and_nrc_classification(self):
        from uds_bidirectional import decode_uds_control_response

        pos = decode_uds_control_response(0x2F, "7E8 05 6F D1 01 03 01 00 00", expected_id="D101")
        self.assertTrue(pos["ok"])
        self.assertEqual(pos["status"], "positive")
        self.assertEqual(pos["control_param"], "03")
        self.assertEqual(pos["data_hex"], "01")

        sec = decode_uds_control_response(0x31, "7E8 03 7F 31 33 00 00 00 00")
        self.assertFalse(sec["ok"])
        self.assertEqual(sec["status"], "security_required")
        self.assertEqual(sec["nrc"], "33")

        pend = decode_uds_control_response(0x31, "7E8 03 7F 31 78 00 00 00 00")
        self.assertFalse(pend["ok"])
        self.assertEqual(pend["status"], "response_pending")


class TestSafetyInterlocks(unittest.TestCase):
    def test_rejects_invalid_atrv_and_blocks_unsafe_conditions(self):
        from uds_bidirectional import evaluate_safety_interlocks

        # WiCAN without 12V divider reports ATRV ~3.1V -> MUST NOT cause fake low-battery block
        # when real 0142 is valid (12.4V)
        res_ok = evaluate_safety_interlocks(
            {"require_koeo": True, "require_speed_zero": True, "min_battery_v": 11.8},
            {"rpm": 0, "speed_kmh": 0, "atrv_v": 3.1, "battery_v": 12.4},
        )
        self.assertTrue(res_ok["allowed"])
        self.assertEqual(res_ok["evaluated"]["battery_source"], "0142/can")

        # When ONLY invalid ATRV (3.1V) is available, warn instead of claiming 3.1V battery
        res_warn = evaluate_safety_interlocks(
            {"min_battery_v": 11.8},
            {"atrv_v": 3.1},
        )
        self.assertTrue(res_warn["allowed"])
        self.assertTrue(any("ATRV" in w for w in res_warn["warnings"]))

        # Unsafe: engine running, vehicle moving, real low voltage, brake not pressed
        res_bad = evaluate_safety_interlocks(
            {"require_koeo": True, "require_speed_zero": True, "min_battery_v": 11.8, "require_brake": True},
            {"rpm": 850, "speed_kmh": 12, "battery_v": 11.2, "brake_pressed": False},
        )
        self.assertFalse(res_bad["allowed"])
        self.assertEqual(len(res_bad["blockers"]), 4)


class TestUdsSessionManagerAndProbe(unittest.TestCase):
    def test_io_control_tracks_active_and_returns_control_on_close(self):
        from uds_bidirectional import UdsSessionManager

        ecu = FakeEcuTransport({
            "2FD1010301": "7E8 05 6F D1 01 03 01 00 00",
            "2FD10100": "7E8 04 6F D1 01 00 00 00 00",
        })
        mgr = UdsSessionManager(ecu, keepalive_interval_s=0.08)
        opened = mgr.open_session("03", start_keepalive=True)
        self.assertTrue(opened["ok"])
        self.assertTrue(mgr.session_active)

        res = mgr.io_control("D101", "short_term_adjust", option_bytes=[0x01])
        self.assertTrue(res["ok"])
        self.assertIn("D101", mgr.active_io_controls)

        time.sleep(0.18)  # allow keepalive tick
        closed = mgr.close_session()
        self.assertTrue(closed["ok"])
        self.assertFalse(mgr.session_active)
        self.assertEqual(len(mgr.active_io_controls), 0)
        # Verify 2F D101 00 ran before 10 01, and 3E80 ran while open
        self.assertIn("3E80", ecu.commands)
        idx_ret = ecu.commands.index("2FD10100")
        idx_def = ecu.commands.index("1001")
        self.assertLess(idx_ret, idx_def)

    def test_write_did_backs_up_before_write_and_restores(self):
        from uds_bidirectional import UdsSessionManager

        ecu = FakeEcuTransport({
            "22F190": "7E8 05 62 F1 90 AA BB 00 00",
            "2EF190CCDD": "7E8 03 6E F1 90 00 00 00 00",
            "2EF190AABB": "7E8 03 6E F1 90 00 00 00 00",
        })
        mgr = UdsSessionManager(ecu)
        res = mgr.write_did("F190", [0xCC, 0xDD], backup=True)
        self.assertTrue(res["ok"])
        self.assertEqual(res["backup_hex"], "AABB")
        self.assertEqual(ecu.commands[0], "22F190")
        self.assertEqual(ecu.commands[1], "2EF190CCDD")

        restored = mgr.restore_did("F190")
        self.assertTrue(restored["ok"])
        self.assertEqual(ecu.commands[-1], "2EF190AABB")

    def test_routine_control_retries_nrc_78_bounded(self):
        from uds_bidirectional import UdsSessionManager

        ecu = FakeEcuTransport({
            "31010301": "7E8 04 71 01 03 01 00 00 00",
        })
        ecu.pending_once["31010301"] = 2
        mgr = UdsSessionManager(ecu, pending_retry_delay_s=0.01)
        res = mgr.routine_control("0301", "start")
        self.assertTrue(res["ok"])
        self.assertEqual(res["pending_retries"], 2)

    def test_probe_capabilities_is_strictly_non_destructive(self):
        from uds_bidirectional import probe_uds_capabilities

        ecu = FakeEcuTransport({
            "31030100": "7E8 03 7F 31 33 00 00 00 00",  # security_required -> exists!
            "31030101": "7E8 03 7F 31 31 00 00 00 00",  # out_of_range
            "2FD10100": "7E8 03 7F 2F 22 00 00 00 00",  # conditions_not_correct -> exists!
            "2FD10200": "7E8 03 7F 2F 11 00 00 00 00",  # service not supported
        })
        r_probe = probe_uds_capabilities(ecu, kind="routine", ids=["0100", "0101"])
        self.assertTrue(r_probe["ok"])
        self.assertEqual(r_probe["results"][0]["status"], "security_required")
        self.assertTrue(r_probe["results"][0]["likely_supported"])
        self.assertFalse(r_probe["results"][1]["likely_supported"])

        io_probe = probe_uds_capabilities(ecu, kind="io_control", ids=["D101", "D102"])
        self.assertTrue(io_probe["ok"])
        self.assertTrue(io_probe["results"][0]["likely_supported"])
        self.assertFalse(io_probe["results"][1]["likely_supported"])

        # Hard invariant: NEVER send 2F .. 03 (ShortTermAdjust) or 31 01 (StartRoutine)
        for cmd in ecu.commands:
            self.assertFalse(cmd.startswith("3101"), f"Destructive routine start sent: {cmd}")
            self.assertFalse(cmd.startswith("2F") and len(cmd) >= 8 and cmd[6:8] == "03", f"Destructive IO adjust sent: {cmd}")

    def test_check_wican_status_parses_and_handles_offline(self):
        from uds_bidirectional import check_wican_status

        payload = json.dumps({
            "protocol": "elm327",
            "can_mode": "listen_only",
            "ecu_protocol": "6",
        }).encode("utf-8")

        class _Resp(io.BytesIO):
            status = 200
            def __enter__(self): return self
            def __exit__(self, *a): return False

        with patch("urllib.request.OpenerDirector.open", return_value=_Resp(payload)):
            st = check_wican_status("http://192.168.80.1")
        self.assertTrue(st["reachable"])
        self.assertFalse(st["ready_for_active_tx"])
        self.assertTrue(any("listen_only" in w for w in st["warnings"]))

        with patch("urllib.request.OpenerDirector.open", side_effect=OSError("unreachable")):
            off = check_wican_status("http://192.168.80.1")
        self.assertFalse(off["reachable"])
        self.assertFalse(off["ready_for_active_tx"])

        # SSRF guard: public hosts and cloud link-local metadata must be rejected without network I/O
        with patch("urllib.request.OpenerDirector.open", side_effect=AssertionError("must not open disallowed host")):
            meta = check_wican_status("http://169.254.169.254")
            mapped_meta = check_wican_status("http://[::ffff:169.254.169.254]")
            pub = check_wican_status("http://93.184.216.34")
            with patch("socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 0))]):
                rebound_pub = check_wican_status("http://wican.local")
            with patch("socket.getaddrinfo", return_value=[(2, 1, 6, "", ("169.254.169.254", 0))]):
                rebound_meta = check_wican_status("http://wican.local")
            with patch.dict("os.environ", {"OBD_DISABLE_WICAN_STATUS": "1"}):
                disabled = check_wican_status("http://192.168.80.1")
        self.assertFalse(meta["reachable"])
        self.assertIn("not allowed", meta["error"])
        self.assertFalse(mapped_meta["reachable"])
        self.assertIn("not allowed", mapped_meta["error"])
        self.assertFalse(pub["reachable"])
        self.assertIn("not allowed", pub["error"])
        self.assertFalse(rebound_pub["reachable"])
        self.assertIn("not allowed", rebound_pub["error"])
        self.assertFalse(rebound_meta["reachable"])
        self.assertIn("not allowed", rebound_meta["error"])
        self.assertFalse(disabled["reachable"])
        self.assertIn("disabled", disabled["error"])

    def test_probe_rejects_string_ids_and_oversized_list(self):
        from uds_bidirectional import probe_uds_capabilities

        ecu = FakeEcuTransport()
        with self.assertRaises(ValueError):
            probe_uds_capabilities(ecu, kind="routine", ids="0100")
        with self.assertRaises(ValueError):
            probe_uds_capabilities(ecu, kind="routine", ids=[f"{i:04X}" for i in range(300)])

    def test_write_did_validates_payload_before_backup_read(self):
        from uds_bidirectional import UdsSessionManager

        ecu = FakeEcuTransport()
        mgr = UdsSessionManager(ecu)
        with self.assertRaises(ValueError):
            mgr.write_did("F190", [], backup=True)
        self.assertEqual(ecu.commands, [])

    def test_reopen_session_uses_isolated_stop_event_per_thread(self):
        from uds_bidirectional import UdsSessionManager

        ecu = FakeEcuTransport()
        mgr = UdsSessionManager(ecu, keepalive_interval_s=0.05)
        self.assertTrue(mgr.open_session("03", start_keepalive=True)["ok"])
        ev1 = mgr._stop_event
        t1 = mgr._keepalive_thread
        self.assertIsNotNone(ev1)
        self.assertTrue(mgr.open_session("03", start_keepalive=True)["ok"])
        ev2 = mgr._stop_event
        self.assertTrue(ev1.is_set())
        self.assertIsNot(ev1, ev2)
        self.assertFalse(ev2.is_set())
        t1.join(timeout=1.0)
        self.assertFalse(t1.is_alive())
        mgr.close_session()


if __name__ == "__main__":
    unittest.main()
