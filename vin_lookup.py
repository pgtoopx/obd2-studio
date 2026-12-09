"""VIN decoding via NHTSA vPIC API with offline WMI and catalog fallback."""

import json
from urllib.parse import quote
from urllib.request import Request, urlopen

from vehicle_catalog import OfflineVehicleCatalog, lookup_wmi

NHTSA_VPIC_URL = "https://vpic.nhtsa.dot.gov/api/vehicles/decodevinvalues/{vin}?format=json"

_FUEL_MAP = {
    "diesel": "diesel",
    "gasoline": "gasoline",
    "petrol": "gasoline",
    "electric": "electric",
    "hybrid": "hybrid",
    "plug-in hybrid": "hybrid",
    "flexible fuel vehicle (ffv)": "gasoline",
}


def _normalize_fuel(raw_fuel):
    text = str(raw_fuel or "").strip().lower()
    if not text:
        return "universal"
    for key, normalized in _FUEL_MAP.items():
        if key in text:
            return normalized
    return "universal"


def _build_engine_label(row):
    disp = str(row.get("DisplacementL") or "").strip()
    cyl = str(row.get("EngineCylinders") or "").strip()
    model = str(row.get("EngineModel") or "").strip()
    parts = []
    if disp:
        parts.append(f"{disp}L")
    if cyl:
        parts.append(f"{cyl}cyl")
    if model:
        parts.append(f"({model})")
    return " ".join(parts) if parts else None


def decode_vin_nhtsa(vin, timeout=5.0, opener=None):
    """Query NHTSA vPIC decodevinvalues endpoint for a VIN."""
    cleaned = str(vin or "").strip().upper()
    if len(cleaned) < 5:
        raise ValueError("VIN must have at least 5 characters")
    url = NHTSA_VPIC_URL.format(vin=quote(cleaned))
    req = Request(url, headers={"Accept": "application/json", "User-Agent": "obd2-studio/1.0"})
    http_open = opener or urlopen
    with http_open(req, timeout=timeout) as resp:
        payload = json.loads(resp.read().decode("utf-8"))

    results = payload.get("Results") or []
    if not results:
        return None
    row = results[0]
    make = str(row.get("Make") or "").strip()
    model = str(row.get("Model") or "").strip()
    if not make and not model:
        return None

    year_raw = str(row.get("ModelYear") or "").strip()
    year = int(year_raw) if year_raw.isdigit() else None
    engine = _build_engine_label(row)
    fuel_type = _normalize_fuel(row.get("FuelTypePrimary"))
    specs = {
        k: v
        for k, v in {
            "body_class": str(row.get("BodyClass") or "").strip() or None,
            "displacement_l": str(row.get("DisplacementL") or "").strip() or None,
            "cylinders": str(row.get("EngineCylinders") or "").strip() or None,
            "plant_country": str(row.get("PlantCountry") or "").strip() or None,
            "drive_type": str(row.get("DriveType") or "").strip() or None,
            "trim": str(row.get("Trim") or "").strip() or None,
            "source": "nhtsa_vpic",
        }.items()
        if v is not None
    }
    return {
        "make": make or None,
        "model": model or None,
        "year": year,
        "engine": engine,
        "fuel_type": fuel_type,
        "specs": specs,
    }


def autofill_vehicle_from_vin(vin, catalog=None, timeout=5.0, opener=None):
    """
    Decode VIN via NHTSA vPIC, enriching with or falling back to OfflineVehicleCatalog + WMI.
    """
    cleaned = str(vin or "").strip().upper()
    if len(cleaned) < 3:
        return {
            "ok": False,
            "vin": cleaned,
            "source": "none",
            "vehicle": {},
            "specs": {},
            "catalog_matches": [],
            "error": "VIN must have at least 3 characters",
        }

    ref_catalog = catalog or OfflineVehicleCatalog()
    nhtsa_data = None
    nhtsa_error = None
    if len(cleaned) >= 5:
        try:
            nhtsa_data = decode_vin_nhtsa(cleaned, timeout=timeout, opener=opener)
        except Exception as exc:
            nhtsa_error = str(exc)

    if nhtsa_data and nhtsa_data.get("make"):
        make = nhtsa_data["make"]
        model = nhtsa_data.get("model")
        year = nhtsa_data.get("year")
        matches = (
            ref_catalog.list_engines(make, model, year=year)
            if make and model
            else []
        )
        return {
            "ok": True,
            "vin": cleaned,
            "source": "nhtsa_vpic",
            "vehicle": {
                "make": make,
                "model": model,
                "year": year,
                "engine": nhtsa_data.get("engine"),
                "fuel_type": nhtsa_data.get("fuel_type", "universal"),
            },
            "specs": nhtsa_data.get("specs", {}),
            "catalog_matches": matches,
        }

    wmi_info = lookup_wmi(cleaned)
    if wmi_info:
        make = wmi_info["make"]
        models = ref_catalog.list_models(make)
        return {
            "ok": True,
            "vin": cleaned,
            "source": "offline_wmi",
            "vehicle": {"make": make, "model": None, "year": None, "engine": None, "fuel_type": "universal"},
            "specs": {"wmi": wmi_info["wmi"], "source": "offline_wmi"},
            "catalog_models": models,
            "catalog_matches": [],
            "online_error": nhtsa_error,
        }

    return {
        "ok": False,
        "vin": cleaned,
        "source": "none",
        "vehicle": {},
        "specs": {},
        "catalog_matches": [],
        "error": nhtsa_error or "VIN could not be decoded online or via offline WMI",
    }
