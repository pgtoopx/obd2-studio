# OBD2 Studio — User & Deployment Guide

OBD2 Studio separates its static frontend (`docs/`) from its optional Python/SQLite backend (`server.py`), allowing zero-install diagnostics in the browser, static hosting on Cloudflare Pages / GitHub Pages, and self-hosted or cloud persistence via a configurable backend URL.

> For the interactive Spanish web manual, open [docs/guide.html](docs/guide.html) (served at `/guide.html`).

## Quick Path (First Steps)

1. **Launch the app:** Open `docs/app.html` (or `/app.html` in production) in Chrome or Edge.
2. **Connect an adapter:** Click **Conectar** and choose **Modo Demo**, **Bluetooth BLE**, **USB / Serial**, or **Wi-Fi Bridge**.
3. **Select or detect vehicle:** Confirm the active profile in the vehicle bar (or run VIN/WMI detection) so vehicle-specific PIDs, thresholds, and views load automatically.
4. **Configure backend (optional):** Open **Config -> Telemetría y Red** (`cloudMode`, `cloudUrl`, `bridgeUrl`) if you host the frontend separately from `server.py`.

## Core Workflow by Tab

| Tab | Primary Purpose | Key Actions |
|---|---|---|
| **Monitor** | Live telemetry & safety | Watch gauges/charts, enable acoustic thermal/battery alerts, switch custom views, record sessions. |
| **Diagnóstico** | Faults & ECU scanning | Read/clear DTCs (KOEO `RPM == 0` guard), check I/M Readiness & Mode `06`/`09`, discover ECUs, read `F180..F19E`, sweep `22 xxxx` DIDs. |
| **Terminal** | Low-level bus access | Send `AT`/`ST`/OBD/UDS commands, inspect raw hex frames, run passive CAN sniffer (`ATMA`/`STM`). |
| **Sesiones** | Recordings & replay | Inspect IndexedDB recordings, export `.csv`/`.jsonl`, replay sessions offline, sync SQLite sessions, view `app_trace.jsonl`. |
| **Explorar** | Discovery & customization | Sweep supported PIDs (`0100`–`0180`), import `.dbc` signal definitions, build custom dashboard views. |

## Frontend & Backend Modes

| Mode (`cloudMode`) | Behavior | Best For |
|---|---|---|
| `auto` | Uses same-origin `/api/*` on `localhost`/`127.0.0.1`, or `cloudUrl` when hosted on static CDNs (`*.pages.dev`, `*.github.io`, `file:`, Capacitor, or when `cloudUrl` differs from origin). | Default for all users |
| `cloud` | Always routes `/api/*` to `cloudUrl`. | Static frontend talking to a remote/self-hosted API server |
| `bridge` | Always routes `/api/*` to `bridgeUrl` (`http://127.0.0.1:8080`). | Static frontend talking to your local PC Python server + Wi-Fi ELM327 |
| `offline` | Disables `/api/*` network calls and runs purely on IndexedDB + built-in `catalog.json`. | Pure browser BLE/Serial usage with zero server |

## Deploying the Static Frontend to Cloudflare Pages

The `docs/` directory is self-contained (HTML, CSS, vanilla JS, Service Worker, and `docs/_headers`) with no build step required.

```bash
# Publish docs/ directly with Wrangler (Free Tier)
npx wrangler pages deploy docs --project-name obd2-studio
```

- Set **Build output directory** to `docs` and leave the **Build command** empty if connecting via Git.
- If your backend runs on a separate domain (for example `https://obd2-api.cognifycl.online`), update `defaultCloudUrl` (and optionally `"frontendMode": "split"`) in `docs/app-meta.json`, or configure it per browser under **Config -> Telemetría y Red**.
- `server.py` already sends permissive CORS headers (`Access-Control-Allow-Origin: *`, `Access-Control-Allow-Private-Network: true`) so cross-origin requests from Cloudflare Pages work out of the box.

## Self-Hosting the Optional Backend

```bash
# Local Python (zero pip dependencies)
python server.py
```

Or via Docker:

```bash
docker build -t obd2-studio .
docker run -d -p 8080:8080 -v obd2_data:/app/data -v obd2_logs:/app/logs obd2-studio
```

- **Environment variables:** `OBD_WEB_PORT` (default `8080`), `OBD_DB_PATH`, `OBD_LOGS_DIR`, `OBD_API_TOKEN`, `OBD_API_AUTH_ALL`.
- **Android APK (`mobile/`):** `mobile/scripts/sync-web.mjs` automatically maps `docs/app.html` to `mobile/www/index.html` so Capacitor boots directly into the diagnostic studio.

## Troubleshooting

| Symptom | Likely Cause | Fix |
|---|---|---|
| **Bluetooth BLE button unavailable** | Unsupported browser or non-HTTPS origin | Use Chrome or Edge over `https://` or `http://localhost`. |
| **Wi-Fi dongle fails from browser** | Browsers block raw TCP sockets (`192.168.0.10:35000`) | Run `python server.py` locally (`bridge` mode) or use the Android APK. |
| **`NO DATA` on PIDs** | Ignition is off or wrong protocol selected | Turn key to **ON** (KOEO) or start engine; retry auto-protocol (`ATSP0`). |
| **Linux Serial permission denied** | User lacks `/dev/ttyUSB*` access | Run `sudo usermod -aG dialout $USER` and re-login. |

## Checklist

- [ ] Static frontend serves `/` (`docs/index.html`), `/app.html` (`docs/app.html`), and `/guide.html` (`docs/guide.html`).
- [ ] `cloudMode` and `cloudUrl` are configured in **Config -> Telemetría y Red** (or `docs/app-meta.json`) when using a separate backend origin.
- [ ] Local Wi-Fi ELM327 adapters still use local `server.py` (`bridgeUrl`) or the Android APK (`ElmTcpPlugin`).

## Next Step

- For AI/MCP and REST API automation, see [API_USAGE.md](API_USAGE.md).
- For Android APK builds and `nexus` operational notes, see [AGENTS.md](AGENTS.md).
