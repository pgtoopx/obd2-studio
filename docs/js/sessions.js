/**
 * OBD2 Studio — Sessions (IndexedDB Recordings, SQLite/Cloud Sync, Replay, Raw Bus & App Log Inspector)
 */

let currentAppLogSource = { type: "client", sessionId: null, recordingId: null, title: "Buffer local del navegador" };
let currentAppLogRows = [];
const _recordingSeenAppKeys = new WeakMap();

function _sessLog(level, event, message, data = null) {
  try {
    if (typeof OBDAppLogger !== "undefined" && OBDAppLogger && typeof OBDAppLogger.log === "function") {
      return OBDAppLogger.log(level, "sessions", event, message, data, { layer: "js" });
    }
  } catch (_) {}
  return null;
}

function updateClientRawCount() {
  const cnt = OBDTransports?.rawBusBuffer?.list().length || 0;
  const el = document.getElementById("clientRawCount");
  if (el) el.innerText = String(cnt);
}

function updateClientAppLogCount() {
  const cnt = typeof OBDAppLogger !== "undefined" && OBDAppLogger?.list ? OBDAppLogger.list().length : 0;
  for (const id of ["clientAppLogCount", "clientAppLogCountRaw"]) {
    const el = document.getElementById(id);
    if (el) el.innerText = String(cnt);
  }
}

async function refreshSqliteSessions() {
  const listEl = document.getElementById("sqliteSessionsList");
  updateClientRawCount();
  updateClientAppLogCount();
  if (!listEl) return;

  if (!OBDCore.ProfileStore.backendAvailable) {
    listEl.innerHTML = `<div class="text-xs text-slate-400 bg-slate-950/60 border border-slate-800 rounded-lg p-2.5">Servidor SQLite sin conexión. Usa <strong>Bus Local</strong> para inspeccionar y exportar las tramas de la sesión actual.</div>`;
    return;
  }

  try {
    const res = await apiFetchJson("/api/sessions?limit=30");
    const sessions = res.data?.sessions || [];
    if (!sessions.length) {
      listEl.innerHTML = `<div class="text-xs text-slate-400 bg-slate-950/60 border border-slate-800 rounded-lg p-2.5">No hay sesiones registradas en SQLite aún.</div>`;
      return;
    }
    listEl.innerHTML = sessions.map((s) => `
      <div class="row-compact text-xs min-w-0">
        <div class="min-w-0 flex-1 basis-[220px]">
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="font-bold text-white">Sesión #${s.id}</span>
            <span class="chip-meta bg-sky-500/15 text-sky-300 font-mono">${escapeHtml(s.vehicle_slug || "--")}</span>
            <span class="chip-meta bg-slate-800 text-slate-300 font-mono">${escapeHtml(s.mode)} • ${escapeHtml(s.status)}</span>
            ${s.vin ? `<span class="chip-meta bg-purple-500/15 text-purple-300 font-mono">VIN ${escapeHtml(s.vin)}</span>` : ""}
          </div>
          <div class="text-[11px] font-mono text-slate-400 mt-0.5 leading-snug">
            ${escapeHtml((s.started_at || "").slice(0, 19).replace("T", " "))} • Tramas: <strong class="text-white">${s.raw_count || 0}</strong> • Muestras: <strong class="text-white">${s.sample_count || 0}</strong> • App logs: <strong class="text-white">${s.app_log_count || 0}</strong>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1 shrink-0">
          <button onclick="startSqliteReplay(${s.id})" class="btn-icon-sm bg-purple-500 hover:bg-purple-400 text-slate-950" title="Reproducir sesión">
            ▶ Replay
          </button>
          <button onclick="inspectSqliteSession(${s.id})" class="btn-icon-sm bg-sky-500 hover:bg-sky-400 text-slate-950" title="Inspeccionar Bus" aria-label="Inspeccionar Bus">
            🔍 Bus
          </button>
          <button onclick="redecodeSqliteSession(${s.id}, this)" class="btn-icon-sm bg-purple-500/20 hover:bg-purple-500/30 text-purple-200 border border-purple-500/30" title="Re-decodificar" aria-label="Re-decodificar">
            🔄 Re-dec.
          </button>
          <button onclick="inspectSqliteAppLogs(${s.id})" class="btn-icon-sm bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/30" title="Ver App Log" aria-label="Ver App Log">
            📋 Log
          </button>
          <a href="${escapeHtml(getApiPrefix())}/api/sessions/${s.id}/export?format=csv" download="session_${s.id}.csv" onclick="return handleSqliteExport(event, ${s.id}, 'csv')" class="btn-icon-sm bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30" title="Exportar procesado (CSV)" aria-label="Exportar procesado">
            ⬇ CSV
          </a>
          <a href="${escapeHtml(getApiPrefix())}/api/sessions/${s.id}/export?format=jsonl" download="obd2_session_${s.id}.jsonl" onclick="return handleSqliteExport(event, ${s.id}, 'jsonl')" class="btn-icon-sm bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30" title="Exportar tramas raw (JSONL)" aria-label="Exportar raw">
            ⬇ Raw
          </a>
        </div>
      </div>
    `).join("");
  } catch (_) {
    listEl.innerHTML = `<div class="text-xs text-slate-400">Error consultando sesiones SQLite.</div>`;
  }
}

async function inspectSqliteSession(sessionId) {
  try {
    const res = await apiFetchJson(`/api/sessions/${sessionId}/raw?limit=500`);
    if (!res.ok || !res.data?.ok) return;
    const logs = res.data.logs || [];
    currentRawBusSource = { type: "sqlite", sessionId };
    currentRawBusRows = logs.map((l) => {
      const nrcs = l.parsed?.negative_responses || [];
      return {
        iso_time: l.iso_time,
        module_code: l.module_code || "ECM",
        tx_id: l.tx_id || "7DF",
        rx_id: l.rx_id || "--",
        cmd: l.command,
        raw: l.raw_response || "",
        nrc: nrcs.length ? nrcs[0] : (l.status && l.status !== "ok" ? l.status : null),
        latency_ms: l.parsed?.latency_ms ?? "--",
      };
    });
    if (typeof switchMainTab === "function") switchMainTab("sessions");
    if (typeof switchSubTab === "function") switchSubTab("sessions", "rawbus");
    renderRawBusInspector(`Sesión SQLite #${sessionId}`, `${currentRawBusRows.length} transacciones registradas`);
  } catch (_) {}
}

function loadClientRawBus() {
  const rows = OBDTransports?.rawBusBuffer?.list() || [];
  currentRawBusSource = { type: "client", sessionId: null };
  currentRawBusRows = rows;
  if (typeof switchMainTab === "function") switchMainTab("sessions");
  if (typeof switchSubTab === "function") switchSubTab("sessions", "rawbus");
  renderRawBusInspector("Buffer local del navegador", `${rows.length} transacciones en memoria`);
}

function _getFilteredAppLogs() {
  const rows = currentAppLogSource.type === "client" && typeof OBDAppLogger !== "undefined" && OBDAppLogger?.list
    ? OBDAppLogger.list()
    : currentAppLogRows;
  const level = (document.getElementById("appLogFilterLevel")?.value || "all").toLowerCase();
  const layer = (document.getElementById("appLogFilterLayer")?.value || "all").toLowerCase();
  const search = (document.getElementById("appLogFilterSearch")?.value || "").trim().toLowerCase();
  return rows.filter((e) => {
    if (level !== "all" && String(e.level || "").toLowerCase() !== level) return false;
    if (layer !== "all" && String(e.layer || "").toLowerCase() !== layer) return false;
    if (search) {
      const hay = `${e.scope || ""} ${e.event || ""} ${e.message || ""} ${e.layer || ""} ${e.data ? JSON.stringify(e.data) : ""}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
}

function toggleAppLogRow(idx) {
  const detailRow = document.getElementById(`appLogDetail_${idx}`);
  const summaryRow = document.getElementById(`appLogRow_${idx}`);
  if (!detailRow) return;
  const isHidden = detailRow.classList.contains("hidden");
  detailRow.classList.toggle("hidden", !isHidden);
  if (summaryRow) summaryRow.setAttribute("aria-expanded", String(isHidden));
}

function renderAppLogInspector() {
  const titleEl = document.getElementById("appLogSourceTitle");
  const metaEl = document.getElementById("appLogSourceMeta");
  const tbody = document.getElementById("appLogTableBody");
  if (!tbody) return;

  if (currentAppLogSource.type === "client" && typeof OBDAppLogger !== "undefined" && OBDAppLogger?.list) {
    currentAppLogRows = OBDAppLogger.list();
  }
  const filtered = _getFilteredAppLogs();
  if (titleEl) titleEl.innerText = currentAppLogSource.title || "Inspector de App Logs";
  if (metaEl) metaEl.innerText = `${filtered.length} mostrados de ${currentAppLogRows.length} eventos registrados`;

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="py-4 text-center text-slate-400">Sin logs para los filtros seleccionados.</td></tr>`;
    return;
  }

  const levelBadge = {
    error: "bg-red-500/20 text-red-300 border-red-500/30",
    warn: "bg-amber-500/20 text-amber-300 border-amber-500/30",
    info: "bg-sky-500/15 text-sky-300 border-sky-500/30",
    debug: "bg-slate-800 text-slate-300 border-slate-700",
  };

  tbody.innerHTML = filtered.slice(-400).reverse().map((e, idx) => {
    const tStr = (e.iso_time || "").slice(11, 23) || "--";
    const lv = String(e.level || "info").toLowerCase();
    const lvCls = levelBadge[lv] || levelBadge.info;
    const durStr = e.duration_ms !== null && e.duration_ms !== undefined ? `${e.duration_ms} ms` : "--";
    const dataPretty = e.data !== null && e.data !== undefined ? JSON.stringify(e.data, null, 2) : "";
    return `
      <tr id="appLogRow_${idx}" class="hover:bg-slate-900/60">
        <td class="py-1.5 px-2 text-slate-400 whitespace-nowrap">${escapeHtml(tStr)}</td>
        <td class="py-1.5 px-2 whitespace-nowrap"><span class="chip-meta border font-bold ${lvCls}">${escapeHtml(lv.toUpperCase())}</span></td>
        <td class="py-1.5 px-2 text-purple-300 whitespace-nowrap">${escapeHtml(e.layer || "js")}</td>
        <td class="py-1.5 px-2 text-sky-300 whitespace-nowrap">${escapeHtml(e.scope || "")}<span class="text-slate-500">.</span><span class="text-white">${escapeHtml(e.event || "")}</span></td>
        <td class="py-1.5 px-2 text-slate-200 max-w-[220px] sm:max-w-md truncate" title="${escapeHtml(e.message || "")}">
          <button type="button" onclick="toggleAppLogRow(${idx})" aria-expanded="false" aria-controls="appLogDetail_${idx}" class="text-left w-full truncate hover:text-sky-300 focus:outline-none">
            <span class="text-sky-400 mr-1">▸</span>${escapeHtml(e.message || "(sin mensaje)")}
          </button>
        </td>
        <td class="py-1.5 px-2 text-right text-slate-400 whitespace-nowrap">${escapeHtml(durStr)}</td>
      </tr>
      <tr id="appLogDetail_${idx}" class="hidden bg-slate-900/70">
        <td colspan="6" class="px-2.5 py-2 text-xs font-mono text-slate-200 break-all border-t border-slate-800/60">
          <div class="text-[11px] text-slate-400 mb-1">${escapeHtml(e.iso_time || "")} • ${escapeHtml(e.layer || "js")} • ${escapeHtml(e.scope || "")}.${escapeHtml(e.event || "")}</div>
          <div class="p-2 rounded-lg bg-slate-950 border border-slate-800 select-all whitespace-pre-wrap">${escapeHtml(e.message || "")}${dataPretty ? `\n${escapeHtml(dataPretty)}` : ""}</div>
        </td>
      </tr>`;
  }).join("");
}

function loadClientAppLogs() {
  const rows = typeof OBDAppLogger !== "undefined" && OBDAppLogger?.list ? OBDAppLogger.list() : [];
  currentAppLogSource = { type: "client", sessionId: null, recordingId: null, title: "Buffer local de App Logs" };
  currentAppLogRows = rows;
  if (typeof switchMainTab === "function") switchMainTab("sessions");
  if (typeof switchSubTab === "function") switchSubTab("sessions", "applogs");
  renderAppLogInspector();
}

async function inspectSqliteAppLogs(sessionId) {
  try {
    const res = await apiFetchJson(`/api/sessions/${sessionId}/app-logs?limit=2000`);
    if (!res.ok || !res.data?.ok) {
      return showConnAlert(res.data?.error || `No se pudieron cargar App Logs de Sesión #${sessionId}.`, "error");
    }
    const logs = res.data.logs || res.data.app_logs || res.data.entries || [];
    currentAppLogSource = { type: "sqlite", sessionId, recordingId: null, title: `App Logs Sesión SQLite #${sessionId}` };
    currentAppLogRows = logs;
    if (typeof switchMainTab === "function") switchMainTab("sessions");
    if (typeof switchSubTab === "function") switchSubTab("sessions", "applogs");
    renderAppLogInspector();
  } catch (err) {
    _sessLog("error", "inspect_sqlite_applogs_error", err?.message || String(err), { sessionId, error: err });
    showConnAlert(`Error consultando App Logs: ${err?.message || err}`, "error");
  }
}

async function inspectStoredAppLogs(id) {
  const rec = await OBDStorage.getRecording(id);
  if (!rec) return;
  currentAppLogSource = {
    type: "recording",
    sessionId: null,
    recordingId: id,
    title: `App Logs Grabación (${rec.startedAt ? new Date(rec.startedAt).toLocaleString() : id})`,
  };
  currentAppLogRows = Array.isArray(rec.appLogs) ? rec.appLogs : [];
  if (typeof switchMainTab === "function") switchMainTab("sessions");
  if (typeof switchSubTab === "function") switchSubTab("sessions", "applogs");
  renderAppLogInspector();
}

async function exportAppLogsJsonl() {
  const rows = _getFilteredAppLogs();
  if (!rows.length) return showConnAlert("No hay App Logs para exportar.", "info");
  const jsonl = typeof OBDAppLogger !== "undefined" && OBDAppLogger?.exportJsonl
    ? OBDAppLogger.exportJsonl(rows)
    : rows.map((r) => JSON.stringify(r)).join("\n");
  const filename = currentAppLogSource.type === "sqlite" && currentAppLogSource.sessionId
    ? `obd2_applogs_session_${currentAppLogSource.sessionId}.jsonl`
    : `obd2_applogs_${Date.now()}.jsonl`;
  await shareOrDownloadFile(filename, jsonl, "application/x-ndjson", "OBD2 App Logs", "Traza de ejecución OBD2 Studio");
}

function clearClientAppLogs() {
  if (typeof OBDAppLogger !== "undefined" && OBDAppLogger?.clear) {
    OBDAppLogger.clear();
  }
  updateClientAppLogCount();
  if (currentAppLogSource.type === "client") {
    currentAppLogRows = [];
    renderAppLogInspector();
  }
}

async function _activateReplayTransport(transport, res) {
  activeTransport = transport;
  transportType = "replay";
  if (transport.vehicleSlug && OBDCore.ProfileStore.getVehicle(transport.vehicleSlug)) {
    await OBDCore.ProfileStore.setActiveVehicle(transport.vehicleSlug);
    renderVehicleSelector();
    applyActiveVehicleToUI();
  }
  resetMinMax();
  updateConnectionHeader();
  updateReplayBanner();
  const countBadge = document.getElementById("sensorCountBadge");
  if (countBadge) countBadge.innerText = String(getSupportedIds().length);
  if (typeof renderAllSensors === "function") renderAllSensors();
  await refreshVehicleInfo();
  if (Boolean(AppSettings.get("autoDetectOnConnect"))) {
    await autoMatchVehicleByVin({ fromConnect: true, silentIfUnchanged: true });
  }
  if (typeof scanDTCs === "function") await scanDTCs();
  if (typeof runReadinessScan === "function") {
    await runReadinessScan();
  }
  if (typeof updatePostAssemblyUI === "function") updatePostAssemblyUI();
  startPolling();
  showConnAlert(res.message || `Replay activo (${transport.replayBadge})`, "success");
}

async function startSqliteReplay(sessionId) {
  await disconnectOBD(true);
  const t = new OBDTransports.ReplayTransport(getApiPrefix());
  const res = await t.connect({ sessionId });
  if (!res.ok) {
    return showConnAlert(res.message || `Error cargando Replay #${sessionId}`, "error");
  }
  if (OBDCore.ProfileStore.backendAvailable) {
    try {
      const repRes = await apiFetchJson(`/api/sessions/${sessionId}/replay`, {
        method: "POST",
        body: JSON.stringify({ replay_readonly: true }),
      });
      if (repRes?.ok && repRes?.data?.ok) {
        t._backendReplayActive = true;
      }
    } catch (_) {}
  }
  await _activateReplayTransport(t, res);
}

async function handleSqliteExport(ev, sessionId, format = "jsonl") {
  if (!window.OBDTransports?.isCapacitorNative?.()) return true;
  if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
  const isCsv = format === "csv";
  const filename = isCsv ? `session_${sessionId}.csv` : `obd2_session_${sessionId}.jsonl`;
  const mime = isCsv ? "text/csv" : "application/x-ndjson";
  try {
    const exportUrl = `${getApiPrefix()}/api/sessions/${sessionId}/export?format=${encodeURIComponent(format)}`;
    const exportOpts = {};
    if (typeof isPinnedAuthOrigin === "function" && isPinnedAuthOrigin(exportUrl)) {
      exportOpts.credentials = "include";
      const bearer = window.OBDAuth?.getAccessToken?.();
      if (bearer) exportOpts.headers = { Authorization: `Bearer ${bearer}` };
    }
    const resp = await fetch(exportUrl, exportOpts);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const body = await resp.text();
    const res = await OBDTransports.saveOrShareNativeFile(filename, body, mime);
    if (res?.ok) {
      showConnAlert(`Sesión #${sessionId} exportada (${res.filename}).`, "success");
    }
  } catch (e) {
    showConnAlert(`Error exportando sesión #${sessionId}: ${e.message}`, "error");
  }
  return false;
}

const JSONL_CHUNK_MAX_SERIALIZED_BYTES = 768 * 1024;
const JSONL_SINGLE_LINE_LIMIT_BYTES = 1792 * 1024;
const _activeCloudUploads = new Set();

function _utf8ByteLength(str) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).length;
  }
  return unescape(encodeURIComponent(str)).length;
}

function normalizeJsonlUploadInput(content, vehicleSlug = null, vin = null) {
  if (typeof content !== "string" || !content.trim()) {
    return { lines: [], vehicle_slug: vehicleSlug, vin };
  }
  const trimmed = content.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.raw_logs)) {
        const lines = parsed.raw_logs
          .filter((entry) => entry && typeof entry === "object")
          .map((entry) => JSON.stringify(entry));
        return {
          lines,
          vehicle_slug: vehicleSlug || parsed.session?.vehicle_slug || null,
          vin: vin || parsed.session?.vin || null,
        };
      }
    } catch (_) {
      // Fall through to line-by-line JSONL parsing
    }
  }
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return { lines, vehicle_slug: vehicleSlug, vin };
}

function splitJsonlIntoChunks(contentOrLines, maxSerializedBytes = JSONL_CHUNK_MAX_SERIALIZED_BYTES) {
  const lines = Array.isArray(contentOrLines)
    ? contentOrLines.map((l) => String(l).trim()).filter(Boolean)
    : normalizeJsonlUploadInput(contentOrLines).lines;
  if (!lines.length) return [];

  const chunks = [];
  let current = [];
  let currentBytes = 0;

  for (const line of lines) {
    // JSON.stringify(line) includes outer quotes (2 bytes), matching the escaped "\n" separator.
    const serializedLineBytes = _utf8ByteLength(JSON.stringify(line)) + 2;
    if (serializedLineBytes > JSONL_SINGLE_LINE_LIMIT_BYTES) {
      throw new Error("Una línea del registro supera el límite máximo permitido por lote.");
    }
    if (current.length > 0 && currentBytes + serializedLineBytes > maxSerializedBytes) {
      chunks.push(current.join("\n"));
      current = [];
      currentBytes = 0;
    }
    current.push(line);
    currentBytes += serializedLineBytes;
  }

  if (current.length > 0) {
    chunks.push(current.join("\n"));
  }
  return chunks;
}

async function uploadJsonlInChunks({ content, filename, vehicle_slug = null, vin = null, metadata = null, allow_duplicate = false, onProgress = null }) {
  const normalized = normalizeJsonlUploadInput(content, vehicle_slug, vin);
  const chunks = splitJsonlIntoChunks(normalized.lines);
  if (!chunks.length) {
    throw new Error("El contenido JSONL está vacío.");
  }

  let sessionId = null;
  let totalImported = 0;
  let staleDeleteAttempts = 0;

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const payload = {
      content: chunks[i],
      finalize: isLast,
    };
    if (i === 0) {
      payload.filename = filename;
      payload.vehicle_slug = normalized.vehicle_slug;
      payload.vin = normalized.vin;
      if (allow_duplicate) payload.allow_duplicate = true;
      if (metadata && typeof metadata === "object") {
        payload.metadata = metadata;
      }
    } else {
      payload.session_id = sessionId;
    }

    let res = null;
    let lastErr = null;
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        res = await apiFetchJson("/api/sessions/import-jsonl", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        const transientHttp = res && !res.ok && (res.status === 429 || res.status >= 500);
        if (transientHttp && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 250 * attempt));
          continue;
        }
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 250 * attempt));
          continue;
        }
      }
    }
    if (!res) {
      if (sessionId != null) {
        await apiFetchJson(`/api/sessions/${sessionId}`, { method: "DELETE" }).catch(() => {});
      }
      throw lastErr || new Error(`Error de red subiendo lote ${i + 1}/${chunks.length}.`);
    }

    if (!res.ok || !res.data?.ok) {
      if (sessionId != null) {
        await apiFetchJson(`/api/sessions/${sessionId}`, { method: "DELETE" }).catch(() => {});
      }
      throw new Error(res.data?.error || `Error subiendo lote ${i + 1}/${chunks.length} (HTTP ${res.status}).`);
    }

    if (i === 0 && res.data.deduplicated) {
      if (res.data.status === "importing" && res.data.session_id != null && staleDeleteAttempts < 1) {
        staleDeleteAttempts += 1;
        await apiFetchJson(`/api/sessions/${res.data.session_id}`, { method: "DELETE" }).catch(() => {});
        i -= 1;
        continue;
      }
      if (res.data.status === "importing") {
        throw new Error(`La sesión incompleta #${res.data.session_id} no pudo reemplazarse automáticamente.`);
      }
      return {
        ok: true,
        session_id: res.data.session_id,
        imported_count: res.data.total_imported_count ?? 0,
        chunks: 1,
        deduplicated: true,
      };
    }

    sessionId = res.data.session_id;
    totalImported = res.data.total_imported_count ?? (totalImported + (res.data.imported_count || 0));
    if (typeof onProgress === "function") {
      onProgress({
        chunk: i + 1,
        totalChunks: chunks.length,
        importedCount: totalImported,
        sessionId,
      });
    }
  }

  return {
    ok: true,
    session_id: sessionId,
    imported_count: totalImported,
    chunks: chunks.length,
  };
}

async function uploadJsonlFileToSql(ev) {
  const file = ev?.target?.files?.[0];
  if (!file) return;
  try {
    const content = await file.text();
    const res = await uploadJsonlInChunks({
      content,
      filename: file.name,
      vehicle_slug: OBDCore.ProfileStore.getActiveVehicleSlug(),
      vin: vehicleInfo?.vin || null,
    });
    OBDCore.ProfileStore.backendAvailable = true;
    updateBackendBadge();
    await refreshSqliteSessions();
    showConnAlert(
      `JSONL importado a SQLite como Sesión #${res.session_id} (${res.imported_count} tramas).`,
      "success"
    );
  } catch (e) {
    showConnAlert(`Error subiendo JSONL (¿sin conexión al servidor SQLite?): ${e.message}`, "error");
  } finally {
    if (ev?.target) ev.target.value = "";
  }
}

async function uploadLocalBusToSql() {
  const rows = OBDTransports?.rawBusBuffer?.list() || [];
  if (!rows.length) {
    return showConnAlert("El Bus Local está vacío. Conecte o ejecute comandos primero.", "info");
  }
  try {
    const content = rows.map((r) => JSON.stringify(r)).join("\n");
    const filename = `local_bus_${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
    const res = await uploadJsonlInChunks({
      content,
      filename,
      vehicle_slug: OBDCore.ProfileStore.getActiveVehicleSlug(),
      vin: vehicleInfo?.vin || null,
    });
    const appLogs = (typeof OBDAppLogger !== "undefined" && typeof OBDAppLogger?.list === "function")
      ? OBDAppLogger.list()
      : [];
    const logUploadRes = await _uploadAppLogsBatched(res.session_id, appLogs);
    OBDCore.ProfileStore.backendAvailable = true;
    updateBackendBadge();
    await refreshSqliteSessions();
    const extraLogMsg = logUploadRes.uploaded > 0 ? ` y ${logUploadRes.uploaded} app logs` : "";
    showConnAlert(
      `Bus Local guardado en SQLite como Sesión #${res.session_id} (${res.imported_count} tramas${extraLogMsg}).`,
      "success"
    );
  } catch (e) {
    showConnAlert(`Error subiendo Bus Local (¿sin conexión al servidor SQLite?): ${e.message}`, "error");
  }
}

async function startClientBufferReplay() {
  const rows = OBDTransports?.rawBusBuffer?.list() || [];
  if (!rows.length) {
    return showConnAlert("El Bus Local está vacío. Conecte o ejecute comandos primero.", "info");
  }
  await disconnectOBD(true);
  const t = new OBDTransports.ReplayTransport(getApiPrefix());
  const res = await t.connect({ useBuffer: true, logs: rows, vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug() });
  if (!res.ok) return showConnAlert(res.message, "error");
  await _activateReplayTransport(t, res);
}

async function loadJsonlReplayFile(ev) {
  const file = ev?.target?.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    await disconnectOBD(true);
    const t = new OBDTransports.ReplayTransport(getApiPrefix());
    const res = await t.connect({ jsonlText: text, filename: file.name });
    if (!res.ok) return showConnAlert(res.message, "error");
    await _activateReplayTransport(t, res);
  } catch (e) {
    showConnAlert(`Error leyendo archivo JSONL: ${e.message}`, "error");
  } finally {
    if (ev?.target) ev.target.value = "";
  }
}

async function stepReplayOnce() {
  if (transportType !== "replay" || !activeTransport?.stepOnce) return;
  const watchIds = getWatchIdsForActiveTab();
  await activeTransport.stepOnce(watchIds, OBDCore.ProfileStore.getSignals());
  updateMinMaxStats(activeTransport.latest || {});
  if (activeTransport.batteryVoltage) {
    document.getElementById("batBadge").innerText = `${Number(activeTransport.batteryVoltage).toFixed(1)} V`;
  }
  updateReplayBanner();
  if (activeTab === "monitor" && typeof updatePostAssemblyUI === "function") {
    updatePostAssemblyUI();
  } else if (activeTab === "explore") {
    if (activeSubTabs.explore === "signals" && typeof updateAllSensorsValues === "function") {
      updateAllSensorsValues();
    } else if (activeSubTabs.explore === "views" && typeof updateCustomViewValues === "function") {
      updateCustomViewValues();
    }
  }
}

function toggleReplayPause() {
  if (transportType !== "replay" || !activeTransport?.setPaused) return;
  activeTransport.setPaused(!activeTransport.replayPaused);
  updateReplayBanner();
}

function toggleRawBusRow(idx) {
  const detailRow = document.getElementById(`rawBusDetail_${idx}`);
  const summaryRow = document.getElementById(`rawBusRow_${idx}`);
  if (!detailRow) return;
  const isHidden = detailRow.classList.contains("hidden");
  detailRow.classList.toggle("hidden", !isHidden);
  if (summaryRow) summaryRow.setAttribute("aria-expanded", String(isHidden));
}

function renderRawBusInspector(title, meta) {
  const panel = document.getElementById("rawBusInspectorPanel");
  const titleEl = document.getElementById("rawBusSessionTitle");
  const metaEl = document.getElementById("rawBusSessionMeta");
  const tbody = document.getElementById("rawBusTableBody");
  if (!panel || !tbody) return;
  panel.classList.remove("hidden");
  if (titleEl) titleEl.innerText = title;
  if (metaEl) metaEl.innerText = meta;

  if (!currentRawBusRows.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="py-3 text-center text-slate-400">Sin tramas registradas todavía.</td></tr>`;
    return;
  }

  tbody.innerHTML = currentRawBusRows.slice(-300).reverse().map((r, idx) => {
    const nrcTxt = r.nrc
      ? (typeof r.nrc === "string" ? r.nrc : `NRC 0x${r.nrc.nrc}: ${r.nrc.description || ""}`)
      : "OK";
    const nrcCls = r.nrc ? "text-amber-300" : "text-emerald-400";
    const tStr = (r.iso_time || "").slice(11, 19) || "--";
    return `
      <tr id="rawBusRow_${idx}" class="hover:bg-slate-900/60">
        <td class="py-1.5 px-2 text-slate-400 whitespace-nowrap">${escapeHtml(tStr)}</td>
        <td class="py-1.5 px-2 text-sky-300 font-bold whitespace-nowrap">${escapeHtml(r.module_code || "ECM")}</td>
        <td class="py-1.5 px-2 text-slate-300 whitespace-nowrap">${escapeHtml(r.tx_id || "7DF")} → ${escapeHtml(r.rx_id || "--")}</td>
        <td class="py-1.5 px-2 text-white font-bold whitespace-nowrap">${escapeHtml(r.cmd)}</td>
        <td class="py-1.5 px-2 text-slate-300 max-w-[160px] sm:max-w-xs truncate" title="${escapeHtml(r.raw)}">
          <button type="button" onclick="toggleRawBusRow(${idx})" aria-expanded="false" aria-controls="rawBusDetail_${idx}" class="text-left w-full truncate hover:text-sky-300 focus:outline-none">
            <span class="text-sky-400 mr-1">▸</span>${escapeHtml(r.raw)}
          </button>
        </td>
        <td class="py-1.5 px-2 ${nrcCls}">${escapeHtml(nrcTxt)}</td>
        <td class="py-1.5 px-2 text-right text-slate-400 whitespace-nowrap">${escapeHtml(r.latency_ms)} ms</td>
      </tr>
      <tr id="rawBusDetail_${idx}" class="hidden bg-slate-900/70">
        <td colspan="7" class="px-2.5 py-2 text-xs font-mono text-slate-200 break-all border-t border-slate-800/60">
          <div class="text-[11px] text-slate-400 mb-1">Trama completa (${escapeHtml(r.cmd)} • ${escapeHtml(r.tx_id || "7DF")} → ${escapeHtml(r.rx_id || "--")}):</div>
          <div class="p-2 rounded-lg bg-slate-950 border border-slate-800 select-all">${escapeHtml(r.raw || "(sin respuesta)")}</div>
        </td>
      </tr>
    `;
  }).join("");
}

async function exportRawBusJsonl() {
  if (!currentRawBusRows.length) return showConnAlert("No hay tramas para exportar.", "info");
  const jsonl = currentRawBusRows.map((r) => JSON.stringify(r)).join("\n");
  const filename = `raw_bus_${Date.now()}.jsonl`;
  const res = await OBDTransports.saveOrShareNativeFile(filename, jsonl, "application/x-ndjson");
  if (res?.ok) {
    showConnAlert(
      res.method === "capacitor-share" || res.method === "web-share"
        ? `Archivo ${res.filename} compartido.`
        : `Archivo ${res.filename} guardado/descargado.`,
      "success"
    );
  } else if (res && !res.cancelled) {
    showConnAlert(res.error || "No se pudo exportar el archivo JSONL.", "error");
  }
}

async function exportRawBusCsv() {
  if (!currentRawBusRows.length) return showConnAlert("No hay tramas para exportar.", "info");
  const csv = OBDTransports.rawBusBuffer.exportCsv(currentRawBusRows);
  const filename = currentRawBusSource.type === "sqlite" && currentRawBusSource.sessionId
    ? `raw_bus_session_${currentRawBusSource.sessionId}.csv`
    : `raw_bus_${Date.now()}.csv`;
  await shareOrDownloadFile(filename, csv, "text/csv", "Raw Bus CSV", "Exportación de tramas OBD2 Studio");
}

function _appLogEntryKey(e) {
  if (e && e.id !== undefined && e.id !== null && String(e.id).trim() !== "") {
    return `id:${e.layer || "js"}|${e.id}`;
  }
  return `sig:${e?.iso_time || ""}|${e?.layer || ""}|${e?.scope || ""}|${e?.event || ""}|${e?.message || ""}`;
}

const _recordingStreamState = new WeakMap();
let _monitorUiUnsubscribe = null;
let _monitorStatusPollTimer = null;
let _monitorWasPolling = false;
let _monitorRenderTimer = null;

function _getRecordingStreamState(rec) {
  if (!rec) return null;
  let st = _recordingStreamState.get(rec);
  if (!st) {
    st = {
      pendingChunks: [],
      flushChain: Promise.resolve(),
      unsubscribe: null,
      seenRawKeys: new Set((rec.rawRows || []).map((r) => _rawEntryKey(r))),
      seenAppKeys: new Set((rec.appLogs || []).map(_appLogEntryKey)),
      active: true,
    };
    _recordingStreamState.set(rec, st);
  }
  return st;
}

function _rawEntryKey(entry) {
  if (!entry) return "";
  if (entry.id !== undefined && entry.id !== null) return `id:${entry.id}`;
  return `${entry.iso_time || ""}|${entry.cmd || ""}|${entry.raw || ""}`;
}

function _enqueueStreamChunkFlush(rec, force = false) {
  const st = _getRecordingStreamState(rec);
  if (!rec || !st || typeof OBDStorage?.appendRawChunk !== "function") return Promise.resolve();
  if (!force && st.pendingChunks.length < 250) return st.flushChain;
  if (!st.pendingChunks.length) return st.flushChain;
  const batch = st.pendingChunks.splice(0, st.pendingChunks.length);
  st.flushChain = st.flushChain
    .then(() => OBDStorage.appendRawChunk(rec.id, batch))
    .catch((err) => {
      _sessLog("error", "storage_chunk_error", err?.message || String(err), { recordingId: rec.id, count: batch.length });
    });
  return st.flushChain;
}

function _pushRawEntryToRecording(rec, entry) {
  const st = _getRecordingStreamState(rec);
  if (!rec || !st || !st.active || !entry) return false;
  const key = _rawEntryKey(entry);
  if (st.seenRawKeys.has(key)) return false;
  st.seenRawKeys.add(key);
  rec.rawChunkedCount = (rec.rawChunkedCount || 0) + 1;
  rec.rawRows.push(entry);
  if (rec.rawRows.length > 2000) {
    rec.rawRows.shift();
  }
  st.pendingChunks.push(entry);
  _enqueueStreamChunkFlush(rec, false);
  return true;
}

async function _getFullRawRowsForRecording(rec) {
  if (!rec) return [];
  const chunks = typeof OBDStorage?.getRawChunks === "function"
    ? await OBDStorage.getRawChunks(rec.id)
    : [];
  if (Array.isArray(chunks) && chunks.length) return chunks;
  return Array.isArray(rec.rawRows) ? rec.rawRows : [];
}

function _hasActiveManualRecording() {
  if (typeof activeRecording === "undefined" || !activeRecording) return false;
  const st = _getRecordingStreamState(activeRecording);
  return Boolean(st ? st.active : isRecordingCsv);
}

function _syncRecordingBuffers(rec) {
  if (!rec) return;
  if (rec.origin === "auto" && _hasActiveManualRecording()) return;
  if (!Array.isArray(rec.rawRows)) rec.rawRows = [];
  if (!Array.isArray(rec.appLogs)) rec.appLogs = [];
  const st = _getRecordingStreamState(rec);
  const startIso = rec.startedAt || "";

  const allRaw = OBDTransports?.rawBusBuffer?.list() || [];
  const minRawId = st.minRawId || 0;
  for (const entry of allRaw) {
    if (minRawId && typeof entry.id === "number" && entry.id <= minRawId) continue;
    if (!minRawId && startIso && entry.iso_time && entry.iso_time < startIso) continue;
    _pushRawEntryToRecording(rec, entry);
  }
  _enqueueStreamChunkFlush(rec, false);

  if (typeof OBDAppLogger !== "undefined" && OBDAppLogger?.list) {
    const startedMs = startIso ? Date.parse(startIso) : NaN;
    const preWindowIso = !Number.isNaN(startedMs) ? new Date(startedMs - 60000).toISOString() : "";
    for (const entry of OBDAppLogger.list()) {
      if (preWindowIso && entry.iso_time && entry.iso_time < preWindowIso) continue;
      const key = _appLogEntryKey(entry);
      if (!st.seenAppKeys.has(key)) {
        st.seenAppKeys.add(key);
        rec.appLogs.push(entry);
      }
    }
  }
}

function _syncActiveRecordingBuffers() {
  if (_hasActiveManualRecording()) {
    _syncRecordingBuffers(activeRecording);
  } else if (autoRecording) {
    _syncRecordingBuffers(autoRecording);
  }
}

function _syncActiveRecordingRawRows() {
  _syncActiveRecordingBuffers();
}

function _createRecordingObject(opts = {}) {
  const origin = opts.origin === "auto" ? "auto" : "manual";
  const prefix = origin === "auto" ? "rec_auto_" : "rec_";
  const captureMode = opts.captureMode || (origin === "auto" ? "mixed" : "obd_poll");
  const rec = {
    id: `${prefix}${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    origin,
    captureMode,
    startedAt: opts.startedAt || new Date().toISOString(),
    endedAt: null,
    transport: typeof transportType !== "undefined" ? transportType : "obd",
    vehicleSlug: OBDCore?.ProfileStore?.getActiveVehicleSlug?.() || null,
    vin: (typeof vehicleInfo !== "undefined" ? vehicleInfo?.vin : null) || "--",
    rows: [],
    rawRows: [],
    rawChunkedCount: 0,
    appLogs: [],
  };
  if (origin === "manual" && !opts.startedAt) {
    const st = _getRecordingStreamState(rec);
    if (st) st.minRawId = OBDTransports?.rawBusBuffer?._seq || 0;
  }
  return rec;
}

function _attachRecordingListener(rec) {
  const st = _getRecordingStreamState(rec);
  if (!rec || !st) return;
  if (typeof OBDTransports?.rawBusBuffer?.addListener === "function") {
    st.unsubscribe = OBDTransports.rawBusBuffer.addListener((entry) => {
      if (!st.active) return;
      if (rec.origin === "auto" && _hasActiveManualRecording()) return;
      _pushRawEntryToRecording(rec, entry);
      if (typeof updateRecordingStatusUI === "function") {
        updateRecordingStatusUI();
      }
    });
  }
}

async function _finalizeRecordingStream(rec, phase = "stop") {
  if (!rec) return 0;
  const st = _getRecordingStreamState(rec);
  if (typeof drainNativeLogsToAppLogger === "function") {
    await drainNativeLogsToAppLogger("recording_stop");
  }
  _sessLog("info", "recording_stopped", `Stopped ${rec.origin || "manual"} recording ${rec.id}`, {
    recordingId: rec.id,
    origin: rec.origin || "manual",
    captureMode: rec.captureMode || "obd_poll",
    rowsCount: rec.rows?.length || 0,
    rawCount: rec.rawChunkedCount || rec.rawRows?.length || 0,
  });
  _syncRecordingBuffers(rec);
  if (rec.origin === "manual" && typeof autoRecording !== "undefined" && autoRecording) {
    const autoSt = _getRecordingStreamState(autoRecording);
    if (autoSt) {
      autoSt.minRawId = Math.max(autoSt.minRawId || 0, OBDTransports?.rawBusBuffer?._seq || 0);
      if (Array.isArray(rec.appLogs)) {
        for (const entry of rec.appLogs) {
          const key = _appLogEntryKey(entry);
          if (key) autoSt.seenAppKeys.add(key);
        }
      }
    }
  }
  if (st) st.active = false;
  await _enqueueStreamChunkFlush(rec, true);
  if (st && typeof st.unsubscribe === "function") {
    st.unsubscribe();
    st.unsubscribe = null;
  }
  rec.endedAt = new Date().toISOString();
  try {
    await OBDStorage.saveRecording(rec);
  } catch (err) {
    _sessLog("error", "storage_save_error", err?.message || String(err), { recordingId: rec.id, phase, error: err });
  }
  if (typeof scheduleAutoCloudSync === "function") {
    scheduleAutoCloudSync("recording_stopped", 1500);
  }
  return rec.rows?.length || 0;
}

function updateRecordingStatusUI() {
  const dot = document.getElementById("logDot");
  const lbl = document.getElementById("logLabel");
  const btn = document.getElementById("btnLog");
  const pill = document.getElementById("recLivePill");
  const cnt = document.getElementById("recLiveCount");
  const manualActive = Boolean(isRecordingCsv && activeRecording);
  const autoActive = Boolean(typeof isAutoRecording !== "undefined" && isAutoRecording && typeof autoRecording !== "undefined" && autoRecording);
  const pureCanActive = Boolean(typeof isPureCanCapture !== "undefined" && isPureCanCapture);

  if (dot) {
    dot.className = manualActive
      ? "w-2.5 h-2.5 rounded-full bg-red-500 ring-2 ring-red-400/50 pulse-dot"
      : "w-2.5 h-2.5 rounded-full bg-slate-400 ring-2 ring-slate-600/60";
  }
  if (lbl) lbl.innerText = manualActive ? "Detener" : "Grabar";
  if (btn) {
    btn.setAttribute("aria-pressed", String(manualActive));
    btn.title = manualActive ? "Detener grabación en curso" : "Grabar sesión (procesado y raw)";
    btn.classList.toggle("text-red-300", manualActive);
    btn.classList.toggle("bg-red-500/15", manualActive);
    btn.classList.toggle("ring-1", manualActive);
    btn.classList.toggle("ring-red-500/40", manualActive);
  }
  if (pill) pill.classList.toggle("hidden", !manualActive);
  if (cnt && manualActive) {
    const manualCount = activeRecording.captureMode === "can_raw"
      ? (activeRecording.rawChunkedCount || activeRecording.rawRows?.length || 0)
      : (activeRecording.rows?.length || 0);
    cnt.innerText = String(manualCount);
  }

  const fieldManualBtn = document.getElementById("btnFieldManualRecord");
  if (fieldManualBtn) {
    fieldManualBtn.innerText = manualActive ? "⏹ Detener Manual" : "🔴 Grabar Manual";
    fieldManualBtn.className = manualActive
      ? "min-h-[36px] sm:min-h-[34px] px-2.5 sm:px-3 py-1.5 rounded-lg text-[11px] sm:text-xs font-bold bg-red-500 hover:bg-red-400 text-slate-950 transition shadow shadow-red-500/20 flex items-center justify-center gap-1.5 whitespace-nowrap"
      : "min-h-[36px] sm:min-h-[34px] px-2.5 sm:px-3 py-1.5 rounded-lg text-[11px] sm:text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950 transition shadow shadow-emerald-500/20 flex items-center justify-center gap-1.5 whitespace-nowrap";
  }

  const fieldCanBtn = document.getElementById("btnFieldPureCan");
  const fieldCanBadge = document.getElementById("fieldPureCanBadge");
  const canSupported = typeof activeTransport?.supportsPassiveBusMonitor === "function"
    ? activeTransport.supportsPassiveBusMonitor()
    : (typeof activeTransport?.startBusMonitor === "function" && ["serial", "slcan", "wifi"].includes(transportType));
  if (fieldCanBtn) {
    fieldCanBtn.innerText = pureCanActive ? "⏹ Detener CAN" : "📡 CAN Puro";
    fieldCanBtn.disabled = !pureCanActive && (!activeTransport || transportType === "disconnected" || !canSupported);
    fieldCanBtn.className = pureCanActive
      ? "min-h-[36px] sm:min-h-[34px] px-2.5 sm:px-3 py-1.5 rounded-lg text-[11px] sm:text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 transition shadow shadow-amber-500/20 flex items-center justify-center gap-1.5 whitespace-nowrap"
      : "min-h-[36px] sm:min-h-[34px] px-2.5 sm:px-3 py-1.5 rounded-lg text-[11px] sm:text-xs font-bold bg-indigo-500 hover:bg-indigo-400 text-white transition shadow shadow-indigo-500/20 disabled:opacity-45 disabled:cursor-not-allowed flex items-center justify-center gap-1.5 whitespace-nowrap";
  }
  if (fieldCanBadge) {
    if (pureCanActive && activeRecording) {
      const rawCnt = activeRecording.rawChunkedCount || activeRecording.rawRows?.length || 0;
      fieldCanBadge.innerText = `📡 CAN Puro: ${rawCnt} tramas`;
      fieldCanBadge.className = "chip-meta font-mono font-bold bg-amber-500/20 text-amber-200 border border-amber-500/40";
    } else if (activeTransport && transportType !== "disconnected" && !canSupported) {
      fieldCanBadge.innerText = "CAN puro no disponible en este driver";
      fieldCanBadge.className = "chip-meta font-mono bg-slate-900 text-slate-400 border border-slate-800";
    } else {
      fieldCanBadge.innerText = "CAN puro listo";
      fieldCanBadge.className = "chip-meta font-mono bg-slate-900 text-slate-300 border border-slate-800";
    }
  }

  const autoBadge = document.getElementById("autoRecordLiveBadge");
  if (autoBadge) {
    if (autoActive) {
      const autoRaw = autoRecording.rawChunkedCount || autoRecording.rawRows?.length || 0;
      autoBadge.innerText = `🟢 Auto-registro general: ${autoRaw} tramas raw`;
      autoBadge.classList.remove("hidden");
    } else {
      autoBadge.classList.add("hidden");
    }
  }
}

async function startAutoRecording(opts = {}) {
  if (isAutoRecording && autoRecording) return autoRecording;
  isAutoRecording = true;
  autoRecording = _createRecordingObject({
    origin: "auto",
    captureMode: opts.captureMode || "mixed",
    startedAt: opts.startedAt || new Date().toISOString(),
  });
  _attachRecordingListener(autoRecording);
  _sessLog("info", "auto_recording_started", `Started auto general recording ${autoRecording.id}`, {
    recordingId: autoRecording.id,
    origin: "auto",
    transport: autoRecording.transport,
    vin: autoRecording.vin,
  });
  _syncRecordingBuffers(autoRecording);
  try {
    await OBDStorage.saveRecording(autoRecording);
  } catch (err) {
    _sessLog("error", "storage_save_error", err?.message || String(err), { recordingId: autoRecording.id, phase: "auto_start", error: err });
  }
  updateRecordingStatusUI();
  if (typeof syncNativeKeepAliveSession === "function") syncNativeKeepAliveSession("update");
  await refreshStoredRecordingsList();
  return autoRecording;
}

async function stopAutoRecording(opts = {}) {
  if (!isAutoRecording && !autoRecording) return 0;
  isAutoRecording = false;
  const rec = autoRecording;
  autoRecording = null;
  const total = await _finalizeRecordingStream(rec, "auto_stop");
  updateRecordingStatusUI();
  if (typeof syncNativeKeepAliveSession === "function") syncNativeKeepAliveSession("update");
  await refreshStoredRecordingsList();
  if (!opts.quiet) {
    showConnAlert(`Auto-registro general guardado (${total} muestras).`, "info");
  }
  return total;
}

async function startCsvLogging(opts = {}) {
  if (isRecordingCsv && activeRecording) return activeRecording;
  if (typeof autoRecording !== "undefined" && autoRecording) {
    _syncRecordingBuffers(autoRecording);
  }
  isRecordingCsv = true;
  activeRecording = _createRecordingObject({
    origin: "manual",
    captureMode: opts.captureMode || "obd_poll",
    startedAt: opts.startedAt,
  });
  _attachRecordingListener(activeRecording);
  _sessLog("info", "recording_started", `Started manual session recording ${activeRecording.id}`, {
    recordingId: activeRecording.id,
    origin: "manual",
    captureMode: activeRecording.captureMode,
    transport: activeRecording.transport,
    vin: activeRecording.vin,
  });
  _syncRecordingBuffers(activeRecording);
  try {
    await OBDStorage.saveRecording(activeRecording);
  } catch (err) {
    _sessLog("error", "storage_save_error", err?.message || String(err), { recordingId: activeRecording.id, phase: "start", error: err });
  }
  updateRecordingStatusUI();
  if (!opts.quiet) {
    showConnAlert("Grabando sesión manual aislada (procesado y raw)...", "info");
  }
  if (typeof syncNativeKeepAliveSession === "function") syncNativeKeepAliveSession("update");
  await refreshStoredRecordingsList();
  return activeRecording;
}

async function stopCsvLogging(opts = {}) {
  if (!isRecordingCsv && !activeRecording) return 0;
  isRecordingCsv = false;
  const rec = activeRecording;
  activeRecording = null;
  const total = await _finalizeRecordingStream(rec, "stop");
  updateRecordingStatusUI();
  if (typeof syncNativeKeepAliveSession === "function") syncNativeKeepAliveSession("update");
  await refreshStoredRecordingsList();
  if (!opts.quiet) {
    const rawTotal = rec?.rawChunkedCount || rec?.rawRows?.length || 0;
    showConnAlert(`Sesión manual guardada (${total} muestras • ${rawTotal} tramas raw).`, "success");
  }
  return total;
}

async function toggleLogging() {
  if (!isRecordingCsv) {
    await startCsvLogging();
  } else {
    if (typeof isPureCanCapture !== "undefined" && isPureCanCapture && typeof stopPureCanCaptureUI === "function") {
      await stopPureCanCaptureUI(false, { forceStopManual: true });
    } else {
      await stopCsvLogging();
    }
  }
}

function _buildTelemetryRow() {
  const latest = activeTransport?.latest || {};
  const row = { Timestamp: new Date().toISOString() };
  const catalog = typeof getResolvedCatalog === "function" ? getResolvedCatalog() : OBDCore.SENSOR_CATALOG;
  const seen = new Set();
  catalog.forEach((s) => {
    const id = s.id || s.signal_key;
    if (!id || seen.has(id)) return;
    seen.add(id);
    const v = latest[id]?.value;
    row[id] = (v !== null && v !== undefined) ? v : "";
  });
  Object.keys(latest).forEach((id) => {
    if (!seen.has(id)) {
      seen.add(id);
      const v = latest[id]?.value;
      row[id] = (v !== null && v !== undefined) ? v : "";
    }
  });
  return row;
}

function _appendRowToStream(rec, row, phase = "periodic") {
  if (!rec) return;
  rec.rows.push(row);
  _syncRecordingBuffers(rec);
  const n = rec.rows.length;
  if (phase === "gap" || n % 5 === 0) {
    Promise.resolve(OBDStorage.saveRecording(rec)).catch((err) => {
      _sessLog("error", "storage_save_error", err?.message || String(err), { recordingId: rec?.id, phase, error: err });
    });
  }
}

function captureCsvRow() {
  const target = _hasActiveManualRecording() ? activeRecording : autoRecording;
  if (!target) return;
  const row = _buildTelemetryRow();
  _appendRowToStream(target, { ...row }, "periodic");
  updateRecordingStatusUI();
  if ((target.rows.length % 5) === 0 && typeof syncNativeKeepAliveSession === "function") {
    syncNativeKeepAliveSession("update");
  }
}

function captureCsvGap(gapMs, reason = "reconnect_gap", meta = {}) {
  const target = _hasActiveManualRecording() ? activeRecording : autoRecording;
  if (!target) return;
  const row = {
    Timestamp: new Date().toISOString(),
    _event: String(reason || "reconnect_gap"),
    _gap_ms: Math.max(0, Math.round(Number(gapMs) || 0)),
  };
  if (meta && meta.attempt !== undefined) row._reconnect_attempt = meta.attempt;
  _appendRowToStream(target, { ...row }, "gap");
  updateRecordingStatusUI();
}

function rowsToCsv(rows) {
  if (!rows || !rows.length) return "";
  const esc = (v) => {
    const s = String(v === null || v === undefined ? "" : v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const headers = [];
  const seen = new Set();
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    for (const k of Object.keys(r)) {
      if (!seen.has(k)) {
        seen.add(k);
        headers.push(k);
      }
    }
  }
  const lines = [headers.map(esc).join(",")];
  for (const r of rows) {
    lines.push(headers.map((h) => esc(r ? r[h] : "")).join(","));
  }
  return lines.join("\n");
}

function filterStoredRecordings(list, opts = {}) {
  const origin = opts.origin || (typeof recFilterOrigin !== "undefined" ? recFilterOrigin : "all");
  const mode = opts.mode || (typeof recFilterMode !== "undefined" ? recFilterMode : "all");
  const search = String(opts.search !== undefined ? opts.search : (typeof recFilterSearch !== "undefined" ? recFilterSearch : "")).trim().toLowerCase();
  return (list || []).filter((rec) => {
    const recOrigin = rec?.origin === "auto" ? "auto" : "manual";
    const recMode = rec?.captureMode === "can_raw" ? "can_raw" : (rec?.captureMode === "mixed" ? "mixed" : "obd_poll");
    if (origin !== "all" && recOrigin !== origin) return false;
    if (mode === "can_raw" && recMode !== "can_raw") return false;
    if (mode === "obd_poll" && recMode === "can_raw") return false;
    if (search) {
      const hay = `${rec.id || ""} ${rec.vin || ""} ${rec.transport || ""} ${rec.vehicleSlug || ""} ${rec.startedAt || ""} ${recOrigin} ${recMode}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
}

function setRecordingOriginFilter(origin) {
  recFilterOrigin = ["all", "manual", "auto"].includes(origin) ? origin : "all";
  refreshStoredRecordingsList();
}

function onRecordingFilterChange() {
  const modeEl = document.getElementById("recFilterMode");
  const searchEl = document.getElementById("recFilterSearch");
  if (modeEl) recFilterMode = modeEl.value || "all";
  if (searchEl) recFilterSearch = searchEl.value || "";
  refreshStoredRecordingsList();
}

function _syncRecordingFilterUI(filteredCount, totalCount) {
  const originVal = typeof recFilterOrigin !== "undefined" ? recFilterOrigin : "all";
  for (const key of ["all", "manual", "auto"]) {
    const btn = document.getElementById(`recFilterOrigin_${key}`);
    if (!btn) continue;
    const isAct = originVal === key;
    btn.setAttribute("aria-pressed", String(isAct));
    btn.className = isAct
      ? "px-2.5 py-1 rounded-lg text-[11px] sm:text-xs font-bold bg-sky-500 text-slate-950 shadow transition"
      : "px-2.5 py-1 rounded-lg text-[11px] sm:text-xs font-semibold bg-slate-900 text-slate-300 border border-slate-700 hover:text-white transition";
  }
  const cntEl = document.getElementById("recFilterCount");
  if (cntEl) cntEl.innerText = `${filteredCount} / ${totalCount}`;
}

async function refreshStoredRecordingsList() {
  if (!window.OBDStorage) return;
  const list = await OBDStorage.listRecordings();
  const badge = document.getElementById("recCountBadge");
  if (badge) badge.innerText = String(list.length);
  const container = document.getElementById("recordingsList");
  if (!container) return;

  const filtered = filterStoredRecordings(list);
  _syncRecordingFilterUI(filtered.length, list.length);

  if (!list.length) {
    container.innerHTML = `<div class="glass-card panel-compact text-center text-xs text-slate-400">No hay grabaciones guardadas aún. Presione <strong>Grabar</strong> en la barra superior o en <strong>Monitor</strong> para iniciar una sesión.</div>`;
    return;
  }

  if (!filtered.length) {
    container.innerHTML = `<div class="glass-card panel-compact text-center text-xs text-slate-400">Ninguna grabación coincide con el filtro actual.</div>`;
    return;
  }

  container.innerHTML = filtered.map((rec) => {
    const origIdx = list.findIndex((x) => x.id === rec.id);
    const recNum = list.length - (origIdx >= 0 ? origIdx : 0);
    const rows = rec.rows || [];
    const rawCount = rec.rawChunkedCount || rec.rawRows?.length || 0;
    const appLogCount = rec.appLogs?.length || 0;
    const dt = rec.startedAt ? new Date(rec.startedAt).toLocaleString() : rec.id;
    const isCurrent = (activeRecording && activeRecording.id === rec.id)
      || (typeof autoRecording !== "undefined" && autoRecording && autoRecording.id === rec.id);
    const isAuto = rec.origin === "auto";
    const isCanRaw = rec.captureMode === "can_raw";
    const originBadge = isAuto
      ? `<span class="chip-meta font-bold bg-amber-500/15 text-amber-200 border border-amber-500/35">AUTO</span>`
      : `<span class="chip-meta font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">MANUAL</span>`;
    const modeBadge = isCanRaw
      ? `<span class="chip-meta font-bold bg-indigo-500/20 text-indigo-200 border border-indigo-500/40">CAN PURO</span>`
      : (rec.captureMode === "mixed"
        ? `<span class="chip-meta font-mono bg-slate-800 text-slate-300 border border-slate-700">COMPLETO</span>`
        : `<span class="chip-meta font-mono bg-slate-800 text-slate-300 border border-slate-700">OBD+RAW</span>`);
    const maxCool = rows.reduce((m, r) => (typeof r["0105"] === "number" && r["0105"] > m ? r["0105"] : m), -99);
    const maxRpm = rows.reduce((m, r) => (typeof r["010C"] === "number" && r["010C"] > m ? r["010C"] : m), 0);
    const cloudBadge = (() => {
      const syncedRaw = Number(rec.cloudSyncedRawCount || 0);
      const syncedRows = Number(rec.cloudSyncedRowCount || 0);
      const syncedLogs = Number(rec.cloudSyncedAppLogCount || 0);
      if (rec.cloudSessionId && rawCount <= syncedRaw && rows.length <= syncedRows && appLogCount <= syncedLogs) {
        return `<span class="chip-meta font-mono bg-purple-500/15 text-purple-200 border border-purple-500/35" title="Sincronizada en SQLite">☁️ #${escapeHtml(String(rec.cloudSessionId))}</span>`;
      }
      if (!isCurrent && (rawCount > 0 || rows.length > 0 || appLogCount > 0)) {
        return `<span class="chip-meta font-mono bg-amber-500/10 text-amber-200 border border-amber-500/30" title="Pendiente de subir a la nube">⏳ Pendiente</span>`;
      }
      return "";
    })();
    return `
      <div class="row-compact${isCurrent ? " is-active" : ""} text-xs min-w-0">
        <div class="min-w-0 flex-1 basis-[220px]">
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="font-bold text-white">Grab. ${recNum}</span>
            <span class="text-[11px] text-slate-400 font-mono">${escapeHtml(dt)}</span>
            ${originBadge}
            ${modeBadge}
            ${cloudBadge}
            ${isCurrent ? `<span class="chip-meta font-bold bg-red-500/20 text-red-300 border border-red-500/40">GRABANDO</span>` : ""}
            <span class="chip-meta font-mono bg-slate-800 text-sky-300">${escapeHtml((rec.transport || "obd").toUpperCase())}</span>
          </div>
          <div class="text-[11px] text-slate-400 font-mono mt-0.5 leading-snug">
            Muestras: <strong class="text-white">${rows.length}</strong> • Raw: <strong class="text-white">${rawCount}</strong> • Logs: <strong class="text-white">${appLogCount}</strong> • VIN: ${escapeHtml(rec.vin || "--")} • Máx ECT: ${maxCool > -99 ? maxCool + "°C" : "--"} • Máx RPM: ${maxRpm || "--"}
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1 shrink-0">
          <button onclick="viewStoredRecording('${escapeHtml(rec.id)}')" class="btn-icon-sm bg-sky-500 hover:bg-sky-400 text-slate-950" title="Ver gráfica" aria-label="Ver gráfica">👁️ Ver</button>
          <button onclick="reprocessStoredRecording('${escapeHtml(rec.id)}', this)" class="btn-icon-sm bg-purple-500/20 hover:bg-purple-500/30 text-purple-200 border border-purple-500/30" title="Reprocesar" aria-label="Reprocesar">🔄</button>
          <button onclick="downloadStoredCsv('${escapeHtml(rec.id)}')" class="btn-icon-sm bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30" title="Descargar procesado (CSV)" aria-label="Descargar procesado">⬇ CSV</button>
          <button onclick="downloadStoredRaw('${escapeHtml(rec.id)}')" class="btn-icon-sm bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30" title="Descargar raw (JSONL)" aria-label="Descargar raw">⬇ Raw</button>
          <button onclick="inspectStoredAppLogs('${escapeHtml(rec.id)}')" class="btn-icon-sm bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/30" title="Ver App Log" aria-label="Ver App Log">📋 Log</button>
          <button onclick="downloadStoredAppLog('${escapeHtml(rec.id)}')" class="btn-icon-sm bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/30" title="Descargar App Log" aria-label="Descargar App Log">⬇ Log</button>
          <button onclick="uploadStoredRecordingToCloud('${escapeHtml(rec.id)}', this)" class="btn-icon-sm bg-purple-500/20 hover:bg-purple-500/30 text-purple-200 border border-purple-500/30" title="Subir a la nube" aria-label="Subir a la nube">☁️ Subir</button>
          <button onclick="deleteStoredRecording('${escapeHtml(rec.id)}')" class="btn-icon-sm bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/30" title="Eliminar grabación" aria-label="Eliminar grabación">🗑️</button>
        </div>
      </div>`;
  }).join("");
}

async function viewStoredRecording(id) {
  const rec = await OBDStorage.getRecording(id);
  if (!rec) return;
  viewedRecording = rec;
  const rows = rec.rows || [];
  const panel = document.getElementById("recordingViewerPanel");
  panel.classList.remove("hidden");
  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  document.getElementById("rvTitle").innerText = `Sesión: ${new Date(rec.startedAt).toLocaleString()}`;
  document.getElementById("rvMeta").innerText = `${rows.length} muestras • Transporte: ${(rec.transport || "").toUpperCase()} • VIN: ${rec.vin || "--"}`;

  const calcStats = (pid, fn) => {
    const vals = rows.map((r) => r[pid]).filter((v) => typeof v === "number" && !Number.isNaN(v));
    return vals.length ? fn(vals) : "--";
  };
  document.getElementById("rvStatsGrid").innerHTML = `
    <div class="bg-slate-950/70 border border-slate-800 rounded-lg px-2.5 py-2"><div class="text-[10px] text-slate-400 leading-tight">Refrigerante Máx</div><div class="text-sm sm:text-base font-bold font-mono tabular-nums text-sky-400">${calcStats("0105", (a) => Math.max(...a) + " °C")}</div></div>
    <div class="bg-slate-950/70 border border-slate-800 rounded-lg px-2.5 py-2"><div class="text-[10px] text-slate-400 leading-tight">MAP Máx</div><div class="text-sm sm:text-base font-bold font-mono tabular-nums text-purple-400">${calcStats("010B", (a) => Math.max(...a) + " kPa")}</div></div>
    <div class="bg-slate-950/70 border border-slate-800 rounded-lg px-2.5 py-2"><div class="text-[10px] text-slate-400 leading-tight">RPM Máx</div><div class="text-sm sm:text-base font-bold font-mono tabular-nums text-emerald-400">${calcStats("010C", (a) => Math.max(...a) + " RPM")}</div></div>
    <div class="bg-slate-950/70 border border-slate-800 rounded-lg px-2.5 py-2"><div class="text-[10px] text-slate-400 leading-tight">Batería Mín</div><div class="text-sm sm:text-base font-bold font-mono tabular-nums text-amber-300">${calcStats("ATRV", (a) => Math.min(...a) + " V")}</div></div>
  `;

  const recHist = {
    "0105": rows.map((r) => ({ t: "", v: r["0105"] })).filter((p) => typeof p.v === "number"),
    "010B": rows.map((r) => ({ t: "", v: r["010B"] })).filter((p) => typeof p.v === "number"),
    "010C_scaled": rows.map((r) => ({ t: "", v: typeof r["010C"] === "number" ? Math.round(r["010C"] / 20) : null })).filter((p) => typeof p.v === "number"),
  };
  drawMultiSeriesChart(document.getElementById("rvChart"), recHist, [
    { id: "0105", color: "#38bdf8" },
    { id: "010B", color: "#c084fc" },
    { id: "010C_scaled", color: "#34d399" },
  ]);
}

async function downloadStoredCsv(id) {
  const rec = await OBDStorage.getRecording(id);
  if (!rec || !rec.rows?.length) return showConnAlert("La grabación no tiene muestras procesadas.", "info");
  const stamp = (rec.startedAt || id).replace(/[:.]/g, "-").slice(0, 19);
  await shareOrDownloadFile(`obd2_procesado_${stamp}.csv`, rowsToCsv(rec.rows), "text/csv", "Telemetría Procesada OBD2", `VIN: ${rec.vin || "--"}`);
}

async function downloadStoredRaw(id) {
  const rec = await OBDStorage.getRecording(id);
  const rawRows = await _getFullRawRowsForRecording(rec);
  if (!rawRows.length) return showConnAlert("Esta grabación no tiene tramas raw registradas.", "info");
  const stamp = (rec.startedAt || id).replace(/[:.]/g, "-").slice(0, 19);
  const jsonl = rawRows.map((r) => JSON.stringify(r)).join("\n");
  await shareOrDownloadFile(`obd2_raw_${stamp}.jsonl`, jsonl, "application/x-ndjson", "Tramas Raw OBD2", `VIN: ${rec.vin || "--"}`);
}

async function downloadStoredAppLog(id) {
  const rec = await OBDStorage.getRecording(id);
  const appLogs = rec?.appLogs || [];
  if (!appLogs.length) return showConnAlert("Esta grabación no tiene App Logs registrados.", "info");
  const stamp = (rec.startedAt || id).replace(/[:.]/g, "-").slice(0, 19);
  const jsonl = appLogs.map((r) => JSON.stringify(r)).join("\n");
  await shareOrDownloadFile(`obd2_applogs_${stamp}.jsonl`, jsonl, "application/x-ndjson", "OBD2 App Logs", `VIN: ${rec.vin || "--"}`);
}

async function _uploadAppLogsBatched(sessionId, appLogs) {
  if (!sessionId || !Array.isArray(appLogs) || !appLogs.length) return { uploaded: 0, unsupported: false };
  const BATCH_SIZE = 500;
  let uploaded = 0;
  for (let i = 0; i < appLogs.length; i += BATCH_SIZE) {
    const batch = appLogs.slice(i, i + BATCH_SIZE);
    try {
      const resp = await apiFetchJson(`/api/sessions/${sessionId}/app-logs`, {
        method: "POST",
        body: JSON.stringify({ logs: batch }),
      });
      if (!resp.ok) {
        if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
          _sessLog("warn", "upload_app_logs_unsupported", `Server does not support /app-logs (HTTP ${resp.status})`, { sessionId, status: resp.status });
          return { uploaded, unsupported: true };
        }
        _sessLog("warn", "upload_app_logs_batch_failed", resp.data?.error || `HTTP ${resp.status}`, { sessionId, batchIndex: i / BATCH_SIZE, status: resp.status });
        break;
      }
      uploaded += batch.length;
    } catch (err) {
      _sessLog("warn", "upload_app_logs_error", err?.message || String(err), { sessionId, error: err });
      break;
    }
  }
  return { uploaded, unsupported: false };
}

function _buildTelemetrySamplesFromRows(rows) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const unitMap = new Map();
  const catalog = typeof getResolvedCatalog === "function" ? getResolvedCatalog() : (OBDCore?.SENSOR_CATALOG || []);
  for (const s of catalog) {
    const key = s?.id || s?.signal_key;
    if (key && s?.unit) unitMap.set(key, String(s.unit));
  }
  const samples = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const isoTime = typeof row.Timestamp === "string" && row.Timestamp.trim()
      ? row.Timestamp.trim()
      : new Date().toISOString();
    const parsedMs = Date.parse(isoTime);
    const ts = Number.isFinite(parsedMs) ? parsedMs / 1000 : Date.now() / 1000;
    for (const [k, v] of Object.entries(row)) {
      if (k === "Timestamp" || v === "" || v === null || v === undefined) continue;
      samples.push({
        ts,
        iso_time: isoTime,
        signal_key: k,
        value: v,
        unit: unitMap.get(k) || "",
        raw_hex: "",
      });
    }
  }
  return samples;
}

async function _uploadSamplesBatched(sessionId, rows, startSampleOffset = 0) {
  if (!sessionId || !Array.isArray(rows) || !rows.length) {
    return { uploaded: 0, totalSamples: 0, nextOffset: startSampleOffset, complete: true, unsupported: false };
  }
  const samples = _buildTelemetrySamplesFromRows(rows);
  if (!samples.length) {
    return { uploaded: 0, totalSamples: 0, nextOffset: 0, complete: true, unsupported: false };
  }
  const BATCH_SIZE = 500;
  let uploaded = 0;
  let offset = Math.max(0, Math.min(Number(startSampleOffset) || 0, samples.length));
  let complete = true;
  for (let i = offset; i < samples.length; i += BATCH_SIZE) {
    const batch = samples.slice(i, i + BATCH_SIZE);
    try {
      const resp = await apiFetchJson(`/api/sessions/${sessionId}/samples`, {
        method: "POST",
        body: JSON.stringify({ samples: batch }),
      });
      if (!resp.ok) {
        if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
          _sessLog("warn", "upload_samples_unsupported", `Server does not support /samples (HTTP ${resp.status})`, { sessionId, status: resp.status });
          return { uploaded, totalSamples: samples.length, nextOffset: offset, complete: false, unsupported: true };
        }
        _sessLog("warn", "upload_samples_batch_failed", resp.data?.error || `HTTP ${resp.status}`, { sessionId, batchIndex: i / BATCH_SIZE, status: resp.status });
        complete = false;
        break;
      }
      uploaded += batch.length;
      offset = i + batch.length;
    } catch (err) {
      _sessLog("warn", "upload_samples_error", err?.message || String(err), { sessionId, error: err });
      complete = false;
      break;
    }
  }
  return { uploaded, totalSamples: samples.length, nextOffset: offset, complete, unsupported: false };
}

const SYNCED_APP_LOG_IDS_KEY = "obd2_synced_app_log_ids";
const MAX_SYNCED_APP_LOG_IDS = 2000;
let _autoCloudSyncRunning = false;
let _autoCloudSyncTimer = null;
let _autoCloudSyncDebounceTimer = null;

function _loadSyncedAppLogIds() {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(SYNCED_APP_LOG_IDS_KEY) : null;
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.slice(-MAX_SYNCED_APP_LOG_IDS) : []);
  } catch (_) {
    return new Set();
  }
}

function _saveSyncedAppLogIds(idSet) {
  try {
    if (typeof localStorage === "undefined") return;
    const arr = Array.from(idSet).slice(-MAX_SYNCED_APP_LOG_IDS);
    localStorage.setItem(SYNCED_APP_LOG_IDS_KEY, JSON.stringify(arr));
  } catch (_) {}
}

function _recordingNeedsCloudSync(rec) {
  if (!rec) return false;
  const rawCount = rec.rawChunkedCount || rec.rawRows?.length || 0;
  const rowCount = rec.rows?.length || 0;
  const appLogCount = rec.appLogs?.length || 0;
  if (!rawCount && !rowCount && !appLogCount) return false;
  if (!rec.cloudSessionId) return rawCount > 0 || appLogCount > (rec.cloudSyncedAppLogCount || 0);
  return rawCount > (rec.cloudSyncedRawCount || 0)
    || rowCount > (rec.cloudSyncedRowCount || 0)
    || appLogCount > (rec.cloudSyncedAppLogCount || 0);
}

async function flushStandaloneAppLogsToCloud(reason = "auto") {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { uploaded: 0, skippedOffline: true };
  }
  if (typeof drainNativeLogsToAppLogger === "function") {
    try { await drainNativeLogsToAppLogger(reason); } catch (_) {}
  }
  const allLogs = (typeof OBDAppLogger !== "undefined" && typeof OBDAppLogger?.list === "function")
    ? OBDAppLogger.list()
    : [];
  if (!allLogs.length) return { uploaded: 0, unsupported: false };

  const syncedIds = _loadSyncedAppLogIds();
  const pending = allLogs.filter((entry) => entry && (!entry.id || !syncedIds.has(String(entry.id))));
  if (!pending.length) return { uploaded: 0, unsupported: false };

  const BATCH_SIZE = 500;
  let uploaded = 0;
  let unsupported = false;
  for (let i = 0; i < pending.length; i += BATCH_SIZE) {
    const batch = pending.slice(i, i + BATCH_SIZE);
    try {
      const resp = await apiFetchJson("/api/app-logs", {
        method: "POST",
        body: JSON.stringify({ logs: batch }),
      });
      if (!resp.ok || resp.data?.ok === false) {
        if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
          unsupported = true;
        }
        break;
      }
      for (const entry of batch) {
        if (entry?.id) syncedIds.add(String(entry.id));
      }
      uploaded += batch.length;
    } catch (_) {
      break;
    }
  }
  if (uploaded > 0) {
    _saveSyncedAppLogIds(syncedIds);
    if (typeof OBDCore !== "undefined" && OBDCore.ProfileStore) {
      OBDCore.ProfileStore.backendAvailable = true;
    }
    if (typeof updateBackendBadge === "function") updateBackendBadge();
  }
  return { uploaded, unsupported };
}

async function uploadStoredRecordingToCloud(id, btnEl = null, opts = {}) {
  const quiet = Boolean(opts.quiet);
  if (_activeCloudUploads.has(id)) return { ok: false, skipped: true };
  const rec = await OBDStorage.getRecording(id);
  if (!rec) return { ok: false, skipped: true };
  const rawRows = await _getFullRawRowsForRecording(rec);
  const recRows = Array.isArray(rec.rows) ? rec.rows : [];
  const appLogs = Array.isArray(rec.appLogs) ? rec.appLogs : [];
  if (!rawRows.length) {
    if (appLogs.length > (rec.cloudSyncedAppLogCount || 0)) {
      try {
        const resp = await apiFetchJson("/api/app-logs", {
          method: "POST",
          body: JSON.stringify({ logs: appLogs.slice(rec.cloudSyncedAppLogCount || 0) }),
        });
        if (resp.ok && resp.data?.ok !== false) {
          rec.cloudSyncedAppLogCount = appLogs.length;
          rec.cloudSyncedAt = new Date().toISOString();
          rec.cloudSyncError = null;
          await OBDStorage.saveRecording(rec);
          if (!quiet) showConnAlert(`App Logs subidos a la nube (${resp.data?.imported || appLogs.length}).`, "success");
          return { ok: true, appLogsUploaded: resp.data?.imported || appLogs.length };
        }
      } catch (_) {}
    }
    if (!quiet) showConnAlert("Esta grabación no tiene tramas raw para subir a la nube.", "info");
    return { ok: false, skipped: true };
  }
  const stamp = (rec.startedAt || id).replace(/[:.]/g, "-").slice(0, 19);
  const prevLabel = btnEl ? btnEl.innerText : null;
  _activeCloudUploads.add(id);
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerText = "⏳ Subiendo...";
  }
  try {
    const useIncremental = Boolean(opts.auto && rec.cloudSessionId);
    let sessionId = useIncremental ? rec.cloudSessionId : null;
    let importedCount = 0;
    const prevRawCount = useIncremental ? Number(rec.cloudSyncedRawCount || 0) : 0;
    const prevRowCount = useIncremental ? Number(rec.cloudSyncedRowCount || 0) : 0;
    const prevLogCount = useIncremental ? Number(rec.cloudSyncedAppLogCount || 0) : 0;

    if (!sessionId || rawRows.length > prevRawCount) {
      const targetRawRows = sessionId ? rawRows.slice(prevRawCount) : rawRows;
      if (targetRawRows.length > 0) {
        if (!sessionId) {
          const content = targetRawRows.map((r) => JSON.stringify(r)).join("\n");
          const metadata = {
            recording_id: rec.id || id,
            origin: rec.origin || "manual",
            capture_mode: rec.captureMode || "obd_poll",
            transport: rec.transport || "",
            started_at: rec.startedAt || null,
            ended_at: rec.endedAt || null,
            protocol: rec.transport ? String(rec.transport).toUpperCase() : "JSONL",
          };
          const hasSyncedCleanly = Boolean(rec.cloudSyncedAt && !rec.cloudSyncError && !rec.cloudSampleUploadIncomplete);
          const res = await uploadJsonlInChunks({
            content,
            filename: `grabacion_${stamp}.jsonl`,
            vehicle_slug: rec.vehicleSlug || OBDCore.ProfileStore.getActiveVehicleSlug(),
            vin: rec.vin && rec.vin !== "--" ? rec.vin : (vehicleInfo?.vin || null),
            metadata,
            allow_duplicate: Boolean(!opts.auto && hasSyncedCleanly),
            onProgress: ({ chunk, totalChunks }) => {
              if (btnEl && totalChunks > 1) {
                btnEl.innerText = `⏳ Subiendo ${chunk}/${totalChunks}...`;
              }
            },
          });
          sessionId = res.session_id;
          importedCount = res.imported_count;
        } else {
          const content = targetRawRows.map((r) => JSON.stringify(r)).join("\n");
          const res = await apiFetchJson("/api/sessions/import-jsonl", {
            method: "POST",
            body: JSON.stringify({ content, session_id: sessionId, finalize: true }),
          });
          if (!res.ok || !res.data?.ok) {
            throw new Error(res.data?.error || `Error actualizando Sesión #${sessionId} (HTTP ${res.status}).`);
          }
          importedCount = res.data.imported_count || targetRawRows.length;
        }
      }
    }

    let sampleUploadRes = { uploaded: 0, nextOffset: useIncremental ? Number(rec.cloudSyncedSampleOffset || 0) : 0, complete: true };
    if (sessionId && (recRows.length > prevRowCount || (useIncremental && rec.cloudSampleUploadIncomplete))) {
      const startOffset = useIncremental && rec.cloudSampleUploadIncomplete ? Number(rec.cloudSyncedSampleOffset || 0) : 0;
      const targetRows = startOffset > 0 ? recRows : (prevRowCount > 0 ? recRows.slice(prevRowCount) : recRows);
      sampleUploadRes = await _uploadSamplesBatched(sessionId, targetRows, startOffset);
    }
    let logUploadRes = { uploaded: 0 };
    if (sessionId && appLogs.length > prevLogCount) {
      const targetLogs = prevLogCount > 0 ? appLogs.slice(prevLogCount) : appLogs;
      logUploadRes = await _uploadAppLogsBatched(sessionId, targetLogs);
    }

    rec.cloudSessionId = sessionId;
    rec.cloudSyncedAt = new Date().toISOString();
    rec.cloudSyncedRawCount = rawRows.length;
    rec.cloudSyncedSampleOffset = sampleUploadRes.nextOffset;
    rec.cloudSampleUploadIncomplete = !sampleUploadRes.complete && !sampleUploadRes.unsupported;
    rec.cloudSyncedRowCount = sampleUploadRes.complete ? recRows.length : prevRowCount;
    rec.cloudSyncedAppLogCount = prevLogCount + logUploadRes.uploaded;
    rec.cloudSyncError = null;
    await OBDStorage.saveRecording(rec);

    if (typeof OBDCore !== "undefined" && OBDCore.ProfileStore) {
      OBDCore.ProfileStore.backendAvailable = true;
    }
    if (typeof updateBackendBadge === "function") updateBackendBadge();
    if (!quiet) {
      await refreshSqliteSessions();
      await refreshStoredRecordingsList();
      const parts = [`${importedCount} tramas`];
      if (sampleUploadRes.uploaded > 0) parts.push(`${sampleUploadRes.uploaded} muestras`);
      if (logUploadRes.uploaded > 0) parts.push(`${logUploadRes.uploaded} app logs`);
      showConnAlert(`Grabación subida a la nube como Sesión #${sessionId} (${parts.join(", ")}).`, "success");
    }
    return { ok: true, sessionId, importedCount, samplesUploaded: sampleUploadRes.uploaded, appLogsUploaded: logUploadRes.uploaded };
  } catch (e) {
    rec.cloudSyncError = e?.message || String(e);
    try { await OBDStorage.saveRecording(rec); } catch (_) {}
    _sessLog("error", "upload_recording_error", rec.cloudSyncError, { recordingId: id, error: e, auto: Boolean(opts.auto) });
    if (!quiet) showConnAlert(`Error subiendo a la nube: ${rec.cloudSyncError}`, "error");
    return { ok: false, error: rec.cloudSyncError };
  } finally {
    _activeCloudUploads.delete(id);
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.innerText = prevLabel;
    }
  }
}

async function syncAllPendingToCloud(reason = "auto") {
  const isManual = reason === "manual";
  if (!isManual && typeof AppSettings !== "undefined" && AppSettings.get("autoCloudSync") === false) {
    return { ok: false, skipped: "disabled" };
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    if (isManual) showConnAlert("Sin conexión a internet para sincronizar.", "info");
    return { ok: false, skipped: "offline" };
  }
  if (_autoCloudSyncRunning) return { ok: false, skipped: "running" };
  _autoCloudSyncRunning = true;
  const btn = isManual ? document.getElementById("btnSyncAllCloud") : null;
  const prevText = btn ? btn.innerText : null;
  if (btn) {
    btn.disabled = true;
    btn.innerText = "⏳ Sincronizando...";
  }
  try {
    const logRes = await flushStandaloneAppLogsToCloud(reason);
    const recordings = (typeof OBDStorage !== "undefined" && typeof OBDStorage.listRecordings === "function")
      ? await OBDStorage.listRecordings()
      : [];
    const activeIds = new Set(
      [typeof activeRecording !== "undefined" ? activeRecording?.id : null,
        typeof autoRecording !== "undefined" ? autoRecording?.id : null]
        .filter(Boolean)
    );
    let syncedRecordings = 0;
    let failedRecordings = 0;
    for (const rec of recordings) {
      if (!rec || activeIds.has(rec.id)) continue;
      if (!_recordingNeedsCloudSync(rec)) continue;
      const up = await uploadStoredRecordingToCloud(rec.id, null, { quiet: true, auto: !isManual });
      if (up?.ok) syncedRecordings += 1;
      else if (!up?.skipped) failedRecordings += 1;
    }
    if (syncedRecordings > 0 || logRes.uploaded > 0 || isManual) {
      if (typeof refreshStoredRecordingsList === "function") await refreshStoredRecordingsList();
      if (typeof refreshSqliteSessions === "function") await refreshSqliteSessions();
    }
    if (isManual) {
      if (!syncedRecordings && !logRes.uploaded && !failedRecordings) {
        showConnAlert("Todo ya está sincronizado con la nube.", "success");
      } else {
        const parts = [];
        if (syncedRecordings > 0) parts.push(`${syncedRecordings} grabación(es)`);
        if (logRes.uploaded > 0) parts.push(`${logRes.uploaded} app log(s)`);
        if (failedRecordings > 0) parts.push(`${failedRecordings} con error`);
        showConnAlert(`Sincronización completa: ${parts.join(", ")}.`, failedRecordings ? "warn" : "success");
      }
    }
    return { ok: failedRecordings === 0, syncedRecordings, failedRecordings, appLogsUploaded: logRes.uploaded || 0 };
  } finally {
    _autoCloudSyncRunning = false;
    if (btn) {
      btn.disabled = false;
      btn.innerText = prevText;
    }
  }
}

function scheduleAutoCloudSync(reason = "event", delayMs = 2000) {
  if (typeof AppSettings !== "undefined" && AppSettings.get("autoCloudSync") === false) return;
  if (_autoCloudSyncDebounceTimer) clearTimeout(_autoCloudSyncDebounceTimer);
  _autoCloudSyncDebounceTimer = setTimeout(() => {
    _autoCloudSyncDebounceTimer = null;
    syncAllPendingToCloud(reason).catch(() => {});
  }, Math.max(250, Number(delayMs) || 2000));
}

function startAutoCloudSyncLoop() {
  if (_autoCloudSyncTimer) clearInterval(_autoCloudSyncTimer);
  const intervalSec = (typeof AppSettings !== "undefined")
    ? Math.max(15, Number(AppSettings.get("autoCloudSyncIntervalSec")) || 60)
    : 60;
  _autoCloudSyncTimer = setInterval(() => {
    if (typeof AppSettings !== "undefined" && AppSettings.get("autoCloudSync") === false) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    syncAllPendingToCloud("periodic").catch(() => {});
  }, intervalSec * 1000);
}

function toggleAutoCloudSync(enabled) {
  const next = Boolean(enabled);
  if (typeof AppSettings !== "undefined") {
    AppSettings.set("autoCloudSync", next);
  }
  if (next) {
    startAutoCloudSyncLoop();
    scheduleAutoCloudSync("toggle_on", 500);
    showConnAlert("Auto-sincronización con la nube activada.", "success");
  } else {
    if (_autoCloudSyncTimer) {
      clearInterval(_autoCloudSyncTimer);
      _autoCloudSyncTimer = null;
    }
    showConnAlert("Auto-sincronización con la nube desactivada.", "info");
  }
}

async function downloadStoredJson(id) {
  const rec = await OBDStorage.getRecording(id);
  if (!rec) return;
  const rawRows = await _getFullRawRowsForRecording(rec);
  const payload = { ...rec, rawRows, appLogs: Array.isArray(rec.appLogs) ? rec.appLogs : [] };
  const stamp = (rec.startedAt || id).replace(/[:.]/g, "-").slice(0, 19);
  await shareOrDownloadFile(`obd2_log_${stamp}.json`, JSON.stringify(payload, null, 2), "application/json", "Grabación OBD2 JSON", `VIN: ${rec.vin || "--"}`);
}

function downloadActiveRecordingCsv() { if (viewedRecording) downloadStoredCsv(viewedRecording.id); }
function downloadActiveRecordingJson() { if (viewedRecording) downloadStoredJson(viewedRecording.id); }
function shareActiveRecording() { if (viewedRecording) shareStoredRecording(viewedRecording.id, "csv"); }

async function shareStoredRecording(id, format = "csv") {
  const rec = await OBDStorage.getRecording(id);
  if (!rec || !rec.rows?.length) return showConnAlert("La grabación no tiene muestras para compartir.", "info");
  const stamp = (rec.startedAt || id).replace(/[:.]/g, "-").slice(0, 19);
  const isJson = format === "json";
  const filename = isJson ? `obd2_log_${stamp}.json` : `obd2_log_${stamp}.csv`;
  const mime = isJson ? "application/json" : "text/csv";
  const content = isJson ? JSON.stringify(rec, null, 2) : rowsToCsv(rec.rows);
  await shareOrDownloadFile(filename, content, mime, `Telemetría OBD2 (${rec.rows.length} muestras)`, `Registro de telemetría OBD2 Studio - VIN: ${rec.vin || "--"}`);
}

async function shareOrDownloadFile(filename, content, mime, title, text) {
  if (window.OBDTransports?.isCapacitorNative?.() && window.OBDTransports?.saveOrShareNativeFile) {
    const res = await window.OBDTransports.saveOrShareNativeFile(filename, content, mime);
    if (res?.ok) {
      showConnAlert("Archivo compartido/guardado correctamente.", "success");
    } else if (res && !res.cancelled) {
      showConnAlert(res.error || "No se pudo exportar el archivo.", "error");
    }
    return;
  }
  try {
    const blob = new Blob([content], { type: `${mime};charset=utf-8;` });
    if (navigator.share) {
      let canShareFiles = false;
      let fileObj = null;
      try {
        fileObj = new File([blob], filename, { type: mime });
        canShareFiles = !!(navigator.canShare && navigator.canShare({ files: [fileObj] }));
      } catch (_) {}
      if (canShareFiles && fileObj) {
        await navigator.share({ title, text, files: [fileObj] });
        showConnAlert("Archivo compartido correctamente.", "success");
        return;
      }
      await navigator.share({ title, text: `${text}\n[Archivo: ${filename}]` });
      triggerDownload(filename, content, mime);
      return;
    }
  } catch (err) {
    if (err.name === "AbortError") return;
  }
  triggerDownload(filename, content, mime);
  showConnAlert(`Descargando ${filename}...`, "info");
}

async function deleteStoredRecording(id) {
  const ok = await showAppConfirm("¿Eliminar esta grabación del navegador?", {
    title: "Eliminar grabación",
    confirmLabel: "Eliminar",
    danger: true,
  });
  if (!ok) return;
  await OBDStorage.deleteRecording(id);
  if (viewedRecording && viewedRecording.id === id) {
    viewedRecording = null;
    document.getElementById("recordingViewerPanel").classList.add("hidden");
  }
  await refreshStoredRecordingsList();
}

async function clearAllStoredRecordings() {
  const ok = await showAppConfirm("¿Eliminar TODAS las grabaciones almacenadas en el navegador?", {
    title: "Borrar todas las grabaciones",
    confirmLabel: "Borrar todas",
    danger: true,
  });
  if (!ok) return;
  await OBDStorage.clearAllRecordings();
  viewedRecording = null;
  document.getElementById("recordingViewerPanel").classList.add("hidden");
  await refreshStoredRecordingsList();
}

async function exportDiagnosticReport() {
  const latest = activeTransport?.latest || {};
  const v = OBDCore.ProfileStore.getActiveVehicle();
  const dtcHtml = lastDtcResult
    ? `<p><strong>MIL:</strong> ${lastDtcResult.mil_on ? "ENCENDIDA" : "Apagada"} | <strong>Confirmados:</strong> ${lastDtcResult.confirmed.map((c) => c.code).join(", ") || "Ninguno"} | <strong>Pendientes:</strong> ${lastDtcResult.pending.map((c) => c.code).join(", ") || "Ninguno"}</p>`
    : `<p>No se ejecutó escaneo de DTCs en esta sesión.</p>`;

  const rowsHtml = getResolvedCatalog().filter((s) => latest[s.id]).map((s) => {
    const val = latest[s.id].value;
    const mm = sessionMinMax[s.id];
    return `<tr><td>${escapeHtml(s.name)}</td><td><code>${escapeHtml(s.pid)}</code></td><td><strong>${escapeHtml(val)} ${escapeHtml(s.unit)}</strong></td><td>${mm ? mm.min : "-"}</td><td>${mm ? mm.max : "-"}</td></tr>`;
  }).join("");

  const html = `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>Reporte OBD2 Studio</title>
  <style>body{font-family:system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:1rem;color:#0f172a}table{width:100%;border-collapse:collapse;margin-top:1rem}th,td{border:1px solid #cbd5e1;padding:8px;text-align:left;font-size:13px}th{background:#f1f5f9}.meta{background:#f8fafc;border:1px solid #e2e8f0;padding:12px;border-radius:8px}</style>
  </head><body>
  <h1>Reporte de Diagnóstico OBD2 Studio</h1>
  <div class="meta">
    <p><strong>Vehículo:</strong> ${escapeHtml(v?.name || "--")} | <strong>Fecha:</strong> ${new Date().toLocaleString()} | <strong>Transporte:</strong> ${transportType.toUpperCase()}</p>
    <p><strong>VIN:</strong> ${escapeHtml(vehicleInfo?.vin || "--")} | <strong>ECU:</strong> ${escapeHtml(vehicleInfo?.ecu_name || "--")} | <strong>Cal ID:</strong> ${escapeHtml(vehicleInfo?.cal_id || "--")}</p>
    ${dtcHtml}
  </div>
  <h2>Sensores Leídos (${Object.keys(latest).length})</h2>
  <table><thead><tr><th>Sensor</th><th>PID</th><th>Valor Actual</th><th>Mín Sesión</th><th>Máx Sesión</th></tr></thead><tbody>${rowsHtml || "<tr><td colspan='5'>Sin lecturas registradas aún.</td></tr>"}</tbody></table>
  </body></html>`;

  const filename = `reporte_obd2_${new Date().toISOString().slice(0, 10)}.html`;
  await shareOrDownloadFile(filename, html, "text/html", "Reporte de Diagnóstico OBD2 Studio", `Reporte OBD-II - VIN: ${vehicleInfo?.vin || "--"}`);
}

function syncMonitorStartButtonState() {
  const startBtn = document.getElementById("btnMonitorStart");
  if (!startBtn) return;
  const active = Boolean(activeTransport?._monitoring);
  const canSupported = typeof activeTransport?.supportsPassiveBusMonitor === "function"
    ? activeTransport.supportsPassiveBusMonitor()
    : typeof activeTransport?.startBusMonitor === "function";
  const ready = Boolean(activeTransport && transportType !== "disconnected" && canSupported);
  startBtn.disabled = active || !ready;
  startBtn.title = !ready
    ? "Conecta un adaptador compatible para iniciar el monitor pasivo CAN"
    : (active ? "Monitor pasivo en curso" : "Iniciar captura pasiva de tramas CAN");
}

function _updateMonitorUiState(active, count = null) {
  const badge = document.getElementById("monitorStatusBadge");
  const countEl = document.getElementById("monitorFrameCount");
  const startBtn = document.getElementById("btnMonitorStart");
  const stopBtn = document.getElementById("btnMonitorStop");
  if (badge) {
    badge.innerText = active ? "Monitor: Activo" : "Monitor: Inactivo";
    badge.className = active
      ? "chip-meta font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
      : "chip-meta font-bold bg-slate-800 text-slate-300 border border-slate-700";
  }
  if (countEl && count !== null && count !== undefined) {
    countEl.innerText = `${count} tramas`;
  }
  if (startBtn) startBtn.disabled = Boolean(active) || !activeTransport || transportType === "disconnected";
  if (stopBtn) stopBtn.disabled = !active;
}

async function startPassiveBusMonitorUI(opts = {}) {
  const canSupported = typeof activeTransport?.supportsPassiveBusMonitor === "function"
    ? activeTransport.supportsPassiveBusMonitor()
    : typeof activeTransport?.startBusMonitor === "function";
  if (!activeTransport || transportType === "disconnected" || !canSupported) {
    const msg = "Conecta un adaptador USB Serial, SLCAN, Web Bluetooth, Wi-Fi Bridge o Demo compatible antes de iniciar el monitor CAN.";
    if (!opts.quiet) showConnAlert(msg, "warn");
    return { ok: false, error: msg };
  }
  let filterIds = Array.isArray(opts.filterIds) ? opts.filterIds : null;
  if (!filterIds) {
    const rawFilter = document.getElementById("inpMonitorFilters")?.value || "";
    filterIds = rawFilter.split(/[\s,;]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
  }

  _monitorWasPolling = typeof pollTimer !== "undefined" && Boolean(pollTimer) && connectionMode === "obd2_full";
  if (typeof stopPolling === "function") stopPolling();

  let res;
  try {
    res = await activeTransport.startBusMonitor({ filterIds });
  } catch (err) {
    res = { ok: false, error: err?.message || String(err) };
  }
  if (!res?.ok) {
    if (_monitorWasPolling && typeof startPolling === "function") startPolling();
    _monitorWasPolling = false;
    if (!opts.quiet) showConnAlert(res?.error || "No se pudo iniciar el monitor pasivo.", "error");
    return res;
  }

  currentRawBusRows = [];
  let monUiCount = 0;
  _updateMonitorUiState(true, 0);

  if (typeof _monitorUiUnsubscribe === "function") {
    _monitorUiUnsubscribe();
    _monitorUiUnsubscribe = null;
  }
  if (typeof OBDTransports?.rawBusBuffer?.addListener === "function") {
    _monitorUiUnsubscribe = OBDTransports.rawBusBuffer.addListener((entry) => {
      if (entry?.cmd !== "MONITOR") return;
      monUiCount += 1;
      currentRawBusRows.push(entry);
      if (currentRawBusRows.length > 2000) currentRawBusRows.shift();
      const countEl = document.getElementById("monitorFrameCount");
      if (countEl) countEl.innerText = `${monUiCount} tramas`;
      if (!_monitorRenderTimer) {
        _monitorRenderTimer = setTimeout(() => {
          _monitorRenderTimer = null;
          renderRawBusInspector("Monitor Pasivo CAN (En vivo)", `${currentRawBusRows.length} tramas recientes (buffer ${monUiCount})`);
        }, 250);
      }
    });
  }

  if (_monitorStatusPollTimer) clearInterval(_monitorStatusPollTimer);
  if (transportType === "wifi" && typeof activeTransport.getBusMonitorStatus === "function") {
    _monitorStatusPollTimer = setInterval(async () => {
      try {
        const st = await activeTransport.getBusMonitorStatus();
        const remoteCount = typeof st?.total_count === "number" ? st.total_count : st?.count;
        if (st && typeof remoteCount === "number") {
          monUiCount = Math.max(monUiCount, remoteCount);
          _updateMonitorUiState(Boolean(st.active), monUiCount);
        }
      } catch {}
    }, 750);
  }
  if (!opts.quiet) {
    showConnAlert(`Monitor pasivo iniciado${filterIds.length ? ` (filtros: ${filterIds.join(", ")})` : " (sin filtros — todas las tramas)"}.`, "success");
  }
  return res;
}

async function stopPassiveBusMonitorUI(quiet = false) {
  if (typeof _monitorUiUnsubscribe === "function") {
    _monitorUiUnsubscribe();
    _monitorUiUnsubscribe = null;
  }
  if (_monitorStatusPollTimer) {
    clearInterval(_monitorStatusPollTimer);
    _monitorStatusPollTimer = null;
  }
  if (_monitorRenderTimer) {
    clearTimeout(_monitorRenderTimer);
    _monitorRenderTimer = null;
  }
  let res = null;
  if (activeTransport && typeof activeTransport.stopBusMonitor === "function" && transportType !== "disconnected") {
    try {
      res = await activeTransport.stopBusMonitor();
    } catch {}
  }
  let finalCount = res?.total_count ?? res?.count ?? res?.status?.count ?? null;
  if (finalCount === null && activeTransport && typeof activeTransport.getBusMonitorStatus === "function" && transportType !== "wifi") {
    try {
      const st = await Promise.resolve(activeTransport.getBusMonitorStatus());
      finalCount = st?.total_count ?? st?.count ?? null;
    } catch {}
  }
  _updateMonitorUiState(false, finalCount);
  if (!quiet && _monitorWasPolling && activeTransport && transportType !== "disconnected" && connectionMode === "obd2_full" && typeof startPolling === "function") {
    startPolling();
  }
  _monitorWasPolling = false;
  if (!quiet) {
    renderRawBusInspector("Monitor Pasivo CAN (Detenido)", `${currentRawBusRows.length} tramas capturadas en buffer`);
    showConnAlert("Monitor pasivo detenido.", "info");
  }
}

async function startPureCanCaptureUI(opts = {}) {
  if (isPureCanCapture) return { ok: true };
  const canSupported = typeof activeTransport?.supportsPassiveBusMonitor === "function"
    ? activeTransport.supportsPassiveBusMonitor()
    : (typeof activeTransport?.startBusMonitor === "function" && ["serial", "slcan", "wifi"].includes(transportType));
  if (!activeTransport || transportType === "disconnected" || !canSupported) {
    const msg = "Para grabar traza CAN pura sin filtrar conecta USB Serial, SLCAN, Web Bluetooth, Wi-Fi Bridge o Demo.";
    if (!opts.quiet) showConnAlert(msg, "warn");
    return { ok: false, error: msg };
  }

  let startedRecHere = false;
  if (!isRecordingCsv || !activeRecording) {
    await startCsvLogging({ captureMode: "can_raw", quiet: true });
    startedRecHere = true;
  } else if (!activeRecording.captureMode || activeRecording.captureMode === "obd_poll") {
    activeRecording.captureMode = (activeRecording.rows?.length || 0) > 0 ? "mixed" : "can_raw";
  }

  const monRes = await startPassiveBusMonitorUI({ filterIds: [], quiet: true });
  if (!monRes?.ok) {
    if (startedRecHere && isRecordingCsv) {
      await stopCsvLogging({ quiet: true });
    }
    updateRecordingStatusUI();
    if (!opts.quiet) showConnAlert(monRes?.error || "No se pudo iniciar la captura CAN pura.", "error");
    return monRes || { ok: false };
  }

  isPureCanCapture = true;
  pureCanStartedRecording = startedRecHere;
  updateRecordingStatusUI();
  if (!opts.quiet) {
    showConnAlert("📡 Grabando toda la traza CAN pura (sin filtrar) en sesión manual.", "success");
  }
  return { ok: true, recordingId: activeRecording?.id || null };
}

async function stopPureCanCaptureUI(quiet = false, opts = {}) {
  const wasActive = Boolean(isPureCanCapture);
  const startedHere = Boolean(pureCanStartedRecording);
  isPureCanCapture = false;
  pureCanStartedRecording = false;
  await stopPassiveBusMonitorUI(quiet);
  if ((opts.forceStopManual || (wasActive && startedHere)) && isRecordingCsv) {
    await stopCsvLogging({ quiet });
  } else {
    updateRecordingStatusUI();
  }
}

async function togglePureCanCaptureUI() {
  if (!isPureCanCapture) {
    return startPureCanCaptureUI();
  }
  return stopPureCanCaptureUI(false);
}

function _renderReprocessSummary(title, summary, signals = {}, passiveCan = {}) {
  const box = document.getElementById("reprocessSummaryBox");
  if (!box) return;
  const sigEntries = Object.values(signals || {});
  const passiveEntries = Object.values(passiveCan || {});
  const sigHtml = sigEntries.slice(0, 12).map((s) =>
    `<span class="chip-meta bg-slate-900 border border-slate-700 font-mono text-emerald-300">${escapeHtml(s.signal_key)}: ${escapeHtml(s.last)} ${escapeHtml(s.unit || "")} (${s.count})</span>`
  ).join(" ");
  const passiveHtml = passiveEntries.slice(0, 10).map((p) =>
    `<span class="chip-meta bg-slate-900 border border-slate-700 font-mono text-sky-300">${escapeHtml(p.can_id)} (${p.count})</span>`
  ).join(" ");
  box.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-1.5">
      <strong class="text-purple-200 text-xs">${escapeHtml(title)}</strong>
      <span class="font-mono text-[11px] text-slate-400">${summary?.total_entries || 0} tramas • ${summary?.total_samples_decoded || 0} muestras • ${summary?.decoded_signal_count || 0} señales</span>
    </div>
    ${sigHtml ? `<div class="flex flex-wrap gap-1">${sigHtml}</div>` : `<div class="text-slate-400 text-xs">Sin señales conocidas decodificadas; importa un archivo .DBC o verifica el perfil del vehículo.</div>`}
    ${passiveHtml ? `<div class="flex flex-wrap items-center gap-1 text-[11px] text-slate-400"><span>IDs CAN pasivos:</span>${passiveHtml}</div>` : ""}
  `;
  box.classList.remove("hidden");
}

function reprocessCurrentRawBufferUI() {
  const source = currentRawBusRows.length ? currentRawBusRows : (OBDTransports?.rawBusBuffer?.list?.() || []);
  if (!source.length) {
    return showConnAlert("No hay tramas cargadas en el buffer del inspector para reprocesar.", "info");
  }
  const res = OBDCore.reprocessRawEntries(source, {
    vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
  });
  _renderReprocessSummary("Reprocesamiento Offline (Buffer Local)", res.summary, res.signals, res.passive_can);
  showConnAlert(`Reprocesadas ${res.summary.total_entries} tramas: ${res.summary.decoded_signal_count} señales decodificadas.`, "success");
}

async function reprocessStoredRecording(id, btnEl = null) {
  const rec = await OBDStorage.getRecording(id);
  const rawRows = await _getFullRawRowsForRecording(rec);
  if (!rawRows.length) {
    return showConnAlert("Esta grabación no tiene tramas raw para reprocesar.", "info");
  }
  const prevText = btnEl ? btnEl.innerText : null;
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerText = "⏳ Reprocesando...";
  }
  try {
    const res = OBDCore.reprocessRawEntries(rawRows, {
      vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
    });
    if (res.rows?.length) {
      rec.rows = res.rows;
      await OBDStorage.saveRecording(rec);
    }
    _renderReprocessSummary(`Reprocesamiento Grabación ${id}`, res.summary, res.signals, res.passive_can);
    await refreshStoredRecordingsList();
    if (res.rows?.length && typeof viewStoredRecording === "function") {
      await viewStoredRecording(id);
    }
    showConnAlert(`Grabación reprocesada: ${res.summary.decoded_signal_count} señales y ${res.summary.total_samples_decoded} muestras.`, "success");
  } catch (err) {
    showConnAlert(`Error reprocesando grabación: ${err?.message || err}`, "error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.innerText = prevText;
    }
  }
}

async function redecodeSqliteSession(sessionId, btnEl = null) {
  const prevText = btnEl ? btnEl.innerText : null;
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerText = "⏳ Re-decodificando...";
  }
  try {
    const res = await apiFetchJson(`/api/sessions/${sessionId}/analyze`, {
      method: "POST",
      body: JSON.stringify({
        vehicle_slug: OBDCore.ProfileStore.getActiveVehicleSlug(),
        persist_decode: true,
        force_redecode: true,
      }),
    });
    if (!res.ok || !res.data?.ok) {
      return showConnAlert(res.data?.error || "Error re-decodificando sesión SQLite.", "error");
    }
    const report = res.data;
    _renderReprocessSummary(`Sesión SQLite #${sessionId} Re-decodificada`, report.summary, report.signals, report.passive_can);
    await refreshSqliteSessions();
    showConnAlert(`Sesión #${sessionId} reprocesada: ${report.persisted_samples || 0} muestras guardadas.`, "success");
  } catch (err) {
    showConnAlert(`Error re-decodificando sesión: ${err?.message || err}`, "error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.innerText = prevText;
    }
  }
}

function triggerDownload(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function _parseWindowPair(raw, label) {
  const parts = String(raw || "").split(/[\s,;:-]+/).filter(Boolean).map(Number);
  if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`${label} inválida (usa formato inicio,fin en segundos, ej. 0,5)`);
  }
  return parts;
}

async function runCanDiffUI() {
  const outEl = document.getElementById("canDiffResult");
  if (!OBDCore.ProfileStore.backendAvailable) {
    if (outEl) outEl.textContent = "Conecta el backend para ejecutar Diff CAN A/B.";
    return;
  }
  let winA;
  let winB;
  try {
    winA = _parseWindowPair(document.getElementById("canDiffWinA")?.value, "Ventana A");
    winB = _parseWindowPair(document.getElementById("canDiffWinB")?.value, "Ventana B");
  } catch (err) {
    if (outEl) outEl.textContent = err.message;
    return;
  }

  const sidRaw = (document.getElementById("canDiffSessionId")?.value || "").trim();
  const payload = {
    window_a: winA,
    window_b: winB,
    ignore_counters: Boolean(document.getElementById("canDiffIgnoreCounters")?.checked),
    ignore_checksums: Boolean(document.getElementById("canDiffIgnoreChecksums")?.checked),
  };

  if (sidRaw) {
    payload.session_id = Number(sidRaw);
  } else {
    const entries = Array.isArray(currentRawRows) ? currentRawRows : (activeTransport?.getRawBusLogs?.() || []);
    if (!entries.length) {
      if (outEl) outEl.textContent = "No hay sesión ni buffer local cargado. Indica un ID de sesión o carga el buffer.";
      return;
    }
    payload.entries = entries;
  }

  if (outEl) outEl.textContent = "Analizando ventanas CAN...";
  try {
    const res = await apiFetchJson("/api/can/diff", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!res?.ok) {
      if (outEl) outEl.textContent = `Error: ${res?.error || "Sin tramas pasivas"}`;
      return;
    }
    const lines = [
      `IDs vistos: ${res.can_ids_seen} | Duración: ${res.duration_s}s | Bits: ${res.top_bit_changes?.length || 0} | Bytes: ${res.top_byte_changes?.length || 0} | Words: ${res.top_word_changes?.length || 0}`,
    ];
    if (res.top_bit_changes?.length) {
      lines.push("\nTOP BITS (A -> B):");
      for (const b of res.top_bit_changes.slice(0, 15)) {
        lines.push(`  0x${b.can_id} B${b.byte}[${b.bit}] (bix=${b.bix_msb0}): ${b.rate_a} -> ${b.rate_b} (score=${b.score})`);
      }
    }
    if (res.top_word_changes?.length) {
      lines.push("\nTOP WORDS u16-BE (A -> B):");
      for (const w of res.top_word_changes.slice(0, 10)) {
        lines.push(`  0x${w.can_id} B${w.byte_start}:B${w.byte_start + 1}: ${w.mean_a} -> ${w.mean_b} (Δ=${w.delta_mean}, score=${w.score})`);
      }
    }
    if (res.top_byte_changes?.length && !res.top_bit_changes?.length) {
      lines.push("\nTOP BYTES (A -> B):");
      for (const by of res.top_byte_changes.slice(0, 12)) {
        lines.push(`  0x${by.can_id} B${by.byte}: ${by.mean_a} -> ${by.mean_b} (Δ=${by.delta_mean}, score=${by.score})`);
      }
    }
    if (outEl) outEl.textContent = lines.join("\n");
  } catch (err) {
    if (outEl) outEl.textContent = `Error: ${err?.message || err}`;
  }
}
