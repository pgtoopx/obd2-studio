"""
Unit and integration tests for mcp_server.py (MCP JSON-RPC 2.0 local, stdio, and remote HTTP proxy).
"""

import io
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from db import StudioDB
from mcp_server import OBDMcpServer, run_stdio_loop
from obd_bridge import OBDBridge
from vehicle_catalog import OfflineVehicleCatalog


class TestMcpServer(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "test_mcp.db")
        self.catalog_path = os.path.join(self.tmp.name, "catalog.json")
        self.ref_db_path = os.path.join(self.tmp.name, "ref.sqlite")
        self.db = StudioDB(db_path=self.db_path)
        self.db.seed_defaults(custom_views_path=os.path.join(self.tmp.name, "no_views.json"))
        self.bridge = OBDBridge(db=self.db)
        self.ref_catalog = OfflineVehicleCatalog(db_path=self.ref_db_path)
        self.mcp = OBDMcpServer(
            db=self.db,
            bridge=self.bridge,
            app_logger=self.bridge.app_logger,
            catalog_path=self.catalog_path,
            reference_catalog=self.ref_catalog,
        )

    def tearDown(self):
        self.bridge.disconnect()
        self.tmp.cleanup()

    def _call_tool(self, name, arguments=None):
        resp = self.mcp.handle_jsonrpc({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments or {}},
        })
        self.assertIn("result", resp)
        result = resp["result"]
        text = result["content"][0]["text"]
        return result, json.loads(text)

    def test_mcp_initialize_tools_resources_prompts_and_stdio(self):
        init_resp = self.mcp.handle_jsonrpc({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"protocolVersion": "2025-03-26", "clientInfo": {"name": "test"}},
        })
        self.assertEqual(init_resp["result"]["protocolVersion"], "2025-03-26")
        self.assertEqual(init_resp["result"]["serverInfo"]["name"], "obd2-studio")

        # Notifications must return None (no response emitted)
        notif = self.mcp.handle_jsonrpc({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.assertIsNone(notif)

        tools_resp = self.mcp.handle_jsonrpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        tool_names = {t["name"] for t in tools_resp["result"]["tools"]}
        expected = {
            "analyze_raw", "analyze_session", "decode_raw_frames", "test_signal_decode",
            "get_status", "connect_obd", "disconnect_obd", "send_raw_command", "send_raw_batch",
            "list_pids", "set_watch_pids", "get_telemetry", "scan_all_pids", "read_dtcs", "clear_dtcs",
            "scanner_readiness", "scanner_discover_ecus", "scanner_auto_detect", "scanner_exec",
            "scanner_ident_sheet", "scanner_module_dtcs", "scanner_clear_module_dtcs", "scanner_did_sweep",
            "list_vehicles", "get_vehicle", "select_vehicle", "manage_vehicle", "manage_vehicle_item",
            "import_obdb_signalset", "autofill_vin", "search_reference_catalog", "manage_views",
            "manage_sessions", "manage_app_logs", "manage_connections", "manage_csv_log",
        }
        self.assertTrue(expected.issubset(tool_names), f"Missing tools: {expected - tool_names}")

        # Resources & Prompts
        res_list = self.mcp.handle_jsonrpc({"jsonrpc": "2.0", "id": 3, "method": "resources/list"})
        uris = {r["uri"] for r in res_list["result"]["resources"]}
        self.assertIn("obd2://status", uris)
        self.assertIn("obd2://vehicles", uris)

        read_status = self.mcp.handle_jsonrpc({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "resources/read",
            "params": {"uri": "obd2://status"},
        })
        status_json = json.loads(read_status["result"]["contents"][0]["text"])
        self.assertIn("obd", status_json)

        prompts_list = self.mcp.handle_jsonrpc({"jsonrpc": "2.0", "id": 5, "method": "prompts/list"})
        prompt_names = {p["name"] for p in prompts_list["result"]["prompts"]}
        self.assertIn("analyze_raw_log", prompt_names)

        prompt_get = self.mcp.handle_jsonrpc({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "prompts/get",
            "params": {"name": "analyze_raw_log", "arguments": {"raw_content": ">010C\n41 0C 0F A0"}},
        })
        self.assertTrue(prompt_get["result"]["messages"])

        # Stdio loop round-trip
        stdin = io.StringIO(
            json.dumps({"jsonrpc": "2.0", "id": 10, "method": "ping"}) + "\n"
            + json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n"
        )
        stdout = io.StringIO()
        run_stdio_loop(self.mcp, stdin=stdin, stdout=stdout)
        lines = [ln for ln in stdout.getvalue().splitlines() if ln.strip()]
        self.assertEqual(len(lines), 1)
        self.assertEqual(json.loads(lines[0])["id"], 10)

    def test_mcp_raw_analysis_and_live_demo_scanner_flow(self):
        # 1. Offline raw analysis
        res_meta, body = self._call_tool("analyze_raw", {
            "content": ">010C\n7E8 04 41 0C 1F 40\n>0105\n7E8 03 41 05 9B",
            "persist_session": True,
        })
        self.assertFalse(res_meta.get("isError", False))
        self.assertEqual(body["signals"]["010C"]["last"], 2000)
        sid = body["persisted_session"]["session_id"]

        # 2. Analyze persisted session
        _, sess_analysis = self._call_tool("analyze_session", {"session_id": sid})
        self.assertEqual(sess_analysis["signals"]["0105"]["last"], 115)

        # 3. Connect demo mode, run raw/batch, scanner, dtcs, telemetry
        _, conn_res = self._call_tool("connect_obd", {"mode": "demo", "vehicle_slug": "ssangyong_musso_2022_d22dtr"})
        self.assertTrue(conn_res["ok"])

        _, raw_res = self._call_tool("send_raw_command", {"cmd": "010C"})
        self.assertTrue(raw_res["ok"])

        _, batch_res = self._call_tool("send_raw_batch", {"cmds": ["0105", "010C"], "watch_ids": ["0105", "010C"]})
        self.assertTrue(batch_res["ok"])

        _, dtc_res = self._call_tool("read_dtcs")
        self.assertTrue(dtc_res["ok"])
        self.assertEqual(dtc_res["confirmed"][0]["code"], "P0299")

        _, disc_res = self._call_tool("scanner_discover_ecus", {"scan_mode": "powertrain_11bit"})
        self.assertTrue(disc_res["ok"])

        _, ident_res = self._call_tool("scanner_ident_sheet", {"module_code": "ECM"})
        self.assertTrue(ident_res["ok"])

        _, mod_dtc_res = self._call_tool("scanner_module_dtcs", {"module_code": "ECM"})
        self.assertTrue(mod_dtc_res["ok"])

        _, sweep_res = self._call_tool("scanner_did_sweep", {"module_code": "ECM", "start_did": "F180", "end_did": "F182"})
        self.assertTrue(sweep_res["ok"])

        _, clr_res = self._call_tool("clear_dtcs")
        self.assertTrue(clr_res["ok"])

        _, disc_off = self._call_tool("disconnect_obd")
        self.assertTrue(disc_off["ok"])

    def test_mcp_vehicle_session_connection_crud_and_error_handling(self):
        # Create, update, clone, manage item, delete vehicle
        _, created = self._call_tool("manage_vehicle", {
            "action": "create",
            "data": {"slug": "mcp_test_car", "name": "MCP Test Car", "extends_slug": "generic_obd2"},
        })
        self.assertTrue(created["ok"])

        _, sig_add = self._call_tool("manage_vehicle_item", {
            "vehicle_slug": "mcp_test_car",
            "kind": "signal",
            "action": "create",
            "data": {
                "signal_key": "CUSTOM_TMP",
                "name": "Custom Temp",
                "command": "221234",
                "response_prefix": "621234",
                "bix": 0,
                "bit_len": 8,
                "add_offset": -40,
                "unit": "°C",
            },
        })
        self.assertTrue(sig_add["ok"])

        _, test_dec = self._call_tool("test_signal_decode", {
            "vehicle_slug": "mcp_test_car",
            "signal_key": "CUSTOM_TMP",
            "raw": "7E8 04 62 12 34 82",
        })
        self.assertTrue(test_dec["ok"])
        self.assertEqual(test_dec["value"], 90)

        # Connections CRUD
        _, conn_add = self._call_tool("manage_connections", {
            "action": "create",
            "data": {"name": "Bench WiFi", "transport": "wifi_tcp", "host": "192.168.0.10", "port": 35000},
        })
        self.assertTrue(conn_add["ok"])
        cid = conn_add["connection"]["id"]

        _, conn_del = self._call_tool("manage_connections", {"action": "delete", "connection_id": cid})
        self.assertTrue(conn_del["ok"])

        # Unknown tool returns JSON-RPC error or isError
        err_resp = self.mcp.handle_jsonrpc({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "tools/call",
            "params": {"name": "nonexistent_tool", "arguments": {}},
        })
        self.assertIn("error", err_resp)

    def test_mcp_sessions_app_logs_views_and_public_ip_guard(self):
        # Public IP blocked by validate_connect_target
        meta, blocked = self._call_tool("connect_obd", {"mode": "live", "ip": "8.8.8.8"})
        self.assertTrue(meta["isError"])
        self.assertFalse(blocked["ok"])

        # Import JSONL session, append/read app logs, export CSV/JSONL, replay
        _, imp = self._call_tool("manage_sessions", {
            "action": "import_jsonl",
            "content": json.dumps({"command": "010C", "raw_response": "41 0C 0F A0"}),
            "filename": "mcp.jsonl",
        })
        sid = imp["session_id"]
        _, app_ins = self._call_tool("manage_app_logs", {
            "action": "append_session",
            "session_id": sid,
            "logs": [{"level": "info", "scope": "mcp", "event": "note", "message": "ok"}],
        })
        self.assertEqual(app_ins["inserted"], 1)

        _, live_logs = self._call_tool("manage_app_logs", {"action": "get_live", "limit": 20})
        self.assertTrue(live_logs["ok"])
        self.assertIsInstance(live_logs["logs"], list)

        _, exp = self._call_tool("manage_sessions", {"action": "export", "session_id": sid, "format": "jsonl"})
        self.assertIn("010C", exp["content"])

        _, rep = self._call_tool("manage_sessions", {"action": "replay", "session_id": sid})
        self.assertTrue(rep["ok"])
        self._call_tool("disconnect_obd")

        # Views get/save
        _, views_res = self._call_tool("manage_views", {"action": "get"})
        self.assertTrue(isinstance(views_res["views"], list))

        # Reference catalog makes
        _, makes = self._call_tool("search_reference_catalog", {"kind": "makes"})
        self.assertTrue(makes["ok"])

    def test_mcp_remote_proxy_forwards_bearer_token(self):
        received = {}

        class MockRemoteMcp(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_POST(self):
                received["auth"] = self.headers.get("Authorization")
                length = int(self.headers.get("Content-Length", "0"))
                req = json.loads(self.rfile.read(length).decode("utf-8"))
                resp = {"jsonrpc": "2.0", "id": req["id"], "result": {"proxied": True}}
                raw = json.dumps(resp).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), MockRemoteMcp)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            proxy = OBDMcpServer(remote_url=f"http://127.0.0.1:{srv.server_port}", api_token="secret-123")
            out = proxy.handle_jsonrpc({"jsonrpc": "2.0", "id": 7, "method": "ping"})
            self.assertEqual(received["auth"], "Bearer secret-123")
            self.assertEqual(out["result"]["proxied"], True)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_mcp_import_dbc_tool(self):
        dbc = (
            'BO_ 384 TCM_STATUS: 8 TCM\n'
            ' SG_ TransTemp : 7|8@0+ (1,-40) [-40|215] "C" Vector__XXX\n'
        )
        _, res = self._call_tool("import_dbc", {
            "vehicle_slug": "generic_obd2",
            "dbc_text": dbc,
        })
        self.assertTrue(res["ok"])
        self.assertEqual(res["signals_imported"], 1)
        _, listed = self._call_tool("manage_vehicle_item", {
            "vehicle_slug": "generic_obd2",
            "kind": "signal",
            "action": "update",
            "item_key": "CAN_180_TRANSTEMP",
            "data": {"unit": "degC"},
        })
        self.assertTrue(listed["ok"])
        self.assertEqual(listed["signal"]["command"], "CAN:180")

    def test_mcp_raw_commands_require_confirm_and_wifi_rejects_flag_ssid(self):
        self._call_tool("connect_obd", {"mode": "demo"})
        try:
            for cmd in ("04", "14 FF FF FF", "2E F1 90 01", "2F 01 00 03", "31 01 02 03", "1002", "t7DF802010C0000000000"):
                meta, res = self._call_tool("send_raw_command", {"cmd": cmd})
                self.assertTrue(meta["isError"], f"{cmd} must be blocked without confirm=true")
                self.assertFalse(res["ok"])
                self.assertTrue(res.get("blocked"))
            _, batch_blk = self._call_tool("send_raw_batch", {"cmds": ["010C", "04"]})
            self.assertFalse(batch_blk["ok"])
            self.assertTrue(batch_blk.get("blocked"))

            # Read-only commands continue to work without confirm
            _, ro = self._call_tool("send_raw_command", {"cmd": "010C"})
            self.assertTrue(ro["ok"])

            # Mutating command succeeds with explicit confirm=true
            _, ok_mut = self._call_tool("send_raw_command", {"cmd": "04", "confirm": True})
            self.assertTrue(ok_mut["ok"])
        finally:
            self._call_tool("disconnect_obd")

        # SSID starting with '-' must be rejected to prevent CLI option injection
        meta_wifi, _ = self._call_tool("connect_wifi", {"ssid": "--help"})
        self.assertTrue(meta_wifi["isError"])


if __name__ == "__main__":
    unittest.main()
