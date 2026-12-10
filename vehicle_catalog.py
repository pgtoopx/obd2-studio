"""Offline vehicle reference catalog and WMI lookup utilities."""

from contextlib import contextmanager
import json
import os
import sqlite3
import threading
import zipfile

DEFAULT_REFERENCE_DB_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "data", "reference_vehicles.sqlite"
)

# Common World Manufacturer Identifiers (3-char VIN prefix -> Make).
# Supports 3-char exact match and 2-char prefix fallback for common groups.
WMI_EXACT = {
    "1FA": "Ford",
    "1FB": "Ford",
    "1FC": "Ford",
    "1FD": "Ford",
    "1FM": "Ford",
    "1FT": "Ford",
    "1F1": "Ford",
    "1F6": "Ford",
    "3FA": "Ford",
    "1G1": "Chevrolet",
    "1GC": "Chevrolet",
    "1GT": "GMC",
    "1HG": "Honda",
    "2HG": "Honda",
    "5J6": "Honda",
    "JHM": "Honda",
    "1N4": "Nissan",
    "1N6": "Nissan",
    "3N1": "Nissan",
    "JN1": "Nissan",
    "JN8": "Nissan",
    "5NP": "Hyundai",
    "KM8": "Hyundai",
    "KMH": "Hyundai",
    "KNA": "Kia",
    "KND": "Kia",
    "5XX": "Kia",
    "KPA": "SsangYong",
    "KPT": "SsangYong",
    "9BW": "Volkswagen",
    "WVW": "Volkswagen",
    "WV1": "Volkswagen",
    "WV2": "Volkswagen",
    "3VW": "Volkswagen",
    "WAU": "Audi",
    "WBA": "BMW",
    "WBS": "BMW",
    "WBY": "BMW",
    "WDB": "Mercedes-Benz",
    "WDD": "Mercedes-Benz",
    "WDC": "Mercedes-Benz",
    "8AD": "Peugeot",
    "VF3": "Peugeot",
    "8AE": "Peugeot",
    "VF1": "Renault",
    "93Y": "Renault",
    "VF7": "Citroen",
    "ZFA": "Fiat",
    "9BD": "Fiat",
    "9BG": "Chevrolet",
    "8AG": "Chevrolet",
    "YV1": "Volvo",
    "JF1": "Subaru",
    "JF2": "Subaru",
    "JM1": "Mazda",
    "JM3": "Mazda",
    "5YJ": "Tesla",
    "7SA": "Tesla",
}

WMI_PREFIX2 = {
    "JT": "Toyota",
    "2T": "Toyota",
    "4T": "Toyota",
    "5T": "Toyota",
    "8A": "Toyota",
    "9B": "Volkswagen",
}

_REF_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS ref_makes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    make_group TEXT
);

CREATE TABLE IF NOT EXISTS ref_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    make_id INTEGER NOT NULL REFERENCES ref_makes(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    UNIQUE(make_id, name)
);

CREATE TABLE IF NOT EXISTS ref_generations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model_id INTEGER NOT NULL REFERENCES ref_models(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    year_start INTEGER,
    year_end INTEGER,
    UNIQUE(model_id, name, year_start, year_end)
);

CREATE TABLE IF NOT EXISTS ref_engines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    generation_id INTEGER NOT NULL REFERENCES ref_generations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    fuel_type TEXT NOT NULL DEFAULT 'universal',
    specs_json TEXT NOT NULL DEFAULT '{}',
    UNIQUE(generation_id, name)
);
"""


def lookup_wmi(vin):
    """Return offline manufacturer info from a VIN's 3-character WMI prefix."""
    cleaned = str(vin or "").strip().upper()
    if len(cleaned) < 3:
        return None
    wmi = cleaned[:3]
    make = WMI_EXACT.get(wmi) or WMI_PREFIX2.get(wmi[:2])
    if not make:
        return None
    return {"wmi": wmi, "make": make}


class OfflineVehicleCatalog:
    """SQLite-backed offline vehicle catalog compatible with gor3a/vehicle-makes-models."""

    def __init__(self, db_path=None):
        self.db_path = db_path or DEFAULT_REFERENCE_DB_PATH
        self._lock = threading.RLock()

    @contextmanager
    def _connect(self):
        with self._lock:
            conn = sqlite3.connect(self.db_path, timeout=10.0, check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys = ON;")
            conn.execute("PRAGMA busy_timeout = 5000;")
            try:
                with conn:
                    yield conn
            finally:
                conn.close()

    def ensure_schema(self):
        """Create reference catalog tables if they do not exist."""
        parent = os.path.dirname(os.path.abspath(self.db_path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        with self._connect() as conn:
            conn.executescript(_REF_SCHEMA_SQL)

    def is_available(self):
        return os.path.exists(self.db_path)

    def import_gor3a_json(self, payload):
        """Import hierarchical gor3a/vehicle-makes-models JSON into SQLite."""
        self.ensure_schema()
        if isinstance(payload, list):
            groups = payload
        elif isinstance(payload, dict) and "makes" in payload:
            groups = [payload]
        else:
            groups = payload.get("groups", [])
        counts = {"makes": 0, "models": 0, "generations": 0, "engines": 0}

        with self._connect() as conn:
            for group in groups:
                group_name = str(group.get("group") or group.get("name") or "").strip() or None
                for make_obj in group.get("makes") or []:
                    make_name = str(make_obj.get("name") or "").strip()
                    if not make_name:
                        continue
                    conn.execute(
                        "INSERT OR IGNORE INTO ref_makes (name, make_group) VALUES (?, ?)",
                        (make_name, group_name),
                    )
                    make_id = conn.execute(
                        "SELECT id FROM ref_makes WHERE name = ?", (make_name,)
                    ).fetchone()["id"]
                    counts["makes"] += 1

                    for model_obj in make_obj.get("models") or []:
                        model_name = str(model_obj.get("name") or "").strip()
                        if not model_name:
                            continue
                        conn.execute(
                            "INSERT OR IGNORE INTO ref_models (make_id, name) VALUES (?, ?)",
                            (make_id, model_name),
                        )
                        model_id = conn.execute(
                            "SELECT id FROM ref_models WHERE make_id = ? AND name = ?",
                            (make_id, model_name),
                        ).fetchone()["id"]
                        counts["models"] += 1

                        for gen_obj in model_obj.get("generations") or []:
                            gen_name = str(gen_obj.get("name") or "Default").strip()
                            y_start = gen_obj.get("yearStart", gen_obj.get("year_start"))
                            y_end = gen_obj.get("yearEnd", gen_obj.get("year_end"))
                            conn.execute(
                                """
                                INSERT OR IGNORE INTO ref_generations
                                    (model_id, name, year_start, year_end)
                                VALUES (?, ?, ?, ?)
                                """,
                                (model_id, gen_name, y_start, y_end),
                            )
                            gen_id = conn.execute(
                                """
                                SELECT id FROM ref_generations
                                WHERE model_id = ? AND name = ?
                                  AND year_start IS ? AND year_end IS ?
                                """,
                                (model_id, gen_name, y_start, y_end),
                            ).fetchone()["id"]
                            counts["generations"] += 1

                            for eng_obj in gen_obj.get("engines") or []:
                                eng_name = str(eng_obj.get("label") or eng_obj.get("name") or "").strip()
                                if not eng_name:
                                    continue
                                raw_fuel = str(eng_obj.get("fuelType") or eng_obj.get("fuel_type") or "universal").strip()
                                fuel_lower = raw_fuel.lower()
                                if "diesel" in fuel_lower:
                                    fuel_type = "diesel"
                                elif "hybrid" in fuel_lower:
                                    fuel_type = "hybrid"
                                elif "electric" in fuel_lower:
                                    fuel_type = "electric"
                                elif "gasoline" in fuel_lower or "petrol" in fuel_lower:
                                    fuel_type = "gasoline"
                                else:
                                    fuel_type = raw_fuel or "universal"

                                specs = dict(eng_obj.get("specs") or {})
                                for k in (
                                    "cylinders", "displacementCc", "powerHp", "torqueNm",
                                    "transmission", "drivetrain", "fuelEconomyCombinedL100",
                                    "curbWeightKg", "zeroToHundredKmhS", "topSpeedKmh",
                                ):
                                    if eng_obj.get(k) is not None and k not in specs:
                                        specs[k] = eng_obj[k]

                                conn.execute(
                                    """
                                    INSERT INTO ref_engines (generation_id, name, fuel_type, specs_json)
                                    VALUES (?, ?, ?, ?)
                                    ON CONFLICT(generation_id, name) DO UPDATE SET
                                        fuel_type = excluded.fuel_type,
                                        specs_json = excluded.specs_json
                                    """,
                                    (gen_id, eng_name, fuel_type, json.dumps(specs, ensure_ascii=False)),
                                )
                                counts["engines"] += 1
        return counts

    def import_gor3a_zip(self, zip_path):
        """Import all per-make JSON files inside a gor3a vehicle-data-json.zip archive."""
        totals = {"files": 0, "makes": 0, "models": 0, "generations": 0, "engines": 0}
        with zipfile.ZipFile(zip_path, "r") as zf:
            for name in zf.namelist():
                if not name.endswith(".json"):
                    continue
                payload = json.loads(zf.read(name).decode("utf-8"))
                res = self.import_gor3a_json(payload)
                totals["files"] += 1
                for k in ("makes", "models", "generations", "engines"):
                    totals[k] += res[k]
        return totals

    def list_makes(self):
        if not self.is_available():
            return []
        with self._connect() as conn:
            rows = conn.execute("SELECT name FROM ref_makes ORDER BY name").fetchall()
            return [r["name"] for r in rows]

    def list_models(self, make):
        if not self.is_available() or not make:
            return []
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT m.name
                FROM ref_models m
                JOIN ref_makes mk ON mk.id = m.make_id
                WHERE LOWER(mk.name) = LOWER(?)
                ORDER BY m.name
                """,
                (str(make).strip(),),
            ).fetchall()
            return [r["name"] for r in rows]

    def list_generations(self, make, model):
        if not self.is_available() or not make or not model:
            return []
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT g.name, g.year_start, g.year_end
                FROM ref_generations g
                JOIN ref_models m ON m.id = g.model_id
                JOIN ref_makes mk ON mk.id = m.make_id
                WHERE LOWER(mk.name) = LOWER(?) AND LOWER(m.name) = LOWER(?)
                ORDER BY g.year_start, g.name
                """,
                (str(make).strip(), str(model).strip()),
            ).fetchall()
            return [dict(r) for r in rows]

    def list_engines(self, make, model, year=None):
        if not self.is_available() or not make or not model:
            return []
        params = [str(make).strip(), str(model).strip()]
        year_filter = ""
        if year is not None:
            year_int = int(year)
            year_filter = (
                " AND (g.year_start IS NULL OR g.year_start <= ?)"
                " AND (g.year_end IS NULL OR g.year_end >= ?)"
            )
            params.extend([year_int, year_int])

        with self._connect() as conn:
            rows = conn.execute(
                f"""
                SELECT e.name AS engine, e.fuel_type, e.specs_json,
                       g.name AS generation, g.year_start, g.year_end
                FROM ref_engines e
                JOIN ref_generations g ON g.id = e.generation_id
                JOIN ref_models m ON m.id = g.model_id
                JOIN ref_makes mk ON mk.id = m.make_id
                WHERE LOWER(mk.name) = LOWER(?) AND LOWER(m.name) = LOWER(?)
                {year_filter}
                ORDER BY g.year_start, e.name
                """,
                params,
            ).fetchall()
            out = []
            for r in rows:
                try:
                    specs = json.loads(r["specs_json"] or "{}")
                except Exception:
                    specs = {}
                out.append(
                    {
                        "engine": r["engine"],
                        "fuel_type": r["fuel_type"],
                        "generation": r["generation"],
                        "year_start": r["year_start"],
                        "year_end": r["year_end"],
                        "specs": specs,
                    }
                )
            return out

    @staticmethod
    def apply_specs_to_vehicle(studio_db, vehicle_slug, selection):
        """Apply selected vehicle metadata and extended specs to StudioDB."""
        fields = {}
        for key in ("make", "model", "year", "engine", "fuel_type"):
            if selection.get(key) is not None:
                fields[key] = selection[key]
        updated_vehicle = studio_db.update_vehicle(vehicle_slug, fields) if fields else studio_db.get_vehicle(vehicle_slug)
        specs = selection.get("specs") or {}
        if specs:
            studio_db.upsert_config(vehicle_slug, "specs", specs)
        return {"vehicle": updated_vehicle, "specs": specs}
