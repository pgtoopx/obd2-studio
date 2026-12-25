# OBD2 Studio — Agent & Session Handoff Guide

Quick operational context so future sessions do not re-discover environment constraints, build paths, or cloud deployment quirks.

## Quick Decision Table

| Task | Where to run | Key constraint |
|---|---|---|
| Python tests & JS syntax checks | Local Windows host | Zero pip dependencies (`Python 3.14` stdlib + `Node 24`). |
| Build Android APK (`mobile/`) | **`nexus` via SSH (`ssh nexus`)** | **Do not build on Windows**: JDK and Android SDK are not installed locally. |
| Frontend deploy (`obd2.cognifycl.online`) | GitHub Actions (`deploy-pages`) | Cloudflare **Pages** project `obd2-studio` from `docs/` via `wrangler.jsonc` (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` secrets). |
| Backend deploy (`obd2-api.cognifycl.online`) | `nexus:~/proyectos/nexus-server` | Use `./scripts/deploy.sh obd2-studio` (automated by `deploy-web` job); Cloudflare tunnel `openclaw` is **remotely managed**. |
| Direct Android install | Local Windows host | `adb install -r mobile/dist/obd2-studio-debug.apk` (`adb` is installed on Windows). |

## Architecture Overview

| Layer | Files | Responsibility |
|---|---|---|
| SQLite store | `db.py` | Multi-vehicle schema (`vehicles`, `vehicle_modules`, `signals`, `vehicle_functions`, `vehicle_configs`, `connections`, `diagnostic_sessions`, `raw_bus_logs`, `telemetry_samples`), inheritance resolver, JSONL import/export, `docs/profiles/catalog.json` generator. Respects `OBD_DB_PATH`. |
| Protocol engine | `protocol_engine.py` | `ATH1` / ISO-TP reassembly isolated by `rx_id`, UDS `7F <SID> <NRC>` decoder, declarative bit-level `decode_signal`, I/M Readiness (`0101`/`0141`), Mode `06`/`0906`/`0908`, UDS `19 02/04/06` & `14`, ECU discovery (`powertrain_11bit`, `standard_can_11bit`, `full_11bit_700_7ff`, `can_29bit`, `kwp2000_legacy`), `F180..F19E` ident sheet, `22 xxxx` DID sweep, VIN/fuel auto-detect. |
| Bridge & HTTP server | `obd_bridge.py`, `server.py` | Stdlib `ThreadingHTTPServer` serving `docs/` and REST API (`/api/vehicles*`, `/api/connections*`, `/api/scanner/*`, `/api/sessions*`). Respects `OBD_WEB_PORT` and `OBD_LOGS_DIR`. |
| PWA client | `docs/index.html`, `docs/app.html`, `docs/js/*.js`, `docs/sw.js` | Offline-first PWA (`OBDCore`, `OBDTransports`, `OBDStorage`). Split deploy: static frontend on `https://obd2.cognifycl.online` pointing to `defaultCloudUrl` (`https://obd2-api.cognifycl.online`), same-origin `/api/*` behind `server.py`, and `#inpBridgeUrl` (`http://127.0.0.1:8080`) for local Wi-Fi hardware bridging. |
| Android wrapper | `mobile/` | Capacitor 7 wrapper bundling `docs/` into `mobile/www/` + custom `ElmTcpPlugin.java` binding raw TCP sockets (`192.168.0.10:35000`) to Wi-Fi without `NET_CAPABILITY_INTERNET`. |

## Building the Android APK (`nexus`)

Why it works on `nexus` (`100.69.6.14`, Ubuntu `aarch64`):
- OpenJDK `21` and Node `v24` are installed.
- `/usr/bin/qemu-x86_64-static` + `binfmt_misc` run x86_64 Android SDK tools (`aapt2`) transparently.
- Android SDK is already installed at `/home/ubuntu/Android/Sdk` (`platform-tools`, `platforms;android-35`, `build-tools;35.0.0`).

Build steps:
1. Sync source (excluding `mobile/node_modules`, `mobile/www`, `mobile/dist`, `mobile/android/**/build`, `data/`, `logs/`, `.git/`) to `nexus:~/proyectos/nexus-server/services/obd2-studio`.
2. On `nexus`:
   ```bash
   export ANDROID_HOME="$HOME/Android/Sdk"
   export ANDROID_SDK_ROOT="$ANDROID_HOME"
   export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"
   cd ~/proyectos/nexus-server/services/obd2-studio/mobile
   npm install --no-audit --no-fund
   npm run cap:sync
   cd android
   printf "sdk.dir=%s\n" "$ANDROID_HOME" > local.properties
   chmod +x gradlew
   ./gradlew assembleDebug --no-daemon
   ```
3. Copy back to Windows:
   ```powershell
   scp "nexus:~/proyectos/nexus-server/services/obd2-studio/mobile/android/app/build/outputs/apk/debug/app-debug.apk" "mobile/dist/obd2-studio-debug.apk"
   ```

## Cloud Hosting (Split: Cloudflare Pages + `nexus` API)

- **Frontend URL**: `https://obd2.cognifycl.online` (Cloudflare Pages project `obd2-studio`, also `obd2-studio-7pt.pages.dev`, deployed from `docs/` by the `deploy-pages` CI job).
- **Backend API URL**: `https://obd2-api.cognifycl.online` (Docker container `obd2-studio` behind Cloudflare Tunnel `openclaw`).
- **Container**: `compose.obd2-studio.yml` in `nexus:~/proyectos/nexus-server`, bound only to `127.0.0.1:8085:8080` on network `nexus_public_ingress` with persistent volumes `nexus-server_obd2_studio_data` (`/app/data`) and `nexus-server_obd2_studio_logs` (`/app/logs`).
- **Deploy**: `./scripts/deploy.sh obd2-studio` (never use `--remove-orphans`; do not restart unrelated production services).
- **Cloudflare Tunnel quirk**: Tunnel `openclaw` (`9eec937b-438b-4dc3-8d47-c9f6e09feae0`) has `source: cloudflare` (remotely managed). Local edits to `/etc/cloudflared/config.yml` are ignored on restart; ingress updates must be pushed via Cloudflare API (`PUT /accounts/<acct>/cfd_tunnel/<tid>/configurations`).
- **Tailscale sidecar note**: `TAILSCALE_OAUTH_KEY` in Infisical currently fails new node registration (`invalid key`), so `obd2-studio` uses loopback `127.0.0.1:8085` behind `cloudflared` instead of a Tailscale sidecar until that key is rotated.

## Verification Checklist

```powershell
python -m unittest discover -s tests -v
node -c docs/js/obd-core.js
node -c docs/js/storage.js
node -c docs/js/transports.js
node -c docs/js/app.js
node -c docs/sw.js
```
