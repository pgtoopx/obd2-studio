"""
Unit and integration tests for raw_analyzer.py (offline ELM327/JSONL/SQLite diagnostic analysis).
"""

import json
import os
import tempfile
import unittest

from db import StudioDB
from raw_analyzer import analyze_raw, analyze_session


SAMPLE_ELM_TEXT = """
>ATZ
ELM327 v1.5
>ATSP6
OK
>ATH1
OK
>ATRV
12.6V
>0902
7E8 10 14 49 02 01 4B 50 54
7E8 21 31 32 33 34 35 36 37
7E8 22 38 39 30 31 32 33 34
>0100
7E8 06 41 00 BE 3F A8 13
>0101
7E8 06 41 01 81 07 65 00
>010C
7E8 04 41 0C 1A F8
>0105
7E8 03 41 05 9B
>03
7E8 04 43 01 02 99
>020C00
7E8 05 42 0C 00 13 88
>0601
7E8 0B 46 01 01 0A 01 F4 00 64 03 E8
>0906
7E8 07 49 06 01 12 34 56 78
>0908
7E8 08 49 08 02 00 10 00 20
>ATSH 7E0
OK
>22F187
7E8 07 62 F1 87 36 37 31 35
>1902AF
7E8 07 59 02 FF 00 AF 00 09
>22DEAD
7E8 03 7F 22 31
>0199
NO DATA
""".strip()


class TestRawAnalyzer(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "test_raw_analyzer.db")
        self.db = StudioDB(db_path=self.db_path)
        self.db.seed_defaults(custom_views_path=os.path.join(self.tmp.name, "no_views.json"))

    def tearDown(self):
        self.tmp.cleanup()

    def test_analyze_plain_elm_text_decodes_all_layers(self):
        res = analyze_raw(SAMPLE_ELM_TEXT, db=self.db)

        self.assertTrue(res["ok"])
        self.assertEqual(res["input_format"], "elm_text")
        self.assertEqual(res["vehicle"]["vin"], "KPT12345678901234")
        self.assertEqual(res["vehicle"]["matched_profile"]["slug"], "ssangyong_musso_2022_d22dtr")

        # Battery voltage & engine signals
        signals = res["signals"]
        self.assertIn("010C", signals)
        self.assertEqual(signals["010C"]["last"], 1726)
        self.assertIn("0105", signals)
        # 0x9B = 155 -> 155 - 40 = 115 °C -> exceeds crit_high (110) in generic/musso!
        self.assertEqual(signals["0105"]["last"], 115)
        self.assertIn("ATRV", signals)
        self.assertEqual(signals["ATRV"]["last"], 12.6)

        # Threshold alerts detected
        alert_keys = {a["signal_key"] for a in res["alerts"]}
        self.assertIn("0105", alert_keys)

        # OBD DTCs & Freeze Frame
        self.assertIn("P0299", [d["code"] for d in res["dtcs"]["stored"]])
        self.assertEqual(res["freeze_frame"]["signals"].get("010C", {}).get("value"), 1250)

        # UDS DTCs
        uds_codes = [d["code"] for d in res["uds_dtcs"]]
        self.assertIn("P00AF", uds_codes)

        # I/M Readiness, Mode 06, Mode 09, Supported PIDs, Ident Sheet
        self.assertTrue(res["readiness"]["mil_on"])
        self.assertEqual(res["readiness"]["dtc_count"], 1)
        self.assertEqual(len(res["mode06_results"]), 1)
        self.assertEqual(res["mode09"]["cvns"], ["12345678"])
        self.assertEqual(len(res["mode09"]["ipt_counters"]), 2)
        self.assertIn("0101", res["supported_pids"])
        self.assertEqual(res["ident_sheets"]["7E8"]["F187"]["value"], "6715")

        # NRCs & Bus Errors
        self.assertEqual(len(res["negative_responses"]), 1)
        self.assertEqual(res["negative_responses"][0]["nrc"], "31")
        self.assertEqual(res["bus_errors"][0]["error"], "NO DATA")

        # Bounded entries by default
        self.assertEqual(res["entries"], [])
        self.assertGreater(res["summary"]["total_entries"], 10)
        self.assertTrue(res["findings"])

    def test_analyze_jsonl_and_app_logs_and_max_entries(self):
        lines = [
            json.dumps({
                "ts": 1700000001.0,
                "iso_time": "2026-01-01T00:00:01Z",
                "command": "010C",
                "raw_response": "7E8 04 41 0C 0F A0",
                "module_code": "ECM",
                "tx_id": "7E0",
                "rx_id": "7E8",
            }),
            json.dumps({
                "ts": 1700000002.0,
                "iso_time": "2026-01-01T00:00:02Z",
                "command": "221234",
                "raw_response": "7E8 03 7F 22 12",
                "module_code": "ECM",
                "tx_id": "7E0",
                "rx_id": "7E8",
            }),
            json.dumps({
                "ts": 1700000003.0,
                "level": "error",
                "layer": "android",
                "scope": "tcp",
                "event": "socket_timeout",
                "message": "Read timeout after 1500ms",
            }),
        ]
        res = analyze_raw("\n".join(lines), db=self.db, include_entries=True, max_entries=1)
        self.assertTrue(res["ok"])
        self.assertEqual(res["input_format"], "jsonl")
        self.assertEqual(res["signals"]["010C"]["last"], 1000)
        self.assertEqual(res["negative_responses"][0]["nrc"], "12")
        self.assertEqual(res["app_logs_summary"]["total"], 1)
        self.assertEqual(res["app_logs_summary"]["by_level"]["error"], 1)
        self.assertEqual(len(res["entries"]), 1)

    def test_analyze_existing_session_and_persist_decode(self):
        jsonl = "\n".join([
            json.dumps({"command": "010C", "raw_response": "41 0C 1F 40"}),
            json.dumps({"command": "0105", "raw_response": "41 05 82"}),
        ])
        imp = self.db.import_jsonl_session(jsonl, filename="capture.jsonl", vehicle_slug="generic_obd2")
        sid = imp["session_id"]
        self.db.log_app_event(sid, "warn", "bridge", "slow_poll", "Poll took 450ms", duration_ms=450.0)

        # Before persist_decode, telemetry_samples is empty
        self.assertEqual(len(self.db.get_session_samples(sid)), 0)

        res = analyze_session(self.db, sid, persist_decode=True)
        self.assertTrue(res["ok"])
        self.assertEqual(res["session"]["id"], sid)
        self.assertEqual(res["signals"]["010C"]["last"], 2000)
        self.assertEqual(res["signals"]["0105"]["last"], 90)
        self.assertEqual(res["app_logs_summary"]["by_level"]["warn"], 1)
        self.assertEqual(res["persisted_samples"], 2)
        self.assertEqual(len(self.db.get_session_samples(sid)), 2)

        # Idempotent: calling persist_decode again without force does not duplicate samples
        res2 = analyze_session(self.db, sid, persist_decode=True)
        self.assertEqual(res2["persisted_samples"], 0)
        self.assertEqual(len(self.db.get_session_samples(sid)), 2)

    def test_analyze_raw_persist_session_and_freeze_frame_dtc(self):
        dump = "\n".join([
            ">020200",
            "7E8 05 42 02 00 02 99",
            ">010C",
            "7E8 04 41 0C 0B B8",
        ])
        res = analyze_raw(dump, db=self.db, persist_session=True, filename="bench.txt")
        self.assertTrue(res["ok"])
        self.assertEqual(res["freeze_frame"]["dtc"]["code"], "P0299")
        sid = res["persisted_session"]["session_id"]
        self.assertEqual(res["persisted_session"]["persisted_samples"], 1)
        self.assertEqual(len(self.db.get_session_raw_logs(sid)), 2)
        self.assertEqual(len(self.db.get_session_samples(sid)), 1)

    def test_analyze_raw_rejects_empty_input(self):
        res = analyze_raw("   ", db=self.db)
        self.assertFalse(res["ok"])
        self.assertIn("error", res)

    def test_analyze_passive_slcan_and_monitor_frames_with_dbc_and_force_redecode(self):
        from dbc_importer import import_dbc_signalset

        dbc_text = (
            'BO_ 207 ENGINE_DATA: 8 ECM\n'
            ' SG_ EngineRPM : 7|16@0+ (0.25,0) [0|8000] "rpm" Vector__XXX\n'
            ' SG_ OilTemp : 16|8@1- (1,-40) [-40|215] "C" Vector__XXX\n'
            ' SG_ GearState : 31|4@0+ (1,0) [0|15] "" Vector__XXX\n'
            'VAL_ 207 GearState 0 "Park" 3 "Drive" ;\n'
        )
        import_dbc_signalset(self.db, "generic_obd2", dbc_text)

        # 1. Plain Lawicel SLCAN passive stream text
        slcan_dump = "t0CF81770EC3500000000\rt1804AABBCCDD\r"
        raw_res = analyze_raw(slcan_dump, db=self.db, vehicle_slug="generic_obd2")
        self.assertTrue(raw_res["ok"])
        self.assertEqual(raw_res["summary"]["bus_error_count"], 0)
        self.assertEqual(raw_res["summary"]["passive_frame_count"], 2)
        self.assertEqual(raw_res["signals"]["CAN_0CF_ENGINERPM"]["last"], 1500)
        self.assertEqual(raw_res["signals"]["CAN_0CF_OILTEMP"]["last"], -60)
        self.assertEqual(raw_res["signals"]["CAN_0CF_GEARSTATE"]["last"], "Drive")
        self.assertIn("0CF", raw_res["passive_can"])
        self.assertIn("180", raw_res["passive_can"])

        # 2. Existing SQLite session with rx_passive MONITOR rows + atomic force_redecode
        sid = self.db.create_session(vehicle_slug="generic_obd2", mode="slcan", adapter_version="SLCAN")
        self.db.log_raw_bus_batch(sid, [
            {
                "ts": 100.1,
                "iso_time": "2026-12-15T10:00:01Z",
                "direction": "rx_passive",
                "module_code": "CAN_MON",
                "tx_id": None,
                "rx_id": "0CF",
                "command": "MONITOR",
                "raw_response": "0CF 17 70 EC 35 00 00 00 00",
                "dialect": "slcan",
            },
            {
                "ts": 100.2,
                "iso_time": "2026-12-15T10:00:02Z",
                "direction": "rx_passive",
                "module_code": "CAN_MON",
                "tx_id": None,
                "rx_id": "180",
                "command": "MONITOR",
                "raw_response": "180 AA BB CC DD",
                "dialect": "slcan",
            },
        ])
        # Seed stale telemetry row to prove force_redecode replaces atomically without duplicating
        self.db.log_telemetry_batch(sid, [{"ts": 99.0, "signal_key": "STALE_PID", "value": 1, "unit": "", "raw_hex": ""}])

        re_res = analyze_session(self.db, sid, vehicle_slug="generic_obd2", persist_decode=True, force_redecode=True)
        self.assertTrue(re_res["ok"])
        self.assertEqual(re_res["summary"]["bus_error_count"], 0)
        self.assertEqual(re_res["persisted_samples"], 3)
        samples = self.db.get_session_samples(sid)
        keys = {s["signal_key"] for s in samples}
        self.assertNotIn("STALE_PID", keys)
        self.assertEqual(keys, {"CAN_0CF_ENGINERPM", "CAN_0CF_OILTEMP", "CAN_0CF_GEARSTATE"})


if __name__ == "__main__":
    unittest.main()
