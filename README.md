# OBD2 Studio

An open-source, installable **PWA (Progressive Web App)** and cross-platform Python Wi-Fi bridge for **OBD-II & UDS vehicle diagnostics**, real-time sensor monitoring, DTC inspection, raw CAN bus analysis, and custom dashboard creation.

- **Landing, Studio App & Interactive Guide (`docs/`):**
  - Landing Page: `docs/index.html` ([https://pgtoopx.github.io/obd2-studio/](https://pgtoopx.github.io/obd2-studio/))
  - Diagnostic Studio App: `docs/app.html` ([https://pgtoopx.github.io/obd2-studio/app.html](https://pgtoopx.github.io/obd2-studio/app.html))
  - Interactive User Guide: `docs/guide.html` ([https://pgtoopx.github.io/obd2-studio/guide.html](https://pgtoopx.github.io/obd2-studio/guide.html))
- **Cloudflare Pages Frontend:** `https://obd2.cognifycl.online`
- **Cloud SQLite Backend API:** `https://obd2-api.cognifycl.online` (configurable in **Config -> Telemetría y Red**)
- **User & Cloudflare Pages Deployment Guide:** [GUIDE.md](GUIDE.md)
- **Android APK (`mobile/`):** [mobile/dist/obd2-studio-debug.apk](mobile/dist/obd2-studio-debug.apk) (see [mobile/README.md](mobile/README.md) and [AGENTS.md](AGENTS.md))
- **AI / MCP & REST API Guide:** [API_USAGE.md](API_USAGE.md) (`python mcp_server.py`, `/mcp`, `/api/analyze/raw`, `/api/openapi.json`)

## Transport Compatibility Matrix

| Adapter Type | Works Directly in Browser (GitHub Pages)? | Supported Platforms | Notes |
| :--- | :---: | :--- | :--- |
| **Bluetooth BLE (4.0/5.0)** | **Yes** (Web Bluetooth) | Android, Windows, Linux, macOS (Chrome / Edge) | Zero installation. Ideal for Vgate iCar Pro BLE, Veepeak BLE+, OBDLink CX. |
| **USB / Serial / BT Classic COM** | **Yes** (Web Serial) | Windows, Linux, macOS (Chrome / Edge Desktop) | Works like ESP32 web flashers (`/dev/ttyUSB0`, `/dev/rfcomm0`, `COMx`). |
| **Wi-Fi ELM327 (`192.168.0.10:35000`)** | Via **Local Bridge** or **Android APK** | Windows/Linux (`server.py`) & Android (`ElmTcpPlugin`) | Browsers cannot open raw TCP sockets; use the Android APK (`mobile/`) for direct phone-to-dongle TCP or `server.py` on desktop. |
| **Demo & SQLite Replay** | **Yes** (Client-Side JS / SQLite) | All modern browsers & Android APK | Simulates vehicles or replays saved `.jsonl` / SQLite `raw_bus_logs` sessions offline. |

## Quick Start

### Option 1: Browser-Only (Zero Install)
Open **[https://pgtoopx.github.io/obd2-studio/](https://pgtoopx.github.io/obd2-studio/)** in Chrome or Edge, click **Install App** (optional for offline use), and connect directly via **Bluetooth BLE** or **USB / Serial**.

### Option 2: Windows (with Wi-Fi Bridge support)
Double-click `start_windows.bat` or run:
```powershell
python server.py
```
Then open `http://127.0.0.1:8080` (or keep using the GitHub Pages PWA — it will automatically connect to the local bridge at `127.0.0.1:8080`).

### Option 3: Linux (with Wi-Fi Bridge support)
```bash
chmod +x start_linux.sh
./start_linux.sh
```
For USB/Serial adapters on Linux, make sure your user is in the `dialout` group (`sudo usermod -aG dialout $USER`).

## Key Capabilities

- **Post-Reassembly & Coolant Bleed Monitor**:
  - DTC Scanner (Modes `0101`, `03`, `07`, `0A`, `02` Freeze Frame) with KOEO (`RPM == 0`) guard before clearing codes (`04`).
  - Coolant thermal gauge & live chart (`0105`, `0167`), EGR Gas Temp (`016B`), Oil Temp (`015C`), IAT (`010F`), and Charge Air Cooler (`0177`) with threshold alerts.
  - Intake/boost leak checks: MAP (`010B`) vs Baro (`0133`), Turbo Commanded vs Actual (`0170`), VGT Actuator (`0171`), MAF (`0110`), EGR Commanded & Error (`012C` / `012D`), Common Rail (`0123`), Fuel Level (`012F`), Battery Voltage (`ATRV` / `0142`), and DPF Delta-P (`017A`).
- **Full Sensor Explorer**: Auto-discovers supported PIDs (`0100`–`0180`), sweeps all sensors on demand, and logs telemetry to downloadable CSV.
- **Custom View Builder**: Build and persist custom dashboards with gauges, cards, and real-time Canvas charts.
- **Offline PWA**: Service Worker caches assets so the app works without internet when connected to an OBD-II Wi-Fi hotspot (`V-LINK`) or out on the road.
