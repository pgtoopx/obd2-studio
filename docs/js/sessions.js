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
    listEl.innerHTML = `<div class="text-xs text-slate-400 bg-slate-950/60 border border-slate-800 rounded-xl p-3">Servidor SQLite sin conexión. Usa <strong>Bus Local</strong> para inspeccionar y exportar las tramas de la sesión actual.</div>`;
    return;
  }

  try {
    const res = await apiFetchJson("/api/sessions?limit=30");
    const sessions = res.data?.sessions || [];
    if (!sessions.length) {
      listEl.innerHTML = `<div class="text-xs text-slate-400 bg-slate-950/60 border border-slate-800 rounded-xl p-3">No hay sesiones registradas en SQLite aún.</div>`;
      return;
    }
    listEl.innerHTML = sessions.map((s) => `
      <div class="p-3 rounded-xl bg-slate-950/80 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs min-w-0">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-bold text-white">Sesión #${s.id}</span>
            <span class="px-2 py-0.5 rounded bg-sky-500/15 text-sky-300 font-mono text-[10px]">${escapeHtml(s.vehicle_slug || "--")}</span>
            <span class="px-2 py-0.5 rounded bg-slate-800 text-slate-300 font-mono text-[10px]">${escapeHtml(s.mode)} • ${escapeHtml(s.status)}</span>
            ${s.vin ? `<span class="px-2 py-0.5 rounded bg-purple-500/15 text-purple-300 font-mono text-[10px]">VIN ${escapeHtml(s.vin)}</span>` : ""}
          </div>
          <div class="text-[11px] font-mono text-slate-400 mt-1">
            Inicio: ${escapeHtml((s.started_at || "").slice(0, 19).replace("T", " "))} • Tramas: <strong class="text-white">${s.raw_count || 0}</strong> • Muestras: <strong class="text-white">${s.sample_count || 0}</strong> • App logs: <strong class="text-white">${s.app_log_count || 0}</strong>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <button onclick="startSqliteReplay(${s.id})" class="px-3 py-1.5 rounded-lg text-xs font-bold bg-purple-500 hover:bg-purple-400 text-slate-950">
            ▶ Replay
          </button>
          <button onclick="inspectSqliteSession(${s.id})" class="px-3 py-1.5 rounded-lg text-xs font-bold bg-sky-500 hover:bg-sky-400 text-slate-950">
            🔍 Inspeccionar Bus
          </button>
          <button onclick="redecodeSqliteSession(${s.id}, this)" class="px-3 py-1.5 rounded-lg text-xs font-bold bg-purple-500/20 hover:bg-purple-500/30 text-purple-200 border border-purple-500/30">
            🔄 Re-decodificar
          </button>
          <button onclick="inspectSqliteAppLogs(${s.id})" class="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/30">
            📋 App Log
          </button>
          <a href="${escapeHtml(getApiPrefix())}/api/sessions/${s.id}/export?format=csv" download="session_${s.id}.csv" onclick="return handleSqliteExport(event, ${s.id}, 'csv')" class="px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30">
            ⬇ Procesado
          </a>
          <a href="${escapeHtml(getApiPrefix())}/api/sessions/${s.id}/export?format=jsonl" download="obd2_session_${s.id}.jsonl" onclick="return handleSqliteExport(event, ${s.id}, 'jsonl')" class="px-3 py-1.5 rounded-lg text-xs font-bold bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30">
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
    tbody.innerHTML = `<tr><td colspan="6" class="py-6 text-center text-slate-400">Sin logs para los filtros seleccionados.</td></tr>`;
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
        <td class="py-2 px-2 text-slate-400 whitespace-nowrap">${escapeHtml(tStr)}</td>
        <td class="py-2 px-2 whitespace-nowrap"><span class="px-1.5 py-0.5 rounded border text-[10px] font-bold ${lvCls}">${escapeHtml(lv.toUpperCase())}</span></td>
        <td class="py-2 px-2 text-purple-300 whitespace-nowrap">${escapeHtml(e.layer || "js")}</td>
        <td class="py-2 px-2 text-sky-300 whitespace-nowrap">${escapeHtml(e.scope || "")}<span class="text-slate-500">.</span><span class="text-white">${escapeHtml(e.event || "")}</span></td>
        <td class="py-2 px-2 text-slate-200 max-w-[220px] sm:max-w-md truncate" title="${escapeHtml(e.message || "")}">
          <button type="button" onclick="toggleAppLogRow(${idx})" aria-expanded="false" aria-controls="appLogDetail_${idx}" class="text-left w-full truncate hover:text-sky-300 focus:outline-none">
            <span class="text-sky-400 mr-1">▸</span>${escapeHtml(e.message || "(sin mensaje)")}
          </button>
        </td>
        <td class="py-2 px-2 text-right text-slate-400 whitespace-nowrap">${escapeHtml(durStr)}</td>
      </tr>
      <tr id="appLogDetail_${idx}" class="hidden bg-slate-900/70">
        <td colspan="6" class="px-3 py-2.5 text-xs font-mono text-slate-200 break-all border-t border-slate-800/60">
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
    const resp = await fetch(`${getApiPrefix()}/api/sessions/${sessionId}/export?format=${encodeURIComponent(format)}`);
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

async function uploadJsonlInChunks({ content, filename, vehicle_slug = null, vin = null, onProgress = null }) {
  const normalized = normalizeJsonlUploadInput(content, vehicle_slug, vin);
  const chunks = splitJsonlIntoChunks(normalized.lines);
  if (!chunks.length) {
    throw new Error("El contenido JSONL está vacío.");
  }

  let sessionId = null;
  let totalImported = 0;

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
    } else {
      payload.session_id = sessionId;
    }

    let res;
    try {
      res = await apiFetchJson("/api/sessions/import-jsonl", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    } catch (err) {
      if (sessionId != null) {
        await apiFetchJson(`/api/sessions/${sessionId}`, { method: "DELETE" }).catch(() => {});
      }
      throw err;
    }

    if (!res.ok || !res.data?.ok) {
      if (sessionId != null) {
        await apiFetchJson(`/api/sessions/${sessionId}`, { method: "DELETE" }).catch(() => {});
      }
      throw new Error(res.data?.error || `Error subiendo lote ${i + 1}/${chunks.length} (HTTP ${res.status}).`);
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
    OBDCore.ProfileStore.backendAvailable = true;
    updateBackendBadge();
    await refreshSqliteSessions();
    showConnAlert(
      `Bus Local guardado en SQLite como Sesión #${res.session_id} (${res.imported_count} tramas).`,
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
    tbody.innerHTML = `<tr><td colspan="7" class="py-4 text-center text-slate-400">Sin tramas registradas todavía.</td></tr>`;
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
        <td class="py-2 px-2 text-slate-400 whitespace-nowrap">${escapeHtml(tStr)}</td>
        <td class="py-2 px-2 text-sky-300 font-bold whitespace-nowrap">${escapeHtml(r.module_code || "ECM")}</td>
        <td class="py-2 px-2 text-slate-300 whitespace-nowrap">${escapeHtml(r.tx_id || "7DF")} → ${escapeHtml(r.rx_id || "--")}</td>
        <td class="py-2 px-2 text-white font-bold whitespace-nowrap">${escapeHtml(r.cmd)}</td>
        <td class="py-2 px-2 text-slate-300 max-w-[160px] sm:max-w-xs truncate" title="${escapeHtml(r.raw)}">
          <button type="button" onclick="toggleRawBusRow(${idx})" aria-expanded="false" aria-controls="rawBusDetail_${idx}" class="text-left w-full truncate hover:text-sky-300 focus:outline-none">
            <span class="text-sky-400 mr-1">▸</span>${escapeHtml(r.raw)}
          </button>
        </td>
        <td class="py-2 px-2 ${nrcCls}">${escapeHtml(nrcTxt)}</td>
        <td class="py-2 px-2 text-right text-slate-400 whitespace-nowrap">${escapeHtml(r.latency_ms)} ms</td>
      </tr>
      <tr id="rawBusDetail_${idx}" class="hidden bg-slate-900/70">
        <td colspan="7" class="px-3 py-2.5 text-xs font-mono text-slate-200 break-all border-t border-slate-800/60">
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

let _pendingRawChunkRows = [];
let _rawChunkFlushChain = Promise.resolve();
let _rawBufferUnsubscribe = null;
let _monitorUiUnsubscribe = null;
let _monitorStatusPollTimer = null;
let _monitorWasPolling = false;
let _monitorRenderTimer = null;

function _enqueueRawChunkFlush(recId, force = false) {
  if (!recId || typeof OBDStorage?.appendRawChunk !== "function") return _rawChunkFlushChain;
  if (!force && _pendingRawChunkRows.length < 250) return _rawChunkFlushChain;
  if (!_pendingRawChunkRows.length) return _rawChunkFlushChain;
  const batch = _pendingRawChunkRows.splice(0, _pendingRawChunkRows.length);
  _rawChunkFlushChain = _rawChunkFlushChain
    .then(() => OBDStorage.appendRawChunk(recId, batch))
    .catch((err) => {
      _sessLog("error", "storage_chunk_error", err?.message || String(err), { recordingId: recId, count: batch.length });
    });
  return _rawChunkFlushChain;
}

async function _getFullRawRowsForRecording(rec) {
  if (!rec) return [];
  const chunks = typeof OBDStorage?.getRawChunks === "function"
    ? await OBDStorage.getRawChunks(rec.id)
    : [];
  if (Array.isArray(chunks) && chunks.length) return chunks;
  return Array.isArray(rec.rawRows) ? rec.rawRows : [];
}

function _syncActiveRecordingBuffers() {
  if (!activeRecording) return;
  if (!Array.isArray(activeRecording.rawRows)) activeRecording.rawRows = [];
  if (!Array.isArray(activeRecording.appLogs)) activeRecording.appLogs = [];

  const startIso = activeRecording.startedAt || "";

  // Fallback sync when rawBusBuffer has no live listener (e.g. pre-existing buffer entries)
  if (!_rawBufferUnsubscribe) {
    const allRaw = OBDTransports?.rawBusBuffer?.list() || [];
    const seenRaw = new Set(activeRecording.rawRows.map((r) => `${r.iso_time || ""}|${r.cmd || ""}|${r.raw || ""}`));
    for (const entry of allRaw) {
      if (startIso && entry.iso_time && entry.iso_time < startIso) continue;
      const key = `${entry.iso_time || ""}|${entry.cmd || ""}|${entry.raw || ""}`;
      if (!seenRaw.has(key)) {
        seenRaw.add(key);
        activeRecording.rawRows.push(entry);
        activeRecording.rawChunkedCount = (activeRecording.rawChunkedCount || 0) + 1;
        _pendingRawChunkRows.push(entry);
      }
    }
    _enqueueRawChunkFlush(activeRecording.id, false);
  }

  if (typeof OBDAppLogger !== "undefined" && OBDAppLogger?.list) {
    let seenApp = _recordingSeenAppKeys.get(activeRecording);
    if (!seenApp) {
      seenApp = new Set(activeRecording.appLogs.map(_appLogEntryKey));
      _recordingSeenAppKeys.set(activeRecording, seenApp);
    }
    const startedMs = startIso ? Date.parse(startIso) : NaN;
    const preWindowIso = !Number.isNaN(startedMs) ? new Date(startedMs - 60000).toISOString() : "";
    for (const entry of OBDAppLogger.list()) {
      if (preWindowIso && entry.iso_time && entry.iso_time < preWindowIso) continue;
      const key = _appLogEntryKey(entry);
      if (!seenApp.has(key)) {
        seenApp.add(key);
        activeRecording.appLogs.push(entry);
      }
    }
  }
}

function _syncActiveRecordingRawRows() {
  _syncActiveRecordingBuffers();
}

async function startCsvLogging() {
  if (isRecordingCsv) return;
  const dot = document.getElementById("logDot");
  const lbl = document.getElementById("logLabel");
  const pill = document.getElementById("recLivePill");
  const cnt = document.getElementById("recLiveCount");
  isRecordingCsv = true;
  activeRecording = {
    id: "rec_" + Date.now(),
    startedAt: new Date().toISOString(),
    endedAt: null,
    transport: transportType,
    vin: vehicleInfo?.vin || "--",
    rows: [],
    rawRows: [],
    rawChunkedCount: 0,
    appLogs: [],
  };
  _pendingRawChunkRows = [];
  if (typeof OBDTransports?.rawBusBuffer?.addListener === "function") {
    const recRef = activeRecording;
    _rawBufferUnsubscribe = OBDTransports.rawBusBuffer.addListener((entry) => {
      if (!isRecordingCsv || activeRecording !== recRef) return;
      recRef.rawChunkedCount = (recRef.rawChunkedCount || 0) + 1;
      recRef.rawRows.push(entry);
      if (recRef.rawRows.length > 2000) {
        recRef.rawRows.shift();
      }
      _pendingRawChunkRows.push(entry);
      _enqueueRawChunkFlush(recRef.id, false);
    });
  }
  _sessLog("info", "recording_started", `Started session recording ${activeRecording.id}`, {
    recordingId: activeRecording.id,
    transport: transportType,
    vin: activeRecording.vin,
  });
  _syncActiveRecordingBuffers();
  try {
    await OBDStorage.saveRecording(activeRecording);
  } catch (err) {
    _sessLog("error", "storage_save_error", err?.message || String(err), { recordingId: activeRecording.id, phase: "start", error: err });
  }
  if (dot) dot.className = "w-2 h-2 rounded-full bg-red-500 pulse-dot";
  if (lbl) lbl.innerText = "Detener";
  document.getElementById("btnLog")?.classList.add("text-red-300", "bg-red-500/10");
  pill?.classList.remove("hidden");
  if (cnt) cnt.innerText = "0";
  showConnAlert("Grabando sesión (procesado y raw)...", "info");
  if (typeof syncNativeKeepAliveSession === "function") syncNativeKeepAliveSession("update");
  await refreshStoredRecordingsList();
}

async function stopCsvLogging() {
  if (!isRecordingCsv) return;
  const dot = document.getElementById("logDot");
  const lbl = document.getElementById("logLabel");
  const pill = document.getElementById("recLivePill");
  isRecordingCsv = false;
  if (dot) dot.className = "w-2 h-2 rounded-full bg-slate-500";
  if (lbl) lbl.innerText = "Grabar";
  document.getElementById("btnLog")?.classList.remove("text-red-300", "bg-red-500/10");
  pill?.classList.add("hidden");
  if (activeRecording) {
    if (typeof drainNativeLogsToAppLogger === "function") {
      await drainNativeLogsToAppLogger("recording_stop");
    }
    _sessLog("info", "recording_stopped", `Stopped session recording ${activeRecording.id}`, {
      recordingId: activeRecording.id,
      rowsCount: activeRecording.rows?.length || 0,
      rawCount: activeRecording.rawRows?.length || 0,
    });
    _syncActiveRecordingBuffers();
    await _enqueueRawChunkFlush(activeRecording.id, true);
    if (typeof _rawBufferUnsubscribe === "function") {
      _rawBufferUnsubscribe();
      _rawBufferUnsubscribe = null;
    }
    activeRecording.endedAt = new Date().toISOString();
    try {
      await OBDStorage.saveRecording(activeRecording);
    } catch (err) {
      _sessLog("error", "storage_save_error", err?.message || String(err), { recordingId: activeRecording.id, phase: "stop", error: err });
    }
    const total = activeRecording.rows.length;
    activeRecording = null;
    if (typeof syncNativeKeepAliveSession === "function") syncNativeKeepAliveSession("update");
    await refreshStoredRecordingsList();
    showConnAlert(`Grabación guardada (${total} muestras).`, "success");
  }
}

async function toggleLogging() {
  if (!isRecordingCsv) {
    await startCsvLogging();
  } else {
    await stopCsvLogging();
  }
}

function captureCsvRow() {
  if (!activeRecording) return;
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
  activeRecording.rows.push(row);
  _syncActiveRecordingBuffers();
  const n = activeRecording.rows.length;
  const cnt = document.getElementById("recLiveCount");
  if (cnt) cnt.innerText = String(n);
  if (n % 5 === 0) {
    Promise.resolve(OBDStorage.saveRecording(activeRecording)).catch((err) => {
      _sessLog("error", "storage_save_error", err?.message || String(err), { recordingId: activeRecording?.id, phase: "periodic", error: err });
    });
    if (typeof syncNativeKeepAliveSession === "function") syncNativeKeepAliveSession("update");
  }
}

function captureCsvGap(gapMs, reason = "reconnect_gap", meta = {}) {
  if (!activeRecording) return;
  const row = {
    Timestamp: new Date().toISOString(),
    _event: String(reason || "reconnect_gap"),
    _gap_ms: Math.max(0, Math.round(Number(gapMs) || 0)),
  };
  if (meta && meta.attempt !== undefined) row._reconnect_attempt = meta.attempt;
  activeRecording.rows.push(row);
  _syncActiveRecordingBuffers();
  const n = activeRecording.rows.length;
  const cnt = document.getElementById("recLiveCount");
  if (cnt) cnt.innerText = String(n);
  Promise.resolve(OBDStorage.saveRecording(activeRecording)).catch((err) => {
    _sessLog("error", "storage_save_error", err?.message || String(err), { recordingId: activeRecording?.id, phase: "gap", error: err });
  });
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

async function refreshStoredRecordingsList() {
  if (!window.OBDStorage) return;
  const list = await OBDStorage.listRecordings();
  const badge = document.getElementById("recCountBadge");
  if (badge) badge.innerText = String(list.length);
  const container = document.getElementById("recordingsList");
  if (!container) return;

  if (!list.length) {
    container.innerHTML = `<div class="glass-card rounded-2xl p-6 text-center text-xs text-slate-400">No hay grabaciones guardadas aún. Presione <strong>Grabar</strong> en la barra superior para iniciar una sesión.</div>`;
    return;
  }

  container.innerHTML = list.map((rec, idx) => {
    const recNum = list.length - idx;
    const rows = rec.rows || [];
    const rawCount = rec.rawChunkedCount || rec.rawRows?.length || 0;
    const appLogCount = rec.appLogs?.length || 0;
    const dt = rec.startedAt ? new Date(rec.startedAt).toLocaleString() : rec.id;
    const isCurrent = activeRecording && activeRecording.id === rec.id;
    const maxCool = rows.reduce((m, r) => (typeof r["0105"] === "number" && r["0105"] > m ? r["0105"] : m), -99);
    const maxRpm = rows.reduce((m, r) => (typeof r["010C"] === "number" && r["010C"] > m ? r["010C"] : m), 0);
    return `
      <div class="glass-card rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 min-w-0">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-sm font-bold text-white">Grabación ${recNum}</span>
            <span class="text-xs text-slate-400 font-mono">${escapeHtml(dt)}</span>
            ${isCurrent ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-red-500/20 text-red-300 border border-red-500/40">GRABANDO</span>` : ""}
            <span class="px-2 py-0.5 rounded-full text-[10px] font-mono bg-slate-800 text-sky-300">${escapeHtml((rec.transport || "obd").toUpperCase())}</span>
          </div>
          <div class="text-xs text-slate-400 font-mono mt-1">
            Muestras: <strong class="text-white">${rows.length}</strong> • Raw: <strong class="text-white">${rawCount}</strong> • App logs: <strong class="text-white">${appLogCount}</strong> • VIN: ${escapeHtml(rec.vin || "--")} • Máx ECT: ${maxCool > -99 ? maxCool + "°C" : "--"} • Máx RPM: ${maxRpm || "--"}
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <button onclick="viewStoredRecording('${escapeHtml(rec.id)}')" class="px-3 py-1.5 rounded-lg text-xs font-bold bg-sky-500 hover:bg-sky-400 text-slate-950">👁️ Ver gráfica</button>
          <button onclick="reprocessStoredRecording('${escapeHtml(rec.id)}', this)" class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-purple-500/20 hover:bg-purple-500/30 text-purple-200 border border-purple-500/30">🔄 Reprocesar</button>
          <button onclick="downloadStoredCsv('${escapeHtml(rec.id)}')" class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30">⬇️ Descargar procesado</button>
          <button onclick="downloadStoredRaw('${escapeHtml(rec.id)}')" class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30">⬇️ Descargar raw</button>
          <button onclick="inspectStoredAppLogs('${escapeHtml(rec.id)}')" class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/30">📋 App Log</button>
          <button onclick="downloadStoredAppLog('${escapeHtml(rec.id)}')" class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/30">⬇ App Log</button>
          <button onclick="uploadStoredRecordingToCloud('${escapeHtml(rec.id)}', this)" class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-purple-500/20 hover:bg-purple-500/30 text-purple-200 border border-purple-500/30">☁️ Subir a la nube</button>
          <button onclick="deleteStoredRecording('${escapeHtml(rec.id)}')" class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/30" aria-label="Eliminar grabación">🗑️</button>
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
    <div class="bg-slate-950/70 border border-slate-800 rounded-xl p-2.5"><div class="text-[10px] text-slate-400">Refrigerante Máx</div><div class="text-base font-bold font-mono text-sky-400">${calcStats("0105", (a) => Math.max(...a) + " °C")}</div></div>
    <div class="bg-slate-950/70 border border-slate-800 rounded-xl p-2.5"><div class="text-[10px] text-slate-400">MAP Máx</div><div class="text-base font-bold font-mono text-purple-400">${calcStats("010B", (a) => Math.max(...a) + " kPa")}</div></div>
    <div class="bg-slate-950/70 border border-slate-800 rounded-xl p-2.5"><div class="text-[10px] text-slate-400">RPM Máx</div><div class="text-base font-bold font-mono text-emerald-400">${calcStats("010C", (a) => Math.max(...a) + " RPM")}</div></div>
    <div class="bg-slate-950/70 border border-slate-800 rounded-xl p-2.5"><div class="text-[10px] text-slate-400">Batería Mín</div><div class="text-base font-bold font-mono text-amber-300">${calcStats("ATRV", (a) => Math.min(...a) + " V")}</div></div>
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

async function uploadStoredRecordingToCloud(id, btnEl = null) {
  if (_activeCloudUploads.has(id)) return;
  const rec = await OBDStorage.getRecording(id);
  const rawRows = await _getFullRawRowsForRecording(rec);
  if (!rawRows.length) {
    return showConnAlert("Esta grabación no tiene tramas raw para subir a la nube.", "info");
  }
  const stamp = (rec.startedAt || id).replace(/[:.]/g, "-").slice(0, 19);
  const prevLabel = btnEl ? btnEl.innerText : null;
  _activeCloudUploads.add(id);
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerText = "⏳ Subiendo...";
  }
  try {
    const content = rawRows.map((r) => JSON.stringify(r)).join("\n");
    const res = await uploadJsonlInChunks({
      content,
      filename: `grabacion_${stamp}.jsonl`,
      vehicle_slug: OBDCore.ProfileStore.getActiveVehicleSlug(),
      vin: rec.vin && rec.vin !== "--" ? rec.vin : (vehicleInfo?.vin || null),
      onProgress: ({ chunk, totalChunks }) => {
        if (btnEl && totalChunks > 1) {
          btnEl.innerText = `⏳ Subiendo ${chunk}/${totalChunks}...`;
        }
      },
    });
    const appLogs = Array.isArray(rec.appLogs) ? rec.appLogs : [];
    const logUploadRes = await _uploadAppLogsBatched(res.session_id, appLogs);
    OBDCore.ProfileStore.backendAvailable = true;
    updateBackendBadge();
    await refreshSqliteSessions();
    const extraLogMsg = logUploadRes.uploaded > 0 ? ` y ${logUploadRes.uploaded} app logs` : "";
    showConnAlert(`Grabación subida a la nube como Sesión #${res.session_id} (${res.imported_count} tramas${extraLogMsg}).`, "success");
  } catch (e) {
    _sessLog("error", "upload_recording_error", e?.message || String(e), { recordingId: id, error: e });
    showConnAlert(`Error subiendo a la nube: ${e.message}`, "error");
  } finally {
    _activeCloudUploads.delete(id);
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.innerText = prevLabel;
    }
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

function _updateMonitorUiState(active, count = null) {
  const badge = document.getElementById("monitorStatusBadge");
  const countEl = document.getElementById("monitorFrameCount");
  const startBtn = document.getElementById("btnMonitorStart");
  const stopBtn = document.getElementById("btnMonitorStop");
  if (badge) {
    badge.innerText = active ? "Monitor: Activo" : "Monitor: Inactivo";
    badge.className = active
      ? "px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
      : "px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-800 text-slate-300 border border-slate-700";
  }
  if (countEl && count !== null && count !== undefined) {
    countEl.innerText = `${count} tramas`;
  }
  if (startBtn) startBtn.disabled = Boolean(active);
  if (stopBtn) stopBtn.disabled = !active;
}

async function startPassiveBusMonitorUI() {
  if (!activeTransport || transportType === "disconnected" || typeof activeTransport.startBusMonitor !== "function") {
    return showConnAlert("Conecta un adaptador ELM/STN, SLCAN o Wi-Fi Bridge antes de iniciar el monitor.", "warn");
  }
  const rawFilter = document.getElementById("inpMonitorFilters")?.value || "";
  const filterIds = rawFilter.split(/[\s,;]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);

  _monitorWasPolling = typeof pollTimer !== "undefined" && Boolean(pollTimer);
  if (typeof stopPolling === "function") stopPolling();

  const res = await activeTransport.startBusMonitor({ filterIds });
  if (!res?.ok) {
    if (_monitorWasPolling && typeof startPolling === "function") startPolling();
    _monitorWasPolling = false;
    return showConnAlert(res?.error || "No se pudo iniciar el monitor pasivo.", "error");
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
  showConnAlert(`Monitor pasivo iniciado${filterIds.length ? ` (filtros: ${filterIds.join(", ")})` : ""}.`, "success");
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
  if (!quiet && _monitorWasPolling && activeTransport && transportType !== "disconnected" && typeof startPolling === "function") {
    startPolling();
  }
  _monitorWasPolling = false;
  if (!quiet) {
    renderRawBusInspector("Monitor Pasivo CAN (Detenido)", `${currentRawBusRows.length} tramas capturadas en buffer`);
    showConnAlert("Monitor pasivo detenido.", "info");
  }
}

function _renderReprocessSummary(title, summary, signals = {}, passiveCan = {}) {
  const box = document.getElementById("reprocessSummaryBox");
  if (!box) return;
  const sigEntries = Object.values(signals || {});
  const passiveEntries = Object.values(passiveCan || {});
  const sigHtml = sigEntries.slice(0, 12).map((s) =>
    `<span class="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 font-mono text-[11px] text-emerald-300">${escapeHtml(s.signal_key)}: ${escapeHtml(s.last)} ${escapeHtml(s.unit || "")} (${s.count})</span>`
  ).join(" ");
  const passiveHtml = passiveEntries.slice(0, 10).map((p) =>
    `<span class="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 font-mono text-[11px] text-sky-300">${escapeHtml(p.can_id)} (${p.count})</span>`
  ).join(" ");
  box.innerHTML = `
    <div class="flex items-center justify-between gap-2">
      <strong class="text-purple-200">${escapeHtml(title)}</strong>
      <span class="font-mono text-slate-400">${summary?.total_entries || 0} tramas • ${summary?.total_samples_decoded || 0} muestras • ${summary?.decoded_signal_count || 0} señales</span>
    </div>
    ${sigHtml ? `<div class="flex flex-wrap gap-1.5">${sigHtml}</div>` : `<div class="text-slate-400">Sin señales conocidas decodificadas; importa un archivo .DBC o verifica el perfil del vehículo.</div>`}
    ${passiveHtml ? `<div class="text-[11px] text-slate-400">IDs CAN pasivos detectados: ${passiveHtml}</div>` : ""}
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
