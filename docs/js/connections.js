/**
 * OBD2 Studio — Connections Manager, Transports, Bridge, APK Updates & Polling Loop
 */

const _nativeLogSubscriptions = new Set();
let _pollTickCounter = 0;

function _connLog(level, event, message, data = null, meta = {}) {
  try {
    if (typeof OBDAppLogger !== "undefined" && OBDAppLogger && typeof OBDAppLogger.log === "function") {
      return OBDAppLogger.log(level, "connections", event, message, data, { layer: "js", ...meta });
    }
  } catch (_) {}
  return null;
}

function _connSpan(event, message, data = null, meta = {}) {
  try {
    if (typeof OBDAppLogger !== "undefined" && OBDAppLogger && typeof OBDAppLogger.span === "function") {
      return OBDAppLogger.span("connections", event, message, data, { layer: "js", ...meta });
    }
  } catch (_) {}
  return null;
}

async function drainNativeLogsToAppLogger(reason = "manual") {
  try {
    const logger = typeof OBDAppLogger !== "undefined" ? OBDAppLogger : null;
    const plugin = window.Capacitor?.Plugins?.ObdKeepAlive;
    if (!logger || typeof logger.ingestExternal !== "function" || !plugin || typeof plugin.getNativeLogs !== "function") {
      return 0;
    }
    const res = await plugin.getNativeLogs();
    const list = Array.isArray(res) ? res : (Array.isArray(res?.logs) ? res.logs : []);
    if (!list.length) return 0;
    const added = logger.ingestExternal(list, "android");
    if (added > 0) {
      logger.debug("connections", "native_logs_drained", `Drained ${added} native log(s) (${reason})`, { reason, added, fetched: list.length });
    }
    return added;
  } catch (err) {
    _connLog("warn", "native_logs_drain_error", err?.message || String(err), { reason, error: err });
    return 0;
  }
}

async function loadSavedConnections() {
  if (OBDCore.ProfileStore.backendAvailable) {
    try {
      const res = await apiFetchJson("/api/connections");
      if (res.ok && Array.isArray(res.data?.connections)) {
        savedConnections = res.data.connections;
        renderSavedConnections();
        return;
      }
    } catch (_) {}
  }
  try {
    const raw = JSON.parse(localStorage.getItem(LOCAL_CONNECTIONS_KEY) || "null");
    if (Array.isArray(raw) && raw.length) {
      savedConnections = raw;
    } else {
      savedConnections = [
        { id: "local_demo", name: "Simulador Demo", transport: "demo", host: "demo", port: 0, config: {} },
        { id: "local_ble", name: "Bluetooth BLE", transport: "webbluetooth", device_filter: "", config: {} },
        { id: "local_serial", name: "USB Serial 38400", transport: "webserial", baud_rate: 38400, config: {} },
        { id: "local_wifi", name: "Wi-Fi ELM327 (192.168.0.10:35000)", transport: "wifi_tcp", host: "192.168.0.10", port: 35000, config: {} },
      ];
    }
  } catch (_) {
    savedConnections = [];
  }
  renderSavedConnections();
}

function _formatConnectionMeta(c) {
  if (!c || typeof c !== "object") return "";
  const cfg = c.config || {};
  const isSlcan = cfg.dialect === "slcan" || cfg.connection_mode === "can_direct" || cfg.connection_mode === "can_listen_only";
  const parts = [];
  if (c.transport === "webbluetooth") {
    parts.push(isSlcan ? "BLE CAN (SLCAN)" : "Bluetooth BLE");
    if (c.device_filter) parts.push(`Filtro: ${c.device_filter}`);
  } else if (c.transport === "webserial") {
    parts.push(isSlcan ? "USB CAN (SLCAN)" : "USB Serial");
    if (c.baud_rate) parts.push(`${c.baud_rate} baud`);
  } else if (c.transport === "demo") {
    parts.push("Simulador local");
  } else {
    parts.push(isSlcan ? "Wi-Fi CAN (SLCAN)" : "Wi-Fi TCP");
    if (c.host) parts.push(`${c.host}:${c.port || 35000}`);
  }
  if (isSlcan) {
    parts.push(`${cfg.can_baud || 500} kbps`);
    parts.push(cfg.listen_only ? "Pasivo L" : "TX/RX O");
  }
  if (c.vehicle_slug) parts.push(c.vehicle_slug);
  return parts.join(" • ");
}

function _getTransportVisualMeta(transport, config = null) {
  const isSlcan = config?.dialect === "slcan" || config?.connection_mode === "can_direct" || config?.connection_mode === "can_listen_only";
  if (isSlcan) {
    return { icon: "📡", cls: "bg-indigo-500/20 border-indigo-400/40 text-indigo-200" };
  }
  if (transport === "webbluetooth") {
    return { icon: "🔵", cls: "bg-sky-500/15 border-sky-500/30 text-sky-300" };
  }
  if (transport === "webserial") {
    return { icon: "🔌", cls: "bg-indigo-500/15 border-indigo-500/30 text-indigo-300" };
  }
  if (transport === "demo") {
    return { icon: "🎮", cls: "bg-amber-500/15 border-amber-500/30 text-amber-300" };
  }
  return { icon: "📡", cls: "bg-emerald-500/15 border-emerald-500/30 text-emerald-300" };
}

function renderSavedConnections() {
  const el = document.getElementById("savedConnectionsList");
  const countBadge = document.getElementById("savedConnTabCount");
  if (countBadge) countBadge.innerText = String(savedConnections.length || 0);
  if (!el) return;
  if (!savedConnections.length) {
    el.innerHTML = `
      <div class="px-4 py-8 rounded-xl bg-slate-950/60 border border-dashed border-slate-800 text-center space-y-1.5">
        <div class="text-sm font-semibold text-slate-300">Aún no tienes conexiones guardadas</div>
        <p class="text-[11px] text-slate-400">Configura un transporte en Bluetooth, Wi-Fi o USB y pulsa «Guardar» para tenerlo a un toque.</p>
      </div>
    `;
    return;
  }
  el.innerHTML = savedConnections.map((c) => {
    const { icon, cls } = _getTransportVisualMeta(c.transport, c.config);
    const meta = _formatConnectionMeta(c);
    const idAttr = escapeHtml(String(c.id));
    return `
      <div class="flex items-stretch rounded-xl bg-slate-950/75 border border-slate-800 hover:border-slate-700 transition overflow-hidden">
        <button type="button" onclick="connectSavedConnection('${idAttr}')" class="flex-1 min-w-0 flex items-center gap-3 px-3 py-2.5 text-left hover:bg-slate-800/50 active:bg-slate-800 transition min-h-[54px]">
          <span class="w-9 h-9 rounded-lg border ${cls} flex items-center justify-center text-base shrink-0" aria-hidden="true">${icon}</span>
          <span class="flex-1 min-w-0">
            <span class="block text-xs sm:text-sm font-semibold text-slate-100 truncate">${escapeHtml(c.name)}</span>
            <span class="block text-[11px] font-mono text-slate-400 truncate mt-0.5">${escapeHtml(meta)}</span>
          </span>
          <span class="text-[11px] font-bold text-sky-400 shrink-0 pl-1" aria-hidden="true">Conectar ›</span>
        </button>
        <button type="button" onclick="deleteSavedConnection('${idAttr}')" class="w-11 shrink-0 flex items-center justify-center border-l border-slate-800/80 text-slate-400 hover:text-red-400 hover:bg-red-500/10 transition" title="Eliminar conexión" aria-label="Eliminar ${escapeHtml(c.name)}">
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
        </button>
      </div>
    `;
  }).join("");
}

async function connectSavedConnection(connId) {
  const c = savedConnections.find((x) => String(x.id) === String(connId));
  if (!c) return;
  if (c.vehicle_slug && OBDCore.ProfileStore.getVehicle(c.vehicle_slug)) {
    await onActiveVehicleChange(c.vehicle_slug);
    renderVehicleSelector();
  }
  const cfg = c.config || {};
  const isSlcan = cfg.dialect === "slcan" || cfg.connection_mode === "can_direct" || cfg.connection_mode === "can_listen_only";
  const canBaud = Number(cfg.can_baud || 500);
  const listenOnly = cfg.listen_only !== undefined ? Boolean(cfg.listen_only) : isSlcan;
  const chkListen = document.getElementById("chkCanListenOnly");
  const sharedBaud = document.getElementById("inpCanSharedBaud");
  if (chkListen) chkListen.checked = listenOnly;
  if (sharedBaud) sharedBaud.value = String(canBaud);
  setPreferredConnectMode(isSlcan ? "can" : "obd2", { skipTabFallback: true });
  syncCanSharedOptions();

  if (c.transport === "webbluetooth") {
    if (document.getElementById("inpBleDeviceFilter")) document.getElementById("inpBleDeviceFilter").value = c.device_filter || "";
    if (document.getElementById("inpBleServiceUuid")) document.getElementById("inpBleServiceUuid").value = cfg.service_uuid || "";
    if (document.getElementById("inpBleNotifyUuid")) document.getElementById("inpBleNotifyUuid").value = cfg.notify_uuid || "";
    if (document.getElementById("inpBleWriteUuid")) document.getElementById("inpBleWriteUuid").value = cfg.write_uuid || "";
    if (document.getElementById("inpBleDialect")) document.getElementById("inpBleDialect").value = isSlcan ? "slcan" : "elm";
    if (document.getElementById("inpBleCanBaud")) document.getElementById("inpBleCanBaud").value = String(canBaud);
    toggleTransportDialect("ble");
    switchConnTab("ble");
    await connectMode("ble", c);
  } else if (c.transport === "webserial") {
    if (document.getElementById("inpBaud") && c.baud_rate) document.getElementById("inpBaud").value = String(c.baud_rate);
    if (document.getElementById("inpSerialDialect")) document.getElementById("inpSerialDialect").value = isSlcan ? "slcan" : "elm";
    if (document.getElementById("inpSerialCanBaud")) document.getElementById("inpSerialCanBaud").value = String(canBaud);
    toggleTransportDialect("serial");
    switchConnTab("serial");
    await connectMode("serial", c);
  } else if (c.transport === "demo") {
    switchConnTab("demo");
    await connectMode("demo", c);
  } else {
    if (document.getElementById("inpIp")) document.getElementById("inpIp").value = c.host || "192.168.0.10";
    if (document.getElementById("inpPort")) document.getElementById("inpPort").value = String(c.port || 35000);
    if (document.getElementById("inpWifiDialect")) document.getElementById("inpWifiDialect").value = isSlcan ? "slcan" : "relay";
    if (document.getElementById("inpWifiCanBaud")) document.getElementById("inpWifiCanBaud").value = String(canBaud);
    toggleTransportDialect("wifi");
    switchConnTab("wifi");
    await connectMode("wifi", c);
  }
}

async function saveCurrentConnectionProfile() {
  const name = document.getElementById("inpSaveConnName")?.value?.trim();
  if (!name) return showConnAlert("Ingrese un nombre para guardar la conexión.", "error");
  const activeConnTab = ["ble", "serial", "wifi", "demo"].find((t) => !document.getElementById(`connPanel_${t}`)?.classList.contains("hidden")) || "wifi";
  const transportMap = { ble: "webbluetooth", serial: "webserial", wifi: "wifi_tcp", demo: "demo" };
  const isCan = preferredConnectMode === "can" && activeConnTab !== "demo";
  const canBaud = Number(document.getElementById("inpCanSharedBaud")?.value || 500);
  const listenOnly = isCan ? Boolean(document.getElementById("chkCanListenOnly")?.checked) : false;
  const connModeVal = isCan ? (listenOnly ? "can_listen_only" : "can_direct") : "obd2_full";
  const baseConfig = {
    connection_mode: connModeVal,
    dialect: isCan ? "slcan" : (activeConnTab === "wifi" ? "relay" : "elm"),
    can_baud: isCan ? canBaud : null,
    listen_only: listenOnly,
  };
  if (activeConnTab === "ble") {
    baseConfig.service_uuid = document.getElementById("inpBleServiceUuid")?.value?.trim() || "";
    baseConfig.notify_uuid = document.getElementById("inpBleNotifyUuid")?.value?.trim() || "";
    baseConfig.write_uuid = document.getElementById("inpBleWriteUuid")?.value?.trim() || "";
    if (typeof selectedNativeBtDevice !== "undefined" && selectedNativeBtDevice?.address) {
      baseConfig.address = selectedNativeBtDevice.address;
    }
  }
  const payload = {
    name,
    transport: transportMap[activeConnTab] || "wifi_tcp",
    host: activeConnTab === "wifi" ? (document.getElementById("inpIp")?.value?.trim() || "192.168.0.10") : null,
    port: activeConnTab === "wifi" ? Number(document.getElementById("inpPort")?.value || 35000) : null,
    baud_rate: activeConnTab === "serial" ? Number(document.getElementById("inpBaud")?.value || 38400) : null,
    device_filter: activeConnTab === "ble" ? (document.getElementById("inpBleDeviceFilter")?.value?.trim() || null) : null,
    vehicle_slug: OBDCore.ProfileStore.getActiveVehicleSlug(),
    config: baseConfig,
  };

  if (OBDCore.ProfileStore.backendAvailable) {
    try {
      const res = await apiFetchJson("/api/connections", { method: "POST", body: JSON.stringify(payload) });
      if (res.ok && res.data?.ok) {
        document.getElementById("inpSaveConnName").value = "";
        toggleSaveConnForm(false);
        await loadSavedConnections();
        showConnAlert(`Conexión '${name}' guardada en SQLite.`, "success");
        return;
      }
      return showConnAlert(res.data?.error || "Error guardando conexión.", "error");
    } catch (_) {}
  }

  payload.id = "local_" + Date.now();
  savedConnections = [...savedConnections.filter((x) => x.name !== name), payload];
  try { localStorage.setItem(LOCAL_CONNECTIONS_KEY, JSON.stringify(savedConnections)); } catch (_) {}
  document.getElementById("inpSaveConnName").value = "";
  toggleSaveConnForm(false);
  renderSavedConnections();
  showConnAlert(`Conexión '${name}' guardada localmente.`, "success");
}

async function deleteSavedConnection(connId) {
  if (OBDCore.ProfileStore.backendAvailable && /^\d+$/.test(String(connId))) {
    try {
      await apiFetchJson(`/api/connections/${connId}`, { method: "DELETE" });
      await loadSavedConnections();
      return;
    } catch (_) {}
  }
  savedConnections = savedConnections.filter((x) => String(x.id) !== String(connId));
  try { localStorage.setItem(LOCAL_CONNECTIONS_KEY, JSON.stringify(savedConnections)); } catch (_) {}
  renderSavedConnections();
}

function prefillConnectionModalDefaults() {
  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el && v !== undefined && v !== null) el.value = String(v);
  };
  setVal("inpBridgeUrl", AppSettings.get("bridgeUrl"));
  setVal("inpIp", AppSettings.get("defaultWifiIp"));
  setVal("inpPort", AppSettings.get("defaultWifiPort"));
  setVal("inpBaud", AppSettings.get("defaultSerialBaud"));
  setVal("inpBleDeviceFilter", AppSettings.get("defaultBleFilter"));
  setVal("inpBleServiceUuid", AppSettings.get("defaultBleServiceUuid"));
  setVal("inpBleNotifyUuid", AppSettings.get("defaultBleNotifyUuid"));
  setVal("inpBleWriteUuid", AppSettings.get("defaultBleWriteUuid"));
}

function toggleSaveConnForm(forceOpen = null) {
  const form = document.getElementById("saveConnForm");
  const btn = document.getElementById("btnToggleSaveConn");
  if (!form) return;
  const shouldOpen = forceOpen !== null ? Boolean(forceOpen) : form.classList.contains("hidden");
  form.classList.toggle("hidden", !shouldOpen);
  if (btn) btn.setAttribute("aria-expanded", String(shouldOpen));
  if (shouldOpen) {
    const inp = document.getElementById("inpSaveConnName");
    if (inp) {
      setTimeout(() => { try { inp.focus(); } catch (_) {} }, 20);
    }
  }
}

function _getActiveConnTab() {
  return ["saved", "ble", "wifi", "serial", "demo"].find((t) => {
    const panel = document.getElementById(`connPanel_${t}`);
    return panel && !panel.classList.contains("hidden");
  }) || "saved";
}

function _hasNativeBluetoothPlugin() {
  return Boolean(window.OBDTransports?.isCapacitorNative?.() && window.Capacitor?.Plugins?.ElmBluetooth);
}

function syncCanSharedOptions() {
  const baud = document.getElementById("inpCanSharedBaud")?.value || "500";
  for (const id of ["inpBleCanBaud", "inpWifiCanBaud", "inpSerialCanBaud"]) {
    const el = document.getElementById(id);
    if (el) el.value = baud;
  }
}

function setPreferredConnectMode(mode, opts = {}) {
  const target = mode === "can" ? "can" : "obd2";
  preferredConnectMode = target;
  const isCan = target === "can";

  const btnObd = document.getElementById("btnModeSelect_obd2");
  const btnCan = document.getElementById("btnModeSelect_can");
  if (btnObd) {
    btnObd.setAttribute("aria-pressed", String(!isCan));
    btnObd.className = !isCan
      ? "min-h-[42px] px-2.5 py-1.5 rounded-lg text-left transition bg-sky-500 text-slate-950 shadow"
      : "min-h-[42px] px-2.5 py-1.5 rounded-lg text-left transition text-slate-300 hover:bg-slate-800/70";
  }
  if (btnCan) {
    btnCan.setAttribute("aria-pressed", String(isCan));
    btnCan.className = isCan
      ? "min-h-[42px] px-2.5 py-1.5 rounded-lg text-left transition bg-indigo-500 text-white shadow"
      : "min-h-[42px] px-2.5 py-1.5 rounded-lg text-left transition text-slate-300 hover:bg-slate-800/70";
  }

  const canBar = document.getElementById("canModeOptionsBar");
  if (canBar) {
    canBar.classList.toggle("hidden", !isCan);
    canBar.classList.toggle("flex", isCan);
  }

  const setDialect = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val;
  };
  setDialect("inpBleDialect", isCan ? "slcan" : "elm");
  setDialect("inpWifiDialect", isCan ? "slcan" : "relay");
  setDialect("inpSerialDialect", isCan ? "slcan" : "elm");
  toggleTransportDialect("ble");
  toggleTransportDialect("wifi");
  toggleTransportDialect("serial");
  syncCanSharedOptions();

  // Hide unsupported/irrelevant transport tabs per mode
  const allowBle = !isCan || _hasNativeBluetoothPlugin();
  const allowDemo = !isCan;
  document.getElementById("tabBtn_ble")?.classList.toggle("hidden", !allowBle);
  document.getElementById("tabBtn_demo")?.classList.toggle("hidden", !allowDemo);
  const tabList = document.getElementById("connTabList");
  if (tabList) {
    const visibleCount = 3 + (allowBle ? 1 : 0) + (allowDemo ? 1 : 0);
    tabList.className = visibleCount === 3
      ? "grid grid-cols-3 gap-1 p-1 bg-slate-950 rounded-xl border border-slate-800"
      : visibleCount === 4
        ? "grid grid-cols-4 gap-1 p-1 bg-slate-950 rounded-xl border border-slate-800"
        : "grid grid-cols-5 gap-1 p-1 bg-slate-950 rounded-xl border border-slate-800";
  }

  // Update footer connect button labels to match mode clearly
  const bleLbl = document.getElementById("btnConnBleLabel");
  if (bleLbl) bleLbl.innerText = isCan ? "Conectar CAN BT (SLCAN)" : "Conectar OBD2 Bluetooth";
  const wifiLbl = document.getElementById("btnConnWifi")?.querySelector("span.truncate");
  if (wifiLbl) wifiLbl.innerText = isCan ? "Conectar CAN Wi-Fi (SLCAN)" : "Conectar OBD2 Wi-Fi";
  const serLbl = document.getElementById("btnConnSerial")?.querySelector("span.truncate");
  if (serLbl) serLbl.innerText = isCan ? "Seleccionar USB SLCAN" : "Seleccionar Puerto USB";

  const modalTitle = document.getElementById("connModalTitle");
  if (modalTitle) {
    modalTitle.innerText = isCan ? "Conexión CAN Directo (SLCAN)" : "Conexiones OBD-II Completo";
  }

  if (!opts.skipTabFallback) {
    const activeConnTab = _getActiveConnTab();
    if ((activeConnTab === "ble" && !allowBle) || (activeConnTab === "demo" && !allowDemo)) {
      switchConnTab("wifi");
    }
  }
}

function openSwitchModeModal(targetMode = "can") {
  const target = targetMode === "can" ? "can" : "obd2";
  const defaultTab = target === "can"
    ? "wifi"
    : (savedConnections.length > 0 ? "saved" : "wifi");
  openConnectModal(defaultTab, target);
}

async function checkWicanStatusModal() {
  const line = document.getElementById("wicanModalStatusLine");
  if (!line) return;
  if (!OBDCore.ProfileStore.backendAvailable) {
    line.innerText = "Requiere bridge HTTP local activo para consultar /check_status.";
    line.classList.remove("hidden");
    return;
  }
  const ip = document.getElementById("inpIp")?.value?.trim() || "192.168.80.1";
  const url = /^https?:\/\//i.test(ip) ? ip : `http://${ip}`;
  line.innerText = `Consultando ${url}/check_status...`;
  line.classList.remove("hidden");
  try {
    const res = await apiFetchJson(`/api/adapters/wican-status?url=${encodeURIComponent(url)}`);
    const payload = (res && typeof res === "object" && res.data && typeof res.data === "object") ? res.data : (res || {});
    if (!payload.reachable) {
      line.innerText = `WiCAN offline en ${url}`;
      line.className = "text-[11px] font-mono px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-400";
      return;
    }
    line.innerText = `WiCAN: proto=${payload.protocol || "?"} · can_mode=${payload.can_mode || "?"} · sleep=${payload.sleep_status || "?"}`;
    line.className = payload.ready_for_active_tx
      ? "text-[11px] font-mono px-2 py-1 rounded-lg bg-emerald-950/60 border border-emerald-500/40 text-emerald-200"
      : "text-[11px] font-mono px-2 py-1 rounded-lg bg-amber-950/60 border border-amber-500/40 text-amber-200";
  } catch (err) {
    line.innerText = `Error WiCAN: ${err?.message || err}`;
    line.className = "text-[11px] font-mono px-2 py-1 rounded-lg bg-red-950/60 border border-red-500/40 text-red-200";
  }
}

let _bridgeCheckInFlight = false;
let _lastBridgeCheckAt = 0;

function openConnectModal(defaultTab = null, modeOverride = null) {
  const modal = document.getElementById("connectionModal");
  if (!modal) return;
  if (transportType === "disconnected") {
    prefillConnectionModalDefaults();
  }
  const activeIsCan = connectionMode === "can_direct" || connectionMode === "can_listen_only" || transportType === "slcan";
  const desiredMode = modeOverride === "can" || modeOverride === "obd2"
    ? modeOverride
    : (transportType !== "disconnected" ? (activeIsCan ? "can" : "obd2") : preferredConnectMode);

  const isCapacitor = Boolean(window.OBDTransports?.isCapacitorNative?.());
  const allowBle = desiredMode !== "can" || _hasNativeBluetoothPlugin();
  const allowDemo = desiredMode !== "can";
  const defaultFallback = desiredMode === "can"
    ? "wifi"
    : (isCapacitor && window.Capacitor?.Plugins?.ElmTcp ? "wifi" : "ble");
  const mappedCurrentTab = transportType === "slcan" ? "serial" : transportType;
  let tabToOpen = defaultTab || (
    transportType !== "disconnected" && transportType !== "replay"
      ? mappedCurrentTab
      : (savedConnections.length > 0 ? "saved" : defaultFallback)
  );
  if ((tabToOpen === "ble" && !allowBle) || (tabToOpen === "demo" && !allowDemo)) {
    tabToOpen = "wifi";
  }

  toggleSaveConnForm(false);
  setPreferredConnectMode(desiredMode, { skipTabFallback: true });
  switchConnTab(tabToOpen);
  modal.classList.remove("hidden");
  detectCapabilities();
  if (Date.now() - _lastBridgeCheckAt > 15000) {
    checkLocalBridgeAvailability();
  }
  loadSavedConnections();
  document.body.classList.add("overflow-hidden");
}

function closeConnectModal() {
  const modal = document.getElementById("connectionModal");
  if (!modal) return;
  toggleSaveConnForm(false);
  modal.classList.add("hidden");
  if (!_hasOtherOpenModal()) {
    document.body.classList.remove("overflow-hidden");
  }
}

const CONN_TAB_ORDER = ["saved", "ble", "wifi", "serial", "demo"];

function switchConnTab(tab) {
  const targetTab = CONN_TAB_ORDER.includes(tab) ? tab : "saved";
  CONN_TAB_ORDER.forEach((t) => {
    const isActive = t === targetTab;
    const btn = document.getElementById(`tabBtn_${t}`);
    const panel = document.getElementById(`connPanel_${t}`);
    if (btn) {
      const wasActive = btn.getAttribute("aria-selected") === "true";
      if (wasActive !== isActive) {
        const wasHidden = btn.classList.contains("hidden");
        btn.setAttribute("aria-selected", String(isActive));
        btn.setAttribute("tabindex", isActive ? "0" : "-1");
        btn.className = (isActive
          ? "min-h-[40px] px-1 rounded-lg text-[11px] sm:text-xs font-bold transition bg-sky-500 text-slate-950 shadow flex items-center justify-center gap-1 min-w-0"
          : "min-h-[40px] px-1 rounded-lg text-[11px] sm:text-xs font-semibold transition text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 flex items-center justify-center gap-1 min-w-0")
          + (wasHidden ? " hidden" : "");
      }
    }
    if (panel) panel.classList.toggle("hidden", !isActive);
  });
  const modal = document.getElementById("connectionModal");
  modal?.querySelectorAll("[data-conn-footer]").forEach((el) => {
    el.classList.toggle("hidden", el.getAttribute("data-conn-footer") !== targetTab);
  });
  const saveToggle = document.getElementById("saveConnToggleWrap") || document.getElementById("btnToggleSaveConn");
  if (saveToggle) saveToggle.classList.toggle("hidden", targetTab === "saved");
  if (targetTab === "saved") toggleSaveConnForm(false);
  const body = document.getElementById("connModalBody");
  if (body) body.scrollTop = 0;
  const countBadge = document.getElementById("savedConnTabCount");
  if (countBadge) {
    countBadge.className = targetTab === "saved"
      ? "px-1.5 py-0.5 rounded-full text-[10px] leading-none font-mono bg-slate-950/20 text-slate-950"
      : "px-1.5 py-0.5 rounded-full text-[10px] leading-none font-mono bg-slate-800 text-slate-300";
  }
}

function onConnTabKeydown(ev) {
  if (ev.key !== "ArrowRight" && ev.key !== "ArrowLeft" && ev.key !== "Home" && ev.key !== "End") return;
  const visibleTabs = CONN_TAB_ORDER.filter((t) => {
    const btn = document.getElementById(`tabBtn_${t}`);
    return btn && !btn.classList.contains("hidden");
  });
  if (!visibleTabs.length) return;
  const currentIdx = visibleTabs.findIndex((t) => document.getElementById(`tabBtn_${t}`) === document.activeElement);
  if (currentIdx === -1) return;
  ev.preventDefault();
  let nextIdx = currentIdx;
  if (ev.key === "ArrowRight") nextIdx = (currentIdx + 1) % visibleTabs.length;
  else if (ev.key === "ArrowLeft") nextIdx = (currentIdx - 1 + visibleTabs.length) % visibleTabs.length;
  else if (ev.key === "Home") nextIdx = 0;
  else if (ev.key === "End") nextIdx = visibleTabs.length - 1;
  const nextTab = visibleTabs[nextIdx];
  switchConnTab(nextTab);
  document.getElementById(`tabBtn_${nextTab}`)?.focus();
}

function toggleBridgeInstructions(forceOpen = null) {
  const box = document.getElementById("bridgeHelpBox");
  const chev = document.getElementById("bridgeChevron");
  const btn = document.getElementById("btnBridgeHelp");
  if (!box) return;
  const shouldOpen = forceOpen !== null ? forceOpen : box.classList.contains("hidden");
  box.classList.toggle("hidden", !shouldOpen);
  if (chev) chev.innerText = shouldOpen ? "▴" : "▾";
  if (btn) btn.setAttribute("aria-expanded", String(shouldOpen));
}

function toggleHeaderDrawer(forceState = null) {
  if (forceState === true) openConnectModal();
  else if (forceState === false) closeConnectModal();
  else {
    const modal = document.getElementById("connectionModal");
    if (modal && modal.classList.contains("hidden")) openConnectModal();
    else closeConnectModal();
  }
}

function registerPWA() {
  if ("serviceWorker" in navigator) {
    if (window.OBDTransports?.isCapacitorNative?.()) {
      // Capacitor APK already bundles local assets; never let a stale WebView SW override them.
      navigator.serviceWorker.getRegistrations()
        .then((regs) => Promise.all(regs.map((r) => r.unregister())))
        .catch(() => {});
      if (typeof caches !== "undefined" && typeof caches.keys === "function") {
        caches.keys()
          .then((keys) => Promise.all(keys.filter((k) => k.startsWith("obd2-studio-")).map((k) => caches.delete(k))))
          .catch(() => {});
      }
      return;
    }
    navigator.serviceWorker.register("./sw.js").then((reg) => {
      reg.addEventListener("updatefound", () => {
        const nextWorker = reg.installing;
        if (!nextWorker) return;
        nextWorker.addEventListener("statechange", () => {
          if (nextWorker.state === "installed" && navigator.serviceWorker.controller && typeof showConnAlert === "function") {
            showConnAlert("Nueva versión de OBD2 Studio disponible.", "info", {
              sticky: true,
              actionLabel: "Recargar",
              onAction: () => window.location.reload(),
            });
          }
        });
      });
    }).catch(() => {});
  }
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    document.getElementById("btnInstallPwa")?.classList.remove("hidden");
  });
}

async function installPWA() {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
  document.getElementById("btnInstallPwa")?.classList.add("hidden");
}

function dismissApkUpdateBanner() {
  document.getElementById("apkUpdateBanner")?.classList.add("hidden");
}

function parseGithubReleasePayload(payload, repo, apkFilename) {
  if (!payload || typeof payload !== "object") return null;
  const body = String(payload.body || "");
  const matchLine = (key) => {
    const m = body.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+?)\\s*$`, "im"));
    return m ? m[1].trim() : null;
  };
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const apkAsset =
    assets.find((a) => a && a.name === apkFilename) ||
    assets.find((a) => a && String(a.name || "").toLowerCase().endsWith(".apk"));

  const vcRaw = matchLine("versionCode");
  const sbRaw = matchLine("sizeBytes");
  const versionCode = vcRaw && /^\d+$/.test(vcRaw) ? Number(vcRaw) : null;
  const sizeBytes = sbRaw && /^\d+$/.test(sbRaw) ? Number(sbRaw) : (apkAsset?.size || null);

  return {
    versionCode,
    versionName: matchLine("versionName"),
    commit: matchLine("commit"),
    builtAt: matchLine("builtAt") || payload.published_at || "",
    sizeBytes,
    apkFilename: apkAsset?.name || apkFilename,
    apkUrl:
      apkAsset?.browser_download_url ||
      `https://github.com/${repo}/releases/latest/download/${apkFilename}`,
    source: "github",
  };
}

function formatApkMetaLabel(meta, fallbackSizeBytes = null) {
  const parts = [];
  const vName = meta?.versionName ? `v${meta.versionName}` : "";
  const commit = meta?.commit && meta.commit !== "local" ? `(${meta.commit})` : "";
  if (vName || commit) parts.push([vName, commit].filter(Boolean).join(" "));
  const sizeNum = Number(meta?.sizeBytes || fallbackSizeBytes || 0);
  if (Number.isFinite(sizeNum) && sizeNum > 0) {
    parts.push(`${(sizeNum / (1024 * 1024)).toFixed(1)} MB`);
  }
  return parts.join(" • ") || "Última compilación";
}

function applyApkLinkToElement(el) {
  if (!el) return;
  el.setAttribute("href", apkReleaseState.href);
  el.setAttribute("download", apkReleaseState.filename);
  if (apkReleaseState.isExternal) {
    el.setAttribute("target", "_blank");
    el.setAttribute("rel", "noopener noreferrer");
  } else {
    el.removeAttribute("target");
    el.removeAttribute("rel");
  }
}

let _apkUpdateCheckPromise = null;

function compareApkVersions(localMeta, remoteMeta) {
  if (!localMeta || !remoteMeta) return false;
  const localCode = Number(localMeta.versionCode || 0);
  const remoteCode = Number(remoteMeta.versionCode || 0);
  const localCommit = String(localMeta.commit || "").trim();
  const remoteCommit = String(remoteMeta.commit || "").trim();

  const hasNewerCode = remoteCode > 0 && remoteCode > localCode;
  const hasNewerCommit =
    localCode >= 1 &&
    (!remoteCode || remoteCode >= localCode) &&
    localCommit &&
    localCommit !== "local" &&
    remoteCommit &&
    remoteCommit !== "local" &&
    remoteCommit !== localCommit;
  return Boolean(hasNewerCode || hasNewerCommit);
}

function syncApkUpdateUI() {
  if (typeof renderApkSettingsCard === "function") {
    renderApkSettingsCard();
  }
  applyApkLinkToElement(document.getElementById("btnDownloadApkSettings"));
  if (typeof updateSettingsNavSummaries === "function") {
    updateSettingsNavSummaries();
  }
}

async function checkApkUpdatesAndSetLinks(options = {}) {
  if (_apkUpdateCheckPromise) return _apkUpdateCheckPromise;
  const force = Boolean(options && options.force);

  _apkUpdateCheckPromise = (async () => {
    const isNative = Boolean(
      window.OBDTransports?.isCapacitorNative?.() ||
        window.location.protocol === "capacitor:" ||
        window.location.protocol === "ionic:"
    );

    let localMeta = { ...appMetaState };
    const repo = localMeta.releaseRepo || "pgtoopx/obd2-studio";
    const tag = localMeta.releaseTag || "latest";
    const apkFilename = localMeta.apkFilename || "obd2-studio-debug.apk";
    const defaultGithubUrl = `https://github.com/${repo}/releases/latest/download/${apkFilename}`;

    apkReleaseState = {
      ...apkReleaseState,
      status: "checking",
      isNative,
      installedVersion: localMeta.versionName || "1.0.0",
      installedCode: Number(localMeta.versionCode || 0) || null,
      installedCommit: localMeta.commit || null,
      error: null,
    };
    syncApkUpdateUI();

    let apiVersionData = null;
    let hasStudioBackend = false;
    let remoteMeta = null;

    const prefix = getApiPrefix();
    const isSameOriginServer =
      !isNative &&
      window.location.protocol !== "file:" &&
      !window.location.hostname.endsWith("github.io");

    if (isSameOriginServer || isNative || prefix) {
      try {
        const qs = force ? "?refresh=1" : "";
        const resp = await fetchWithTimeout(`${prefix}/api/app-version${qs}`, { cache: "no-store" }, 3500);
        if (resp.ok) {
          const data = await resp.json();
          if (data && data.ok) {
            apiVersionData = data;
            hasStudioBackend = true;
            if (!isNative && data.local && typeof data.local === "object") {
              localMeta = { ...localMeta, ...data.local };
              appMetaState = { ...appMetaState, ...localMeta };
            }
            if (data.remote && typeof data.remote === "object") {
              remoteMeta = data.remote;
            }
          }
        }
      } catch (_) {}
    }

    if (!remoteMeta || remoteMeta.source !== "github") {
      try {
        const ghResp = await fetchWithTimeout(
          `https://api.github.com/repos/${repo}/releases/tags/${tag}`,
          {
            cache: "no-store",
            headers: { Accept: "application/vnd.github+json" },
          },
          4500
        );
        if (ghResp.ok) {
          const ghJson = await ghResp.json();
          const parsedGh = parseGithubReleasePayload(ghJson, repo, apkFilename);
          if (parsedGh) remoteMeta = parsedGh;
        }
      } catch (_) {}
    }

    const hasRemoteGithub = Boolean(remoteMeta && remoteMeta.source === "github");
    const hasUpdate = hasRemoteGithub && compareApkVersions(localMeta, remoteMeta);
    const bestMeta = remoteMeta || localMeta;
    const fallbackSize = apiVersionData?.localApkSizeBytes || null;
    const metaText = formatApkMetaLabel(bestMeta, fallbackSize);

    const apkHref = isSameOriginServer && hasStudioBackend
      ? (apiVersionData?.downloadUrl || `./downloads/${apkFilename}`)
      : (remoteMeta?.apkUrl || defaultGithubUrl);

    const isExternalUrl = /^https?:\/\//i.test(apkHref);
    const status = hasUpdate
      ? "update_available"
      : (hasRemoteGithub ? "up_to_date" : "error");
    const latestSizeRaw = Number(bestMeta?.sizeBytes || fallbackSize || 0);

    apkReleaseState = {
      href: apkHref,
      filename: remoteMeta?.apkFilename || apkFilename,
      metaLabel: isNative
        ? `Instalada: v${localMeta.versionName || "1.0.0"} • Última: ${metaText}`
        : metaText,
      isExternal: isExternalUrl || isNative,
      status,
      hasUpdate,
      isNative,
      installedVersion: localMeta.versionName || "1.0.0",
      installedCode: Number(localMeta.versionCode || 0) || null,
      installedCommit: localMeta.commit || null,
      latestVersion: hasRemoteGithub ? (remoteMeta.versionName || null) : (remoteMeta?.versionName || null),
      latestCode: hasRemoteGithub ? (Number(remoteMeta.versionCode || 0) || null) : (Number(remoteMeta?.versionCode || 0) || null),
      latestCommit: bestMeta?.commit || null,
      latestSizeBytes: Number.isFinite(latestSizeRaw) && latestSizeRaw > 0 ? latestSizeRaw : null,
      latestBuiltAt: bestMeta?.builtAt || "",
      checkedAt: Date.now(),
      source: hasRemoteGithub ? "github" : (remoteMeta?.source || null),
      error: hasRemoteGithub ? null : "No se pudo consultar GitHub Releases. Reintente con conexión.",
    };

    const bannerEl = document.getElementById("apkUpdateBanner");
    if (isNative && hasUpdate && remoteMeta) {
      const updateTextEl = document.getElementById("apkUpdateText");
      const updateBtnEl = document.getElementById("btnApkUpdateNow");
      const remoteCommit = String(remoteMeta.commit || "").trim();
      const sizeStr = Number(remoteMeta.sizeBytes) > 0
        ? ` • ${(Number(remoteMeta.sizeBytes) / (1024 * 1024)).toFixed(1)} MB`
        : "";
      if (updateTextEl) {
        updateTextEl.innerText = `v${localMeta.versionName || "1.0.0"} → v${remoteMeta.versionName || "?"}${remoteCommit && remoteCommit !== "local" ? ` (${remoteCommit})` : ""}${sizeStr}`;
      }
      if (updateBtnEl) {
        updateBtnEl.setAttribute("href", remoteMeta.apkUrl || defaultGithubUrl);
        updateBtnEl.setAttribute("download", remoteMeta.apkFilename || apkFilename);
      }
      bannerEl?.classList.remove("hidden");
    } else if (hasRemoteGithub && !hasUpdate) {
      bannerEl?.classList.add("hidden");
    }

    syncApkUpdateUI();
    return apkReleaseState;
  })();

  try {
    return await _apkUpdateCheckPromise;
  } finally {
    _apkUpdateCheckPromise = null;
  }
}

async function manualCheckApkUpdates() {
  const state = await checkApkUpdatesAndSetLinks({ force: true });
  if (typeof showConnAlert === "function") {
    if (state.hasUpdate) {
      showConnAlert(`Nueva versión disponible: v${state.latestVersion || "?"}`, "success");
    } else if (state.status === "up_to_date") {
      showConnAlert("Ya tienes la última versión disponible.", "info");
    } else if (state.status === "error") {
      showConnAlert("No se pudo verificar nuevas versiones. Revisa tu conexión.", "error");
    }
  }
  return state;
}

function detectCapabilities() {
  const isCapacitor = Boolean(window.OBDTransports?.isCapacitorNative?.());
  const hasCapacitorBt = Boolean(isCapacitor && window.Capacitor?.Plugins?.ElmBluetooth);
  const bleTitle = document.getElementById("bleTransportTitle");
  const bleHelp = document.getElementById("bleTransportHelp");
  const bleBtn = document.getElementById("btnConnBle");
  const serBtn = document.getElementById("btnConnSerial");
  const blePill = document.getElementById("bleSupportPill");
  const serPill = document.getElementById("serialSupportPill");
  const nativeBtPicker = document.getElementById("nativeBtPicker");

  if (hasCapacitorBt) {
    if (bleTitle) bleTitle.innerText = "Bluetooth Nativo (BLE y Clásico SPP)";
    if (bleHelp) bleHelp.innerText = "Conexión directa Android con adaptadores ELM327, vLinker, Veepeak y OBDLink (BLE o Clásico emparejado).";
    if (blePill) {
      blePill.innerText = "BT Nativo";
      blePill.className = "px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 shrink-0";
    }
    if (bleBtn) {
      bleBtn.disabled = false;
      bleBtn.removeAttribute("aria-disabled");
      bleBtn.title = "Conectar por Bluetooth Nativo (BLE / Clásico SPP)";
    }
    nativeBtPicker?.classList.remove("hidden");
  } else if (navigator.bluetooth) {
    if (blePill) {
      blePill.innerText = "Compatible";
      blePill.className = "px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 shrink-0";
    }
    if (bleBtn) {
      bleBtn.disabled = false;
      bleBtn.removeAttribute("aria-disabled");
    }
    nativeBtPicker?.classList.add("hidden");
  } else {
    if (bleBtn) {
      bleBtn.disabled = true;
      bleBtn.setAttribute("aria-disabled", "true");
      bleBtn.title = isCapacitor
        ? "Bluetooth nativo no disponible en esta versión del APK (usa TCP Wi-Fi Nativo o Chrome en Android para BLE)"
        : "Tu navegador no soporta Web Bluetooth (usa Chrome/Edge en Android o escritorio)";
    }
    if (bleHelp) {
      bleHelp.innerText = isCapacitor
        ? "Bluetooth nativo no incluido en esta compilación del APK. Usa TCP Wi-Fi Nativo o Chrome Android."
        : "Web Bluetooth no está disponible en este navegador. Usa Chrome/Edge en Android o escritorio, o la APK Android.";
    }
    if (blePill) {
      blePill.innerText = isCapacitor ? "No en APK" : "No compatible";
      blePill.className = "px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30 shrink-0";
    }
    nativeBtPicker?.classList.add("hidden");
  }

  const serHelp = document.getElementById("serialTransportHelp");
  if (navigator.serial) {
    if (serPill) {
      serPill.innerText = "Compatible";
      serPill.className = "px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 shrink-0";
    }
    if (serBtn) {
      serBtn.disabled = false;
      serBtn.removeAttribute("aria-disabled");
    }
    if (serHelp) serHelp.innerText = "Para cables USB (FTDI, CH340, CP2102) o puertos serie COM emparejados.";
  } else {
    if (serBtn) {
      serBtn.disabled = true;
      serBtn.setAttribute("aria-disabled", "true");
      serBtn.title = "Tu navegador no soporta Web Serial (usa Chrome/Edge de escritorio)";
    }
    if (serHelp) serHelp.innerText = "Web Serial requiere Chrome/Edge de escritorio (no disponible en móviles/WebView).";
    if (serPill) {
      serPill.innerText = "Solo escritorio";
      serPill.className = "px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30 shrink-0";
    }
  }

  const wifiTitle = document.getElementById("wifiTransportTitle");
  const wifiPill = document.getElementById("wifiSupportPill");
  const wifiHelp = document.getElementById("wifiTransportHelp");
  const hasCapacitorTcp = Boolean(isCapacitor && window.Capacitor?.Plugins?.ElmTcp);
  if (hasCapacitorTcp) {
    if (wifiTitle) wifiTitle.innerText = "TCP Wi-Fi Nativo (Android)";
    if (wifiPill) {
      wifiPill.innerText = "TCP Nativo";
      wifiPill.className = "px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 shrink-0";
    }
    if (wifiHelp) {
      wifiHelp.innerText = "Conexión TCP directa por Wi-Fi al adaptador ELM327 (192.168.0.10:35000). Conéctate primero al Wi-Fi del adaptador en Ajustes de Android.";
    }
    document.getElementById("bridgeHelpWrapper")?.classList.add("hidden");
    document.getElementById("bridgeUrlGroup")?.classList.add("hidden");
    document.getElementById("btnWifi")?.classList.add("hidden");
  } else {
    if (wifiTitle) wifiTitle.innerText = "Wi-Fi Bridge (Puente Python local)";
    if (wifiPill) {
      wifiPill.innerText = "Bridge local";
      wifiPill.className = "px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-800 text-slate-300 border border-slate-700 shrink-0";
    }
    if (wifiHelp) {
      wifiHelp.innerText = "Conecta al adaptador ELM327 Wi-Fi mediante el puente Python local.";
    }
    document.getElementById("bridgeHelpWrapper")?.classList.remove("hidden");
    document.getElementById("bridgeUrlGroup")?.classList.remove("hidden");
    document.getElementById("btnWifi")?.classList.remove("hidden");
  }
}

async function checkLocalBridgeAvailability() {
  if (_bridgeCheckInFlight) return;
  _bridgeCheckInFlight = true;
  _lastBridgeCheckAt = Date.now();
  try {
  const dot = document.getElementById("bridgeStatusDot");
  const txt = document.getElementById("bridgeStatusText");
  const apiPrefix = getApiPrefix();
  const bridgeUrl = getBridgeUrl();
  const syncEnabled = typeof isBackendSyncEnabled === "function" ? isBackendSyncEnabled() : true;
  const isCapacitorTcp = Boolean(window.OBDTransports?.isCapacitorNative?.() && window.Capacitor?.Plugins?.ElmTcp);
  const sameTarget = syncEnabled && !isCapacitorTcp && (
    (apiPrefix === "" && bridgeUrl === window.location.origin) ||
    (apiPrefix !== "" && apiPrefix === bridgeUrl)
  );
  const _timedFetch = (url, opts) => (
    typeof fetchWithTimeout === "function" ? fetchWithTimeout(url, opts, 2000) : fetch(url, opts)
  );

  let sqliteOk = false;
  let sqliteData = null;
  if (syncEnabled) {
    try {
      const apiRes = await _timedFetch(`${apiPrefix}/api/status`, { method: "GET" });
      if (apiRes.ok) {
        sqliteData = await apiRes.json();
        if (sqliteData && sqliteData.sqlite !== false) {
          const vehRes = await _timedFetch(`${apiPrefix}/api/vehicles`, { method: "GET" });
          if (vehRes.ok) {
            const vehData = await vehRes.json();
            if (vehData && Array.isArray(vehData.vehicles)) {
              sqliteOk = true;
            }
          }
        }
      }
    } catch (_) {}
  }

  if (!isCapacitorTcp && window.OBDCore?.ProfileStore) {
    OBDCore.ProfileStore.backendAvailable = sqliteOk;
    if (typeof updateBackendBadge === "function") updateBackendBadge();
  }

  if (isCapacitorTcp) {
    if (dot && txt) {
      dot.className = "w-2 h-2 rounded-full bg-emerald-400 shrink-0";
      txt.innerText = sqliteOk
        ? "TCP Wi-Fi Nativo y SQLite Nube activos"
        : "TCP Wi-Fi Nativo listo • Nube sin conexión";
      txt.className = "text-emerald-300 text-[11px] font-medium truncate";
    }
    return;
  }

  let bridgeOk = false;
  let bridgeData = null;
  if (sameTarget) {
    bridgeOk = Boolean(sqliteData);
    bridgeData = sqliteData;
  } else {
    try {
      const brRes = await _timedFetch(`${bridgeUrl}/api/status`, { method: "GET" });
      if (brRes.ok) {
        bridgeData = await brRes.json();
        bridgeOk = true;
      }
    } catch (_) {}
  }

  if (bridgeOk && bridgeData) {
    updateWifiBadge(bridgeData.wifi);
    if (dot && txt) {
      dot.className = "w-2 h-2 rounded-full bg-emerald-400 shrink-0";
      txt.innerText = sqliteOk
        ? (sameTarget ? "Bridge local y SQLite activos" : "Bridge Wi-Fi y SQLite Nube activos")
        : "Bridge Wi-Fi local activo (sin SQLite)";
      txt.className = "text-emerald-300 text-[11px] font-medium truncate";
    }
  } else if (sqliteOk) {
    if (dot && txt) {
      dot.className = "w-2 h-2 rounded-full bg-sky-400 shrink-0";
      txt.innerText = "SQLite Nube activo • Bridge Wi-Fi no detectado";
      txt.className = "text-sky-300 text-[11px] font-medium truncate";
    }
  } else {
    let isNonLoopbackMixed = false;
    try {
      const bUrl = new URL(bridgeUrl);
      isNonLoopbackMixed =
        window.location.protocol === "https:" &&
        bUrl.protocol === "http:" &&
        bUrl.hostname !== "127.0.0.1" &&
        bUrl.hostname !== "localhost";
    } catch (_) {}
    if (dot && txt) {
      dot.className = "w-2 h-2 rounded-full bg-amber-500 shrink-0";
      txt.innerText = isNonLoopbackMixed
        ? "HTTPS bloquea bridge HTTP remoto: usa http://127.0.0.1:8080"
        : "Bridge local no detectado (opcional para BLE/Serial)";
      txt.className = isNonLoopbackMixed
        ? "text-amber-300 text-[11px] font-medium truncate"
        : "text-slate-400 text-[11px] font-medium truncate";
    }
  }
  } finally {
    _bridgeCheckInFlight = false;
  }
}

function toggleBridgeHelp(forceOpen = null) {
  if (window.OBDTransports?.isCapacitorNative?.() && window.Capacitor?.Plugins?.ElmTcp) {
    openConnectModal("wifi");
    return;
  }
  openConnectModal("wifi");
  toggleBridgeInstructions(forceOpen);
}

async function copyCmd(elId) {
  const txt = document.getElementById(elId)?.innerText || "";
  try {
    await navigator.clipboard.writeText(txt);
    showConnAlert("Comando copiado al portapapeles.", "success");
  } catch (_) {
    showConnAlert("Copie el comando manualmente desde el recuadro.", "info");
  }
}

let selectedNativeBtDevice = null;
let lastNativeBtDevices = [];

function _updateBleConnectButtonLabel() {
  const lbl = document.getElementById("btnConnBleLabel");
  if (!lbl) return;
  const isCan = preferredConnectMode === "can";
  if (selectedNativeBtDevice) {
    const name = selectedNativeBtDevice.name || selectedNativeBtDevice.address || "Bluetooth";
    lbl.innerText = isCan ? `Conectar CAN a ${name}` : `Conectar a ${name}`;
  } else {
    lbl.innerText = isCan ? "Conectar CAN BT (SLCAN)" : "Conectar OBD2 Bluetooth";
  }
}

function selectNativeBtDevice(address) {
  const dev = lastNativeBtDevices.find((d) => d.address === address) || null;
  selectedNativeBtDevice = dev;
  renderNativeBtDevices(lastNativeBtDevices);
  _updateBleConnectButtonLabel();
}

function renderNativeBtDevices(devices) {
  const listEl = document.getElementById("nativeBtDeviceList");
  if (!listEl) return;
  if (!Array.isArray(devices) || devices.length === 0) {
    listEl.innerHTML = `<div class="px-3 py-5 rounded-xl bg-slate-950/50 border border-dashed border-slate-800 text-center text-slate-400 text-[11px]">No se encontraron adaptadores. Enciende el Bluetooth y toca «Buscar».</div>`;
    _updateBleConnectButtonLabel();
    return;
  }
  listEl.innerHTML = devices.map((d) => {
    const isSel = selectedNativeBtDevice?.address === d.address;
    const typeLabel = d.type === "classic" ? "Clásico" : d.type === "dual" ? "Dual" : "BLE";
    const bondedBadge = d.bonded ? `<span class="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] font-semibold">Emparejado</span>` : "";
    const rssiText = d.rssi && d.rssi < 0 ? `<span class="text-slate-400 text-[10px] font-mono">${d.rssi} dBm</span>` : "";
    return `
      <button type="button" onclick="selectNativeBtDevice('${escapeHtml(d.address)}')" aria-pressed="${isSel ? "true" : "false"}"
        class="w-full min-h-[54px] text-left px-3 py-2.5 rounded-xl border transition flex items-center gap-2.5 ${
          isSel
            ? "bg-sky-500/15 border-sky-400 text-white"
            : "bg-slate-950/70 border-slate-800 hover:border-slate-600 text-slate-200"
        }">
        <span class="w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 ${isSel ? "border-sky-400 bg-sky-400 text-slate-950" : "border-slate-600"}" aria-hidden="true">
          ${isSel ? `<svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>` : ""}
        </span>
        <div class="flex-1 min-w-0">
          <div class="font-semibold text-xs sm:text-sm truncate">${escapeHtml(d.name || d.address)}</div>
          <div class="flex flex-wrap items-center gap-1.5 mt-0.5">
            <span class="text-[10px] font-mono text-slate-400 truncate">${escapeHtml(d.address)}</span>
            ${bondedBadge}
          </div>
        </div>
        <div class="flex flex-col items-end gap-1 shrink-0">
          <span class="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 text-[10px] font-semibold">${typeLabel}</span>
          ${rssiText}
        </div>
      </button>
    `;
  }).join("");
  _updateBleConnectButtonLabel();
}

async function scanNativeBluetoothDevices() {
  const btn = document.getElementById("btnScanNativeBt");
  const listEl = document.getElementById("nativeBtDeviceList");
  if (!window.OBDTransports?.CapacitorBluetoothTransport) return [];
  if (btn) {
    btn.disabled = true;
    btn.innerText = "Buscando...";
  }
  if (listEl) {
    listEl.innerHTML = `<p class="text-sky-300 text-[11px]">Escaneando adaptadores BLE y dispositivos emparejados...</p>`;
  }
  try {
    const namePrefix = document.getElementById("inpBleDeviceFilter")?.value?.trim() || "";
    const res = await OBDTransports.CapacitorBluetoothTransport.listDevices({ scanMs: 3000, namePrefix });
    if (!res.ok) {
      if (listEl) listEl.innerHTML = `<p class="text-red-300 text-[11px]">${escapeHtml(res.message || "No se pudo escanear Bluetooth.")}</p>`;
      showConnAlert(res.message || "No se pudo escanear Bluetooth.", "error");
      return [];
    }
    lastNativeBtDevices = res.devices || [];
    if (selectedNativeBtDevice && !lastNativeBtDevices.some((d) => d.address === selectedNativeBtDevice.address)) {
      selectedNativeBtDevice = null;
    }
    if (!selectedNativeBtDevice && lastNativeBtDevices.length > 0) {
      selectedNativeBtDevice = lastNativeBtDevices[0];
    }
    renderNativeBtDevices(lastNativeBtDevices);
    return lastNativeBtDevices;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = "🔍 Buscar";
    }
  }
}

async function connectMode(mode, savedConn = null) {
  const connBtnIds = ["btnConnBle", "btnConnSerial", "btnConnWifi", "btnDemo"];
  const savedBtnStates = connBtnIds.map((id) => {
    const btn = document.getElementById(id);
    return btn ? { btn, html: btn.innerHTML, disabled: btn.disabled } : null;
  }).filter(Boolean);

  const activeBtnIdMap = { ble: "btnConnBle", serial: "btnConnSerial", wifi: "btnConnWifi", demo: "btnDemo" };
  savedBtnStates.forEach(({ btn }) => {
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    if (btn.id === activeBtnIdMap[mode]) {
      btn.innerHTML = `<span class="inline-block animate-spin">⏳</span> <span>Conectando (${escapeHtml(mode.toUpperCase())})...</span>`;
    }
  });

  const span = _connSpan("connect_mode", `Connecting (${mode})`, {
    mode,
    savedConnId: savedConn?.id || null,
  }, { logStart: true });
  const failConn = (msg, type = "error") => {
    span?.fail(msg, { mode });
    if (typeof drainNativeLogsToAppLogger === "function") {
      Promise.resolve(drainNativeLogsToAppLogger("connect_error")).catch(() => {}).finally(() => {
        if (typeof scheduleAutoCloudSync === "function") scheduleAutoCloudSync("connect_error", 1500);
      });
    } else if (typeof scheduleAutoCloudSync === "function") {
      scheduleAutoCloudSync("connect_error", 1500);
    }
    return showConnAlert(msg, type);
  };

  try {
    await disconnectOBD(true, { skipRefreshSessions: true });
    const connectStartIso = new Date().toISOString();
    showConnAlert(`Iniciando conexión (${mode.toUpperCase()})...`, "info");
    let reconnectSpec = null;

    if (mode === "ble") {
      const hasCapacitorBt = Boolean(window.OBDTransports?.isCapacitorNative?.() && window.Capacitor?.Plugins?.ElmBluetooth);
      if (hasCapacitorBt) {
        let targetDev = selectedNativeBtDevice;
        if (!targetDev && savedConn?.config?.address) {
          targetDev = { address: savedConn.config.address, name: savedConn.name || savedConn.config.address, type: "auto" };
        }
        if (!targetDev) {
          const found = await scanNativeBluetoothDevices();
          targetDev = selectedNativeBtDevice || found[0] || null;
        }
        if (!targetDev) {
          return failConn("No se encontró ningún adaptador Bluetooth. Enciende el Bluetooth y verifica que el adaptador esté conectado.", "error");
        }
        const isCanReq = savedConn?.config?.dialect
          ? savedConn.config.dialect === "slcan"
          : (preferredConnectMode === "can");
        const bleDialect = isCanReq ? "slcan" : "elm";
        const bleCanBaud = Number(savedConn?.config?.can_baud || document.getElementById("inpCanSharedBaud")?.value || document.getElementById("inpBleCanBaud")?.value || 500);
        const listenOnly = savedConn?.config?.listen_only !== undefined
          ? Boolean(savedConn.config.listen_only)
          : (isCanReq ? Boolean(document.getElementById("chkCanListenOnly")?.checked) : false);
        const btConnectOpts = {
          address: targetDev.address,
          name: targetDev.name,
          transport: targetDev.type === "classic" ? "classic" : targetDev.type === "ble" ? "ble" : "auto",
          dialect: bleDialect,
          canBaud: bleCanBaud,
          listenOnly,
          serviceUuid: document.getElementById("inpBleServiceUuid")?.value?.trim() || savedConn?.config?.service_uuid || "",
          notifyUuid: document.getElementById("inpBleNotifyUuid")?.value?.trim() || savedConn?.config?.notify_uuid || "",
          writeUuid: document.getElementById("inpBleWriteUuid")?.value?.trim() || savedConn?.config?.write_uuid || "",
        };
        const t = new OBDTransports.CapacitorBluetoothTransport();
        const res = await t.connect(btConnectOpts);
        if (!res.ok) return failConn(res.message, "error");
        activeTransport = t;
        transportType = "ble";
        reconnectSpec = { mode: "ble", driver: "capacitor_bt", options: btConnectOpts };
        showConnAlert(res.message, "success");
      } else {
        if (preferredConnectMode === "can" || savedConn?.config?.dialect === "slcan") {
          return failConn("SLCAN sobre Web Bluetooth no está soportado. Usa Wi-Fi TCP (SLCAN), USB Serial (SLCAN) o la APK Android.", "info");
        }
        if (window.OBDTransports?.isCapacitorNative?.() && !navigator.bluetooth) {
          return failConn("El plugin Bluetooth nativo no está disponible en esta compilación del APK. Usa TCP Wi-Fi Nativo.", "info");
        }
        const t = new OBDTransports.WebBluetoothTransport();
        const res = await t.connect({
          deviceFilter: document.getElementById("inpBleDeviceFilter")?.value?.trim() || "",
          serviceUuid: document.getElementById("inpBleServiceUuid")?.value?.trim() || "",
          notifyUuid: document.getElementById("inpBleNotifyUuid")?.value?.trim() || "",
          writeUuid: document.getElementById("inpBleWriteUuid")?.value?.trim() || "",
        });
        if (!res.ok) return failConn(res.message, "error");
        activeTransport = t;
        transportType = "ble";
        showConnAlert(res.message, "success");
      }
    } else if (mode === "serial") {
      const baud = Number(document.getElementById("inpBaud")?.value || 38400);
      const isCanReq = savedConn?.config?.dialect
        ? savedConn.config.dialect === "slcan"
        : (preferredConnectMode === "can" || document.getElementById("inpSerialDialect")?.value === "slcan");
      const serialDialect = isCanReq ? "slcan" : "elm";
      const canBaud = Number(savedConn?.config?.can_baud || document.getElementById("inpCanSharedBaud")?.value || document.getElementById("inpSerialCanBaud")?.value || 500);
      const listenOnly = savedConn?.config?.listen_only !== undefined
        ? Boolean(savedConn.config.listen_only)
        : (isCanReq ? Boolean(document.getElementById("chkCanListenOnly")?.checked) : false);
      const t = serialDialect === "slcan"
        ? new OBDTransports.SLCANTransport()
        : new OBDTransports.WebSerialTransport();
      const res = serialDialect === "slcan"
        ? await t.connect({ interfaceType: "serial", baudRate: baud || 115200, canBaud, listenOnly })
        : await t.connect(baud);
      if (!res.ok) return failConn(res.message, "error");
      activeTransport = t;
      transportType = serialDialect === "slcan" ? "slcan" : "serial";
      showConnAlert(res.message, "success");
    } else if (mode === "wifi") {
      const ip = savedConn?.host || document.getElementById("inpIp")?.value?.trim() || "192.168.0.10";
      const port = parseInt(savedConn?.port || document.getElementById("inpPort")?.value || "35000", 10);
      const isCanReq = savedConn?.config?.dialect
        ? savedConn.config.dialect === "slcan"
        : (preferredConnectMode === "can" || document.getElementById("inpWifiDialect")?.value === "slcan");
      const wifiDialect = isCanReq ? "slcan" : "relay";
      const wifiCanBaud = Number(savedConn?.config?.can_baud || document.getElementById("inpCanSharedBaud")?.value || document.getElementById("inpWifiCanBaud")?.value || 500);
      const listenOnly = savedConn?.config?.listen_only !== undefined
        ? Boolean(savedConn.config.listen_only)
        : (isCanReq ? Boolean(document.getElementById("chkCanListenOnly")?.checked) : false);
      if (window.OBDTransports?.isCapacitorNative?.() && window.Capacitor?.Plugins?.ElmTcp) {
        const tcpOpts = {
          host: ip,
          port,
          timeoutMs: 5000,
          bindWifi: true,
          dialect: wifiDialect === "slcan" ? "slcan" : "elm",
          canBaud: wifiCanBaud,
          listenOnly,
          vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
        };
        const t = new OBDTransports.CapacitorTcpTransport();
        const res = await t.connect(tcpOpts);
        if (!res.ok) return failConn(res.message, "error");
        activeTransport = t;
        transportType = "wifi";
        reconnectSpec = { mode: "wifi", driver: "capacitor_tcp", options: tcpOpts };
        showConnAlert(res.message || `Conectado por TCP Wi-Fi Nativo (${ip}:${port})`, "success");
      } else {
        const bridgeOpts = {
          ip,
          port,
          mode: wifiDialect,
          canBaud: wifiCanBaud,
          listenOnly,
          bridgeUrl: getBridgeUrl(),
          vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
          connectionId: savedConn && /^\d+$/.test(String(savedConn.id)) ? Number(savedConn.id) : null,
        };
        const t = new OBDTransports.WiFiBridgeTransport(bridgeOpts.bridgeUrl);
        const res = await t.connect(ip, port, {
          mode: bridgeOpts.mode,
          canBaud: bridgeOpts.canBaud,
          listenOnly: bridgeOpts.listenOnly,
          vehicleSlug: bridgeOpts.vehicleSlug,
          connectionId: bridgeOpts.connectionId,
        });
        if (!res.ok) {
          toggleBridgeHelp(true);
          return failConn(res.message, "error");
        }
        toggleBridgeHelp(false);
        activeTransport = t;
        transportType = "wifi";
        reconnectSpec = { mode: "wifi", driver: "wifi_bridge", options: bridgeOpts };
        showConnAlert(res.message || "Conectado por Wi-Fi Bridge", "success");
      }
    } else if (mode === "demo") {
      const t = new OBDTransports.DemoTransport(OBDCore.ProfileStore.getActiveVehicleSlug());
      const res = await t.connect({ vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug() });
      activeTransport = t;
      transportType = "demo";
      showConnAlert(res.message, "success");
    }

    connectionMode = OBDCore.resolveConnectionMode
      ? OBDCore.resolveConnectionMode({
          transportType,
          dialect: activeTransport?.dialect,
          listenOnly: Boolean(activeTransport?.listenOnly),
          monitoring: Boolean(activeTransport?._monitoring),
        })
      : (activeTransport?.dialect === "slcan" || transportType === "slcan" ? "can_direct" : "obd2_full");

    lastConnectContext = reconnectSpec;
    isReconnecting = false;
    if (AppSettings.get("autoRecordOnConnect") && !isAutoRecording && typeof startAutoRecording === "function") {
      await startAutoRecording({ startedAt: connectStartIso });
    }
    registerKeepAliveListeners();
    await syncNativeKeepAliveSession("start");
    await drainNativeLogsToAppLogger("connect");
    resetMinMax();
    prevDpfState = null;
    updateConnectionHeader();
    if (typeof applyConnectionModeUI === "function") applyConnectionModeUI();
    closeConnectModal();
    syncScreenWakeLock();
    const countBadge = document.getElementById("sensorCountBadge");
    if (countBadge) countBadge.innerText = String(getSupportedIds().length);
    if (connectionMode === "obd2_full") {
      if (typeof renderAllSensors === "function") renderAllSensors();
      await refreshVehicleInfo();
      if (vehicleInfo?.vin && vehicleInfo.vin !== "No reportado") {
        if (autoRecording && (!autoRecording.vin || autoRecording.vin === "--")) autoRecording.vin = vehicleInfo.vin;
        if (activeRecording && (!activeRecording.vin || activeRecording.vin === "--")) activeRecording.vin = vehicleInfo.vin;
      }
      if (Boolean(AppSettings.get("autoDetectOnConnect"))) {
        await autoMatchVehicleByVin({ fromConnect: true, silentIfUnchanged: true });
      }
      if (typeof scanDTCs === "function") await scanDTCs();
      drawThermalChart();
    }
    if (typeof refreshSqliteSessions === "function") await refreshSqliteSessions();
    if (typeof updateClientRawCount === "function") updateClientRawCount();
    if (typeof updateRecordingStatusUI === "function") updateRecordingStatusUI();
    span?.end(`Connected via ${transportType} (${connectionMode})`, {
      mode,
      transportType,
      connectionMode,
      adapterVersion: activeTransport?.adapterVersion || null,
      protocol: activeTransport?.protocol || null,
      vin: vehicleInfo?.vin || null,
    });
    if (connectionMode === "obd2_full") {
      startPolling();
    } else {
      stopPolling();
    }
  } catch (err) {
    span?.fail(err, { mode });
    throw err;
  } finally {
    savedBtnStates.forEach(({ btn, html, disabled }) => {
      btn.disabled = disabled;
      btn.removeAttribute("aria-busy");
      btn.innerHTML = html;
    });
    detectCapabilities();
  }
}

async function disconnectOBD(silent = false, opts = {}) {
  const prevMode = transportType;
  if (prevMode !== "disconnected") {
    _connLog("info", "disconnect", `Disconnecting (${prevMode})`, { silent, prevMode });
  }
  if (typeof stopPureCanCaptureUI === "function" && typeof isPureCanCapture !== "undefined" && isPureCanCapture) {
    try { await stopPureCanCaptureUI(true); } catch {}
  } else if (typeof stopPassiveBusMonitorUI === "function") {
    try { await stopPassiveBusMonitorUI(true); } catch {}
  }
  connectionEpoch += 1;
  stopPolling();
  if (typeof isRecordingCsv !== "undefined" && isRecordingCsv && typeof activeRecording !== "undefined" && activeRecording) {
    if (typeof _syncRecordingBuffers === "function") {
      try { _syncRecordingBuffers(activeRecording); } catch {}
    }
    if (typeof _enqueueStreamChunkFlush === "function") {
      try { await _enqueueStreamChunkFlush(activeRecording, true); } catch {}
    }
    if (typeof OBDStorage?.saveRecording === "function") {
      try { await OBDStorage.saveRecording(activeRecording); } catch {}
    }
  }
  if (typeof isAutoRecording !== "undefined" && isAutoRecording && typeof stopAutoRecording === "function") {
    try { await stopAutoRecording({ quiet: true }); } catch {}
  }
  lastConnectContext = null;
  isReconnecting = false;
  _reconnectAttemptCursor = 0;
  _pendingReconnectVerify = false;
  const transportToClose = activeTransport;
  activeTransport = null;
  transportType = "disconnected";
  connectionMode = "disconnected";
  vehicleInfo = null;
  lastDtcResult = null;
  prevDpfState = null;
  await syncNativeKeepAliveSession("stop");
  if (transportToClose) {
    try {
      await transportToClose.disconnect();
    } catch (err) {
      _connLog("warn", "disconnect_transport_error", err?.message || String(err), { prevMode, error: err });
    }
  }
  if (prevMode !== "disconnected" && window.OBDTransports?.isCapacitorNative?.()) {
    await drainNativeLogsToAppLogger("disconnect");
  }
  document.getElementById("vehicleInfoBar")?.classList.add("hidden");
  document.getElementById("canModeBanner")?.classList.add("hidden");
  document.getElementById("replayStatusBanner")?.classList.add("hidden");
  const batBadge = document.getElementById("batBadge");
  if (batBadge) batBadge.innerText = "-- V";
  const pollBadge = document.getElementById("pollBadge");
  if (pollBadge) pollBadge.innerText = "-- ms";
  const monCnt = document.getElementById("monitorFrameCount");
  if (monCnt) monCnt.innerText = "0 tramas";
  const reproBox = document.getElementById("reprocessSummaryBox");
  if (reproBox) { reproBox.classList.add("hidden"); reproBox.innerHTML = ""; }
  const udsBadge = document.getElementById("udsSessionBadge");
  if (udsBadge) {
    udsBadge.textContent = "Sesión: Inactiva";
    udsBadge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-slate-800 text-slate-400 border border-slate-700";
  }
  const wicanBadge = document.getElementById("wicanStatusBadge");
  if (wicanBadge) {
    wicanBadge.textContent = "WiCAN: --";
    wicanBadge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-slate-800 text-slate-400 border border-slate-700";
  }
  const wicanModalLine = document.getElementById("wicanModalStatusLine");
  if (wicanModalLine) wicanModalLine.classList.add("hidden");
  const dtcBox = document.getElementById("dtcContainer");
  if (dtcBox) {
    dtcBox.innerHTML = `<div class="text-xs text-slate-400">Conecta un adaptador en modo OBD2 Completo y escanea DTCs.</div>`;
  }
  updateConnectionHeader();
  if (typeof applyConnectionModeUI === "function") applyConnectionModeUI();
  closeConnectModal();
  syncScreenWakeLock();
  if (!opts.skipRefreshSessions && typeof refreshSqliteSessions === "function") await refreshSqliteSessions();
  if (!silent) showConnAlert("Sesión OBD-II cerrada.", "info");
}

async function refreshVehicleInfo() {
  if (!activeTransport || !activeTransport.readVehicleInfo) return;
  try {
    vehicleInfo = await activeTransport.readVehicleInfo();
    document.getElementById("vInfoVin").innerText = vehicleInfo.vin || "No reportado";
    document.getElementById("vInfoEcu").innerText = vehicleInfo.ecu_name || "--";
    document.getElementById("vInfoCal").innerText = vehicleInfo.cal_id || "--";
    document.getElementById("vehicleInfoBar").classList.remove("hidden");
  } catch (_) {}
}

async function connectWifiVLink() {
  if (window.OBDTransports?.isCapacitorNative?.() && window.Capacitor?.Plugins?.ElmTcp) {
    showConnAlert("En la app móvil, conecta tu teléfono al Wi-Fi del adaptador (ej. V-LINK) desde Ajustes de Android y toca «Conectar por Wi-Fi».", "info");
    return;
  }
  try {
    showConnAlert("Conectando interfaz Wi-Fi del equipo a V-LINK...", "info");
    const res = await fetch(`${getBridgeUrl()}/api/wifi/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ssid: "V-LINK" }),
    });
    const data = await res.json();
    updateWifiBadge(data.wifi);
    showConnAlert(data.ok ? "Solicitud Wi-Fi enviada a V-LINK." : data.message, data.ok ? "success" : "error");
  } catch (_) {
    toggleBridgeHelp(true);
    showConnAlert("Descargue y ejecute obd2-wifi-bridge.py para controlar el Wi-Fi desde el navegador.", "info");
  }
}

function updateWifiBadge(wifi) {
  const lbl = document.getElementById("wifiBtnLabel");
  const btn = document.getElementById("btnWifi");
  if (!lbl || !btn || !wifi) return;
  if (wifi.connected && wifi.ssid && wifi.ssid.toUpperCase() === "V-LINK") {
    lbl.innerText = `V-LINK (${wifi.signal || "OK"})`;
    btn.className = "min-h-[44px] py-2.5 px-3 rounded-xl text-xs font-semibold bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 flex items-center justify-center gap-1 shrink-0";
  } else if (wifi.vlink_visible) {
    lbl.innerText = "V-LINK";
    btn.className = "min-h-[44px] py-2.5 px-3 rounded-xl text-xs font-semibold bg-amber-950/50 border border-amber-500/40 text-amber-300 flex items-center justify-center gap-1 shrink-0";
  }
}

function updateConnectionHeader() {
  const badge = document.getElementById("connBadge");
  const dot = document.getElementById("connDot");
  const txt = document.getElementById("connText");
  const sub = document.getElementById("adapterSubtitle");
  const discBtn = document.getElementById("btnDisconnect");
  const discBtnTop = document.getElementById("btnDisconnectTop");
  const toggleLbl = document.getElementById("drawerToggleLabel");
  const modalDiscSec = document.getElementById("connModalDisconnectSection");
  const modalStatusTag = document.getElementById("connModalStatusTag");

  if (transportType === "disconnected") {
    if (badge) {
      badge.className = "hidden inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-800 text-slate-300 border border-slate-700 shrink-0";
      badge.title = "Desconectado";
    }
    if (dot) dot.className = "w-2 h-2 rounded-full bg-slate-500";
    if (txt) txt.innerText = "Desconectado";
    if (sub) {
      sub.innerText = "SAE J1979 / ISO-TP / UDS (ISO 14229)";
      sub.className = "hidden text-[11px] font-mono text-slate-400 truncate max-w-[260px]";
    }
    discBtn?.classList.add("hidden");
    discBtnTop?.classList.add("hidden");
    modalDiscSec?.classList.add("hidden");
    if (modalStatusTag) {
      modalStatusTag.classList.add("hidden");
      modalStatusTag.innerText = "";
    }
    if (toggleLbl) toggleLbl.innerText = "Conectar";
  } else {
    const labels = {
      ble: ["BLE", "bg-sky-500/20 text-sky-300 border-sky-500/40", "bg-sky-400"],
      serial: ["Serial", "bg-indigo-500/20 text-indigo-300 border-indigo-500/40", "bg-indigo-400"],
      slcan: ["SLCAN", "bg-indigo-500/25 text-indigo-200 border-indigo-400/40", "bg-indigo-400"],
      wifi: ["Wi-Fi", "bg-emerald-500/20 text-emerald-300 border-emerald-500/40", "bg-emerald-400"],
      demo: ["Demo", "bg-amber-500/20 text-amber-300 border-amber-500/40", "bg-amber-400"],
      replay: [activeTransport?.replayBadge || "REPLAY", "bg-purple-500/20 text-purple-200 border-purple-500/40", "bg-purple-400"],
    };
    const [label, cls, dotCls] = labels[transportType] || ["Conectado", "bg-sky-500/20 text-sky-300", "bg-sky-400"];
    if (badge) {
      badge.className = `inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold border shrink-0 cursor-default ${cls}`;
      badge.title = `Conectado (${label})`;
    }
    if (dot) dot.className = `w-2 h-2 rounded-full ${dotCls} pulse-dot`;
    if (txt) txt.innerText = label;
    if (sub) {
      const stnTag = activeTransport?.adapterCapabilities?.supports_stn ? " [STN]" : "";
      sub.innerText = `${activeTransport?.adapterVersion || "ELM327"}${stnTag} • ${activeTransport?.protocol || ""}`;
      sub.className = "hidden sm:block text-[11px] font-mono text-slate-400 truncate max-w-[260px]";
    }
    discBtn?.classList.remove("hidden");
    discBtnTop?.classList.remove("hidden");
    modalDiscSec?.classList.remove("hidden");
    if (modalStatusTag) {
      modalStatusTag.innerText = label;
      modalStatusTag.className = `px-2 py-0.5 rounded-full text-[10px] font-bold border shrink-0 ${cls}`;
    }
    if (toggleLbl) toggleLbl.innerText = "Cambiar";
    updateReplayBanner();
  }
  if (typeof syncDisconnectedHero === "function") syncDisconnectedHero();
  if (typeof updateRecordingStatusUI === "function") updateRecordingStatusUI();
}

function updateReplayBanner() {
  const banner = document.getElementById("replayStatusBanner");
  if (!banner) return;
  if (transportType !== "replay" || !activeTransport?.getReplayStats) {
    banner.classList.add("hidden");
    return;
  }
  const st = activeTransport.getReplayStats();
  banner.classList.remove("hidden");
  const badgeEl = document.getElementById("replayBadgeText");
  const metaEl = document.getElementById("replayMetaText");
  const pauseBtn = document.getElementById("btnReplayPause");
  if (badgeEl) badgeEl.innerText = st.badge || "REPLAY";
  if (metaEl) {
    metaEl.innerText = `Tramas: ${st.rawCount} • Muestras: ${st.sampleCount} • Paso: ${st.stepCount}${st.paused ? " (PAUSADO)" : ""}`;
  }
  if (pauseBtn) pauseBtn.innerText = st.paused ? "▶ Reanudar" : "⏸ Pausar";
}

function _shouldKeepAliveSession(mode) {
  return mode === "wifi" || mode === "ble" || mode === "serial" || mode === "slcan";
}

function _subscribeNativePluginLogs(pluginName) {
  if (_nativeLogSubscriptions.has(pluginName)) return;
  const plugin = window.Capacitor?.Plugins?.[pluginName];
  if (!plugin || typeof plugin.addListener !== "function") return;
  _nativeLogSubscriptions.add(pluginName);
  try {
    plugin.addListener("nativeLog", (payload) => {
      try {
        const logger = typeof OBDAppLogger !== "undefined" ? OBDAppLogger : null;
        if (!logger || typeof logger.ingestExternal !== "function" || !payload) return;
        const list = Array.isArray(payload) ? payload : (Array.isArray(payload.logs) ? payload.logs : [payload]);
        logger.ingestExternal(list, payload?.layer || "android");
      } catch (_) {}
    });
  } catch (err) {
    _connLog("warn", "native_listener_error", `Failed subscribing nativeLog on ${pluginName}`, { pluginName, error: err });
  }
}

function registerKeepAliveListeners() {
  for (const pname of ["ObdKeepAlive", "ElmTcp", "ElmBluetooth"]) {
    _subscribeNativePluginLogs(pname);
  }
  if (keepAliveListenersRegistered) return;
  const plugin = typeof _getKeepAlivePlugin === "function" ? _getKeepAlivePlugin() : null;
  if (!plugin || typeof plugin.addListener !== "function") return;
  keepAliveListenersRegistered = true;

  plugin.addListener("keepAliveTick", () => {
    if (!activeTransport || transportType === "disconnected" || isPolling || isReconnecting) return;
    const interval = transportType === "demo"
      ? _clampNum(AppSettings.get("demoPollIntervalMs"), 200, 3000, 500)
      : _clampNum(AppSettings.get("pollIntervalMs"), 200, 3000, 450);
    if (Date.now() - lastPollStartedAt >= Math.max(150, Math.floor(interval * 0.75))) {
      runPollTick();
    }
  });

  plugin.addListener("appStateChange", (state) => {
    const active = Boolean(state?.isActive);
    _connLog("info", "app_state_change", `App visibility state: ${active ? "active" : "background"}`, { isActive: active });
    if (!active) {
      if (isRecordingCsv && activeRecording) {
        OBDStorage.saveRecording(activeRecording);
      }
      syncNativeKeepAliveSession("update");
      return;
    }
    syncScreenWakeLock();
    drainNativeLogsToAppLogger("resume");
    if (lastConnectContext && (!activeTransport || activeTransport.mode === "disconnected") && !isReconnecting) {
      attemptAutoReconnect();
    } else if (activeTransport && transportType !== "disconnected" && !isPolling) {
      runPollTick();
    }
  });
}

async function syncNativeKeepAliveSession(action = "auto") {
  const plugin = typeof _getKeepAlivePlugin === "function" ? _getKeepAlivePlugin() : null;
  if (!plugin) return;

  const shouldRun = action !== "stop" && transportType !== "disconnected" && _shouldKeepAliveSession(transportType);
  if (!shouldRun) {
    if (typeof plugin.stopSession === "function") {
      try {
        await plugin.stopSession();
      } catch (_) {}
    }
    return;
  }

  const payload = {
    mode: transportType,
    recording: Boolean(isRecordingCsv || (typeof isAutoRecording !== "undefined" && isAutoRecording)),
    sampleCount: (activeRecording?.rows?.length || 0) || (typeof autoRecording !== "undefined" ? (autoRecording?.rows?.length || 0) : 0),
    tickIntervalMs: _clampNum(AppSettings.get("pollIntervalMs"), 200, 3000, 450),
  };
  try {
    if (action === "start" && typeof plugin.startSession === "function") {
      await plugin.startSession(payload);
    } else if (typeof plugin.updateSession === "function") {
      await plugin.updateSession(payload);
    } else if (typeof plugin.startSession === "function") {
      await plugin.startSession(payload);
    }
  } catch (_) {}
}

async function _reconnectFromContext(ctx) {
  if (!ctx) return null;
  if (ctx.driver === "capacitor_tcp") {
    const t = new OBDTransports.CapacitorTcpTransport();
    const res = await t.connect(ctx.options);
    return res.ok ? t : null;
  }
  if (ctx.driver === "capacitor_bt") {
    const t = new OBDTransports.CapacitorBluetoothTransport();
    const res = await t.connect(ctx.options);
    return res.ok ? t : null;
  }
  if (ctx.driver === "wifi_bridge") {
    const t = new OBDTransports.WiFiBridgeTransport(ctx.options.bridgeUrl);
    const res = await t.connect(ctx.options.ip, ctx.options.port, {
      mode: ctx.options.mode || "relay",
      canBaud: ctx.options.canBaud || 500,
      listenOnly: Boolean(ctx.options.listenOnly),
      vehicleSlug: ctx.options.vehicleSlug,
      connectionId: ctx.options.connectionId,
    });
    return res.ok ? t : null;
  }
  return null;
}

var AUTO_RECONNECT_DELAYS = [250, 750, 1500, 3000, 5000, 10000, 15000, 25000];
var _reconnectAttemptCursor = 0;
var _pendingReconnectVerify = false;

async function attemptAutoReconnect(maxAttempts = AUTO_RECONNECT_DELAYS.length) {
  if (isReconnecting || !lastConnectContext) return false;
  const ctx = lastConnectContext;
  const dropStartedAt = Date.now();
  isReconnecting = true;
  _connLog("warn", "reconnect_start", `Starting auto-reconnect (${ctx.driver})`, { driver: ctx.driver, mode: ctx.mode, maxAttempts });
  for (const recRef of [activeRecording, autoRecording].filter(Boolean)) {
    try {
      await OBDStorage.saveRecording(recRef);
    } catch (err) {
      _connLog("error", "reconnect_save_recording_error", err?.message || String(err), { error: err });
    }
  }

  const txt = document.getElementById("connText");
  if (txt) txt.innerText = "Reconectando...";

  try {
    if (activeTransport) {
      try {
        await activeTransport.disconnect();
      } catch (err) {
        _connLog("debug", "reconnect_prev_disconnect_error", err?.message || String(err), { error: err });
      }
    }

    const delays = Array.isArray(AUTO_RECONNECT_DELAYS) && AUTO_RECONNECT_DELAYS.length
      ? AUTO_RECONNECT_DELAYS
      : [250, 750, 1500, 3000, 5000, 10000, 15000, 25000];
    const totalAttempts = Math.max(1, Number(maxAttempts) || delays.length);
    const startOffset = _pendingReconnectVerify ? Math.min(_reconnectAttemptCursor, delays.length - 1) : 0;
    for (let i = 0; i < totalAttempts; i++) {
      if (!lastConnectContext) return false;
      const delayIdx = Math.min(startOffset + i, delays.length - 1);
      const delayMs = delays[delayIdx];
      if (txt) txt.innerText = `Reconectando (${i + 1}/${totalAttempts})...`;
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (!lastConnectContext) return false;
      try {
        const nextTransport = await _reconnectFromContext(ctx);
        if (nextTransport) {
          if (!lastConnectContext) {
            await nextTransport.disconnect().catch(() => {});
            return false;
          }
          activeTransport = nextTransport;
          transportType = ctx.mode;
          connectionMode = OBDCore.resolveConnectionMode
            ? OBDCore.resolveConnectionMode({
                transportType,
                dialect: activeTransport?.dialect,
                listenOnly: Boolean(activeTransport?.listenOnly),
                monitoring: Boolean(activeTransport?._monitoring),
              })
            : connectionMode;
          _reconnectAttemptCursor = delayIdx + 1;
          _pendingReconnectVerify = true;
          updateConnectionHeader();
          if (typeof applyConnectionModeUI === "function") applyConnectionModeUI();
          await syncNativeKeepAliveSession("update");
          const gapMs = Date.now() - dropStartedAt;
          if ((isRecordingCsv || isAutoRecording) && typeof captureCsvGap === "function") {
            captureCsvGap(gapMs, "reconnect_ok", { attempt: i + 1 });
          }
          _connLog("info", "reconnect_ok", `Auto-reconnect succeeded on attempt ${i + 1}`, { attempt: i + 1, gapMs, driver: ctx.driver });
          showConnAlert(`Conexión OBD-II restablecida automáticamente (${Math.round(gapMs / 1000)} s de corte).`, "success");
          return true;
        }
        _connLog("warn", "reconnect_attempt_failed", `Auto-reconnect attempt ${i + 1}/${totalAttempts} failed`, { attempt: i + 1, driver: ctx.driver });
      } catch (err) {
        _connLog("warn", "reconnect_attempt_error", err?.message || String(err), { attempt: i + 1, driver: ctx.driver, error: err });
      }
    }
    _reconnectAttemptCursor = 0;
    _pendingReconnectVerify = false;
    const totalGapMs = Date.now() - dropStartedAt;
    if ((isRecordingCsv || isAutoRecording) && typeof captureCsvGap === "function") {
      captureCsvGap(totalGapMs, "reconnect_exhausted", { attempts: totalAttempts });
    }
    _connLog("error", "reconnect_exhausted", `Auto-reconnect failed after ${totalAttempts} attempts`, { driver: ctx.driver, maxAttempts: totalAttempts, gapMs: totalGapMs });
    if (typeof drainNativeLogsToAppLogger === "function") {
      Promise.resolve(drainNativeLogsToAppLogger("reconnect_exhausted")).catch(() => {}).finally(() => {
        if (typeof scheduleAutoCloudSync === "function") scheduleAutoCloudSync("reconnect_exhausted", 1500);
      });
    } else if (typeof scheduleAutoCloudSync === "function") {
      scheduleAutoCloudSync("reconnect_exhausted", 1500);
    }
    return false;
  } finally {
    isReconnecting = false;
  }
}

async function runPollTick() {
  const transport = activeTransport;
  const epoch = connectionEpoch;
  if (!transport || isPolling || isReconnecting || transportType === "disconnected" || connectionMode !== "obd2_full") return;
  const watchIds = getWatchIdsForActiveTab();
  if (!watchIds.length) return;
  isPolling = true;
  lastPollStartedAt = Date.now();
  const t0 = performance.now();
  try {
    await transport.pollIds(watchIds, OBDCore.ProfileStore.getSignals());
    if (transport !== activeTransport || epoch !== connectionEpoch) return;
    if (transport.mode === "disconnected") {
      _connLog("warn", "poll_transport_disconnected", "Transport reported disconnected during poll tick", { transportType });
      isPolling = false;
      const recovered = await attemptAutoReconnect();
      if (recovered || transport !== activeTransport || epoch !== connectionEpoch) return;
      if (isRecordingCsv && activeRecording && typeof stopCsvLogging === "function") {
        await stopCsvLogging({ quiet: true });
      }
      if (isAutoRecording && autoRecording && typeof stopAutoRecording === "function") {
        await stopAutoRecording({ quiet: true });
      }
      await disconnectOBD(true);
      showConnAlert("Se perdió la conexión con el adaptador.", "error");
      return;
    }

    if (_pendingReconnectVerify) {
      _pendingReconnectVerify = false;
      _reconnectAttemptCursor = 0;
    }
    _pollTickCounter += 1;
    const durationMs = Math.round(performance.now() - t0);
    const slowThresholdMs = transportType === "ble" ? Math.max(2000, watchIds.length * 160) : 1500;
    if (durationMs > slowThresholdMs) {
      _connLog("warn", "poll_tick_slow", `Slow poll tick (${durationMs} ms)`, {
        tick: _pollTickCounter,
        duration_ms: durationMs,
        threshold_ms: slowThresholdMs,
        watchCount: watchIds.length,
        transportType,
      }, { duration_ms: durationMs });
    } else if (_pollTickCounter % 20 === 0) {
      _connLog("info", "poll_tick_summary", `Poll summary (tick #${_pollTickCounter})`, {
        tick: _pollTickCounter,
        duration_ms: durationMs,
        transport_last_poll_ms: transport.lastPollMs || null,
        battery_v: transport.batteryVoltage ?? null,
        recording: Boolean(isRecordingCsv || (typeof isAutoRecording !== "undefined" && isAutoRecording)),
        transportType,
      }, { duration_ms: durationMs });
    }

    updateMinMaxStats(transport.latest || {});
    if (typeof updateClientRawCount === "function") updateClientRawCount();

    if (transport.batteryVoltage) {
      document.getElementById("batBadge").innerText = `${Number(transport.batteryVoltage).toFixed(1)} V`;
    }
    document.getElementById("pollBadge").innerText = `${transport.lastPollMs || "--"} ms`;

    const cooldownMs = _clampNum(AppSettings.get("audioCooldownSec"), 1, 60, 5) * 1000;
    const ectWarn = AppSettings.get("alertEctWarn");
    const ectCrit = AppSettings.get("alertEctCrit");
    const batLow = AppSettings.get("alertBatLow");
    if (audioAlertsEnabled && Date.now() - lastBeepTs > cooldownMs) {
      const ect = transport.latest["0105"]?.value;
      const bat = transport.latest["ATRV"]?.value ?? transport.batteryVoltage;
      const batValid = transport.voltageValid !== false && typeof bat === "number" && bat >= 9.0 && bat <= 16.5;
      if ((typeof ect === "number" && ect >= ectWarn) || (batValid && bat < batLow)) {
        playBeep(typeof ect === "number" && ect >= ectCrit ? 1100 : 780, 0.2);
        lastBeepTs = Date.now();
      }
    }

    if ((isRecordingCsv || (typeof isAutoRecording !== "undefined" && isAutoRecording)) && typeof captureCsvRow === "function") captureCsvRow();
    if (transportType === "replay") updateReplayBanner();

    if (activeTab === "monitor" && typeof updatePostAssemblyUI === "function") {
      updatePostAssemblyUI();
    } else if (activeTab === "explore") {
      if (activeSubTabs.explore === "signals" && typeof updateAllSensorsValues === "function") {
        updateAllSensorsValues();
      } else if (activeSubTabs.explore === "views" && typeof updateCustomViewValues === "function") {
        updateCustomViewValues();
      }
    }
  } catch (err) {
    _connLog("error", "poll_tick_error", err?.message || String(err), {
      error: err,
      transportType,
      tick: _pollTickCounter,
    }, { duration_ms: Math.round(performance.now() - t0) });
  } finally {
    if (epoch === connectionEpoch) {
      isPolling = false;
    }
  }
}

function startPolling() {
  stopPolling();
  if (connectionMode !== "obd2_full") return;
  const interval = transportType === "demo"
    ? _clampNum(AppSettings.get("demoPollIntervalMs"), 200, 3000, 500)
    : _clampNum(AppSettings.get("pollIntervalMs"), 200, 3000, 450);
  pollTimer = setInterval(runPollTick, interval);
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  isPolling = false;
}

function toggleTransportDialect(channel) {
  if (channel === "serial") {
    const dialect = document.getElementById("inpSerialDialect")?.value || "elm";
    document.getElementById("serialCanBaudGroup")?.classList.toggle("hidden", dialect !== "slcan");
    const baudEl = document.getElementById("inpBaud");
    if (dialect === "slcan" && baudEl && baudEl.value === "38400") {
      baudEl.value = "115200";
    }
  } else if (channel === "wifi") {
    const dialect = document.getElementById("inpWifiDialect")?.value || "relay";
    document.getElementById("wifiCanBaudGroup")?.classList.toggle("hidden", dialect !== "slcan");
  } else if (channel === "ble") {
    const dialect = document.getElementById("inpBleDialect")?.value || "elm";
    document.getElementById("bleCanBaudGroup")?.classList.toggle("hidden", dialect !== "slcan");
  }
}
