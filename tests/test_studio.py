"""
Suite de pruebas unitarias e integración para OBD2 Studio (stdlib unittest).
Verifica paridad de decodificadores, motor ISO-TP/UDS, SQLite multi-vehículo y API REST.
"""

import atexit
import http.client
import json
import os
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

# Aislar la base de datos por defecto cuando test_studio importa server.py
if "OBD_DB_PATH" not in os.environ:
    _TEST_ISOLATED_DIR = tempfile.TemporaryDirectory(prefix="obd2_test_env_")
    os.environ["OBD_DB_PATH"] = os.path.join(_TEST_ISOLATED_DIR.name, "studio_test_env.db")
    atexit.register(_TEST_ISOLATED_DIR.cleanup)

from db import StudioDB
from obd_bridge import OBDBridge
from pid_catalog import (
    ALL_SAE_CATALOG,
    CATALOG_BY_ID,
    SENSOR_CATALOG,
    extract_data_bytes,
)
from protocol_engine import (
    BUS_PROTOCOLS,
    ISO14229_IDENT_DIDS,
    NRC_DESCRIPTIONS,
    build_module_switch_cmds,
    decode_im_readiness,
    decode_mode06_results,
    decode_mode09_cvn,
    decode_mode09_ipt,
    decode_signal,
    decode_uds_dtcs,
    decode_uds_extended_data,
    decode_uds_snapshot,
    describe_nrc,
    discover_ecus,
    match_vehicle_profile,
    parse_elm_frames,
    read_ecu_ident_sheet,
    sweep_uds_dids,
)
from server import StudioHandler


def _http_json(url, method="GET", payload=None, headers=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req_headers = {"Content-Type": "application/json"} if payload is not None else {}
    if headers:
        req_headers.update(headers)
    req = Request(url, data=data, headers=req_headers, method=method)
    try:
        with urlopen(req, timeout=5) as resp:
            raw_body = resp.read().decode("utf-8").strip()
            return resp.status, (json.loads(raw_body) if raw_body else None)
    except HTTPError as err:
        try:
            raw_err = err.read().decode("utf-8").strip()
            return err.code, (json.loads(raw_err) if raw_err else None)
        finally:
            err.close()


class TestDecoderParity(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "test_parity.db")
        self.db = StudioDB(db_path=self.db_path)
        self.db.seed_defaults(custom_views_path=os.path.join(self.tmp.name, "no_views.json"))
        self.profile = self.db.resolve_vehicle_profile("generic_obd2")
        self.signals_by_key = {s["signal_key"]: s for s in self.profile["signals"]}

    def tearDown(self):
        self.tmp.cleanup()

    def test_all_38_sae_decoders_parity(self):
        self.assertEqual(len(SENSOR_CATALOG), 58)
        self.assertEqual(len(self.signals_by_key), 61)

        # Casos de prueba por sensor (varias muestras por tipo para cubrir bordes)
        sample_vectors = {
            "0105": [["00"], ["5A"], ["FF"]],
            "0167": [["03", "58"], ["03", "82"]],
            "015C": [["00"], ["7A"]],
            "016B": [["01", "80"], ["03", "00", "96"], ["00", "28"]],
            "010F": [["00"], ["43"]],
            "0168": [["01", "45"]],
            "0177": [["01", "4B"], ["03", "00", "55"]],
            "0175": [["01", "C8"], ["02", "FF", "D2"]],
            "0146": [["3D"]],
            "010B": [["64"], ["D2"]],
            "0133": [["64"]],
            "0170_CMD": [["03", "0D", "80"], ["03", "1E", "00"]],
            "0170_ACT": [["03", "0D", "80", "0C", "A0", "00"]],
            "0171": [["01", "1B", "58"], ["01", "9C", "40"], ["00", "FA"]],
            "0171_ACT": [["03", "80", "CC"], ["01", "80", "01"]],
            "016F": [["01", "63", "00"], ["00", "63", "00"]],
            "0169_CMD_A": [["1B", "80", "7F", "80", "40", "3E"]],
            "0169_ACT_A": [["1B", "80", "7F", "80", "40", "3E"]],
            "0169_CMD_B": [["1B", "80", "7F", "80", "40", "3E"]],
            "0169_ACT_B": [["1B", "80", "7F", "80", "40", "3E"], ["03", "80", "7F", "80", "40", "3E"]],
            "0110": [["03", "52"], ["1A", "2B"]],
            "012C": [["00"], ["5A"], ["FF"]],
            "012D": [["00"], ["80"], ["85"], ["FF"]],
            "0111": [["20"], ["D7"]],
            "014C": [["80"]],
            "0142": [["37", "78"], ["30", "D4"]],
            "012F": [["A3"]],
            "011F": [["00", "78"], ["12", "34"]],
            "0121": [["00", "00"], ["00", "2A"]],
            "0131": [["00", "0C"]],
            "014D": [["00", "2A"]],
            "014E": [["01", "00"]],
            "010C": [["0C", "80"], ["1F", "40"], ["00", "00"]],
            "010D": [["00"], ["52"]],
            "0104": [["2C"], ["D7"]],
            "0149": [["30"]],
            "0123": [["0A", "8C"], ["46", "50"]],
            "015E": [["00", "12"], ["00", "64"]],
            "0161": [["BD"], ["7D"]],
            "0162": [["7D"], ["9E"], ["50"]],
            "0163": [["01", "A4"]],
            "016D_CMD": [["03", "32", "50", "32", "00"]],
            "016D_ACT": [["03", "32", "50", "32", "00"], ["01", "32", "50", "32", "00"]],
            "017A": [["07", "00", "91", "2D", "B4", "2D", "23"], ["01", "FF", "CE"], ["00", "00", "91"]],
            "017A_IN": [["07", "00", "91", "2D", "B4", "2D", "23"], ["01", "00", "91", "2D", "B4"]],
            "017A_OUT": [["07", "00", "91", "2D", "B4", "2D", "23"], ["03", "00", "91", "2D", "B4", "2D", "23"]],
            "017C_IN": [["03", "05", "AA"], ["03", "0F", "00"]],
            "017C_OUT": [["03", "05", "AA", "05", "28"]],
            "018C": [["00"] * 9 + ["20", "00"], ["00"] * 9 + ["FF", "FF"]],
            "018C_S2": [["00"] * 9 + ["20", "00", "28", "00"], ["00"] * 9 + ["20", "00", "FF", "FF"]],
            "0178": [["07", "0B", "B8", "0F", "A0", "13", "88"], ["00", "07", "08"]],
            "0178_S2": [["07", "0B", "B8", "0F", "A0", "13", "88"], ["01", "0B", "B8", "0F", "A0"]],
            "0178_S3": [["07", "0B", "B8", "0F", "A0", "13", "88"], ["03", "0B", "B8", "0F", "A0", "13", "88"]],
            "018B": [["65", "03", "CC", "01", "90", "02", "58"], ["01", "00"]],
            "018B_TRIG": [["65", "03", "CC", "01", "90", "02", "58"]],
            "018B_AVGT": [["65", "03", "CC", "01", "90", "02", "58"]],
            "018B_AVGD": [["65", "03", "CC", "01", "90", "02", "58"]],
        }

        for cat_item in SENSOR_CATALOG:
            sid = cat_item["id"]
            sig_def = self.signals_by_key[sid]
            self.assertEqual(sig_def["validation_status"], "verified")
            self.assertEqual(sig_def["source"], "sae_j1979")

            if sid == "ATRV":
                self.assertEqual(decode_signal(sig_def, [], raw_text="14.2V"), 14.2)
                continue

            vectors = sample_vectors[sid]
            for vec in vectors:
                expected = cat_item["decoder"](vec)
                actual = decode_signal(sig_def, vec)
                self.assertEqual(
                    actual,
                    expected,
                    msg=f"Paridad fallida en {sid} con bytes {vec}: {actual} != {expected}",
                )

    def test_issue1_core_decoder_fixes(self):
        by_id = {item["id"]: item for item in ALL_SAE_CATALOG}

        # Bug 1: 0171 VGT uses B*100/255 commanded and C*100/255 actual per Byte A support bits
        # Even when B <= 0x27 (which used to combine B+C <= 10000 and give bogus 0.01% scaling!)
        self.assertAlmostEqual(by_id["0171"]["decoder"](["01", "1B", "58"]), round(0x1B * 100.0 / 255.0, 1), places=1)
        self.assertIsNone(by_id["0171"]["decoder"](["00", "1B", "58"]))
        self.assertIn("0171_ACT", by_id)
        self.assertIsNone(by_id["0171_ACT"]["decoder"](["01", "80", "01"]))
        self.assertAlmostEqual(by_id["0171_ACT"]["decoder"](["03", "80", "CC"]), round(0xCC * 100.0 / 255.0, 1), places=1)

        # Bug 2: 017A DPF Delta-P is s16(B,C)*0.01 kPa + inlet (D,E) + outlet (F,G)
        self.assertEqual(by_id["017A"]["unit"], "kPa")
        self.assertEqual(by_id["017A"]["decoder"](["07", "00", "91", "2D", "B4", "2D", "23"]), 1.45)
        self.assertEqual(by_id["017A"]["decoder"](["01", "FF", "CE"]), -0.5)
        self.assertIsNone(by_id["017A"]["decoder"](["00", "00", "91"]))
        self.assertIn("017A_IN", by_id)
        self.assertIn("017A_OUT", by_id)
        self.assertEqual(by_id["017A_IN"]["decoder"](["07", "00", "91", "2D", "B4", "2D", "23"]), 117.0)
        self.assertEqual(by_id["017A_OUT"]["decoder"](["07", "00", "91", "2D", "B4", "2D", "23"]), 115.55)

        # Bug 3: 018C is Wideband O2 Sensor (lambda1 = J-K/8192, lambda2 = L-M/8192), FFFF = None/saturated
        self.assertIn("O2", by_id["018C"]["name"])
        self.assertEqual(by_id["018C"]["unit"], "λ")
        self.assertEqual(by_id["018C"]["decoder"](["00"] * 9 + ["20", "00"]), 1.0)
        self.assertIsNone(by_id["018C"]["decoder"](["00"] * 9 + ["FF", "FF"]))
        self.assertIn("018C_S2", by_id)
        self.assertEqual(by_id["018C_S2"]["decoder"](["00"] * 9 + ["20", "00", "28", "00"]), 1.25)
        self.assertIsNone(by_id["018C_S2"]["decoder"](["00"] * 9 + ["20", "00", "FF", "FF"]))

        # Bug 6: 0178 EGT exposes sensors 1, 2, 3 per Byte A support bits
        self.assertIsNone(by_id["0178"]["decoder"](["00", "07", "08"]))
        self.assertIn("0178_S2", by_id)
        self.assertIn("0178_S3", by_id)
        vec_78 = ["07", "0B", "B8", "0F", "A0", "13", "88"]  # 260.0, 360.0, 460.0 C
        self.assertEqual(by_id["0178"]["decoder"](vec_78), 260.0)
        self.assertEqual(by_id["0178_S2"]["decoder"](vec_78), 360.0)
        self.assertEqual(by_id["0178_S3"]["decoder"](vec_78), 460.0)

        # Bug 7: 016B/0177/0175 respect Byte A support bits (return None instead of 0C on 00 28)
        self.assertIsNone(by_id["016B"]["decoder"](["00", "28"]))
        self.assertIsNone(by_id["0177"]["decoder"](["00", "28"]))
        self.assertIsNone(by_id["0175"]["decoder"](["00", "28"]))

        # Bug 3 DPF decoupling: default diesel config must not point soot_sensor_id to 018C
        diesel_prof = self.db.resolve_vehicle_profile("generic_diesel")
        self.assertEqual(diesel_prof["configs"]["dpf"]["soot_sensor_id"], "")

    def test_issue1_new_sae_pids(self):
        by_id = {item["id"]: item for item in ALL_SAE_CATALOG}
        cat_ids = {item["id"] for item in SENSOR_CATALOG}

        # 014D and 014E promoted to SENSOR_CATALOG
        self.assertIn("014D", cat_ids)
        self.assertIn("014E", cat_ids)

        # 0161 Driver's demand torque: A - 125
        self.assertIn("0161", cat_ids)
        self.assertEqual(by_id["0161"]["decoder"](["BD"]), 64)

        # 0169 EGR A/B commanded & actual with Byte A support bits
        for sid in ("0169_CMD_A", "0169_ACT_A", "0169_CMD_B", "0169_ACT_B"):
            self.assertIn(sid, cat_ids)
        vec_69 = ["1B", "80", "7F", "80", "40", "3E"]  # bits 0,1,3,4 = 0x1B
        self.assertAlmostEqual(by_id["0169_CMD_A"]["decoder"](vec_69), round(0x80 * 100.0 / 255.0, 1), places=1)
        self.assertAlmostEqual(by_id["0169_ACT_A"]["decoder"](vec_69), round(0x7F * 100.0 / 255.0, 1), places=1)
        self.assertAlmostEqual(by_id["0169_CMD_B"]["decoder"](vec_69), round(0x40 * 100.0 / 255.0, 1), places=1)
        self.assertAlmostEqual(by_id["0169_ACT_B"]["decoder"](vec_69), round(0x3E * 100.0 / 255.0, 1), places=1)
        self.assertIsNone(by_id["0169_ACT_B"]["decoder"](["03", "80", "7F", "80", "40", "3E"]))

        # 016D Rail pressure commanded vs actual (bar = kPa * 10 / 100 = u16 * 0.1)
        self.assertIn("016D_CMD", cat_ids)
        self.assertIn("016D_ACT", cat_ids)
        vec_6d = ["03", "32", "50", "32", "00"]  # 1288.0 bar, 1280.0 bar
        self.assertEqual(by_id["016D_CMD"]["decoder"](vec_6d), 1288.0)
        self.assertEqual(by_id["016D_ACT"]["decoder"](vec_6d), 1280.0)
        self.assertIsNone(by_id["016D_ACT"]["decoder"](["01", "32", "50", "32", "00"]))

        # 016F Turbo compressor inlet pressure (kPa)
        self.assertIn("016F", cat_ids)
        self.assertEqual(by_id["016F"]["decoder"](["01", "63", "00"]), 99)
        self.assertIsNone(by_id["016F"]["decoder"](["00", "63", "00"]))

        # 018B Diesel Aftertreatment / DPF regeneration
        for sid in ("018B", "018B_TRIG", "018B_AVGT", "018B_AVGD"):
            self.assertIn(sid, cat_ids)
        vec_8b_act = ["65", "03", "CC", "01", "90", "02", "58"]  # bits 0,2,5,6 = 0x65
        self.assertEqual(by_id["018B"]["decoder"](vec_8b_act), "Regen Activa")
        self.assertEqual(by_id["018B"]["decoder"](["01", "00"]), "Inactivo")
        self.assertAlmostEqual(by_id["018B_TRIG"]["decoder"](vec_8b_act), 80.0, places=1)
        self.assertEqual(by_id["018B_AVGT"]["decoder"](vec_8b_act), 400)
        self.assertEqual(by_id["018B_AVGD"]["decoder"](vec_8b_act), 600)

    def test_extra_universal_and_gasoline_sae_decoders_parity(self):
        self.assertEqual(len(ALL_SAE_CATALOG), 70)
        gasoline_profile = self.db.resolve_vehicle_profile("generic_gasoline")
        gas_by_key = {s["signal_key"]: s for s in gasoline_profile["signals"]}

        extra_vectors = {
            "0103": [["02", "00"], ["04", "01"]],
            "0130": [["19"]],
            "014D": [["00", "2A"]],
            "014E": [["01", "00"]],
            "0151": [["01"], ["04"]],
            "0106": [["80"], ["8A"], ["74"]],
            "0107": [["80"], ["88"]],
            "0108": [["7A"]],
            "0109": [["82"]],
            "010E": [["80"], ["98"]],
            "0114": [["5A"]],
            "0115": [["3C"]],
            "0124": [["80", "00"], ["7A", "E1"]],
            "0134": [["80", "00"]],
        }
        all_by_id = {item["id"]: item for item in ALL_SAE_CATALOG}
        for sid, vectors in extra_vectors.items():
            cat_item = all_by_id[sid]
            sig_def = gas_by_key[sid]
            for vec in vectors:
                expected = cat_item["decoder"](vec)
                actual = decode_signal(sig_def, vec)
                self.assertEqual(
                    actual,
                    expected,
                    msg=f"Paridad fallida en {sid} con bytes {vec}: {actual} != {expected}",
                )

    def test_extract_data_bytes_preserves_0x41_payload(self):
        self.assertEqual(
            extract_data_bytes("41 05 41 00 00 00 00", "41", "05"),
            ["41", "00", "00", "00", "00"],
        )
        self.assertEqual(
            extract_data_bytes("41 0C 41 00", "41", "0C"),
            ["41", "00"],
        )
        rpm_bytes = extract_data_bytes("7E8 04 41 0C 41 00", "41", "0C")
        self.assertEqual(rpm_bytes, ["41", "00"])
        self.assertEqual(CATALOG_BY_ID["010C"]["decoder"](rpm_bytes), 4160.0)

        # Bitmask 0100 conteniendo byte 0x41 y respuesta multi-ECU / ISO-TP multiframe
        self.assertEqual(
            extract_data_bytes("41 00 41 3E B8 13", "41", "00"),
            ["41", "3E", "B8", "13"],
        )
        self.assertEqual(
            extract_data_bytes("7E8 06 41 00 41 3E B8 13\n7E9 06 41 00 88 18 80 03", "41", "00"),
            ["41", "3E", "B8", "13"],
        )
        self.assertEqual(
            extract_data_bytes("7E8 10 0B 41 70 01 41 03 04\n7E8 21 05 06 07 08 09 00 00", "41", "70"),
            ["01", "41", "03", "04", "05", "06", "07", "08", "09"],
        )
        # No debe capturar falsamente 41 0C dentro del payload de otro PID (ej. 0105)
        self.assertEqual(extract_data_bytes("7E8 05 41 05 41 0C 00", "41", "0C"), [])


class TestProtocolEngine(unittest.TestCase):
    def test_ath1_interleaved_isotp_reassembly_7e8_vs_7e9(self):
        raw = "\n".join([
            "7E8 10 14 62 F1 90 4B 50 41",
            "7E9 03 7F 22 31 00 00 00 00",
            "7E8 21 32 30 32 32 4D 55 53",
            "7E8 22 53 4F 44 32 32 30 31",
        ])
        parsed = parse_elm_frames(raw)
        self.assertIn("7E8", parsed["by_rx_id"])
        self.assertIn("7E9", parsed["by_rx_id"])

        f_7e8 = parsed["by_rx_id"]["7E8"]
        self.assertTrue(f_7e8["isotp_valid"])
        self.assertFalse(f_7e8["is_negative"])
        self.assertEqual(len(f_7e8["payload"]), 20)
        vin = bytes.fromhex("".join(f_7e8["payload"][3:])).decode("ascii")
        self.assertEqual(vin, "KPA2022MUSSOD2201")

        f_7e9 = parsed["by_rx_id"]["7E9"]
        self.assertTrue(f_7e9["is_negative"])
        self.assertEqual(f_7e9["nrc"]["request_sid"], "22")
        self.assertEqual(f_7e9["nrc"]["nrc"], "31")
        self.assertIn("fuera de rango", f_7e9["nrc"]["description"].lower())

    def test_ath1_29bit_and_ath0_indexed_lines(self):
        raw_29 = "18DAF110 04 41 0C 0C 80 00 00 00"
        p29 = parse_elm_frames(raw_29)
        self.assertIn("18DAF110", p29["by_rx_id"])
        self.assertEqual(p29["by_rx_id"]["18DAF110"]["payload"], ["41", "0C", "0C", "80"])

        raw_ath0 = "014\n0: 62 F1 90 4B 50 41\n1: 32 30 32 32 4D 55 53\n2: 53 4F 44 32 32 30 31"
        p0 = parse_elm_frames(raw_ath0)
        self.assertEqual(len(p0["frames"]), 1)
        self.assertEqual(len(p0["frames"][0]["payload"]), 20)
        self.assertTrue(p0["frames"][0]["isotp_valid"])

    def test_nrc_descriptions(self):
        self.assertIn(0x31, NRC_DESCRIPTIONS)
        self.assertIn(0x78, NRC_DESCRIPTIONS)
        self.assertIn("pendiente", describe_nrc("78").lower())

    def test_decode_uds_dtcs(self):
        # 59 02 AF + P0299 (02 99 FTB=00 status=2F) + U0100 (C1 00 FTB=87 status=09)
        payload = ["59", "02", "AF", "02", "99", "00", "2F", "C1", "00", "87", "09"]
        res = decode_uds_dtcs(payload)
        self.assertTrue(res["ok"])
        self.assertEqual(res["availability_mask"], "AF")
        self.assertEqual(len(res["dtcs"]), 2)
        self.assertEqual(res["dtcs"][0]["code"], "P0299")
        self.assertTrue(res["dtcs"][0]["status_flags"]["confirmed"])
        self.assertEqual(res["dtcs"][1]["code"], "U0100")
        self.assertEqual(res["dtcs"][1]["ftb"], "87")

    def test_endian_signed_bit_and_enum_decoding(self):
        # Little-endian signed 16-bit: 0xFC18 in little endian is [0x18, 0xFC] -> -1000
        sig_le = {"bix": 0, "bit_len": 16, "endian": "little", "signed": True, "mul": 0.1, "round_digits": 1}
        self.assertEqual(decode_signal(sig_le, ["18", "FC"]), -100.0)

        # Big-endian signed 16-bit: 0xFF9C -> -100
        sig_be = {"bix": 0, "bit_len": 16, "endian": "big", "signed": True, "mul": 1.0, "div": 1.0}
        self.assertEqual(decode_signal(sig_be, ["FF", "9C"]), -100)

        # Enum map
        sig_enum = {"bix": 0, "bit_len": 8, "enum_map": {"0": "OFF", "1": "REGEN_ACTIVE"}}
        self.assertEqual(decode_signal(sig_enum, ["01"]), "REGEN_ACTIVE")

        # Sub-byte bitfield (bits 4..7 of byte 0 = 0x5)
        sig_bits = {"bix": 4, "bit_len": 4, "endian": "big", "signed": False}
        self.assertEqual(decode_signal(sig_bits, ["A5"]), 5)

    def test_module_switch_and_discover_ecus(self):
        self.assertIn("ATSP6", BUS_PROTOCOLS)
        self.assertIn("ATSP7", BUS_PROTOCOLS)
        self.assertIn("ATSP5", BUS_PROTOCOLS)

        cmds_11 = build_module_switch_cmds({
            "tx_id": "7E0",
            "rx_id": "7E8",
            "session_cmd": "1003",
        })
        self.assertEqual(cmds_11, ["ATSP6", "ATH1", "ATAL", "ATCAF1", "ATSH 7E0", "ATCRA 7E8", "1003"])

        cmds_11_250 = build_module_switch_cmds({
            "tx_id": "7DF",
            "can_baud": 250,
        })
        self.assertEqual(cmds_11_250, ["ATSP8", "ATH1", "ATAL", "ATCAF1", "ATSH 7DF", "ATAR"])

        cmds_29 = build_module_switch_cmds({
            "tx_id": "18DA10F1",
            "rx_id": "18DAF110",
            "session_cmd": "1003",
        })
        self.assertEqual(
            cmds_29,
            ["ATSP7", "ATH1", "ATAL", "ATCAF1", "ATCP 18", "ATSH DA10F1", "ATCRA 18DAF110", "1003"],
        )

        cmds_kwp_2 = build_module_switch_cmds({
            "protocol": "kwp2000_iso14230",
            "bus_protocol": "ATSP5",
            "tx_id": "10",
            "session_cmd": "1081",
        })
        self.assertEqual(cmds_kwp_2, ["ATSP5", "ATH1", "ATIIA 10", "ATSH 8110F1", "ATSW 96", "ATFI", "1081"])

        cmds_kwp_6 = build_module_switch_cmds({
            "protocol": "kwp2000_iso14230",
            "bus_protocol": "ATSP4",
            "tx_id": "8110F1",
        })
        self.assertEqual(cmds_kwp_6, ["ATSP4", "ATH1", "ATSH 8110F1", "ATSW 96"])

        state = {"tx": "7DF"}

        def fake_transact(cmd, timeout_ms):
            c = cmd.strip().upper()
            if c.startswith("ATSH "):
                state["tx"] = c.split()[1]
                return "OK"
            if c == "0902":
                return "7E8 10 14 49 02 01 4B 50 41\n7E8 21 32 30 32 32 4D 55 53\n7E8 22 53 4F 44 32 32 30 31"
            if c == "1001" and state["tx"] == "7E0":
                return "7E8 06 50 01 00 32 01 F4"
            if c == "22F190" and state["tx"] == "7E0":
                return "7E8 10 14 62 F1 90 4B 50 41\n7E8 21 32 30 32 32 4D 55 53\n7E8 22 53 4F 44 32 32 30 31"
            if c == "22F187" and state["tx"] == "7E0":
                return "7E8 10 0F 62 F1 87 44 43 4D\n7E8 21 36 32 41 50 2D 53 59\n7E8 22 32 32 00 00 00 00 00"
            if c == "22F197" and state["tx"] == "7E0":
                return "7E8 10 12 62 F1 97 44 65 6C\n7E8 21 70 68 69 20 44 43 4D\n7E8 22 36 2E 32 41 50 00 00"
            return "NO DATA"

        disc = discover_ecus(fake_transact, timeout_ms=400)
        self.assertTrue(disc["ok"])
        self.assertEqual(disc["scan_mode"], "powertrain_11bit")
        self.assertEqual(disc["bus_protocol"], "ATSP6")
        self.assertEqual(disc["vin"], "KPA2022MUSSOD2201")
        self.assertEqual(len(disc["ecus"]), 1)
        self.assertEqual(disc["ecus"][0]["rx_id"], "7E8")
        self.assertEqual(disc["ecus"][0]["part_number"], "DCM62AP-SY22")
        self.assertEqual(disc["ecus"][0]["system_name"], "Delphi DCM6.2AP")
        self.assertEqual(disc["ecus"][0]["discovery_status"], "discovered")

    def test_discover_ecus_multimode_11bit_non_plus8_29bit_kwp2000_and_full_sweep(self):
        # 1. standard_can_11bit with non-+8 rx_id (TX 7D0 -> RX 7A8)
        st_11 = {"tx": "7DF", "cmds": []}

        def tx_std11(cmd, _t):
            c = cmd.strip().upper()
            st_11["cmds"].append(c)
            if c.startswith("ATSH "):
                st_11["tx"] = c.split()[1]
                return "OK"
            if c == "1001" and st_11["tx"] == "7D0":
                return "7A8 06 50 01 00 32 01 F4"
            if c == "22F187" and st_11["tx"] == "7D0":
                return "7A8 10 0C 62 F1 87 41 42 53\n7A8 21 2D 4D 4B 31 30 30 00"
            if c == "22F197" and st_11["tx"] == "7D0":
                return "7A8 10 0A 62 F1 97 41 42 53\n7A8 21 2D 45 53 50 00 00 00"
            return "NO DATA"

        res_std = discover_ecus(tx_std11, scan_mode="standard_can_11bit", timeout_ms=300)
        self.assertTrue(res_std["ok"])
        self.assertIn("ATAR", st_11["cmds"])
        self.assertEqual(len(res_std["ecus"]), 1)
        self.assertEqual(res_std["ecus"][0]["tx_id"], "7D0")
        self.assertEqual(res_std["ecus"][0]["rx_id"], "7A8")
        self.assertEqual(res_std["ecus"][0]["suggested_code"], "ABS")
        self.assertEqual(res_std["ecus"][0]["system_name"], "ABS-ESP")

        # 2. full_11bit_700_7ff sets ATST19 and restores ATST32 in finally
        full_cmds = []

        def tx_full(cmd, _t):
            full_cmds.append(cmd.strip().upper())
            return "NO DATA"

        res_full = discover_ecus(tx_full, scan_mode="full_11bit_700_7ff", timeout_ms=200)
        self.assertTrue(res_full["ok"])
        self.assertIn("ATST19", full_cmds)
        self.assertEqual(full_cmds[-3:], ["ATST32", "ATSH 7DF", "ATAR"])

        # 3. can_29bit (18DA10F1 -> 18DAF110)
        st_29 = {"tx": "DB33F1", "cp": "18"}

        def tx_29(cmd, _t):
            c = cmd.strip().upper()
            if c.startswith("ATCP "):
                st_29["cp"] = c.split()[1]
                return "OK"
            if c.startswith("ATSH "):
                st_29["tx"] = c.split()[1]
                return "OK"
            if f"{st_29['cp']}{st_29['tx']}" == "18DA10F1":
                if c == "1001":
                    return "18DAF110 06 50 01 00 32 01 F4"
                if c == "22F187":
                    return "18DAF110 10 0D 62 F1 87 45 43 55\n18DAF110 21 2D 32 39 42 49 54 00"
                if c == "22F197":
                    return "18DAF110 10 0B 62 F1 97 45 43 4D\n18DAF110 21 20 32 39 62 00 00 00"
            return "NO DATA"

        res_29 = discover_ecus(tx_29, scan_mode="can_29bit", timeout_ms=300)
        self.assertTrue(res_29["ok"])
        self.assertEqual(res_29["bus_protocol"], "ATSP7")
        self.assertEqual(len(res_29["ecus"]), 1)
        self.assertEqual(res_29["ecus"][0]["tx_id"], "18DA10F1")
        self.assertEqual(res_29["ecus"][0]["rx_id"], "18DAF110")
        self.assertEqual(res_29["ecus"][0]["part_number"], "ECU-29BIT")

        # 4. kwp2000_legacy (1A80 / 1A90)
        st_kwp = {"addr": ""}

        def tx_kwp(cmd, _t):
            c = cmd.strip().upper()
            if c.startswith("ATIIA "):
                st_kwp["addr"] = c.split()[1]
                return "OK"
            if st_kwp["addr"] == "10":
                if c == "1A80":
                    # 87 F1 10 5A 80 K W P 31 30 + checksum
                    payload = [0x87, 0xF1, 0x10, 0x5A, 0x80, 0x4B, 0x57, 0x50, 0x31, 0x30]
                    cs = sum(payload) & 0xFF
                    return " ".join(f"{b:02X}" for b in payload + [cs])
                if c == "1A90":
                    vin_bytes = [ord(ch) for ch in "1HGCM82633A004352"]
                    payload = [0x80 | (2 + len(vin_bytes)), 0xF1, 0x10, 0x5A, 0x90] + vin_bytes
                    cs = sum(payload) & 0xFF
                    return " ".join(f"{b:02X}" for b in payload + [cs])
            return "NO DATA"

        res_kwp = discover_ecus(tx_kwp, scan_mode="kwp2000_legacy", timeout_ms=300)
        self.assertTrue(res_kwp["ok"])
        self.assertEqual(res_kwp["bus_protocol"], "ATSP5")
        self.assertEqual(len(res_kwp["ecus"]), 1)
        self.assertEqual(res_kwp["ecus"][0]["tx_id"], "10")
        self.assertEqual(res_kwp["ecus"][0]["rx_id"], "10")
        self.assertEqual(res_kwp["ecus"][0]["protocol"], "kwp2000_iso14230")
        self.assertEqual(res_kwp["ecus"][0]["part_number"], "KWP10")
        self.assertEqual(res_kwp["ecus"][0]["vin"], "1HGCM82633A004352")

    def test_demo_initial_session_before_atz(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            db = StudioDB(db_path=os.path.join(tmp_dir, "demo_session.db"))
            db.seed_defaults(custom_views_path=os.path.join(tmp_dir, "no_views.json"))
            bridge = OBDBridge(db=db)
            self.assertEqual(bridge._demo_session, "01")

            raw_ath1 = bridge._simulate_elm_command("22F186")
            parsed = parse_elm_frames(raw_ath1)
            self.assertEqual(parsed["by_rx_id"]["7E8"]["payload"], ["62", "F1", "86", "01"])

            self.assertEqual(bridge._simulate_elm_command("ATH0"), "OK")
            self.assertEqual(bridge._simulate_elm_command("22F186"), "62 F1 86 01")

    def test_etapa1_j1850_iso9141_mscan_swcan_j1939_protocols_and_discovery(self):
        from protocol_frames import BUS_PROTOCOLS

        for code in ("ATSP1", "ATSP2", "ATSPA", "ATSPB", "ATSPC", "STP53", "STP54", "STP63", "STP64"):
            self.assertIn(code, BUS_PROTOCOLS)

        # J1850 PWM OBD-II (41 6B 10 <payload> <crc>)
        p_pwm = parse_elm_frames("41 6B 10 41 0C 0F A0 7A")
        self.assertEqual(p_pwm["by_rx_id"]["10"]["payload"], ["41", "0C", "0F", "A0"])

        # J1850 VPW physical (6C F1 10 <payload> <crc>)
        p_vpw = parse_elm_frames("6C F1 10 62 F1 90 31 32 33 A5")
        self.assertEqual(p_vpw["by_rx_id"]["10"]["payload"], ["62", "F1", "90", "31", "32", "33"])

        # ISO 9141-2 (68 6A 10 <payload> <cs>)
        p_9141 = parse_elm_frames("68 6A 10 41 05 7B 55")
        self.assertEqual(p_9141["by_rx_id"]["10"]["payload"], ["41", "05", "7B"])

        # Existing ATH0 flat response 41 00 BE 3E B8 11 & 5-byte PID 016B 41 6B 03 00 96 must remain unstripped
        p_ath0 = parse_elm_frames("41 00 BE 3E B8 11")
        self.assertEqual(p_ath0["by_rx_id"]["DEFAULT"]["payload"], ["41", "00", "BE", "3E", "B8", "11"])
        p_016b = parse_elm_frames("41 6B 03 00 96")
        self.assertEqual(p_016b["by_rx_id"]["DEFAULT"]["payload"], ["41", "6B", "03", "00", "96"])
        self.assertEqual(extract_data_bytes("41 6B 03 00 96", "41", "6B"), ["03", "00", "96"])

        # Module switching: J1850, MS-CAN (STP 53), SW-CAN (STP 63), J1939 (ATSPA)
        cmds_j1850 = build_module_switch_cmds({"protocol": "j1850_vpw", "bus_protocol": "ATSP2", "tx_id": "10"})
        self.assertEqual(cmds_j1850, ["ATSP2", "ATH1", "ATAL", "ATSH 6C10F1"])

        cmds_mscan = build_module_switch_cmds({"protocol": "ms_can", "bus_protocol": "STP53", "tx_id": "726", "rx_id": "72E"})
        self.assertEqual(cmds_mscan, ["STP 53", "ATH1", "ATAL", "ATCAF1", "ATSH 726", "ATCRA 72E"])

        cmds_swcan = build_module_switch_cmds({"protocol": "sw_can", "bus_protocol": "STP63", "tx_id": "244", "rx_id": "644"})
        self.assertEqual(cmds_swcan, ["STP 63", "ATH1", "ATAL", "ATCAF1", "ATSH 244", "ATCRA 644"])

        cmds_j1939 = build_module_switch_cmds({"protocol": "j1939", "bus_protocol": "ATSPA", "tx_id": "18EA00F9", "rx_id": "18DAF900"})
        self.assertEqual(cmds_j1939, ["ATSPA", "ATH1", "ATAL", "ATCAF1", "ATCP 18", "ATSH EA00F9", "ATCRA 18DAF900"])

        # Discovery: j1850_legacy
        j1850_st = {"sh": ""}

        def tx_j1850(cmd, _t):
            c = cmd.strip().upper()
            if c.startswith("ATSH "):
                j1850_st["sh"] = c.split()[1]
                return "OK"
            if c == "0100" and j1850_st["sh"] == "686AF1":
                return "48 6B 10 41 00 BE 3E B8 11 C2"
            if c == "0902" and j1850_st["sh"] == "686AF1":
                return "48 6B 10 49 02 01 31 48 47 43 4D 38 32 36 33 33 41 30 30 34 33 35 32 99"
            return "NO DATA"

        res_j1850 = discover_ecus(tx_j1850, scan_mode="j1850_legacy", timeout_ms=200)
        self.assertTrue(res_j1850["ok"])
        self.assertEqual(res_j1850["bus_protocol"], "ATSP2")
        self.assertEqual(res_j1850["ecus"][0]["rx_id"], "10")
        self.assertEqual(res_j1850["ecus"][0]["protocol"], "j1850")
        self.assertEqual(res_j1850["ecus"][0]["vin"], "1HGCM82633A004352")

        # Discovery: ms_can
        ms_st = {"sh": ""}

        def tx_mscan(cmd, _t):
            c = cmd.strip().upper()
            if c.startswith("ATSH "):
                ms_st["sh"] = c.split()[1]
                return "OK"
            if ms_st["sh"] == "726" and c == "1001":
                return "72E 02 50 01"
            if ms_st["sh"] == "726" and c == "22F197":
                return "72E 06 62 F1 97 42 43 4D"
            return "NO DATA"

        res_ms = discover_ecus(tx_mscan, scan_mode="ms_can", timeout_ms=200)
        self.assertTrue(res_ms["ok"])
        self.assertEqual(res_ms["bus_protocol"], "STP53")
        self.assertEqual(res_ms["ecus"][0]["tx_id"], "726")
        self.assertEqual(res_ms["ecus"][0]["rx_id"], "72E")
        self.assertEqual(res_ms["ecus"][0]["suggested_code"], "BCM")

        # Discovery: kwp2000_legacy falls back to pure ISO 9141-2 when 1A80/1A90 yield no frames
        iso_st = {"bp": "", "sh": ""}

        def tx_iso_fallback(cmd, _t):
            c = cmd.strip().upper()
            if c.startswith("ATSP"):
                iso_st["bp"] = c
                return "OK"
            if c.startswith("ATSH "):
                iso_st["sh"] = c.split()[1]
                return "OK"
            if iso_st["bp"] == "ATSP3" and iso_st["sh"] == "686AF1" and c == "0100":
                return "48 6B 10 41 00 BE 3F A8 13 AA"
            return "NO DATA"

        res_iso = discover_ecus(tx_iso_fallback, scan_mode="kwp2000_legacy", timeout_ms=200)
        self.assertTrue(res_iso["ok"])
        self.assertEqual(len(res_iso["ecus"]), 1)
        self.assertEqual(res_iso["ecus"][0]["rx_id"], "10")
        self.assertEqual(res_iso["ecus"][0]["bus_protocol"], "ATSP3")

    def test_etapa2_slcan_and_monitor_line_codecs(self):
        from protocol_frames import (
            SLCAN_BAUD_CMDS,
            encode_slcan_frame,
            parse_elm_monitor_line,
            parse_slcan_frame,
        )

        self.assertEqual(SLCAN_BAUD_CMDS[500], "S6")
        self.assertEqual(SLCAN_BAUD_CMDS[250], "S5")
        self.assertEqual(SLCAN_BAUD_CMDS[125], "S4")

        f11 = parse_slcan_frame("t7E8804410C0FA0000000")
        self.assertEqual(f11["can_id"], "7E8")
        self.assertFalse(f11["extended"])
        self.assertFalse(f11["rtr"])
        self.assertEqual(f11["dlc"], 8)
        self.assertEqual(f11["data"], ["04", "41", "0C", "0F", "A0", "00", "00", "00"])
        self.assertIsNone(f11["timestamp_hex"])

        f_ts = parse_slcan_frame("t1232AABB01A4")
        self.assertEqual(f_ts["can_id"], "123")
        self.assertEqual(f_ts["dlc"], 2)
        self.assertEqual(f_ts["data"], ["AA", "BB"])
        self.assertEqual(f_ts["timestamp_hex"], "01A4")

        f29 = parse_slcan_frame("T18DAF1108037F2231AAAAAAAA")
        self.assertEqual(f29["can_id"], "18DAF110")
        self.assertTrue(f29["extended"])
        self.assertEqual(f29["data"][:4], ["03", "7F", "22", "31"])

        frtr = parse_slcan_frame("r1234")
        self.assertEqual(frtr["can_id"], "123")
        self.assertTrue(frtr["rtr"])
        self.assertEqual(frtr["dlc"], 4)
        self.assertEqual(frtr["data"], [])

        self.assertIsNone(parse_slcan_frame("OK"))
        self.assertIsNone(parse_slcan_frame("t7E8Z"))

        self.assertEqual(
            encode_slcan_frame("7DF", ["02", "01", "0C", "00", "00", "00", "00", "00"]),
            "t7DF802010C0000000000",
        )
        self.assertEqual(
            encode_slcan_frame("18DB33F1", ["02", "09", "02"]),
            "T18DB33F13020902",
        )
        self.assertEqual(encode_slcan_frame("123", [0, 0, 0, 0], rtr=True), "r1234")

        m11 = parse_elm_monitor_line("0CF 80 12 34 00 FF 1A 2B 3C")
        self.assertEqual(m11["can_id"], "0CF")
        self.assertFalse(m11["extended"])
        self.assertEqual(m11["dlc"], 8)
        self.assertEqual(m11["data"], ["80", "12", "34", "00", "FF", "1A", "2B", "3C"])

        m29 = parse_elm_monitor_line("18FEF100 FF 00 4A FF FF FF FF FF")
        self.assertEqual(m29["can_id"], "18FEF100")
        self.assertTrue(m29["extended"])
        self.assertEqual(m29["dlc"], 8)

        self.assertIsNone(parse_elm_monitor_line("STOPPED"))
        self.assertIsNone(parse_elm_monitor_line("BUFFER FULL"))




class TestDatabaseAndInheritance(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "studio.db")
        self.catalog_path = os.path.join(self.tmp.name, "catalog.json")
        self.db = StudioDB(db_path=self.db_path)
        self.db.seed_defaults(custom_views_path=os.path.join(self.tmp.name, "missing.json"))
        # Llamar dos veces para confirmar idempotencia
        self.db.seed_defaults(custom_views_path=os.path.join(self.tmp.name, "missing.json"))

    def tearDown(self):
        self.tmp.cleanup()

    def test_seed_and_inheritance_chain(self):
        vehicles = {v["slug"]: v for v in self.db.list_vehicles()}
        self.assertIn("generic_obd2", vehicles)
        self.assertIn("generic_gasoline", vehicles)
        self.assertIn("generic_diesel", vehicles)
        self.assertIn("generic_kwp2000", vehicles)
        self.assertIn("ssangyong_musso_2022_d22dtr", vehicles)

        kwp = self.db.resolve_vehicle_profile("generic_kwp2000")
        self.assertEqual(kwp["default_protocol"], "kwp2000_iso14230")
        self.assertEqual(kwp["modules"][0]["bus_protocol"], "ATSP5")
        self.assertEqual(kwp["modules"][0]["tx_id"], "10")

        musso = self.db.resolve_vehicle_profile("ssangyong_musso_2022_d22dtr")
        self.assertEqual(
            musso["inheritance_chain"],
            ["generic_obd2", "generic_diesel", "ssangyong_musso_2022_d22dtr"],
        )

        # Módulos: ECM sobrescrito a Delphi DCM6.2AP (7E0/7E8) + TCM candidato (7E1/7E9)
        mods = {m["code"]: m for m in musso["modules"]}
        self.assertEqual(mods["ECM"]["name"], "Delphi DCM6.2AP")
        self.assertEqual(mods["ECM"]["tx_id"], "7E0")
        self.assertEqual(mods["ECM"]["discovery_status"], "verified")
        self.assertEqual(mods["TCM"]["tx_id"], "7E1")
        self.assertEqual(mods["TCM"]["discovery_status"], "assumed")

        # Señales: 61 SAE + 6 ISO 14229 DIDs = 67
        sigs = {s["signal_key"]: s for s in musso["signals"]}
        self.assertEqual(len(sigs), 67)
        self.assertEqual(sigs["22F190"]["validation_status"], "unverified")
        self.assertEqual(sigs["22F190"]["access_mode"], "read_only")
        self.assertEqual(sigs["22F190"]["source"], "iso14229_standard_did")
        self.assertEqual(sigs["0105"]["validation_status"], "verified")

        # Funciones heredadas y propias
        funcs = {f["code"]: f for f in musso["functions"]}
        self.assertIn("ecu_identification", funcs)
        self.assertIn("live_air_boost", funcs)
        self.assertIn("musso_ecu_ident", funcs)
        self.assertIn("musso_uds_dtc_read", funcs)

        # Conexiones por defecto
        conns = self.db.list_connections()
        self.assertGreaterEqual(len(conns), 4)

    def test_crud_logs_and_catalog_export(self):
        cloned = self.db.clone_vehicle("ssangyong_musso_2022_d22dtr", "musso_custom", name="Mi Musso")
        self.assertEqual(cloned["extends_slug"], "ssangyong_musso_2022_d22dtr")

        self.db.upsert_signal("musso_custom", {
            "signal_key": "22F199",
            "command": "22F199",
            "response_prefix": "62F199",
            "name": "Fecha Programación",
            "short_name": "Fecha Prog",
            "special_decoder": "ascii",
            "validation_status": "unverified",
            "access_mode": "read_only",
        })
        prof = self.db.resolve_vehicle_profile("musso_custom")
        self.assertEqual(len(prof["signals"]), 68)

        sid = self.db.create_session("musso_custom", "demo", "ELM327", "CAN")
        self.db.log_raw_bus(sid, "22F190", "7E8 03 7F 22 31", status="nrc")
        self.db.log_telemetry_batch(sid, [{"signal_key": "010C", "value": 820, "unit": "RPM", "raw_hex": "0C D0"}])
        self.db.close_session(sid)

        raw_logs = self.db.get_session_raw_logs(sid)
        samples = self.db.get_session_samples(sid)
        self.assertEqual(len(raw_logs), 1)
        self.assertEqual(len(samples), 1)

        out = self.db.export_catalog_json(self.catalog_path)
        self.assertTrue(os.path.exists(out))
        with open(out, "r", encoding="utf-8") as fh:
            cat = json.load(fh)
        self.assertIn("musso_custom", cat["vehicles"])
        self.assertIn("31", cat["nrc_descriptions"])
        self.assertIn("P0299", cat["dtc_descriptions"])

        ok, _ = self.db.delete_vehicle("musso_custom")
        self.assertTrue(ok)

    def test_etapa1_raw_bus_traceability_migration_and_bridge_fingerprinting(self):
        import sqlite3
        from unittest.mock import patch

        # 1. Verify legacy raw_bus_logs table migrates cleanly with bus_protocol & dialect
        legacy_path = os.path.join(self.tmp.name, "legacy_raw.db")
        conn = sqlite3.connect(legacy_path)
        conn.executescript("""
            CREATE TABLE diagnostic_sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                vehicle_slug TEXT,
                connection_id INTEGER,
                mode TEXT NOT NULL,
                adapter_version TEXT,
                protocol TEXT,
                status TEXT NOT NULL DEFAULT 'active',
                started_at TEXT NOT NULL,
                ended_at TEXT,
                summary_json TEXT NOT NULL DEFAULT '{}'
            );
            CREATE TABLE raw_bus_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id INTEGER REFERENCES diagnostic_sessions(id) ON DELETE CASCADE,
                ts REAL NOT NULL,
                iso_time TEXT NOT NULL,
                direction TEXT NOT NULL DEFAULT 'tx_rx',
                module_code TEXT,
                tx_id TEXT,
                rx_id TEXT,
                command TEXT NOT NULL,
                raw_response TEXT,
                parsed_json TEXT,
                status TEXT NOT NULL DEFAULT 'ok'
            );
            INSERT INTO diagnostic_sessions (id, vehicle_slug, mode, started_at)
            VALUES (1, 'generic_obd2', 'live', '2026-01-01T00:00:00Z');
            INSERT INTO raw_bus_logs (session_id, ts, iso_time, command, raw_response, status)
            VALUES (1, 1.0, '2026-01-01T00:00:00Z', '010C', '7E8 04 41 0C 0F A0', 'ok');
        """)
        conn.commit()
        conn.close()

        migrated_db = StudioDB(db_path=legacy_path)
        migrated_db.seed_defaults(custom_views_path=os.path.join(self.tmp.name, "missing.json"))
        check_conn = sqlite3.connect(legacy_path)
        try:
            cols = {row[1] for row in check_conn.execute("PRAGMA table_info(raw_bus_logs)").fetchall()}
        finally:
            check_conn.close()
        self.assertIn("bus_protocol", cols)
        self.assertIn("dialect", cols)
        pre_logs = migrated_db.get_session_raw_logs(1)
        self.assertEqual(len(pre_logs), 1)
        self.assertEqual(pre_logs[0]["command"], "010C")
        self.assertIsNone(pre_logs[0]["bus_protocol"])
        self.assertEqual(pre_logs[0]["dialect"], "elm")

        sid = migrated_db.create_session("generic_obd2", "live", "vLinker", "CAN")
        migrated_db.log_raw_bus(sid, "22F190", "72E 04 62 F1 90 31", bus_protocol="STP53", dialect="stn")
        logs = migrated_db.get_session_raw_logs(sid)
        self.assertEqual(logs[0]["bus_protocol"], "STP53")
        self.assertEqual(logs[0]["dialect"], "stn")

        imported = migrated_db.import_jsonl_session(
            json.dumps({"cmd": "010C", "raw": "7E8 04 41 0C 0F A0", "bus_protocol": "ATSP6", "dialect": "elm"})
            + "\n"
            + json.dumps({"cmd": "0105", "raw": "7E8 03 41 05 7B"}),
            filename="trace.jsonl",
            vehicle_slug="generic_obd2",
        )
        imp_logs = migrated_db.get_session_raw_logs(imported["session_id"])
        self.assertEqual(imp_logs[0]["bus_protocol"], "ATSP6")
        self.assertEqual(imp_logs[0]["dialect"], "elm")
        self.assertEqual(imp_logs[1]["dialect"], "elm")

        # 2. Verify OBDBridge fingerprints STN/ATDPN and logs bus_protocol & dialect
        class _FakeStnSocket:
            def __init__(self):
                self._next_resp = b"OK\r>"

            def settimeout(self, _t):
                pass

            def setblocking(self, _b):
                pass

            def connect(self, _addr):
                pass

            def sendall(self, data):
                cmd = data.decode("ascii").strip().upper()
                if cmd == "ATZ":
                    self._next_resp = b"ELM327 v2.3\r>"
                elif cmd == "STI":
                    self._next_resp = b"STN2120 v5.8.1\r>"
                elif cmd == "ATDP":
                    self._next_resp = b"ISO 15765-4 (CAN 11/500)\r>"
                elif cmd == "ATDPN":
                    self._next_resp = b"A6\r>"
                elif cmd == "ATRV":
                    self._next_resp = b"14.1V\r>"
                elif cmd == "0100":
                    self._next_resp = b"7E8 06 41 00 BE 3E B8 11\r>"
                elif cmd == "010C":
                    self._next_resp = b"7E8 04 41 0C 0D AC\r>"
                else:
                    self._next_resp = b"OK\r>"

            def recv(self, _n):
                if self._next_resp:
                    out = self._next_resp
                    self._next_resp = b""
                    return out
                return b""

            def close(self):
                pass

        bridge = OBDBridge(db=migrated_db)
        with patch("obd_bridge.socket.socket", return_value=_FakeStnSocket()):
            ok_conn, _ = bridge.connect(ip="127.0.0.1", port=35000, mode="relay", vehicle_slug="generic_obd2")
        self.assertTrue(ok_conn)
        try:
            st = bridge.get_status()
            self.assertEqual(st["bus_protocol"], "ATSP6")
            self.assertEqual(st["dialect"], "stn")
            self.assertTrue(st["adapter_capabilities"]["supports_stn"])
            self.assertTrue(st["adapter_capabilities"]["supports_ms_can"])
            self.assertTrue(st["adapter_capabilities"]["supports_j1850"])
            self.assertEqual(st["adapter_capabilities"]["protocol_number"], "6")

            bridge.send_raw("STP 53", delay=0.0)
            bridge.send_raw("010C", delay=0.0)
            sess_logs = migrated_db.get_session_raw_logs(bridge.active_session_id)
            self.assertEqual(sess_logs[-1]["bus_protocol"], "STP53")
            self.assertEqual(sess_logs[-1]["dialect"], "stn")
        finally:
            bridge.disconnect()



class TestHTTPServerEndpoints(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.db_path = os.path.join(cls.tmp.name, "http_test.db")
        cls.catalog_path = os.path.join(cls.tmp.name, "catalog.json")
        cls.db = StudioDB(db_path=cls.db_path)
        cls.db.seed_defaults(custom_views_path=os.path.join(cls.tmp.name, "missing.json"))
        cls.db.export_catalog_json(cls.catalog_path)
        cls.bridge = OBDBridge(db=cls.db)

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
        cls.server.studio_db = cls.db
        cls.server.studio_bridge = cls.bridge
        cls.server.catalog_path = cls.catalog_path
        cls.port = cls.server.server_address[1]
        cls.base_url = f"http://127.0.0.1:{cls.port}"

        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.bridge.disconnect()
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def test_backward_compat_and_multi_vehicle_endpoints(self):
        # 1. Backward compatible /api/pids & /api/status
        st, body = _http_json(f"{self.base_url}/api/pids")
        self.assertEqual(st, 200)
        self.assertGreaterEqual(len(body["sensors"]), 38)

        # 2. Vehicles CRUD + Clone + Modules + Signals + Functions + Configs
        st, vlist = _http_json(f"{self.base_url}/api/vehicles")
        self.assertEqual(st, 200)
        self.assertEqual(vlist["active_slug"], "generic_obd2")

        st, created = _http_json(
            f"{self.base_url}/api/vehicles",
            method="POST",
            payload={"slug": "test_truck", "name": "Test Truck", "extends_slug": "generic_diesel"},
        )
        self.assertEqual(st, 201)
        self.assertEqual(created["vehicle"]["slug"], "test_truck")

        st, cloned = _http_json(
            f"{self.base_url}/api/vehicles/test_truck/clone",
            method="POST",
            payload={"new_slug": "test_truck_v2", "name": "Test Truck V2"},
        )
        self.assertEqual(st, 201)

        st, mod = _http_json(
            f"{self.base_url}/api/vehicles/test_truck_v2/modules",
            method="POST",
            payload={"code": "ABS", "name": "ABS Module", "tx_id": "7D0", "rx_id": "7D8", "protocol": "uds_iso14229"},
        )
        self.assertEqual(st, 201)
        self.assertEqual(mod["module"]["code"], "ABS")

        st, sig = _http_json(
            f"{self.base_url}/api/vehicles/test_truck_v2/signals",
            method="POST",
            payload={
                "signal_key": "221234",
                "command": "221234",
                "response_prefix": "621234",
                "name": "Presión Aux",
                "short_name": "Aux",
                "bix": 0,
                "bit_len": 16,
                "mul": 0.1,
                "round_digits": 1,
            },
        )
        self.assertEqual(st, 201)

        # Verificar test-decode
        st, dec = _http_json(
            f"{self.base_url}/api/signals/test-decode",
            method="POST",
            payload={
                "vehicle_slug": "test_truck_v2",
                "signal_key": "221234",
                "raw": "7E8 05 62 12 34 04 D2",
            },
        )
        self.assertEqual(st, 200)
        self.assertTrue(dec["ok"])
        self.assertEqual(dec["value"], 123.4)

        # Verificar catalog.json regenerado con el vehículo clonado
        with open(self.catalog_path, "r", encoding="utf-8") as fh:
            cat = json.load(fh)
        self.assertIn("test_truck_v2", cat["vehicles"])

        # Limpiar vehículo temporal
        st, _ = _http_json(f"{self.base_url}/api/vehicles/test_truck_v2", method="DELETE")
        self.assertEqual(st, 200)
        st, _ = _http_json(f"{self.base_url}/api/vehicles/test_truck", method="DELETE")
        self.assertEqual(st, 200)

    def test_vehicle_module_signal_put_and_delete_endpoints(self):
        # Crear vehículo derivado de generic_obd2
        st, created = _http_json(
            f"{self.base_url}/api/vehicles",
            method="POST",
            payload={
                "slug": "crud_edit_test",
                "name": "CRUD Edit Test",
                "make": "Toyota",
                "model": "Hilux",
                "year": 2022,
                "extends_slug": "generic_obd2",
            },
        )
        self.assertEqual(st, 201)
        self.assertEqual(created["vehicle"]["slug"], "crud_edit_test")

        # PUT vehículo: actualiza metadata y rechaza auto-herencia
        st, bad_upd = _http_json(
            f"{self.base_url}/api/vehicles/crud_edit_test",
            method="PUT",
            payload={"extends_slug": "crud_edit_test"},
        )
        self.assertEqual(st, 400)
        self.assertFalse(bad_upd["ok"])

        st, upd_veh = _http_json(
            f"{self.base_url}/api/vehicles/crud_edit_test",
            method="PUT",
            payload={"name": "CRUD Edit Test Updated", "engine": "1GD-FTV", "fuel_type": "diesel"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(upd_veh["vehicle"]["name"], "CRUD Edit Test Updated")
        self.assertEqual(upd_veh["vehicle"]["engine"], "1GD-FTV")

        # POST + PUT + DELETE módulo propio (y override de módulo heredado ECM)
        st, _ = _http_json(
            f"{self.base_url}/api/vehicles/crud_edit_test/modules",
            method="POST",
            payload={"code": "TCM", "name": "Transmisión", "tx_id": "7E1", "rx_id": "7E9", "protocol": "uds_iso14229"},
        )
        self.assertEqual(st, 201)

        st, upd_mod = _http_json(
            f"{self.base_url}/api/vehicles/crud_edit_test/modules/TCM",
            method="PUT",
            payload={"name": "Transmisión Automática 6AT", "discovery_status": "verified"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(upd_mod["module"]["name"], "Transmisión Automática 6AT")
        self.assertEqual(upd_mod["module"]["discovery_status"], "verified")

        # PUT sobre módulo heredado ECM crea override limpio en el hijo
        st, ov_mod = _http_json(
            f"{self.base_url}/api/vehicles/crud_edit_test/modules/ECM",
            method="PUT",
            payload={"name": "ECM Hilux Override"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(ov_mod["module"]["code"], "ECM")
        self.assertEqual(ov_mod["module"]["name"], "ECM Hilux Override")

        # POST + PUT + DELETE señal propia (y override de señal heredada 010C)
        st, _ = _http_json(
            f"{self.base_url}/api/vehicles/crud_edit_test/signals",
            method="POST",
            payload={"signal_key": "22ABCD", "command": "22ABCD", "name": "Temp Aceite AT", "unit": "°C"},
        )
        self.assertEqual(st, 201)

        st, upd_sig = _http_json(
            f"{self.base_url}/api/vehicles/crud_edit_test/signals/22ABCD",
            method="PUT",
            payload={"name": "Temp Aceite AT Editada", "validation_status": "verified"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(upd_sig["signal"]["name"], "Temp Aceite AT Editada")
        self.assertEqual(upd_sig["signal"]["validation_status"], "verified")

        st, ov_sig = _http_json(
            f"{self.base_url}/api/vehicles/crud_edit_test/signals/010C",
            method="PUT",
            payload={"name": "RPM Override"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(ov_sig["signal"]["signal_key"], "010C")
        self.assertEqual(ov_sig["signal"]["name"], "RPM Override")

        # DELETE señal propia OK, señal heredada no perteneciente retorna 400
        st, del_sig = _http_json(f"{self.base_url}/api/vehicles/crud_edit_test/signals/22ABCD", method="DELETE")
        self.assertEqual(st, 200)
        self.assertTrue(del_sig["ok"])

        st, del_inh_sig = _http_json(f"{self.base_url}/api/vehicles/crud_edit_test/signals/0105", method="DELETE")
        self.assertEqual(st, 400)
        self.assertFalse(del_inh_sig["ok"])

        # DELETE módulo propio OK
        st, del_mod = _http_json(f"{self.base_url}/api/vehicles/crud_edit_test/modules/TCM", method="DELETE")
        self.assertEqual(st, 200)
        self.assertTrue(del_mod["ok"])

        # DELETE generic_obd2 rechazado, DELETE crud_edit_test permitido
        st, del_root = _http_json(f"{self.base_url}/api/vehicles/generic_obd2", method="DELETE")
        self.assertEqual(st, 400)
        self.assertFalse(del_root["ok"])

        st, del_veh = _http_json(f"{self.base_url}/api/vehicles/crud_edit_test", method="DELETE")
        self.assertEqual(st, 200)
        self.assertTrue(del_veh["ok"])

    def test_demo_scanner_discover_exec_and_session_logs(self):
        # Conectar en modo demo
        st, conn = _http_json(
            f"{self.base_url}/api/connect",
            method="POST",
            payload={"mode": "demo", "vehicle_slug": "ssangyong_musso_2022_d22dtr"},
        )
        self.assertEqual(st, 200)
        self.assertTrue(conn["ok"])
        session_id = conn["obd"]["active_session_id"]
        self.assertIsNotNone(session_id)

        # Esperar al menos un ciclo del poller demo
        time.sleep(0.25)

        st, tel = _http_json(f"{self.base_url}/api/telemetry")
        self.assertEqual(st, 200)
        self.assertEqual(tel["status"]["mode"], "demo")
        self.assertIn("010C", tel["latest"])

        # Descubrimiento de ECUs en modo demo
        st, disc = _http_json(
            f"{self.base_url}/api/scanner/discover-ecus",
            method="POST",
            payload={"timeout_ms": 300},
        )
        self.assertEqual(st, 200)
        self.assertTrue(disc["ok"])
        self.assertEqual(disc["vin"], "KPA2022MUSSOD2201")
        rx_ids = [e["rx_id"] for e in disc["ecus"]]
        self.assertIn("7E8", rx_ids)
        self.assertIn("7E9", rx_ids)

        # Descubrimiento ampliado 11-bit (detecta ABS 7D0 -> 7D8 y persiste en perfil)
        st, disc_std = _http_json(
            f"{self.base_url}/api/scanner/discover-ecus",
            method="POST",
            payload={"scan_mode": "standard_can_11bit", "timeout_ms": 200},
        )
        self.assertEqual(st, 200)
        self.assertTrue(disc_std["ok"])
        self.assertEqual(disc_std["scan_mode"], "standard_can_11bit")
        std_rx = [e["rx_id"] for e in disc_std["ecus"]]
        self.assertIn("7D8", std_rx)

        # Descubrimiento 29-bit y KWP2000 sobre API
        st, disc_29 = _http_json(
            f"{self.base_url}/api/scanner/discover-ecus",
            method="POST",
            payload={"scan_mode": "can_29bit", "timeout_ms": 200},
        )
        self.assertEqual(st, 200)
        self.assertTrue(disc_29["ok"])
        self.assertIn("18DAF110", [e["rx_id"] for e in disc_29["ecus"]])

        st, disc_kwp = _http_json(
            f"{self.base_url}/api/scanner/discover-ecus",
            method="POST",
            payload={"scan_mode": "kwp2000_legacy", "timeout_ms": 200},
        )
        self.assertEqual(st, 200)
        self.assertTrue(disc_kwp["ok"])
        self.assertIn("10", [e["rx_id"] for e in disc_kwp["ecus"]])

        # Ejecutar función UDS Musso ident
        st, ident = _http_json(
            f"{self.base_url}/api/scanner/exec",
            method="POST",
            payload={"function_code": "musso_ecu_ident"},
        )
        self.assertEqual(st, 200)
        self.assertTrue(ident["ok"])
        decoded_vals = {
            item["signal_key"]: item["value"]
            for r in ident["results"]
            for item in r["decoded"]
            if item["type"] == "signal"
        }
        self.assertEqual(decoded_vals.get("22F190"), "KPA2022MUSSOD2201")
        self.assertEqual(decoded_vals.get("22F187"), "DCM62AP-SY22")

        # Ejecutar función UDS DTC read (1902AF)
        st, udtd = _http_json(
            f"{self.base_url}/api/scanner/exec",
            method="POST",
            payload={"function_code": "musso_uds_dtc_read"},
        )
        self.assertEqual(st, 200)
        self.assertTrue(udtd["ok"])
        dtc_items = [
            item["data"]
            for r in udtd["results"]
            for item in r["decoded"]
            if item["type"] == "uds_dtcs"
        ]
        self.assertEqual(len(dtc_items), 1)
        self.assertEqual(dtc_items[0]["dtcs"][0]["code"], "P0299")

        # Verificar raw_bus_logs y export de sesión
        st, raw_res = _http_json(f"{self.base_url}/api/sessions/{session_id}/raw")
        self.assertEqual(st, 200)
        self.assertGreater(len(raw_res["logs"]), 5)

        st, exp = _http_json(f"{self.base_url}/api/sessions/{session_id}/export")
        self.assertEqual(st, 200)
        self.assertGreater(len(exp["telemetry_samples"]), 0)

        st, _ = _http_json(f"{self.base_url}/api/disconnect", method="POST", payload={})
        self.assertEqual(st, 200)

    def test_demo_scanner_readiness_diesel_and_gasoline(self):
        # 1. Diesel / Musso
        st, conn = _http_json(
            f"{self.base_url}/api/connect",
            method="POST",
            payload={"mode": "demo", "vehicle_slug": "ssangyong_musso_2022_d22dtr"},
        )
        self.assertEqual(st, 200)
        self.assertTrue(conn["ok"])
        session_id = conn["obd"]["active_session_id"]

        st, rd = _http_json(
            f"{self.base_url}/api/scanner/readiness",
            method="POST",
            payload={"include_mode06": True, "include_mode09": True},
        )
        self.assertEqual(st, 200)
        self.assertTrue(rd["ok"])
        self.assertEqual(rd["ignition_type"], "compression")
        self.assertEqual(rd["fuel_type"], "Diesel")
        self.assertEqual(rd["fuel_type_code"], 4)
        self.assertTrue(rd["mil_on"])
        self.assertEqual(rd["dtc_count"], 1)
        self.assertIn("pm_filter", rd["readiness"]["since_clear"]["monitors"])
        self.assertEqual(rd["post_clear_history"]["0121"], 42)
        self.assertEqual(rd["post_clear_history"]["0130"], 30)
        self.assertEqual(rd["post_clear_history"]["0131"], 500)
        self.assertEqual(rd["post_clear_history"]["014D"], 85)
        self.assertEqual(rd["post_clear_history"]["014E"], 1000)
        self.assertGreaterEqual(len(rd["mode06"]["results"]), 2)
        self.assertEqual(rd["mode09"]["cvns"], ["A34F91C2"])
        self.assertEqual(len(rd["mode09"]["ipt_counters"]), 16)

        # Verificar que las transacciones se registraron en raw_bus_logs
        st, raw_res = _http_json(f"{self.base_url}/api/sessions/{session_id}/raw")
        self.assertEqual(st, 200)
        logged_cmds = {row["command"] for row in raw_res["logs"]}
        for expected_cmd in ("0101", "0141", "0151", "0600", "0906", "0908"):
            self.assertIn(expected_cmd, logged_cmds)

        # 2. Cambiar a generic_gasoline y verificar Spark + Gasoline
        st, sel = _http_json(
            f"{self.base_url}/api/vehicles/select",
            method="POST",
            payload={"slug": "generic_gasoline"},
        )
        self.assertEqual(st, 200)
        self.assertTrue(sel["ok"])

        st, rd_gas = _http_json(f"{self.base_url}/api/scanner/readiness")
        self.assertEqual(st, 200)
        self.assertTrue(rd_gas["ok"])
        self.assertEqual(rd_gas["ignition_type"], "spark")
        self.assertEqual(rd_gas["fuel_type"], "Gasoline")
        self.assertIn("catalyst", rd_gas["readiness"]["since_clear"]["monitors"])
        self.assertEqual(rd_gas["mode09"]["cvns"], ["4B821904"])

        st, _ = _http_json(f"{self.base_url}/api/disconnect", method="POST", payload={})
        self.assertEqual(st, 200)

    def test_app_version_and_apk_download_endpoints(self):
        self.assertEqual(StudioHandler.extensions_map.get(".apk"), "application/vnd.android.package-archive")

        with mock.patch.dict(os.environ, {"OBD_DISABLE_REMOTE_VERSION_CHECK": "1"}):
            st, body = _http_json(f"{self.base_url}/api/app-version")
        self.assertEqual(st, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["downloadUrl"], "./downloads/obd2-studio-debug.apk")
        self.assertIn("local", body)
        self.assertIn("remote", body)
        self.assertEqual(body["local"]["apkFilename"], "obd2-studio-debug.apk")
        self.assertIn("hasLocalApk", body)

        # Verificar parseo de metadata estructurada desde GitHub Release /releases/tags/latest
        fake_gh_payload = json.dumps({
            "tag_name": "latest",
            "html_url": "https://github.com/pgtoopx/obd2-studio/releases/tag/latest",
            "published_at": "2026-12-03T03:00:00Z",
            "body": "versionCode: 25\nversionName: 1.0.15\ncommit: abc1234\nbuiltAt: 2026-12-03T03:00:00Z\nsizeBytes: 4700000\n",
            "assets": [{
                "name": "obd2-studio-debug.apk",
                "size": 4700000,
                "browser_download_url": "https://github.com/pgtoopx/obd2-studio/releases/download/latest/obd2-studio-debug.apk",
            }],
        }).encode("utf-8")

        class _FakeResp:
            def read(self):
                return fake_gh_payload

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        import server as srv_mod
        import release_checker as rc_mod
        with mock.patch.dict(os.environ, {"OBD_DISABLE_REMOTE_VERSION_CHECK": "0"}):
            with mock.patch.dict(srv_mod._remote_release_cache, {"fetched_at": 0.0, "data": None, "key": None}):
                with mock.patch("server.urlopen", return_value=_FakeResp()):
                    st_gh, body_gh = _http_json(f"{self.base_url}/api/app-version")
        self.assertEqual(st_gh, 200)
        self.assertEqual(body_gh["remote"]["versionCode"], 25)
        self.assertEqual(body_gh["remote"]["versionName"], "1.0.15")
        self.assertEqual(body_gh["remote"]["commit"], "abc1234")
        self.assertEqual(body_gh["remote"]["sizeBytes"], 4700000)
        self.assertEqual(body_gh["remote"]["source"], "github")

        # ?refresh=1 debe omitir la caché y volver a consultar GitHub
        updated_gh_payload = json.dumps({
            "tag_name": "latest",
            "html_url": "https://github.com/pgtoopx/obd2-studio/releases/tag/latest",
            "published_at": "2026-12-24T05:00:00Z",
            "body": "versionCode: 26\nversionName: 1.0.16\ncommit: def5678\nbuiltAt: 2026-12-24T05:00:00Z\nsizeBytes: 4800000\n",
            "assets": [{
                "name": "obd2-studio-debug.apk",
                "size": 4800000,
                "browser_download_url": "https://github.com/pgtoopx/obd2-studio/releases/download/latest/obd2-studio-debug.apk",
            }],
        }).encode("utf-8")

        class _FakeRespUpdated:
            def read(self):
                return updated_gh_payload

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        cached_entry = dict(body_gh["remote"])
        with mock.patch.dict(os.environ, {"OBD_DISABLE_REMOTE_VERSION_CHECK": "0"}):
            with mock.patch.dict(
                rc_mod._remote_release_cache,
                {"fetched_at": rc_mod.time.monotonic(), "data": cached_entry, "key": "pgtoopx/obd2-studio:latest"},
            ):
                with mock.patch.object(srv_mod, "urlopen", return_value=_FakeRespUpdated()) as mock_open:
                    st_cached, body_cached = _http_json(f"{self.base_url}/api/app-version")
                    self.assertEqual(st_cached, 200)
                    self.assertEqual(body_cached["remote"]["versionCode"], 25)
                    self.assertEqual(mock_open.call_count, 0)

                    st_ref, body_ref = _http_json(f"{self.base_url}/api/app-version?refresh=1")
                    self.assertEqual(st_ref, 200)
                    self.assertEqual(body_ref["remote"]["versionCode"], 26)
                    self.assertEqual(body_ref["remote"]["versionName"], "1.0.16")
                    self.assertEqual(mock_open.call_count, 1)

        # 1. Cuando existe APK local en disco, responde 200 con MIME de Android APK
        dummy_apk = os.path.join(self.tmp.name, "dummy-obd2.apk")
        dummy_bytes = b"PK\x03\x04dummy-apk-payload"
        with open(dummy_apk, "wb") as fh:
            fh.write(dummy_bytes)

        with mock.patch("server.get_local_apk_candidates", return_value=[dummy_apk]):
            with urlopen(f"{self.base_url}/downloads/obd2-studio-debug.apk", timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.headers.get("Content-Type"), "application/vnd.android.package-archive")
                self.assertIn("obd2-studio-debug.apk", resp.headers.get("Content-Disposition", ""))
                self.assertEqual(resp.read(), dummy_bytes)

        # 2. Cuando no existe APK local (ej. despliegue Cloud), redirige 302 a GitHub Releases latest
        missing_apk = os.path.join(self.tmp.name, "missing-obd2.apk")
        with mock.patch("server.get_local_apk_candidates", return_value=[missing_apk]):
            for route in ("/downloads/obd2-studio-debug.apk", "/downloads/obd2-studio.apk"):
                conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
                try:
                    conn.request("GET", route)
                    resp = conn.getresponse()
                    resp.read()
                    self.assertEqual(resp.status, 302)
                    self.assertEqual(
                        resp.getheader("Location"),
                        "https://github.com/pgtoopx/obd2-studio/releases/latest/download/obd2-studio-debug.apk",
                    )
                    self.assertEqual(resp.getheader("Cache-Control"), "no-store")
                finally:
                    conn.close()


class TestStandardBlock1Decoders(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "block1.db")
        self.db = StudioDB(db_path=self.db_path)
        self.db.seed_defaults(custom_views_path=os.path.join(self.tmp.name, "missing.json"))

    def tearDown(self):
        self.tmp.cleanup()

    def test_decode_im_readiness_spark_and_compression(self):
        # Spark: MIL ON, 2 DTCs (0x82), continuous all supported (0x07), EVAP+O2+EGR supported (0xA4), EVAP incomplete (0x04)
        spark = decode_im_readiness(["82", "07", "A4", "04"], ["00", "07", "A4", "20"])
        self.assertTrue(spark["ok"])
        self.assertTrue(spark["mil_on"])
        self.assertEqual(spark["dtc_count"], 2)
        self.assertEqual(spark["ignition_type"], "spark")
        sc_m = spark["since_clear"]["monitors"]
        self.assertTrue(sc_m["misfire"]["ready"])
        self.assertEqual(sc_m["evap_system"]["status"], "not_ready")
        self.assertEqual(sc_m["o2_sensor"]["status"], "ready")
        self.assertEqual(sc_m["catalyst"]["status"], "na")
        tc_m = spark["this_cycle"]["monitors"]
        self.assertEqual(spark["this_cycle"]["ignition_type"], "spark")
        self.assertEqual(tc_m["o2_sensor"]["status"], "not_ready")

        # Compression / Diesel: MIL OFF, 0 DTCs, continuous+compression bit (0x0F), NMHC+Boost+PM+EGR (0xC9), PM pending (0x40)
        diesel = decode_im_readiness(["41", "01", "00", "0F", "C9", "40"], ["41", "41", "00", "0F", "C9", "00"])
        self.assertTrue(diesel["ok"])
        self.assertFalse(diesel["mil_on"])
        self.assertEqual(diesel["dtc_count"], 0)
        self.assertEqual(diesel["ignition_type"], "compression")
        dm = diesel["since_clear"]["monitors"]
        self.assertEqual(dm["nmhc_catalyst"]["status"], "ready")
        self.assertEqual(dm["boost_pressure"]["status"], "ready")
        self.assertEqual(dm["pm_filter"]["status"], "not_ready")
        self.assertEqual(dm["egr_vvt"]["status"], "ready")
        self.assertEqual(dm["nox_scr_monitor"]["status"], "na")
        self.assertEqual(diesel["this_cycle"]["monitors"]["pm_filter"]["status"], "ready")

    def test_decode_mode06_results_and_supported_mids(self):
        bm = decode_mode06_results(["46", "00", "C0", "00", "00", "01"])
        self.assertTrue(bm["ok"])
        self.assertEqual(bm["supported_mids"], ["01", "02", "20"])

        # Record 1: MID 01, TID 05, UASID 10 (ms * 1), val=45, min=0, max=120 -> PASS
        # Record 2: MID 21, TID 80, UASID 81 (signed count * 1), val=-5 (0xFFFB), min=0, max=100 -> FAIL
        res = decode_mode06_results([
            "46",
            "01", "05", "10", "00", "2D", "00", "00", "00", "78",
            "21", "80", "81", "FF", "FB", "00", "00", "00", "64",
        ])
        self.assertTrue(res["ok"])
        self.assertEqual(len(res["results"]), 2)
        r0, r1 = res["results"]
        self.assertEqual((r0["mid"], r0["tid"], r0["uasid"]), ("01", "05", "10"))
        self.assertEqual((r0["value"], r0["min"], r0["max"], r0["passed"]), (45, 0, 120, True))
        self.assertEqual((r1["mid"], r1["tid"], r1["uasid"]), ("21", "80", "81"))
        self.assertEqual((r1["value"], r1["min"], r1["max"], r1["passed"]), (-5, 0, 100, False))

    def test_decode_mode09_cvn_and_ipt(self):
        cvn = decode_mode09_cvn(["49", "06", "02", "A3", "4F", "91", "C2", "01", "02", "03", "04"])
        self.assertTrue(cvn["ok"])
        self.assertEqual(cvn["count"], 2)
        self.assertEqual(cvn["cvns"], ["A34F91C2", "01020304"])

        ipt = decode_mode09_ipt(["49", "08", "04", "00", "64", "01", "00", "00", "32", "00", "40"])
        self.assertTrue(ipt["ok"])
        self.assertEqual(ipt["nodi"], 4)
        self.assertEqual(len(ipt["counters"]), 4)
        self.assertEqual(ipt["counters"][0]["code"], "OBDCOND")
        self.assertEqual(ipt["counters"][0]["value"], 100)
        self.assertEqual(ipt["counters"][1]["code"], "IGNCNTR")
        self.assertEqual(ipt["counters"][1]["value"], 256)
        self.assertEqual(ipt["counters"][2]["code"], "CATCOMP1")
        self.assertEqual(ipt["counters"][2]["value"], 50)

    def test_fuel_type_fuel_system_and_gasoline_signals(self):
        obd2 = self.db.resolve_vehicle_profile("generic_obd2")
        obd2_sigs = {s["signal_key"]: s for s in obd2["signals"]}
        self.assertEqual(decode_signal(obd2_sigs["0151"], ["01"]), "Gasoline")
        self.assertEqual(decode_signal(obd2_sigs["0151"], ["04"]), "Diesel")
        self.assertEqual(decode_signal(obd2_sigs["0151"], ["11"]), "Hybrid Gasoline")
        self.assertEqual(decode_signal(obd2_sigs["0103"], ["02", "00"]), "Closed loop (O2 sensor feedback)")
        self.assertIn("Open loop", decode_signal(obd2_sigs["0103"], ["05", "00"]))
        self.assertEqual(decode_signal(obd2_sigs["0130"], ["1E"]), 30)
        self.assertEqual(decode_signal(obd2_sigs["014D"], ["00", "55"]), 85)
        self.assertEqual(decode_signal(obd2_sigs["014E"], ["03", "E8"]), 1000)

        gas = self.db.resolve_vehicle_profile("generic_gasoline")
        gas_sigs = {s["signal_key"]: s for s in gas["signals"]}
        self.assertEqual(decode_signal(gas_sigs["0106"], ["80"]), 0.0)
        self.assertEqual(decode_signal(gas_sigs["0106"], ["83"]), 2.3)
        self.assertEqual(decode_signal(gas_sigs["0107"], ["7E"]), -1.6)
        self.assertEqual(decode_signal(gas_sigs["0108"], ["00"]), -100.0)
        self.assertEqual(decode_signal(gas_sigs["010E"], ["9A"]), 13.0)
        self.assertEqual(decode_signal(gas_sigs["0114"], ["8C", "80"]), 0.7)
        self.assertEqual(decode_signal(gas_sigs["0124"], ["80", "00", "80", "00"]), 1.0)

        obd2_funcs = {f["code"]: f for f in obd2["functions"]}
        self.assertIn("im_readiness", obd2_funcs)
        self.assertIn("mode06_monitors", obd2_funcs)
        self.assertIn("0906", obd2_funcs["ecu_identification"]["commands"])
        self.assertIn("0908", obd2_funcs["ecu_identification"]["commands"])

        gas_funcs = {f["code"]: f for f in gas["functions"]}
        for pid in ("0103", "0106", "0107", "010E", "0114", "0124"):
            self.assertIn(pid, gas_funcs["live_fuel_ignition"]["watch_ids"])


class TestStandardBlock3Uds(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "block3.db")
        self.db = StudioDB(db_path=self.db_path)
        self.db.seed_defaults(custom_views_path=os.path.join(self.tmp.name, "missing.json"))

    def tearDown(self):
        self.tmp.cleanup()

    def test_iso14229_ident_dids_and_read_ecu_ident_sheet(self):
        expected_dids = {
            "F180", "F181", "F182", "F186", "F187", "F188",
            "F189", "F18A", "F18B", "F18C", "F190", "F191",
            "F192", "F194", "F195", "F197", "F19D", "F19E",
        }
        self.assertEqual(set(ISO14229_IDENT_DIDS.keys()), expected_dids)

        sent_cmds = []

        def fake_tx(cmd, _t=400):
            c = cmd.strip().upper()
            sent_cmds.append(c)
            if c.startswith("AT") or c == "1003":
                return "7E8 06 50 03 00 32 01 F4" if c == "1003" else "OK"
            if c == "22F186":
                return "7E8 04 62 F1 86 03"
            if c == "22F18B":
                return "7E8 07 62 F1 8B 20 22 04 18"
            if c == "22F190":
                return "7E8 10 14 62 F1 90 4B 50 41\n7E8 21 32 30 32 32 4D 55 53\n7E8 22 53 4F 44 32 32 30 31"
            if c == "22F187":
                return "7E8 10 0F 62 F1 87 44 43 4D\n7E8 21 36 32 41 50 2D 53 59\n7E8 22 32 32 00 00 00 00 00"
            return "7E8 03 7F 22 31"

        res = read_ecu_ident_sheet(
            fake_tx,
            {"code": "ECM", "tx_id": "7E0", "rx_id": "7E8"},
            session_cmd="1003",
        )
        self.assertTrue(res["ok"])
        self.assertIn("1003", sent_cmds)
        self.assertEqual(res["supported_count"], 4)
        self.assertEqual(res["unsupported_count"], 14)
        self.assertEqual(res["values"]["F186"], "Extended Diagnostic Session (0x03)")
        self.assertEqual(res["values"]["F18B"], "20 22 04 18")
        self.assertEqual(res["values"]["F190"], "KPA2022MUSSOD2201")
        self.assertEqual(res["values"]["F187"], "DCM62AP-SY22")
        f182 = next(d for d in res["dids"] if d["did"] == "F182")
        self.assertFalse(f182["ok"])
        self.assertEqual(f182["nrc"]["nrc"], "31")

    def test_decode_uds_snapshot_and_extended_data(self):
        # 59 04 P0299 (02 99 00) status 2F, rec 01, 3 DIDs: F40C (26 48 -> 2450), F40D (52 -> 82), F405 (84 -> 92)
        snap = decode_uds_snapshot([
            "59", "04", "02", "99", "00", "2F",
            "01", "03",
            "F4", "0C", "26", "48",
            "F4", "0D", "52",
            "F4", "05", "84",
        ])
        self.assertTrue(snap["ok"])
        self.assertEqual(snap["code"], "P0299")
        self.assertEqual(snap["status_hex"], "2F")
        self.assertEqual(len(snap["records"]), 1)
        items = {it["did"]: it for it in snap["records"][0]["items"]}
        self.assertEqual(items["F40C"]["value"], 2450)
        self.assertEqual(items["F40D"]["value"], 82)
        self.assertEqual(items["F405"]["value"], 92)

        # Snapshot usando signal_catalog custom DID 221234 (2 bytes / 10.0)
        custom_snap = decode_uds_snapshot(
            ["59", "04", "02", "99", "00", "2F", "01", "01", "12", "34", "01", "F4"],
            signal_catalog=[{
                "signal_key": "221234",
                "command": "221234",
                "name": "Rail Custom",
                "unit": "bar",
                "bix": 0,
                "bit_len": 16,
                "div": 10.0,
                "min_bytes": 2,
            }],
        )
        self.assertTrue(custom_snap["ok"])
        self.assertEqual(custom_snap["records"][0]["items"][0]["value"], 50.0)
        self.assertEqual(custom_snap["records"][0]["items"][0]["unit"], "bar")

        # 59 06 P0299 (02 99 00) status 2F, rec 01 data 03 0A 01
        ext = decode_uds_extended_data(["59", "06", "02", "99", "00", "2F", "01", "03", "0A", "01"])
        self.assertTrue(ext["ok"])
        self.assertEqual(ext["code"], "P0299")
        self.assertEqual(ext["records"][0]["record_number"], "01")
        self.assertEqual(ext["records"][0]["data_hex"], "03 0A 01")
        self.assertEqual(ext["records"][0]["bytes"], [3, 10, 1])

    def test_sweep_uds_dids_and_record_captured_dids_protects_verified(self):
        bad = sweep_uds_dids(lambda c, t=0: "NO DATA", None, start_did="F190", end_did="F180", delay_ms=0)
        self.assertFalse(bad["ok"])

        def fake_sweep_tx(cmd, _t=400):
            c = cmd.strip().upper()
            if c.startswith("AT"):
                return "OK"
            if c == "22F180":
                return "7E8 10 0B 62 F1 80 42 4F 4F\n7E8 21 54 2D 4F 4B 31 00 00"
            if c == "22F181":
                return "7E8 07 62 F1 81 41 50 50 31"
            if c == "22F186":
                return "7E8 04 62 F1 86 01"
            return "7E8 03 7F 22 31"

        sw = sweep_uds_dids(
            fake_sweep_tx,
            {"code": "ECM", "tx_id": "7E0", "rx_id": "7E8"},
            start_did="F180",
            end_did="F186",
            delay_ms=0,
            max_count=256,
        )
        self.assertTrue(sw["ok"])
        self.assertEqual(sw["scanned_count"], 7)
        self.assertEqual(sw["hit_count"], 3)
        self.assertEqual(sw["nrc_count"], 4)
        self.assertEqual([h["did"] for h in sw["hits"]], ["F180", "F181", "F186"])
        self.assertEqual(sw["hits"][0]["ascii_preview"], "BOOT-OK1")

        # Truncate cap test (>256 requested capped at 256)
        sw_cap = sweep_uds_dids(
            lambda c, t=0: "OK" if c.startswith("AT") else "7E8 03 7F 22 31",
            {"code": "ECM", "tx_id": "7E0", "rx_id": "7E8"},
            start_did="F000",
            end_did="F200",
            delay_ms=0,
            max_count=500,
        )
        self.assertTrue(sw_cap["ok"])
        self.assertTrue(sw_cap["truncated"])
        self.assertEqual(sw_cap["scanned_count"], 256)
        self.assertEqual(sw_cap["end_did"], "F0FF")

        # Verified signal protection in SQLite
        slug = "ssangyong_musso_2022_d22dtr"
        self.db.upsert_signal(slug, {
            "signal_key": "22F180",
            "module_code": "ECM",
            "command": "22F180",
            "response_prefix": "62F180",
            "name": "Boot Verificado Manual",
            "short_name": "BootVer",
            "special_decoder": "ascii",
            "validation_status": "verified",
            "access_mode": "read_only",
            "source": "user",
        })

        rec = self.db.record_captured_dids(slug, "ECM", sw["hits"])
        self.assertTrue(rec["ok"])
        self.assertIn("22F180", rec["skipped_verified"])
        self.assertIn("22F181", rec["inserted"])
        self.assertIn("22F186", rec["inserted"])

        prof = self.db.resolve_vehicle_profile(slug)
        sigs = {s["signal_key"]: s for s in prof["signals"]}
        self.assertEqual(sigs["22F180"]["validation_status"], "verified")
        self.assertEqual(sigs["22F180"]["name"], "Boot Verificado Manual")
        self.assertEqual(sigs["22F180"]["source"], "user")
        self.assertEqual(sigs["22F181"]["validation_status"], "captured")
        self.assertEqual(sigs["22F181"]["access_mode"], "read_only")
        self.assertEqual(sigs["22F181"]["source"], "did_sweep")


class TestIntegrationServerBlock3(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.db_path = os.path.join(cls.tmp.name, "int3.db")
        cls.catalog_path = os.path.join(cls.tmp.name, "catalog.json")
        cls.db = StudioDB(db_path=cls.db_path)
        cls.db.seed_defaults(custom_views_path=os.path.join(cls.tmp.name, "missing_views.json"))
        cls.db.export_catalog_json(cls.catalog_path)
        cls.bridge = OBDBridge(db=cls.db)

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
        cls.server.studio_db = cls.db
        cls.server.studio_bridge = cls.bridge
        cls.server.catalog_path = cls.catalog_path
        cls.port = cls.server.server_address[1]
        cls.base_url = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.bridge.disconnect()
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def test_block3_http_endpoints_and_koeo_guard(self):
        st, conn = _http_json(
            f"{self.base_url}/api/connect",
            method="POST",
            payload={"mode": "demo", "vehicle_slug": "ssangyong_musso_2022_d22dtr"},
        )
        self.assertEqual(st, 200)
        self.assertTrue(conn["ok"])
        session_id = conn["obd"]["active_session_id"]

        # 1. Ident Sheet (F180..F19E)
        st, sheet = _http_json(
            f"{self.base_url}/api/scanner/ident-sheet",
            method="POST",
            payload={"module_code": "ECM"},
        )
        self.assertEqual(st, 200)
        self.assertTrue(sheet["ok"])
        self.assertEqual(sheet["values"]["F190"], "KPA2022MUSSOD2201")
        self.assertEqual(sheet["values"]["F180"], "BOOT-DCM62-100")
        self.assertEqual(sheet["values"]["F181"], "APP-D22DTR-2204")
        self.assertEqual(sheet["values"]["F186"], "Extended Diagnostic Session (0x03)")
        self.assertEqual(sheet["values"]["F197"], "Delphi DCM6.2AP")
        self.assertEqual(sheet["values"]["F19E"], "ODX_DCM62AP_Q200")

        # 2. Module DTCs Detailed (19 02 + 19 04 + 19 06)
        st, dtcs_res = _http_json(
            f"{self.base_url}/api/scanner/module-dtcs",
            method="POST",
            payload={"module_code": "ECM", "include_details": True},
        )
        self.assertEqual(st, 200)
        self.assertTrue(dtcs_res["ok"])
        self.assertEqual(len(dtcs_res["dtcs"]), 1)
        d0 = dtcs_res["dtcs"][0]
        self.assertEqual(d0["code"], "P0299")
        self.assertTrue(d0["snapshot"]["ok"])
        snap_items = {it["did"]: it for it in d0["snapshot"]["records"][0]["items"]}
        self.assertEqual(snap_items["F40C"]["value"], 2450)
        self.assertEqual(snap_items["F40D"]["value"], 82)
        self.assertTrue(d0["extended_data"]["ok"])
        self.assertEqual(d0["extended_data"]["records"][0]["data_hex"], "03 0A 01")

        # 3. Clear Module DTCs KOEO guard (010C > 0 RPM -> blocked unless force=True)
        st, clr_blocked = _http_json(
            f"{self.base_url}/api/scanner/module-clear-dtcs",
            method="POST",
            payload={"module_code": "ECM", "force": False},
        )
        self.assertEqual(st, 200)
        self.assertFalse(clr_blocked["ok"])
        self.assertTrue(clr_blocked["koeo_warning"])
        self.assertGreater(clr_blocked["rpm"], 0)

        # Force clear -> 54
        st, clr_ok = _http_json(
            f"{self.base_url}/api/scanner/module-clear-dtcs",
            method="POST",
            payload={"module_code": "ECM", "force": True},
        )
        self.assertEqual(st, 200)
        self.assertTrue(clr_ok["ok"])
        self.assertIn("54", clr_ok["message"])

        # Re-read DTCs -> 0
        st, dtcs_after = _http_json(
            f"{self.base_url}/api/scanner/module-dtcs",
            method="POST",
            payload={"module_code": "ECM", "include_details": True},
        )
        self.assertEqual(st, 200)
        self.assertEqual(len(dtcs_after["dtcs"]), 0)

        # 4. DID Sweep + save_to_catalog
        st, sweep_res = _http_json(
            f"{self.base_url}/api/scanner/did-sweep",
            method="POST",
            payload={
                "module_code": "ECM",
                "start_did": "F180",
                "end_did": "F19F",
                "delay_ms": 0,
                "max_count": 64,
                "save_to_catalog": True,
            },
        )
        self.assertEqual(st, 200)
        self.assertTrue(sweep_res["ok"])
        self.assertEqual(sweep_res["scanned_count"], 32)
        self.assertGreaterEqual(sweep_res["hit_count"], 15)
        self.assertGreater(sweep_res["nrc_count"], 0)
        self.assertIn("22F180", sweep_res["saved_catalog"]["inserted"])

        with open(self.catalog_path, "r", encoding="utf-8") as fh:
            cat_json = json.load(fh)
        musso_sigs = {
            s["signal_key"]: s
            for s in cat_json["vehicles"]["ssangyong_musso_2022_d22dtr"]["signals"]
        }
        self.assertEqual(musso_sigs["22F180"]["validation_status"], "captured")
        self.assertEqual(musso_sigs["22F180"]["source"], "did_sweep")
        self.assertEqual(musso_sigs["010C"]["validation_status"], "verified")

        # Verify raw_bus_logs contains 22F180, 1904, 1906, 14FFFFFF
        st, raw_res = _http_json(f"{self.base_url}/api/sessions/{session_id}/raw")
        self.assertEqual(st, 200)
        logged_cmds = {row["command"] for row in raw_res["logs"]}
        self.assertIn("22F180", logged_cmds)
        self.assertIn("14FFFFFF", logged_cmds)

        st, _ = _http_json(f"{self.base_url}/api/disconnect", method="POST", payload={})
        self.assertEqual(st, 200)


class TestBlock4AutoDetectAndReplay(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.db_path = os.path.join(cls.tmp.name, "int4.db")
        cls.catalog_path = os.path.join(cls.tmp.name, "catalog.json")
        cls.db = StudioDB(db_path=cls.db_path)
        cls.db.seed_defaults(custom_views_path=os.path.join(cls.tmp.name, "missing_views.json"))
        cls.db.export_catalog_json(cls.catalog_path)
        cls.bridge = OBDBridge(db=cls.db)

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
        cls.server.studio_db = cls.db
        cls.server.studio_bridge = cls.bridge
        cls.server.catalog_path = cls.catalog_path
        cls.port = cls.server.server_address[1]
        cls.base_url = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.bridge.disconnect()
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def test_vin_pattern_schema_migration_upsert_and_catalog(self):
        musso = self.db.resolve_vehicle_profile("ssangyong_musso_2022_d22dtr")
        self.assertEqual(musso["vin_pattern"], "KPA,KPT")

        with open(self.catalog_path, "r", encoding="utf-8") as fh:
            cat = json.load(fh)
        self.assertEqual(cat["vehicles"]["ssangyong_musso_2022_d22dtr"]["vin_pattern"], "KPA,KPT")

        upserted = self.db.upsert_vehicle({
            "slug": "custom_vw_amarok",
            "name": "VW Amarok V6",
            "fuel_type": "diesel",
            "vin_pattern": "WV1,8AW",
            "extends_slug": "generic_diesel",
        })
        self.assertEqual(upserted["vin_pattern"], "WV1,8AW")
        upserted2 = self.db.upsert_vehicle({
            "slug": "custom_vw_amarok",
            "vin_pattern": "WV1,8AW,WV2",
        })
        self.assertEqual(upserted2["vin_pattern"], "WV1,8AW,WV2")

        # Safe migration from legacy schema lacking vehicles.vin_pattern and diagnostic_sessions.vin
        import sqlite3
        legacy_db_path = os.path.join(self.tmp.name, "legacy.db")
        conn = sqlite3.connect(legacy_db_path)
        try:
            with conn:
                conn.executescript("""
                    CREATE TABLE vehicles (
                        slug TEXT PRIMARY KEY,
                        name TEXT NOT NULL,
                        make TEXT,
                        model TEXT,
                        year INTEGER,
                        engine TEXT,
                        fuel_type TEXT NOT NULL DEFAULT 'universal',
                        extends_slug TEXT,
                        default_protocol TEXT NOT NULL DEFAULT 'obd2_j1979',
                        description TEXT,
                        is_builtin INTEGER NOT NULL DEFAULT 0,
                        is_active INTEGER NOT NULL DEFAULT 0,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    );
                    INSERT INTO vehicles VALUES (
                        'ssangyong_musso_2022_d22dtr', 'Musso', 'SsangYong', 'Musso', 2022,
                        'D22DTR', 'diesel', 'generic_diesel', 'uds_iso14229', '', 1, 1, '2025-01-01', '2025-01-01'
                    );
                    CREATE TABLE diagnostic_sessions (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        vehicle_slug TEXT,
                        connection_id INTEGER,
                        mode TEXT NOT NULL,
                        adapter_version TEXT,
                        protocol TEXT,
                        status TEXT NOT NULL DEFAULT 'active',
                        started_at TEXT NOT NULL,
                        ended_at TEXT,
                        summary_json TEXT NOT NULL DEFAULT '{}'
                    );
                """)
        finally:
            conn.close()
        migrated = StudioDB(db_path=legacy_db_path)
        migrated.seed_defaults(custom_views_path=os.path.join(self.tmp.name, "missing_views.json"))
        m_musso = migrated.resolve_vehicle_profile("ssangyong_musso_2022_d22dtr")
        self.assertEqual(m_musso["vin_pattern"], "KPA,KPT")

    def test_match_vehicle_profile_cascade(self):
        profiles = {v["slug"]: v for v in self.db.list_vehicles()}

        r_vin = match_vehicle_profile(profiles, vin="KPA2022MUSSOD2201", fuel_type_code=1)
        self.assertEqual(r_vin["slug"], "ssangyong_musso_2022_d22dtr")
        self.assertEqual(r_vin["confidence"], "vin_pattern")

        r_vin2 = match_vehicle_profile(profiles, vin="KPT99887766554433")
        self.assertEqual(r_vin2["slug"], "ssangyong_musso_2022_d22dtr")
        self.assertEqual(r_vin2["confidence"], "vin_pattern")

        r_diesel = match_vehicle_profile(profiles, vin="1HGCM82633A004352", fuel_type_code=4, ignition_type="spark")
        self.assertEqual(r_diesel["slug"], "generic_diesel")
        self.assertEqual(r_diesel["confidence"], "fuel_type")

        r_gas = match_vehicle_profile(profiles, vin="1HGCM82633A004352", fuel_type_code=1)
        self.assertEqual(r_gas["slug"], "generic_gasoline")
        self.assertEqual(r_gas["confidence"], "fuel_type")

        r_hyb = match_vehicle_profile(profiles, fuel_type_code=17)
        self.assertEqual(r_hyb["slug"], "generic_gasoline")
        self.assertEqual(r_hyb["confidence"], "fuel_type")

        r_ign_comp = match_vehicle_profile(profiles, ignition_type="compression")
        self.assertEqual(r_ign_comp["slug"], "generic_diesel")
        self.assertEqual(r_ign_comp["confidence"], "ignition_type")

        r_ign_spark = match_vehicle_profile(profiles, ignition_type="spark")
        self.assertEqual(r_ign_spark["slug"], "generic_gasoline")
        self.assertEqual(r_ign_spark["confidence"], "ignition_type")

        r_fb = match_vehicle_profile(profiles)
        self.assertEqual(r_fb["slug"], "generic_obd2")
        self.assertEqual(r_fb["confidence"], "fallback")

    def test_http_auto_detect_and_session_replay(self):
        # 1. Connect in demo as generic_obd2 -> auto-detect should detect gasoline (0151=01) and update session VIN
        st, conn = _http_json(
            f"{self.base_url}/api/connect",
            method="POST",
            payload={"mode": "demo", "vehicle_slug": "generic_obd2"},
        )
        self.assertEqual(st, 200)
        self.assertTrue(conn["ok"])
        demo_sid = conn["obd"]["active_session_id"]

        st, det = _http_json(
            f"{self.base_url}/api/scanner/auto-detect",
            method="POST",
            payload={"apply_profile": True},
        )
        self.assertEqual(st, 200)
        self.assertTrue(det["ok"])
        self.assertEqual(det["vin"], "1HGCM82633A004352")
        self.assertEqual(det["fuel_type_code"], 1)
        self.assertEqual(det["ignition_type"], "spark")
        self.assertEqual(det["matched_slug"], "generic_gasoline")
        self.assertEqual(det["confidence"], "fuel_type")
        self.assertTrue(det["applied"])

        st, sess_after = _http_json(f"{self.base_url}/api/sessions/{demo_sid}")
        self.assertEqual(st, 200)
        self.assertEqual(sess_after["session"]["vin"], "1HGCM82633A004352")

        _http_json(f"{self.base_url}/api/disconnect", method="POST", payload={})

        # 2. Seed a recorded SQLite session and play it back via POST /api/sessions/<id>/replay
        rec_sid = self.db.create_session(
            vehicle_slug="generic_obd2",
            mode="live",
            adapter_version="ELM327 v1.5",
            protocol="ISO 15765-4 CAN (11 bit, 500 kbaud)",
        )
        vin_hex = " ".join(f"{ord(c):02X}" for c in "KPA2022MUSSOD2201")
        part_hex = " ".join(f"{ord(c):02X}" for c in "DCM62AP-SY22")
        # Build ATH1 multi-frame for 0902 (49 02 01 + 17 bytes = 20 bytes)
        p_vin = ["49", "02", "01"] + [f"{ord(c):02X}" for c in "KPA2022MUSSOD2201"]
        vin_ath1 = "\n".join([
            f"7E8 10 14 {' '.join(p_vin[:6])}",
            f"7E8 21 {' '.join(p_vin[6:13])}",
            f"7E8 22 {' '.join(p_vin[13:20])} 00 00 00",
        ])
        p_part = ["62", "F1", "87"] + [f"{ord(c):02X}" for c in "DCM62AP-SY22"]
        part_ath1 = "\n".join([
            f"7E8 10 0F {' '.join(p_part[:6])}",
            f"7E8 21 {' '.join(p_part[6:13])}",
            f"7E8 22 {' '.join(p_part[13:])} 00 00 00 00 00",
        ])
        recorded_entries = [
            ("ECM", "010C", "7E8 04 41 0C 0C 80 00 00 00"),
            ("ECM", "010C", "7E8 04 41 0C 1F 40 00 00 00"),
            ("ECM", "0105", "7E8 03 41 05 7A 00 00 00 00"),
            ("ECM", "0101", "7E8 06 41 01 81 0F EB 00 00"),
            ("ECM", "0141", "7E8 06 41 41 00 0F EB 20 00"),
            ("ECM", "0151", "7E8 03 41 51 04 00 00 00 00"),
            ("ECM", "0902", vin_ath1),
            ("ECM", "22F187", part_ath1),
            ("ECM", "1902AF", "7E8 07 59 02 AF 02 99 00 2F"),
        ]
        for mod, cmd, raw in recorded_entries:
            self.db.log_raw_bus(rec_sid, cmd, raw, module_code=mod, tx_id="7DF", rx_id="7E8")
        self.db.log_telemetry_batch(rec_sid, [
            {"signal_key": "0123", "value": 310.5, "unit": "bar", "raw_hex": "0C 21"},
        ])
        self.db.close_session(rec_sid)

        st, rep = _http_json(
            f"{self.base_url}/api/sessions/{rec_sid}/replay",
            method="POST",
            payload={"replay_readonly": True},
        )
        self.assertEqual(st, 200)
        self.assertTrue(rep["ok"])
        self.assertEqual(rep["obd"]["mode"], "replay")
        self.assertEqual(rep["obd"]["replay_session_id"], rec_sid)
        self.assertIsNone(rep["obd"]["active_session_id"])

        # Sequential cycling on send_raw for (ECM, 010C)
        st, r1 = _http_json(f"{self.base_url}/api/raw", method="POST", payload={"cmd": "010C"})
        self.assertEqual(st, 200)
        self.assertIn("0C 80", r1["raw"])
        st, r2 = _http_json(f"{self.base_url}/api/raw", method="POST", payload={"cmd": "010C"})
        self.assertEqual(st, 200)
        self.assertIn("1F 40", r2["raw"])

        # Readiness & exec_function in replay mode
        st, rd = _http_json(
            f"{self.base_url}/api/scanner/readiness",
            method="POST",
            payload={"include_mode06": False, "include_mode09": False},
        )
        self.assertEqual(st, 200)
        self.assertTrue(rd["ok"])
        self.assertEqual(rd["ignition_type"], "compression")
        self.assertEqual(rd["fuel_type_code"], 4)

        st, ex = _http_json(
            f"{self.base_url}/api/scanner/exec",
            method="POST",
            payload={"module_code": "ECM", "commands": ["22F187"]},
        )
        self.assertEqual(st, 200)
        self.assertTrue(ex["ok"])
        self.assertEqual(ex["results"][0]["cmd"], "22F187")
        self.assertEqual(bytes.fromhex("".join(ex["results"][0]["frames"][0]["payload"][3:])).decode("ascii"), "DCM62AP-SY22")

        # Auto-detect during replay resolves Musso from replayed 0902 KPA...
        st, det_rep = _http_json(
            f"{self.base_url}/api/scanner/auto-detect",
            method="POST",
            payload={"apply_profile": True},
        )
        self.assertEqual(st, 200)
        self.assertEqual(det_rep["matched_slug"], "ssangyong_musso_2022_d22dtr")
        self.assertEqual(det_rep["confidence"], "vin_pattern")

        # Ensure original session raw_bus_logs count was NOT overwritten or inflated
        st, rec_after = _http_json(f"{self.base_url}/api/sessions/{rec_sid}")
        self.assertEqual(st, 200)
        self.assertEqual(rec_after["session"]["raw_count"], len(recorded_entries))

        _http_json(f"{self.base_url}/api/disconnect", method="POST", payload={})


class TestCloudAndPortableJsonl(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.db_path = os.path.join(cls.tmp.name, "nested", "cloud_test.db")
        cls.catalog_path = os.path.join(cls.tmp.name, "catalog.json")
        cls.db = StudioDB(db_path=cls.db_path)
        cls.db.seed_defaults(custom_views_path=os.path.join(cls.tmp.name, "missing_views.json"))
        cls.db.export_catalog_json(cls.catalog_path)
        cls.bridge = OBDBridge(db=cls.db)

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
        cls.server.studio_db = cls.db
        cls.server.studio_bridge = cls.bridge
        cls.server.catalog_path = cls.catalog_path
        cls.port = cls.server.server_address[1]
        cls.base_url = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.bridge.disconnect()
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def test_obd_db_path_env_override_and_parent_dir_creation(self):
        nested_db = os.path.join(self.tmp.name, "env_dir", "sub", "override.db")
        prev = os.environ.get("OBD_DB_PATH")
        try:
            os.environ["OBD_DB_PATH"] = nested_db
            env_db = StudioDB()
            self.assertEqual(env_db.db_path, nested_db)
            self.assertTrue(os.path.isfile(nested_db))
        finally:
            if prev is None:
                os.environ.pop("OBD_DB_PATH", None)
            else:
                os.environ["OBD_DB_PATH"] = prev

    def test_import_jsonl_session_raw_bus_buffer_and_raw_bus_logs_formats(self):
        # 1. RawBusBuffer format
        raw_bus_buffer_lines = "\n".join([
            json.dumps({
                "ts": 1700000000.5,
                "iso_time": "2026-01-01T12:00:00Z",
                "module_code": "ECM",
                "tx_id": "7E0",
                "rx_id": "7E8",
                "cmd": "010C",
                "raw": "7E8 04 41 0C 0C 80 00 00 00",
                "assembled_hex": "41 0C 0C 80",
                "nrc": None,
                "latency_ms": 18,
            }),
            json.dumps({
                "ts": 1700000001.0,
                "iso_time": "2026-01-01T12:00:01Z",
                "module_code": "ECM",
                "tx_id": "7E0",
                "rx_id": "7E8",
                "cmd": "22F180",
                "raw": "7E8 03 7F 22 31 00 00 00 00",
                "assembled_hex": "7F 22 31",
                "nrc": {"nrc": "31", "description": "Request out of range"},
                "latency_ms": 25,
            }),
        ])
        res1 = self.db.import_jsonl_session(
            raw_bus_buffer_lines,
            filename="buffer_capture.jsonl",
            vehicle_slug="generic_obd2",
            vin="1HGCM82633A004352",
        )
        self.assertTrue(res1["ok"])
        self.assertEqual(res1["imported_count"], 2)
        sess1 = self.db.get_session(res1["session_id"])
        self.assertEqual(sess1["mode"], "imported_jsonl")
        self.assertEqual(sess1["status"], "closed")
        self.assertEqual(sess1["vin"], "1HGCM82633A004352")
        self.assertEqual(json.loads(sess1["summary_json"]), {
            "filename": "buffer_capture.jsonl",
            "imported_count": 2,
        })
        logs1 = self.db.get_session_raw_logs(res1["session_id"])
        self.assertEqual(len(logs1), 2)
        self.assertEqual(logs1[0]["command"], "010C")
        self.assertEqual(logs1[0]["raw_response"], "7E8 04 41 0C 0C 80 00 00 00")
        self.assertEqual(logs1[1]["status"], "nrc")
        self.assertEqual(logs1[1]["parsed"]["negative_responses"][0]["nrc"], "31")
        self.assertEqual(logs1[1]["parsed"]["latency_ms"], 25)

        # 2. raw_bus_logs format ({request_cmd, raw_response, ok, ...})
        raw_bus_logs_lines = "\n".join([
            json.dumps({
                "request_cmd": "0105",
                "raw_response": "7E8 03 41 05 7A 00 00 00 00",
                "ok": True,
                "module_code": "ECM",
                "tx_id": "7DF",
                "rx_id": "7E8",
            }),
            json.dumps({
                "request_cmd": "0123",
                "raw_response": "NO DATA",
                "ok": False,
            }),
        ])
        res2 = self.db.import_jsonl_session(raw_bus_logs_lines, filename="external.jsonl")
        self.assertTrue(res2["ok"])
        self.assertEqual(res2["imported_count"], 2)
        logs2 = self.db.get_session_raw_logs(res2["session_id"])
        self.assertEqual(logs2[0]["command"], "0105")
        self.assertEqual(logs2[0]["status"], "ok")
        self.assertEqual(logs2[1]["command"], "0123")
        self.assertEqual(logs2[1]["status"], "error")

        # 3. Empty or invalid JSONL raises ValueError
        with self.assertRaises(ValueError):
            self.db.import_jsonl_session("   \nnot-json\n{\"foo\":\"bar\"}\n")

    def test_http_export_and_import_jsonl_roundtrip(self):
        # Create and populate a session
        sid = self.db.create_session(vehicle_slug="generic_obd2", mode="live", vin="KPA2022MUSSOD2201")
        self.db.log_raw_bus(sid, "010C", "7E8 04 41 0C 0C 80 00 00 00", module_code="ECM", tx_id="7DF", rx_id="7E8")
        self.db.log_raw_bus(sid, "0105", "7E8 03 41 05 78 00 00 00 00", module_code="ECM", tx_id="7DF", rx_id="7E8")
        self.db.close_session(sid)

        # GET /api/sessions/<id>/export?format=jsonl
        with urlopen(f"{self.base_url}/api/sessions/{sid}/export?format=jsonl", timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            self.assertTrue(resp.headers.get("Content-Type", "").startswith("application/x-ndjson"))
            self.assertIn(f'filename="obd2_session_{sid}.jsonl"', resp.headers.get("Content-Disposition", ""))
            jsonl_body = resp.read().decode("utf-8")

        exported_lines = [json.loads(line) for line in jsonl_body.splitlines() if line.strip()]
        self.assertEqual(len(exported_lines), 2)
        self.assertEqual(exported_lines[0]["command"], "010C")
        self.assertEqual(exported_lines[1]["command"], "0105")

        # POST /api/sessions/import-jsonl
        st, imp = _http_json(
            f"{self.base_url}/api/sessions/import-jsonl",
            method="POST",
            payload={
                "content": jsonl_body,
                "filename": f"obd2_session_{sid}.jsonl",
                "vehicle_slug": "ssangyong_musso_2022_d22dtr",
                "vin": "KPA2022MUSSOD2201",
            },
        )
        self.assertEqual(st, 201)
        self.assertTrue(imp["ok"])
        self.assertEqual(imp["imported_count"], 2)
        imp_sid = imp["session_id"]
        self.assertNotEqual(imp_sid, sid)

        # Imported session is immediately playable in Replay
        st, rep = _http_json(
            f"{self.base_url}/api/sessions/{imp_sid}/replay",
            method="POST",
            payload={"replay_readonly": True},
        )
        self.assertEqual(st, 200)
        self.assertTrue(rep["ok"])
        self.assertEqual(rep["raw_count"], 2)

        st, raw_res = _http_json(f"{self.base_url}/api/raw", method="POST", payload={"cmd": "010C"})
        self.assertEqual(st, 200)
        self.assertIn("0C 80", raw_res["raw"])
        _http_json(f"{self.base_url}/api/disconnect", method="POST", payload={})

        # Empty content returns 400
        st, bad = _http_json(
            f"{self.base_url}/api/sessions/import-jsonl",
            method="POST",
            payload={"content": "   ", "filename": "empty.jsonl"},
        )
        self.assertEqual(st, 400)
        self.assertFalse(bad["ok"])

    def test_http_chunked_import_jsonl_supports_large_multi_megabyte_recordings(self):
        from server import MAX_JSON_BODY_BYTES

        # Simulate a large recording (>2 MiB total JSONL, e.g. ~14,000 raw frames)
        sample_line = json.dumps({
            "ts": 1760000000.0,
            "iso_time": "2026-12-13T18:05:47Z",
            "direction": "tx_rx",
            "module_code": "ECM",
            "tx_id": "7E0",
            "rx_id": "7E8",
            "command": "010C",
            "raw_response": "7E8 04 41 0C 1A F8 00 00 00",
            "status": "ok",
        })
        total_lines = 14000
        all_lines = [sample_line for _ in range(total_lines)]
        full_jsonl = "\n".join(all_lines)
        self.assertGreater(len(full_jsonl.encode("utf-8")), MAX_JSON_BODY_BYTES)

        # Chunked upload succeeds and ends as a closed session with all 14,000 rows
        chunk_size = 3500
        chunks = ["\n".join(all_lines[i:i + chunk_size]) for i in range(0, total_lines, chunk_size)]
        self.assertEqual(len(chunks), 4)

        sid = None
        for idx, chunk in enumerate(chunks):
            is_last = idx == len(chunks) - 1
            payload = {"content": chunk, "finalize": is_last}
            if idx == 0:
                payload.update({
                    "filename": "grabacion_camioneta.jsonl",
                    "vehicle_slug": "ssangyong_musso_2022_d22dtr",
                    "vin": "KPA2022MUSSOD2201",
                })
            else:
                payload["session_id"] = sid

            st, res = _http_json(
                f"{self.base_url}/api/sessions/import-jsonl",
                method="POST",
                payload=payload,
            )
            self.assertEqual(st, 201 if idx == 0 else 200)
            self.assertTrue(res["ok"])
            sid = res["session_id"]
            self.assertEqual(res["imported_count"], chunk_size)
            self.assertEqual(res["total_imported_count"], (idx + 1) * chunk_size)
            self.assertEqual(res["status"], "closed" if is_last else "importing")

        st_sess, sess_data = _http_json(f"{self.base_url}/api/sessions/{sid}")
        self.assertEqual(st_sess, 200)
        self.assertEqual(sess_data["session"]["status"], "closed")
        self.assertEqual(sess_data["session"]["raw_count"], total_lines)

        # Unknown or invalid session_id returns 404 / 400
        st_missing, _ = _http_json(
            f"{self.base_url}/api/sessions/import-jsonl",
            method="POST",
            payload={"session_id": 999999, "content": sample_line, "finalize": True},
        )
        self.assertEqual(st_missing, 404)

        st_bad_sid, _ = _http_json(
            f"{self.base_url}/api/sessions/import-jsonl",
            method="POST",
            payload={"session_id": True, "content": sample_line},
        )
        self.assertEqual(st_bad_sid, 400)


class TestBugFixRegressions(unittest.TestCase):
    def test_wifi_bridge_raw_cmd_preserves_newlines_and_status_capabilities(self):
        import importlib.util

        bridge_path = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "docs",
            "downloads",
            "obd2-wifi-bridge.py",
        )
        spec = importlib.util.spec_from_file_location("obd2_wifi_bridge", bridge_path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        class _FakeRelaySocket:
            def __init__(self, chunks):
                self.chunks = list(chunks)
                self.sent = []

            def sendall(self, data):
                self.sent.append(data)

            def recv(self, _buf):
                if self.chunks:
                    return self.chunks.pop(0)
                return b""

            def close(self):
                pass

        r = mod.ELMRelay()
        r.sock = _FakeRelaySocket([b"014\r\n0: 62 F1 90 4B 50 41\r\n1: 32 30 32 32 4D 55 53\r\n2: 53 4F 44 32 32 30 31\r\n>"])
        raw = r._raw_cmd("22F190", delay=0.0)
        self.assertEqual(
            raw,
            "014\n0: 62 F1 90 4B 50 41\n1: 32 30 32 32 4D 55 53\n2: 53 4F 44 32 32 30 31",
        )

        srv = ThreadingHTTPServer(("127.0.0.1", 0), mod.BridgeHandler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            port = srv.server_address[1]
            st, data = _http_json(f"http://127.0.0.1:{port}/api/status")
            self.assertEqual(st, 200)
            self.assertEqual(data.get("bridge_type"), "wifi_relay")
            self.assertIs(data.get("sqlite"), False)

            st_veh, veh_err = _http_json(f"http://127.0.0.1:{port}/api/vehicles")
            self.assertEqual(st_veh, 404)
            self.assertFalse(veh_err["ok"])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_relay_mode_batch_persists_telemetry_samples_and_csv_export(self):
        import socket as std_socket

        tmp = tempfile.TemporaryDirectory()
        db_path = os.path.join(tmp.name, "relay_test.db")
        cat_path = os.path.join(tmp.name, "catalog.json")
        db = StudioDB(db_path=db_path)
        db.seed_defaults(custom_views_path=os.path.join(tmp.name, "no_views.json"))
        bridge = OBDBridge(db=db)

        # Fake ELM327 TCP server on loopback so urllib HTTP calls remain unaffected
        elm_srv = std_socket.socket(std_socket.AF_INET, std_socket.SOCK_STREAM)
        elm_srv.bind(("127.0.0.1", 0))
        elm_srv.listen(4)
        elm_port = elm_srv.getsockname()[1]
        stop_elm = threading.Event()

        def _elm_loop():
            mapping = {
                "ATZ": "ELM327 v2.1\r>",
                "ATRV": "14.1V\r>",
                "010C": "7E8 04 41 0C 0C 80 00 00 00\r>",
                "0105": "7E8 03 41 05 7C 00 00 00 00\r>",
            }
            elm_srv.settimeout(0.2)
            while not stop_elm.is_set():
                try:
                    conn, _ = elm_srv.accept()
                except std_socket.timeout:
                    continue
                except OSError:
                    break
                with conn:
                    conn.settimeout(0.5)
                    buf = b""
                    while not stop_elm.is_set():
                        try:
                            chunk = conn.recv(1024)
                            if not chunk:
                                break
                            buf += chunk
                            while b"\r" in buf:
                                line, buf = buf.split(b"\r", 1)
                                cmd = line.decode("ascii", errors="ignore").strip().upper()
                                resp = mapping.get(cmd, "OK\r>")
                                conn.sendall(resp.encode("ascii"))
                        except std_socket.timeout:
                            continue
                        except OSError:
                            break

        elm_thread = threading.Thread(target=_elm_loop, daemon=True)
        elm_thread.start()

        srv = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
        srv.studio_db = db
        srv.studio_bridge = bridge
        srv.catalog_path = cat_path
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        base_url = f"http://127.0.0.1:{srv.server_address[1]}"
        try:
            st_status, status_data = _http_json(f"{base_url}/api/status")
            self.assertEqual(st_status, 200)
            self.assertEqual(status_data.get("bridge_type"), "studio_server")
            self.assertIs(status_data.get("sqlite"), True)

            st_conn, conn_data = _http_json(
                f"{base_url}/api/connect",
                method="POST",
                payload={"mode": "relay", "ip": "127.0.0.1", "port": elm_port, "vehicle_slug": "ssangyong_musso_2022_d22dtr"},
            )
            self.assertEqual(st_conn, 200)
            self.assertTrue(conn_data["ok"])
            sid = conn_data["obd"]["active_session_id"]
            self.assertIsNotNone(sid)

            st_batch, batch_data = _http_json(
                f"{base_url}/api/batch",
                method="POST",
                payload={"cmds": ["010C", "0105", "ATRV"], "delay": 0.01, "watch_ids": ["010C", "0105", "ATRV"]},
            )
            self.assertEqual(st_batch, 200)
            self.assertTrue(batch_data["ok"])
            self.assertEqual(batch_data.get("logged_samples"), 3)

            st_sess, sess_data = _http_json(f"{base_url}/api/sessions/{sid}")
            self.assertEqual(st_sess, 200)
            self.assertGreaterEqual(sess_data["session"]["sample_count"], 3)

            with urlopen(f"{base_url}/api/sessions/{sid}/export?format=csv", timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                csv_text = resp.read().decode("utf-8")
            self.assertIn("iso_time,signal_key,value_num,value_text,unit,raw_hex", csv_text)
            self.assertIn("010C", csv_text)
            self.assertIn("0105", csv_text)
            self.assertIn("ATRV", csv_text)

            _http_json(f"{base_url}/api/disconnect", method="POST", payload={})
        finally:
            stop_elm.set()
            bridge.disconnect()
            elm_srv.close()
            srv.shutdown()
            srv.server_close()
            tmp.cleanup()

    def test_multimodule_polling_switches_headers_in_obd_bridge(self):
        tmp = tempfile.TemporaryDirectory()
        try:
            db_path = os.path.join(tmp.name, "multimod.db")
            db = StudioDB(db_path=db_path)
            db.seed_defaults(custom_views_path=os.path.join(tmp.name, "no_views.json"))
            db.upsert_signal(
                "ssangyong_musso_2022_d22dtr",
                {
                    "signal_key": "TCM_OIL_TEMP",
                    "module_code": "TCM",
                    "command": "221234",
                    "response_prefix": "621234",
                    "name": "TCM Oil Temp",
                    "short_name": "TCM Temp",
                    "unit": "°C",
                    "bix": 0,
                    "bit_len": 8,
                    "add_offset": -40.0,
                    "min_bytes": 1,
                },
            )
            bridge = OBDBridge(db=db)
            bridge.set_vehicle("ssangyong_musso_2022_d22dtr")
            bridge.mode = "live"
            bridge.sock = object()

            sent_cmds = []

            def fake_raw_cmd(cmd, delay=0.05):
                c = cmd.strip().upper()
                sent_cmds.append(c)
                if c == "010C":
                    return "7E8 04 41 0C 0C 80 00 00 00"
                if c == "221234":
                    return "7E9 04 62 12 34 78 00 00 00"
                return "OK"

            bridge._raw_cmd = fake_raw_cmd
            bridge._poll_once_live(["010C", "TCM_OIL_TEMP"])

            self.assertIn("ATSH 7E1", sent_cmds)
            self.assertIn("ATCRA 7E9", sent_cmds)
            self.assertIn("ATSH 7DF", sent_cmds)
            self.assertIn("ATAR", sent_cmds)
            self.assertLess(sent_cmds.index("ATSH 7E1"), sent_cmds.index("221234"))
            self.assertLess(sent_cmds.index("221234"), sent_cmds.index("ATSH 7DF"))
            self.assertEqual(bridge.latest["010C"]["value"], 800.0)
            self.assertEqual(bridge.latest["TCM_OIL_TEMP"]["value"], 80)
        finally:
            tmp.cleanup()


class TestSettingsMaintainersBackendCRUD(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.db_path = os.path.join(cls.tmp.name, "maintainers.db")
        cls.catalog_path = os.path.join(cls.tmp.name, "catalog.json")
        cls.db = StudioDB(db_path=cls.db_path)
        cls.db.seed_defaults(custom_views_path=os.path.join(cls.tmp.name, "missing.json"))
        cls.db.export_catalog_json(cls.catalog_path)
        cls.bridge = OBDBridge(db=cls.db)

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
        cls.server.studio_db = cls.db
        cls.server.studio_bridge = cls.bridge
        cls.server.catalog_path = cls.catalog_path
        cls.port = cls.server.server_address[1]
        cls.base_url = f"http://127.0.0.1:{cls.port}"

        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.bridge.disconnect()
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def test_db_function_config_and_session_crud(self):
        self.db.create_vehicle({
            "slug": "maint_db_veh",
            "name": "Maint DB Vehicle",
            "extends_slug": "generic_diesel",
            "fuel_type": "diesel",
        })
        fn = self.db.upsert_function("maint_db_veh", {
            "code": "custom_fn_1",
            "name": "Custom Fn 1",
            "commands": ["22F190"],
            "watch_ids": [],
        })
        self.assertEqual(fn["code"], "custom_fn_1")
        self.assertTrue(self.db.delete_function("maint_db_veh", "custom_fn_1"))
        self.assertFalse(self.db.delete_function("maint_db_veh", "custom_fn_1"))

        cfg = self.db.upsert_config("maint_db_veh", "dpf", {"soot_warn_pct": 60, "regen_temp_min_c": 575})
        self.assertEqual(cfg["config_key"], "dpf")
        self.assertTrue(self.db.delete_config("maint_db_veh", "dpf"))
        self.assertFalse(self.db.delete_config("maint_db_veh", "dpf"))

        sid = self.db.create_session("maint_db_veh", "demo", "ELM327", "CAN", vin="TESTVIN123")
        self.db.log_raw_bus(sid, "010C", "7E8 04 41 0C 0C 80")
        self.db.log_telemetry_batch(sid, [{"signal_key": "010C", "value": 800, "unit": "RPM", "raw_hex": "0C 80"}])
        self.db.close_session(sid, summary={"existing_key": 42})

        upd = self.db.update_session(sid, {
            "label": "Prueba taller",
            "notes": "Sin fugas",
            "vin": "KPA2022UPDATED001",
            "status": "closed",
        })
        self.assertIsNotNone(upd)
        self.assertEqual(upd["vin"], "KPA2022UPDATED001")
        summary_parsed = json.loads(upd["summary_json"])
        self.assertEqual(summary_parsed["existing_key"], 42)
        self.assertEqual(summary_parsed["label"], "Prueba taller")
        self.assertEqual(summary_parsed["notes"], "Sin fugas")

        self.assertIsNone(self.db.update_session(999999, {"label": "Missing"}))
        with self.assertRaises(ValueError):
            self.db.update_session(sid, {"vehicle_slug": "nonexistent_slug"})

        self.assertTrue(self.db.delete_session(sid))
        self.assertIsNone(self.db.get_session(sid))
        self.assertEqual(self.db.get_session_raw_logs(sid), [])
        self.assertEqual(self.db.get_session_samples(sid), [])
        self.assertFalse(self.db.delete_session(sid))
        self.db.delete_vehicle("maint_db_veh")

    def test_http_functions_configs_connections_and_sessions_put_delete(self):
        # Crear vehículo derivado de generic_diesel
        st, _ = _http_json(
            f"{self.base_url}/api/vehicles",
            method="POST",
            payload={"slug": "maint_http_veh", "name": "Maint HTTP Vehicle", "extends_slug": "generic_diesel"},
        )
        self.assertEqual(st, 201)

        # 1. Functions PUT / DELETE
        st, fn_res = _http_json(
            f"{self.base_url}/api/vehicles/maint_http_veh/functions/dpf_check_fn",
            method="PUT",
            payload={
                "name": "Chequeo DPF Custom",
                "category": "aftertreatment",
                "module_code": "ECM",
                "function_type": "preset",
                "commands": ["22F190", "017A"],
                "watch_ids": ["017A", "017C_IN"],
                "safety_level": "read_only",
                "validation_status": "verified",
                "description": "Lectura rápida de DPF",
            },
        )
        self.assertEqual(st, 200)
        self.assertTrue(fn_res["ok"])
        self.assertEqual(fn_res["function"]["code"], "dpf_check_fn")
        self.assertEqual(fn_res["function"]["commands"], ["22F190", "017A"])

        # Partial PUT updates name without wiping commands
        st, fn_upd = _http_json(
            f"{self.base_url}/api/vehicles/maint_http_veh/functions/dpf_check_fn",
            method="PUT",
            payload={"name": "Chequeo DPF Editado"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(fn_upd["function"]["name"], "Chequeo DPF Editado")
        self.assertEqual(fn_upd["function"]["commands"], ["22F190", "017A"])

        # Inherited function delete returns 400
        st, inh_fn_del = _http_json(
            f"{self.base_url}/api/vehicles/maint_http_veh/functions/ecu_identification",
            method="DELETE",
        )
        self.assertEqual(st, 400)
        self.assertFalse(inh_fn_del["ok"])

        st, fn_del = _http_json(
            f"{self.base_url}/api/vehicles/maint_http_veh/functions/dpf_check_fn",
            method="DELETE",
        )
        self.assertEqual(st, 200)
        self.assertTrue(fn_del["ok"])

        st, fn_del_missing = _http_json(
            f"{self.base_url}/api/vehicles/maint_http_veh/functions/dpf_check_fn",
            method="DELETE",
        )
        self.assertEqual(st, 404)

        # 2. Configs PUT / DELETE (including DPF + catalog export)
        st, cfg_res = _http_json(
            f"{self.base_url}/api/vehicles/maint_http_veh/configs/dpf",
            method="PUT",
            payload={
                "value": {
                    "soot_warn_pct": 55,
                    "soot_crit_pct": 85,
                    "regen_temp_min_c": 580,
                    "soot_pid": "018C",
                    "temp_pid": "017C_IN",
                    "status_pid": "221100",
                }
            },
        )
        self.assertEqual(st, 200)
        self.assertTrue(cfg_res["ok"])
        self.assertEqual(cfg_res["config"]["value"]["regen_temp_min_c"], 580)

        with open(self.catalog_path, "r", encoding="utf-8") as fh:
            cat = json.load(fh)
        self.assertEqual(cat["vehicles"]["maint_http_veh"]["configs"]["dpf"]["soot_crit_pct"], 85)

        st, cfg_del = _http_json(
            f"{self.base_url}/api/vehicles/maint_http_veh/configs/dpf",
            method="DELETE",
        )
        self.assertEqual(st, 200)
        self.assertTrue(cfg_del["ok"])

        st, cfg_del_inherited = _http_json(
            f"{self.base_url}/api/vehicles/maint_http_veh/configs/dpf",
            method="DELETE",
        )
        self.assertEqual(st, 400)
        self.assertFalse(cfg_del_inherited["ok"])

        st, cfg_del_missing = _http_json(
            f"{self.base_url}/api/vehicles/maint_http_veh/configs/nonexistent_cfg",
            method="DELETE",
        )
        self.assertEqual(st, 404)

        # 3. Connections PUT / DELETE
        st, conn_created = _http_json(
            f"{self.base_url}/api/connections",
            method="POST",
            payload={
                "name": "Taller Test Wi-Fi",
                "transport": "wifi_tcp",
                "host": "192.168.0.10",
                "port": 35000,
                "vehicle_slug": "maint_http_veh",
                "is_default": 0,
            },
        )
        self.assertEqual(st, 201)
        conn_id = conn_created["connection"]["id"]

        st, conn_upd = _http_json(
            f"{self.base_url}/api/connections/{conn_id}",
            method="PUT",
            payload={
                "name": "Taller Test Wi-Fi Editada",
                "host": "192.168.0.25",
                "port": 35001,
                "is_default": 1,
            },
        )
        self.assertEqual(st, 200)
        self.assertTrue(conn_upd["ok"])
        self.assertEqual(conn_upd["connection"]["name"], "Taller Test Wi-Fi Editada")
        self.assertEqual(conn_upd["connection"]["host"], "192.168.0.25")
        self.assertEqual(conn_upd["connection"]["is_default"], 1)

        st, conn_missing = _http_json(
            f"{self.base_url}/api/connections/999999",
            method="PUT",
            payload={"name": "Nope"},
        )
        self.assertEqual(st, 404)

        st, conn_del = _http_json(f"{self.base_url}/api/connections/{conn_id}", method="DELETE")
        self.assertEqual(st, 200)
        self.assertTrue(conn_del["ok"])

        # 4. Sessions PUT / DELETE
        sid = self.db.create_session("maint_http_veh", "demo", "ELM327", "CAN", vin="VINORIG01")
        self.db.log_raw_bus(sid, "0105", "7E8 03 41 05 7A")
        self.db.log_telemetry_batch(sid, [{"signal_key": "0105", "value": 82, "unit": "°C", "raw_hex": "7A"}])

        st, ses_upd = _http_json(
            f"{self.base_url}/api/sessions/{sid}",
            method="PUT",
            payload={"label": "Sesión HTTP", "notes": "Termostato OK", "vin": "VINHTTP99", "status": "closed"},
        )
        self.assertEqual(st, 200)
        self.assertTrue(ses_upd["ok"])
        self.assertEqual(ses_upd["session"]["vin"], "VINHTTP99")
        self.assertEqual(ses_upd["session"]["status"], "closed")
        self.assertEqual(json.loads(ses_upd["session"]["summary_json"])["label"], "Sesión HTTP")

        st, ses_del = _http_json(f"{self.base_url}/api/sessions/{sid}", method="DELETE")
        self.assertEqual(st, 200)
        self.assertTrue(ses_del["ok"])

        st, ses_after = _http_json(f"{self.base_url}/api/sessions/{sid}")
        self.assertEqual(st, 404)
        st, ses_upd_after = _http_json(f"{self.base_url}/api/sessions/{sid}", method="PUT", payload={"label": "X"})
        self.assertEqual(st, 404)
        st, ses_del_after = _http_json(f"{self.base_url}/api/sessions/{sid}", method="DELETE")
        self.assertEqual(st, 404)

        # Cleanup vehicle
        st, _ = _http_json(f"{self.base_url}/api/vehicles/maint_http_veh", method="DELETE")
        self.assertEqual(st, 200)


class TestUniversalizationBaseline(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "univ.db")
        self.db = StudioDB(db_path=self.db_path)
        self.db.seed_defaults(custom_views_path=os.path.join(self.tmp.name, "no_views.json"))

    def tearDown(self):
        self.tmp.cleanup()

    def test_universal_defaults_and_declarative_configs_inheritance(self):
        self.assertEqual(self.db.get_active_vehicle_slug(), "generic_obd2")
        for c in self.db.list_connections():
            self.assertIsNone(c.get("vehicle_slug"))

        obd2 = self.db.resolve_vehicle_profile("generic_obd2")
        gas = self.db.resolve_vehicle_profile("generic_gasoline")
        dsl = self.db.resolve_vehicle_profile("generic_diesel")
        musso = self.db.resolve_vehicle_profile("ssangyong_musso_2022_d22dtr")

        self.assertIn("default_watch_ids", obd2["configs"])
        self.assertIn("checklists", obd2["configs"])
        self.assertIn("custom_views", obd2["configs"])
        self.assertNotIn("dpf", obd2["configs"])
        self.assertNotIn("dpf", gas["configs"])
        self.assertIn("0106", gas["configs"]["default_watch_ids"])
        self.assertIn("dpf", dsl["configs"])
        self.assertEqual(dsl["configs"]["dpf"]["temp_regen_active"], 550)
        self.assertEqual(musso["configs"]["dpf"]["temp_regen_active"], 560)
        self.assertIn("017A", musso["configs"]["default_watch_ids"])

    def test_bridge_auto_protocol_discovery_freeze_frame_koeo_and_csv_name(self):
        import obd_bridge as obd_bridge_mod

        bridge = OBDBridge(db=self.db)
        self.assertEqual(bridge._resolve_initial_bus_protocol(), "ATSP0")

        bridge.set_vehicle("generic_kwp2000")
        self.assertEqual(bridge._resolve_initial_bus_protocol(), "ATSP5")

        bridge.set_vehicle("generic_gasoline")
        self.assertEqual(bridge._resolve_initial_bus_protocol(), "ATSP0")
        bridge.mode = "live"
        bridge.sock = object()

        sent = []

        def fake_raw(cmd, delay=0.05):
            c = cmd.strip().upper()
            sent.append(c)
            if c == "0100":
                # Bitmask para 0103, 0104, 0105, 0106, 010B, 010C, 010D, 010E, 010F, 0110, 0111, 0114
                return "7E8 06 41 00 3E 3F 90 00"
            if c == "0120":
                return "7E8 06 41 20 10 00 00 00"  # 0124
            if c == "0140":
                return "7E8 06 41 40 00 00 80 00"  # 0151
            if c == "0160":
                return "NO DATA"
            if c == "020200":
                return "7E8 05 42 02 00 01 71"  # P0171
            if c == "020C00":
                return "7E8 05 42 0C 00 0C 80"  # 800 RPM
            if c == "020D00":
                return "7E8 04 42 0D 00 3C"     # 60 km/h
            if c == "020500":
                return "7E8 04 42 05 00 82"     # 90 C
            if c == "020600":
                return "7E8 04 42 06 00 8A"     # +7.8% STFT B1
            if c == "020E00":
                return "7E8 04 42 0E 00 98"     # +12.0 deg
            if c == "010C":
                return "7E8 04 41 0C 0B B8"     # 750 RPM
            if c == "0101":
                return "7E8 06 41 01 81 07 65 00"
            if c in ("03", "07", "0A"):
                return "NO DATA"
            return "OK"

        bridge._raw_cmd = fake_raw
        bridge._discover_supported_pids()
        for expected_pid in ("0106", "010E", "0114", "0124", "0151"):
            self.assertIn(expected_pid, bridge.supported_ids)

        ff_res = bridge.read_dtcs_and_freeze_frame()
        self.assertTrue(ff_res["ok"])
        self.assertIsNotNone(ff_res["freeze_frame"])
        ff_items = {it["pid"]: it["value"] for it in ff_res["freeze_frame"]["items"]}
        self.assertEqual(ff_items.get("010C"), 800)
        self.assertEqual(ff_items.get("0106"), 7.8)
        self.assertEqual(ff_items.get("010E"), 12.0)

        koeo = bridge.clear_dtcs()
        self.assertFalse(koeo["ok"])
        self.assertTrue(koeo.get("koeo_warning"))
        self.assertNotIn("SsangYong", koeo["error"])
        self.assertNotIn("Delphi", koeo["error"])

        orig_logs = obd_bridge_mod.LOGS_DIR
        obd_bridge_mod.LOGS_DIR = self.tmp.name
        try:
            log_path = bridge.start_log()
            self.assertIn("obd_log_generic_gasoline_", os.path.basename(log_path))
            self.assertNotIn("musso_log_", os.path.basename(log_path))
            with open(log_path, "r", encoding="utf-8") as fh:
                hdr = fh.readline().strip().split(",")
            self.assertIn("0106", hdr)
            self.assertIn("0124", hdr)
            bridge.stop_log()
        finally:
            obd_bridge_mod.LOGS_DIR = orig_logs

        # 29-bit functional restore preserves ECM protocol instead of forcing ATSP6 blindly
        bridge.set_vehicle("generic_kwp2000")
        sent.clear()
        bridge._restore_functional_bus({"tx_id": "18DA10F1", "bus_protocol": "ATSP7"})
        self.assertIn("ATSP5", sent)
        self.assertNotIn("ATSP6", sent)

    def test_t1_protocol_and_bridge_bugfix_regressions(self):
        # 1. discover_ecus must not mark supports_uds=True for OBD2-only (0902) or NRC 0x11-only replies
        state = {"tx": "7DF"}

        def tx_obd_and_nrc11(cmd, _t):
            c = cmd.strip().upper()
            if c.startswith("ATSH "):
                state["tx"] = c.split()[1]
                return "OK"
            if c == "0902":
                return "7E8 10 14 49 02 01 4B 50 41\n7E8 21 32 30 32 32 4D 55 53\n7E8 22 53 4F 44 32 32 30 31"
            if c == "1001" and state["tx"] == "7E1":
                return "7E9 03 7F 10 11"
            if c == "22F187" and state["tx"] == "7E1":
                return "7E9 03 7F 22 11"
            return "NO DATA"

        disc = discover_ecus(tx_obd_and_nrc11, timeout_ms=200)
        by_rx = {e["rx_id"]: e for e in disc["ecus"]}
        self.assertIn("7E8", by_rx)
        self.assertFalse(by_rx["7E8"]["supports_uds"])
        self.assertIn("7E9", by_rx)
        self.assertFalse(by_rx["7E9"]["supports_uds"])

        # 2. clear_dtcs must reject false-positive "44" substrings (e.g., NRC 7F 04 44 or 1440) and accept 0x44 response frame
        bridge = OBDBridge(db=self.db)
        bridge.mode = "live"
        bridge.set_vehicle("generic_gasoline")

        def tx_reject_false44(cmd, delay=0.1):
            c = cmd.strip().upper()
            if c == "010C":
                return "7E8 04 41 0C 00 00", parse_elm_frames("7E8 04 41 0C 00 00")
            if c == "04":
                return "7E8 03 7F 04 44", parse_elm_frames("7E8 03 7F 04 44")
            if c == "0101":
                return "7E8 06 41 01 00 07 61 00", parse_elm_frames("7E8 06 41 01 00 07 61 00")
            return "NO DATA", parse_elm_frames("NO DATA")

        bridge._transact_logged = tx_reject_false44
        bad_clear = bridge.clear_dtcs()
        self.assertFalse(bad_clear["ok"])

        # read_dtcs_and_freeze_frame uses decode_im_readiness (spark monitors supported/ready accurately)
        dtcs = bridge.read_dtcs_and_freeze_frame()
        self.assertTrue(dtcs["ok"])
        self.assertIn("catalyst", dtcs["monitors"])
        self.assertEqual(dtcs["monitors"]["catalyst"], "OK")
        self.assertNotIn("dpf_pm", dtcs["monitors"])

        # Bug 4: strict ATRV parsing rejects non-voltage PID responses
        self.assertEqual(decode_signal({"special_decoder": "atrv"}, [], raw_text="14.2V"), 14.2)
        self.assertEqual(decode_signal({"special_decoder": "atrv"}, [], raw_text="ATRV\n12.8V\r>"), 12.8)
        self.assertIsNone(decode_signal({"special_decoder": "atrv"}, [], raw_text="41 0C 0F A0"))
        self.assertIsNone(decode_signal({"special_decoder": "atrv"}, [], raw_text="ELM327 v2.1"))
        val_bad, _, _ = bridge._decode_polled_signal("ATRV", "ATRV", "7E8 04 41 0C 0F A0", {}, {})
        self.assertIsNone(val_bad)
        val_ok, _, _ = bridge._decode_polled_signal("ATRV", "ATRV", "13.9V", {}, {})
        self.assertEqual(val_ok, 13.9)

        def tx_accept_44(cmd, delay=0.1):
            c = cmd.strip().upper()
            if c == "010C":
                return "7E8 04 41 0C 00 00", parse_elm_frames("7E8 04 41 0C 00 00")
            if c == "04":
                return "7E8 01 44", parse_elm_frames("7E8 01 44")
            return "NO DATA", parse_elm_frames("NO DATA")

        bridge._transact_logged = tx_accept_44
        good_clear = bridge.clear_dtcs()
        self.assertTrue(good_clear["ok"])

    def test_t3_security_concurrency_and_sqlite_hardening(self):
        # 1. Server validation & SSRF guard
        from server import StudioHandler
        with tempfile.TemporaryDirectory() as tmp_dir:
            db_t3 = StudioDB(db_path=os.path.join(tmp_dir, "t3.db"))
            db_t3.seed_defaults(custom_views_path=os.path.join(tmp_dir, "views.json"))
            br_t3 = OBDBridge(db=db_t3)
            srv = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
            srv.studio_db = db_t3
            srv.studio_bridge = br_t3
            srv.catalog_path = os.path.join(tmp_dir, "catalog.json")
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                base = f"http://127.0.0.1:{srv.server_address[1]}"
                st, bad_qs = _http_json(f"{base}/api/sessions?limit=notanint")
                self.assertEqual(st, 400)
                self.assertFalse(bad_qs["ok"])

                st, bad_port = _http_json(f"{base}/api/connect", method="POST", payload={"mode": "live", "ip": "192.168.0.10", "port": "bad"})
                self.assertEqual(st, 400)
                self.assertFalse(bad_port["ok"])

                st, ssrf = _http_json(f"{base}/api/connect", method="POST", payload={"mode": "live", "ip": "8.8.8.8", "port": 35000})
                self.assertEqual(st, 400)
                self.assertFalse(ssrf["ok"])

                # Oversized Content-Length rejected with 413 (headers-only so server close doesn't RST unread bytes on Windows)
                from http.client import HTTPConnection

                conn = HTTPConnection("127.0.0.1", srv.server_address[1], timeout=3)
                try:
                    conn.request(
                        "POST",
                        "/api/raw",
                        body=None,
                        headers={
                            "Content-Type": "application/json",
                            "Content-Length": str(5 * 1024 * 1024),
                            "Connection": "close",
                        },
                    )
                    resp = conn.getresponse()
                    resp.read()
                    self.assertEqual(resp.status, 413)
                finally:
                    conn.close()
            finally:
                srv.shutdown()
                srv.server_close()

            # 2. OBDBridge status/telemetry must not deadlock/stall while _bus_lock is held
            self.assertTrue(hasattr(br_t3, "_bus_lock"))
            acquired = threading.Event()
            release = threading.Event()

            def hold_bus():
                with br_t3._bus_lock:
                    acquired.set()
                    release.wait(2.0)

            holder = threading.Thread(target=hold_bus, daemon=True)
            holder.start()
            self.assertTrue(acquired.wait(1.0))
            t0 = time.time()
            st_snap = br_t3.get_status()
            tel_snap = br_t3.get_telemetry_snapshot()
            elapsed = time.time() - t0
            release.set()
            holder.join(timeout=1.0)
            self.assertLess(elapsed, 0.5)
            self.assertEqual(st_snap["mode"], "disconnected")
            self.assertIn("latest", tel_snap)

            # 3. StudioDB connection_scope reuses single connection cleanly and atomic export works
            with db_t3.connection_scope() as c1:
                with db_t3.connection_scope() as c2:
                    self.assertIs(c1, c2)
            cat_out = db_t3.export_catalog_json(os.path.join(tmp_dir, "cat_atomic.json"))
            with open(cat_out, "r", encoding="utf-8") as fh:
                parsed_cat = json.load(fh)
            self.assertIn("vehicles", parsed_cat)

    def test_t4_modularization_no_circular_import_and_test_decode_endpoint(self):
        import subprocess
        import sys
        import protocol_frames
        import seed_data
        import release_checker
        from server import StudioHandler

        self.assertIn("ATSP6", protocol_frames.BUS_PROTOCOLS)
        self.assertGreaterEqual(len(seed_data._EXTRA_SAE_SIGNALS_SEED), 10)
        self.assertEqual(release_checker._parse_release_body_metadata("versionCode: 42")["versionCode"], 42)
        self.assertEqual(StudioDB._infer_bus_protocol("kwp2000_iso14230", "10"), "ATSP5")
        self.assertEqual(StudioDB._infer_bus_protocol("uds_iso14229", "18DA10F1", 250), "ATSP9")

        # Verify pid_catalog -> protocol_engine and protocol_engine -> pid_catalog both work cleanly
        proc = subprocess.run(
            [sys.executable, "-c", "import pid_catalog, protocol_engine; assert pid_catalog.extract_data_bytes('7E8 03 41 05 7B', '41', '05') == ['7B']"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

        with tempfile.TemporaryDirectory() as tmp_dir:
            db_t4 = StudioDB(db_path=os.path.join(tmp_dir, "t4.db"))
            db_t4.seed_defaults(custom_views_path=os.path.join(tmp_dir, "views.json"))
            br_t4 = OBDBridge(db=db_t4)
            srv = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
            srv.studio_db = db_t4
            srv.studio_bridge = br_t4
            srv.catalog_path = os.path.join(tmp_dir, "catalog.json")
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                base = f"http://127.0.0.1:{srv.server_address[1]}"
                st, ok_dec = _http_json(
                    f"{base}/api/signals/test-decode",
                    method="POST",
                    payload={"signal_key": "0105", "raw": "7E8 03 41 05 7B"},
                )
                self.assertEqual(st, 200)
                self.assertTrue(ok_dec["ok"])
                self.assertEqual(ok_dec["value"], 83)

                st, nrc_dec = _http_json(
                    f"{base}/api/signals/test-decode",
                    method="POST",
                    payload={"signal": {"command": "22F190", "response_prefix": "62F190", "bix": 0, "bit_len": 8}, "raw": "7E8 03 7F 22 31"},
                )
                self.assertEqual(st, 200)
                self.assertFalse(nrc_dec["ok"])
                self.assertEqual(nrc_dec["nrc"]["nrc"], "31")

                st, bad_dec = _http_json(f"{base}/api/signals/test-decode", method="POST", payload={})
                self.assertEqual(st, 400)
                self.assertFalse(bad_dec["ok"])
            finally:
                srv.shutdown()
                srv.server_close()


class TestSessionExecutionLogging(unittest.TestCase):
    def test_app_execution_logger_ring_buffer_filtering_truncation_and_file_sink(self):
        from app_logger import AppExecutionLogger

        with tempfile.TemporaryDirectory() as tmp_dir:
            logger = AppExecutionLogger(maxlen=5, logs_dir=tmp_dir, max_file_bytes=4096)
            for i in range(7):
                logger.info("bridge", f"evt_{i}", f"msg {i}", data={"idx": i})

            all_logs = logger.list_logs(limit=100)
            self.assertEqual(len(all_logs), 5)
            self.assertEqual([e["event"] for e in all_logs], ["evt_2", "evt_3", "evt_4", "evt_5", "evt_6"])
            self.assertTrue(all(all_logs[j]["id"] < all_logs[j + 1]["id"] for j in range(4)))
            self.assertEqual(all_logs[0]["layer"], "python")
            self.assertEqual(all_logs[0]["level"], "info")

            # Truncation and non-JSON normalization
            class CustomObj:
                def __repr__(self):
                    return "<CustomObj>"

            huge_text = "x" * 2500
            entry = logger.warn(
                "poller",
                "big_payload",
                "oversized",
                data={"huge": huge_text, "raw_bytes": b"\x00\xff", "obj": CustomObj()},
                duration_ms=12.3456,
            )
            self.assertEqual(entry["level"], "warn")
            self.assertEqual(entry["duration_ms"], 12.346)
            self.assertLess(len(entry["data"]["huge"]), 1200)
            self.assertIn("truncated", entry["data"]["huge"])
            self.assertIsInstance(entry["data"]["obj"], str)

            # Filtering by level and scope
            warns = logger.list_logs(limit=50, level="warn")
            self.assertEqual(len(warns), 1)
            self.assertEqual(warns[0]["event"], "big_payload")
            poller_logs = logger.list_logs(limit=50, scope="poller")
            self.assertEqual(len(poller_logs), 1)

            # JSONL file sink exists and rotates cleanly when max_file_bytes is exceeded
            trace_path = os.path.join(tmp_dir, "app_trace.jsonl")
            self.assertTrue(os.path.exists(trace_path))
            rotated_path = os.path.join(tmp_dir, "app_trace.jsonl.1")
            for idx in range(40):
                logger.info("rot", "rot_evt", f"rotation payload {idx} " + ("a" * 120))
            self.assertTrue(os.path.exists(rotated_path))
            with open(trace_path, "r", encoding="utf-8") as fh:
                lines = [json.loads(ln) for ln in fh if ln.strip()]
            self.assertGreaterEqual(len(lines), 1)

            # Unwritable/invalid logs_dir must never raise
            blocking_file = os.path.join(tmp_dir, "not_a_dir")
            with open(blocking_file, "w", encoding="utf-8") as fh:
                fh.write("x")
            resilient = AppExecutionLogger(logs_dir=blocking_file)
            resilient_entry = resilient.info("fs", "safe_write", "still works in memory")
            self.assertEqual(resilient_entry["event"], "safe_write")

            # Faulty DB sink must never crash caller
            def broken_sink(_entry):
                raise RuntimeError("DB locked")

            logger.set_db_sink(broken_sink)
            safe_entry = logger.error("bus", "err_evt", "should not crash")
            self.assertEqual(safe_entry["level"], "error")

            logger.clear()
            self.assertEqual(logger.list_logs(), [])

    def test_db_app_logs_crud_counts_and_import_jsonl_with_app_logs(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            db_path = os.path.join(tmp_dir, "app_logs.db")
            test_db = StudioDB(db_path=db_path)
            test_db.seed_defaults(custom_views_path=os.path.join(tmp_dir, "views.json"))

            sid = test_db.create_session("generic_obd2", "demo", "ELM327", "CAN")
            row_id = test_db.log_app_event(
                sid,
                "info",
                "bridge",
                "connect_ok",
                "Connected in demo mode",
                data={"protocol": "CAN"},
                duration_ms=15.2,
            )
            self.assertGreater(row_id, 0)

            inserted = test_db.log_app_events_batch(
                sid,
                [
                    {"level": "warn", "layer": "js", "scope": "transports", "event": "retry", "message": "Retrying", "data": {"attempt": 1}},
                    {"level": "error", "layer": "android", "scope": "ElmTcp", "event": "timeout", "message": "Socket timeout", "duration_ms": 2500},
                ],
            )
            self.assertEqual(inserted, 2)

            sess = test_db.get_session(sid)
            self.assertEqual(sess["app_log_count"], 3)
            sess_list = test_db.list_sessions(limit=10)
            self.assertEqual(sess_list[0]["app_log_count"], 3)

            logs_all = test_db.get_session_app_logs(sid, limit=100)
            self.assertEqual(len(logs_all), 3)
            self.assertEqual(logs_all[0]["data"], {"protocol": "CAN"})
            self.assertEqual(logs_all[1]["layer"], "js")

            err_only = test_db.get_session_app_logs(sid, level="error")
            self.assertEqual(len(err_only), 1)
            self.assertEqual(err_only[0]["scope"], "ElmTcp")

            # import_jsonl_session with {raw_logs: [...], app_logs: [...]}
            bundle = json.dumps({
                "session": {"vehicle_slug": "generic_obd2", "vin": "TESTVIN1234567890"},
                "raw_logs": [{"command": "010C", "raw_response": "7E8 04 41 0C 0C 80"}],
                "app_logs": [{"level": "info", "layer": "js", "scope": "sessions", "event": "stop_rec", "message": "Stopped"}],
            })
            imp = test_db.import_jsonl_session(bundle, filename="bundle.json")
            self.assertTrue(imp["ok"])
            imp_sess = test_db.get_session(imp["session_id"])
            self.assertEqual(imp_sess["raw_count"], 1)
            self.assertEqual(imp_sess["app_log_count"], 1)

    def test_bridge_demo_lifecycle_and_http_app_logs_endpoints(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            db_path = os.path.join(tmp_dir, "bridge_logs.db")
            test_db = StudioDB(db_path=db_path)
            test_db.seed_defaults(custom_views_path=os.path.join(tmp_dir, "views.json"))
            br = OBDBridge(db=test_db)

            srv = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
            srv.studio_db = test_db
            srv.studio_bridge = br
            srv.catalog_path = os.path.join(tmp_dir, "catalog.json")
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                base = f"http://127.0.0.1:{srv.server_address[1]}"

                ok, msg = br.connect(mode="demo", vehicle_slug="generic_obd2")
                self.assertTrue(ok, msg)
                sid = br.active_session_id
                self.assertIsNotNone(sid)
                time.sleep(0.2)
                br.read_dtcs_and_freeze_frame()
                br.send_batch(["010C", "0105"])
                br.discover_ecus(scan_mode="powertrain_11bit")
                br.disconnect()

                # Ring buffer via GET /api/app-logs (including level & scope filters)
                st, app_res = _http_json(f"{base}/api/app-logs?limit=50")
                self.assertEqual(st, 200)
                self.assertTrue(app_res["ok"])
                events = [e["event"] for e in app_res["logs"]]
                self.assertIn("connect_ok", events)
                self.assertIn("disconnect", events)
                st, filtered_res = _http_json(f"{base}/api/app-logs?limit=50&level=info&scope=bridge")
                self.assertEqual(st, 200)
                self.assertTrue(all(e["level"] == "info" and e["scope"] == "bridge" for e in filtered_res["logs"]))

                # Persisted session app logs via GET /api/sessions/<id>/app-logs
                st, sess_logs = _http_json(f"{base}/api/sessions/{sid}/app-logs")
                self.assertEqual(st, 200)
                self.assertTrue(sess_logs["ok"])
                self.assertEqual(sess_logs["session_id"], sid)
                self.assertGreaterEqual(len(sess_logs["logs"]), 2)

                # Missing session -> 404
                st, missing = _http_json(f"{base}/api/sessions/999999/app-logs")
                self.assertEqual(st, 404)
                self.assertFalse(missing["ok"])

                # POST /api/sessions/<id>/app-logs (JSON array and JSONL content)
                st, post_res = _http_json(
                    f"{base}/api/sessions/{sid}/app-logs",
                    method="POST",
                    payload={"logs": [{"level": "info", "layer": "js", "scope": "ui", "event": "click_rec", "message": "Clicked record"}]},
                )
                self.assertEqual(st, 200)
                self.assertEqual(post_res["imported"], 1)

                jsonl_payload = "\n".join([
                    json.dumps({"level": "warn", "layer": "android", "scope": "ElmBluetooth", "event": "bt_retry", "message": "Retry SPP"}),
                ])
                st, post_jsonl = _http_json(
                    f"{base}/api/sessions/{sid}/app-logs",
                    method="POST",
                    payload={"content": jsonl_payload},
                )
                self.assertEqual(st, 200)
                self.assertEqual(post_jsonl["imported"], 1)

                # Invalid POST body -> 400
                st, bad_post = _http_json(
                    f"{base}/api/sessions/{sid}/app-logs",
                    method="POST",
                    payload={"logs": "invalid"},
                )
                self.assertEqual(st, 400)
                self.assertFalse(bad_post["ok"])

                # GET /api/sessions/<id>/export?format=app_jsonl
                with urlopen(f"{base}/api/sessions/{sid}/export?format=app_jsonl", timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertTrue(resp.headers.get("Content-Type", "").startswith("application/x-ndjson"))
                    self.assertIn(f'filename="obd2_app_logs_{sid}.jsonl"', resp.headers.get("Content-Disposition", ""))
                    ndjson_body = resp.read().decode("utf-8")
                exported = [json.loads(ln) for ln in ndjson_body.splitlines() if ln.strip()]
                self.assertTrue(any(e.get("event") == "click_rec" for e in exported))
                self.assertTrue(any(e.get("event") == "bt_retry" for e in exported))

                # Existing jsonl / csv / json exports remain intact
                with urlopen(f"{base}/api/sessions/{sid}/export?format=jsonl", timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn(f'filename="obd2_session_{sid}.jsonl"', resp.headers.get("Content-Disposition", ""))
                with urlopen(f"{base}/api/sessions/{sid}/export?format=csv", timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn(f'filename="session_{sid}.csv"', resp.headers.get("Content-Disposition", ""))
                st, exp_json = _http_json(f"{base}/api/sessions/{sid}/export?format=json")
                self.assertEqual(st, 200)
                self.assertIn("raw_logs", exp_json)
                self.assertIn("telemetry_samples", exp_json)

                # POST /api/sessions/import-jsonl with optional app_logs array and metadata alongside content
                st, imp_with_app = _http_json(
                    f"{base}/api/sessions/import-jsonl",
                    method="POST",
                    payload={
                        "content": json.dumps({"command": "010C", "raw_response": "7E8 04 41 0C 0C 80"}),
                        "filename": "with_app_logs.jsonl",
                        "metadata": {
                            "recording_id": "rec_meta_1",
                            "origin": "manual",
                            "capture_mode": "obd_poll",
                            "transport": "ble",
                            "protocol": "BLE",
                            "started_at": "2026-12-22T23:32:04.000Z",
                            "ended_at": "2026-12-22T23:33:51.000Z",
                        },
                        "app_logs": [
                            {"level": "info", "layer": "js", "scope": "sessions", "event": "sync_bundle", "message": "Synced"}
                        ],
                    },
                )
                self.assertEqual(st, 201)
                self.assertEqual(imp_with_app["imported_count"], 1)
                self.assertEqual(imp_with_app["app_log_count"], 1)
                meta_sid = imp_with_app["session_id"]
                meta_session = test_db.get_session(meta_sid)
                self.assertEqual(meta_session["protocol"], "BLE")
                self.assertEqual(meta_session["started_at"], "2026-12-22T23:32:04.000Z")
                self.assertEqual(meta_session["ended_at"], "2026-12-22T23:33:51.000Z")
                meta_summary = json.loads(meta_session["summary_json"])
                self.assertEqual(meta_summary["recording_id"], "rec_meta_1")
                self.assertEqual(meta_summary["transport"], "ble")

                # POST /api/sessions/<id>/samples (valid batch, iso_time preservation, replace, 400, 404)
                st, smp_missing = _http_json(
                    f"{base}/api/sessions/999999/samples",
                    method="POST",
                    payload={"samples": [{"signal_key": "010C", "value": 850}]},
                )
                self.assertEqual(st, 404)
                self.assertFalse(smp_missing["ok"])

                st, smp_bad = _http_json(
                    f"{base}/api/sessions/{meta_sid}/samples",
                    method="POST",
                    payload={"samples": [{"value": 850}]},
                )
                self.assertEqual(st, 400)
                self.assertFalse(smp_bad["ok"])

                st, smp_ok = _http_json(
                    f"{base}/api/sessions/{meta_sid}/samples",
                    method="POST",
                    payload={
                        "samples": [
                            {
                                "ts": 1797982326.94,
                                "iso_time": "2026-12-22T23:32:06.940Z",
                                "signal_key": "010C",
                                "value": 850,
                                "unit": "rpm",
                            },
                            {
                                "ts": 1797982329.0,
                                "iso_time": "2026-12-22T23:32:09.000Z",
                                "signal_key": "_event",
                                "value": "reconnect_ok",
                            },
                        ]
                    },
                )
                self.assertEqual(st, 200)
                self.assertEqual(smp_ok["imported"], 2)

                st, smp_get = _http_json(f"{base}/api/sessions/{meta_sid}/samples")
                self.assertEqual(st, 200)
                self.assertEqual(len(smp_get["samples"]), 2)
                self.assertEqual(smp_get["samples"][0]["iso_time"], "2026-12-22T23:32:06.940Z")
                self.assertEqual(smp_get["samples"][0]["value_num"], 850.0)
                self.assertEqual(smp_get["samples"][1]["signal_key"], "_event")
                self.assertEqual(smp_get["samples"][1]["value_text"], "reconnect_ok")

                st, smp_rep = _http_json(
                    f"{base}/api/sessions/{meta_sid}/samples",
                    method="POST",
                    payload={
                        "replace": True,
                        "samples": [{"signal_key": "0105", "value": 88, "unit": "°C"}],
                    },
                )
                self.assertEqual(st, 200)
                self.assertEqual(smp_rep["imported"], 1)
                st, smp_after = _http_json(f"{base}/api/sessions/{meta_sid}/samples")
                self.assertEqual(len(smp_after["samples"]), 1)
                self.assertEqual(smp_after["samples"][0]["signal_key"], "0105")

                # Standalone POST /api/app-logs and GET /api/app-logs?source=sqlite&standalone=1
                st, sa_bad = _http_json(
                    f"{base}/api/app-logs",
                    method="POST",
                    payload={"logs": "bad"},
                )
                self.assertEqual(st, 400)
                self.assertFalse(sa_bad["ok"])

                st, sa_ok = _http_json(
                    f"{base}/api/app-logs",
                    method="POST",
                    payload={
                        "logs": [
                            {
                                "level": "error",
                                "layer": "android",
                                "scope": "ble",
                                "event": "ble_write_ack_timeout",
                                "message": "Timeout ACK",
                                "data": {"writeProps": "WRITE|WRITE_NO_RESPONSE"},
                            }
                        ]
                    },
                )
                self.assertEqual(st, 200)
                self.assertIsNone(sa_ok["session_id"])
                self.assertEqual(sa_ok["imported"], 1)

                st, sa_get = _http_json(f"{base}/api/app-logs?source=sqlite&standalone=1&scope=ble")
                self.assertEqual(st, 200)
                self.assertEqual(sa_get["source"], "sqlite")
                self.assertEqual(len(sa_get["logs"]), 1)
                self.assertEqual(sa_get["logs"][0]["event"], "ble_write_ack_timeout")
                self.assertEqual(sa_get["logs"][0]["data"]["writeProps"], "WRITE|WRITE_NO_RESPONSE")

                # Slice 2: VIN validation, raw_bus_logs status classification, and recording_id idempotency
                st, imp_dedup_1 = _http_json(
                    f"{base}/api/sessions/import-jsonl",
                    method="POST",
                    payload={
                        "content": "\n".join([
                            json.dumps({"command": "0100", "raw_response": "BUS INIT: ...ERROR"}),
                            json.dumps({"command": "010C", "raw_response": ""}),
                            json.dumps({"command": "0105", "raw_response": "NO DATA"}),
                            json.dumps({"command": "010D", "raw_response": "7E8 03 41 0D 00"}),
                            json.dumps({"command": "22F190", "raw_response": "7E8 03 7F 22 31"}),
                            json.dumps({"command": "018C", "raw_response": "7E8 10 13 41 8C 30 00 00 00\n7E8 21 00 00 00 00 00 FF FF\n7E8 22 C7 7F 00 00 00 00 FF"}),
                        ]),
                        "filename": "status_and_idemp.jsonl",
                        "vin": 'KPA!X62EESM"P139113',
                        "metadata": {"recording_id": "rec_idemp_001", "transport": "ble"},
                    },
                )
                self.assertEqual(st, 201)
                idemp_sid = imp_dedup_1["session_id"]
                idemp_sess = test_db.get_session(idemp_sid)
                self.assertIsNone(idemp_sess["vin"], "Invalid VIN must not be persisted")
                self.assertEqual(json.loads(idemp_sess["summary_json"]).get("discarded_vin"), 'KPA!X62EESM"P139113')
                statuses = {r["command"]: r["status"] for r in test_db.get_session_raw_logs(idemp_sid, limit=10)}
                self.assertEqual(statuses["0100"], "bus_error")
                self.assertEqual(statuses["010C"], "empty")
                self.assertEqual(statuses["0105"], "no_data")
                self.assertEqual(statuses["010D"], "ok")
                self.assertEqual(statuses["22F190"], "nrc")
                self.assertEqual(statuses["018C"], "ok")

                st, imp_dedup_2 = _http_json(
                    f"{base}/api/sessions/import-jsonl",
                    method="POST",
                    payload={
                        "content": json.dumps({"command": "010C", "raw_response": "7E8 04 41 0C 0C 80"}),
                        "filename": "status_and_idemp.jsonl",
                        "vin": "KPAX62EESMP139113",
                        "metadata": {"recording_id": "rec_idemp_001", "transport": "ble"},
                    },
                )
                self.assertEqual(st, 200)
                self.assertTrue(imp_dedup_2["deduplicated"])
                self.assertEqual(imp_dedup_2["session_id"], idemp_sid)

                # Explicit allow_duplicate creates a new session with valid VIN preserved
                st, imp_allow = _http_json(
                    f"{base}/api/sessions/import-jsonl",
                    method="POST",
                    payload={
                        "content": json.dumps({"command": "010C", "raw_response": "7E8 04 41 0C 0C 80"}),
                        "filename": "status_and_idemp.jsonl",
                        "vin": "KPAX62EESMP139113",
                        "allow_duplicate": True,
                        "metadata": {"recording_id": "rec_idemp_001", "transport": "ble"},
                    },
                )
                self.assertEqual(st, 201)
                self.assertNotEqual(imp_allow["session_id"], idemp_sid)
                self.assertEqual(test_db.get_session(imp_allow["session_id"])["vin"], "KPAX62EESMP139113")

                # Unexpected 500 error in handler is logged to app_logger
                with mock.patch.object(test_db, "list_sessions", side_effect=RuntimeError("boom")):
                    st, err500 = _http_json(f"{base}/api/sessions")
                self.assertEqual(st, 500)
                self.assertFalse(err500["ok"])
                st, err_logs = _http_json(f"{base}/api/app-logs?level=error&scope=http")
                self.assertEqual(st, 200)
                self.assertTrue(any(e["event"] == "unhandled_error" for e in err_logs["logs"]))
            finally:
                br.disconnect()
                srv.shutdown()
                srv.server_close()


class TestAiMcpAndRawAnalysisHttp(unittest.TestCase):
    def test_http_raw_analysis_openapi_mcp_and_optional_auth(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "test_ai_http.db")
            test_db = StudioDB(db_path=db_path)
            test_db.seed_defaults(custom_views_path=os.path.join(tmp, "no_views.json"))
            br = OBDBridge(db=test_db)

            srv = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
            srv.studio_db = test_db
            srv.studio_bridge = br
            srv.catalog_path = os.path.join(tmp, "catalog.json")
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            base = f"http://127.0.0.1:{srv.server_port}"

            try:
                # 1. POST /api/analyze/raw (with persist_session=True)
                st, raw_res = _http_json(
                    f"{base}/api/analyze/raw",
                    method="POST",
                    payload={
                        "content": ">010C\n7E8 04 41 0C 1F 40\n>0105\n7E8 03 41 05 9B",
                        "persist_session": True,
                        "filename": "http_raw.txt",
                    },
                )
                self.assertEqual(st, 200)
                self.assertTrue(raw_res["ok"])
                self.assertEqual(raw_res["signals"]["010C"]["last"], 2000)
                sid = raw_res["persisted_session"]["session_id"]

                # Empty raw -> 400
                st, bad_raw = _http_json(f"{base}/api/analyze/raw", method="POST", payload={"content": "  "})
                self.assertEqual(st, 400)
                self.assertFalse(bad_raw["ok"])

                # 2. GET & POST /api/sessions/<id>/analyze
                st, sess_get = _http_json(f"{base}/api/sessions/{sid}/analyze")
                self.assertEqual(st, 200)
                self.assertEqual(sess_get["signals"]["0105"]["last"], 115)

                st, sess_post = _http_json(
                    f"{base}/api/sessions/{sid}/analyze",
                    method="POST",
                    payload={"persist_decode": True},
                )
                self.assertEqual(st, 200)
                self.assertTrue(sess_post["ok"])

                st, miss_sess = _http_json(f"{base}/api/sessions/999999/analyze")
                self.assertEqual(st, 404)
                self.assertFalse(miss_sess["ok"])

                # 3. GET /api/openapi.json & /api/ai/capabilities
                st, spec = _http_json(f"{base}/api/openapi.json")
                self.assertEqual(st, 200)
                self.assertTrue(spec["openapi"].startswith("3.1"))
                self.assertIn("/api/analyze/raw", spec["paths"])
                self.assertIn("/mcp", spec["paths"])

                st, caps = _http_json(f"{base}/api/ai/capabilities")
                self.assertEqual(st, 200)
                self.assertTrue(caps["ok"])
                self.assertGreaterEqual(len(caps["mcp_tools"]), 30)

                # 4. /mcp without token when OBD_API_TOKEN is unset -> 200
                st, mcp_init = _http_json(
                    f"{base}/mcp",
                    method="POST",
                    payload={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}},
                )
                self.assertEqual(st, 200)
                self.assertEqual(mcp_init["result"]["serverInfo"]["name"], "obd2-studio")

                st, mcp_call = _http_json(
                    f"{base}/mcp",
                    method="POST",
                    payload={
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/call",
                        "params": {"name": "analyze_session", "arguments": {"session_id": sid}},
                    },
                )
                self.assertEqual(st, 200)
                call_json = json.loads(mcp_call["result"]["content"][0]["text"])
                self.assertEqual(call_json["signals"]["010C"]["last"], 2000)

                # Notification -> 202 empty
                st, notif_body = _http_json(
                    f"{base}/mcp",
                    method="POST",
                    payload={"jsonrpc": "2.0", "method": "notifications/initialized"},
                )
                self.assertEqual(st, 202)
                self.assertIsNone(notif_body)

                # GET /mcp metadata
                st, mcp_meta = _http_json(f"{base}/mcp")
                self.assertEqual(st, 200)
                self.assertEqual(mcp_meta["name"], "obd2-studio")

                # 5. Auth guard with OBD_API_TOKEN
                with mock.patch.dict(os.environ, {"OBD_API_TOKEN": "top-secret-token", "OBD_API_AUTH_ALL": "0"}):
                    st, unauth = _http_json(f"{base}/mcp", method="POST", payload={"jsonrpc": "2.0", "id": 3, "method": "ping"})
                    self.assertEqual(st, 401)
                    self.assertFalse(unauth["ok"])

                    st, wrong = _http_json(
                        f"{base}/mcp",
                        method="POST",
                        payload={"jsonrpc": "2.0", "id": 4, "method": "ping"},
                        headers={"Authorization": "Bearer wrong-token"},
                    )
                    self.assertEqual(st, 401)

                    st, authed = _http_json(
                        f"{base}/mcp",
                        method="POST",
                        payload={"jsonrpc": "2.0", "id": 5, "method": "ping"},
                        headers={"Authorization": "Bearer top-secret-token"},
                    )
                    self.assertEqual(st, 200)
                    self.assertEqual(authed["result"], {})

                    st, xkey = _http_json(
                        f"{base}/mcp",
                        method="POST",
                        payload={"jsonrpc": "2.0", "id": 6, "method": "ping"},
                        headers={"X-API-Key": "top-secret-token"},
                    )
                    self.assertEqual(st, 200)

                    # PWA REST endpoints stay accessible unless OBD_API_AUTH_ALL=1
                    st, pwa_status = _http_json(f"{base}/api/status")
                    self.assertEqual(st, 200)

                with mock.patch.dict(os.environ, {"OBD_API_TOKEN": "top-secret-token", "OBD_API_AUTH_ALL": "1"}):
                    st, api_denied = _http_json(f"{base}/api/status")
                    self.assertEqual(st, 401)
                    # Percent-encoded path bypass attempt must also be rejected
                    st, enc_denied = _http_json(f"{base}/%61pi/vehicles/generic_obd2")
                    self.assertEqual(enc_denied["ok"], False)
                    self.assertEqual(st, 401)
                    st, api_ok = _http_json(f"{base}/api/status", headers={"Authorization": "Bearer top-secret-token"})
                    self.assertEqual(st, 200)
                    # Static UI stays accessible
                    with urlopen(f"{base}/", timeout=5) as root_resp:
                        self.assertEqual(root_resp.status, 200)
            finally:
                br.disconnect()
                srv.shutdown()
                srv.server_close()


class TestSlcanAndPassiveMonitor(unittest.TestCase):
    def test_slcan_connect_query_passive_monitor_and_http_routes(self):
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp_dir:
            db = StudioDB(db_path=os.path.join(tmp_dir, "slcan.db"))
            db.seed_defaults(custom_views_path=os.path.join(tmp_dir, "no_views.json"))
            cat_path = os.path.join(tmp_dir, "catalog.json")
            db.export_catalog_json(cat_path)
            bridge = OBDBridge(db=db)

            class _FakeSlcanSocket:
                def __init__(self):
                    self.sent = []
                    self._queue = []
                    self.closed = False

                def settimeout(self, _t):
                    pass

                def setblocking(self, _b):
                    pass

                def connect(self, _addr):
                    pass

                def sendall(self, data):
                    txt = data.decode("ascii")
                    self.sent.append(txt)
                    for part in txt.split("\r"):
                        p = part.strip()
                        if not p:
                            continue
                        if p in ("C", "S6", "O", "L"):
                            self._queue.append(b"\r")
                        elif p == "V":
                            self._queue.append(b"V1013\r")
                        elif p.startswith("t7DF802010C"):
                            # 1200 RPM = 4800 = 0x12C0
                            self._queue.append(b"t7E8804410C12C0000000\r")

                def recv(self, _n):
                    if self._queue:
                        return self._queue.pop(0)
                    if bridge._monitor_active and not bridge._monitor_stop_event.is_set():
                        # Emit simulated passive SLCAN frames during monitor
                        return b"t0CF81122334455667788\rt1808AABBCCDDEEFF0011\r"
                    return b""

                def close(self):
                    self.closed = True

            fake_sock = _FakeSlcanSocket()
            with mock.patch("obd_bridge.socket.socket", return_value=fake_sock):
                ok_conn, msg = bridge.connect(
                    ip="127.0.0.1",
                    port=23,
                    mode="slcan",
                    vehicle_slug="generic_obd2",
                    can_baud=500,
                )
            self.assertTrue(ok_conn, msg)
            try:
                st = bridge.get_status()
                self.assertEqual(st["mode"], "slcan")
                self.assertEqual(st["dialect"], "slcan")
                self.assertTrue(st["adapter_capabilities"]["supports_slcan"])
                self.assertIn("C\r", fake_sock.sent)
                self.assertIn("V\r", fake_sock.sent)
                self.assertIn("S6\r", fake_sock.sent)
                self.assertIn("O\r", fake_sock.sent)
                self.assertIn("V1013", st["adapter_version"])
                self.assertFalse(st["listen_only"])

                # OBD-II query transparent over SLCAN
                raw_res = bridge.send_raw("010C", delay=0.01)
                self.assertTrue(raw_res["ok"])
                self.assertEqual(raw_res["parsed"]["frames"][0]["rx_id"], "7E8")
                self.assertEqual(raw_res["parsed"]["frames"][0]["payload"], ["41", "0C", "12", "C0"])

                # Start passive monitor via HTTP API + verify /api/monitor/* routes & SQLite persistence
                srv = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
                srv.studio_db = db
                srv.studio_bridge = bridge
                srv.studio_catalog_path = cat_path
                t = threading.Thread(target=srv.serve_forever, daemon=True)
                t.start()
                base = f"http://127.0.0.1:{srv.server_address[1]}"
                try:
                    code_start, res_start = _http_json(
                        f"{base}/api/monitor/start",
                        method="POST",
                        payload={"filter_ids": ["0CF"]},
                    )
                    self.assertEqual(code_start, 200)
                    self.assertTrue(res_start["ok"])
                    self.assertTrue(res_start["active"])

                    time.sleep(0.15)
                    # Concurrent /api/raw while monitor is active must be rejected cleanly without racing on sock
                    code_raw_busy, res_raw_busy = _http_json(
                        f"{base}/api/raw",
                        method="POST",
                        payload={"cmd": "010C"},
                    )
                    self.assertEqual(code_raw_busy, 200)
                    self.assertFalse(res_raw_busy["ok"])
                    self.assertIn("Monitor pasivo activo", res_raw_busy["error"])

                    code_st, res_st = _http_json(f"{base}/api/monitor/status?limit=50")
                    self.assertEqual(code_st, 200)
                    self.assertTrue(res_st["active"])
                    self.assertGreaterEqual(res_st["total_count"], 1)
                    self.assertTrue(all(f["can_id"] == "0CF" for f in res_st["frames"]))

                    # disconnect() while monitor active stops monitor thread cleanly (demo + socket lifecycle)
                    code_stop, res_stop = _http_json(f"{base}/api/monitor/stop", method="POST", payload={})
                    self.assertEqual(code_stop, 200)
                    self.assertTrue(res_stop["ok"])
                    self.assertFalse(res_stop["active"])

                    logs = db.get_session_raw_logs(bridge.active_session_id, limit=200)
                    passive_rows = [r for r in logs if r["direction"] == "rx_passive"]
                    self.assertGreaterEqual(len(passive_rows), 1)
                    self.assertEqual(passive_rows[0]["dialect"], "slcan")
                    self.assertEqual(passive_rows[0]["rx_id"], "0CF")

                    # Verify demo monitor stops cleanly on disconnect() without leaking thread
                    bridge.disconnect()
                    ok_demo, _ = bridge.connect(mode="demo")
                    self.assertTrue(ok_demo)
                    demo_mon = bridge.start_bus_monitor(filter_ids=["0CF"])
                    self.assertTrue(demo_mon["ok"])
                    th_demo = bridge._monitor_thread
                    time.sleep(0.08)
                    bridge.disconnect()
                    self.assertFalse(bridge._monitor_active)
                    self.assertFalse(th_demo.is_alive())
                finally:
                    srv.shutdown()
                    srv.server_close()
            finally:
                bridge.disconnect()

            # Verify listen_only=True sends L\r and blocks active TX
            listen_sock = _FakeSlcanSocket()
            with mock.patch("obd_bridge.socket.socket", return_value=listen_sock):
                ok_l, msg_l = bridge.connect(
                    ip="127.0.0.1",
                    port=23,
                    mode="slcan",
                    vehicle_slug="generic_obd2",
                    can_baud=500,
                    listen_only=True,
                )
            self.assertTrue(ok_l, msg_l)
            try:
                st_l = bridge.get_status()
                self.assertTrue(st_l["listen_only"])
                self.assertIn("L\r", listen_sock.sent)
                self.assertNotIn("O\r", listen_sock.sent)
                blocked = bridge.send_raw("010C", delay=0.01)
                self.assertEqual(blocked["raw"], "LISTEN_ONLY")
            finally:
                bridge.disconnect()

            # Verify NACK (\x07) fails SLCAN handshake instead of false-positive connect
            class _NackSlcanSocket(_FakeSlcanSocket):
                def sendall(self, data):
                    txt = data.decode("ascii")
                    self.sent.append(txt)
                    for part in txt.split("\r"):
                        p = part.strip()
                        if p == "S6":
                            self._queue.append(b"\x07")
                        elif p in ("C", "V"):
                            self._queue.append(b"\r")

            nack_sock = _NackSlcanSocket()
            with mock.patch("obd_bridge.socket.socket", return_value=nack_sock):
                ok_nack, msg_nack = bridge.connect(
                    ip="127.0.0.1",
                    port=23,
                    mode="slcan",
                    vehicle_slug="generic_obd2",
                    can_baud=500,
                )
            self.assertFalse(ok_nack)
            self.assertIn("NACK", msg_nack)
            self.assertTrue(nack_sock.closed)
            self.assertEqual(bridge.get_status()["mode"], "disconnected")
            self.assertTrue(any(s.startswith("C") for s in fake_sock.sent[1:]))


class TestDbcImporterAndReDecoder(unittest.TestCase):
    SAMPLE_DBC = '''VERSION ""
NS_ :
BS_:
BU_: ECM TCM

BO_ 207 ENGINE_DATA: 8 ECM
 SG_ EngineRPM : 7|16@0+ (0.25,0) [0|8000] "rpm" Vector__XXX
 SG_ OilTemp : 16|8@1- (1,-40) [-40|215] "C" Vector__XXX
 SG_ GearState : 31|4@0+ (1,0) [0|15] "" Vector__XXX

BO_ 2566844926 J1939_EEC1: 8 ECM
 SG_ EngSpeed29 : 24|16@1+ (0.125,0) [0|8031.875] "rpm" Vector__XXX

CM_ SG_ 207 EngineRPM "Engine rotational speed from CAN bus";
VAL_ 207 GearState 0 "Park" 3 "Drive" 4 "Reverse" ;
'''

    def test_dbc_parser_importer_and_http_endpoint(self):
        from dbc_importer import import_dbc_signalset, parse_dbc
        from protocol_engine import decode_signal
        from server import StudioHandler

        parsed = parse_dbc(self.SAMPLE_DBC)
        self.assertTrue(parsed["ok"])
        self.assertEqual(parsed["messages_parsed"], 2)
        by_key = {s["signal_key"]: s for s in parsed["signals"]}
        self.assertIn("CAN_0CF_ENGINERPM", by_key)
        self.assertIn("CAN_0CF_OILTEMP", by_key)
        self.assertIn("CAN_0CF_GEARSTATE", by_key)
        self.assertIn("CAN_18FEF1FE_ENGSPEED29", by_key)

        rpm_sig = by_key["CAN_0CF_ENGINERPM"]
        self.assertEqual(rpm_sig["command"], "CAN:0CF")
        self.assertEqual(rpm_sig["bix"], 0)
        self.assertEqual(rpm_sig["bit_len"], 16)
        self.assertEqual(rpm_sig["endian"], "big")
        self.assertEqual(rpm_sig["mul"], 0.25)
        self.assertEqual(rpm_sig["description"], "Engine rotational speed from CAN bus")

        gear_sig = by_key["CAN_0CF_GEARSTATE"]
        self.assertEqual(gear_sig["bix"], 24)
        self.assertEqual(gear_sig["bit_len"], 4)
        self.assertEqual(gear_sig["enum_map"], {"0": "Park", "3": "Drive", "4": "Reverse"})

        # Frame bytes: RPM 0x1770 = 6000 -> *0.25 = 1500 rpm; OilTemp byte[2]=0xEC (-20 signed) - 40 = -60C; GearState upper nibble byte[3]=0x35 -> 3 -> "Drive"
        frame_bytes = [0x17, 0x70, 0xEC, 0x35, 0x00, 0x00, 0x00, 0x00]
        self.assertEqual(decode_signal(rpm_sig, frame_bytes), 1500)
        self.assertEqual(decode_signal(by_key["CAN_0CF_OILTEMP"], frame_bytes), -60)
        self.assertEqual(decode_signal(gear_sig, frame_bytes), "Drive")

        with tempfile.TemporaryDirectory() as td:
            db = StudioDB(os.path.join(td, "studio.db"))
            cat_path = os.path.join(td, "catalog.json")
            res = import_dbc_signalset(db, "generic_obd2", self.SAMPLE_DBC)
            self.assertGreaterEqual(res["signals_imported"], 4)

            srv = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
            srv.studio_db = db
            srv.studio_bridge = OBDBridge(db=db)
            srv.catalog_path = cat_path
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            base = f"http://127.0.0.1:{srv.server_address[1]}"
            try:
                code, out = _http_json(
                    f"{base}/api/vehicles/generic_obd2/import-dbc",
                    method="POST",
                    payload={"dbc_text": self.SAMPLE_DBC},
                )
                self.assertEqual(code, 201)
                self.assertTrue(out["ok"])
                self.assertEqual(out["signals_imported"], 4)
                _, sigs_resp = _http_json(f"{base}/api/vehicles/generic_obd2/signals")
                keys = {s["signal_key"] for s in sigs_resp["signals"]}
                self.assertIn("CAN_0CF_ENGINERPM", keys)
                self.assertIn("CAN_18FEF1FE_ENGSPEED29", keys)
            finally:
                srv.shutdown()
                srv.server_close()

    def test_security_hardening_views_raw_confirm_and_connect_target(self):
        from unittest.mock import patch
        from obd_bridge import validate_connect_target, connect_wifi_ssid

        # Link-local / IPv4-mapped metadata and .local resolving to public IP must be rejected
        for bad_host in ("169.254.169.254", "::ffff:169.254.169.254", "93.184.216.34"):
            with self.assertRaises(ValueError):
                validate_connect_target(bad_host, 35000)
        with patch("socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 0))]):
            with self.assertRaises(ValueError):
                validate_connect_target("obd.local", 35000)

        # Leading '-' SSID rejected defensively
        ok_wifi, _ = connect_wifi_ssid("-a")
        self.assertFalse(ok_wifi)

        with tempfile.TemporaryDirectory() as td:
            db = StudioDB(os.path.join(td, "studio.db"))
            db.create_vehicle({"slug": "generic_obd2", "name": "Generic OBD2"})
            cat_path = os.path.join(td, "catalog.json")
            bridge = OBDBridge(db=db)
            ok, _ = bridge.connect(mode="demo", vehicle_slug="generic_obd2")
            self.assertTrue(ok)
            srv = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
            srv.studio_db = db
            srv.studio_bridge = bridge
            srv.catalog_path = cat_path
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            base = f"http://127.0.0.1:{srv.server_address[1]}"
            try:
                # Reject HTML-unsafe icon in /api/views
                st_bad_view, _ = _http_json(
                    f"{base}/api/views",
                    method="POST",
                    payload={"views": [{"id": "v1", "name": "Bad", "icon": "<img src=x>", "widgets": []}]},
                )
                self.assertEqual(st_bad_view, 400)

                st_good_view, out_view = _http_json(
                    f"{base}/api/views",
                    method="POST",
                    payload={"views": [{"id": "v1", "name": "Good", "icon": "🚗", "widgets": []}]},
                )
                self.assertEqual(st_good_view, 200)
                self.assertTrue(out_view["ok"])

                # /api/raw & /api/batch block mutating commands without confirm=true (HTTP 409)
                st_raw_blk, res_raw_blk = _http_json(f"{base}/api/raw", method="POST", payload={"cmd": "2E F1 90 01"})
                self.assertEqual(st_raw_blk, 409)
                self.assertTrue(res_raw_blk.get("blocked"))

                st_batch_blk, res_batch_blk = _http_json(f"{base}/api/batch", method="POST", payload={"cmds": ["010C", "14FFFFFF"]})
                self.assertEqual(st_batch_blk, 409)
                self.assertTrue(res_batch_blk.get("blocked"))

                # SLCAN listen-only blocks 'O' without confirm=true
                bridge._slcan_listen_only = True
                try:
                    st_open_blk, res_open_blk = _http_json(f"{base}/api/raw", method="POST", payload={"cmd": "O"})
                    self.assertEqual(st_open_blk, 409)
                    self.assertTrue(res_open_blk.get("blocked"))
                finally:
                    bridge._slcan_listen_only = False

                # /api/wifi/connect rejects leading '-'
                st_ssid, _ = _http_json(f"{base}/api/wifi/connect", method="POST", payload={"ssid": "--bad"})
                self.assertEqual(st_ssid, 400)

                # Explicit confirm=true permits mutating raw command
                st_raw_ok, res_raw_ok = _http_json(f"{base}/api/raw", method="POST", payload={"cmd": "04", "confirm": True})
                self.assertEqual(st_raw_ok, 200)
                self.assertTrue(res_raw_ok["ok"])
            finally:
                bridge.disconnect()
                srv.shutdown()
                srv.server_close()


if __name__ == "__main__":
    unittest.main()
