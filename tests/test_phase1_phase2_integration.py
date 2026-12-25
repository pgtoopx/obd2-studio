"""Integration tests for Phase 1 & Phase 2 across OBDBridge, HTTP server, and MCP."""

import json
import os
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from db import StudioDB
from mcp_server import OBDMcpServer
from obd_bridge import OBDBridge
from server import StudioHandler


class TestPhase1And2Integration(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "studio.db")
        self.catalog_path = os.path.join(self.tmp.name, "catalog.json")
        self.db = StudioDB(db_path=self.db_path)
        self.db.seed_defaults(custom_views_path=os.path.join(self.tmp.name, "no_views.json"))

        # Add a sample passive CAN signal to the default vehicle for export/codegen tests
        self.vehicle_slug = self.db.get_active_vehicle_slug()
        self.db.upsert_signal(
            self.vehicle_slug,
            {
                "signal_key": "CAN_308_ENGINE_RPM",
                "module_code": "CAN_MON",
                "command": "CAN:308",
                "name": "Engine_RPM",
                "unit": "rpm",
                "bix": 8,
                "bit_len": 16,
                "endian": "big",
                "mul": 1.0,
                "div": 1.0,
                "add_offset": 0.0,
                "min_val": 0.0,
                "max_val": 6000.0,
                "source": "dbc",
            },
        )
        self.bridge = OBDBridge(db=self.db)
        self.bridge.connect(mode="demo")
        self.mcp = OBDMcpServer(
            db=self.db,
            bridge=self.bridge,
            app_logger=self.bridge.app_logger,
            catalog_path=self.catalog_path,
        )

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
        self.httpd.studio_db = self.db
        self.httpd.studio_bridge = self.bridge
        self.httpd.app_logger = self.bridge.app_logger
        self.httpd.catalog_path = self.catalog_path
        self.httpd.mcp_server = self.mcp
        self.port = self.httpd.server_address[1]
        self.server_thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.server_thread.start()

    def tearDown(self):
        self.bridge.disconnect()
        self.httpd.shutdown()
        self.httpd.server_close()
        self.tmp.cleanup()

    def _http_json(self, method, path, body=None):
        url = f"http://127.0.0.1:{self.port}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        req = Request(url, data=data, headers=headers, method=method)
        try:
            with urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except HTTPError as err:
            return err.code, json.loads(err.read().decode("utf-8"))

    def _http_text(self, path):
        with urlopen(f"http://127.0.0.1:{self.port}{path}", timeout=5) as resp:
            return resp.status, resp.read().decode("utf-8")

    def _call_mcp(self, name, args=None):
        resp = self.mcp.handle_jsonrpc({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": name, "arguments": args or {}},
        })
        return resp["result"], json.loads(resp["result"]["content"][0]["text"])

    def test_phase1_http_and_mcp_diff_export_and_codec(self):
        # HTTP export DBC (raw file & json)
        st, dbc_text = self._http_text(f"/api/vehicles/{self.vehicle_slug}/export-dbc")
        self.assertEqual(st, 200)
        self.assertIn("BO_ 776 MSG_308", dbc_text)
        self.assertIn("SG_ Engine_RPM", dbc_text)

        st, js_codec = self._http_json(
            "POST", f"/api/vehicles/{self.vehicle_slug}/generate-codec", {"language": "javascript"}
        )
        self.assertEqual(st, 200)
        self.assertIn("export function decodeFrame", js_codec["code"])

        # HTTP POST /api/can/diff with inline synthetic entries
        entries = []
        for i in range(40):
            b0 = 0x00 if i < 20 else 0x01
            entries.append({
                "ts": i * 0.05,
                "direction": "rx_passive",
                "command": "MONITOR",
                "rx_id": "200",
                "raw_response": f"t2008{b0:02X}00000000000000",
                "assembled_hex": f"{b0:02X} 00 00 00 00 00 00 00",
            })
        st, diff_res = self._http_json(
            "POST",
            "/api/can/diff",
            {"entries": entries, "window_a": [0.0, 0.9], "window_b": [1.0, 2.0]},
        )
        self.assertEqual(st, 200)
        self.assertTrue(diff_res["ok"])
        self.assertTrue(any(b["can_id"] == "200" and b["byte"] == 0 and b["bit"] == 0 for b in diff_res["top_bit_changes"]))

        # MCP tools
        _, exp_mcp = self._call_mcp("export_dbc", {"vehicle_slug": self.vehicle_slug})
        self.assertIn("Engine_RPM", exp_mcp["dbc_text"])
        _, codec_mcp = self._call_mcp("generate_can_codec", {"vehicle_slug": self.vehicle_slug, "language": "python"})
        self.assertIn("def decode_frame", codec_mcp["code"])

    def test_phase2_http_interlocks_and_mcp_confirm_guard(self):
        # Status endpoint works in demo mode
        st, status_res = self._http_json("GET", "/api/uds/status")
        self.assertEqual(st, 200)
        self.assertTrue(status_res["ok"])
        self.assertTrue(status_res["connected"])

        # Seed running RPM telemetry -> safety interlock MUST return 409 Conflict
        with self.bridge.lock:
            self.bridge.latest["010C"] = {"value": 950.0, "unit": "rpm"}
        st, blocked = self._http_json(
            "POST",
            "/api/uds/io-control",
            {
                "did": "D101",
                "control_param": "short_term_adjust",
                "option_bytes": "01",
                "preconditions": {"require_koeo": True},
            },
        )
        self.assertEqual(st, 409)
        self.assertTrue(blocked["blocked"])

        # MCP refuses active 0x2F, 0x31 start, and 0x2E without strict boolean confirm=true
        _, m_io = self._call_mcp("uds_io_control", {"did": "D101", "control_param": "short_term_adjust"})
        self.assertFalse(m_io["ok"])
        self.assertIn("confirm=true", m_io["error"])
        _, m_io_str = self._call_mcp("uds_io_control", {"did": "D101", "control_param": "short_term_adjust", "confirm": "false"})
        self.assertFalse(m_io_str["ok"])
        _, m_rt = self._call_mcp("uds_routine_control", {"routine_id": "0301", "subfunction": "start", "confirm": 1})
        self.assertFalse(m_rt["ok"])
        _, m_wr = self._call_mcp("uds_write_did", {"did": "F190", "data_bytes": "4142", "confirm": "no"})
        self.assertFalse(m_wr["ok"])

        # HTTP input validation returns 400 (never 500)
        st, _ = self._http_json("POST", "/api/uds/session", {"action": "open", "session_type": "ZZ"})
        self.assertEqual(st, 400)
        st, _ = self._http_json("POST", "/api/uds/probe", {"kind": "routine", "ids": "0100"})
        self.assertEqual(st, 400)
        st, _ = self._http_json("POST", "/api/uds/io-control", {"did": "D101", "control_param": "short_term_adjust", "preconditions": "bad"})
        self.assertEqual(st, 400)
        st, _ = self._http_json("POST", "/api/can/diff", {"entries": [], "window_a": [None, 1], "window_b": [2, 3]})
        self.assertEqual(st, 400)

        # Probe endpoint works safely against demo bridge
        st, probe_res = self._http_json(
            "POST", "/api/uds/probe", {"kind": "routine", "ids": ["0100", "0101"]}
        )
        self.assertEqual(st, 200)
        self.assertTrue(probe_res["ok"])
        self.assertEqual(probe_res["probed_count"], 2)

        # B1: disconnect() cleans up UDS keepalive & stale state even when mode already flipped to disconnected
        st, _ = self._http_json("POST", "/api/uds/session", {"action": "open", "module_code": "ECM"})
        self.assertEqual(st, 200)
        self.bridge.mode = "disconnected"  # simulate unexpected socket drop
        self.bridge.disconnect()
        uds_after = self.bridge.get_uds_status()
        self.assertFalse(uds_after["session_active"])
        self.assertFalse(uds_after["keepalive_running"])


if __name__ == "__main__":
    unittest.main()
