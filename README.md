# OBD2 Studio

An open-source, installable **PWA (Progressive Web App)**, Android APK, and cross-platform Python/SQLite bridge for **OBD-II & UDS vehicle diagnostics**, real-time sensor monitoring, multi-module DTC inspection, raw CAN bus analysis, and custom dashboard creation.

- **Web App & Interactive Docs (`docs/`):**
  - Landing Page: `docs/index.html` ([GitHub Pages](https://pgtoopx.github.io/obd2-studio/) · [Cloudflare](https://obd2.cognifycl.online))
  - Diagnostic Studio: `docs/app.html` ([Launch App](https://pgtoopx.github.io/obd2-studio/app.html))
  - Interactive User Guide: `docs/guide.html` ([Open Guide](https://pgtoopx.github.io/obd2-studio/guide.html))
- **Cloud SQLite Backend API:** `https://obd2-api.cognifycl.online` (configurable in **Config -> Telemetría y Red**)
- **Documentation Map:**
  - [GUIDE.md](GUIDE.md) — First steps, user workflows, Cloudflare Pages deployment, and self-hosting.
  - [API_USAGE.md](API_USAGE.md) — MCP server (`mcp_server.py`), REST API (`/api/openapi.json`), and offline raw-log analysis.
  - [mobile/README.md](mobile/README.md) — Capacitor Android APK (`ElmTcpPlugin`) build and installation.
  - [AGENTS.md](AGENTS.md) — Environment constraints, `nexus` APK build, and cloud deployment notes.

## Quick Start

### Option 1: Browser-Only (Zero Install)
1. Open **[OBD2 Studio](https://pgtoopx.github.io/obd2-studio/app.html)** in **Chrome** or **Edge** (optional: click **Install App** for offline PWA use).
2. Click **Conectar** and pick:
   - **Modo Demo** to test live sensors, simulated faults, and charts without a vehicle.
   - **Bluetooth BLE** for BLE 4.0/5.0 adapters (Vgate iCar Pro BLE, Veepeak BLE+, OBDLink CX).
   - **USB / Serial** for desktop USB cables or Bluetooth Classic COM ports.

### Option 2: Windows or Linux (with Wi-Fi ELM327 Bridge & SQLite)
- **Windows:** Double-click `start_windows.bat` or run `python server.py`, then open `http://127.0.0.1:8080`.
- **Linux:**
  ```bash
  chmod +x start_linux.sh
  ./start_linux.sh
  ```
  For USB/Serial adapters on Linux, add your user to `dialout`: `sudo usermod -aG dialout $USER`.

### Option 3: Android APK (Direct Wi-Fi ELM327)
Install [mobile/dist/obd2-studio-debug.apk](mobile/dist/obd2-studio-debug.apk) via `adb install -r mobile/dist/obd2-studio-debug.apk`. The native `ElmTcpPlugin` binds raw TCP sockets (`192.168.0.10:35000`) directly to the dongle Wi-Fi without requiring internet capability.

## Transport Compatibility Matrix

| Adapter Type | Browser Direct (PWA) | Supported Platforms | Notes |
| :--- | :---: | :--- | :--- |
| **Bluetooth BLE (4.0/5.0)** | **Yes** (Web Bluetooth) | Android, Windows, Linux, macOS (Chrome / Edge) | Zero install. Custom service/characteristic UUIDs supported in Config. |
| **USB / Serial / BT Classic COM** | **Yes** (Web Serial) | Windows, Linux, macOS (Chrome / Edge Desktop) | Default `38400` baud (adjustable to `115200`, `500000`, etc.). |
| **Wi-Fi ELM327 (`192.168.0.10:35000`)** | Via **Local Bridge** or **Android APK** | Windows/Linux (`server.py`) & Android (`ElmTcpPlugin`) | Browsers cannot open raw TCP sockets; use `server.py` on desktop or the APK on Android. |
| **Demo & Replay** | **Yes** (IndexedDB / SQLite) | All modern browsers & Android APK | Simulates live vehicles or replays saved `.jsonl` / SQLite `raw_bus_logs` offline. |

## Core Concepts

| Concept | What it means in OBD2 Studio |
| :--- | :--- |
| **OBD-II (SAE J1979) vs UDS (ISO 14229)** | OBD-II covers standard emissions/engine PIDs (`01xx`) and DTCs (`03`/`07`/`0A`). UDS talks to any ECU on the CAN bus (ABS, BCM, TCM, Airbag) using services like `22` (Read DID), `19` (Read DTC), and `14` (Clear DTC). |
| **PIDs & DIDs** | **PIDs** are standard 1-byte parameters (e.g. `0105` Coolant Temp). **DIDs** are 2-byte manufacturer identifiers (`22 xxxx`, plus `F180..F19E` ECU identification sheets). |
| **ISO-TP & `ATH1`** | Multi-frame CAN responses are reassembled per `rx_id` (`7E8`, `7E9`, etc.) using ELM327 headers (`ATH1`). |
| **KOEO Safety Guard** | Clearing DTCs (`04` or UDS `14`) checks that `RPM == 0` (Key On, Engine Off) to prevent accidental resets while driving. |
| **Vehicle Profiles & Inheritance** | Profiles can extend a base profile (such as `generic_obd2`), inheriting modules, signals, and dashboard views while overriding only model-specific definitions or imported `.dbc` signals. |

## Studio Workspace Tabs

1. **Monitor** — Real-time gauges, thermal health card with acoustic alerts (Coolant >= `96 °C` / `103 °C`, Battery < `11.8 V`, DPF delta-P), and custom dashboard views.
2. **Diagnóstico** — Multi-module DTC scanner (`03`/`07`/`0A` + Freeze Frame `02`), I/M Readiness (`0101`/`0141`), Mode `06`/`09`, ECU discovery (`powertrain_11bit`, `standard_can_11bit`, `full_11bit_700_7ff`, `can_29bit`, `kwp2000_legacy`), `F180..F19E` ident sheet, and `22 xxxx` DID sweep.
3. **Terminal** — Interactive `AT`/`ST`/OBD/UDS console with command history, mutating-command warnings (`04`, `14`, `2E`), and passive CAN bus sniffer (`ATMA`/`STM`).
4. **Sesiones** — Local IndexedDB recordings, CSV/JSONL export, offline **Replay** mode, SQLite cloud/bridge session sync, and `app_trace.jsonl` diagnostics.
5. **Explorar** — Supported PID auto-discovery (`0100`–`0180`), full sensor sweep, `.dbc` signal importer (Intel/Motorola + `VAL_`), and custom View Builder.
6. **Configuración** — Vehicle profile editor (with offline VIN/WMI auto-fill), **Telemetría y Red** (`auto`, `cloud`, `bridge`, `offline`), BLE UUIDs, and thermal thresholds.

## Repository Structure

| Path | Responsibility |
| :--- | :--- |
| `docs/` | Self-contained static PWA (`index.html`, `app.html`, `guide.html`, `js/`, `css/`, `sw.js`, `profiles/catalog.json`). |
| `server.py`, `obd_bridge.py` | Zero-dependency Python HTTP server (`ThreadingHTTPServer`), static asset server, REST API, and ELM327 bridge. |
| `protocol_engine.py`, `protocol_frames.py` | `ATH1` / ISO-TP reassembly, UDS `7F` NRC decoder, declarative bit-level signal decoder, ECU discovery, and DID sweep. |
| `db.py`, `dbc_importer.py`, `obdb_importer.py` | SQLite multi-vehicle schema, profile inheritance resolver, DBC/OBDb importers, and `catalog.json` generator. |
| `raw_analyzer.py`, `mcp_server.py` | Offline `.txt`/`.jsonl`/SQLite log analyzer and Streamable HTTP + `stdio` MCP server for AI agents. |
| `mobile/` | Capacitor 7 Android wrapper + `ElmTcpPlugin.java` for native Wi-Fi ELM327 sockets. |
| `tests/` | Python `unittest` suite covering protocol decoding, DB inheritance, raw log analysis, and server APIs. |

## Verification

```bash
python3 -m unittest discover -s tests -v
node -c docs/js/obd-core.js
node -c docs/js/storage.js
node -c docs/js/transports.js
node -c docs/js/app.js
node -c docs/sw.js
```
