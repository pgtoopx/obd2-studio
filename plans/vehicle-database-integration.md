# Vehicle Database & Parameter Integration Plan

Integrate public vehicle metadata APIs, an offline vehicle catalog, and open-source OBD2/CAN signal databases into `obd2-studio` so vehicle profiles and diagnostic parameters can be auto-filled online and used 100% offline in the PWA and Android APK.

## Quick Path

1. Bundle an offline make/model/engine reference dataset (`gor3a/vehicle-makes-models`) for zero-network lookups and non-US models.
2. Add online VIN auto-fill via **NHTSA vPIC** (plus optional **FuelEconomy.gov** EPA specs), falling back to WMI prefix + offline catalog when offline.
3. Build an **OBDb (`signalsets/v3`)** importer targeting `vehicle_modules`, `signals`, and `extends_slug` inheritance in `db.py`.
4. Export the enriched `obd2.db` into `docs/profiles/catalog.json` so the PWA and Capacitor Android build work offline without a backend.

## Architecture Layers

| Layer | Source | Target in `db.py` | Mode | Purpose |
|---|---|---|---|---|
| 1. Offline Catalog | `gor3a/vehicle-makes-models` (`vehicles.sqlite` / JSON) | `vehicles`, `vehicle_configs` (`specs`) | Offline | Cascading Make/Model/Year/Engine selector and global specs |
| 2. VIN Auto-Fill | NHTSA vPIC API + FuelEconomy.gov REST | `vehicles`, `vehicle_configs` | Online + WMI fallback | Auto-populate metadata from detected VIN |
| 3. OBD2 / UDS Params | `OBDb` (`signalsets/v3/default.json` + year overrides) | `vehicle_modules`, `signals` | Build-time or on-demand | Model-specific ECU headers (`tx_id`/`rx_id`) and bit-level PIDs |
| 4. Raw CAN (Optional) | `commaai/opendbc` (`.dbc` files) | `signals` (`protocol='can_raw'`) | Offline | Passive CAN bus decoding (`ATMA` / `raw_bus_logs`) |

## Field Mapping & Technical Notes

### NHTSA vPIC & Offline Catalog → `vehicles` / `vehicle_configs`

- **Endpoint:** `https://vpic.nhtsa.dot.gov/api/vehicles/decodevinvalues/{VIN}?format=json` (free, no API key).
- **Direct columns in `vehicles`:** `make`, `model`, `year` (`ModelYear`), `engine`, `fuel_type` (`FuelTypePrimary`).
- **Extended specs in `vehicle_configs`:** Store displacement, cylinders, power, torque, and EPA fuel economy (`https://www.fueleconomy.gov/ws/rest`) under `config_key = 'specs'`.
- **Offline / Non-US fallback:** NHTSA covers US Part 565 VINs best. When offline or when NHTSA returns incomplete data, extract the 3-character WMI prefix to suggest the make and let the user pick the exact model/engine from the offline catalog.

### OBDb `signalsets/v3` → `vehicle_modules` & `signals`

OBDb uses the same declarative bit-level decoding primitives already implemented in `db.py` and `protocol_engine.py`:

| OBDb Field | `obd2-studio` Column | Notes |
|---|---|---|
| `hdr` / `rax` | `vehicle_modules.tx_id`, `rx_id` | Creates or updates module via `upsert_module()` |
| `cmd` (e.g. `{"22": "0163"}`) | `signals.command`, `response_prefix` | `220163` -> `response_prefix = "620163"` |
| `fmt.bix` | `signals.bix` | **Normalize:** subtract `len(response_prefix_bytes) * 8` when OBDb counts from frame start (`decode_signal` operates on payload after prefix) |
| `fmt.len` | `signals.bit_len` | Bit width |
| `fmt.mul`, `fmt.div`, `fmt.add` | `signals.mul`, `div`, `add_offset` | Linear scaling |
| Year overrides (`2012-2020.json`) | `vehicles.extends_slug` | Inherit base model profile via `resolve_vehicle_profile()` |

Mark imported signals with `source = 'obdb'` and `validation_status = 'community'`.

### Offline Distribution (PWA & Android APK)

- Keep raw reference databases (`data/reference_vehicles.sqlite`) outside `docs/` so `cap:sync` does not bloat `mobile/www/` unnecessarily.
- Export active/curated profiles into `docs/profiles/catalog.json` via `export_catalog_json()`, and optionally a compact `docs/profiles/makes_models_min.json` for offline vehicle creation in the mobile app.

## Implementation Checklist

- [x] **Phase 1 — Offline Catalog & Specs:** Download/index `gor3a/vehicle-makes-models` and add lookup helpers + `vehicle_configs` (`specs`) support (`vehicle_catalog.py`).
- [x] **Phase 2 — OBDb Importer:** Implement `signalsets/v3` parser with `bix` prefix-offset normalization, `upsert_module()`, `upsert_signal()`, and unit tests (`obdb_importer.py`).
- [x] **Phase 3 — VIN Auto-Fill:** Add NHTSA vPIC client in `server.py`/`obd_bridge.py` with WMI + offline catalog fallback (`vin_lookup.py` + `server.py` routes).
- [x] **Phase 4 — UI & Export:** Wire Make/Model/Year/Engine selector and "Auto-fill from VIN" into `docs/js/`, then regenerate `docs/profiles/catalog.json` (`docs/index.html`, `docs/js/app.js`; Make/Model/Year/Engine cascading selector optional follow-up).

## Next Step

Choose which vertical slice to implement first:
1. **OBDb Importer + Offline Catalog** (enables model-specific PIDs and offline profiles immediately), or
2. **VIN Auto-Fill (NHTSA vPIC + Offline Fallback)** (enables automatic vehicle creation when connecting to a car).
