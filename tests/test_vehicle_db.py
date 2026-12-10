"""Tests for offline vehicle catalog, OBDb importer, and VIN auto-fill."""

import io
import json
import os
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from unittest import mock
from urllib.request import Request, urlopen

from db import StudioDB
from obd_bridge import OBDBridge
from obdb_importer import import_obdb_signalset
from protocol_engine import decode_signal
from server import StudioHandler
from vehicle_catalog import OfflineVehicleCatalog, lookup_wmi
from vin_lookup import autofill_vehicle_from_vin, decode_vin_nhtsa


class TestOfflineVehicleCatalog(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="obd2_ref_test_")
        self.studio_db_path = os.path.join(self._tmp.name, "studio.db")
        self.ref_db_path = os.path.join(self._tmp.name, "reference_vehicles.sqlite")
        self.studio_db = StudioDB(self.studio_db_path)
        self.catalog = OfflineVehicleCatalog(self.ref_db_path)

    def tearDown(self):
        self._tmp.cleanup()

    def test_import_gor3a_and_query_hierarchy(self):
        sample_gor3a = [
            {
                "name": "Toyota Group",
                "makes": [
                    {
                        "name": "Toyota",
                        "models": [
                            {
                                "name": "Hilux",
                                "generations": [
                                    {
                                        "name": "VIII (AN120/AN130)",
                                        "year_start": 2015,
                                        "year_end": 2024,
                                        "engines": [
                                            {
                                                "name": "2.8 D-4D (1GD-FTV)",
                                                "fuel_type": "diesel",
                                                "specs": {
                                                    "displacement_cc": 2755,
                                                    "power_hp": 204,
                                                    "torque_nm": 500,
                                                    "cylinders": 4,
                                                },
                                            }
                                        ],
                                    }
                                ],
                            }
                        ],
                    }
                ],
            }
        ]
        imported = self.catalog.import_gor3a_json(sample_gor3a)
        self.assertEqual(imported["makes"], 1)
        self.assertEqual(imported["models"], 1)
        self.assertEqual(imported["engines"], 1)

        self.assertEqual(self.catalog.list_makes(), ["Toyota"])
        self.assertEqual(self.catalog.list_models("Toyota"), ["Hilux"])
        gens = self.catalog.list_generations("Toyota", "Hilux")
        self.assertEqual(len(gens), 1)
        self.assertEqual(gens[0]["year_start"], 2015)

        engines = self.catalog.list_engines("Toyota", "Hilux", year=2020)
        self.assertEqual(len(engines), 1)
        self.assertEqual(engines[0]["engine"], "2.8 D-4D (1GD-FTV)")
        self.assertEqual(engines[0]["fuel_type"], "diesel")
        self.assertEqual(engines[0]["specs"]["power_hp"], 204)

    def test_apply_specs_to_vehicle_updates_vehicle_and_configs(self):
        self.studio_db.create_vehicle({"slug": "my_hilux", "name": "My Hilux"})
        result = self.catalog.apply_specs_to_vehicle(
            self.studio_db,
            "my_hilux",
            {
                "make": "Toyota",
                "model": "Hilux",
                "year": 2021,
                "engine": "2.8 D-4D (1GD-FTV)",
                "fuel_type": "diesel",
                "specs": {"displacement_cc": 2755, "power_hp": 204},
            },
        )
        self.assertEqual(result["vehicle"]["make"], "Toyota")
        self.assertEqual(result["vehicle"]["year"], 2021)
        self.assertEqual(result["vehicle"]["fuel_type"], "diesel")

        profile = self.studio_db.resolve_vehicle_profile("my_hilux")
        self.assertIn("specs", profile["configs"])
        self.assertEqual(profile["configs"]["specs"]["displacement_cc"], 2755)

    def test_lookup_wmi_offline(self):
        self.assertEqual(lookup_wmi("JTDKN3DU5A0123456")["make"], "Toyota")
        self.assertEqual(lookup_wmi("9BWZZZ377VT004251")["make"], "Volkswagen")
        self.assertIsNone(lookup_wmi("XX"))


class TestOBDbImporter(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="obd2_obdb_test_")
        self.studio_db = StudioDB(os.path.join(self._tmp.name, "studio.db"))
        self.studio_db.create_vehicle({"slug": "ford_f150", "name": "Ford F-150"})

    def tearDown(self):
        self._tmp.cleanup()

    def test_import_obdb_v3_normalizes_bix_and_decodes_signal(self):
        # Simulate OBDb v3 signalset where cmd {"22": "0163"} has 3-byte prefix 62 01 63 (24 bits).
        # bix=24 points to the first payload byte after 62 01 63 -> normalized bix=0.
        signalset = {
            "commands": [
                {
                    "hdr": "7E0",
                    "rax": "7E8",
                    "cmd": {"22": "0163"},
                    "signals": [
                        {
                            "id": "BOOST_AIR_T",
                            "name": "Boost Air Temp",
                            "fmt": {
                                "bix": 24,
                                "len": 16,
                                "div": 10,
                                "add": -273.1,
                                "unit": "°C",
                            },
                        }
                    ],
                }
            ]
        }
        res = import_obdb_signalset(self.studio_db, "ford_f150", signalset)
        self.assertEqual(res["modules_imported"], 1)
        self.assertEqual(res["signals_imported"], 1)

        profile = self.studio_db.resolve_vehicle_profile("ford_f150")
        sig = next(s for s in profile["signals"] if s["signal_key"] == "BOOST_AIR_T")
        self.assertEqual(sig["command"], "220163")
        self.assertEqual(sig["response_prefix"], "620163")
        self.assertEqual(sig["bix"], 0)
        self.assertEqual(sig["source"], "obdb")

        # 0x0B73 = 2931 -> 2931 / 10 - 273.1 = 20.0 °C
        decoded = decode_signal(sig, [0x0B, 0x73])
        self.assertAlmostEqual(decoded, 20.0, places=1)

    def test_import_obdb_year_override_inherits_base(self):
        base_set = {
            "commands": [
                {
                    "hdr": "7E0",
                    "rax": "7E8",
                    "cmd": {"22": "0100"},
                    "signals": [{"id": "BASE_SIG", "fmt": {"bix": 24, "len": 8}}],
                }
            ]
        }
        override_set = {
            "commands": [
                {
                    "hdr": "7E0",
                    "rax": "7E8",
                    "cmd": {"22": "0200"},
                    "signals": [{"id": "YEAR_SIG", "fmt": {"bix": 24, "len": 8}}],
                }
            ]
        }
        import_obdb_signalset(self.studio_db, "ford_f150", base_set)
        import_obdb_signalset(
            self.studio_db,
            "ford_f150_2021",
            override_set,
            base_slug="ford_f150",
            vehicle_name="Ford F-150 (2021+)",
        )
        profile = self.studio_db.resolve_vehicle_profile("ford_f150_2021")
        keys = {s["signal_key"] for s in profile["signals"]}
        self.assertIn("BASE_SIG", keys)
        self.assertIn("YEAR_SIG", keys)

    def test_import_obdb_sae_modes_and_non_7e_rx_inference(self):
        signalset = {
            "commands": [
                {
                    "hdr": "7D0",
                    "cmd": {"06": "01"},
                    "signals": [{"id": "MISFIRE_MON", "fmt": {"bix": 16, "len": 16}}],
                }
            ]
        }
        import_obdb_signalset(self.studio_db, "ford_sae_mod", signalset)
        profile = self.studio_db.resolve_vehicle_profile("ford_sae_mod")
        mod = next(m for m in profile["modules"] if m["tx_id"] == "7D0")
        self.assertEqual(mod["rx_id"], "7D8")
        self.assertEqual(mod["protocol"], "obd2_j1979")


class TestVinAutoFillAndServerRoutes(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="obd2_vin_srv_")
        self.db_path = os.path.join(self._tmp.name, "studio.db")
        self.ref_path = os.path.join(self._tmp.name, "reference.sqlite")
        self.catalog_path = os.path.join(self._tmp.name, "catalog.json")
        self.db = StudioDB(self.db_path)
        self.catalog = OfflineVehicleCatalog(self.ref_path)
        self.catalog.import_gor3a_json([
            {
                "name": "Ford",
                "makes": [
                    {
                        "name": "Ford",
                        "models": [
                            {
                                "name": "F-150",
                                "generations": [
                                    {
                                        "name": "XIV",
                                        "year_start": 2021,
                                        "year_end": 2025,
                                        "engines": [
                                            {
                                                "name": "3.5L EcoBoost V6",
                                                "fuel_type": "gasoline",
                                                "specs": {"displacement_cc": 3496, "power_hp": 400},
                                            }
                                        ],
                                    }
                                ],
                            }
                        ],
                    }
                ],
            }
        ])
        self.bridge = OBDBridge(db=self.db)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
        self.server.studio_db = self.db
        self.server.studio_bridge = self.bridge
        self.server.catalog_path = self.catalog_path
        self.server.reference_catalog = self.catalog
        self.base_url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.bridge.disconnect()
        self.server.shutdown()
        self.server.server_close()
        self._tmp.cleanup()

    def test_decode_vin_nhtsa_and_offline_fallback(self):
        fake_nhtsa = {
            "Results": [
                {
                    "Make": "FORD",
                    "Model": "F-150",
                    "ModelYear": "2021",
                    "DisplacementL": "3.5",
                    "EngineCylinders": "6",
                    "FuelTypePrimary": "Gasoline",
                    "BodyClass": "Pickup",
                }
            ]
        }

        class _FakeResp(io.BytesIO):
            def __enter__(self):
                return self
            def __exit__(self, *args):
                self.close()

        opener = lambda req, timeout=5.0: _FakeResp(json.dumps(fake_nhtsa).encode("utf-8"))
        res = autofill_vehicle_from_vin("1FTFW1E85MFA00001", catalog=self.catalog, opener=opener)
        self.assertTrue(res["ok"])
        self.assertEqual(res["source"], "nhtsa_vpic")
        self.assertEqual(res["vehicle"]["make"], "FORD")
        self.assertEqual(res["vehicle"]["year"], 2021)
        self.assertEqual(res["vehicle"]["fuel_type"], "gasoline")
        self.assertEqual(len(res["catalog_matches"]), 1)

        # Offline fallback when opener raises network error
        def _fail_opener(req, timeout=5.0):
            raise OSError("Network unreachable")

        fb = autofill_vehicle_from_vin("1FTFW1E85MFA00001", catalog=self.catalog, opener=_fail_opener)
        self.assertTrue(fb["ok"])
        self.assertEqual(fb["source"], "offline_wmi")
        self.assertEqual(fb["vehicle"]["make"], "Ford")

    def test_reference_and_autofill_endpoints(self):
        with urlopen(f"{self.base_url}/api/reference/makes") as r:
            body = json.loads(r.read().decode("utf-8"))
        self.assertTrue(body["ok"])
        self.assertEqual(body["makes"], ["Ford"])

        with urlopen(f"{self.base_url}/api/reference/engines?make=Ford&model=F-150&year=2022") as r:
            body = json.loads(r.read().decode("utf-8"))
        self.assertTrue(body["ok"])
        self.assertEqual(body["engines"][0]["specs"]["power_hp"], 400)

        self.db.create_vehicle({"slug": "my_f150", "name": "My F-150"})
        req = Request(
            f"{self.base_url}/api/vehicles/my_f150/import-obdb",
            data=json.dumps({
                "signalset": {
                    "commands": [
                        {
                            "hdr": "7E0",
                            "rax": "7E8",
                            "cmd": {"22": "0100"},
                            "signals": [{"id": "TEST_OBDB", "fmt": {"bix": 24, "len": 8}}],
                        }
                    ]
                }
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urlopen(req) as r:
            imp = json.loads(r.read().decode("utf-8"))
        self.assertTrue(imp["ok"])
        self.assertEqual(imp["signals_imported"], 1)


if __name__ == "__main__":
    unittest.main()
