/**
 * OBD2 Studio — Live Monitor (DTCs, Freeze Frame, Thermal, Intake & Unified DPF)
 */

let emptySkeletonsExpanded = false;
let monitorFilterModule = "all";
let monitorFilterQuery = "";
let monitorFilterOnlyData = false;
const THERMAL_MINI_IDS = ["0167", "015C", "016B", "010F", "0177", "0146"];

function getMonitorViewMode() {
  return AppSettings.get("monitorViewMode") === "cards" ? "cards" : "list";
}

function setMonitorViewMode(mode) {
  const next = mode === "cards" ? "cards" : "list";
  AppSettings.set("monitorViewMode", next);
  updatePostAssemblyUI();
}

function syncMonitorSectionCollapseUI() {
  const thermalExpanded = Boolean(AppSettings.get("monitorThermalExpanded"));
  const thermalBody = document.getElementById("thermalControlBody");
  const thermalBtn = document.getElementById("btnToggleThermalSection");
  if (thermalBody) thermalBody.classList.toggle("hidden", !thermalExpanded);
  if (thermalBtn) {
    thermalBtn.setAttribute("aria-expanded", String(thermalExpanded));
    thermalBtn.innerText = thermalExpanded ? "Ocultar ▴" : "Mostrar ▾";
  }

  const dpfExpanded = Boolean(AppSettings.get("monitorDpfExpanded"));
  const dpfBody = document.getElementById("dpfMonitorBody");
  const dpfBtn = document.getElementById("btnToggleDpfSection");
  if (dpfBody) dpfBody.classList.toggle("hidden", !dpfExpanded);
  if (dpfBtn) {
    dpfBtn.setAttribute("aria-expanded", String(dpfExpanded));
    dpfBtn.innerText = dpfExpanded ? "Ocultar ▴" : "Mostrar ▾";
  }
}

function toggleMonitorSection(section) {
  if (section === "thermal") {
    const next = !AppSettings.get("monitorThermalExpanded");
    AppSettings.set("monitorThermalExpanded", next);
    if (next && typeof drawThermalChart === "function") drawThermalChart();
    return;
  }
  if (section === "dpf") {
    AppSettings.set("monitorDpfExpanded", !AppSettings.get("monitorDpfExpanded"));
  }
}

function toggleEmptySkeletons(forceState = null) {
  emptySkeletonsExpanded = forceState !== null ? Boolean(forceState) : !emptySkeletonsExpanded;
  syncDisconnectedHero();
}

function syncDisconnectedHero() {
  const isDisconnected = transportType === "disconnected";
  const hero = document.getElementById("disconnectedHero");
  const toggleBtn = document.getElementById("btnToggleEmptySkeletons");
  const emptyNote = document.getElementById("intakeLevelsEmptyNote");
  const wrap = document.getElementById("intakeLevelsCollapseWrap");

  if (hero) hero.classList.toggle("hidden", !isDisconnected);

  if (isDisconnected) {
    const count = activeLiveWatchIds.length;
    if (toggleBtn) {
      toggleBtn.classList.remove("hidden");
      toggleBtn.setAttribute("aria-expanded", String(emptySkeletonsExpanded));
      toggleBtn.innerText = emptySkeletonsExpanded
        ? "Ocultar sensores en espera ▴"
        : `Ver sensores en espera (${count}) ▾`;
    }
    if (emptyNote) emptyNote.classList.toggle("hidden", emptySkeletonsExpanded);
    if (wrap) wrap.classList.toggle("hidden", !emptySkeletonsExpanded);
  } else {
    toggleBtn?.classList.add("hidden");
    emptyNote?.classList.add("hidden");
    wrap?.classList.remove("hidden");
  }
}

async function scanDTCs() {
  const container = document.getElementById("dtcContainer");
  if (!activeTransport) {
    container.innerHTML = `<div class="text-xs text-amber-300 p-4 text-center bg-amber-950/20 border border-amber-500/30 rounded-xl">Conecte primero por Bluetooth, USB Serial, Wi-Fi o Modo Demo.</div>`;
    return;
  }
  container.innerHTML = `<div class="text-xs text-sky-300 p-4 text-center">Consultando ECU (Modos 0101, 03, 07, 0A y Freeze Frame 02)...</div>`;
  const span = typeof OBDAppLogger !== "undefined" ? OBDAppLogger.span("live_monitor", "scan_dtcs", "Scanning OBD-II DTCs") : null;
  let res;
  try {
    res = await activeTransport.readDTCs();
  } catch (err) {
    span?.fail(err);
    throw err;
  }
  lastDtcResult = res;
  if (!res.ok) {
    span?.fail(res.error || "Failed scanning DTCs");
    container.innerHTML = `<div class="text-xs text-red-300 bg-red-950/40 border border-red-500/30 rounded-xl p-4">${escapeHtml(res.error)}</div>`;
    return;
  }
  span?.end("DTC scan complete", {
    mil_on: Boolean(res.mil_on),
    confirmed_count: res.confirmed?.length || 0,
    pending_count: res.pending?.length || 0,
    permanent_count: res.permanent?.length || 0,
    has_freeze_frame: Boolean(res.freeze_frame),
  });

  const totalDtcs = (res.confirmed?.length || 0) + (res.pending?.length || 0) + (res.permanent?.length || 0);
  if (totalDtcs > 0 && AppSettings.get("audioEnabled") && AppSettings.get("alertOnDtc")) {
    playBeep(980, 0.18);
    lastBeepTs = Date.now();
  }

  const milBadge = res.mil_on
    ? `<span class="px-2.5 py-1 rounded-lg bg-red-500/20 border border-red-500/40 text-red-300 font-bold text-xs">⚠️ Testigo MIL: ENCENDIDO</span>`
    : `<span class="px-2.5 py-1 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-bold text-xs">✅ Testigo MIL: APAGADO</span>`;

  const renderList = (title, items, badgeClass) => {
    if (!items || !items.length) {
      return `
        <div class="bg-slate-950/60 border border-slate-800 rounded-xl p-3">
          <div class="text-xs font-bold text-slate-300 mb-1">${title}</div>
          <div class="text-xs text-emerald-400">Sin códigos detectados</div>
        </div>`;
    }
    return `
      <div class="bg-slate-950/60 border border-red-500/30 rounded-xl p-3 space-y-2">
        <div class="text-xs font-bold text-red-300">${title} (${items.length})</div>
        ${items.map((c) => `
          <div class="p-2 rounded-lg bg-slate-900 border border-slate-800">
            <span class="px-1.5 py-0.5 rounded text-xs font-mono font-black ${badgeClass}">${escapeHtml(c.code)}</span>
            <p class="text-xs text-slate-300 mt-1">${escapeHtml(c.description)}</p>
          </div>`).join("")}
      </div>`;
  };

  let monitorsHtml = "";
  if (res.monitors && Object.keys(res.monitors).length) {
    const monLabels = res.readiness?.since_clear?.monitors || {};
    monitorsHtml = `
      <div class="mt-3 flex flex-wrap gap-2">
        ${Object.entries(res.monitors).map(([k, v]) => `
          <span class="px-2.5 py-1 rounded-lg text-[11px] font-mono border ${v === "OK" ? "bg-emerald-950/40 border-emerald-500/30 text-emerald-300" : "bg-amber-950/40 border-amber-500/30 text-amber-300"}">
            ${escapeHtml(monLabels[k]?.label || k.toUpperCase())}: ${escapeHtml(v)}
          </span>`).join("")}
      </div>`;
  }

  let ffHtml = "";
  if (res.freeze_frame) {
    const ff = res.freeze_frame;
    const items = (ff.items && ff.items.length)
      ? ff.items
      : Object.entries(ff.params || {}).map(([k, v]) => ({
          pid: "", name: k, short: k, value: parseFloat(v) || 0, unit: (v.match(/[^\d.-]+/) || [""])[0].trim(), formatted: v,
        }));
    const isConnected = activeTransport && activeTransport.mode !== "disconnected";

    ffHtml = `
      <div class="mt-4 bg-slate-900/95 border border-amber-500/40 rounded-2xl p-4 shadow-xl">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-800">
          <div>
            <div class="flex items-center gap-2">
              <span class="text-sm sm:text-base font-black text-amber-300">📦 Freeze Frame vs En Vivo</span>
              <span class="px-2 py-0.5 rounded font-mono font-black text-xs bg-amber-500/20 text-amber-300 border border-amber-500/40">${escapeHtml(ff.dtc)}</span>
            </div>
            <p class="text-xs text-slate-400 mt-0.5">${escapeHtml(ff.description || "Instantánea registrada por la ECU")}</p>
          </div>
          <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-950 border border-slate-800 text-[11px] font-mono text-slate-300">
            <span class="w-2 h-2 rounded-full ${isConnected ? "bg-emerald-400 animate-pulse" : "bg-slate-500"}"></span>
            ${isConnected ? "Telemetría en vivo activa" : "Conecte para comparar en vivo"}
          </span>
        </div>
        <div class="mt-3 overflow-x-auto">
          <table class="w-full text-left text-xs border-collapse">
            <thead>
              <tr class="text-[11px] text-slate-400 border-b border-slate-800">
                <th class="py-2 px-2.5 font-medium">Sensor / Parámetro</th>
                <th class="py-2 px-2.5 text-amber-300 font-bold">📸 Instantánea ECU</th>
                <th class="py-2 px-2.5 text-sky-300 font-bold">📡 En vivo</th>
                <th class="py-2 px-2.5 text-right font-medium">Variación (Δ)</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-800/60 font-mono">
              ${items.map((it) => {
                const live = activeTransport?.latest?.[it.pid];
                const liveVal = live && typeof live.value === "number" ? live.value : null;
                const hasDiff = liveVal !== null && typeof it.value === "number";
                const diff = hasDiff ? Math.round((liveVal - it.value) * 10) / 10 : null;
                const diffStr = diff !== null ? (diff > 0 ? `+${diff}` : `${diff}`) : "--";
                const pct = hasDiff && it.value !== 0 ? Math.round((diff / Math.abs(it.value)) * 100) : null;
                const pctStr = pct !== null ? (pct > 0 ? `+${pct}%` : `${pct}%`) : "";
                const deltaLabel = diff !== null ? `${diffStr} ${it.unit} ${pctStr ? `(${pctStr})` : ""}` : "--";
                const diffColor = diff === null ? "text-slate-500" : Math.abs(diff) < 0.05 ? "text-slate-400" : diff > 0 ? "text-amber-400" : "text-sky-400";
                return `
                  <tr class="hover:bg-slate-800/30 transition">
                    <td class="py-2.5 px-2.5"><div class="font-sans font-bold text-slate-200 text-xs">${escapeHtml(it.name || it.short)}</div><div class="text-[10px] text-slate-500">${it.pid ? `PID: ${escapeHtml(it.pid)}` : escapeHtml(it.short)}</div></td>
                    <td class="py-2.5 px-2.5 font-bold text-amber-200 bg-amber-950/20 rounded">${escapeHtml(it.formatted || `${it.value} ${it.unit}`)}</td>
                    <td class="py-2.5 px-2.5 font-bold text-sky-200"><span id="ffLive_${escapeHtml(it.pid)}">${liveVal !== null ? `${liveVal} ${escapeHtml(it.unit)}` : "--"}</span></td>
                    <td class="py-2.5 px-2.5 text-right"><span id="ffDelta_${escapeHtml(it.pid)}" class="px-2 py-0.5 rounded text-[11px] font-bold ${diffColor} bg-slate-950 border border-slate-800">${escapeHtml(deltaLabel)}</span></td>
                  </tr>`;
              }).join("")}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  container.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
      ${milBadge}
      ${res.note ? `<span class="text-xs text-sky-300">${escapeHtml(res.note)}</span>` : ""}
    </div>
    <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
      ${renderList("Confirmados (Modo 03)", res.confirmed, "bg-red-500/20 text-red-300")}
      ${renderList("Pendientes (Modo 07)", res.pending, "bg-amber-500/20 text-amber-300")}
      ${renderList("Permanentes (Modo 0A)", res.permanent, "bg-purple-500/20 text-purple-300")}
    </div>
    ${monitorsHtml}
    ${ffHtml}
  `;
}

async function clearDTCs(force = false) {
  if (!activeTransport) return showConnAlert("Conecte un adaptador primero.", "error");
  if (transportType !== "replay" && !force) {
    const confirmed = await showAppConfirm(
      "Borrado OBD-II de DTCs (Modo 04)\n\n" +
      "PRECONDICIÓN KOEO OBLIGATORIA:\n" +
      "• Llave en contacto (ON) con motor APAGADO (0 RPM).\n" +
      "• Se verificará RPM (010C) antes de enviar Modo 04.\n\n" +
      "¿Desea continuar?",
      { title: "Borrar DTCs (Modo 04)", confirmLabel: "Continuar", danger: true }
    );
    if (!confirmed) return;
  }

  let res = await activeTransport.clearDTCs(force);
  if (typeof updateClientRawCount === "function") updateClientRawCount();

  if (res && res.koeo_warning && !force) {
    const forceConfirm = await showAppConfirm(
      `GUARDIA KOEO ACTIVA: ${res.error}\n\n` +
      "Recomendado: apagar el motor, dejar en contacto ON y reintentar.\n" +
      "¿Desea FORZAR el envío de Modo 04 de todas formas?",
      { title: "Advertencia KOEO", confirmLabel: "Forzar envío", danger: true }
    );
    if (!forceConfirm) {
      return showConnAlert(res.error, "error");
    }
    res = await activeTransport.clearDTCs(true);
    if (typeof updateClientRawCount === "function") updateClientRawCount();
  }

  if (res && res.ok) {
    if (typeof OBDAppLogger !== "undefined") {
      OBDAppLogger.info("live_monitor", "clear_dtcs", "OBD-II DTC memory cleared", { force: Boolean(force) });
    }
    showConnAlert(res.message, "success");
    await scanDTCs();
  } else {
    if (typeof OBDAppLogger !== "undefined") {
      OBDAppLogger.warn("live_monitor", "clear_dtcs_failed", res?.error || "Failed clearing DTCs", { force: Boolean(force) });
    }
    showConnAlert(res?.error || "Error al borrar códigos.", "error");
  }
}

function _getMonitorBaseWatchIds(mode) {
  const uniqueWatch = [];
  const seen = new Set();
  for (const id of activeLiveWatchIds) {
    if (!seen.has(id)) {
      seen.add(id);
      uniqueWatch.push(id);
    }
  }
  if (mode === "list") return uniqueWatch;
  const excluded = new Set(["0105", ...THERMAL_MINI_IDS]);
  return uniqueWatch.filter((id) => !excluded.has(id));
}

function _syncMonitorFilterOptions(ids) {
  const sel = document.getElementById("monitorFilterModule");
  if (!sel) return;
  const mods = [];
  const seen = new Set();
  for (const id of ids) {
    const mod = getSignalMeta(id).module_code || "ECM";
    if (!seen.has(mod)) {
      seen.add(mod);
      mods.push(mod);
    }
  }
  if (monitorFilterModule !== "all" && !seen.has(monitorFilterModule)) {
    monitorFilterModule = "all";
  }
  sel.innerHTML = `<option value="all">Todos los módulos (${mods.length})</option>` +
    mods.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join("");
  sel.value = monitorFilterModule;
}

function _matchesMonitorTextAndModule(meta) {
  const mod = meta.module_code || "ECM";
  if (monitorFilterModule !== "all" && mod !== monitorFilterModule) return false;
  if (!monitorFilterQuery) return true;
  const q = monitorFilterQuery;
  return (
    String(meta.short || "").toLowerCase().includes(q) ||
    String(meta.name || "").toLowerCase().includes(q) ||
    String(meta.pid || "").toLowerCase().includes(q) ||
    String(meta.id || "").toLowerCase().includes(q) ||
    String(meta.unit || "").toLowerCase().includes(q) ||
    String(mod).toLowerCase().includes(q)
  );
}

function _syncMonitorViewToggleUI(mode) {
  const btnList = document.getElementById("btnMonitorViewList");
  const btnCards = document.getElementById("btnMonitorViewCards");
  const listWrap = document.getElementById("intakeLevelsListWrap");
  const gridEl = document.getElementById("intakeLevelsGrid");

  const activeCls = "px-2.5 py-1 rounded-lg text-xs font-bold bg-sky-500 text-slate-950 transition";
  const idleCls = "px-2.5 py-1 rounded-lg text-xs font-semibold text-slate-300 hover:text-white transition";
  if (btnList) btnList.className = mode === "list" ? activeCls : idleCls;
  if (btnCards) btnCards.className = mode === "cards" ? activeCls : idleCls;
  if (listWrap) listWrap.classList.toggle("hidden", mode !== "list");
  if (gridEl) gridEl.classList.toggle("hidden", mode !== "cards");
}

function onMonitorFilterChange() {
  const modEl = document.getElementById("monitorFilterModule");
  const searchEl = document.getElementById("monitorFilterSearch");
  const onlyEl = document.getElementById("monitorFilterOnlyData");
  monitorFilterModule = modEl ? (modEl.value || "all") : "all";
  monitorFilterQuery = searchEl ? String(searchEl.value || "").trim().toLowerCase() : "";
  monitorFilterOnlyData = Boolean(onlyEl?.checked);
  renderPostAssemblySkeleton();
  updatePostAssemblyUI();
}

function renderPostAssemblySkeleton() {
  const thermalGrid = document.getElementById("thermalMiniGrid");
  if (thermalGrid) {
    thermalGrid.innerHTML = THERMAL_MINI_IDS.map((id) => {
      const s = getSignalMeta(id);
      return `
        <div id="pa_card_${id}" class="bg-slate-950/70 border border-slate-800 rounded-xl p-3 min-w-0">
          <div class="text-[11px] text-slate-300 truncate" title="${escapeHtml(s.name)}">${escapeHtml(s.short)}</div>
          <div class="mt-1 flex items-baseline gap-1 min-w-0">
            <span id="pa_val_${id}" class="text-xl font-black font-mono tabular-nums text-white">--</span>
            <span class="text-xs text-slate-400 shrink-0">${escapeHtml(s.unit)}</span>
          </div>
          <div id="mm_${id}" class="text-[11px] font-mono text-slate-400 mt-0.5 truncate">-- / --</div>
        </div>`;
    }).join("");
  }

  const mode = getMonitorViewMode();
  _syncMonitorViewToggleUI(mode);
  syncMonitorSectionCollapseUI();

  const baseIds = _getMonitorBaseWatchIds(mode);
  _syncMonitorFilterOptions(baseIds);
  const filteredIds = baseIds.filter((id) => _matchesMonitorTextAndModule(getSignalMeta(id)));

  const tbody = document.getElementById("intakeLevelsTableBody");
  if (tbody) {
    tbody.innerHTML = filteredIds.length
      ? filteredIds.map((id) => {
        const s = getSignalMeta(id);
        const mod = s.module_code || "ECM";
        return `
          <tr id="ml_row_${id}" class="hover:bg-slate-900/50 transition-colors">
            <td class="hidden sm:table-cell py-1.5 px-2.5">
              <span class="px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold bg-slate-800 text-slate-300">${escapeHtml(mod)}</span>
            </td>
            <td class="py-1.5 px-2.5 min-w-0">
              <div class="font-semibold text-slate-100 truncate" title="${escapeHtml(s.description || s.name)}">${escapeHtml(s.short)}</div>
              <div class="sm:hidden text-[10px] font-mono text-slate-400">${escapeHtml(mod)} · ${escapeHtml(s.pid)}</div>
            </td>
            <td class="hidden sm:table-cell py-1.5 px-2.5 font-mono text-[11px] text-slate-400">${escapeHtml(s.pid)}</td>
            <td class="py-1.5 px-2.5 text-right whitespace-nowrap">
              <span id="ml_val_${id}" class="text-sm sm:text-base font-black font-mono tabular-nums text-white">--</span>
              <span class="text-[11px] text-slate-400 ml-0.5">${escapeHtml(s.unit)}</span>
            </td>
            <td id="ml_mm_${id}" class="py-1.5 px-2.5 text-right font-mono text-[11px] text-slate-400 whitespace-nowrap">-- / --</td>
          </tr>`;
      }).join("")
      : `<tr><td colspan="5" class="py-4 px-3 text-center text-xs text-slate-400">Ningún sensor coincide con el filtro actual.</td></tr>`;
  }

  const intakeGrid = document.getElementById("intakeLevelsGrid");
  if (intakeGrid) {
    intakeGrid.innerHTML = filteredIds.length
      ? filteredIds.map((id) => {
        const s = getSignalMeta(id);
        const mod = s.module_code || "ECM";
        return `
          <div id="pa_card_${id}" class="bg-slate-950/70 border border-slate-800 rounded-xl p-3 min-w-0 flex flex-col justify-between transition-colors">
            <div class="flex justify-between items-center gap-1.5 min-w-0">
              <span class="text-[11px] text-slate-300 font-medium truncate" title="${escapeHtml(s.description || s.name)}">${escapeHtml(s.short)}</span>
              <span class="px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold bg-slate-800 text-slate-300 shrink-0">${escapeHtml(mod)}</span>
            </div>
            <div class="mt-1.5 flex items-baseline gap-1 min-w-0">
              <span id="pa_val_${id}" class="text-xl font-black font-mono tabular-nums text-white">--</span>
              <span class="text-xs text-slate-400 shrink-0">${escapeHtml(s.unit)}</span>
            </div>
            <div class="mt-1 flex items-center justify-between gap-1.5 text-[10px] font-mono text-slate-400 min-w-0">
              <span id="mm_${id}" class="truncate">Mín -- / Máx --</span>
              <span class="shrink-0 text-slate-500">${escapeHtml(s.pid)}</span>
            </div>
          </div>`;
      }).join("")
      : `<div class="col-span-full text-center text-xs text-slate-400 p-4 bg-slate-950/60 border border-slate-800 rounded-xl">Ningún sensor coincide con el filtro actual.</div>`;
  }

  const countEl = document.getElementById("monitorVisibleCount");
  if (countEl) countEl.innerText = `${filteredIds.length} / ${baseIds.length}`;

  syncDisconnectedHero();
  if (AppSettings.get("monitorThermalExpanded")) drawThermalChart();
}

function _statusTextClass(status) {
  if (status === "crit") return "text-red-400";
  if (status === "warn") return "text-amber-300";
  return "text-white";
}

function updatePostAssemblyUI() {
  const latest = activeTransport?.latest || {};
  const history = activeTransport?.history || {};

  const ect = latest["0105"];
  if (ect) {
    const v = ect.value;
    const val0105 = document.getElementById("val_0105");
    if (val0105) val0105.innerText = v;
    const mm = sessionMinMax["0105"];
    const mm0105 = document.getElementById("mm_0105");
    if (mm && mm0105) mm0105.innerText = `Mín ${mm.min}° / Máx ${mm.max}°`;

    const bar = document.getElementById("coolantBar");
    const tag = document.getElementById("coolantStatusTag");
    const phase = document.getElementById("thermalPhasePill");
    const card = document.getElementById("coolantMainCard");
    const ectWarn = AppSettings.get("alertEctWarn");
    const ectCrit = AppSettings.get("alertEctCrit");
    if (bar) bar.style.width = `${Math.min(100, Math.max(0, (v / 115) * 100))}%`;

    if (v >= ectCrit) {
      if (bar) bar.className = "h-full bg-red-500 transition-all duration-300";
      if (tag) { tag.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300"; tag.innerText = "CRÍTICO"; }
      if (phase) { phase.className = "px-3 py-1 rounded-full text-xs font-bold bg-red-500/20 text-red-300 border border-red-500/40"; phase.innerText = "🔥 ALERTA SOBRETEMPERATURA"; }
      if (card) card.className = "bg-red-950/30 border border-red-500 rounded-2xl p-4 flex flex-col justify-between";
    } else if (v >= ectWarn) {
      if (bar) bar.className = "h-full bg-amber-400 transition-all duration-300";
      if (tag) { tag.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-amber-500/20 text-amber-300"; tag.innerText = "ALTO"; }
      if (phase) { phase.className = "px-3 py-1 rounded-full text-xs font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40"; phase.innerText = `⚠️ Vigilancia térmica (>=${ectWarn}°C)`; }
      if (card) card.className = "bg-amber-950/20 border border-amber-500/60 rounded-2xl p-4 flex flex-col justify-between";
    } else if (v >= 80) {
      if (bar) bar.className = "h-full bg-emerald-400 transition-all duration-300";
      if (tag) { tag.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-500/20 text-emerald-300"; tag.innerText = "ÓPTIMO"; }
      if (phase) { phase.className = "px-3 py-1 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"; phase.innerText = "✅ Régimen normal (80–95°C)"; }
      if (card) card.className = "bg-slate-950/80 border border-emerald-500/30 rounded-2xl p-4 flex flex-col justify-between";
    } else {
      if (bar) bar.className = "h-full bg-sky-400 transition-all duration-300";
      if (tag) { tag.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-sky-500/20 text-sky-300"; tag.innerText = "CALENTANDO"; }
      if (phase) { phase.className = "px-3 py-1 rounded-full text-xs font-bold bg-sky-500/20 text-sky-300 border border-sky-500/40"; phase.innerText = "🌡️ Calentamiento inicial (<80°C)"; }
      if (card) card.className = "bg-slate-950/80 border border-slate-800 rounded-2xl p-4 flex flex-col justify-between";
    }
  }

  const allCardWatch = new Set([...THERMAL_MINI_IDS, ...activeLiveWatchIds]);
  allCardWatch.forEach((id) => {
    if (id === "0105") return;
    const valEl = document.getElementById(`pa_val_${id}`);
    const cardEl = document.getElementById(`pa_card_${id}`);
    const mmEl = document.getElementById(`mm_${id}`);
    if (!valEl || !cardEl) return;
    const entry = latest[id];
    const hasData = Boolean(entry && entry.value !== null && entry.value !== undefined);
    valEl.innerText = hasData ? entry.value : "--";
    const mm = sessionMinMax[id];
    if (mmEl) mmEl.innerText = mm ? `Mín ${mm.min} / Máx ${mm.max}` : "Mín -- / Máx --";

    if (!hasData) {
      cardEl.className = "bg-slate-950/70 border border-slate-800 rounded-xl p-3";
      valEl.className = "text-xl font-black font-mono text-white";
    } else {
      const status = evaluateAlert(getSignalMeta(id), entry.value);
      cardEl.className = status === "crit"
        ? "bg-red-950/30 border border-red-500/60 rounded-xl p-3"
        : status === "warn"
          ? "bg-amber-950/20 border border-amber-500/50 rounded-xl p-3"
          : "bg-slate-950/70 border border-slate-800 rounded-xl p-3";
      valEl.className = `text-xl font-black font-mono ${_statusTextClass(status)}`;
    }
  });

  const mode = getMonitorViewMode();
  const baseIds = _getMonitorBaseWatchIds(mode);
  let visibleCount = 0;
  baseIds.forEach((id) => {
    const meta = getSignalMeta(id);
    if (!_matchesMonitorTextAndModule(meta)) return;
    const entry = latest[id];
    const hasData = Boolean(entry && entry.value !== null && entry.value !== undefined);
    const hideByNoData = monitorFilterOnlyData && !hasData;
    if (!hideByNoData) visibleCount += 1;

    if (mode === "list") {
      const rowEl = document.getElementById(`ml_row_${id}`);
      const valEl = document.getElementById(`ml_val_${id}`);
      const mmEl = document.getElementById(`ml_mm_${id}`);
      if (rowEl) {
        const status = hasData ? evaluateAlert(meta, entry.value) : "ok";
        rowEl.className = status === "crit"
          ? "bg-red-950/30 hover:bg-red-950/40 transition-colors"
          : status === "warn"
            ? "bg-amber-950/20 hover:bg-amber-950/30 transition-colors"
            : "hover:bg-slate-900/50 transition-colors";
        rowEl.classList.toggle("hidden", hideByNoData);
        if (valEl) {
          valEl.innerText = hasData ? entry.value : "--";
          valEl.className = `text-sm sm:text-base font-black font-mono tabular-nums ${_statusTextClass(status)}`;
        }
        if (mmEl) {
          const mm = sessionMinMax[id];
          mmEl.innerText = mm ? `${mm.min} / ${mm.max}` : "-- / --";
        }
      }
    } else if (!THERMAL_MINI_IDS.includes(id) && id !== "0105") {
      const cardEl = document.getElementById(`pa_card_${id}`);
      if (cardEl) cardEl.classList.toggle("hidden", hideByNoData);
    }
  });

  const countEl = document.getElementById("monitorVisibleCount");
  if (countEl) countEl.innerText = `${visibleCount} / ${baseIds.length}`;

  if (latest["010B"]) {
    const baro = latest["0133"] ? latest["0133"].value : 100;
    const boost = ((latest["010B"].value - baro) / 100).toFixed(2);
    const pill = document.getElementById("boostDeltaPill");
    if (pill) pill.innerText = `Boost neto: ${boost >= 0 ? "+" : ""}${boost} bar`;
  }

  if (AppSettings.get("monitorThermalExpanded")) {
    drawMultiSeriesChart(document.getElementById("thermalChart"), history, [
      { id: "0105", color: "#38bdf8" },
      { id: "016B", color: "#fbbf24" },
      { id: "015C", color: "#34d399" },
    ]);
  }

  if (lastDtcResult && lastDtcResult.freeze_frame) updateFreezeFrameLiveDeltas();
  if (OBDCore.ProfileStore.vehicleHasDpf()) updateDpfRegenUI(latest);
}

function updateFreezeFrameLiveDeltas() {
  if (!lastDtcResult || !lastDtcResult.freeze_frame) return;
  const items = lastDtcResult.freeze_frame.items;
  if (!items || !items.length) return;
  for (const it of items) {
    if (!it.pid) continue;
    const elLive = document.getElementById(`ffLive_${it.pid}`);
    const elDelta = document.getElementById(`ffDelta_${it.pid}`);
    if (!elLive || !elDelta) continue;
    const live = activeTransport?.latest?.[it.pid];
    if (live && typeof live.value === "number") {
      elLive.innerText = `${live.value} ${it.unit}`;
      if (typeof it.value === "number") {
        const diff = Math.round((live.value - it.value) * 10) / 10;
        const diffStr = diff > 0 ? `+${diff}` : `${diff}`;
        const pct = it.value !== 0 ? Math.round((diff / Math.abs(it.value)) * 100) : null;
        const pctStr = pct !== null ? (pct > 0 ? `+${pct}%` : `${pct}%`) : "";
        elDelta.innerText = `${diffStr} ${it.unit} ${pctStr ? `(${pctStr})` : ""}`;
        elDelta.className = `px-2 py-0.5 rounded text-[11px] font-bold bg-slate-950 border border-slate-800 ${
          Math.abs(diff) < 0.05 ? "text-slate-400" : (diff > 0 ? "text-amber-400" : "text-sky-400")
        }`;
      }
    }
  }
}

// =========================================================
// UNIFIED CONTEXTUAL DPF MONITOR (ACTIVE VEHICLE PROFILE)
// =========================================================
function updateDpfRegenUI(latest = {}) {
  const activeVeh = OBDCore.ProfileStore.getActiveVehicle();
  const resolvedDpf = OBDCore.resolveDpfConfig
    ? OBDCore.resolveDpfConfig(activeVeh)
    : (activeVeh?.configs?.dpf || {});
  const evalRes = dpfMonitor.evaluate(activeVeh || { dpf: resolvedDpf }, latest);

  if (prevDpfState !== evalRes.state && typeof OBDAppLogger !== "undefined") {
    OBDAppLogger.info("live_monitor", "dpf_state_change", `DPF state: ${prevDpfState || "NONE"} -> ${evalRes.state}`, {
      from: prevDpfState,
      to: evalRes.state,
      egt: evalRes.egt,
      soot: evalRes.soot,
      dp: evalRes.dp,
    });
  }
  if (prevDpfState !== "REGENERATING" && evalRes.state === "REGENERATING") {
    if (typeof showConnAlert === "function") {
      showConnAlert(
        "🔥 Regeneración activa del DPF detectada — evita apagar el motor hasta que finalice.",
        "info"
      );
    }
    if (AppSettings.get("audioEnabled") && AppSettings.get("alertOnDpfRegen")) {
      playBeep(1040, 0.22);
      lastBeepTs = Date.now();
    }
  }
  prevDpfState = evalRes.state;

  const badgeEl = document.getElementById("dpfStatusBadge");
  const iconEl = document.getElementById("dpfStatusIcon");
  const labelEl = document.getElementById("dpfStatusLabel");
  if (badgeEl && evalRes.badgeCls) badgeEl.className = "px-3 py-1 rounded-full text-xs font-bold border flex items-center gap-1.5 " + evalRes.badgeCls;
  if (iconEl && evalRes.icon) iconEl.innerText = evalRes.icon;
  if (labelEl && evalRes.label) labelEl.innerText = evalRes.label;

  const tempCritical = resolvedDpf.temp_critical ?? 750;
  const egtSourceEl = document.getElementById("dpfEgtSource");
  if (egtSourceEl) egtSourceEl.innerText = `Sensor: ${evalRes.egtSensorName || "EGT"}`;
  const threshEl = document.getElementById("dpfThresholdVal");
  if (threshEl && evalRes.tempRegenThreshold) threshEl.innerText = `${evalRes.tempRegenThreshold}°C`;
  const critEl = document.getElementById("dpfCriticalVal");
  if (critEl) critEl.innerText = `${tempCritical}°C`;

  const egtValEl = document.getElementById("dpfEgtVal");
  const egtBarEl = document.getElementById("dpfEgtBar");
  const egtTagEl = document.getElementById("dpfEgtTag");
  const adviceEl = document.getElementById("dpfAdviceText");
  if (egtValEl) egtValEl.innerText = evalRes.egt !== null ? evalRes.egt : "--";
  if (egtBarEl) {
    egtBarEl.style.width = `${evalRes.egtProgress || 0}%`;
    egtBarEl.className = `h-full transition-all duration-300 ${evalRes.barColor || "bg-sky-400"}`;
  }
  if (egtTagEl) {
    if (evalRes.egt === null) {
      egtTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-slate-800 text-slate-300";
      egtTagEl.innerText = "--";
    } else if (evalRes.egt >= tempCritical) {
      egtTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300 animate-pulse";
      egtTagEl.innerText = "CRÍTICO";
    } else if (evalRes.isRegenerating) {
      egtTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300";
      egtTagEl.innerText = "QUEMADO ACTIVO";
    } else if (evalRes.egt >= (resolvedDpf.temp_preheat || 450)) {
      egtTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-amber-500/20 text-amber-300";
      egtTagEl.innerText = "PRECALENTANDO";
    } else {
      egtTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-500/20 text-emerald-300";
      egtTagEl.innerText = "NORMAL";
    }
  }
  if (adviceEl && evalRes.advice) adviceEl.innerText = evalRes.advice;

  const dpValEl = document.getElementById("dpfDpVal");
  const dpTagEl = document.getElementById("dpfDpTag");
  if (dpValEl) dpValEl.innerText = evalRes.dp !== null ? evalRes.dp : "--";
  if (dpTagEl) {
    if (evalRes.dp === null) {
      dpTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-slate-800 text-slate-400";
      dpTagEl.innerText = "--";
    } else if (evalRes.dp > (resolvedDpf.dp_load_warn || 45)) {
      dpTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300";
      dpTagEl.innerText = "MUY ALTA";
    } else if (evalRes.dp > (resolvedDpf.dp_idle_warn || 20)) {
      dpTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-amber-500/20 text-amber-300";
      dpTagEl.innerText = "ELEVADA";
    } else {
      dpTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-500/20 text-emerald-300";
      dpTagEl.innerText = "ÓPTIMA";
    }
  }

  const sootWarn = resolvedDpf.soot_warn_pct ?? 50;
  const sootCrit = resolvedDpf.soot_crit_pct ?? 80;
  const sootValEl = document.getElementById("dpfSootVal");
  const sootTagEl = document.getElementById("dpfSootTag");
  if (sootValEl) sootValEl.innerText = evalRes.soot !== null ? evalRes.soot : "--";
  if (sootTagEl) {
    if (evalRes.soot === null) {
      sootTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-slate-800 text-slate-400";
      sootTagEl.innerText = "--";
    } else if (evalRes.soot >= sootCrit) {
      sootTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300";
      sootTagEl.innerText = "SATURADO";
    } else if (evalRes.soot >= sootWarn) {
      sootTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-amber-500/20 text-amber-300";
      sootTagEl.innerText = "MEDIO";
    } else {
      sootTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-500/20 text-emerald-300";
      sootTagEl.innerText = "LIMPIO";
    }
  }

  const durValEl = document.getElementById("dpfDurationVal");
  if (durValEl) {
    const sec = evalRes.activeDurationSec || 0;
    durValEl.innerText = `${Math.floor(sec / 60).toString().padStart(2, "0")}:${(sec % 60).toString().padStart(2, "0")}`;
  }

  const btnDemoTrigger = document.getElementById("btnDemoDpfTrigger");
  if (btnDemoTrigger) {
    if (transportType === "demo") {
      btnDemoTrigger.classList.remove("hidden");
      const isSimActive = !!activeTransport?.demoDpfRegen;
      btnDemoTrigger.innerText = isSimActive ? "⏹️ Detener regeneración" : "🧪 Simular regeneración";
      btnDemoTrigger.className = isSimActive
        ? "px-2.5 py-1 rounded-lg text-xs font-bold bg-red-500/20 hover:bg-red-500/30 border border-red-500/50 text-red-200 transition"
        : "px-2.5 py-1 rounded-lg text-xs font-bold bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 transition";
    } else {
      btnDemoTrigger.classList.add("hidden");
    }
  }
}

function toggleDemoDpfRegen() {
  if (activeTransport && typeof activeTransport.toggleDemoDpfRegen === "function") {
    activeTransport.toggleDemoDpfRegen();
    updateDpfRegenUI(activeTransport.latest || {});
  }
}
