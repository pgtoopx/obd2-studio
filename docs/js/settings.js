/**
 * OBD2 Studio — Settings Center & Multi-Vehicle Maintainers (#settingsModal)
 */

const SETTINGS_SECTIONS = [
  "appearance",
  "audio",
  "telemetry_network",
  "vehicles",
  "modules",
  "signals",
  "functions",
  "configs",
  "connections",
  "data_backup",
];

const SETTINGS_SECTION_TITLES = {
  appearance: "Apariencia",
  audio: "Audio y Alertas",
  telemetry_network: "Telemetría y Red",
  vehicles: "Vehículos",
  modules: "Módulos ECU",
  signals: "Señales y PIDs",
  functions: "Funciones",
  configs: "Configs y DPF",
  connections: "Conexiones",
  data_backup: "Datos y Respaldo",
};

let activeSettingsSection = "appearance";
let settingsViewMode = "home";
let lastSettingsNavTrigger = null;
let _settingsResizeBound = false;
let settingsVehicleSlug = null;
let settingsSignalSearch = "";
let settingsSignalModuleFilter = "all";
let editingSettingsFnCode = null;
let settingsFnFormOpen = false;
let editingSettingsCfgKey = null;
let editingSettingsConnId = null;
let settingsConnFormOpen = false;
let editingSettingsSessionId = null;
let cachedSettingsSessions = [];

function _isMobileSettingsLayout() {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(max-width: 767px)").matches
    : false;
}

function _setSettingsModalAnimClass(cls) {
  const modal = document.getElementById("settingsModal");
  if (!modal) return;
  modal.classList.remove("is-navigating", "is-returning");
  if (!cls) return;
  void modal.offsetWidth;
  modal.classList.add(cls);
}

function _syncSettingsChrome() {
  const modal = document.getElementById("settingsModal");
  if (!modal) return;
  modal.dataset.settingsView = settingsViewMode;
  const titleEl = document.getElementById("settingsModalTitle");
  const backBtn = document.getElementById("settingsBackBtn");
  const backLbl = document.getElementById("settingsBackLabel");
  const isMobileDetail = _isMobileSettingsLayout() && settingsViewMode === "detail";

  if (titleEl) {
    titleEl.textContent = isMobileDetail
      ? (SETTINGS_SECTION_TITLES[activeSettingsSection] || "Configuración")
      : "Configuración";
  }
  if (backBtn) {
    const aria = isMobileDetail ? "Volver a Configuración" : "Volver a la aplicación";
    backBtn.setAttribute("aria-label", aria);
    backBtn.setAttribute("title", isMobileDetail ? "Configuración" : "Volver");
  }
  if (backLbl) {
    if (isMobileDetail) {
      backLbl.textContent = "Configuración";
      backLbl.className = "inline";
    } else {
      backLbl.textContent = "Volver";
      backLbl.className = "hidden sm:inline";
    }
  }
}

function updateSettingsNavSummaries() {
  const setSum = (id, text) => {
    const el = document.getElementById(`setNavSum_${id}`);
    if (el) el.textContent = text;
  };
  if (typeof AppSettings !== "undefined" && AppSettings?.data) {
    const s = AppSettings.data;
    const themeLabel = s.theme === "light" ? "Claro" : "Oscuro";
    const appParts = [themeLabel];
    if (s.keepScreenAwake) appParts.push("Pantalla activa");
    if (s.compactUi) appParts.push("Compacto");
    setSum("appearance", appParts.join(" • "));

    if (s.audioEnabled) {
      setSum("audio", `Activado • ${Math.round(Number(s.audioVolume || 0.25) * 100)}%`);
    } else {
      setSum("audio", "Silenciado");
    }

    const modeMap = { auto: "Auto", cloud: "Cloud", bridge: "Bridge", offline: "Offline" };
    const modeLabel = modeMap[s.cloudMode] || "Auto";
    setSum("telemetry_network", `${modeLabel} • ${Number(s.pollIntervalMs || 450)} ms`);
  }
  if (typeof OBDCore !== "undefined" && OBDCore?.ProfileStore) {
    const vehicles = OBDCore.ProfileStore.listVehicles?.() || [];
    const activeVeh = OBDCore.ProfileStore.getActiveVehicle?.();
    if (activeVeh) {
      setSum("vehicles", `${activeVeh.name || activeVeh.slug} (${vehicles.length})`);
    } else {
      setSum("vehicles", `${vehicles.length} perfiles`);
    }
    const targetVeh = OBDCore.ProfileStore.getVehicle?.(_getSettingsTargetSlug()) || activeVeh;
    if (targetVeh) {
      setSum("modules", `${(targetVeh.modules || []).length} módulos ECU`);
      setSum("signals", `${(targetVeh.signals || []).length} señales y PIDs`);
      setSum("functions", `${(targetVeh.functions || []).length} funciones`);
    }
  }
  if (typeof savedConnections !== "undefined" && Array.isArray(savedConnections)) {
    setSum("connections", savedConnections.length === 1 ? "1 guardada" : `${savedConnections.length} guardadas`);
  }
  if (typeof apkReleaseState !== "undefined" && apkReleaseState) {
    const badgeEl = document.getElementById("setNavBadge_data_backup");
    if (apkReleaseState.hasUpdate) {
      const nextV = apkReleaseState.latestVersion ? `v${apkReleaseState.latestVersion}` : "disponible";
      setSum("data_backup", `Actualización ${nextV} lista`);
      if (badgeEl) {
        badgeEl.textContent = "Nueva";
        badgeEl.classList.remove("hidden");
      }
    } else {
      const curV = apkReleaseState.installedVersion || (typeof appMetaState !== "undefined" ? appMetaState?.versionName : null) || "1.0.0";
      setSum("data_backup", `Sesiones, respaldo • v${curV}`);
      if (badgeEl) badgeEl.classList.add("hidden");
    }
  }
}

function _bindSettingsResizeListener() {
  if (_settingsResizeBound || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  _settingsResizeBound = true;
  const mq = window.matchMedia("(max-width: 767px)");
  const handler = () => {
    const modal = document.getElementById("settingsModal");
    if (modal && !modal.classList.contains("hidden")) {
      _syncSettingsChrome();
    }
  };
  if (typeof mq.addEventListener === "function") {
    mq.addEventListener("change", handler);
  } else if (typeof mq.addListener === "function") {
    mq.addListener(handler);
  }
}

function _getSettingsTargetSlug() {
  if (settingsVehicleSlug && OBDCore.ProfileStore.getVehicle(settingsVehicleSlug)) {
    return settingsVehicleSlug;
  }
  settingsVehicleSlug = OBDCore.ProfileStore.getActiveVehicleSlug();
  return settingsVehicleSlug;
}

function setSettingsTargetSlug(slug) {
  settingsVehicleSlug = slug;
  editingSettingsFnCode = null;
  settingsFnFormOpen = false;
  editingSettingsCfgKey = null;
  settingsSignalModuleFilter = "all";
  renderSettingsSection(activeSettingsSection);
}

function _renderMaintainerVehicleSelect(selectId, selectedSlug) {
  const vehicles = OBDCore.ProfileStore.listVehicles();
  return `
    <div class="flex flex-wrap items-center gap-1.5">
      <label for="${escapeHtml(selectId)}" class="text-[11px] font-semibold text-slate-300 shrink-0">Vehículo objetivo:</label>
      <select id="${escapeHtml(selectId)}" onchange="setSettingsTargetSlug(this.value)" class="flex-1 min-w-[180px] max-w-md px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-700 text-xs font-bold text-sky-300">
        ${vehicles.map((v) => `<option value="${escapeHtml(v.slug)}" ${v.slug === selectedSlug ? "selected" : ""}>${escapeHtml(v.name || v.slug)} (${escapeHtml(v.slug)})</option>`).join("")}
      </select>
    </div>`;
}

function openSettingsModal(section = null) {
  const modal = document.getElementById("settingsModal");
  if (!modal) return;
  _bindSettingsResizeListener();
  _getSettingsTargetSlug();
  syncSettingsControlsFromStore();
  settingsViewMode = section ? "detail" : "home";
  lastSettingsNavTrigger = section ? document.getElementById(`setNav_${section}`) : null;
  _setSettingsModalAnimClass("");
  modal.classList.remove("hidden");
  document.body.classList.add("overflow-hidden");
  const searchEl = document.getElementById("settingsSectionSearch");
  if (searchEl) {
    searchEl.value = "";
    if (typeof searchEl.blur === "function") searchEl.blur();
    filterSettingsSections("");
  }
  switchSettingsSection(section || activeSettingsSection, { navigate: Boolean(section), animate: false });
  _syncSettingsChrome();
  updateSettingsNavSummaries();
}

function goBackSettingsModal() {
  if (_isMobileSettingsLayout() && settingsViewMode === "detail") {
    settingsViewMode = "home";
    _setSettingsModalAnimClass("is-returning");
    _syncSettingsChrome();
    const target = (lastSettingsNavTrigger && document.contains(lastSettingsNavTrigger))
      ? lastSettingsNavTrigger
      : document.getElementById("settingsBackBtn");
    if (target && typeof target.focus === "function") {
      try { target.focus({ preventScroll: true }); } catch (_) {
        try { target.focus(); } catch (_) {}
      }
    }
    return;
  }
  closeSettingsModal();
}

function closeSettingsModal() {
  const searchEl = document.getElementById("settingsSectionSearch");
  if (searchEl && typeof searchEl.blur === "function") searchEl.blur();
  document.getElementById("settingsModal")?.classList.add("hidden");
  _setSettingsModalAnimClass("");
  if (!_hasOtherOpenModal()) {
    document.body.classList.remove("overflow-hidden");
  }
}

function switchSettingsSection(sectionId, options = {}) {
  const target = SETTINGS_SECTIONS.includes(sectionId) ? sectionId : "appearance";
  const navigate = options.navigate !== false;
  const animate = options.animate !== false;
  activeSettingsSection = target;
  SETTINGS_SECTIONS.forEach((sec) => {
    const isAct = sec === target;
    document.getElementById(`setSec_${sec}`)?.classList.toggle("hidden", !isAct);
    const nav = document.getElementById(`setNav_${sec}`);
    if (nav) {
      nav.classList.toggle("is-active", isAct);
      if (isAct) {
        nav.setAttribute("aria-current", "page");
      } else {
        nav.removeAttribute("aria-current");
      }
    }
  });
  renderSettingsSection(target);
  if (navigate) {
    lastSettingsNavTrigger = document.getElementById(`setNav_${target}`);
    settingsViewMode = "detail";
    const pane = document.getElementById("settingsContentPane");
    if (pane) pane.scrollTop = 0;
    if (animate && _isMobileSettingsLayout()) {
      _setSettingsModalAnimClass("is-navigating");
    }
    _syncSettingsChrome();
    if (_isMobileSettingsLayout()) {
      const searchEl = document.getElementById("settingsSectionSearch");
      if (searchEl && typeof searchEl.blur === "function") searchEl.blur();
      const backBtn = document.getElementById("settingsBackBtn");
      if (backBtn && typeof backBtn.focus === "function") {
        setTimeout(() => {
          if (settingsViewMode === "detail") {
            try { backBtn.focus({ preventScroll: true }); } catch (_) {
              try { backBtn.focus(); } catch (_) {}
            }
          }
        }, 20);
      }
    }
  }
}

function filterSettingsSections(query) {
  const q = String(query || "").trim().toLowerCase();
  let firstVisible = null;
  let visibleCount = 0;
  SETTINGS_SECTIONS.forEach((sec) => {
    const nav = document.getElementById(`setNav_${sec}`);
    if (!nav) return;
    const hay = `${nav.innerText} ${nav.getAttribute("data-keywords") || ""}`.toLowerCase();
    const match = !q || hay.includes(q);
    nav.classList.toggle("hidden", !match);
    if (match) {
      visibleCount += 1;
      if (!firstVisible) firstVisible = sec;
    }
  });
  const groupBlocks = typeof document.querySelectorAll === "function"
    ? document.querySelectorAll(".settings-group-block")
    : [];
  groupBlocks.forEach((blk) => {
    const hasVisible = Boolean(blk.querySelector("button.settings-row:not(.hidden)"));
    blk.classList.toggle("hidden", Boolean(q) && !hasVisible);
  });
  const emptyEl = document.getElementById("settingsSearchEmpty");
  if (emptyEl) {
    emptyEl.classList.toggle("hidden", visibleCount > 0);
  }
  const activeNav = document.getElementById(`setNav_${activeSettingsSection}`);
  if (q && activeNav && activeNav.classList.contains("hidden") && firstVisible) {
    switchSettingsSection(firstVisible, { navigate: false, animate: false });
  }
}

function renderSettingsSection(sectionId) {
  if (sectionId === "appearance" || sectionId === "audio" || sectionId === "telemetry_network") {
    syncSettingsControlsFromStore();
  } else if (sectionId === "vehicles") {
    renderSettingsVehicles();
  } else if (sectionId === "modules") {
    renderSettingsModules();
  } else if (sectionId === "signals") {
    renderSettingsSignals();
  } else if (sectionId === "functions") {
    renderSettingsFunctions();
  } else if (sectionId === "configs") {
    renderSettingsConfigs();
  } else if (sectionId === "connections") {
    renderSettingsConnections();
  } else if (sectionId === "data_backup") {
    renderSettingsDataBackup();
  }
  updateSettingsNavSummaries();
}

async function testCloudConnection() {
  const box = document.getElementById("setCloudTestResult");
  const mode = AppSettings.get("cloudMode");
  if (mode === "offline") {
    if (box) {
      box.classList.remove("hidden");
      box.className = "text-[11px] font-mono p-2.5 rounded-xl bg-amber-950/30 border border-amber-500/40 text-amber-300";
      box.innerText = "Modo Solo Navegador (Offline) activo. Cambia el modo a Automático, Nube o Bridge local para probar la conexión.";
    }
    return;
  }
  const cloudUrl = (document.getElementById("setCloudUrl")?.value || AppSettings.get("cloudUrl")).trim().replace(/\/+$/, "");
  const bridgeUrl = (document.getElementById("setBridgeUrl")?.value || AppSettings.get("bridgeUrl")).trim().replace(/\/+$/, "");
  const target = mode === "bridge"
    ? bridgeUrl
    : (cloudUrl && cloudUrl !== window.location.origin ? cloudUrl : (isStaticHostedOrigin() ? cloudUrl : ""));
  if (box) {
    box.classList.remove("hidden");
    box.className = "text-[11px] font-mono p-2.5 rounded-xl bg-slate-900 border border-sky-500/40 text-sky-300";
    box.innerText = `Probando conexión con ${target || window.location.origin}/api/status...`;
  }
  const t0 = performance.now();
  try {
    const resp = await fetchWithTimeout(`${target}/api/status`, { cache: "no-store" }, 4000);
    const ms = Math.round(performance.now() - t0);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (box) {
      box.className = "text-[11px] font-mono p-2.5 rounded-xl bg-emerald-950/30 border border-emerald-500/40 text-emerald-300";
      box.innerText = `OK (${ms} ms) • SQLite: ${data.sqlite ? "Activo" : "No"} • Vehículo activo: ${data.active_vehicle || "--"}`;
    }
  } catch (e) {
    if (box) {
      box.className = "text-[11px] font-mono p-2.5 rounded-xl bg-red-950/30 border border-red-500/40 text-red-300";
      box.innerText = `Error conectando a ${target || window.location.origin}: ${e.message}`;
    }
  }
}

function applyBackendPreset(preset) {
  if (preset === "public_cloud") {
    updateAppSetting("cloudMode", "cloud");
    updateAppSetting("cloudUrl", DEFAULT_CLOUD_URL);
  } else if (preset === "local_bridge") {
    updateAppSetting("cloudMode", "bridge");
    updateAppSetting("bridgeUrl", DEFAULT_BRIDGE_URL);
  } else if (preset === "offline") {
    updateAppSetting("cloudMode", "offline");
  } else {
    updateAppSetting("cloudMode", "auto");
  }
  syncSettingsControlsFromStore();
  if (preset !== "offline") {
    syncProfilesFromCloud();
  }
}

// --- 4. VEHÍCULOS ---
function renderSettingsVehicles() {
  const box = document.getElementById("settingsVehiclesBody");
  if (!box) return;
  const vehicles = OBDCore.ProfileStore.listVehicles();
  const activeSlug = OBDCore.ProfileStore.getActiveVehicleSlug();
  box.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="min-w-0">
        <h3 class="text-sm sm:text-base font-bold text-white">🚘 Mantenedor de Vehículos (${vehicles.length})</h3>
        <p class="text-[11px] text-slate-400">Active, edite metadatos, clone perfiles o administre sus módulos y señales.</p>
      </div>
      <button type="button" onclick="openVehicleProfileModal()" class="btn-icon-sm px-2.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold shrink-0">
        + Nuevo / Clonar
      </button>
    </div>
    <div class="space-y-1.5">
      ${vehicles.map((v) => {
        const isActive = v.slug === activeSlug;
        const isRoot = v.slug === "generic_obd2";
        const metaMain = [v.make, v.model, v.year].filter(Boolean).join(" ") || "Sin marca/modelo";
        return `
          <div class="row-compact${isActive ? " is-active" : ""}">
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex flex-wrap items-center gap-1">
                <span class="font-bold text-white text-xs sm:text-[13px] truncate">${escapeHtml(v.name || v.slug)}</span>
                ${isActive ? `<span class="chip-meta font-bold bg-sky-500/20 text-sky-300 border border-sky-500/40">Activo</span>` : ""}
                <span class="chip-meta font-mono bg-slate-800 text-slate-300">${escapeHtml(v.slug)}</span>
                ${v.is_builtin ? `<span class="chip-meta bg-slate-800 text-slate-400">Base</span>` : `<span class="chip-meta bg-emerald-500/15 text-emerald-300">Personalizado</span>`}
              </div>
              <div class="text-[10px] font-mono text-slate-400 flex flex-wrap gap-x-2 gap-y-0.5">
                <span>${escapeHtml(metaMain)}</span>
                <span>Motor: <strong class="text-slate-200">${escapeHtml(v.engine || "--")}</strong></span>
                <span>Combustible: <strong class="text-slate-200">${escapeHtml(v.fuel_type || "universal")}</strong></span>
                <span>Hereda: <strong class="text-slate-200">${escapeHtml(v.extends_slug || "raíz")}</strong></span>
                <span>${(v.modules || []).length} mód • ${(v.signals || []).length} señ • ${(v.functions || []).length} func</span>
              </div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              ${!isActive ? `<button type="button" onclick="activateVehicleFromSettings('${escapeHtml(v.slug)}')" class="btn-icon-sm bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold" title="Activar vehículo" aria-label="Activar vehículo">✓ Activar</button>` : ""}
              <button type="button" onclick="manageVehicleInSettings('${escapeHtml(v.slug)}')" class="btn-icon-sm bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-300 border border-indigo-500/30" title="Administrar módulos y señales" aria-label="Administrar vehículo">🧩<span class="hidden sm:inline">Administrar</span></button>
              <button type="button" onclick="openVehicleProfileModal('${escapeHtml(v.slug)}')" class="btn-icon-sm bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700" title="Editar vehículo" aria-label="Editar vehículo">✏️</button>
              <button type="button" onclick="openVehicleProfileModal(null, '${escapeHtml(v.slug)}')" class="btn-icon-sm bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30" title="Clonar vehículo" aria-label="Clonar vehículo">🧬</button>
              ${!isRoot ? `<button type="button" onclick="deleteVehicleFromSettings('${escapeHtml(v.slug)}')" class="btn-icon-sm bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30" title="Eliminar vehículo" aria-label="Eliminar vehículo">🗑️</button>` : ""}
            </div>
          </div>`;
      }).join("")}
    </div>`;
}

async function activateVehicleFromSettings(slug) {
  await onActiveVehicleChange(slug);
  settingsVehicleSlug = slug;
  renderSettingsVehicles();
}

function manageVehicleInSettings(slug) {
  settingsVehicleSlug = slug;
  switchSettingsSection("modules");
}

async function deleteVehicleFromSettings(slug) {
  const v = OBDCore.ProfileStore.getVehicle(slug);
  if (!v) return;
  if (slug === "generic_obd2") {
    return showConnAlert("No se puede eliminar el perfil raíz 'generic_obd2'.", "error");
  }
  const confirmed = await showAppConfirm(
    `¿Eliminar el perfil "${v.name || slug}" (${slug})?`,
    { title: "Eliminar Vehículo", confirmLabel: "Eliminar", danger: true }
  );
  if (!confirmed) return;
  const res = await OBDCore.ProfileStore.deleteVehicle(slug);
  if (!res.ok) return showConnAlert(res.error || "No se pudo eliminar el vehículo.", "error");
  if (settingsVehicleSlug === slug) settingsVehicleSlug = OBDCore.ProfileStore.getActiveVehicleSlug();
  await refreshAfterProfileMutation(true);
  showConnAlert(`Perfil '${v.name || slug}' eliminado.`, "success");
}

// --- 5. MÓDULOS ECU ---
function renderSettingsModules() {
  const box = document.getElementById("settingsModulesBody");
  if (!box) return;
  const slug = _getSettingsTargetSlug();
  const mods = OBDCore.ProfileStore.getModules(slug);
  box.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="min-w-0">
        <h3 class="text-sm sm:text-base font-bold text-white">🧩 Mantenedor de Módulos ECU (${mods.length})</h3>
        <p class="text-[11px] text-slate-400">Edite direcciones CAN TX/RX, protocolo de bus ELM327, keepalive y velocidad CAN.</p>
      </div>
      <button type="button" onclick="openModuleModal(null, '${escapeHtml(slug)}')" class="btn-icon-sm px-2.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold shrink-0">
        + Módulo
      </button>
    </div>
    <div class="panel-compact bg-slate-950/60 border border-slate-800">
      ${_renderMaintainerVehicleSelect("setModVehicleSel", slug)}
    </div>
    <div class="space-y-1.5">
      ${mods.length ? mods.map((m) => {
        const isInherited = m.inherited_from && m.inherited_from !== slug;
        return `
          <div class="row-compact">
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex flex-wrap items-center gap-1">
                <span class="chip-meta bg-sky-500/15 text-sky-300 border border-sky-500/30 font-mono font-bold">${escapeHtml(m.code)}</span>
                <span class="font-bold text-white text-xs truncate">${escapeHtml(m.name)}</span>
                <span class="chip-meta font-mono bg-slate-800 text-slate-300">${escapeHtml(_discoveryStatusLabel(m.discovery_status || "assumed"))}</span>
                ${isInherited ? `<span class="chip-meta font-mono bg-amber-500/15 text-amber-300 border border-amber-500/30">de ${escapeHtml(m.inherited_from)}</span>` : ""}
              </div>
              <div class="text-[10px] font-mono text-slate-400 flex flex-wrap gap-x-2 gap-y-0.5">
                <span>TX→RX: <strong class="text-slate-200">${escapeHtml(m.tx_id || "7DF")} → ${escapeHtml(m.rx_id || "*")}</strong></span>
                <span>Proto: <strong class="text-slate-200">${escapeHtml(m.protocol || "obd2_j1979")}</strong></span>
                <span>Bus: <strong class="text-sky-300">${escapeHtml(m.bus_protocol || "ATSP6")}</strong></span>
                <span>Sesión: <strong class="text-slate-200">${escapeHtml(m.session_cmd || "--")}</strong></span>
                <span>Keepalive: <strong class="text-slate-200">${escapeHtml(m.keepalive_cmd || "--")}</strong></span>
                <span>${escapeHtml(m.can_baud || 500)} kbps</span>
              </div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button type="button" onclick="openModuleModal('${escapeHtml(m.code)}', '${escapeHtml(slug)}')" class="btn-icon-sm bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700" title="Editar módulo" aria-label="Editar módulo">✏️</button>
              <button type="button" onclick="deleteModuleFromSettings('${escapeHtml(slug)}', '${escapeHtml(m.code)}')" class="btn-icon-sm bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30" title="Eliminar módulo" aria-label="Eliminar módulo">🗑️</button>
            </div>
          </div>`;
      }).join("") : `<div class="panel-compact text-center text-slate-400 bg-slate-950/60 border border-slate-800">Sin módulos configurados para este vehículo.</div>`}
    </div>`;
}

async function deleteModuleFromSettings(slug, moduleCode) {
  const mod = OBDCore.ProfileStore.getModule(moduleCode, slug);
  if (!mod) return;
  if (OBDCore.ProfileStore.backendAvailable && mod.inherited_from && mod.inherited_from !== slug) {
    return showConnAlert(`El módulo '${mod.code}' es heredado de '${mod.inherited_from}'. Selecciónelo para eliminarlo.`, "info");
  }
  const confirmed = await showAppConfirm(
    `¿Eliminar el módulo ECU "${mod.name || mod.code}" (${mod.code}) de '${slug}'?`,
    { title: "Eliminar Módulo ECU", confirmLabel: "Eliminar", danger: true }
  );
  if (!confirmed) return;
  const res = await OBDCore.ProfileStore.deleteModule(slug, mod.code);
  if (!res.ok) return showConnAlert(res.error || "No se pudo eliminar el módulo.", "error");
  await refreshAfterProfileMutation(false);
  showConnAlert(`Módulo ${mod.code} eliminado.`, "success");
}

// --- 6. SEÑALES Y PIDS ---
function _renderSettingsSignalsList() {
  const listEl = document.getElementById("settingsSignalsList");
  const countEl = document.getElementById("settingsSignalsCount");
  if (!listEl) return;
  const slug = _getSettingsTargetSlug();
  const allSigs = OBDCore.ProfileStore.getSignals(slug);
  const q = settingsSignalSearch.trim().toLowerCase();
  const filtered = allSigs.filter((s) => {
    if (settingsSignalModuleFilter !== "all" && (s.module_code || "ECM") !== settingsSignalModuleFilter) return false;
    if (q) {
      const hay = `${s.signal_key} ${s.command} ${s.name} ${s.short_name} ${s.module_code}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (countEl) {
    countEl.innerText = `📊 Mantenedor de Señales y PIDs (${filtered.length}/${allSigs.length})`;
  }

  listEl.innerHTML = filtered.length ? filtered.map((s) => {
    const isInherited = s.inherited_from && s.inherited_from !== slug;
    const formula = s.special_decoder
      ? `decodificador:${s.special_decoder}`
      : `bix=${s.bix ?? 0}, len=${s.bit_len ?? 8}, *${s.mul ?? 1}/${s.div ?? 1}${Number(s.add_offset || 0) ? ` + (${s.add_offset})` : ""}`;
    return `
      <div class="row-compact">
        <div class="min-w-0 flex-1 space-y-0.5">
          <div class="flex flex-wrap items-center gap-1">
            <span class="chip-meta bg-sky-500/15 text-sky-300 font-mono font-bold">${escapeHtml(s.signal_key)}</span>
            <span class="font-bold text-white text-xs truncate">${escapeHtml(s.name)}</span>
            ${s.unit ? `<span class="text-[10px] text-slate-400 font-mono">[${escapeHtml(s.unit)}]</span>` : ""}
            <span class="chip-meta font-mono bg-slate-800 text-slate-300">${escapeHtml(s.module_code || "ECM")}</span>
            <span class="chip-meta font-mono bg-slate-800 text-emerald-300">${escapeHtml(_validationBadgeLabel(s.validation_status || "unverified"))}</span>
            ${isInherited ? `<span class="chip-meta font-mono bg-amber-500/15 text-amber-300">de ${escapeHtml(s.inherited_from)}</span>` : ""}
          </div>
          <div class="text-[10px] font-mono text-slate-400 truncate">CMD: ${escapeHtml(s.command)} • ${escapeHtml(formula)}</div>
        </div>
        <div class="flex items-center gap-1 shrink-0">
          <button type="button" onclick="openSignalModal('${escapeHtml(s.signal_key)}', '${escapeHtml(slug)}')" class="btn-icon-sm bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700" title="Editar señal" aria-label="Editar señal">✏️</button>
          <button type="button" onclick="deleteSignalFromSettings('${escapeHtml(slug)}', '${escapeHtml(s.signal_key)}')" class="btn-icon-sm bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30" title="Eliminar señal" aria-label="Eliminar señal">🗑️</button>
        </div>
      </div>`;
  }).join("") : `<div class="panel-compact text-center text-slate-400 bg-slate-950/60 border border-slate-800">No hay señales que coincidan con el filtro.</div>`;
}

function renderSettingsSignals() {
  const box = document.getElementById("settingsSignalsBody");
  if (!box) return;
  const slug = _getSettingsTargetSlug();
  const allSigs = OBDCore.ProfileStore.getSignals(slug);
  const mods = OBDCore.ProfileStore.getModules(slug);

  box.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="min-w-0">
        <h3 id="settingsSignalsCount" class="text-sm sm:text-base font-bold text-white">📊 Mantenedor de Señales y PIDs (${allSigs.length}/${allSigs.length})</h3>
        <p class="text-[11px] text-slate-400">Administre PIDs SAE J1979 y DIDs UDS, fórmulas declarativas y umbrales.</p>
      </div>
      <button type="button" onclick="openSignalModal(null, '${escapeHtml(slug)}')" class="btn-icon-sm px-2.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold shrink-0">
        + Señal
      </button>
    </div>
    <div class="panel-compact bg-slate-950/60 border border-slate-800 space-y-2">
      ${_renderMaintainerVehicleSelect("setSigVehicleSel", slug)}
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
        <input id="setSigSearchInput" type="search" value="${escapeHtml(settingsSignalSearch)}" oninput="onSettingsSignalFilterChange()" placeholder="Buscar señal por clave, comando o nombre..." class="px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white" />
        <select id="setSigModFilter" onchange="onSettingsSignalFilterChange()" class="px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-200">
          <option value="all">Todos los módulos (${allSigs.length})</option>
          ${mods.map((m) => `<option value="${escapeHtml(m.code)}" ${settingsSignalModuleFilter === m.code ? "selected" : ""}>${escapeHtml(m.code)} — ${escapeHtml(m.name)}</option>`).join("")}
        </select>
      </div>
    </div>
    <div id="settingsSignalsList" class="space-y-1.5 max-h-[56vh] overflow-y-auto pr-1"></div>`;
  _renderSettingsSignalsList();
}

function onSettingsSignalFilterChange() {
  const inp = document.getElementById("setSigSearchInput");
  const modSel = document.getElementById("setSigModFilter");
  settingsSignalSearch = inp ? inp.value : "";
  settingsSignalModuleFilter = modSel ? modSel.value : "all";
  _renderSettingsSignalsList();
}

async function deleteSignalFromSettings(slug, signalKey) {
  const sig = _findProfileSignal(signalKey, slug);
  if (!sig) return;
  if (OBDCore.ProfileStore.backendAvailable && sig.inherited_from && sig.inherited_from !== slug) {
    return showConnAlert(`La señal '${sig.signal_key}' es heredada de '${sig.inherited_from}'. Selecciónelo para eliminarla.`, "info");
  }
  const confirmed = await showAppConfirm(
    `¿Eliminar la señal "${sig.name || sig.signal_key}" (${sig.signal_key}) de '${slug}'?`,
    { title: "Eliminar Señal", confirmLabel: "Eliminar", danger: true }
  );
  if (!confirmed) return;
  const res = await OBDCore.ProfileStore.deleteSignal(slug, sig.signal_key);
  if (!res.ok) return showConnAlert(res.error || "No se pudo eliminar la señal.", "error");
  await refreshAfterProfileMutation(false);
  showConnAlert(`Señal ${sig.signal_key} eliminada.`, "success");
}

// --- 7. FUNCIONES DEL VEHÍCULO ---
function renderSettingsFunctions() {
  const box = document.getElementById("settingsFunctionsBody");
  if (!box) return;
  const slug = _getSettingsTargetSlug();
  const funcs = OBDCore.ProfileStore.getFunctions(slug);
  const editFn = editingSettingsFnCode ? funcs.find((f) => f.code === editingSettingsFnCode) : null;
  const isEdit = Boolean(editFn);

  box.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="min-w-0">
        <h3 class="text-sm sm:text-base font-bold text-white">⚡ Mantenedor de Funciones (${funcs.length})</h3>
        <p class="text-[11px] text-slate-400">Cree o edite presets en vivo y secuencias diagnósticas UDS/OBD-II.</p>
      </div>
      <button type="button" onclick="openSettingsFunctionEditor(null)" class="btn-icon-sm px-2.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold shrink-0">
        + Función
      </button>
    </div>
    <div class="panel-compact bg-slate-950/60 border border-slate-800">
      ${_renderMaintainerVehicleSelect("setFnVehicleSel", slug)}
    </div>

    <div id="setFnEditorBox" class="${settingsFnFormOpen ? "" : "hidden"} panel-compact bg-slate-950/80 border border-sky-500/40 space-y-2.5">
      <div class="flex items-center justify-between">
        <span class="font-bold text-sky-300 text-xs sm:text-sm">${isEdit ? `Editar función: ${escapeHtml(editFn.code)}` : "Nueva función del vehículo"}</span>
        <button type="button" onclick="cancelSettingsFunctionEditor()" class="text-xs text-slate-400 hover:text-white">Cancelar</button>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <div>
          <label for="setFnCode" class="block text-[10px] text-slate-300 mb-0.5">Código</label>
          <input id="setFnCode" type="text" value="${escapeHtml(editFn?.code || "")}" ${isEdit ? "disabled" : ""} placeholder="ej: check_dpf_custom" class="w-full px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono ${isEdit ? "opacity-60 cursor-not-allowed" : ""}" />
        </div>
        <div class="sm:col-span-2">
          <label for="setFnName" class="block text-[10px] text-slate-300 mb-0.5">Nombre visible</label>
          <input id="setFnName" type="text" value="${escapeHtml(editFn?.name || "")}" placeholder="ej: Lectura rápida DPF" class="w-full px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white" />
        </div>
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-5 gap-2">
        <div>
          <label for="setFnCategory" class="block text-[10px] text-slate-300 mb-0.5">Categoría</label>
          <input id="setFnCategory" type="text" value="${escapeHtml(editFn?.category || "diagnostics")}" placeholder="diagnostics" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setFnModule" class="block text-[10px] text-slate-300 mb-0.5">Módulo</label>
          <input id="setFnModule" type="text" value="${escapeHtml(editFn?.module_code || "ECM")}" placeholder="ECM" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono uppercase" />
        </div>
        <div>
          <label for="setFnType" class="block text-[10px] text-slate-300 mb-0.5">Tipo</label>
          <select id="setFnType" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white">
            ${["preset", "live_preset", "uds_service", "diagnostics"].map((t) => `<option value="${t}" ${(editFn?.function_type || "preset") === t ? "selected" : ""}>${t}</option>`).join("")}
          </select>
        </div>
        <div>
          <label for="setFnSafety" class="block text-[10px] text-slate-300 mb-0.5">Seguridad</label>
          <select id="setFnSafety" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white">
            ${["read_only", "koeo_required", "active_test"].map((s) => `<option value="${s}" ${(editFn?.safety_level || "read_only") === s ? "selected" : ""}>${_safetyLabel(s)}</option>`).join("")}
          </select>
        </div>
        <div>
          <label for="setFnValidation" class="block text-[10px] text-slate-300 mb-0.5">Validación</label>
          <select id="setFnValidation" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white">
            ${["verified", "captured", "unverified"].map((v) => `<option value="${v}" ${(editFn?.validation_status || "unverified") === v ? "selected" : ""}>${_validationBadgeLabel(v)}</option>`).join("")}
          </select>
        </div>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <div>
          <label for="setFnCommands" class="block text-[10px] text-slate-300 mb-0.5">Comandos (uno por línea o coma)</label>
          <textarea id="setFnCommands" rows="2" placeholder="22F190&#10;1902AF" class="w-full px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono">${escapeHtml((editFn?.commands || []).join("\n"))}</textarea>
        </div>
        <div>
          <label for="setFnWatchIds" class="block text-[10px] text-slate-300 mb-0.5">IDs a monitorear (para live_preset)</label>
          <textarea id="setFnWatchIds" rows="2" placeholder="0105, 010C, 017A" class="w-full px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono">${escapeHtml((editFn?.watch_ids || []).join(", "))}</textarea>
        </div>
      </div>
      <div>
        <label for="setFnDesc" class="block text-[10px] text-slate-300 mb-0.5">Descripción</label>
        <input id="setFnDesc" type="text" value="${escapeHtml(editFn?.description || "")}" placeholder="Descripción de la función" class="w-full px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white" />
      </div>
      <div class="flex justify-end gap-1.5">
        <button type="button" onclick="cancelSettingsFunctionEditor()" class="btn-icon-sm px-3 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">Cancelar</button>
        <button type="button" onclick="saveSettingsFunction()" class="btn-icon-sm px-3 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold">💾 Guardar</button>
      </div>
    </div>

    <div class="space-y-1.5">
      ${funcs.length ? funcs.map((f) => {
        const isInherited = f.inherited_from && f.inherited_from !== slug;
        const cmdsTxt = (f.commands || []).join(", ");
        const watchTxt = (f.watch_ids || []).join(", ");
        return `
          <div class="row-compact">
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex flex-wrap items-center gap-1">
                <span class="chip-meta bg-sky-500/15 text-sky-300 font-mono font-bold">${escapeHtml(f.code)}</span>
                <span class="font-bold text-white text-xs truncate">${escapeHtml(f.name)}</span>
                <span class="chip-meta font-mono bg-slate-800 text-slate-300">${escapeHtml(f.module_code || "ECM")} • ${escapeHtml(f.function_type || "preset")}</span>
                <span class="chip-meta font-mono bg-slate-800 text-emerald-300">${escapeHtml(_safetyLabel(f.safety_level || "read_only"))}</span>
                ${isInherited ? `<span class="chip-meta font-mono bg-amber-500/15 text-amber-300">de ${escapeHtml(f.inherited_from)}</span>` : ""}
              </div>
              <div class="text-[10px] font-mono text-slate-400 truncate">
                ${f.description ? `${escapeHtml(f.description)}${(cmdsTxt || watchTxt) ? " • " : ""}` : ""}${cmdsTxt ? `CMD: ${escapeHtml(cmdsTxt)}` : ""}${watchTxt ? `${cmdsTxt ? " • " : ""}Watch: ${escapeHtml(watchTxt)}` : ""}
              </div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button type="button" onclick="runFunctionFromSettings('${escapeHtml(slug)}', '${escapeHtml(f.code)}')" class="btn-icon-sm bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30" title="Probar función" aria-label="Probar función">▶<span class="hidden sm:inline">Probar</span></button>
              <button type="button" onclick="openSettingsFunctionEditor('${escapeHtml(f.code)}')" class="btn-icon-sm bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700" title="Editar función" aria-label="Editar función">✏️</button>
              <button type="button" onclick="deleteSettingsFunction('${escapeHtml(slug)}', '${escapeHtml(f.code)}')" class="btn-icon-sm bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30" title="Eliminar función" aria-label="Eliminar función">🗑️</button>
            </div>
          </div>`;
      }).join("") : `<div class="panel-compact text-center text-slate-400 bg-slate-950/60 border border-slate-800">Sin funciones definidas para este vehículo.</div>`}
    </div>`;
}

function openSettingsFunctionEditor(code = null) {
  editingSettingsFnCode = code;
  settingsFnFormOpen = true;
  renderSettingsFunctions();
}

function cancelSettingsFunctionEditor() {
  editingSettingsFnCode = null;
  settingsFnFormOpen = false;
  renderSettingsFunctions();
}

async function saveSettingsFunction() {
  const slug = _getSettingsTargetSlug();
  const code = (editingSettingsFnCode || document.getElementById("setFnCode")?.value || "").trim();
  const name = (document.getElementById("setFnName")?.value || "").trim();
  if (!code || !name) {
    return showConnAlert("Ingrese código y nombre para la función.", "error");
  }
  const cmdsRaw = document.getElementById("setFnCommands")?.value || "";
  const watchRaw = document.getElementById("setFnWatchIds")?.value || "";
  const commands = cmdsRaw.split(/[\n,]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
  const watch_ids = watchRaw.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
  const payload = {
    code,
    name,
    category: document.getElementById("setFnCategory")?.value.trim() || "diagnostics",
    module_code: document.getElementById("setFnModule")?.value.trim().toUpperCase() || "ECM",
    function_type: document.getElementById("setFnType")?.value || "preset",
    safety_level: document.getElementById("setFnSafety")?.value || "read_only",
    validation_status: document.getElementById("setFnValidation")?.value || "unverified",
    commands,
    watch_ids,
    description: document.getElementById("setFnDesc")?.value.trim() || "",
  };
  const res = await OBDCore.ProfileStore.upsertFunction(slug, payload);
  if (!res.ok) return showConnAlert(res.error || "Error guardando función.", "error");
  editingSettingsFnCode = null;
  settingsFnFormOpen = false;
  await refreshAfterProfileMutation(false);
  showConnAlert(`Función '${code}' guardada.`, "success");
}

async function runFunctionFromSettings(slug, code) {
  if (slug !== OBDCore.ProfileStore.getActiveVehicleSlug()) {
    await onActiveVehicleChange(slug);
  }
  closeSettingsModal();
  await executeVehicleFunction(code);
}

async function deleteSettingsFunction(slug, code) {
  const fn = OBDCore.ProfileStore.getFunction(code, slug);
  if (!fn) return;
  if (OBDCore.ProfileStore.backendAvailable && fn.inherited_from && fn.inherited_from !== slug) {
    return showConnAlert(`La función '${code}' es heredada de '${fn.inherited_from}'. Selecciónelo para eliminarla.`, "info");
  }
  const confirmed = await showAppConfirm(
    `¿Eliminar la función "${fn.name || code}" (${code}) de '${slug}'?`,
    { title: "Eliminar Función", confirmLabel: "Eliminar", danger: true }
  );
  if (!confirmed) return;
  const res = await OBDCore.ProfileStore.deleteFunction(slug, code);
  if (!res.ok) return showConnAlert(res.error || "No se pudo eliminar la función.", "error");
  if (editingSettingsFnCode === code) {
    editingSettingsFnCode = null;
    settingsFnFormOpen = false;
  }
  await refreshAfterProfileMutation(false);
  showConnAlert(`Función '${code}' eliminada.`, "success");
}

// --- 8. CONFIGS & DPF POR VEHÍCULO ---
function renderSettingsConfigs() {
  const box = document.getElementById("settingsConfigsBody");
  if (!box) return;
  const slug = _getSettingsTargetSlug();
  const veh = OBDCore.ProfileStore.getVehicle(slug);
  const resolvedDpf = OBDCore.resolveDpfConfig ? OBDCore.resolveDpfConfig(veh) : (veh?.configs?.dpf || {});
  const configsMeta = OBDCore.ProfileStore.getConfigsMeta(slug);
  const editingMeta = editingSettingsCfgKey ? configsMeta.find((c) => c.config_key === editingSettingsCfgKey) : null;
  const editingJsonStr = editingMeta ? JSON.stringify(editingMeta.value, null, 2) : "";

  box.innerHTML = `
    <div>
      <h3 class="text-sm sm:text-base font-bold text-white">🛡️ Configuraciones y DPF por Vehículo</h3>
      <p class="text-[11px] text-slate-400">Personalice umbrales/PIDs del monitor DPF y claves JSON en <code>vehicle_configs</code>.</p>
    </div>
    <div class="panel-compact bg-slate-950/60 border border-slate-800">
      ${_renderMaintainerVehicleSelect("setCfgVehicleSel", slug)}
    </div>

    <div class="panel-compact bg-slate-950/75 border border-red-500/30 space-y-2.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="min-w-0">
          <div class="font-bold text-white text-xs sm:text-sm">Parámetros DPF (${escapeHtml(slug)})</div>
          <div class="text-[10px] text-slate-400">Se guarda como clave <code>dpf</code> y actualiza el monitor DPF en vivo.</div>
        </div>
        <button type="button" onclick="saveSettingsDpfConfig()" class="btn-icon-sm px-2.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold shrink-0">💾 Guardar DPF</button>
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-2">
        <div>
          <label for="setDpfSootWarn" class="block text-[10px] text-slate-300 mb-0.5">Hollín advertencia (%)</label>
          <input id="setDpfSootWarn" type="number" step="1" value="${escapeHtml(resolvedDpf.soot_warn_pct ?? 50)}" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setDpfSootCrit" class="block text-[10px] text-slate-300 mb-0.5">Hollín crítico (%)</label>
          <input id="setDpfSootCrit" type="number" step="1" value="${escapeHtml(resolvedDpf.soot_crit_pct ?? 80)}" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setDpfTempMin" class="block text-[10px] text-slate-300 mb-0.5">Temp. regeneración (°C)</label>
          <input id="setDpfTempMin" type="number" step="5" value="${escapeHtml(resolvedDpf.regen_temp_min_c ?? resolvedDpf.temp_regen_active ?? 550)}" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setDpfSootPid" class="block text-[10px] text-slate-300 mb-0.5">PID hollín (opcional)</label>
          <input id="setDpfSootPid" type="text" value="${escapeHtml(resolvedDpf.soot_pid || resolvedDpf.soot_sensor_id || "")}" placeholder="ej: 22xxxx" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono uppercase" />
        </div>
        <div>
          <label for="setDpfTempPid" class="block text-[10px] text-slate-300 mb-0.5">PID temp. EGT</label>
          <input id="setDpfTempPid" type="text" value="${escapeHtml(resolvedDpf.temp_pid || (resolvedDpf.egt_sensor_ids || [])[0] || "017C_IN")}" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono uppercase" />
        </div>
        <div>
          <label for="setDpfStatusPid" class="block text-[10px] text-slate-300 mb-0.5">PID estado (opcional)</label>
          <input id="setDpfStatusPid" type="text" value="${escapeHtml(resolvedDpf.status_pid || "")}" placeholder="ej: 221234" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono uppercase" />
        </div>
      </div>
    </div>

    <div class="panel-compact bg-slate-950/70 border border-slate-800 space-y-2.5">
      <div class="font-bold text-slate-200 text-xs">Mantenedor genérico <code>vehicle_configs</code></div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <div>
          <label for="setCfgKey" class="block text-[10px] text-slate-300 mb-0.5">Clave</label>
          <input id="setCfgKey" type="text" value="${escapeHtml(editingSettingsCfgKey || "")}" placeholder="ej: custom_thresholds" class="w-full px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div class="sm:col-span-2">
          <label for="setCfgJson" class="block text-[10px] text-slate-300 mb-0.5">Valor JSON</label>
          <textarea id="setCfgJson" rows="2" placeholder='{"nota": "valor"}' class="w-full px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono">${escapeHtml(editingJsonStr)}</textarea>
        </div>
      </div>
      <div class="flex justify-end gap-1.5">
        <button type="button" onclick="clearSettingsGenericConfigForm()" class="btn-icon-sm px-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">Limpiar</button>
        <button type="button" onclick="saveSettingsGenericConfig()" class="btn-icon-sm px-3 bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold">💾 Guardar JSON</button>
      </div>
      <div class="space-y-1.5 pt-2 border-t border-slate-800/80">
        ${configsMeta.length ? configsMeta.map((c) => {
          const isInherited = c.inherited_from && c.inherited_from !== slug;
          const preview = JSON.stringify(c.value);
          return `
            <div class="row-compact">
              <div class="min-w-0 flex-1 space-y-0.5">
                <div class="flex flex-wrap items-center gap-1">
                  <span class="font-mono font-bold text-sky-300 text-xs">${escapeHtml(c.config_key)}</span>
                  ${isInherited ? `<span class="chip-meta font-mono bg-amber-500/15 text-amber-300">de ${escapeHtml(c.inherited_from)}</span>` : ""}
                </div>
                <div class="text-[10px] font-mono text-slate-400 truncate max-w-xl">${escapeHtml(preview)}</div>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button type="button" onclick="editSettingsGenericConfig('${escapeHtml(c.config_key)}')" class="btn-icon-sm bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700" title="Editar configuración" aria-label="Editar configuración">✏️</button>
                <button type="button" onclick="deleteSettingsGenericConfig('${escapeHtml(slug)}', '${escapeHtml(c.config_key)}')" class="btn-icon-sm bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30" title="Eliminar configuración" aria-label="Eliminar configuración">🗑️</button>
              </div>
            </div>`;
        }).join("") : `<div class="text-xs text-slate-400">No hay configuraciones registradas para este vehículo.</div>`}
      </div>
    </div>`;
}

async function saveSettingsDpfConfig() {
  const slug = _getSettingsTargetSlug();
  const veh = OBDCore.ProfileStore.getVehicle(slug);
  const existing = veh?.configs?.dpf && typeof veh.configs.dpf === "object" ? { ...veh.configs.dpf } : {};
  const regenTemp = Number(document.getElementById("setDpfTempMin")?.value || 550);
  const tempPid = (document.getElementById("setDpfTempPid")?.value || "").trim().toUpperCase();
  const sootPid = (document.getElementById("setDpfSootPid")?.value || "").trim().toUpperCase();
  const statusPid = (document.getElementById("setDpfStatusPid")?.value || "").trim().toUpperCase() || null;
  const payload = {
    ...existing,
    soot_warn_pct: Number(document.getElementById("setDpfSootWarn")?.value || 50),
    soot_crit_pct: Number(document.getElementById("setDpfSootCrit")?.value || 80),
    regen_temp_min_c: regenTemp,
    temp_regen_active: regenTemp,
    soot_pid: sootPid,
    soot_sensor_id: sootPid,
    temp_pid: tempPid || null,
    status_pid: statusPid,
  };
  const res = await OBDCore.ProfileStore.upsertConfig(slug, "dpf", payload);
  if (!res.ok) return showConnAlert(res.error || "Error guardando configuración DPF.", "error");
  await refreshAfterProfileMutation(false);
  showConnAlert(`Configuración DPF guardada para '${slug}'.`, "success");
}

function editSettingsGenericConfig(key) {
  editingSettingsCfgKey = key;
  renderSettingsConfigs();
}

function clearSettingsGenericConfigForm() {
  editingSettingsCfgKey = null;
  renderSettingsConfigs();
}

async function saveSettingsGenericConfig() {
  const slug = _getSettingsTargetSlug();
  const key = (document.getElementById("setCfgKey")?.value || "").trim();
  const rawJson = (document.getElementById("setCfgJson")?.value || "").trim();
  if (!key) return showConnAlert("Ingrese una clave config_key.", "error");
  let parsed;
  try {
    parsed = JSON.parse(rawJson || "{}");
  } catch (e) {
    return showConnAlert(`JSON inválido: ${e.message}`, "error");
  }
  const res = await OBDCore.ProfileStore.upsertConfig(slug, key, parsed);
  if (!res.ok) return showConnAlert(res.error || "Error guardando configuración.", "error");
  editingSettingsCfgKey = null;
  await refreshAfterProfileMutation(key === "custom_views");
  showConnAlert(`Configuración '${key}' guardada.`, "success");
}

async function deleteSettingsGenericConfig(slug, key) {
  const meta = OBDCore.ProfileStore.getConfigsMeta(slug).find((c) => c.config_key === key);
  if (OBDCore.ProfileStore.backendAvailable && meta?.inherited_from && meta.inherited_from !== slug) {
    return showConnAlert(`La configuración '${key}' es heredada de '${meta.inherited_from}'. Selecciónelo para eliminarla.`, "info");
  }
  const confirmed = await showAppConfirm(
    `¿Eliminar la configuración "${key}" de '${slug}'?`,
    { title: "Eliminar Configuración", confirmLabel: "Eliminar", danger: true }
  );
  if (!confirmed) return;
  const res = await OBDCore.ProfileStore.deleteConfig(slug, key);
  if (!res.ok) return showConnAlert(res.error || "No se pudo eliminar la configuración.", "error");
  if (editingSettingsCfgKey === key) editingSettingsCfgKey = null;
  await refreshAfterProfileMutation(key === "custom_views");
  showConnAlert(`Configuración '${key}' eliminada.`, "success");
}

// --- 9. CONEXIONES GUARDADAS ---
function renderSettingsConnections() {
  const box = document.getElementById("settingsConnectionsBody");
  if (!box) return;
  const vehicles = OBDCore.ProfileStore.listVehicles();
  const editConn = editingSettingsConnId !== null
    ? savedConnections.find((c) => String(c.id) === String(editingSettingsConnId))
    : null;
  const isEdit = Boolean(editConn);
  const cfg = editConn?.config || {};

  box.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="min-w-0">
        <h3 class="text-sm sm:text-base font-bold text-white">🔌 Conexiones Guardadas (${savedConnections.length})</h3>
        <p class="text-[11px] text-slate-400">Cree, edite, marque como predeterminada o lance cualquier perfil.</p>
      </div>
      <button type="button" onclick="openSettingsConnectionEditor(null)" class="btn-icon-sm px-2.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold shrink-0">
        + Conexión
      </button>
    </div>

    <div class="${settingsConnFormOpen ? "" : "hidden"} panel-compact bg-slate-950/80 border border-sky-500/40 space-y-2.5">
      <div class="flex items-center justify-between">
        <span class="font-bold text-sky-300 text-xs sm:text-sm">${isEdit ? `Editar conexión: ${escapeHtml(editConn.name)}` : "Nueva conexión guardada"}</span>
        <button type="button" onclick="cancelSettingsConnectionEditor()" class="text-xs text-slate-400 hover:text-white">Cancelar</button>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <div>
          <label for="setConnName" class="block text-[10px] text-slate-300 mb-0.5">Nombre</label>
          <input id="setConnName" type="text" value="${escapeHtml(editConn?.name || "")}" placeholder="ej: Taller vLinker Wi-Fi" class="w-full px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white" />
        </div>
        <div>
          <label for="setConnTransport" class="block text-[10px] text-slate-300 mb-0.5">Transporte</label>
          <select id="setConnTransport" class="w-full px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white">
            ${[["wifi_tcp", "Wi-Fi TCP"], ["webbluetooth", "Bluetooth (BLE)"], ["webserial", "USB Serial"], ["demo", "Demo / Simulador"]].map(([val, lbl]) => `<option value="${val}" ${(editConn?.transport || "wifi_tcp") === val ? "selected" : ""}>${lbl}</option>`).join("")}
          </select>
        </div>
        <div>
          <label for="setConnVehicle" class="block text-[10px] text-slate-300 mb-0.5">Vehículo asociado</label>
          <select id="setConnVehicle" class="w-full px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white">
            <option value="">(Sin vehículo fijo)</option>
            ${vehicles.map((v) => `<option value="${escapeHtml(v.slug)}" ${(editConn?.vehicle_slug || "") === v.slug ? "selected" : ""}>${escapeHtml(v.name || v.slug)}</option>`).join("")}
          </select>
        </div>
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <div>
          <label for="setConnHost" class="block text-[10px] text-slate-300 mb-0.5">Host / IP</label>
          <input id="setConnHost" type="text" value="${escapeHtml(editConn?.host || AppSettings.get("defaultWifiIp"))}" placeholder="192.168.0.10" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setConnPort" class="block text-[10px] text-slate-300 mb-0.5">Puerto TCP</label>
          <input id="setConnPort" type="number" value="${escapeHtml(editConn?.port ?? AppSettings.get("defaultWifiPort"))}" placeholder="35000" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setConnBaud" class="block text-[10px] text-slate-300 mb-0.5">Velocidad (baud)</label>
          <input id="setConnBaud" type="number" value="${escapeHtml(editConn?.baud_rate ?? AppSettings.get("defaultSerialBaud"))}" placeholder="38400" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setConnFilter" class="block text-[10px] text-slate-300 mb-0.5">Filtro BLE</label>
          <input id="setConnFilter" type="text" value="${escapeHtml(editConn?.device_filter || "")}" placeholder="V-LINK" class="w-full px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <input id="setConnBleSvc" type="text" value="${escapeHtml(cfg.service_uuid || "")}" placeholder="BLE Service UUID (opcional)" class="px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        <input id="setConnBleNot" type="text" value="${escapeHtml(cfg.notify_uuid || "")}" placeholder="BLE Notify UUID (opcional)" class="px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        <input id="setConnBleWrt" type="text" value="${escapeHtml(cfg.write_uuid || "")}" placeholder="BLE Write UUID (opcional)" class="px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <label class="flex items-center gap-2 cursor-pointer text-xs text-slate-200">
          <input id="setConnDefault" type="checkbox" ${editConn?.is_default ? "checked" : ""} class="accent-amber-400 w-4 h-4" />
          <span>Predeterminada (⭐)</span>
        </label>
        <div class="flex gap-1.5">
          <button type="button" onclick="cancelSettingsConnectionEditor()" class="btn-icon-sm px-3 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">Cancelar</button>
          <button type="button" onclick="saveSettingsConnection()" class="btn-icon-sm px-3 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold">💾 Guardar</button>
        </div>
      </div>
    </div>

    <div class="space-y-1.5">
      ${savedConnections.length ? savedConnections.map((c) => {
        const icon = c.transport === "webbluetooth" ? "🔵" : c.transport === "webserial" ? "🔌" : c.transport === "demo" ? "🎮" : "📡";
        const detail = c.transport === "wifi_tcp"
          ? `${c.host || "192.168.0.10"}:${c.port || 35000}`
          : (c.transport === "webserial" ? `${c.baud_rate || 38400} baud` : (c.device_filter ? `Filtro: ${c.device_filter}` : c.transport));
        return `
          <div class="row-compact${c.is_default ? " is-active" : ""}">
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex flex-wrap items-center gap-1">
                <span>${icon}</span>
                <span class="font-bold text-white text-xs truncate">${escapeHtml(c.name)}</span>
                ${c.is_default ? `<span class="chip-meta font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40">⭐ Predeterminada</span>` : ""}
                <span class="chip-meta font-mono bg-slate-800 text-sky-300">${escapeHtml(c.transport)}</span>
              </div>
              <div class="text-[10px] font-mono text-slate-400 truncate">
                ${escapeHtml(detail)}${c.vehicle_slug ? ` • ${escapeHtml(c.vehicle_slug)}` : ""}
              </div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button type="button" onclick="connectFromSettingsConnection('${escapeHtml(String(c.id))}')" class="btn-icon-sm px-2.5 bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold" title="Conectar" aria-label="Conectar">⚡ Conectar</button>
              <button type="button" onclick="openSettingsConnectionEditor('${escapeHtml(String(c.id))}')" class="btn-icon-sm bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700" title="Editar conexión" aria-label="Editar conexión">✏️</button>
              <button type="button" onclick="deleteConnectionFromSettings('${escapeHtml(String(c.id))}')" class="btn-icon-sm bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30" title="Eliminar conexión" aria-label="Eliminar conexión">🗑️</button>
            </div>
          </div>`;
      }).join("") : `<div class="panel-compact text-center text-slate-400 bg-slate-950/60 border border-slate-800">No hay conexiones guardadas.</div>`}
    </div>`;
}

function openSettingsConnectionEditor(connId = null) {
  editingSettingsConnId = connId;
  settingsConnFormOpen = true;
  renderSettingsConnections();
}

function cancelSettingsConnectionEditor() {
  editingSettingsConnId = null;
  settingsConnFormOpen = false;
  renderSettingsConnections();
}

async function saveSettingsConnection() {
  const name = (document.getElementById("setConnName")?.value || "").trim();
  if (!name) return showConnAlert("Ingrese un nombre para la conexión.", "error");
  const transport = document.getElementById("setConnTransport")?.value || "wifi_tcp";
  const isDefault = Boolean(document.getElementById("setConnDefault")?.checked);
  const payload = {
    name,
    transport,
    host: transport === "wifi_tcp" ? (document.getElementById("setConnHost")?.value.trim() || "192.168.0.10") : null,
    port: transport === "wifi_tcp" ? Number(document.getElementById("setConnPort")?.value || 35000) : null,
    baud_rate: transport === "webserial" ? Number(document.getElementById("setConnBaud")?.value || 38400) : null,
    device_filter: transport === "webbluetooth" ? (document.getElementById("setConnFilter")?.value.trim() || null) : null,
    vehicle_slug: document.getElementById("setConnVehicle")?.value || null,
    is_default: isDefault ? 1 : 0,
    config: transport === "webbluetooth" ? {
      service_uuid: document.getElementById("setConnBleSvc")?.value.trim() || "",
      notify_uuid: document.getElementById("setConnBleNot")?.value.trim() || "",
      write_uuid: document.getElementById("setConnBleWrt")?.value.trim() || "",
    } : {},
  };

  if (OBDCore.ProfileStore.backendAvailable) {
    try {
      const isExistingSql = editingSettingsConnId !== null && /^\d+$/.test(String(editingSettingsConnId));
      const res = await apiFetchJson(
        isExistingSql ? `/api/connections/${editingSettingsConnId}` : "/api/connections",
        { method: isExistingSql ? "PUT" : "POST", body: JSON.stringify(payload) }
      );
      if (!res.ok || !res.data?.ok) {
        return showConnAlert(res.data?.error || "Error guardando conexión.", "error");
      }
      editingSettingsConnId = null;
      settingsConnFormOpen = false;
      await loadSavedConnections();
      renderSettingsConnections();
      showConnAlert(`Conexión '${name}' guardada en SQLite.`, "success");
      return;
    } catch (e) {
      return showConnAlert(`Error guardando conexión: ${e.message}`, "error");
    }
  }

  let list = [...savedConnections];
  if (isDefault) list = list.map((c) => ({ ...c, is_default: 0 }));
  const localId = editingSettingsConnId !== null ? String(editingSettingsConnId) : ("local_" + Date.now());
  const nextObj = { ...payload, id: localId };
  const idx = list.findIndex((c) => String(c.id) === localId);
  if (idx >= 0) list[idx] = nextObj;
  else list.push(nextObj);
  savedConnections = list;
  try { localStorage.setItem(LOCAL_CONNECTIONS_KEY, JSON.stringify(savedConnections)); } catch (_) {}
  renderSavedConnections();
  editingSettingsConnId = null;
  settingsConnFormOpen = false;
  renderSettingsConnections();
  showConnAlert(`Conexión '${name}' guardada localmente.`, "success");
}

async function connectFromSettingsConnection(connId) {
  closeSettingsModal();
  await connectSavedConnection(connId);
}

async function deleteConnectionFromSettings(connId) {
  const c = savedConnections.find((x) => String(x.id) === String(connId));
  if (!c) return;
  const confirmed = await showAppConfirm(
    `¿Eliminar la conexión guardada "${c.name}"?`,
    { title: "Eliminar Conexión", confirmLabel: "Eliminar", danger: true }
  );
  if (!confirmed) return;
  await deleteSavedConnection(connId);
  if (String(editingSettingsConnId) === String(connId)) {
    editingSettingsConnId = null;
    settingsConnFormOpen = false;
  }
  renderSettingsConnections();
}

// --- 10. SESIONES, DATOS Y RESPALDO ---
function _formatApkCheckedLabel(ts) {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch (_) {
    return "";
  }
}

function buildApkSettingsCardContent(state = apkReleaseState) {
  const s = state || {};
  const status = s.status || "idle";
  const isChecking = status === "checking";
  const hasUpdate = Boolean(s.hasUpdate);
  const installedV = s.installedVersion || appMetaState.versionName || "1.0.0";
  const installedCode = s.installedCode || appMetaState.versionCode || 1;
  const installedCommit = s.installedCommit && s.installedCommit !== "local"
    ? s.installedCommit
    : (appMetaState.commit && appMetaState.commit !== "local" ? appMetaState.commit : "");
  const installedMetaParts = [`build ${installedCode}`];
  if (installedCommit) installedMetaParts.push(installedCommit);

  const latestV = s.latestVersion ? `v${s.latestVersion}` : (isChecking ? "Consultando..." : (s.source === "local" ? `v${installedV}` : "--"));
  const latestMetaParts = [];
  if (s.latestCommit && s.latestCommit !== "local") latestMetaParts.push(s.latestCommit);
  if (Number.isFinite(Number(s.latestSizeBytes)) && Number(s.latestSizeBytes) > 0) {
    latestMetaParts.push(`${(Number(s.latestSizeBytes) / (1024 * 1024)).toFixed(1)} MB`);
  }
  if (!latestMetaParts.length && s.source === "local") {
    latestMetaParts.push("Solo copia local");
  } else if (!latestMetaParts.length && status === "error") {
    latestMetaParts.push("Sin conexión");
  }

  let cardClasses = "panel-compact rounded-xl border space-y-2.5 transition-colors bg-slate-950/70 border-emerald-500/30";
  let badgeHtml = `<span class="chip-meta shrink-0 bg-slate-800 text-slate-300 border border-slate-700">Sin comprobar</span>`;
  if (status === "update_available") {
    cardClasses = "panel-compact rounded-xl border space-y-2.5 transition-colors bg-emerald-950/30 border-emerald-500/60";
    badgeHtml = `<span class="chip-meta shrink-0 bg-emerald-500/20 text-emerald-300 border border-emerald-500/45 font-bold">Nueva versión</span>`;
  } else if (status === "up_to_date") {
    cardClasses = "panel-compact rounded-xl border space-y-2.5 transition-colors bg-slate-950/70 border-emerald-500/35";
    badgeHtml = `<span class="chip-meta shrink-0 bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-semibold">Al día</span>`;
  } else if (isChecking) {
    cardClasses = "panel-compact rounded-xl border space-y-2.5 transition-colors bg-slate-950/70 border-sky-500/40";
    badgeHtml = `<span class="chip-meta shrink-0 bg-sky-500/15 text-sky-300 border border-sky-500/35 font-semibold">Verificando...</span>`;
  } else if (status === "error") {
    cardClasses = "panel-compact rounded-xl border space-y-2.5 transition-colors bg-amber-950/20 border-amber-500/40";
    badgeHtml = `<span class="chip-meta shrink-0 bg-amber-500/20 text-amber-300 border border-amber-500/40 font-semibold">Sin verificar</span>`;
  }

  const downloadCls = hasUpdate
    ? "btn-icon-sm min-h-[40px] sm:min-h-[34px] px-3 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold shadow flex-1 sm:flex-initial"
    : "btn-icon-sm min-h-[40px] sm:min-h-[34px] px-3 bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/35 flex-1 sm:flex-initial";
  const downloadLabel = hasUpdate
    ? (s.latestVersion ? `Actualizar a v${escapeHtml(s.latestVersion)}` : "Actualizar APK")
    : "Descargar APK";

  const checkedTime = _formatApkCheckedLabel(s.checkedAt);
  let footnoteHtml = "";
  if (s.error) {
    footnoteHtml = `<div class="text-[11px] text-amber-300 leading-snug break-words">${escapeHtml(s.error)}</div>`;
  } else if (checkedTime) {
    footnoteHtml = `<div class="text-[10px] font-mono text-slate-400">Última verificación: ${escapeHtml(checkedTime)}</div>`;
  }

  const installedLabel = s.isNative ? "Instalada" : "Versión actual";
  const latestValClass = hasUpdate
    ? "font-mono font-bold text-sm text-emerald-300 break-words leading-tight"
    : "font-mono font-bold text-sm text-white break-words leading-tight";

  return {
    cardClasses,
    innerHtml: `
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="font-bold text-white text-xs flex items-center gap-1.5 min-w-0">
          <span aria-hidden="true">📱</span>
          <span>App Android (APK)</span>
        </div>
        ${badgeHtml}
      </div>

      <div id="apkSettingsMeta" class="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <div class="min-w-0 rounded-lg bg-slate-900/70 border border-slate-800 px-2.5 py-2">
          <div class="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">${installedLabel}</div>
          <div class="font-mono font-bold text-sm text-white break-words leading-tight mt-0.5">v${escapeHtml(installedV)}</div>
          <div class="text-[11px] font-mono text-slate-400 break-words leading-snug mt-0.5">${escapeHtml(installedMetaParts.join(" • "))}</div>
        </div>
        <div class="min-w-0 rounded-lg bg-slate-900/70 border ${hasUpdate ? "border-emerald-500/50" : "border-slate-800"} px-2.5 py-2">
          <div class="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">Última disponible</div>
          <div class="${latestValClass} mt-0.5">${escapeHtml(latestV)}</div>
          <div class="text-[11px] font-mono text-slate-400 break-words leading-snug mt-0.5">${escapeHtml(latestMetaParts.join(" • ") || "—")}</div>
        </div>
      </div>

      ${footnoteHtml}

      <div class="flex flex-wrap items-center gap-2">
        <a id="btnDownloadApkSettings" href="${escapeHtml(s.href || "./downloads/obd2-studio-debug.apk")}" download="${escapeHtml(s.filename || "obd2-studio-debug.apk")}" class="${downloadCls}">
          <span aria-hidden="true">⬇️</span> ${downloadLabel}
        </a>
        <button type="button" id="btnCheckApkUpdates" onclick="manualCheckApkUpdates()" ${isChecking ? "disabled" : ""} class="btn-icon-sm min-h-[40px] sm:min-h-[34px] px-3 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex-1 sm:flex-initial disabled:opacity-60 disabled:cursor-wait">
          <svg class="w-3.5 h-3.5 shrink-0 ${isChecking ? "animate-spin" : ""}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
          <span>${isChecking ? "Verificando..." : "Verificar"}</span>
        </button>
      </div>`,
  };
}

function renderApkSettingsCard() {
  const card = document.getElementById("apkSettingsCard");
  if (!card) return;
  const rendered = buildApkSettingsCardContent(apkReleaseState);
  card.className = rendered.cardClasses;
  card.innerHTML = rendered.innerHtml;
  applyApkLinkToElement(document.getElementById("btnDownloadApkSettings"));
}

async function renderSettingsDataBackup() {
  const box = document.getElementById("settingsDataBackupBody");
  if (!box) return;
  box.innerHTML = `<div class="text-xs text-sky-300 p-4 text-center">Cargando sesiones, almacenamiento e información del sistema...</div>`;

  let sessions = [];
  if (OBDCore.ProfileStore.backendAvailable) {
    try {
      const res = await apiFetchJson("/api/sessions?limit=50");
      if (res.ok && Array.isArray(res.data?.sessions)) {
        sessions = res.data.sessions;
      }
    } catch (_) {}
  }
  cachedSettingsSessions = sessions;

  const recordings = window.OBDStorage ? await OBDStorage.listRecordings() : [];
  const totalSamples = recordings.reduce((acc, r) => acc + (r.rows?.length || 0), 0);

  const swStatus = ("serviceWorker" in navigator)
    ? (navigator.serviceWorker.controller ? "Activo (sin conexión listo)" : "Registrado")
    : "No soportado";
  const vehicles = OBDCore.ProfileStore.listVehicles();
  const editSession = editingSettingsSessionId !== null
    ? sessions.find((s) => s.id === editingSettingsSessionId)
    : null;
  let editSummary = {};
  if (editSession?.summary_json) {
    try { editSummary = JSON.parse(editSession.summary_json) || {}; } catch (_) {}
  }
  const apkCard = buildApkSettingsCardContent(apkReleaseState);

  box.innerHTML = `
    <div>
      <h3 class="text-sm sm:text-base font-bold text-white">💾 Sesiones, Datos Locales y Respaldo</h3>
      <p class="text-[11px] text-slate-400">Administre sesiones SQLite, grabaciones IndexedDB, APK Android y respaldos JSON.</p>
    </div>

    <!-- Descarga y actualización App Android (APK) -->
    <div id="apkSettingsCard" class="${apkCard.cardClasses}">
      ${apkCard.innerHtml}
    </div>

    <!-- Sesiones SQLite -->
    <div class="panel-compact bg-slate-950/70 border border-slate-800 space-y-2.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="font-bold text-slate-200 text-xs">🗄️ Sesiones de Diagnóstico SQLite (${sessions.length})</div>
        <button type="button" onclick="renderSettingsDataBackup()" class="btn-icon-sm px-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700" title="Actualizar sesiones" aria-label="Actualizar sesiones">🔄 Actualizar</button>
      </div>
      ${editSession ? `
        <div class="panel-compact bg-slate-900 border border-sky-500/40 space-y-2">
          <div class="flex items-center justify-between">
            <span class="font-bold text-sky-300 text-xs">Editar Sesión #${editSession.id}</span>
            <button type="button" onclick="cancelSettingsSessionEdit()" class="text-xs text-slate-400 hover:text-white">Cancelar</button>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div>
              <label for="setSesLabel" class="block text-[10px] text-slate-300 mb-0.5">Etiqueta</label>
              <input id="setSesLabel" type="text" value="${escapeHtml(editSummary.label || "")}" placeholder="ej: Revisión en ruta" class="w-full px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white" />
            </div>
            <div>
              <label for="setSesVin" class="block text-[10px] text-slate-300 mb-0.5">VIN</label>
              <input id="setSesVin" type="text" value="${escapeHtml(editSession.vin || "")}" placeholder="VIN" class="w-full px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white font-mono uppercase" />
            </div>
            <div>
              <label for="setSesVehicle" class="block text-[10px] text-slate-300 mb-0.5">Vehículo</label>
              <select id="setSesVehicle" class="w-full px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white">
                <option value="">(Sin vehículo)</option>
                ${vehicles.map((v) => `<option value="${escapeHtml(v.slug)}" ${editSession.vehicle_slug === v.slug ? "selected" : ""}>${escapeHtml(v.name || v.slug)}</option>`).join("")}
              </select>
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div class="sm:col-span-2">
              <label for="setSesNotes" class="block text-[10px] text-slate-300 mb-0.5">Notas</label>
              <input id="setSesNotes" type="text" value="${escapeHtml(editSummary.notes || "")}" placeholder="Observaciones del diagnóstico" class="w-full px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white" />
            </div>
            <div>
              <label for="setSesStatus" class="block text-[10px] text-slate-300 mb-0.5">Estado</label>
              <select id="setSesStatus" class="w-full px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white">
                ${["active", "closed"].map((st) => `<option value="${st}" ${editSession.status === st ? "selected" : ""}>${st}</option>`).join("")}
              </select>
            </div>
          </div>
          <div class="flex justify-end gap-1.5">
            <button type="button" onclick="cancelSettingsSessionEdit()" class="btn-icon-sm px-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">Cancelar</button>
            <button type="button" onclick="saveSettingsSessionEdit(${editSession.id})" class="btn-icon-sm px-3 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold">💾 Guardar</button>
          </div>
        </div>
      ` : ""}
      ${!OBDCore.ProfileStore.backendAvailable
        ? `<div class="text-xs text-slate-400">Servidor SQLite no conectado.</div>`
        : sessions.length
          ? `<div class="space-y-1 max-h-60 overflow-y-auto pr-1">
              ${sessions.map((s) => {
                let sMeta = {};
                try { sMeta = JSON.parse(s.summary_json || "{}") || {}; } catch (_) {}
                return `
                  <div class="row-compact">
                    <div class="min-w-0 flex-1 space-y-0.5">
                      <div class="flex flex-wrap items-center gap-1">
                        <span class="font-bold text-white text-xs">#${s.id}</span>
                        ${sMeta.label ? `<span class="chip-meta bg-emerald-500/15 text-emerald-300 font-bold">${escapeHtml(sMeta.label)}</span>` : ""}
                        <span class="chip-meta bg-sky-500/15 text-sky-300 font-mono">${escapeHtml(s.vehicle_slug || "--")}</span>
                        <span class="chip-meta bg-slate-800 text-slate-300 font-mono">${escapeHtml(s.mode)} • ${escapeHtml(s.status)}</span>
                        ${s.vin ? `<span class="chip-meta bg-purple-500/15 text-purple-300 font-mono">${escapeHtml(s.vin)}</span>` : ""}
                      </div>
                      <div class="text-[10px] font-mono text-slate-400 truncate">
                        ${escapeHtml((s.started_at || "").slice(0, 19).replace("T", " "))} • ${s.raw_count || 0} tramas • ${s.sample_count || 0} muestras${sMeta.notes ? ` • "${escapeHtml(sMeta.notes)}"` : ""}
                      </div>
                    </div>
                    <div class="flex items-center gap-1 shrink-0">
                      <button type="button" onclick="editSettingsSession(${s.id})" class="btn-icon-sm bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700" title="Editar sesión" aria-label="Editar sesión">✏️</button>
                      <button type="button" onclick="deleteSettingsSession(${s.id})" class="btn-icon-sm bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30" title="Eliminar sesión" aria-label="Eliminar sesión">🗑️</button>
                    </div>
                  </div>`;
              }).join("")}
            </div>`
          : `<div class="text-xs text-slate-400">No hay sesiones registradas en SQLite.</div>`}
    </div>

    <!-- IndexedDB & Limpieza -->
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <div class="panel-compact bg-slate-950/70 border border-slate-800 space-y-2">
        <div class="font-bold text-slate-200 text-xs">📁 Grabaciones Locales (IndexedDB)</div>
        <div class="text-[11px] font-mono text-slate-400">Sesiones: <strong class="text-white">${recordings.length}</strong> • Muestras: <strong class="text-white">${totalSamples}</strong></div>
        <button type="button" onclick="clearStoredRecordingsFromSettings()" class="btn-icon-sm px-2.5 bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/30">🗑️ Borrar grabaciones</button>
      </div>

      <div class="panel-compact bg-slate-950/70 border border-slate-800 space-y-2">
        <div class="font-bold text-slate-200 text-xs">🧹 Limpieza y Valores de Fábrica</div>
        <div class="flex flex-wrap gap-1.5">
          <button type="button" onclick="clearTerminalHistoryFromSettings()" class="btn-icon-sm px-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">🧹 Limpiar terminal (${termHistory.length})</button>
          <button type="button" onclick="resetAppSettingsFromUI()" class="btn-icon-sm px-2.5 bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/30">↺ Restablecer ajustes</button>
        </div>
      </div>
    </div>

    <!-- Respaldo Completo JSON -->
    <div class="panel-compact bg-slate-950/70 border border-slate-800 flex flex-wrap items-center justify-between gap-2.5">
      <div class="min-w-0 flex-1">
        <div class="font-bold text-white text-xs">📦 Respaldo Completo (JSON)</div>
        <div class="text-[10px] text-slate-400">Exporta o restaura preferencias, perfiles locales, visores y conexiones.</div>
      </div>
      <div class="flex flex-wrap items-center gap-1.5 shrink-0">
        <button type="button" onclick="exportFullBackupJson()" class="btn-icon-sm px-2.5 bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold">⬇️ Exportar JSON</button>
        <label class="btn-icon-sm px-2.5 bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30 cursor-pointer">
          ⬆️ Importar JSON
          <input type="file" accept=".json" onchange="importFullBackupJson(event)" class="hidden" />
        </label>
      </div>
    </div>

    <!-- Info App -->
    <div class="panel-compact bg-slate-950/60 border border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-slate-400">
      <span>OBD2 Studio v${escapeHtml(appMetaState.versionName || "1.0.0")} (build ${escapeHtml(appMetaState.versionCode || 1)} • ${escapeHtml(appMetaState.commit || "local")})</span>
      <span>Modo: <strong class="${OBDCore.ProfileStore.backendAvailable ? "text-emerald-300" : "text-sky-300"}">${OBDCore.ProfileStore.backendAvailable ? "Servidor SQLite" : "PWA sin conexión"}</strong> • SW: ${escapeHtml(swStatus)}</span>
    </div>`;

  applyApkLinkToElement(document.getElementById("btnDownloadApkSettings"));
}

function editSettingsSession(sessionId) {
  editingSettingsSessionId = sessionId;
  renderSettingsDataBackup();
}

function cancelSettingsSessionEdit() {
  editingSettingsSessionId = null;
  renderSettingsDataBackup();
}

async function saveSettingsSessionEdit(sessionId) {
  const payload = {
    label: document.getElementById("setSesLabel")?.value.trim() || "",
    notes: document.getElementById("setSesNotes")?.value.trim() || "",
    vin: document.getElementById("setSesVin")?.value.trim().toUpperCase() || null,
    vehicle_slug: document.getElementById("setSesVehicle")?.value || null,
    status: document.getElementById("setSesStatus")?.value || "closed",
  };
  try {
    const res = await apiFetchJson(`/api/sessions/${sessionId}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    if (!res.ok || !res.data?.ok) {
      return showConnAlert(res.data?.error || "Error actualizando sesión.", "error");
    }
    editingSettingsSessionId = null;
    await refreshSqliteSessions();
    await renderSettingsDataBackup();
    showConnAlert(`Sesión #${sessionId} actualizada.`, "success");
  } catch (e) {
    showConnAlert(`Error actualizando sesión: ${e.message}`, "error");
  }
}

async function deleteSettingsSession(sessionId) {
  const confirmed = await showAppConfirm(
    `¿Eliminar permanentemente la sesión SQLite #${sessionId} y todas sus tramas y muestras?`,
    { title: "Eliminar Sesión", confirmLabel: "Eliminar", danger: true }
  );
  if (!confirmed) return;
  try {
    const res = await apiFetchJson(`/api/sessions/${sessionId}`, { method: "DELETE" });
    if (!res.ok || !res.data?.ok) {
      return showConnAlert(res.data?.error || "No se pudo eliminar la sesión.", "error");
    }
    if (editingSettingsSessionId === sessionId) editingSettingsSessionId = null;
    await refreshSqliteSessions();
    await renderSettingsDataBackup();
    showConnAlert(`Sesión #${sessionId} eliminada.`, "success");
  } catch (e) {
    showConnAlert(`Error eliminando sesión: ${e.message}`, "error");
  }
}

async function clearStoredRecordingsFromSettings() {
  await clearAllStoredRecordings();
  await renderSettingsDataBackup();
}

async function clearTerminalHistoryFromSettings() {
  const ok = await showAppConfirm("¿Limpiar el historial de comandos de la Terminal?", {
    title: "Limpiar historial",
    confirmLabel: "Limpiar",
    danger: true,
  });
  if (!ok) return;
  termHistory = [];
  termHistoryIdx = -1;
  try { localStorage.removeItem(TERM_HISTORY_KEY); } catch (_) {}
  renderSettingsDataBackup();
  showConnAlert("Historial de terminal limpiado.", "success");
}

async function resetAppSettingsFromUI() {
  const ok = await showAppConfirm(
    "¿Restaurar todas las preferencias de apariencia, sonidos, polling y red a sus valores de fábrica?",
    { title: "Restablecer Ajustes", confirmLabel: "Restablecer", danger: true }
  );
  if (!ok) return;
  AppSettings.reset();
  renderSettingsDataBackup();
  showConnAlert("Configuraciones restauradas a valores predeterminados.", "success");
}

function exportFullBackupJson() {
  const safeParse = (k, fallback) => {
    try {
      const v = JSON.parse(localStorage.getItem(k) || "null");
      return v ?? fallback;
    } catch (_) {
      return fallback;
    }
  };
  const backup = {
    app: "obd2-studio",
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: AppSettings.data,
    activeVehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
    localCustomProfiles: safeParse("obd2_local_custom_profiles", {}),
    localDeletedProfiles: safeParse("obd2_local_deleted_profiles", []),
    customViews,
    savedConnections: safeParse(LOCAL_CONNECTIONS_KEY, savedConnections),
    termHistory,
  };
  const stamp = new Date().toISOString().slice(0, 10);
  triggerDownload(`obd2_studio_backup_${stamp}.json`, JSON.stringify(backup, null, 2), "application/json");
  showConnAlert("Respaldo completo JSON descargado.", "success");
}

function importFullBackupJson(ev) {
  const file = ev?.target?.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = JSON.parse(reader.result);
      if (!parsed || typeof parsed !== "object" || parsed.app !== "obd2-studio") {
        throw new Error("Archivo de respaldo no reconocido.");
      }
      const ok = await showAppConfirm(
        "¿Restaurar ajustes, perfiles locales, visores y conexiones desde este respaldo?",
        { title: "Importar Respaldo", confirmLabel: "Restaurar" }
      );
      if (!ok) return;

      if (parsed.settings && typeof parsed.settings === "object") {
        AppSettings.replaceAll(parsed.settings);
      }
      if (parsed.localCustomProfiles && typeof parsed.localCustomProfiles === "object") {
        localStorage.setItem("obd2_local_custom_profiles", JSON.stringify(parsed.localCustomProfiles));
      }
      if (Array.isArray(parsed.localDeletedProfiles)) {
        localStorage.setItem("obd2_local_deleted_profiles", JSON.stringify(parsed.localDeletedProfiles));
      }
      if (Array.isArray(parsed.customViews)) {
        customViews = parsed.customViews;
        activeCustomViewId = customViews[0]?.id || null;
        await saveCustomViews();
      }
      if (Array.isArray(parsed.savedConnections)) {
        localStorage.setItem(LOCAL_CONNECTIONS_KEY, JSON.stringify(parsed.savedConnections));
      }
      // Compatibility: silently ignore legacy parsed.checklist if present
      if (Array.isArray(parsed.termHistory)) {
        termHistory = parsed.termHistory.slice(-60);
        localStorage.setItem(TERM_HISTORY_KEY, JSON.stringify(termHistory));
      }
      if (parsed.activeVehicleSlug) {
        localStorage.setItem("obd2_active_vehicle_slug", parsed.activeVehicleSlug);
      }

      await OBDCore.ProfileStore.init(getApiPrefix());
      if (parsed.activeVehicleSlug && OBDCore.ProfileStore.getVehicle(parsed.activeVehicleSlug)) {
        await OBDCore.ProfileStore.setActiveVehicle(parsed.activeVehicleSlug);
      }
      await loadSavedConnections();
      await refreshAfterProfileMutation(true);
      renderCustomViewTabs();
      showConnAlert("Respaldo restaurado correctamente.", "success");
    } catch (e) {
      showConnAlert(`Error importando respaldo: ${e.message}`, "error");
    } finally {
      if (ev?.target) ev.target.value = "";
    }
  };
  reader.readAsText(file);
}
