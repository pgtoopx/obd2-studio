# Feature: Vehicle Database & Parameter Integration

Objective: Integrate offline vehicle catalog (`gor3a/vehicle-makes-models`), OBDb `signalsets/v3` importer, NHTSA vPIC VIN auto-fill with offline WMI fallback, and UI/catalog export.
Branch: `feat/vehicle-database-integration` | Delivery: `ask-on-risk` | Forecast: ~750 lines | Runner: `python -m unittest discover -s tests -v`

## Specs

- **S1 (Offline Catalog & Specs):** Support querying an offline reference catalog of vehicle makes, models, years/generations, and engine specs, and saving extended specs into `vehicles` and `vehicle_configs` (`specs`).
- **S2 (OBDb Importer):** Import `OBDb` `signalsets/v3/*.json` (and year overrides via `extends_slug`) into `vehicle_modules` and `signals`, normalizing `bix` relative to post-prefix payload bytes.
- **S3 (VIN Auto-Fill & API):** Auto-fill vehicle metadata from VIN via NHTSA vPIC API (and optional FuelEconomy.gov), with offline WMI + catalog fallback, exposed via `server.py` endpoints.
- **S4 (UI & Offline Export):** Wire Make/Model/Year/Engine selection and VIN auto-fill into `docs/js/` and regenerate `docs/profiles/catalog.json` for offline PWA/APK usage.

## Tasks

- [x] **T1** (`S1`, inline, `done`, commit `4900633`, `Risk: none`, `python -m unittest tests/test_vehicle_db.py -v` 3/3 ok): Implement offline vehicle reference catalog (`vehicle_catalog.py`) with WMI lookup and `db.py` `specs` persistence.
- [x] **T2** (`S2`, inline, `done`, commit `78aad67`, `Risk: none`, `python -m unittest tests/test_vehicle_db.py -v` 5/5 ok): Implement `OBDb` `signalsets/v3` importer with `bix` prefix-offset normalization and `extends_slug` year-override support.
- [x] **T3** (`S3`, inline, `done`, commit `0b623c7`, `Risk: none`, `python -m unittest discover -s tests -v` 46/46 ok): Implement NHTSA vPIC VIN decoder client with offline WMI/catalog fallback and `server.py` `/api/reference/*` + `/api/vehicles/autofill-vin` routes.
- [x] **T4** (`S4`, inline, `done`, commit `34a094f`, `Risk: none`, `node -c` 5/5 ok + `python -m unittest discover -s tests -v` 46/46 ok): Wire UI controls in `docs/index.html` / `docs/js/app.js`, update `plans/vehicle-database-integration.md` checklist, and verify full suite + JS syntax.

## Log

- **L1 (2026-12-05):** Original request: "investiga si existen bases de datos para poner informacion de vehiculos y consultar de manera publica sobre vehiculos. y poder rellenar informacion, o ajustar los parametros segun modelo etc" -> "documenta y deja escrito este plan" -> "vale parte implementando, anda marcando lo implementado".
- **L2 (2026-12-05):** Created `feat/vehicle-database-integration` and initialized ODD tracking. Starting T1 inline (no Writer trigger: sequential units, <400 lines each).
