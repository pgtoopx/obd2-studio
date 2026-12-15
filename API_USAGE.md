# OBD2 Studio — MCP & AI API Usage Guide

Connect any AI agent (Antigravity, Claude Desktop, Codex, Cursor, Gemini CLI, or custom HTTP clients) to control every OBD2 Studio diagnostic, scanner, vehicle-catalog, session, and offline raw-log analysis capability.

## Quick Path

Choose the connection mode that matches your setup:

1. **Local MCP (`stdio`, zero server required)** — talks directly to SQLite (`OBD_DB_PATH`) and `OBDBridge`:
   ```json
   {
     "mcpServers": {
       "obd2-studio": {
         "command": "python",
         "args": ["mcp_server.py"],
         "cwd": "/path/to/obd2-studio"
       }
     }
   }
   ```
2. **Remote Cloud / LAN MCP via `stdio` Proxy** — forwards tool calls to `https://obd2.cognifycl.online/mcp` (or `http://127.0.0.1:8080/mcp`):
   ```json
   {
     "mcpServers": {
       "obd2-studio-cloud": {
         "command": "python",
         "args": ["mcp_server.py", "--url", "https://obd2.cognifycl.online"],
         "cwd": "/path/to/obd2-studio",
         "env": {
           "OBD_API_TOKEN": "your-secret-token"
         }
       }
     }
   }
   ```
3. **Direct Streamable HTTP MCP** — `POST /mcp` on `server.py`:
   ```bash
   curl -X POST https://obd2.cognifycl.online/mcp \
     -H "Content-Type: application/json" \
     -H "Authorization: Bearer $OBD_API_TOKEN" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

---

## Authentication & Environment Variables

| Variable | Default | Behavior |
|---|---|---|
| `OBD_API_TOKEN` | _(unset)_ | When set, `/mcp` requires `Authorization: Bearer <token>` or `X-API-Key: <token>` (`401` otherwise). Existing PWA `/api/*` routes stay open unless `OBD_API_AUTH_ALL=1`. |
| `OBD_API_AUTH_ALL` | `0` | Set to `1` alongside `OBD_API_TOKEN` to require the bearer token on all `/api/*` endpoints too (static `/` UI remains accessible). |
| `OBD_STUDIO_URL` | _(unset)_ | Used by `mcp_server.py` when `--url` is omitted to proxy MCP calls to a remote server. |
| `OBD_ALLOW_PUBLIC_TARGET` | `0` | Blocks public IP targets on `connect_obd` / `POST /api/connect` unless set to `1`. |
| `OBD_DB_PATH` | `data/obd_studio.db` | SQLite database path shared by `server.py` and `mcp_server.py`. |
| `OBD_LOGS_DIR` | `logs/` | Directory for CSV logs and `app_trace.jsonl`. |

---

## Offline Raw Log Analysis

Analyze captures without a vehicle connected using `analyze_raw` / `POST /api/analyze/raw` or an existing SQLite session using `analyze_session` / `GET|POST /api/sessions/{id}/analyze`.

### Supported Raw Formats (`format="auto"`)
- **Plain-text ELM327 dumps**: `>CMD` blocks, `CMD -> RAW` lines, multi-line ISO-TP / KWP2000 responses, and sequential `ATSH`/`ATCRA`/`ATSP` header tracking.
- **JSONL recordings**: newline-delimited frames (`command`/`cmd`, `raw_response`/`raw`, `module_code`, `tx_id`, `rx_id`, `ts`) plus optional `app_logs` lines.
- **Session JSON exports**: `{ "session": {...}, "raw_logs": [...], "app_logs": [...] }`.
- **Existing SQLite sessions**: pass `session_id` to `analyze_session` (optionally `persist_decode: true` to backfill `raw_bus_logs.parsed_json` and `telemetry_samples`).

### Example: Analyze an ELM327 Capture via REST
```bash
curl -X POST http://127.0.0.1:8080/api/analyze/raw \
  -H "Content-Type: application/json" \
  -d '{
    "content": ">0902\n7E8 10 14 49 02 01 4B 50 54\n7E8 21 31 32 33 34 35 36 37\n7E8 22 38 39 30 31 32 33 34\n>0105\n7E8 03 41 05 9B\n>03\n7E8 04 43 01 02 99",
    "persist_session": true,
    "filename": "road_capture.txt"
  }'
```

Key decoded output sections:
- `vehicle`: detected `vin`, offline `wmi`, `fuel_type_code`, `ignition_type`, and `matched_profile`.
- `findings`: executive summary list ready for LLM reasoning.
- `signals`: per-signal stats (`first`, `last`, `min`, `max`, `avg`, `count`, `unit`) and `alerts` (`warning` / `critical` threshold breaches).
- `dtcs` & `freeze_frame`: Mode `03`/`07`/`0A` DTCs and Mode `02` snapshot.
- `uds_dtcs`, `uds_snapshots`, `uds_extended_data`, `ident_sheets`: UDS `19 02/04/06` and `F180..F19E` per `rx_id`.
- `readiness`, `mode06_results`, `mode09`, `supported_pids`: emissions readiness, Mode 06 test limits, CVN/IPT/Cal-ID, and bitmask PIDs.
- `negative_responses`, `bus_errors`, `app_logs_summary`: `7F <SID> <NRC>` descriptions, `NO DATA`/`CAN ERROR` counts, and execution trace errors.

---

## MCP Tools, Resources & Prompts

Discover live schemas anytime via MCP `tools/list`, `GET /api/ai/capabilities`, or `GET /api/openapi.json`.

| Group | MCP Tools |
|---|---|
| **Raw & Offline Decode** | `analyze_raw`, `analyze_session`, `decode_raw_frames`, `test_signal_decode` |
| **Bridge & Bus** | `get_status`, `connect_obd`, `disconnect_obd`, `get_wifi_status`, `connect_wifi`, `send_raw_command`, `send_raw_batch` |
| **Telemetry & DTCs** | `list_pids`, `set_watch_pids`, `get_telemetry`, `scan_all_pids`, `read_dtcs`, `clear_dtcs`, `manage_csv_log` |
| **ECU & UDS Scanner** | `scanner_readiness`, `scanner_discover_ecus`, `scanner_auto_detect`, `scanner_exec`, `scanner_ident_sheet`, `scanner_module_dtcs`, `scanner_clear_module_dtcs`, `scanner_did_sweep` |
| **Vehicles & Catalog** | `list_vehicles`, `get_vehicle`, `select_vehicle`, `manage_vehicle`, `manage_vehicle_item`, `import_obdb_signalset`, `autofill_vin`, `search_reference_catalog`, `manage_views` |
| **Sessions & Logs** | `manage_sessions`, `manage_app_logs`, `manage_connections` |

### MCP Resources & Prompts
- **Resources**: `obd2://status`, `obd2://vehicles`, `obd2://sessions`, `obd2://catalog/pids`, `obd2://api-usage`
- **Prompts**: `analyze_raw_log`, `diagnose_session`, `live_vehicle_triage`

---

## Key REST Endpoints for AI Clients

| Method & Path | Purpose |
|---|---|
| `GET /api/openapi.json` | Full OpenAPI 3.1.0 schema covering all REST endpoints + `/mcp` |
| `GET /api/ai/capabilities` | Machine-readable MCP tool schemas, prompts, resources, and auth status |
| `POST /api/analyze/raw` | Offline analysis of raw ELM327 / JSON / JSONL dumps |
| `GET \| POST /api/sessions/{id}/analyze` | Offline analysis of a stored SQLite session (`persist_decode=true` on `POST` backfills `telemetry_samples`) |
| `GET \| POST /mcp` | Streamable HTTP MCP JSON-RPC 2.0 endpoint |

---

## Safety Notes
- `clear_dtcs` and `scanner_clear_module_dtcs` enforce KOEO (`0 RPM`) checks unless `force=true` is passed explicitly.
- `connect_obd(mode="live"|"relay")` rejects public IP addresses unless `OBD_ALLOW_PUBLIC_TARGET=1`.
- For public deployments (e.g. `obd2.cognifycl.online`), always set `OBD_API_TOKEN` in the server environment before exposing `/mcp`.
