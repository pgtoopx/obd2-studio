/**
 * OBD2 Studio — Main Application Orchestrator
 * Navigation (5 primary tabs + sub-tabs), Active Vehicle Bar, Profile Modal & Startup.
 */

const MAIN_TABS = ["monitor", "diagnostics", "terminal", "sessions", "explore"];
const SUB_TAB_MAP = {
  diagnostics: ["modules", "readiness", "dids"],
  sessions: ["recordings", "cloud", "rawbus", "applogs"],
  explore: ["signals", "views"],
};

let editingVehicleSlug = null;
let cloneSourceVehicleSlug = null;

// =========================================================
// NAVIGATION (MAIN TABS & SUB-TABS)
// =========================================================
function _syncLocationHash(mainTab, subTab = null) {
  try {
    const nextHash = subTab ? `#${mainTab}/${subTab}` : `#${mainTab}`;
    if (window.location.hash !== nextHash) {
      history.replaceState(null, "", nextHash);
    }
  } catch (_) {}
}

function _applyHashRoute(hashStr = window.location.hash) {
  const raw = String(hashStr || "").replace(/^#\/?/, "").trim();
  if (!raw) return false;
  const [m, s] = raw.split("/");
  if (!MAIN_TABS.includes(m)) return false;
  switchMainTab(m, { skipHash: true });
  if (s && SUB_TAB_MAP[m]?.includes(s)) {
    switchSubTab(m, s, { skipHash: true });
  }
  return true;
}

function switchTab(tabId) {
  return switchMainTab(tabId);
}

function switchMainTab(tab, opts = {}) {
  const legacyMap = {
    post_assembly: { main: "monitor" },
    modules_functions: { main: "diagnostics", sub: "modules" },
    all_sensors: { main: "explore", sub: "signals" },
    custom_views: { main: "explore", sub: "views" },
    recordings: { main: "sessions", sub: "recordings" },
  };

  let targetMain = tab;
  let targetSub = null;
  if (legacyMap[tab]) {
    targetMain = legacyMap[tab].main;
    targetSub = legacyMap[tab].sub || null;
  }
  if (!MAIN_TABS.includes(targetMain)) targetMain = "monitor";

  const policy = OBDCore.getUiSurfacePolicy?.(connectionMode);
  if (policy && !policy.visibleTabs.includes(targetMain)) {
    targetMain = policy.defaultTab || "sessions";
    targetSub = policy.defaultSubTab?.[targetMain] || targetSub;
    if (!opts.silentRedirect && typeof showConnAlert === "function") {
      showConnAlert("Esa pestaña solo está disponible en modo OBD2 Completo. Usa «Cambiar a OBD2» para acceder.", "info");
    }
  }

  activeTab = targetMain;
  MAIN_TABS.forEach((t) => {
    document.getElementById(`tab_${t}`)?.classList.toggle("hidden", t !== targetMain);
    const isActive = t === targetMain;
    const btn = document.getElementById(`nav_${t}`);
    if (btn) {
      const wasActive = btn.getAttribute("aria-selected") === "true";
      if (wasActive !== isActive) {
        const wasHidden = btn.classList.contains("hidden");
        btn.setAttribute("aria-selected", String(isActive));
        btn.className = (isActive
          ? "px-3.5 py-1.5 rounded-xl text-sm font-bold whitespace-nowrap transition bg-sky-500 text-slate-950 shadow"
          : "px-3.5 py-1.5 rounded-xl text-sm font-bold whitespace-nowrap transition text-slate-300 hover:bg-slate-800 bg-slate-900/60")
          + (wasHidden ? " hidden" : "");
      }
    }
    const mBtn = document.getElementById(`mnav_${t}`);
    if (mBtn) {
      const wasActiveM = mBtn.getAttribute("aria-selected") === "true";
      if (wasActiveM !== isActive) {
        const wasHiddenM = mBtn.classList.contains("hidden");
        mBtn.setAttribute("aria-selected", String(isActive));
        mBtn.className = (isActive
          ? "min-h-[44px] min-w-0 px-0.5 flex flex-col items-center justify-center rounded-xl text-[10px] sm:text-[11px] font-bold transition bg-sky-500/20 text-sky-300 border border-sky-500/40"
          : "min-h-[44px] min-w-0 px-0.5 flex flex-col items-center justify-center rounded-xl text-[10px] sm:text-[11px] font-semibold transition text-slate-400 hover:text-slate-200")
          + (wasHiddenM ? " hidden" : "");
      }
    }
  });

  if (SUB_TAB_MAP[targetMain]) {
    switchSubTab(targetMain, targetSub || activeSubTabs[targetMain], opts);
  } else if (!opts.skipHash) {
    _syncLocationHash(targetMain, null);
  }
  if (targetMain === "monitor") {
    drawThermalChart();
  } else if (targetMain === "terminal") {
    if (typeof updateTerminalModeUI === "function") updateTerminalModeUI();
    initTerminalSuggestions();
  }
}

function applyConnectionModeUI() {
  const policy = OBDCore.getUiSurfacePolicy
    ? OBDCore.getUiSurfacePolicy(connectionMode)
    : {
        isCanMode: false,
        isListenOnly: false,
        visibleTabs: MAIN_TABS,
        defaultTab: "monitor",
        defaultSubTab: {},
        showBatteryBadge: true,
        showPollBadge: true,
        showVehicleInfoBar: connectionMode === "obd2_full",
        showCanBanner: false,
        badgeLabel: "OBD2",
      };

  const visibleSet = new Set(policy.visibleTabs || MAIN_TABS);
  MAIN_TABS.forEach((t) => {
    const show = visibleSet.has(t);
    document.getElementById(`nav_${t}`)?.classList.toggle("hidden", !show);
    document.getElementById(`mnav_${t}`)?.classList.toggle("hidden", !show);
  });

  const mobileGrid = document.getElementById("mobileBottomNavGrid");
  if (mobileGrid) {
    const colCount = visibleSet.size + 1; // + Config
    const nextGridCls = colCount === 3
      ? "grid grid-cols-3 gap-0.5 px-1 py-1"
      : "grid grid-cols-6 gap-0.5 px-1 py-1";
    if (mobileGrid.className !== nextGridCls) mobileGrid.className = nextGridCls;
  }

  document.getElementById("batBadge")?.classList.toggle("hidden", !policy.showBatteryBadge);
  document.getElementById("pollBadge")?.classList.toggle("hidden", !policy.showPollBadge);
  document.getElementById("btnMatchVin")?.classList.toggle("hidden", policy.isCanMode);

  const modeBadge = document.getElementById("connModeBadge");
  if (modeBadge) {
    if (connectionMode === "disconnected") {
      modeBadge.classList.add("hidden");
    } else {
      modeBadge.classList.remove("hidden");
      modeBadge.innerText = policy.badgeLabel;
      modeBadge.className = policy.isCanMode
        ? (policy.isListenOnly
            ? "inline-flex items-center px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold bg-amber-500/20 text-amber-200 border border-amber-500/40 shrink-0"
            : "inline-flex items-center px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold bg-indigo-500/20 text-indigo-200 border border-indigo-500/40 shrink-0")
        : "inline-flex items-center px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold bg-sky-500/15 text-sky-300 border border-sky-500/35 shrink-0";
    }
  }

  const canBanner = document.getElementById("canModeBanner");
  if (canBanner) {
    canBanner.classList.toggle("hidden", !policy.showCanBanner);
    if (policy.showCanBanner) {
      const bBadge = document.getElementById("canModeBannerBadge");
      const bMeta = document.getElementById("canModeBannerMeta");
      const canBaud = activeTransport?.canBaud || 500;
      if (bBadge) {
        bBadge.innerText = policy.isListenOnly ? "CAN Pasivo (L)" : "CAN Directo (O)";
        bBadge.className = policy.isListenOnly
          ? "px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-200 border border-amber-400/40 shrink-0"
          : "px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-500/25 text-indigo-200 border border-indigo-400/40 shrink-0";
      }
      if (bMeta) {
        bMeta.innerText = `${canBaud} kbps · ${activeTransport?.adapterVersion || "SLCAN"} · Sniffer / Diff A/B / DBC (sin polling OBD2)`;
      }
    }
  }

  if (policy.isCanMode) {
    document.getElementById("vehicleInfoBar")?.classList.add("hidden");
  } else if (connectionMode === "obd2_full" && vehicleInfo) {
    document.getElementById("vehicleInfoBar")?.classList.remove("hidden");
  }

  if (typeof updateTerminalModeUI === "function") updateTerminalModeUI();
  if (typeof syncMonitorStartButtonState === "function") syncMonitorStartButtonState();

  if (!visibleSet.has(activeTab)) {
    const fallbackTab = policy.defaultTab || "sessions";
    const fallbackSub = policy.defaultSubTab?.[fallbackTab] || null;
    switchMainTab(fallbackTab, { silentRedirect: true });
    if (fallbackSub) switchSubTab(fallbackTab, fallbackSub);
  }
}

function switchSubTab(mainTab, subTab, opts = {}) {
  const validSubs = SUB_TAB_MAP[mainTab];
  if (!validSubs) return;
  const target = validSubs.includes(subTab) ? subTab : validSubs[0];
  activeSubTabs[mainTab] = target;
  if (!opts.skipHash && activeTab === mainTab) {
    _syncLocationHash(mainTab, target);
  }

  const prefixMap = {
    diagnostics: "diagSub",
    sessions: "sessionsSub",
    explore: "exploreSub",
  };
  const prefix = prefixMap[mainTab];
  validSubs.forEach((sub) => {
    const isAct = sub === target;
    document.getElementById(`${prefix}_${sub}`)?.classList.toggle("hidden", !isAct);
    const btn = document.getElementById(`subnav_${mainTab}_${sub}`);
    if (btn) {
      btn.setAttribute("aria-selected", String(isAct));
      btn.className = isAct
        ? "px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition bg-sky-500 text-slate-950 shadow"
        : "px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition text-slate-300 hover:text-white hover:bg-slate-800/80";
    }
  });

  if (mainTab === "diagnostics" && target === "modules") {
    renderModulesAndFunctions();
  } else if (mainTab === "sessions") {
    if (target === "recordings") {
      refreshStoredRecordingsList();
      redrawActiveRecordingChart();
    } else if (target === "cloud") {
      refreshSqliteSessions();
    } else if (target === "rawbus") {
      if (!currentRawBusRows.length && (OBDTransports?.rawBusBuffer?.list().length || 0) > 0) {
        currentRawBusSource = { type: "client", sessionId: null };
        currentRawBusRows = OBDTransports.rawBusBuffer.list();
        renderRawBusInspector("Buffer local del navegador", `${currentRawBusRows.length} transacciones en memoria`);
      }
    } else if (target === "applogs") {
      if (typeof renderAppLogInspector === "function") {
        renderAppLogInspector();
      }
    }
  } else if (mainTab === "explore") {
    if (target === "signals") {
      renderAllSensors();
    } else if (target === "views") {
      renderActiveCustomView();
    }
  }
}

// =========================================================
// CLOUD SYNC & BACKEND STATUS BADGE
// =========================================================
async function syncProfilesFromCloud(opts = {}) {
  const prefix = getApiPrefix();
  const targetLabel = prefix || window.location.origin;
  if (!opts.silent) {
    showConnAlert(`Sincronizando perfiles con ${targetLabel}...`, "info");
  }
  try {
    await OBDCore.ProfileStore.init(prefix);
    updateBackendBadge();
    renderVehicleSelector();
    applyActiveVehicleToUI();
    renderAllSensors();
    renderModulesAndFunctions();
    await loadSavedConnections();
    await refreshSqliteSessions();
    await checkLocalBridgeAvailability();

    if (OBDCore.ProfileStore.backendAvailable) {
      const count = OBDCore.ProfileStore.listVehicles().length;
      if (!opts.silent) {
        showConnAlert(`Perfiles sincronizados desde la nube (${count} vehículos, SQLite activo).`, "success");
      }
      return true;
    }
    if (!opts.silent) {
      showConnAlert("No se pudo conectar al servidor SQLite remoto. Se mantienen los perfiles locales.", "error");
    }
    return false;
  } catch (e) {
    if (!opts.silent) {
      showConnAlert(`Error sincronizando perfiles: ${e.message}`, "error");
    }
    return false;
  }
}

function updateBackendBadge() {
  const el = document.getElementById("backendStatusBadge");
  const available = Boolean(OBDCore.ProfileStore.backendAvailable);
  const mode = typeof AppSettings !== "undefined" ? AppSettings.get("cloudMode") : "auto";
  const apiPrefix = typeof getApiPrefix === "function" ? getApiPrefix() : "";
  if (el) {
    if (mode === "offline") {
      el.innerText = "Solo Navegador";
      el.className = "hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-mono bg-slate-900 text-slate-300 border border-slate-700";
    } else if (available) {
      let hostTag = "SQLite local";
      if (apiPrefix) {
        try {
          hostTag = new URL(apiPrefix).host;
        } catch (_) {
          hostTag = "Backend remoto";
        }
      }
      el.innerText = `Backend: ${hostTag}`;
      el.className = "hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/30";
    } else {
      el.innerText = "PWA sin conexión";
      el.className = "hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-mono bg-slate-900 text-slate-400 border border-slate-800";
    }
  }

  const sqlBadge = document.getElementById("sqliteActionsBadge");
  if (sqlBadge) {
    sqlBadge.innerText = available ? "SQLite activo" : "Requiere servidor SQLite";
    sqlBadge.className = available
      ? "px-2 py-0.5 rounded-full text-[11px] font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
      : "px-2 py-0.5 rounded-full text-[11px] font-mono bg-amber-500/15 text-amber-300 border border-amber-500/30";
  }

  ["btnUploadJsonlSql", "btnUploadLocalBusSql", "btnRefreshSqlite"].forEach((id) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.disabled = !available;
    btn.title = available ? "" : "Requiere servidor SQLite o puente activo";
  });
}

// =========================================================
// ACTIVE VEHICLE, AUTO-MATCH VIN & PROFILE MODAL
// =========================================================
function renderVehicleSelector() {
  const sel = document.getElementById("activeVehicleSelect");
  if (!sel) return;
  const vehicles = OBDCore.ProfileStore.listVehicles();
  const activeSlug = OBDCore.ProfileStore.getActiveVehicleSlug();
  sel.innerHTML = vehicles.map((v) => `
    <option value="${escapeHtml(v.slug)}" ${v.slug === activeSlug ? "selected" : ""}>
      ${escapeHtml(v.name || v.slug)} (${escapeHtml(v.fuel_type || "universal")})
    </option>
  `).join("");
}

function applyActiveVehicleToUI() {
  const v = OBDCore.ProfileStore.getActiveVehicle();
  const metaEl = document.getElementById("activeVehicleMeta");
  if (metaEl && v) {
    const modCount = (v.modules || []).length;
    const sigCount = (v.signals || []).length;
    metaEl.innerText = `${v.default_protocol || "obd2_j1979"} • ${modCount} módulo(s) • ${sigCount} señales`;
  }

  const dpfCard = document.getElementById("dpfMonitorCard");
  if (dpfCard) {
    const hasDpf = OBDCore.ProfileStore.vehicleHasDpf(v);
    dpfCard.classList.toggle("hidden", !hasDpf);
    if (hasDpf) {
      updateDpfRegenUI(activeTransport?.latest || {});
    }
  }

  if (!activeLivePresetName) {
    const cfgWatch = Array.isArray(v?.configs?.default_watch_ids) && v.configs.default_watch_ids.length
      ? v.configs.default_watch_ids
      : null;
    activeLiveWatchIds = cfgWatch
      ? [...cfgWatch]
      : (OBDCore.ProfileStore.vehicleHasDpf(v)
          ? [...DEFAULT_WATCH_IDS, ...DIESEL_EXTRA_WATCH_IDS]
          : [...DEFAULT_WATCH_IDS]);
  }

  if (activeTransport && typeof activeTransport.setVehicleSlug === "function") {
    activeTransport.setVehicleSlug(v?.slug);
  }

  const countEl = document.getElementById("sensorCountBadge");
  if (countEl) countEl.innerText = String(getResolvedCatalog().length);

  renderSignalFilterOptions();
  renderAllSensors();
  renderModulesAndFunctions();
  renderPostAssemblySkeleton();
  initTerminalSuggestions();
}

async function onActiveVehicleChange(slug) {
  const res = await OBDCore.ProfileStore.setActiveVehicle(slug);
  if (!res.ok) {
    showConnAlert(res.error || "No se pudo cambiar el vehículo.", "error");
    return;
  }
  activeLivePresetName = null;
  document.getElementById("activePresetBanner")?.classList.add("hidden");
  applyActiveVehicleToUI();
  await loadCustomViews();
  showConnAlert(`Vehículo activo: ${res.vehicle?.name || slug}`, "success");
}

async function autoMatchVehicleByVin(opts = {}) {
  if (!activeTransport || transportType === "disconnected") {
    if (vehicleInfo?.vin) {
      const m = OBDCore.ProfileStore.matchVehicleProfile({ vin: vehicleInfo.vin });
      if (m?.slug) {
        await onActiveVehicleChange(m.slug);
        renderVehicleSelector();
        showConnAlert(`Auto-detectado (${m.confidence}): ${m.vehicle?.name || m.slug}`, "success");
        return m;
      }
    }
    showConnAlert("Conecte un adaptador o cargue una sesión Replay para auto-detectar el vehículo.", "info");
    return null;
  }

  const btn = document.getElementById("btnMatchVin");
  if (btn) {
    btn.disabled = true;
    btn.innerText = "⏳ Detectando...";
  }
  const span = typeof OBDAppLogger !== "undefined" ? OBDAppLogger.span("app", "auto_match_vin", "Detecting vehicle by VIN/signature", { fromConnect: Boolean(opts.fromConnect) }) : null;
  try {
    let res = null;
    if (typeof activeTransport.detectVehicleSignature === "function") {
      res = await activeTransport.detectVehicleSignature({ applyProfile: true });
    } else {
      await refreshVehicleInfo();
      const m = OBDCore.ProfileStore.matchVehicleProfile({ vin: vehicleInfo?.vin });
      res = {
        ok: true,
        vin: vehicleInfo?.vin || null,
        fuel_type_code: null,
        ignition_type: null,
        matched_slug: m.slug,
        confidence: m.confidence,
        reason: m.reason,
        vehicle: m.vehicle,
        applied: false,
      };
    }

    if (!res || !res.ok) {
      span?.fail(res?.error || "Vehicle VIN auto-detection failed");
      showConnAlert(res?.error || "No se pudo completar la auto-detección.", "error");
      return res;
    }

    if (res.vin) {
      vehicleInfo = { ...(vehicleInfo || {}), vin: res.vin };
      const vinEl = document.getElementById("vInfoVin");
      if (vinEl) vinEl.innerText = res.vin;
      document.getElementById("vehicleInfoBar")?.classList.remove("hidden");
    }

    const matchedSlug = res.matched_slug;
    const prevSlug = OBDCore.ProfileStore.getActiveVehicleSlug();
    if (matchedSlug && OBDCore.ProfileStore.getVehicle(matchedSlug)) {
      if (res.applied) {
        OBDCore.ProfileStore.activeSlug = matchedSlug;
        try { localStorage.setItem("obd2_active_vehicle_slug", matchedSlug); } catch (_) {}
        activeLivePresetName = null;
        document.getElementById("activePresetBanner")?.classList.add("hidden");
        renderVehicleSelector();
        applyActiveVehicleToUI();
        await loadCustomViews();
      } else if (matchedSlug !== prevSlug || !opts.silentIfUnchanged) {
        await OBDCore.ProfileStore.setActiveVehicle(matchedSlug);
        activeLivePresetName = null;
        document.getElementById("activePresetBanner")?.classList.add("hidden");
        renderVehicleSelector();
        applyActiveVehicleToUI();
        await loadCustomViews();
      }
      const vObj = OBDCore.ProfileStore.getVehicle(matchedSlug);
      showConnAlert(
        `Auto-detectado: ${vObj?.name || matchedSlug} (${res.confidence}: ${res.reason || ""})`,
        res.confidence === "fallback" ? "info" : "success"
      );
    } else {
      showConnAlert(`Auto-detección completada (${res.confidence}): ${res.reason || matchedSlug}`, "info");
    }
    span?.end(`Vehicle match: ${matchedSlug || "none"} (${res.confidence})`, {
      vin: res.vin || null,
      matched_slug: matchedSlug || null,
      confidence: res.confidence || null,
      fuel_type_code: res.fuel_type_code ?? null,
      ignition_type: res.ignition_type || null,
      applied: Boolean(res.applied),
    });
    return res;
  } catch (err) {
    span?.fail(err);
    throw err;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = "🔍 Auto-Detectar";
    }
  }
}

async function refreshAfterProfileMutation(reloadViews = false) {
  renderVehicleSelector();
  applyActiveVehicleToUI();
  if (reloadViews) await loadCustomViews();
  const sm = document.getElementById("settingsModal");
  if (sm && !sm.classList.contains("hidden") && typeof renderSettingsSection === "function") {
    renderSettingsSection(activeSettingsSection);
  }
}

function openVehicleProfileModal(editSlug = null, cloneFromSlug = null) {
  const modal = document.getElementById("vehicleProfileModal");
  if (!modal) return;
  const activeSlug = OBDCore.ProfileStore.getActiveVehicleSlug();
  const targetSlug = editSlug ? String(editSlug) : null;
  const editVehicle = targetSlug ? OBDCore.ProfileStore.getVehicle(targetSlug) : null;
  editingVehicleSlug = editVehicle ? editVehicle.slug : null;
  cloneSourceVehicleSlug = !editingVehicleSlug && cloneFromSlug ? String(cloneFromSlug) : null;

  const isEdit = Boolean(editingVehicleSlug);
  const titleEl = document.getElementById("vehicleModalTitle");
  if (titleEl) {
    titleEl.innerText = isEdit ? "Editar Perfil de Vehículo" : "Crear o Clonar Perfil de Vehículo";
  }
  const modeWrap = document.getElementById("vpModeWrap");
  const copyWrap = document.getElementById("vpCopyItemsWrap");
  if (modeWrap) modeWrap.classList.toggle("hidden", isEdit);
  if (copyWrap) copyWrap.classList.toggle("hidden", isEdit);

  const extSel = document.getElementById("vpExtends");
  if (extSel) {
    const selectedExt = isEdit ? (editVehicle.extends_slug || "") : (cloneSourceVehicleSlug || activeSlug);
    extSel.innerHTML = `<option value="">(Ninguno - raíz)</option>` +
      OBDCore.ProfileStore.listVehicles()
        .filter((v) => !isEdit || v.slug !== editingVehicleSlug)
        .map((v) =>
          `<option value="${escapeHtml(v.slug)}" ${v.slug === selectedExt ? "selected" : ""}>${escapeHtml(v.name || v.slug)}</option>`
        ).join("");
  }

  const slugEl = document.getElementById("vpSlug");
  if (slugEl) {
    slugEl.value = isEdit ? editVehicle.slug : (cloneSourceVehicleSlug ? `${cloneSourceVehicleSlug}_custom` : "");
    slugEl.disabled = isEdit;
    slugEl.classList.toggle("opacity-60", isEdit);
    slugEl.classList.toggle("cursor-not-allowed", isEdit);
  }
  const cloneSrcObj = cloneSourceVehicleSlug ? OBDCore.ProfileStore.getVehicle(cloneSourceVehicleSlug) : null;
  document.getElementById("vpName").value = isEdit ? (editVehicle.name || "") : (cloneSrcObj ? `${cloneSrcObj.name} (Copia)` : "");
  document.getElementById("vpMake").value = isEdit ? (editVehicle.make || "") : (cloneSrcObj?.make || "");
  document.getElementById("vpModel").value = isEdit ? (editVehicle.model || "") : (cloneSrcObj?.model || "");
  document.getElementById("vpYear").value = isEdit && editVehicle.year != null ? String(editVehicle.year) : (cloneSrcObj?.year != null ? String(cloneSrcObj.year) : "");
  document.getElementById("vpFuel").value = isEdit ? (editVehicle.fuel_type || "universal") : (cloneSrcObj?.fuel_type || "universal");
  document.getElementById("vpEngine").value = isEdit ? (editVehicle.engine || "") : (cloneSrcObj?.engine || "");
  document.getElementById("vpProtocol").value = isEdit ? (editVehicle.default_protocol || "obd2_j1979") : (cloneSrcObj?.default_protocol || "obd2_j1979");
  const vinPatEl = document.getElementById("vpVinPattern");
  if (vinPatEl) vinPatEl.value = isEdit ? (editVehicle.vin_pattern || "") : "";
  const descEl = document.getElementById("vpDescription");
  if (descEl) descEl.value = isEdit ? (editVehicle.description || "") : (cloneSrcObj?.description || "");

  if (!isEdit) {
    const modeEl = document.getElementById("vpMode");
    if (modeEl) modeEl.value = "clone";
    const copyEl = document.getElementById("vpCopyItems");
    if (copyEl) {
      copyEl.checked = false;
      copyEl.disabled = false;
    }
  }

  modal.classList.remove("hidden");
  document.body.classList.add("overflow-hidden");
}

function openVehicleModal(editSlug = null) {
  return openVehicleProfileModal(editSlug);
}

function closeVehicleModal() {
  editingVehicleSlug = null;
  cloneSourceVehicleSlug = null;
  document.getElementById("vehicleProfileModal")?.classList.add("hidden");
  if (!_hasOtherOpenModal()) {
    document.body.classList.remove("overflow-hidden");
  }
}

function onVehicleModalModeChange() {
  const mode = document.getElementById("vpMode")?.value;
  const copyEl = document.getElementById("vpCopyItems");
  if (copyEl) copyEl.disabled = mode !== "clone";
}

async function autofillVehicleModalFromVin() {
  const vinInput = document.getElementById("vpLookupVin");
  const statusEl = document.getElementById("vpAutofillStatus");
  const detectedVin = document.getElementById("vInfoVin")?.textContent?.trim();
  let vin = (vinInput?.value || "").trim().toUpperCase();
  if (!vin && detectedVin && detectedVin !== "--") {
    vin = detectedVin.toUpperCase();
    if (vinInput) vinInput.value = vin;
  }
  if (!vin || vin.length < 3) {
    if (statusEl) {
      statusEl.textContent = "Ingresá un VIN (o al menos los primeros 3 caracteres WMI).";
      statusEl.className = "text-[11px] text-amber-400";
    }
    return;
  }
  const applyAutofilledFields = (v, sourceLabel, isOfflineOnly = false) => {
    if (v.make) document.getElementById("vpMake").value = v.make;
    if (v.model) document.getElementById("vpModel").value = v.model;
    if (v.year) document.getElementById("vpYear").value = String(v.year);
    if (v.engine) document.getElementById("vpEngine").value = v.engine;
    if (v.fuel_type) document.getElementById("vpFuel").value = v.fuel_type;
    const vinPatEl = document.getElementById("vpVinPattern");
    if (vinPatEl && !vinPatEl.value.trim()) {
      vinPatEl.value = vin.slice(0, 3);
    }
    const nameEl = document.getElementById("vpName");
    if (nameEl && !nameEl.value.trim() && v.make) {
      nameEl.value = [v.make, v.model, v.year].filter(Boolean).join(" ");
    }
    const slugEl = document.getElementById("vpSlug");
    if (slugEl && !slugEl.value.trim() && v.make) {
      slugEl.value = [v.make, v.model, v.year]
        .filter(Boolean)
        .join("_")
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, "_");
    }
    if (statusEl) {
      statusEl.textContent = sourceLabel;
      statusEl.className = isOfflineOnly ? "text-[11px] text-sky-400" : "text-[11px] text-emerald-400";
    }
  };

  const prefix = typeof getApiPrefix === "function"
    ? getApiPrefix()
    : (OBDCore.ProfileStore._apiPrefix ? OBDCore.ProfileStore._apiPrefix() : "");
  try {
    const resp = await fetch(`${prefix}/api/vehicles/autofill-vin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vin }),
    });
    const data = await resp.json();
    if (data.ok) {
      applyAutofilledFields(
        data.vehicle || {},
        `Datos cargados desde ${data.source === "nhtsa_vpic" ? "NHTSA vPIC" : "WMI offline"}.`
      );
      return;
    }
    const wmiFallback = OBDCore.lookupWmiOffline?.(vin);
    if (wmiFallback) {
      applyAutofilledFields({ make: wmiFallback.make }, `Marca '${wmiFallback.make}' detectada offline por WMI (${wmiFallback.wmi}).`, true);
      return;
    }
    if (statusEl) {
      statusEl.textContent = data.error || "No se pudo decodificar el VIN.";
      statusEl.className = "text-[11px] text-amber-400";
    }
  } catch (err) {
    const wmiFallback = OBDCore.lookupWmiOffline?.(vin);
    if (wmiFallback) {
      applyAutofilledFields({ make: wmiFallback.make }, `Marca '${wmiFallback.make}' detectada offline por WMI (${wmiFallback.wmi}).`, true);
      return;
    }
    if (statusEl) {
      statusEl.textContent = "Backend no disponible y WMI no reconocido offline.";
      statusEl.className = "text-[11px] text-amber-400";
    }
  }
}

async function saveVehicleProfileModal() {
  const name = document.getElementById("vpName").value.trim();
  const extendsSlug = document.getElementById("vpExtends").value || null;
  const metadata = {
    name,
    make: document.getElementById("vpMake").value.trim() || null,
    model: document.getElementById("vpModel").value.trim() || null,
    year: document.getElementById("vpYear").value ? Number(document.getElementById("vpYear").value) : null,
    engine: document.getElementById("vpEngine").value.trim() || null,
    fuel_type: document.getElementById("vpFuel").value,
    extends_slug: extendsSlug,
    default_protocol: document.getElementById("vpProtocol").value,
    vin_pattern: document.getElementById("vpVinPattern")?.value.trim().toUpperCase() || null,
    description: document.getElementById("vpDescription")?.value.trim() || "",
  };

  if (editingVehicleSlug) {
    if (!name) {
      return showConnAlert("Ingrese un nombre visible para el perfil.", "error");
    }
    const existing = OBDCore.ProfileStore.getVehicle(editingVehicleSlug);
    if (existing?.configs?.dpf) {
      metadata.dpf = existing.configs.dpf;
    }
    const res = await OBDCore.ProfileStore.updateVehicle(editingVehicleSlug, metadata);
    if (!res.ok) {
      return showConnAlert(res.error || "Error actualizando perfil.", "error");
    }
    closeVehicleModal();
    await refreshAfterProfileMutation(true);
    showConnAlert(`Perfil '${name}' actualizado.`, "success");
    return;
  }

  const mode = document.getElementById("vpMode").value;
  const slug = document.getElementById("vpSlug").value.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
  if (!slug || !name) {
    showConnAlert("Ingrese un slug y nombre para el nuevo perfil.", "error");
    return;
  }

  const sourceSlug = cloneSourceVehicleSlug || OBDCore.ProfileStore.getActiveVehicleSlug();
  const res = mode === "clone"
    ? await OBDCore.ProfileStore.cloneVehicle(sourceSlug, {
        ...metadata,
        new_slug: slug,
        copy_items: document.getElementById("vpCopyItems").checked,
      })
    : await OBDCore.ProfileStore.createVehicle({ ...metadata, slug });

  if (!res.ok) {
    return showConnAlert(res.error || "Error guardando perfil.", "error");
  }

  closeVehicleModal();
  await OBDCore.ProfileStore.setActiveVehicle(slug);
  await refreshAfterProfileMutation(true);
  showConnAlert(`Perfil '${name}' creado y activado.`, "success");
}

async function deleteActiveVehicleProfile() {
  const v = OBDCore.ProfileStore.getActiveVehicle();
  if (!v) return;
  const vehicles = OBDCore.ProfileStore.listVehicles();
  if (vehicles.length <= 1) {
    return showConnAlert("No se puede eliminar el único perfil de vehículo disponible.", "error");
  }
  if (v.slug === "generic_obd2") {
    return showConnAlert("No se puede eliminar el perfil raíz 'generic_obd2'.", "error");
  }
  const confirmed = await showAppConfirm(
    `¿Eliminar el perfil "${v.name || v.slug}" (${v.slug})?\nSe eliminarán sus módulos y señales propias y se cambiará al perfil de respaldo.`,
    {
      title: "Eliminar Perfil de Vehículo",
      confirmLabel: "Eliminar",
      danger: true,
    }
  );
  if (!confirmed) return;

  const res = await OBDCore.ProfileStore.deleteVehicle(v.slug);
  if (!res.ok) {
    return showConnAlert(res.error || "No se pudo eliminar el perfil.", "error");
  }

  activeLivePresetName = null;
  document.getElementById("activePresetBanner")?.classList.add("hidden");
  await refreshAfterProfileMutation(true);
  const activeAfter = OBDCore.ProfileStore.getActiveVehicle();
  showConnAlert(`Perfil '${v.name || v.slug}' eliminado. Activo: ${activeAfter?.name || res.fallbackSlug}.`, "success");
}

function _closeTopmostModal() {
  const isOpen = (id) => {
    const el = document.getElementById(id);
    return el && !el.classList.contains("hidden");
  };
  if (isOpen("appDialogModal")) return false;
  if (isOpen("quickAddModal")) { closeQuickAddModal(); return true; }
  if (isOpen("builderModal")) { closeViewBuilder(); return true; }
  if (isOpen("signalModal")) { closeSignalModal(); return true; }
  if (isOpen("moduleModal")) { closeModuleModal(); return true; }
  if (isOpen("vehicleProfileModal")) { closeVehicleModal(); return true; }
  if (isOpen("connectionModal")) { closeConnectModal(); return true; }
  if (isOpen("settingsModal")) {
    if (typeof goBackSettingsModal === "function") goBackSettingsModal();
    else closeSettingsModal();
    return true;
  }
  return false;
}

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    _closeTopmostModal();
  }
});

window.addEventListener("hashchange", () => {
  if (_closeTopmostModal()) return;
  _applyHashRoute(window.location.hash);
});

// =========================================================
// APPLICATION STARTUP
// =========================================================
async function initApp() {
  if (typeof OBDCore.setTraceHook === "function" && typeof OBDAppLogger !== "undefined") {
    OBDCore.setTraceHook((ev) => {
      if (!ev) return;
      if (String(ev.event || "").startsWith("decode_signal_")) {
        const key = `${ev.event}:${ev.data?.signal_key || "unknown"}`;
        OBDAppLogger.logOnce(key, ev.level || "debug", ev.scope || "obd_core", ev.event, ev.message, ev.data, 60000);
      } else {
        OBDAppLogger.log(ev.level || "info", ev.scope || "obd_core", ev.event, ev.message, ev.data);
      }
    });
  }
  if (typeof OBDAppLogger !== "undefined" && typeof OBDAppLogger.subscribe === "function") {
    OBDAppLogger.subscribe(() => {
      if (typeof updateClientAppLogCount === "function") updateClientAppLogCount();
    });
  }
  await loadAppMeta();
  AppSettings.load();
  initTheme();
  applyAppSettingsRuntime();
  registerPWA();
  detectCapabilities();
  await OBDCore.ProfileStore.init(getApiPrefix());
  updateBackendBadge();
  renderVehicleSelector();
  applyActiveVehicleToUI();

  await loadSavedConnections();
  await loadCustomViews();
  renderPostAssemblySkeleton();
  registerChartCanvas(document.getElementById("thermalChart"), drawThermalChart);
  registerChartCanvas(document.getElementById("rvChart"), redrawActiveRecordingChart);
  updateConnectionHeader();
  applyConnectionModeUI();
  drawThermalChart();
  renderCategoryPills();
  renderSignalFilterOptions();
  renderAllSensors();
  renderModulesAndFunctions();
  checkLocalBridgeAvailability();
  checkApkUpdatesAndSetLinks().catch(() => {});
  await refreshStoredRecordingsList();
  await refreshSqliteSessions();
  if (typeof updateRecordingStatusUI === "function") updateRecordingStatusUI();
  if (typeof updateClientAppLogCount === "function") updateClientAppLogCount();
  initTerminalSuggestions();
  if (typeof setupModalFocusManagement === "function") setupModalFocusManagement();
  if (typeof registerKeepAliveListeners === "function") registerKeepAliveListeners();
  _applyHashRoute(window.location.hash);
  if (typeof OBDAppLogger !== "undefined") {
    OBDAppLogger.info("app", "init_complete", "OBD2 Studio initialized", {
      backendAvailable: Boolean(OBDCore.ProfileStore.backendAvailable),
      vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
      capacitorNative: Boolean(window.OBDTransports?.isCapacitorNative?.()),
    });
  }

  const bindSettingInput = (elId, key, transform = (v) => v) => {
    const el = document.getElementById(elId);
    if (!el) return;
    el.addEventListener("change", () => AppSettings.set(key, transform(el.value)));
  };
  bindSettingInput("inpBridgeUrl", "bridgeUrl", (v) => String(v || "").trim());
  bindSettingInput("inpIp", "defaultWifiIp", (v) => String(v || "").trim());
  bindSettingInput("inpPort", "defaultWifiPort", (v) => Number(v));
  bindSettingInput("inpBaud", "defaultSerialBaud", (v) => Number(v));
  bindSettingInput("inpBleDeviceFilter", "defaultBleFilter", (v) => String(v || "").trim());
  bindSettingInput("inpBleServiceUuid", "defaultBleServiceUuid", (v) => String(v || "").trim());
  bindSettingInput("inpBleNotifyUuid", "defaultBleNotifyUuid", (v) => String(v || "").trim());
  bindSettingInput("inpBleWriteUuid", "defaultBleWriteUuid", (v) => String(v || "").trim());

  const flushActive = () => {
    for (const recRef of [activeRecording, typeof autoRecording !== "undefined" ? autoRecording : null].filter(Boolean)) {
      if (typeof _syncRecordingBuffers === "function") {
        try { _syncRecordingBuffers(recRef); } catch {}
      }
      if (typeof _enqueueStreamChunkFlush === "function") {
        try { _enqueueStreamChunkFlush(recRef, true); } catch {}
      }
      try { OBDStorage.saveRecording(recRef); } catch {}
    }
  };
  const chkAutoSync = document.getElementById("chkAutoCloudSync");
  if (chkAutoSync && typeof AppSettings !== "undefined") {
    chkAutoSync.checked = AppSettings.get("autoCloudSync") !== false;
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      flushActive();
    } else {
      if (typeof lastConnectContext !== "undefined" && lastConnectContext && (!activeTransport || activeTransport.mode === "disconnected") && typeof attemptAutoReconnect === "function") {
        attemptAutoReconnect();
      }
      if (typeof scheduleAutoCloudSync === "function") scheduleAutoCloudSync("resume", 1500);
    }
    syncScreenWakeLock();
  });
  window.addEventListener("pagehide", flushActive);
  window.addEventListener("online", () => {
    if (typeof scheduleAutoCloudSync === "function") scheduleAutoCloudSync("online", 1500);
  });
  if (typeof startAutoCloudSyncLoop === "function") {
    startAutoCloudSyncLoop();
  }
  if (typeof scheduleAutoCloudSync === "function") {
    scheduleAutoCloudSync("startup", 3500);
  }
}

window.addEventListener("DOMContentLoaded", initApp);
