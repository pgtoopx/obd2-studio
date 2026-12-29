/**
 * OBD2 Studio — Explore Tab (Signals Catalog, Signal CRUD + Test Decode & Custom Views)
 */

let editingSignalRef = null;
let editingSignalVehicleSlug = null;

function _validationBadgeLabel(st) {
  if (st === "verified") return "Verificada";
  if (st === "captured") return "Capturada";
  return "Sin validar";
}

function renderSignalFilterOptions() {
  const modSel = document.getElementById("sigFilterModule");
  if (!modSel) return;
  const cur = modSel.value || "all";
  const mods = OBDCore.ProfileStore.getModules();
  modSel.innerHTML = `<option value="all">Todos los módulos</option>` +
    mods.map((m) => `<option value="${escapeHtml(m.code)}">${escapeHtml(m.code)} — ${escapeHtml(m.name)}</option>`).join("");
  if (mods.some((m) => m.code === cur)) modSel.value = cur;
}

function _findProfileSignal(ref, targetSlug = null) {
  if (!ref) return null;
  const refStr = String(ref);
  const list = OBDCore.ProfileStore.getSignals(targetSlug || OBDCore.ProfileStore.getActiveVehicleSlug());
  return list.find((s) => s.signal_key === refStr || (s.id !== undefined && String(s.id) === refStr)) || null;
}

function openSignalModal(editRef = null, targetSlug = null) {
  const modal = document.getElementById("signalModal");
  if (!modal) return;
  const vSlug = targetSlug ? String(targetSlug) : OBDCore.ProfileStore.getActiveVehicleSlug();
  editingSignalVehicleSlug = vSlug;
  const sig = editRef ? (_findProfileSignal(editRef, vSlug) || getSignalMeta(editRef)) : null;
  editingSignalRef = sig ? (sig.signal_key || String(editRef)) : null;
  const isEdit = Boolean(editingSignalRef);

  const titleEl = document.getElementById("signalModalTitle");
  if (titleEl) {
    titleEl.innerText = isEdit ? `Editar señal (${vSlug})` : `Nueva señal y prueba de decodificación (${vSlug})`;
  }

  const keyEl = document.getElementById("sigKey");
  if (keyEl) {
    keyEl.value = isEdit ? (sig.signal_key || sig.id || "") : "";
    keyEl.disabled = isEdit;
    keyEl.classList.toggle("opacity-60", isEdit);
    keyEl.classList.toggle("cursor-not-allowed", isEdit);
  }

  document.getElementById("sigModule").value = isEdit ? (sig.module_code || "ECM") : "ECM";
  document.getElementById("sigCmd").value = isEdit ? (sig.command || sig.pid || sig.signal_key || "") : "";
  document.getElementById("sigPrefix").value = isEdit ? (sig.response_prefix || "") : "";
  document.getElementById("sigName").value = isEdit ? (sig.name || "") : "";
  document.getElementById("sigUnit").value = isEdit ? (sig.unit || "") : "";
  document.getElementById("sigBix").value = isEdit ? (sig.bix ?? 0) : 0;
  document.getElementById("sigBitLen").value = isEdit ? (sig.bit_len ?? 8) : 8;
  document.getElementById("sigEndian").value = isEdit ? (sig.endian || "big") : "big";
  document.getElementById("sigSigned").value = isEdit && sig.signed ? "true" : "false";
  document.getElementById("sigMinBytes").value = isEdit ? (sig.min_bytes ?? 1) : 1;
  document.getElementById("sigMul").value = isEdit ? (sig.mul ?? 1) : 1;
  document.getElementById("sigDiv").value = isEdit ? (sig.div ?? 1) : 1;
  document.getElementById("sigOffset").value = isEdit ? (sig.add_offset ?? 0) : 0;
  document.getElementById("sigRound").value = isEdit && sig.round_digits != null ? String(sig.round_digits) : "";
  document.getElementById("sigValidation").value = isEdit ? (sig.validation_status || "unverified") : "unverified";

  const catSel = document.getElementById("sigCategory");
  if (catSel) {
    const catVal = isEdit ? (sig.category || "fuel_engine") : "fuel_engine";
    if (![...catSel.options].some((o) => o.value === catVal)) {
      const opt = document.createElement("option");
      opt.value = catVal;
      opt.textContent = catVal;
      catSel.appendChild(opt);
    }
    catSel.value = catVal;
  }

  const spSel = document.getElementById("sigSpecial");
  if (spSel) {
    const spVal = isEdit ? (sig.special_decoder || "") : "";
    if (spVal && ![...spSel.options].some((o) => o.value === spVal)) {
      const opt = document.createElement("option");
      opt.value = spVal;
      opt.textContent = spVal;
      spSel.appendChild(opt);
    }
    spSel.value = spVal;
  }

  const minEl = document.getElementById("sigMin");
  if (minEl) minEl.value = isEdit ? (sig.min_val ?? sig.min ?? 0) : 0;
  const maxEl = document.getElementById("sigMax");
  if (maxEl) maxEl.value = isEdit ? (sig.max_val ?? sig.max ?? 100) : 100;
  const descEl = document.getElementById("sigDesc");
  if (descEl) descEl.value = isEdit ? (sig.description || "") : "";

  const setOptNum = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = isEdit && val !== null && val !== undefined ? String(val) : "";
  };
  setOptNum("sigWarnLow", sig?.warn_low);
  setOptNum("sigCritLow", sig?.crit_low);
  setOptNum("sigWarnHigh", sig?.warn_high);
  setOptNum("sigCritHigh", sig?.crit_high);
  const thrDet = document.getElementById("sigThresholdsDetails");
  if (thrDet) {
    thrDet.open = Boolean(
      isEdit && (sig?.warn_low != null || sig?.crit_low != null || sig?.warn_high != null || sig?.crit_high != null)
    );
  }

  document.getElementById("sigTestRaw").value = "";
  const outEl = document.getElementById("sigTestOutput");
  if (outEl) {
    outEl.innerText = "";
    outEl.className = "text-[11px] font-mono text-slate-300";
  }

  modal.classList.remove("hidden");
  document.body.classList.add("overflow-hidden");
}

function closeSignalModal() {
  editingSignalRef = null;
  editingSignalVehicleSlug = null;
  document.getElementById("signalModal")?.classList.add("hidden");
  if (!_hasOtherOpenModal()) {
    document.body.classList.remove("overflow-hidden");
  }
}

function _readOptNumInput(id) {
  const raw = document.getElementById(id)?.value;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function _readSignalForm() {
  const key = (editingSignalRef || document.getElementById("sigKey").value).trim().toUpperCase();
  const cmd = (document.getElementById("sigCmd").value.trim() || key).toUpperCase();
  const prefix = document.getElementById("sigPrefix").value.trim().toUpperCase() || null;
  const roundRaw = document.getElementById("sigRound").value.trim();
  const special = document.getElementById("sigSpecial").value || null;
  const name = document.getElementById("sigName").value.trim() || key;
  const minRaw = document.getElementById("sigMin")?.value;
  const maxRaw = document.getElementById("sigMax")?.value;
  return {
    signal_key: key,
    module_code: document.getElementById("sigModule").value.trim().toUpperCase() || "ECM",
    command: cmd,
    response_prefix: prefix,
    name,
    short_name: name.slice(0, 18),
    unit: document.getElementById("sigUnit").value.trim(),
    category: document.getElementById("sigCategory").value,
    min_val: minRaw !== undefined && minRaw !== "" ? Number(minRaw) : 0,
    max_val: maxRaw !== undefined && maxRaw !== "" ? Number(maxRaw) : 100,
    warn_low: _readOptNumInput("sigWarnLow"),
    crit_low: _readOptNumInput("sigCritLow"),
    warn_high: _readOptNumInput("sigWarnHigh"),
    crit_high: _readOptNumInput("sigCritHigh"),
    description: document.getElementById("sigDesc")?.value.trim() || "",
    bix: Number(document.getElementById("sigBix").value || 0),
    bit_len: Number(document.getElementById("sigBitLen").value || 8),
    endian: document.getElementById("sigEndian").value,
    signed: document.getElementById("sigSigned").value === "true",
    mul: Number(document.getElementById("sigMul").value || 1),
    div: Number(document.getElementById("sigDiv").value || 1),
    add_offset: Number(document.getElementById("sigOffset").value || 0),
    round_digits: roundRaw === "" ? null : Number(roundRaw),
    min_bytes: Number(document.getElementById("sigMinBytes").value || 1),
    special_decoder: special,
    validation_status: document.getElementById("sigValidation").value,
    access_mode: "read_only",
    source: "user",
  };
}

function refreshSignalDependentsUI() {
  refreshAfterProfileMutation(false);
  renderCustomViewTabs();
  renderActiveCustomView();
}

async function testSignalDecode() {
  const sigDef = _readSignalForm();
  const rawText = document.getElementById("sigTestRaw").value.trim();
  const outEl = document.getElementById("sigTestOutput");
  if (!rawText) {
    outEl.innerText = "Ingrese una trama cruda de prueba (ej: 7E8 04 62 12 34 00 7C).";
    return;
  }

  if (OBDCore.ProfileStore.backendAvailable) {
    try {
      const res = await apiFetchJson("/api/signals/test-decode", {
        method: "POST",
        body: JSON.stringify({ signal: sigDef, raw: rawText }),
      });
      if (res.data) {
        if (res.data.ok) {
          outEl.innerText = `OK (Servidor): ${res.data.value} ${res.data.unit || ""} | Bytes: ${(res.data.data_bytes || []).join(" ")}`;
          outEl.className = "text-[11px] font-mono text-emerald-300";
        } else {
          outEl.innerText = `Error: ${res.data.error || "No se pudo decodificar"}`;
          outEl.className = "text-[11px] font-mono text-amber-300";
        }
        return;
      }
    } catch (_) {}
  }

  const { dataBytes, frameOrNrc, parsed } = OBDCore.extractResponsePayload(rawText, sigDef.response_prefix);
  if (!dataBytes.length && frameOrNrc && frameOrNrc.nrc) {
    outEl.innerText = `NRC 0x${frameOrNrc.nrc}: ${frameOrNrc.description}`;
    outEl.className = "text-[11px] font-mono text-amber-300";
    return;
  }
  const bytesToUse = dataBytes.length ? dataBytes : (parsed?.frames?.[0]?.payload || []);
  const val = OBDCore.decodeSignal(sigDef, bytesToUse, rawText);
  if (val !== null && val !== undefined) {
    outEl.innerText = `OK (Local): ${val} ${sigDef.unit || ""} | Bytes: ${bytesToUse.join(" ")}`;
    outEl.className = "text-[11px] font-mono text-emerald-300";
  } else {
    outEl.innerText = "No se pudo extraer o decodificar la señal con esa configuración.";
    outEl.className = "text-[11px] font-mono text-red-300";
  }
}

async function saveSignalFromModal() {
  const sigDef = _readSignalForm();
  if (!sigDef.signal_key) return showConnAlert("El campo signal_key es obligatorio.", "error");
  const slug = editingSignalVehicleSlug || OBDCore.ProfileStore.getActiveVehicleSlug();

  if (editingSignalRef) {
    const existing = _findProfileSignal(editingSignalRef, slug);
    const payload = {
      ...(existing ? {
        enum_map: existing.enum_map ?? null,
        access_mode: existing.access_mode || "read_only",
        source: existing.source || "user",
      } : {}),
      ...sigDef,
    };
    const res = await OBDCore.ProfileStore.updateSignal(slug, editingSignalRef, payload);
    if (!res.ok) {
      return showConnAlert(res.error || "Error actualizando señal.", "error");
    }
    closeSignalModal();
    refreshSignalDependentsUI();
    showConnAlert(`Señal ${sigDef.signal_key} actualizada.`, "success");
    return;
  }

  const res = await OBDCore.ProfileStore.createSignal(slug, sigDef);
  if (!res.ok) {
    return showConnAlert(res.error || "Error guardando señal.", "error");
  }
  closeSignalModal();
  refreshSignalDependentsUI();
  showConnAlert(
    `Señal ${sigDef.signal_key} guardada ${OBDCore.ProfileStore.backendAvailable ? "en SQLite" : "localmente"}.`,
    "success"
  );
}

async function deleteSignalProfile(signalRef) {
  const slug = OBDCore.ProfileStore.getActiveVehicleSlug();
  const sig = _findProfileSignal(signalRef);
  if (!sig) return;
  if (OBDCore.ProfileStore.backendAvailable && sig.inherited_from && sig.inherited_from !== slug) {
    return showConnAlert(
      `La señal '${sig.signal_key}' es heredada de '${sig.inherited_from}'. Cambie a ese perfil para eliminarla.`,
      "info"
    );
  }
  const confirmed = await showAppConfirm(
    `¿Eliminar la señal "${sig.name || sig.signal_key}" (${sig.signal_key}) del perfil activo?`,
    {
      title: "Eliminar Señal",
      confirmLabel: "Eliminar",
      danger: true,
    }
  );
  if (!confirmed) return;

  const res = await OBDCore.ProfileStore.deleteSignal(slug, sig.signal_key || signalRef);
  if (!res.ok) {
    return showConnAlert(res.error || "No se pudo eliminar la señal.", "error");
  }

  const removedKey = sig.signal_key || String(signalRef);
  activeLiveWatchIds = activeLiveWatchIds.filter((id) => id !== removedKey);
  let viewsChanged = false;
  customViews.forEach((v) => {
    const prevLen = (v.widgets || []).length;
    v.widgets = (v.widgets || []).filter((w) => w.sensor_id !== removedKey);
    if (v.widgets.length !== prevLen) viewsChanged = true;
  });
  if (viewsChanged) {
    await saveCustomViews();
  }
  refreshSignalDependentsUI();
  showConnAlert(`Señal ${removedKey} eliminada.`, "success");
}

function openDbcImportModal() {
  const modal = document.getElementById("dbcImportModal");
  if (!modal) return;
  const preview = document.getElementById("dbcPreviewBox");
  if (preview) {
    preview.classList.add("hidden");
    preview.innerHTML = "";
  }
  modal.classList.remove("hidden");
}

function closeDbcImportModal() {
  document.getElementById("dbcImportModal")?.classList.add("hidden");
}

function _triggerTextDownload(filename, content, mimeType = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function exportVehicleDbc() {
  const slug = OBDCore.ProfileStore.getActiveVehicleSlug();
  if (!slug) return showConnAlert("No hay vehículo activo.", "error");
  if (!OBDCore.ProfileStore.backendAvailable) {
    return showConnAlert("Conecta el backend para exportar .DBC.", "warning");
  }
  try {
    const res = await apiFetchJson(`/api/vehicles/${encodeURIComponent(slug)}/export-dbc?format=json`);
    if (!res?.ok || !res.dbc_text) {
      return showConnAlert(res?.error || "No se pudo exportar .DBC.", "error");
    }
    _triggerTextDownload(`${slug}.dbc`, res.dbc_text);
    showConnAlert(`Archivo ${slug}.dbc descargado.`, "success");
  } catch (err) {
    showConnAlert(`Error exportando .DBC: ${err?.message || err}`, "error");
  }
}

async function generateVehicleCodec(language = "python") {
  const slug = OBDCore.ProfileStore.getActiveVehicleSlug();
  if (!slug) return showConnAlert("No hay vehículo activo.", "error");
  if (!OBDCore.ProfileStore.backendAvailable) {
    return showConnAlert("Conecta el backend para generar codecs CAN.", "warning");
  }
  try {
    const res = await apiFetchJson(`/api/vehicles/${encodeURIComponent(slug)}/generate-codec`, {
      method: "POST",
      body: JSON.stringify({ language }),
    });
    if (!res?.ok || !res.code) {
      return showConnAlert(res?.error || "No se pudo generar el codec.", "error");
    }
    const ext = language === "javascript" ? "mjs" : "py";
    _triggerTextDownload(`${slug}_codec.${ext}`, res.code);
    showConnAlert(`Codec ${slug}_codec.${ext} generado.`, "success");
  } catch (err) {
    showConnAlert(`Error generando codec: ${err?.message || err}`, "error");
  }
}

async function loadDbcFileToModal(ev) {
  const file = ev?.target?.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const area = document.getElementById("inpDbcText");
    if (area) area.value = text;
    previewDbcImport();
  } catch (err) {
    showConnAlert(`Error leyendo archivo DBC: ${err?.message || err}`, "error");
  } finally {
    if (ev?.target) ev.target.value = "";
  }
}

function previewDbcImport() {
  const text = document.getElementById("inpDbcText")?.value || "";
  const box = document.getElementById("dbcPreviewBox");
  if (!box) return;
  if (!text.trim()) {
    box.classList.add("hidden");
    return;
  }
  try {
    const parsed = OBDCore.parseDbc(text);
    const sigSample = parsed.signals.slice(0, 8).map((s) =>
      `<div>• <span class="text-sky-300">${escapeHtml(s.signal_key)}</span> <span class="text-slate-400">(${escapeHtml(s.command)}, ${s.endian}, bix=${s.bix}, len=${s.bit_len}, mul=${s.mul})</span> ${escapeHtml(s.unit || "")}</div>`
    ).join("");
    box.innerHTML = `
      <div class="font-bold text-emerald-300">Mensajes CAN: ${parsed.messages_parsed} • Señales detectadas: ${parsed.signals_parsed}</div>
      ${sigSample}
      ${parsed.signals.length > 8 ? `<div class="text-slate-400">...y ${parsed.signals.length - 8} señales más.</div>` : ""}
    `;
    box.classList.remove("hidden");
  } catch (err) {
    box.innerHTML = `<div class="text-red-300">${escapeHtml(err?.message || String(err))}</div>`;
    box.classList.remove("hidden");
  }
}

async function importDbcFromModal() {
  const text = document.getElementById("inpDbcText")?.value || "";
  if (!text.trim()) {
    return showConnAlert("Pega el contenido o carga un archivo .dbc primero.", "warn");
  }
  const slug = OBDCore.ProfileStore.getActiveVehicleSlug();
  const res = await OBDCore.ProfileStore.importDbcSignals(slug, text);
  if (!res?.ok) {
    return showConnAlert(res?.error || "No se pudo importar el DBC.", "error");
  }
  closeDbcImportModal();
  refreshSignalDependentsUI();
  showConnAlert(`Importadas ${res.signals_imported} señales DBC (${res.messages_parsed} mensajes CAN) en ${slug}.`, "success");
}

function renderCategoryPills() {
  const cats = OBDCore.ProfileStore.categories || OBDCore.CATEGORIES;
  const pills = [{ id: "all", name: "Todas", icon: "📋" }, ...cats, { id: "identification", name: "Identificación", icon: "🪪" }];
  document.getElementById("categoryPills").innerHTML = pills.map((c) => `
    <button onclick="setCategoryFilter('${c.id}')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold transition whitespace-nowrap ${activeCategoryFilter === c.id ? "bg-sky-500 text-slate-950" : "bg-slate-900 border border-slate-800 text-slate-300 hover:bg-slate-800"}">
      ${c.icon} ${escapeHtml(c.name)}
    </button>`).join("");
}

function setCategoryFilter(catId) {
  activeCategoryFilter = catId;
  renderCategoryPills();
  renderAllSensors();
}

function getFilteredCatalog() {
  const q = (document.getElementById("sensorSearch")?.value || "").toLowerCase();
  const modF = document.getElementById("sigFilterModule")?.value || "all";
  const protoF = document.getElementById("sigFilterProtocol")?.value || "all";
  const valF = document.getElementById("sigFilterValidation")?.value || "all";
  const sup = new Set(getSupportedIds());

  return getResolvedCatalog().filter((s) => {
    if (!sup.has(s.id)) return false;
    if (activeCategoryFilter !== "all" && s.category !== activeCategoryFilter) return false;
    if (modF !== "all" && (s.module_code || "ECM") !== modF) return false;
    if (protoF !== "all" && (s.protocol || "obd2_j1979") !== protoF) return false;
    if (valF !== "all" && (s.validation_status || "unverified") !== valF) return false;
    if (q && !s.name.toLowerCase().includes(q) && !s.short.toLowerCase().includes(q) && !s.id.toLowerCase().includes(q) && !String(s.pid).toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderAllSensors() {
  const latest = activeTransport?.latest || {};
  const list = getFilteredCatalog();
  document.getElementById("allSensorsGrid").innerHTML = list.length
    ? list.map((s) => {
      const entry = latest[s.id];
      const st = s.validation_status || "verified";
      const stCls = st === "verified" ? "text-emerald-300 bg-emerald-500/15" : st === "captured" ? "text-sky-300 bg-sky-500/15" : "text-amber-300 bg-amber-500/15";
      return `
        <div class="glass-card rounded-xl p-2.5 flex flex-col justify-between gap-1.5 min-w-0">
          <div class="min-w-0">
            <div class="flex items-start justify-between gap-1.5">
              <span class="text-xs font-bold text-white leading-snug min-w-0 break-words">${escapeHtml(s.name)}</span>
              <button onclick="openQuickAdd('${escapeHtml(s.id)}')" class="btn-icon-sm shrink-0 bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30">+ Visor</button>
            </div>
            <div class="flex flex-wrap items-center gap-1 mt-1">
              <span class="chip-meta font-mono bg-slate-800 text-slate-300">${escapeHtml(s.module_code || "ECM")}</span>
              <span class="chip-meta font-mono ${stCls}">${escapeHtml(_validationBadgeLabel(st))}</span>
            </div>
            ${s.description ? `<p class="text-[10px] text-slate-400 mt-1 line-clamp-1 leading-snug">${escapeHtml(s.description)}</p>` : ""}
          </div>
          <div class="pt-1.5 border-t border-slate-800/80 flex items-end justify-between gap-1.5">
            <div class="flex items-baseline gap-1 min-w-0">
              <span id="all_val_${escapeHtml(s.id)}" class="text-xl font-black font-mono text-emerald-400 leading-none">${entry ? escapeHtml(entry.value) : "--"}</span>
              <span class="text-[11px] text-slate-400">${escapeHtml(s.unit || "")}</span>
            </div>
            <span id="all_raw_${escapeHtml(s.id)}" class="text-[10px] font-mono text-slate-400 truncate">${entry?.raw ? "HEX: " + escapeHtml(entry.raw) : "CMD " + escapeHtml(s.pid)}</span>
          </div>
          <div class="pt-1.5 border-t border-slate-800/80 flex flex-wrap items-center justify-end gap-1">
            <button type="button" onclick="openSignalModal('${escapeHtml(s.signal_key || s.id)}')" aria-label="Editar señal ${escapeHtml(s.name)}" title="Editar señal" class="btn-icon-sm bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700">✏️ Editar</button>
            <button type="button" onclick="deleteSignalProfile('${escapeHtml(s.signal_key || s.id)}')" aria-label="Eliminar señal ${escapeHtml(s.name)}" title="Eliminar señal" class="btn-icon-sm bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30">🗑️</button>
          </div>
        </div>`;
    }).join("")
    : `<div class="col-span-full text-xs text-slate-400 p-4 text-center glass-card rounded-xl">No hay señales que coincidan con los filtros seleccionados.</div>`;
}

function updateAllSensorsValues() {
  const latest = activeTransport?.latest || {};
  getFilteredCatalog().forEach((s) => {
    const entry = latest[s.id];
    const valEl = document.getElementById(`all_val_${s.id}`);
    const rawEl = document.getElementById(`all_raw_${s.id}`);
    if (!entry || entry.value === null || entry.value === undefined) {
      if (valEl) valEl.innerText = "--";
      if (rawEl) rawEl.innerText = `CMD ${s.pid}`;
      return;
    }
    if (valEl) valEl.innerText = entry.value;
    if (rawEl && entry.raw) rawEl.innerText = `HEX: ${entry.raw}`;
  });
}

async function scanAllSensors() {
  if (!activeTransport) return showConnAlert("Conecte un adaptador primero.", "error");
  const btn = document.getElementById("btnScanAll");
  btn.innerText = "⏳ Leyendo señales...";
  btn.disabled = true;
  await activeTransport.pollIds(getFilteredCatalog().map((s) => s.id), OBDCore.ProfileStore.getSignals());
  updateMinMaxStats(activeTransport.latest || {});
  if (typeof updateClientRawCount === "function") updateClientRawCount();
  btn.innerText = "⚡ Barrido Completo";
  btn.disabled = false;
  updateAllSensorsValues();
  showConnAlert(`Barrido completado: ${Object.keys(activeTransport.latest).length} señales leídas.`, "success");
}

// =========================================================
// CUSTOM VIEWS + BACKEND SYNC
// =========================================================
async function loadCustomViews() {
  customViews = [];
  const v = OBDCore.ProfileStore.getActiveVehicle();
  const profileViews = v?.configs?.custom_views;
  let loaded = null;
  if (OBDCore.ProfileStore.backendAvailable) {
    try {
      const res = await apiFetchJson("/api/views");
      if (res.ok && Array.isArray(res.data?.views) && res.data.views.length) {
        loaded = res.data.views;
      }
    } catch (_) {}
  }
  if (!loaded) {
    try {
      const saved = JSON.parse(localStorage.getItem("obd2_custom_views") || "null");
      loaded = Array.isArray(profileViews) && profileViews.length
        ? JSON.parse(JSON.stringify(profileViews))
        : (Array.isArray(saved) && saved.length ? saved : JSON.parse(JSON.stringify(DEFAULT_CUSTOM_VIEWS)));
    } catch (_) {
      loaded = JSON.parse(JSON.stringify(DEFAULT_CUSTOM_VIEWS));
    }
  }
  customViews = loaded;
  if (customViews.length && (!activeCustomViewId || !customViews.some((x) => x.id === activeCustomViewId))) {
    activeCustomViewId = customViews[0].id;
  }
  const badgeEl = document.getElementById("viewsCountBadge");
  if (badgeEl) badgeEl.innerText = String(customViews.length);
  renderCustomViewTabs();
}

async function saveCustomViews() {
  localStorage.setItem("obd2_custom_views", JSON.stringify(customViews));
  const badgeEl = document.getElementById("viewsCountBadge");
  if (badgeEl) badgeEl.innerText = String(customViews.length);
  if (OBDCore.ProfileStore.backendAvailable) {
    try {
      await apiFetchJson("/api/views", { method: "POST", body: JSON.stringify({ views: customViews }) });
    } catch (_) {}
  }
}

function exportCustomViews() {
  triggerDownload("obd2_custom_views.json", JSON.stringify(customViews, null, 2), "application/json");
}

function importCustomViews(ev) {
  const file = ev.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(reader.result);
      if (!Array.isArray(parsed)) throw new Error("Formato inválido");
      customViews = parsed;
      activeCustomViewId = customViews[0]?.id || null;
      saveCustomViews();
      renderCustomViewTabs();
      showConnAlert("Visores importados correctamente.", "success");
    } catch (e) {
      showConnAlert("Archivo JSON inválido: " + e.message, "error");
    }
  };
  reader.readAsText(file);
}

function renderCustomViewTabs() {
  document.getElementById("customViewTabs").innerHTML = customViews.map((v) => `
    <button onclick="selectCustomView('${escapeHtml(v.id)}')" class="px-2.5 py-1.5 rounded-lg text-[11px] font-bold transition flex items-center gap-1 whitespace-nowrap ${v.id === activeCustomViewId ? "bg-emerald-500 text-slate-950 shadow" : "bg-slate-900 border border-slate-800 text-slate-300 hover:bg-slate-800"}">
      <span>${escapeHtml(v.icon || "🎛️")}</span>
      <span>${escapeHtml(v.name)}</span>
      <span class="opacity-70 font-mono text-[10px]">(${v.widgets.length})</span>
    </button>`).join("");
  if (activeTab === "explore" && activeSubTabs.explore === "views") renderActiveCustomView();
}

function selectCustomView(id) {
  activeCustomViewId = id;
  renderCustomViewTabs();
}

function renderActiveCustomView() {
  const view = customViews.find((v) => v.id === activeCustomViewId);
  const header = document.getElementById("activeCustomViewHeader");
  const container = document.getElementById("customViewWidgets");

  if (!view) {
    header.classList.add("hidden");
    container.innerHTML = `<div class="col-span-full text-center text-xs text-slate-400 p-5 glass-card rounded-xl">No hay visores personalizados. Presione "+ Nuevo Visor" para crear uno.</div>`;
    return;
  }

  header.classList.remove("hidden");
  document.getElementById("cvTitle").innerText = `${view.icon || ""} ${view.name}`;
  document.getElementById("cvDesc").innerText = view.description || "";

  container.innerHTML = view.widgets.map((w, idx) => {
    const meta = getSignalMeta(w.sensor_id);
    if (w.type === "chart") {
      return `
        <div class="glass-card rounded-xl p-2.5 sm:p-3 md:col-span-2 flex flex-col justify-between min-w-0">
          <div class="flex justify-between items-center gap-2 mb-1.5">
            <div class="min-w-0 truncate"><span class="text-xs font-bold text-white">${escapeHtml(meta.name)}</span><span class="text-[10px] font-mono text-slate-400 ml-1.5">${escapeHtml(meta.pid)}</span></div>
            <div class="flex items-baseline gap-1 shrink-0"><span id="cv_val_${idx}" class="text-xl font-black font-mono text-sky-400 leading-none">--</span><span class="text-[11px] text-slate-400">${escapeHtml(meta.unit)}</span></div>
          </div>
          <div class="h-32 w-full bg-slate-950/70 rounded-lg p-1 border border-slate-800"><canvas id="cv_canvas_${idx}" class="w-full h-full"></canvas></div>
        </div>`;
    }
    if (w.type === "gauge") {
      return `
        <div class="glass-card rounded-xl p-2.5 sm:p-3 flex flex-col justify-between min-w-0">
          <div class="flex justify-between items-start gap-1.5"><span class="text-xs font-bold text-slate-200 leading-snug min-w-0 break-words">${escapeHtml(meta.name)}</span><span class="chip-meta font-mono bg-slate-900 border border-slate-800 text-slate-400 shrink-0">${escapeHtml(meta.pid)}</span></div>
          <div class="my-2 flex items-baseline gap-1"><span id="cv_val_${idx}" class="text-2xl font-black font-mono text-sky-400 leading-none">--</span><span class="text-xs text-slate-400">${escapeHtml(meta.unit)}</span></div>
          <div>
            <div class="w-full h-2 bg-slate-800 rounded-full overflow-hidden"><div id="cv_bar_${idx}" class="h-full bg-emerald-400 transition-all duration-300" style="width: 0%"></div></div>
            <div class="flex justify-between text-[10px] font-mono text-slate-400 mt-1"><span>${meta.min ?? 0}</span><span>${meta.max ?? 100} ${escapeHtml(meta.unit)}</span></div>
          </div>
        </div>`;
    }
    return `
      <div class="glass-card rounded-xl p-2.5 sm:p-3 flex flex-col justify-between min-w-0">
        <div class="flex justify-between items-start gap-1.5"><span class="text-xs font-bold text-slate-200 leading-snug min-w-0 break-words">${escapeHtml(meta.name)}</span><span class="chip-meta font-mono bg-slate-900 border border-slate-800 text-slate-400 shrink-0">${escapeHtml(meta.pid)}</span></div>
        <div class="mt-2 flex items-baseline gap-1"><span id="cv_val_${idx}" class="text-2xl font-black font-mono text-sky-400 leading-none">--</span><span class="text-xs text-slate-400">${escapeHtml(meta.unit)}</span></div>
      </div>`;
  }).join("");

  view.widgets.forEach((w, idx) => {
    if (w.type === "chart") {
      const canvas = document.getElementById(`cv_canvas_${idx}`);
      registerChartCanvas(canvas, () => {
        drawMultiSeriesChart(canvas, activeTransport?.history || {}, [{ id: w.sensor_id, color: "#38bdf8" }]);
      });
    }
  });

  updateCustomViewValues();
}

function updateCustomViewValues() {
  const view = customViews.find((v) => v.id === activeCustomViewId);
  if (!view) return;
  const latest = activeTransport?.latest || {};
  const history = activeTransport?.history || {};

  view.widgets.forEach((w, idx) => {
    const meta = getSignalMeta(w.sensor_id);
    const entry = latest[w.sensor_id];
    const valEl = document.getElementById(`cv_val_${idx}`);
    const sizeCls = w.type === "chart" ? "text-xl leading-none" : "text-2xl leading-none";
    if (valEl && entry) {
      valEl.innerText = entry.value;
      const st = evaluateAlert(meta, entry.value);
      const colorCls = st === "crit" ? "text-red-400" : st === "warn" ? "text-amber-300" : "text-sky-400";
      valEl.className = `${sizeCls} font-black font-mono ${colorCls}`;
    } else if (valEl) {
      valEl.className = `${sizeCls} font-black font-mono text-sky-400`;
    }
    if (w.type === "gauge" && entry && meta) {
      const bar = document.getElementById(`cv_bar_${idx}`);
      if (bar) {
        const min = meta.min ?? 0;
        const max = meta.max ?? 100;
        const span = max - min;
        const pct = span !== 0 ? ((entry.value - min) / span) * 100 : 0;
        bar.style.width = `${Math.min(100, Math.max(0, pct))}%`;
      }
    }
    if (w.type === "chart") {
      drawMultiSeriesChart(document.getElementById(`cv_canvas_${idx}`), history, [{ id: w.sensor_id, color: "#38bdf8" }]);
    }
  });
}

// =========================================================
// CUSTOM VIEW BUILDER & QUICK ADD MODALS
// =========================================================
function openViewBuilder(viewToEdit) {
  editingViewId = viewToEdit ? viewToEdit.id : null;
  builderSelections = {};
  if (viewToEdit) {
    document.getElementById("builderModalTitle").innerText = "Editar Visor Personalizado";
    document.getElementById("vbName").value = viewToEdit.name;
    document.getElementById("vbDesc").value = viewToEdit.description || "";
    document.getElementById("vbIcon").value = viewToEdit.icon || "🌡️";
    viewToEdit.widgets.forEach((w) => (builderSelections[w.sensor_id] = w.type));
  } else {
    document.getElementById("builderModalTitle").innerText = "Nuevo Visor Personalizado";
    document.getElementById("vbName").value = "";
    document.getElementById("vbDesc").value = "";
  }
  document.getElementById("vbFilter").value = "";
  renderBuilderSensorList();
  document.getElementById("builderModal").classList.remove("hidden");
  document.body.classList.add("overflow-hidden");
}

function editActiveCustomView() {
  const v = customViews.find((x) => x.id === activeCustomViewId);
  if (v) openViewBuilder(v);
}

function closeViewBuilder() {
  document.getElementById("builderModal")?.classList.add("hidden");
  if (!_hasOtherOpenModal()) {
    document.body.classList.remove("overflow-hidden");
  }
}

function renderBuilderSensorList() {
  const q = (document.getElementById("vbFilter").value || "").toLowerCase();
  const sup = new Set(getSupportedIds());
  const list = getResolvedCatalog().filter((s) => sup.has(s.id) && (!q || s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)));
  document.getElementById("vbSensorList").innerHTML = list.map((s) => {
    const selected = !!builderSelections[s.id];
    const wType = builderSelections[s.id] || "gauge";
    return `
      <div class="row-compact ${selected ? "is-active" : ""}">
        <label class="flex items-center gap-2 cursor-pointer flex-1 min-w-0">
          <input type="checkbox" ${selected ? "checked" : ""} onchange="toggleBuilderSensor('${escapeHtml(s.id)}', this.checked)" class="accent-sky-400 w-4 h-4 shrink-0" />
          <div class="min-w-0">
            <div class="text-[11px] text-white font-semibold truncate">${escapeHtml(s.name)} <span class="text-slate-500 font-mono">(${escapeHtml(s.unit || "")})</span></div>
            <div class="text-[10px] text-slate-400 font-mono truncate">${escapeHtml(s.category || "")} • CMD ${escapeHtml(s.pid)}</div>
          </div>
        </label>
        <select onchange="changeBuilderWidgetType('${escapeHtml(s.id)}', this.value)" class="shrink-0 px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 text-[11px]" ${selected ? "" : "disabled"}>
          <option value="gauge" ${wType === "gauge" ? "selected" : ""}>Barra / Medidor</option>
          <option value="chart" ${wType === "chart" ? "selected" : ""}>Gráfica en vivo</option>
          <option value="card" ${wType === "card" ? "selected" : ""}>Tarjeta</option>
        </select>
      </div>`;
  }).join("");
}

function toggleBuilderSensor(id, checked) {
  if (checked) builderSelections[id] = builderSelections[id] || "gauge";
  else delete builderSelections[id];
  renderBuilderSensorList();
}

function changeBuilderWidgetType(id, type) {
  if (builderSelections[id]) builderSelections[id] = type;
}

async function saveViewFromBuilder() {
  const name = document.getElementById("vbName").value.trim();
  if (!name) return showAppAlert("Ingrese un nombre para el visor.", { title: "Dato requerido" });
  const widgets = Object.entries(builderSelections).map(([sensor_id, type]) => ({ sensor_id, type }));
  if (!widgets.length) return showAppAlert("Seleccione al menos una señal.", { title: "Dato requerido" });

  const viewObj = {
    id: editingViewId || "cv_" + Date.now(),
    name,
    icon: document.getElementById("vbIcon").value,
    description: document.getElementById("vbDesc").value.trim(),
    widgets,
  };
  if (editingViewId) customViews = customViews.map((v) => (v.id === editingViewId ? viewObj : v));
  else customViews.push(viewObj);

  saveCustomViews();
  activeCustomViewId = viewObj.id;
  closeViewBuilder();
  renderCustomViewTabs();
}

async function deleteActiveCustomView() {
  const ok = await showAppConfirm("¿Eliminar este visor personalizado?", {
    title: "Eliminar visor",
    confirmLabel: "Eliminar",
    danger: true,
  });
  if (!ok) return;
  customViews = customViews.filter((v) => v.id !== activeCustomViewId);
  activeCustomViewId = customViews.length ? customViews[0].id : null;
  saveCustomViews();
  renderCustomViewTabs();
}

function openQuickAdd(sensorId) {
  quickAddTargetSensor = sensorId;
  const s = getSignalMeta(sensorId);
  document.getElementById("quickAddSensorName").innerText = `${s.name} (${s.pid})`;
  const sel = document.getElementById("quickAddViewSelect");
  sel.innerHTML = customViews.length
    ? customViews.map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.icon || "")} ${escapeHtml(v.name)}</option>`).join("")
    : `<option value="__new__">+ Crear visor nuevo</option>`;
  document.getElementById("quickAddModal").classList.remove("hidden");
  document.body.classList.add("overflow-hidden");
}

function closeQuickAddModal() {
  document.getElementById("quickAddModal")?.classList.add("hidden");
  if (!_hasOtherOpenModal()) {
    document.body.classList.remove("overflow-hidden");
  }
}

function confirmQuickAdd() {
  const targetId = document.getElementById("quickAddViewSelect").value;
  const wType = document.getElementById("quickAddWidgetType").value;
  if (targetId === "__new__") {
    customViews.push({
      id: "cv_" + Date.now(),
      name: "Mi Visor",
      icon: "🎛️",
      description: "Visor creado desde catálogo",
      widgets: [{ sensor_id: quickAddTargetSensor, type: wType }],
    });
  } else {
    const v = customViews.find((x) => x.id === targetId);
    if (v && !v.widgets.some((w) => w.sensor_id === quickAddTargetSensor)) {
      v.widgets.push({ sensor_id: quickAddTargetSensor, type: wType });
    }
  }
  saveCustomViews();
  renderCustomViewTabs();
  closeQuickAddModal();
  showConnAlert("Señal agregada al visor personalizado.", "success");
}
