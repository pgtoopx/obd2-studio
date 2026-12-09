"""Tests for offline vehicle catalog, OBDb importer, and VIN auto-fill."""

import os
import tempfile
import unittest

from db import StudioDB
from vehicle_catalog import OfflineVehicleCatalog, lookup_wmi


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


if __name__ == "__main__":
    unittest.main()
