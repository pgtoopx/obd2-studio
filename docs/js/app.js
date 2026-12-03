/**
 * OBD2 Studio — Main UI Controller
 * Escáner multi-vehículo y multi-protocolo (OBD-II SAE J1979 / ISO-TP / UDS ISO 14229)
 * con respaldo SQLite (server.py) y modo offline completo (catalog.json + IndexedDB).
 */

const DEFAULT_WATCH_IDS = [
  "0105", "0167", "015C", "016B", "010F", "0177", "0146",
  "010B", "0133", "0170_CMD", "0170_ACT", "0171",
  "0110", "012C", "012D", "0111", "010C", "0123", "0149",
  "ATRV", "0142", "012F", "011F", "010D", "0104",
];

const DIESEL_EXTRA_WATCH_IDS = ["017A", "017C_IN", "017C_OUT", "018C", "0178"];

const CHECKLIST_ITEMS = [
  { id: "c1", text: "Nivel de refrigerante en vaso expansor (en frío entre MIN y MAX)" },
  { id: "c2", text: "Calefacción de cabina abierta al máximo durante el purgado inicial" },
  { id: "c3", text: "Verificar apertura de termostato (~82-88°C) y manguera inferior caliente" },
  { id: "c4", text: "Comprobar ausencia de burbujas o fugas en circuito de refrigeración y EGR" },
  { id: "c5", text: "Revisar ajuste de abrazaderas de admisión, turbo e intercooler" },
  { id: "c6", text: "Confirmar presión MAP = Barométrica (~100 kPa) antes de dar arranque" },
  { id: "c7", text: "Verificar conectores eléctricos firmes (MAP, MAF, EGR, Mariposa, ECT)" },
  { id: "c8", text: "Revisar nivel de aceite y ausencia de fugas tras alcanzar temperatura de régimen" },
];

const DEFAULT_CUSTOM_VIEWS = [
  {
    id: "cooling_bleed",
    name: "Control Térmico & Purgado",
    icon: "🌡️",
    description: "Supervisión de refrigerante, aceite y temperaturas auxiliares",
    widgets: [
      { sensor_id: "0105", type: "chart" },
      { sensor_id: "0167", type: "gauge" },
      { sensor_id: "016B", type: "chart" },
      { sensor_id: "015C", type: "gauge" },
      { sensor_id: "011F", type: "card" },
      { sensor_id: "010C", type: "card" },
    ],
  },
  {
    id: "intake_leak",
    name: "Admisión, Turbo & EGR",
    icon: "🌀",
    description: "Verifica fugas de sobrealimentación y respuesta EGR/MAP",
    widgets: [
      { sensor_id: "010B", type: "chart" },
      { sensor_id: "0170_CMD", type: "chart" },
      { sensor_id: "0170_ACT", type: "chart" },
      { sensor_id: "0110", type: "gauge" },
      { sensor_id: "012D", type: "gauge" },
      { sensor_id: "012C", type: "card" },
      { sensor_id: "0177", type: "card" },
      { sensor_id: "010F", type: "card" },
    ],
  },
];

let activeTransport = null;
let transportType = "disconnected";
let activeTab = "post_assembly";
let activeCategoryFilter = "all";
let customViews = [];
let activeCustomViewId = null;
let editingViewId = null;
let builderSelections = {};
let quickAddTargetSensor = null;
let pollTimer = null;
let isPolling = false;
let deferredInstallPrompt = null;

// Preset en vivo activo (o lista por defecto según vehículo)
let activeLiveWatchIds = [...DEFAULT_WATCH_IDS];
let activeLivePresetName = null;

// Min/Max, Info vehículo, DTCs
let sessionMinMax = {};
let vehicleInfo = null;
let lastDtcResult = null;

// Audio alert
let audioAlertsEnabled = false;
let lastBeepTs = 0;
let sharedAudioCtx = null;

// Terminal history
const TERM_HISTORY_KEY = "obd2_term_history";
let termHistory = (() => {
  try {
    const raw = localStorage.getItem(TERM_HISTORY_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (_) {
    return [];
  }
})();
let termHistoryIdx = -1;

// Logger IndexedDB
let isRecordingCsv = false;
let activeRecording = null;
let viewedRecording = null;

// Conexiones guardadas (offline fallback + SQLite)
const LOCAL_CONNECTIONS_KEY = "obd2_saved_connections";
const AUTO_DETECT_ON_CONNECT_KEY = "obd2_auto_detect_on_connect";
const CLOUD_URL_KEY = "obd2_cloud_url";
const DEFAULT_CLOUD_URL = "https://obd2.cognifycl.online";
const DEFAULT_BRIDGE_URL = "http://127.0.0.1:8080";
const APP_SETTINGS_KEY = "obd2_app_settings";
const THEME_STORAGE_KEY = "obd2_theme";
const DPF_PROFILE_KEY = "obd2_active_profile";
let savedConnections = [];

const DEFAULT_APP_SETTINGS = {
  theme: "dark",
  keepScreenAwake: false,
  compactUi: false,
  showMinMaxBadges: true,
  audioEnabled: false,
  audioVolume: 0.25,
  audioTone: "soft",
  audioCooldownSec: 5,
  alertEctWarn: 96,
  alertEctCrit: 103,
  alertBatLow: 11.8,
  alertOnDtc: true,
  alertOnDpfRegen: true,
  pollIntervalMs: 450,
  demoPollIntervalMs: 500,
  autoDetectOnConnect: false,
  autoRecordOnConnect: false,
  dpfProfileId: "generic_diesel",
  cloudUrl: DEFAULT_CLOUD_URL,
  bridgeUrl: DEFAULT_BRIDGE_URL,
  defaultWifiIp: "192.168.0.10",
  defaultWifiPort: 35000,
  defaultSerialBaud: 38400,
  defaultBleFilter: "",
  defaultBleServiceUuid: "",
  defaultBleNotifyUuid: "",
  defaultBleWriteUuid: "",
};

let screenWakeLock = null;
let prevDpfState = null;

function _clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const AppSettings = {
  data: { ...DEFAULT_APP_SETTINGS },

  load() {
    let stored = {};
    try {
      const raw = JSON.parse(localStorage.getItem(APP_SETTINGS_KEY) || "null");
      if (raw && typeof raw === "object") stored = raw;
    } catch (_) {}

    const next = { ...DEFAULT_APP_SETTINGS, ...stored };
    try {
      const legTheme = localStorage.getItem(THEME_STORAGE_KEY);
      if (!("theme" in stored) && (legTheme === "light" || legTheme === "dark")) {
        next.theme = legTheme;
      }
      const legCloud = localStorage.getItem(CLOUD_URL_KEY);
      if (!("cloudUrl" in stored) && legCloud) {
        next.cloudUrl = legCloud;
      }
      const legAuto = localStorage.getItem(AUTO_DETECT_ON_CONNECT_KEY);
      if (!("autoDetectOnConnect" in stored) && legAuto !== null) {
        next.autoDetectOnConnect = legAuto === "1";
      }
      const legDpf = localStorage.getItem(DPF_PROFILE_KEY);
      if (!("dpfProfileId" in stored) && legDpf) {
        next.dpfProfileId = legDpf;
      }
    } catch (_) {}

    this.data = this._normalize(next);
    this._syncLegacyKeys();
    return this.data;
  },

  _normalize(raw) {
    const d = { ...DEFAULT_APP_SETTINGS, ...(raw || {}) };
    d.theme = d.theme === "light" ? "light" : "dark";
    d.keepScreenAwake = Boolean(d.keepScreenAwake);
    d.compactUi = Boolean(d.compactUi);
    d.showMinMaxBadges = d.showMinMaxBadges !== false;
    d.audioEnabled = Boolean(d.audioEnabled);
    d.audioVolume = Math.round(_clampNum(d.audioVolume, 0.05, 1.0, 0.25) * 100) / 100;
    d.audioTone = ["soft", "workshop", "critical"].includes(d.audioTone) ? d.audioTone : "soft";
    d.audioCooldownSec = Math.round(_clampNum(d.audioCooldownSec, 1, 60, 5));
    d.alertEctWarn = _clampNum(d.alertEctWarn, 60, 130, 96);
    d.alertEctCrit = Math.max(d.alertEctWarn + 1, _clampNum(d.alertEctCrit, 70, 140, 103));
    d.alertBatLow = Math.round(_clampNum(d.alertBatLow, 9, 14.5, 11.8) * 10) / 10;
    d.alertOnDtc = d.alertOnDtc !== false;
    d.alertOnDpfRegen = d.alertOnDpfRegen !== false;
    d.pollIntervalMs = Math.round(_clampNum(d.pollIntervalMs, 200, 3000, 450));
    d.demoPollIntervalMs = Math.round(_clampNum(d.demoPollIntervalMs, 200, 3000, 500));
    d.autoDetectOnConnect = Boolean(d.autoDetectOnConnect);
    d.autoRecordOnConnect = Boolean(d.autoRecordOnConnect);
    d.dpfProfileId = String(d.dpfProfileId || "generic_diesel");
    d.cloudUrl = String(d.cloudUrl || DEFAULT_CLOUD_URL).trim().replace(/\/+$/, "") || DEFAULT_CLOUD_URL;
    d.bridgeUrl = String(d.bridgeUrl || DEFAULT_BRIDGE_URL).trim().replace(/\/+$/, "") || DEFAULT_BRIDGE_URL;
    d.defaultWifiIp = String(d.defaultWifiIp || "192.168.0.10").trim() || "192.168.0.10";
    d.defaultWifiPort = Math.round(_clampNum(d.defaultWifiPort, 1, 65535, 35000));
    d.defaultSerialBaud = Math.round(_clampNum(d.defaultSerialBaud, 1200, 1000000, 38400));
    d.defaultBleFilter = String(d.defaultBleFilter || "").trim();
    d.defaultBleServiceUuid = String(d.defaultBleServiceUuid || "").trim();
    d.defaultBleNotifyUuid = String(d.defaultBleNotifyUuid || "").trim();
    d.defaultBleWriteUuid = String(d.defaultBleWriteUuid || "").trim();
    return d;
  },

  _syncLegacyKeys() {
    try {
      localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(this.data));
      localStorage.setItem(THEME_STORAGE_KEY, this.data.theme);
      localStorage.setItem(CLOUD_URL_KEY, this.data.cloudUrl);
      localStorage.setItem(AUTO_DETECT_ON_CONNECT_KEY, this.data.autoDetectOnConnect ? "1" : "0");
      localStorage.setItem(DPF_PROFILE_KEY, this.data.dpfProfileId);
    } catch (_) {}
  },

  get(key) {
    return this.data[key];
  },

  set(key, val) {
    this.data = this._normalize({ ...this.data, [key]: val });
    this._syncLegacyKeys();
    applyAppSettingsRuntime(key);
    return this.data[key];
  },

  replaceAll(nextData) {
    this.data = this._normalize(nextData);
    this._syncLegacyKeys();
    applyAppSettingsRuntime(null);
    return this.data;
  },

  reset() {
    this.data = { ...DEFAULT_APP_SETTINGS };
    this._syncLegacyKeys();
    applyAppSettingsRuntime(null);
    return this.data;
  },
};

function onAutoDetectPrefChange(checked) {
  AppSettings.set("autoDetectOnConnect", Boolean(checked));
}

// Sesiones y bus crudo
let currentRawBusRows = [];
let currentRawBusSource = { type: "client", sessionId: null };

// DPF contextual
let activeVehicleProfileId = localStorage.getItem(DPF_PROFILE_KEY) || "generic_diesel";
const dpfMonitor = new OBDCore.DpfRegenMonitor();

function escapeHtml(str) {
  return String(str === null || str === undefined ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getCloudUrl() {
  const inputVal = document.getElementById("inpCloudUrl")?.value?.trim();
  const chosen = (inputVal || AppSettings.get("cloudUrl") || DEFAULT_CLOUD_URL).trim().replace(/\/+$/, "");
  return chosen || DEFAULT_CLOUD_URL;
}

function onCloudUrlChange(val) {
  const clean = String(val || "").trim().replace(/\/+$/, "") || DEFAULT_CLOUD_URL;
  AppSettings.set("cloudUrl", clean);
}

function initCloudUrlInput() {
  const inp = document.getElementById("inpCloudUrl");
  if (inp) inp.value = AppSettings.get("cloudUrl") || DEFAULT_CLOUD_URL;
}

function getApiPrefix() {
  const isNative = Boolean(
    window.OBDTransports?.isCapacitorNative?.() ||
      window.location.protocol === "capacitor:" ||
      window.location.protocol === "ionic:"
  );
  if (isNative) {
    return getCloudUrl();
  }
  if (
    window.location.protocol !== "file:" &&
    !window.location.hostname.endsWith("github.io")
  ) {
    return "";
  }
  const b = document.getElementById("inpBridgeUrl")?.value?.trim();
  return b || AppSettings.get("bridgeUrl") || DEFAULT_BRIDGE_URL;
}

async function apiFetchJson(path, opts = {}) {
  const url = `${getApiPrefix()}${path}`;
  const resp = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  return { ok: resp.ok, status: resp.status, data: await resp.json() };
}

// =========================================================
// TEMA CLARO / OSCURO, HERO DESCONECTADO & DIÁLOGOS IN-APP
// =========================================================
let emptySkeletonsExpanded = false;
let connAlertTimer = null;

function applyTheme(theme) {
  const isLight = theme === "light";
  const resolved = isLight ? "light" : "dark";
  document.documentElement.classList.toggle("theme-light", isLight);
  AppSettings.data.theme = resolved;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, resolved);
    localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(AppSettings.data));
  } catch (_) {}

  const meta = document.getElementById("metaThemeColor");
  if (meta) meta.setAttribute("content", isLight ? "#f1f5f9" : "#090d16");

  const ico = document.getElementById("themeIcon");
  const btn = document.getElementById("btnThemeToggle");
  if (ico) ico.innerText = isLight ? "🌙" : "☀️";
  if (btn) {
    btn.title = isLight ? "Cambiar a tema Oscuro (Taller)" : "Cambiar a tema Claro (Exterior)";
    btn.setAttribute("aria-pressed", String(isLight));
  }

  _syncSettingsThemeCards(resolved);
  drawThermalChart();
  if (activeTab === "custom_views") updateCustomViewValues();
  redrawActiveRecordingChart();
}

function initTheme() {
  applyTheme(AppSettings.get("theme") === "light" ? "light" : "dark");
}

function toggleTheme() {
  const isLight = document.documentElement.classList.contains("theme-light");
  applyTheme(isLight ? "dark" : "light");
}

function setAppTheme(theme) {
  applyTheme(theme);
}

function _syncSettingsThemeCards(theme) {
  const isLight = theme === "light";
  const darkCard = document.getElementById("setThemeCardDark");
  const lightCard = document.getElementById("setThemeCardLight");
  const darkBadge = document.getElementById("setThemeBadgeDark");
  const lightBadge = document.getElementById("setThemeBadgeLight");
  if (darkCard) {
    darkCard.className = !isLight
      ? "p-3.5 rounded-2xl border text-left transition bg-slate-950 border-sky-500/60 ring-1 ring-sky-500/40 space-y-2"
      : "p-3.5 rounded-2xl border text-left transition bg-slate-950/60 border-slate-800 hover:border-slate-700 space-y-2";
  }
  if (lightCard) {
    lightCard.className = isLight
      ? "p-3.5 rounded-2xl border text-left transition bg-slate-950 border-sky-500/60 ring-1 ring-sky-500/40 space-y-2"
      : "p-3.5 rounded-2xl border text-left transition bg-slate-950/60 border-slate-800 hover:border-slate-700 space-y-2";
  }
  darkBadge?.classList.toggle("hidden", isLight);
  lightBadge?.classList.toggle("hidden", !isLight);
}

function syncDisplayPreferences() {
  document.documentElement.classList.toggle("compact-ui", Boolean(AppSettings.get("compactUi")));
  document.documentElement.classList.toggle("hide-minmax-badges", !AppSettings.get("showMinMaxBadges"));
}

async function syncScreenWakeLock() {
  const want = Boolean(AppSettings.get("keepScreenAwake"));
  const badge = document.getElementById("setWakeLockStatus");
  const supported = Boolean(typeof navigator !== "undefined" && navigator.wakeLock && typeof navigator.wakeLock.request === "function");

  if (!supported) {
    if (badge) {
      badge.innerText = "No soportado";
      badge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono bg-slate-800 text-slate-400 border border-slate-700";
    }
    return;
  }

  const shouldHold = want && transportType !== "disconnected" && document.visibilityState === "visible";
  if (shouldHold) {
    if (!screenWakeLock) {
      try {
        screenWakeLock = await navigator.wakeLock.request("screen");
        screenWakeLock.addEventListener("release", () => {
          screenWakeLock = null;
          _updateWakeLockBadge();
        });
      } catch (_) {
        screenWakeLock = null;
      }
    }
  } else if (screenWakeLock) {
    try {
      await screenWakeLock.release();
    } catch (_) {}
    screenWakeLock = null;
  }
  _updateWakeLockBadge();
}

function _updateWakeLockBadge() {
  const badge = document.getElementById("setWakeLockStatus");
  if (!badge) return;
  const supported = Boolean(typeof navigator !== "undefined" && navigator.wakeLock && typeof navigator.wakeLock.request === "function");
  if (!supported) {
    badge.innerText = "No soportado";
    badge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono bg-slate-800 text-slate-400 border border-slate-700";
    return;
  }
  if (screenWakeLock) {
    badge.innerText = "Activo";
    badge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono bg-emerald-500/20 text-emerald-300 border border-emerald-500/40";
  } else if (AppSettings.get("keepScreenAwake")) {
    badge.innerText = "Listo (al conectar)";
    badge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono bg-sky-500/20 text-sky-300 border border-sky-500/40";
  } else {
    badge.innerText = "Inactivo";
    badge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono bg-slate-800 text-slate-300 border border-slate-700";
  }
}

function prefillConnectionModalDefaults() {
  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el && v !== undefined && v !== null) el.value = String(v);
  };
  setVal("inpCloudUrl", AppSettings.get("cloudUrl"));
  setVal("inpBridgeUrl", AppSettings.get("bridgeUrl"));
  setVal("inpIp", AppSettings.get("defaultWifiIp"));
  setVal("inpPort", AppSettings.get("defaultWifiPort"));
  setVal("inpBaud", AppSettings.get("defaultSerialBaud"));
  setVal("inpBleDeviceFilter", AppSettings.get("defaultBleFilter"));
  setVal("inpBleServiceUuid", AppSettings.get("defaultBleServiceUuid"));
  setVal("inpBleNotifyUuid", AppSettings.get("defaultBleNotifyUuid"));
  setVal("inpBleWriteUuid", AppSettings.get("defaultBleWriteUuid"));
  const chkAuto = document.getElementById("chkAutoDetectOnConnect");
  if (chkAuto) chkAuto.checked = Boolean(AppSettings.get("autoDetectOnConnect"));
}

function applyAppSettingsRuntime(changedKey = null) {
  syncDisplayPreferences();
  audioAlertsEnabled = Boolean(AppSettings.get("audioEnabled"));
  syncAudioButtonUI();
  activeVehicleProfileId = AppSettings.get("dpfProfileId") || "generic_diesel";

  if (!changedKey || changedKey === "theme") {
    applyTheme(AppSettings.get("theme"));
  }
  if (!changedKey || changedKey === "keepScreenAwake") {
    syncScreenWakeLock();
  }
  if (!changedKey || ["cloudUrl", "bridgeUrl", "defaultWifiIp", "defaultWifiPort", "defaultSerialBaud", "defaultBleFilter", "defaultBleServiceUuid", "defaultBleNotifyUuid", "defaultBleWriteUuid", "autoDetectOnConnect"].includes(changedKey)) {
    prefillConnectionModalDefaults();
  }
  if (!changedKey || changedKey === "dpfProfileId") {
    const selDpf = document.getElementById("selDpfProfile");
    if (selDpf && selDpf.value !== activeVehicleProfileId) selDpf.value = activeVehicleProfileId;
    if (activeTab === "post_assembly" && OBDCore.ProfileStore.vehicleHasDpf()) {
      updateDpfRegenUI(activeTransport?.latest || {});
    }
  }
  if ((changedKey === "pollIntervalMs" || changedKey === "demoPollIntervalMs") && transportType !== "disconnected" && activeTransport) {
    startPolling();
  }
  if ((changedKey === "alertEctWarn" || changedKey === "alertEctCrit") && activeTab === "post_assembly") {
    updatePostAssemblyUI();
  }
  syncSettingsControlsFromStore();
}

function syncSettingsControlsFromStore() {
  const s = AppSettings.data;
  const setChecked = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(val);
  };
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el && val !== undefined && val !== null) el.value = String(val);
  };
  _syncSettingsThemeCards(s.theme);
  setChecked("setKeepScreenAwake", s.keepScreenAwake);
  _updateWakeLockBadge();
  setChecked("setCompactUi", s.compactUi);
  setChecked("setShowMinMaxBadges", s.showMinMaxBadges);

  setChecked("setAudioEnabled", s.audioEnabled);
  setVal("setAudioVolume", s.audioVolume);
  const volLbl = document.getElementById("setAudioVolumeLabel");
  if (volLbl) volLbl.innerText = `${Math.round(Number(s.audioVolume || 0.25) * 100)}%`;
  setVal("setAudioTone", s.audioTone);
  setVal("setAudioCooldownSec", s.audioCooldownSec);
  setVal("setAlertEctWarn", s.alertEctWarn);
  setVal("setAlertEctCrit", s.alertEctCrit);
  setVal("setAlertBatLow", s.alertBatLow);
  setChecked("setAlertOnDtc", s.alertOnDtc);
  setChecked("setAlertOnDpfRegen", s.alertOnDpfRegen);

  setVal("setPollIntervalMs", s.pollIntervalMs);
  setVal("setDemoPollIntervalMs", s.demoPollIntervalMs);
  setChecked("setAutoDetectOnConnect", s.autoDetectOnConnect);
  setChecked("setAutoRecordOnConnect", s.autoRecordOnConnect);
  const dpfSel = document.getElementById("setDpfProfileId");
  if (dpfSel) {
    const profiles = OBDCore.VEHICLE_PROFILES || [];
    dpfSel.innerHTML = profiles.map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === s.dpfProfileId ? "selected" : ""}>${escapeHtml(p.name)}</option>`).join("");
  }
  setVal("setCloudUrl", s.cloudUrl);
  setVal("setBridgeUrl", s.bridgeUrl);
  setVal("setDefaultWifiIp", s.defaultWifiIp);
  setVal("setDefaultWifiPort", s.defaultWifiPort);
  setVal("setDefaultSerialBaud", s.defaultSerialBaud);
  setVal("setDefaultBleFilter", s.defaultBleFilter);
  setVal("setDefaultBleServiceUuid", s.defaultBleServiceUuid);
  setVal("setDefaultBleNotifyUuid", s.defaultBleNotifyUuid);
  setVal("setDefaultBleWriteUuid", s.defaultBleWriteUuid);
}

function updateAppSetting(key, val) {
  AppSettings.set(key, val);
  if (key === "audioVolume") {
    const volLbl = document.getElementById("setAudioVolumeLabel");
    if (volLbl) volLbl.innerText = `${Math.round(AppSettings.get("audioVolume") * 100)}%`;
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
    const count = document.getElementById("intakeLevelsGrid")?.children?.length || 0;
    if (toggleBtn) {
      toggleBtn.classList.remove("hidden");
      toggleBtn.setAttribute("aria-expanded", String(emptySkeletonsExpanded));
      toggleBtn.innerText = emptySkeletonsExpanded
        ? "Ocultar tarjetas en espera ▴"
        : `Ver tarjetas en espera (${count}) ▾`;
    }
    if (emptyNote) emptyNote.classList.toggle("hidden", emptySkeletonsExpanded);
    if (wrap) wrap.classList.toggle("hidden", !emptySkeletonsExpanded);
  } else {
    toggleBtn?.classList.add("hidden");
    emptyNote?.classList.add("hidden");
    wrap?.classList.remove("hidden");
  }
}

let activeDialogCleanup = null;

function _hasOtherOpenModal() {
  return ["settingsModal", "connectionModal", "vehicleProfileModal", "moduleModal", "signalModal", "builderModal", "quickAddModal"]
    .some((id) => {
      const el = document.getElementById(id);
      return el && !el.classList.contains("hidden");
    });
}

function _openAppDialog({ mode = "alert", title = "Aviso", message = "", defaultValue = "", confirmLabel = "Aceptar", cancelLabel = "Cancelar", danger = false }) {
  if (typeof activeDialogCleanup === "function") {
    activeDialogCleanup(mode === "prompt" ? null : false);
  }
  const modal = document.getElementById("appDialogModal");
  const backdrop = document.getElementById("appDialogBackdrop");
  const titleEl = document.getElementById("appDialogTitle");
  const msgEl = document.getElementById("appDialogMessage");
  const inputWrap = document.getElementById("appDialogInputWrap");
  const inputEl = document.getElementById("appDialogInput");
  const cancelBtn = document.getElementById("appDialogCancelBtn");
  const confirmBtn = document.getElementById("appDialogConfirmBtn");
  const closeBtn = document.getElementById("appDialogCloseBtn");

  if (!modal || !titleEl || !msgEl || !confirmBtn || !cancelBtn) {
    return Promise.resolve(mode === "prompt" ? defaultValue : mode === "confirm");
  }

  const prevFocus = document.activeElement;
  titleEl.innerText = title;
  msgEl.innerText = message;
  confirmBtn.innerText = confirmLabel;
  cancelBtn.innerText = cancelLabel;
  cancelBtn.classList.toggle("hidden", mode === "alert");

  confirmBtn.className = danger
    ? "min-h-[42px] px-4 py-2 rounded-xl text-xs sm:text-sm font-bold bg-red-500 hover:bg-red-400 text-white transition"
    : "min-h-[42px] px-4 py-2 rounded-xl text-xs sm:text-sm font-bold bg-sky-500 hover:bg-sky-400 text-slate-950 transition";

  if (mode === "prompt") {
    inputWrap?.classList.remove("hidden");
    if (inputEl) inputEl.value = defaultValue || "";
  } else {
    inputWrap?.classList.add("hidden");
  }

  modal.classList.remove("hidden");
  document.body.classList.add("overflow-hidden");

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      modal.classList.add("hidden");
      if (!_hasOtherOpenModal()) {
        document.body.classList.remove("overflow-hidden");
      }
      confirmBtn.removeEventListener("click", onConfirm);
      cancelBtn.removeEventListener("click", onCancel);
      closeBtn?.removeEventListener("click", onCancel);
      backdrop?.removeEventListener("click", onCancel);
      window.removeEventListener("keydown", onKey);
      inputEl?.removeEventListener("keydown", onInputKey);
      activeDialogCleanup = null;
      if (prevFocus && typeof prevFocus.focus === "function") {
        try { prevFocus.focus(); } catch (_) {}
      }
      resolve(result);
    };

    const onConfirm = () => {
      if (mode === "prompt") finish(inputEl?.value ?? "");
      else if (mode === "confirm") finish(true);
      else finish(undefined);
    };
    const onCancel = () => {
      if (mode === "prompt") finish(null);
      else if (mode === "confirm") finish(false);
      else finish(undefined);
    };
    const onKey = (ev) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        onCancel();
      }
    };
    const onInputKey = (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        onConfirm();
      }
    };

    activeDialogCleanup = finish;
    confirmBtn.addEventListener("click", onConfirm);
    cancelBtn.addEventListener("click", onCancel);
    closeBtn?.addEventListener("click", onCancel);
    backdrop?.addEventListener("click", onCancel);
    window.addEventListener("keydown", onKey);
    if (mode === "prompt") inputEl?.addEventListener("keydown", onInputKey);

    setTimeout(() => {
      if (mode === "prompt" && inputEl) {
        inputEl.focus();
        inputEl.select();
      } else {
        confirmBtn.focus();
      }
    }, 10);
  });
}

function showAppAlert(message, opts = {}) {
  return _openAppDialog({
    mode: "alert",
    title: opts.title || "Aviso",
    message,
    confirmLabel: opts.confirmLabel || "Entendido",
    danger: Boolean(opts.danger),
  });
}

function showAppConfirm(message, opts = {}) {
  return _openAppDialog({
    mode: "confirm",
    title: opts.title || "Confirmar acción",
    message,
    confirmLabel: opts.confirmLabel || "Confirmar",
    cancelLabel: opts.cancelLabel || "Cancelar",
    danger: Boolean(opts.danger),
  });
}

function showAppPrompt(message, defaultValue = "", opts = {}) {
  return _openAppDialog({
    mode: "prompt",
    title: opts.title || "Ingresar valor",
    message,
    defaultValue,
    confirmLabel: opts.confirmLabel || "Guardar",
    cancelLabel: opts.cancelLabel || "Cancelar",
  });
}

const chartRedrawMap = new WeakMap();
const chartCanvasSet = new Set();
let chartResizeObserver = null;

function registerChartCanvas(canvas, redrawFn) {
  if (!canvas || typeof redrawFn !== "function") return;
  chartRedrawMap.set(canvas, redrawFn);
  chartCanvasSet.add(canvas);
  if (typeof ResizeObserver !== "undefined") {
    if (!chartResizeObserver) {
      chartResizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const fn = chartRedrawMap.get(entry.target);
          if (typeof fn === "function") fn();
        }
      });
    }
    chartResizeObserver.observe(canvas);
  }
}

window.addEventListener("resize", () => {
  chartCanvasSet.forEach((canvas) => {
    if (!document.body.contains(canvas)) {
      chartCanvasSet.delete(canvas);
      return;
    }
    const fn = chartRedrawMap.get(canvas);
    if (typeof fn === "function") fn();
  });
});

function drawThermalChart() {
  const canvas = document.getElementById("thermalChart");
  if (!canvas) return;
  drawMultiSeriesChart(canvas, activeTransport?.history || {}, [
    { id: "0105", color: "#38bdf8" },
    { id: "016B", color: "#fbbf24" },
    { id: "015C", color: "#34d399" },
  ]);
}

function redrawActiveRecordingChart() {
  const panel = document.getElementById("recordingViewerPanel");
  const canvas = document.getElementById("rvChart");
  if (!panel || panel.classList.contains("hidden") || !canvas || !viewedRecording) return;
  const rows = viewedRecording.rows || [];
  const recHist = {
    "0105": rows.map((r) => ({ t: "", v: r["0105"] })).filter((p) => typeof p.v === "number"),
    "010B": rows.map((r) => ({ t: "", v: r["010B"] })).filter((p) => typeof p.v === "number"),
    "010C_scaled": rows.map((r) => ({ t: "", v: typeof r["010C"] === "number" ? Math.round(r["010C"] / 20) : null })).filter((p) => typeof p.v === "number"),
  };
  drawMultiSeriesChart(canvas, recHist, [
    { id: "0105", color: "#38bdf8" },
    { id: "010B", color: "#c084fc" },
    { id: "010C_scaled", color: "#34d399" },
  ]);
}

// =========================================================
// INICIALIZACIÓN
// =========================================================
async function initApp() {
  AppSettings.load();
  initTheme();
  initCloudUrlInput();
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
  drawThermalChart();
  initDpfProfileSelector();
  renderChecklist();
  renderCategoryPills();
  renderSignalFilterOptions();
  renderAllSensors();
  renderModulesAndFunctions();
  checkLocalBridgeAvailability();
  checkApkUpdatesAndSetLinks().catch(() => {});
  await refreshStoredRecordingsList();
  await refreshSqliteSessions();
  initTerminalSuggestions();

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
    if (isRecordingCsv && activeRecording) {
      OBDStorage.saveRecording(activeRecording);
    }
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flushActive();
    syncScreenWakeLock();
  });
  window.addEventListener("pagehide", flushActive);
}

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
      showConnAlert("No se pudo conectar al backend SQLite remoto. Se mantienen los perfiles offline.", "error");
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
  if (el) {
    if (available) {
      el.innerText = "SQLite Backend";
      el.className = "hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/30";
    } else {
      el.innerText = "Offline PWA";
      el.className = "hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-mono bg-slate-900 text-slate-400 border border-slate-800";
    }
  }

  const sqlBadge = document.getElementById("sqliteActionsBadge");
  if (sqlBadge) {
    sqlBadge.innerText = available ? "SQLite activo" : "Solo con servidor SQLite";
    sqlBadge.className = available
      ? "px-2 py-0.5 rounded-full text-[11px] font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
      : "px-2 py-0.5 rounded-full text-[11px] font-mono bg-amber-500/15 text-amber-300 border border-amber-500/30";
  }

  ["btnUploadJsonlSql", "btnUploadLocalBusSql", "btnRefreshSqlite"].forEach((id) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.disabled = !available;
    btn.title = available ? "" : "Requiere servidor SQLite / Bridge activo";
  });
}

// =========================================================
// VEHÍCULO ACTIVO, AUTO-MATCH VIN & PERFILES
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

  // Mostrar DPF Monitor solo si el vehículo es diésel / tiene postratamiento
  const dpfCard = document.getElementById("dpfMonitorCard");
  if (dpfCard) {
    const hasDpf = OBDCore.ProfileStore.vehicleHasDpf(v);
    dpfCard.classList.toggle("hidden", !hasDpf);
    if (hasDpf && v?.slug?.includes("musso")) {
      activeVehicleProfileId = "ssangyong_d22dtr";
    } else if (hasDpf) {
      activeVehicleProfileId = "generic_diesel";
    }
    initDpfProfileSelector();
  }

  // Ajustar watchIds si no hay preset manual activo
  if (!activeLivePresetName) {
    activeLiveWatchIds = OBDCore.ProfileStore.vehicleHasDpf(v)
      ? [...DEFAULT_WATCH_IDS, ...DIESEL_EXTRA_WATCH_IDS]
      : [...DEFAULT_WATCH_IDS];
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
    return res;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = "🔍 Auto-Detectar";
    }
  }
}

let editingVehicleSlug = null;
let cloneSourceVehicleSlug = null;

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

// =========================================================
// GESTOR DE CONEXIONES GUARDADAS (/api/connections)
// =========================================================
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
        { id: "local_ble", name: "WebBluetooth BLE", transport: "webbluetooth", device_filter: "", config: {} },
        { id: "local_serial", name: "WebSerial 38400", transport: "webserial", baud_rate: 38400, config: {} },
        { id: "local_wifi", name: "Wi-Fi ELM327 (192.168.0.10:35000)", transport: "wifi_tcp", host: "192.168.0.10", port: 35000, config: {} },
      ];
    }
  } catch (_) {
    savedConnections = [];
  }
  renderSavedConnections();
}

function renderSavedConnections() {
  const el = document.getElementById("savedConnectionsList");
  if (!el) return;
  if (!savedConnections.length) {
    el.innerHTML = `<span class="text-xs text-slate-400">No hay conexiones guardadas.</span>`;
    return;
  }
  el.innerHTML = savedConnections.map((c) => {
    const icon = c.transport === "webbluetooth" ? "🔵" : c.transport === "webserial" ? "🔌" : c.transport === "demo" ? "🎮" : "📡";
    return `
      <div class="inline-flex items-center gap-1 bg-slate-900 border border-slate-700 rounded-lg pl-2.5 pr-1 py-1 text-xs">
        <button onclick="connectSavedConnection('${escapeHtml(String(c.id))}')" class="text-slate-200 hover:text-sky-300 font-semibold flex items-center gap-1.5 min-h-[28px]">
          <span>${icon}</span>
          <span>${escapeHtml(c.name)}</span>
        </button>
        <button onclick="deleteSavedConnection('${escapeHtml(String(c.id))}')" class="w-7 h-7 rounded-md flex items-center justify-center text-slate-400 hover:text-red-400 hover:bg-slate-800 transition" title="Eliminar conexión" aria-label="Eliminar conexión">
          <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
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
  if (c.transport === "webbluetooth") {
    if (document.getElementById("inpBleDeviceFilter")) document.getElementById("inpBleDeviceFilter").value = c.device_filter || "";
    if (document.getElementById("inpBleServiceUuid")) document.getElementById("inpBleServiceUuid").value = cfg.service_uuid || "";
    if (document.getElementById("inpBleNotifyUuid")) document.getElementById("inpBleNotifyUuid").value = cfg.notify_uuid || "";
    if (document.getElementById("inpBleWriteUuid")) document.getElementById("inpBleWriteUuid").value = cfg.write_uuid || "";
    switchConnTab("ble");
    await connectMode("ble", c);
  } else if (c.transport === "webserial") {
    if (document.getElementById("inpBaud") && c.baud_rate) document.getElementById("inpBaud").value = String(c.baud_rate);
    switchConnTab("serial");
    await connectMode("serial", c);
  } else if (c.transport === "demo") {
    switchConnTab("demo");
    await connectMode("demo", c);
  } else {
    if (document.getElementById("inpIp")) document.getElementById("inpIp").value = c.host || "192.168.0.10";
    if (document.getElementById("inpPort")) document.getElementById("inpPort").value = String(c.port || 35000);
    switchConnTab("wifi");
    await connectMode("wifi", c);
  }
}

async function saveCurrentConnectionProfile() {
  const name = document.getElementById("inpSaveConnName")?.value?.trim();
  if (!name) return showConnAlert("Ingrese un nombre para guardar la conexión.", "error");
  const activeConnTab = ["ble", "serial", "wifi", "demo"].find((t) => !document.getElementById(`connPanel_${t}`)?.classList.contains("hidden")) || "wifi";
  const transportMap = { ble: "webbluetooth", serial: "webserial", wifi: "wifi_tcp", demo: "demo" };
  const payload = {
    name,
    transport: transportMap[activeConnTab] || "wifi_tcp",
    host: activeConnTab === "wifi" ? (document.getElementById("inpIp")?.value?.trim() || "192.168.0.10") : null,
    port: activeConnTab === "wifi" ? Number(document.getElementById("inpPort")?.value || 35000) : null,
    baud_rate: activeConnTab === "serial" ? Number(document.getElementById("inpBaud")?.value || 38400) : null,
    device_filter: activeConnTab === "ble" ? (document.getElementById("inpBleDeviceFilter")?.value?.trim() || null) : null,
    vehicle_slug: OBDCore.ProfileStore.getActiveVehicleSlug(),
    config: activeConnTab === "ble" ? {
      service_uuid: document.getElementById("inpBleServiceUuid")?.value?.trim() || "",
      notify_uuid: document.getElementById("inpBleNotifyUuid")?.value?.trim() || "",
      write_uuid: document.getElementById("inpBleWriteUuid")?.value?.trim() || "",
    } : {},
  };

  if (OBDCore.ProfileStore.backendAvailable) {
    try {
      const res = await apiFetchJson("/api/connections", { method: "POST", body: JSON.stringify(payload) });
      if (res.ok && res.data?.ok) {
        document.getElementById("inpSaveConnName").value = "";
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

// =========================================================
// MODAL DE CONEXIÓN & CAPACIDADES
// =========================================================
function openConnectModal(defaultTab = null) {
  const modal = document.getElementById("connectionModal");
  if (!modal) return;
  if (transportType === "disconnected") {
    prefillConnectionModalDefaults();
  }
  modal.classList.remove("hidden");
  const tabToOpen = defaultTab || (transportType !== "disconnected" ? transportType : "ble");
  switchConnTab(tabToOpen);
  detectCapabilities();
  checkLocalBridgeAvailability();
  loadSavedConnections();
  document.body.classList.add("overflow-hidden");
}

function closeConnectModal() {
  const modal = document.getElementById("connectionModal");
  if (!modal) return;
  modal.classList.add("hidden");
  if (!_hasOtherOpenModal()) {
    document.body.classList.remove("overflow-hidden");
  }
}

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    const isOpen = (id) => {
      const el = document.getElementById(id);
      return el && !el.classList.contains("hidden");
    };
    if (isOpen("appDialogModal")) return;
    if (isOpen("quickAddModal")) return closeQuickAddModal();
    if (isOpen("builderModal")) return closeViewBuilder();
    if (isOpen("signalModal")) return closeSignalModal();
    if (isOpen("moduleModal")) return closeModuleModal();
    if (isOpen("vehicleProfileModal")) return closeVehicleModal();
    if (isOpen("connectionModal")) return closeConnectModal();
    if (isOpen("settingsModal")) return closeSettingsModal();
  }
});

function switchConnTab(tab) {
  ["ble", "serial", "wifi", "demo"].forEach((t) => {
    const btn = document.getElementById(`tabBtn_${t}`);
    const panel = document.getElementById(`connPanel_${t}`);
    if (btn) {
      btn.className = t === tab
        ? "py-2 px-1 text-center rounded-lg text-xs font-bold transition bg-sky-500 text-slate-950 shadow"
        : "py-2 px-1 text-center rounded-lg text-xs font-semibold transition text-slate-400 hover:text-slate-200 hover:bg-slate-800/60";
    }
    if (panel) panel.classList.toggle("hidden", t !== tab);
  });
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
    navigator.serviceWorker.register("./sw.js").catch(() => {});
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

async function fetchWithTimeout(url, opts = {}, timeoutMs = 2500) {
  if (typeof AbortController === "undefined") {
    return fetch(url, opts);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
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
  return parts.join(" • ") || "Última build";
}

async function checkApkUpdatesAndSetLinks() {
  const isNative = Boolean(
    window.OBDTransports?.isCapacitorNative?.() ||
      window.location.protocol === "capacitor:" ||
      window.location.protocol === "ionic:"
  );
  const heroBar = document.getElementById("apkHeroAssetBar");
  if (isNative && heroBar) {
    heroBar.classList.add("hidden");
  }

  let localMeta = {
    versionCode: 1,
    versionName: "1.0.0",
    commit: "local",
    builtAt: "",
    apkFilename: "obd2-studio-debug.apk",
    releaseRepo: "pgtoopx/obd2-studio",
    releaseTag: "latest",
  };

  try {
    const metaResp = await fetchWithTimeout("./app-meta.json", { cache: "no-store" }, 2000);
    if (metaResp.ok) {
      const parsed = await metaResp.json();
      if (parsed && typeof parsed === "object") {
        localMeta = { ...localMeta, ...parsed };
      }
    }
  } catch (_) {}

  const repo = localMeta.releaseRepo || "pgtoopx/obd2-studio";
  const tag = localMeta.releaseTag || "latest";
  const apkFilename = localMeta.apkFilename || "obd2-studio-debug.apk";
  const defaultGithubUrl = `https://github.com/${repo}/releases/latest/download/${apkFilename}`;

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
      const resp = await fetchWithTimeout(`${prefix}/api/app-version`, { cache: "no-store" }, 2500);
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.ok) {
          apiVersionData = data;
          hasStudioBackend = true;
          if (!isNative && data.local && typeof data.local === "object") {
            localMeta = { ...localMeta, ...data.local };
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
        3500
      );
      if (ghResp.ok) {
        const ghJson = await ghResp.json();
        const parsedGh = parseGithubReleasePayload(ghJson, repo, apkFilename);
        if (parsedGh) remoteMeta = parsedGh;
      }
    } catch (_) {}
  }

  const bestMeta = remoteMeta || localMeta;
  const fallbackSize = apiVersionData?.localApkSizeBytes || null;
  const metaText = formatApkMetaLabel(bestMeta, fallbackSize);

  const apkHref = isSameOriginServer && hasStudioBackend
    ? (apiVersionData?.downloadUrl || "./downloads/obd2-studio-debug.apk")
    : (remoteMeta?.apkUrl || defaultGithubUrl);

  const isExternalUrl = /^https?:\/\//i.test(apkHref);
  for (const id of ["btnDownloadApkHero", "btnDownloadApkModal"]) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.setAttribute("href", apkHref);
    el.setAttribute("download", apkFilename);
    if (isExternalUrl || isNative) {
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noopener noreferrer");
    } else {
      el.removeAttribute("target");
    }
  }

  const heroMetaEl = document.getElementById("apkHeroMeta");
  if (heroMetaEl) heroMetaEl.innerText = metaText;

  const modalMetaEl = document.getElementById("apkModalMeta");
  if (modalMetaEl) {
    modalMetaEl.innerText = isNative
      ? `Instalada: v${localMeta.versionName || "1.0.0"} • Última: ${metaText}`
      : metaText;
  }

  if (isNative && remoteMeta) {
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
      remoteCommit !== localCommit;

    if (hasNewerCode || hasNewerCommit) {
      const updateTextEl = document.getElementById("apkUpdateText");
      const updateBtnEl = document.getElementById("btnApkUpdateNow");
      const bannerEl = document.getElementById("apkUpdateBanner");
      const sizeStr = Number(remoteMeta.sizeBytes) > 0
        ? ` • ${(Number(remoteMeta.sizeBytes) / (1024 * 1024)).toFixed(1)} MB`
        : "";
      if (updateTextEl) {
        updateTextEl.innerText = `v${localMeta.versionName || "1.0.0"} → v${remoteMeta.versionName || "?"}${remoteCommit ? ` (${remoteCommit})` : ""}${sizeStr}`;
      }
      if (updateBtnEl) {
        updateBtnEl.setAttribute("href", remoteMeta.apkUrl || defaultGithubUrl);
        updateBtnEl.setAttribute("download", remoteMeta.apkFilename || apkFilename);
      }
      bannerEl?.classList.remove("hidden");
    }
  }
}

function detectCapabilities() {
  const bleBtn = document.getElementById("btnConnBle");
  const serBtn = document.getElementById("btnConnSerial");
  const blePill = document.getElementById("bleSupportPill");
  const serPill = document.getElementById("serialSupportPill");

  if (navigator.bluetooth) {
    if (blePill) {
      blePill.innerText = "Navegador Compatible";
      blePill.className = "px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30";
    }
    bleBtn?.classList.remove("opacity-60");
  } else {
    if (bleBtn) {
      bleBtn.title = "Su navegador no soporta Web Bluetooth (use Chrome/Edge en Android o PC)";
      bleBtn.classList.add("opacity-60");
    }
    if (blePill) {
      blePill.innerText = "No Compatible";
      blePill.className = "px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30";
    }
  }

  if (navigator.serial) {
    if (serPill) {
      serPill.innerText = "Navegador Compatible";
      serPill.className = "px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30";
    }
    serBtn?.classList.remove("opacity-60");
  } else {
    if (serBtn) {
      serBtn.title = "Su navegador no soporta Web Serial (use Chrome/Edge de escritorio)";
      serBtn.classList.add("opacity-60");
    }
    if (serPill) {
      serPill.innerText = "Solo Escritorio";
      serPill.className = "px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30";
    }
  }

  const wifiTitle = document.getElementById("wifiTransportTitle");
  const wifiPill = document.getElementById("wifiSupportPill");
  const wifiHelp = document.getElementById("wifiTransportHelp");
  const hasCapacitorTcp = Boolean(window.OBDTransports?.isCapacitorNative?.() && window.Capacitor?.Plugins?.ElmTcp);
  if (hasCapacitorTcp) {
    if (wifiTitle) wifiTitle.innerText = "Conexión TCP Wi-Fi Nativa (Android Directo)";
    if (wifiPill) {
      wifiPill.innerText = "TCP Nativo";
      wifiPill.className = "px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30";
    }
    if (wifiHelp) {
      wifiHelp.innerText = "Conexión TCP Wi-Fi Nativa (Android Directo) al adaptador ELM327 (192.168.0.10:35000) con bind de red Wi-Fi, sin Bridge Python.";
    }
    document.getElementById("bridgeHelpWrapper")?.classList.add("hidden");
  } else {
    if (wifiTitle) wifiTitle.innerText = "Wi-Fi Bridge (TCP Local via Python)";
    if (wifiPill) {
      wifiPill.innerText = "Bridge Local";
      wifiPill.className = "px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-slate-800 text-slate-300 border border-slate-700";
    }
    if (wifiHelp) {
      wifiHelp.innerText = "Conecta al adaptador ELM327 Wi-Fi (192.168.0.10:35000) usando el servicio Bridge Python local.";
    }
    document.getElementById("bridgeHelpWrapper")?.classList.remove("hidden");
  }
}

async function checkLocalBridgeAvailability() {
  const dot = document.getElementById("bridgeStatusDot");
  const txt = document.getElementById("bridgeStatusText");
  const apiPrefix = getApiPrefix();
  const bridgeUrl = getBridgeUrl();
  const isCapacitorTcp = Boolean(window.OBDTransports?.isCapacitorNative?.() && window.Capacitor?.Plugins?.ElmTcp);
  const sameTarget = !isCapacitorTcp && (
    (apiPrefix === "" && bridgeUrl === window.location.origin) ||
    (apiPrefix !== "" && apiPrefix === bridgeUrl)
  );

  let sqliteOk = false;
  let sqliteData = null;
  try {
    const apiRes = await fetch(`${apiPrefix}/api/status`, { method: "GET" });
    if (apiRes.ok) {
      sqliteData = await apiRes.json();
      if (sqliteData && sqliteData.sqlite !== false) {
        const vehRes = await fetch(`${apiPrefix}/api/vehicles`, { method: "GET" });
        if (vehRes.ok) {
          const vehData = await vehRes.json();
          if (vehData && Array.isArray(vehData.vehicles)) {
            sqliteOk = true;
          }
        }
      }
    }
  } catch (_) {}

  if (!isCapacitorTcp && window.OBDCore?.ProfileStore) {
    OBDCore.ProfileStore.backendAvailable = sqliteOk;
    updateBackendBadge();
  }

  if (isCapacitorTcp) {
    if (dot && txt) {
      dot.className = "w-2.5 h-2.5 rounded-full bg-emerald-400";
      txt.innerText = sqliteOk
        ? "Conexión TCP Wi-Fi Nativa (Android Directo) y SQLite Cloud activos"
        : "Conexión TCP Wi-Fi Nativa (Android Directo) lista • Cloud offline";
      txt.className = "text-emerald-300 font-medium truncate";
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
      const brRes = await fetch(`${bridgeUrl}/api/status`, { method: "GET" });
      if (brRes.ok) {
        bridgeData = await brRes.json();
        bridgeOk = true;
      }
    } catch (_) {}
  }

  if (bridgeOk && bridgeData) {
    updateWifiBadge(bridgeData.wifi);
    if (dot && txt) {
      dot.className = "w-2.5 h-2.5 rounded-full bg-emerald-400";
      txt.innerText = sqliteOk
        ? (sameTarget ? "Bridge local y SQLite activos" : "Bridge Wi-Fi local y SQLite Cloud activos")
        : "Bridge Wi-Fi local activo (sin SQLite)";
      txt.className = "text-emerald-300 font-medium truncate";
    }
  } else if (sqliteOk) {
    if (dot && txt) {
      dot.className = "w-2.5 h-2.5 rounded-full bg-sky-400";
      txt.innerText = "SQLite Cloud activo • Bridge Wi-Fi local no detectado (opcional si usa BLE/Serial)";
      txt.className = "text-sky-300 font-medium truncate";
    }
  } else {
    if (dot && txt) {
      dot.className = "w-2.5 h-2.5 rounded-full bg-amber-500";
      txt.innerText = "Bridge local no detectado (opcional si usa BLE/Serial)";
      txt.className = "text-slate-400 font-medium truncate";
    }
  }
}

function getBridgeUrl() {
  if (
    !window.OBDTransports?.isCapacitorNative?.() &&
    (window.location.hostname === "127.0.0.1" ||
      window.location.hostname === "localhost")
  ) {
    return window.location.origin;
  }
  return document.getElementById("inpBridgeUrl")?.value?.trim() || AppSettings.get("bridgeUrl") || DEFAULT_BRIDGE_URL;
}

function toggleBridgeHelp(forceOpen = null) {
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

// =========================================================
// CATÁLOGO RESUELTO Y WATCH LIST
// =========================================================
function getResolvedCatalog() {
  const profileSignals = OBDCore.ProfileStore.getSignals();
  if (!profileSignals.length) {
    return OBDCore.SENSOR_CATALOG.map((s) => ({
      ...s,
      signal_key: s.id,
      module_code: "ECM",
      command: s.pid,
      protocol: "obd2_j1979",
      validation_status: "verified",
    }));
  }
  const modulesByCode = Object.fromEntries(OBDCore.ProfileStore.getModules().map((m) => [m.code, m]));
  return profileSignals.map((sig) => {
    const legacy = OBDCore.CATALOG_BY_ID[sig.signal_key];
    const mod = modulesByCode[sig.module_code];
    return {
      ...sig,
      id: sig.signal_key,
      pid: sig.command,
      short: sig.short_name || legacy?.short || sig.signal_key,
      min: sig.min_val ?? legacy?.min ?? 0,
      max: sig.max_val ?? legacy?.max ?? 100,
      protocol: mod?.protocol || (String(sig.command || "").startsWith("22") ? "uds_iso14229" : "obd2_j1979"),
      decoder: legacy?.decoder || null,
    };
  });
}

function getSignalMeta(id) {
  const fromCatalog = OBDCore.CATALOG_BY_ID[id];
  const fromProfile = OBDCore.ProfileStore.getSignal(id);
  if (fromProfile) {
    return {
      ...fromProfile,
      id: fromProfile.signal_key,
      pid: fromProfile.command,
      short: fromProfile.short_name || fromCatalog?.short || fromProfile.signal_key,
      min: fromProfile.min_val ?? fromCatalog?.min ?? 0,
      max: fromProfile.max_val ?? fromCatalog?.max ?? 100,
      decoder: fromCatalog?.decoder || null,
    };
  }
  return fromCatalog || { id, pid: id, name: id, short: id, unit: "", min: 0, max: 100, description: "" };
}

function getSupportedIds() {
  const allIds = getResolvedCatalog().map((s) => s.id);
  if (activeTransport && activeTransport.supportedIds && activeTransport.mode !== "demo") {
    // Mantener también señales UDS del perfil además de los PIDs SAE soportados
    const set = new Set(activeTransport.supportedIds);
    return allIds.filter((id) => set.has(id) || !id.startsWith("01"));
  }
  return allIds;
}

function getWatchIdsForActiveTab() {
  let ids = [];
  if (activeTab === "post_assembly") ids = [...activeLiveWatchIds];
  else if (activeTab === "custom_views") {
    const v = customViews.find((x) => x.id === activeCustomViewId);
    ids = v ? v.widgets.map((w) => w.sensor_id) : [];
  } else if (activeTab === "all_sensors") {
    ids = getFilteredCatalog().slice(0, 18).map((s) => s.id);
  }

  if (lastDtcResult && lastDtcResult.freeze_frame && lastDtcResult.freeze_frame.items) {
    for (const it of lastDtcResult.freeze_frame.items) {
      if (it.pid && !ids.includes(it.pid)) ids.push(it.pid);
    }
  }
  return ids;
}

// =========================================================
// CONEXIÓN MULTI-TRANSPORTE
// =========================================================
async function connectMode(mode, savedConn = null) {
  const connBtnIds = ["btnConnBle", "btnConnSerial", "btnConnWifi", "btnDemo", "btnHeroDemo"];
  const savedBtnStates = connBtnIds.map((id) => {
    const btn = document.getElementById(id);
    return btn ? { btn, html: btn.innerHTML, disabled: btn.disabled } : null;
  }).filter(Boolean);

  const activeBtnIdMap = { ble: "btnConnBle", serial: "btnConnSerial", wifi: "btnConnWifi", demo: "btnDemo" };
  savedBtnStates.forEach(({ btn }) => {
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    if (btn.id === activeBtnIdMap[mode] || (mode === "demo" && btn.id === "btnHeroDemo")) {
      btn.innerHTML = `<span class="inline-block animate-spin">⏳</span> <span>Conectando (${escapeHtml(mode.toUpperCase())})...</span>`;
    }
  });

  try {
    await disconnectOBD(true);
    showConnAlert(`Iniciando conexión (${mode.toUpperCase()})...`, "info");

    if (mode === "ble") {
      const t = new OBDTransports.WebBluetoothTransport();
      const res = await t.connect({
        deviceFilter: document.getElementById("inpBleDeviceFilter")?.value?.trim() || "",
        serviceUuid: document.getElementById("inpBleServiceUuid")?.value?.trim() || "",
        notifyUuid: document.getElementById("inpBleNotifyUuid")?.value?.trim() || "",
        writeUuid: document.getElementById("inpBleWriteUuid")?.value?.trim() || "",
      });
      if (!res.ok) return showConnAlert(res.message, "error");
      activeTransport = t;
      transportType = "ble";
      showConnAlert(res.message, "success");
    } else if (mode === "serial") {
      const baud = document.getElementById("inpBaud")?.value || 38400;
      const t = new OBDTransports.WebSerialTransport();
      const res = await t.connect(baud);
      if (!res.ok) return showConnAlert(res.message, "error");
      activeTransport = t;
      transportType = "serial";
      showConnAlert(res.message, "success");
    } else if (mode === "wifi") {
      const ip = savedConn?.host || document.getElementById("inpIp")?.value?.trim() || "192.168.0.10";
      const port = parseInt(savedConn?.port || document.getElementById("inpPort")?.value || "35000", 10);
      if (window.OBDTransports?.isCapacitorNative?.() && window.Capacitor?.Plugins?.ElmTcp) {
        const t = new OBDTransports.CapacitorTcpTransport();
        const res = await t.connect({
          host: ip,
          port,
          timeoutMs: 5000,
          bindWifi: true,
          vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
        });
        if (!res.ok) return showConnAlert(res.message, "error");
        activeTransport = t;
        transportType = "wifi";
        showConnAlert(res.message || `Conectado por TCP Wi-Fi Nativo (${ip}:${port})`, "success");
      } else {
        const t = new OBDTransports.WiFiBridgeTransport(getBridgeUrl());
        const res = await t.connect(ip, port, {
          vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
          connectionId: savedConn && /^\d+$/.test(String(savedConn.id)) ? Number(savedConn.id) : null,
        });
        if (!res.ok) {
          toggleBridgeHelp(true);
          return showConnAlert(res.message, "error");
        }
        toggleBridgeHelp(false);
        activeTransport = t;
        transportType = "wifi";
        showConnAlert(res.message || "Conectado por Wi-Fi Bridge", "success");
      }
    } else if (mode === "demo") {
      const t = new OBDTransports.DemoTransport(OBDCore.ProfileStore.getActiveVehicleSlug());
      const res = await t.connect({ vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug() });
      activeTransport = t;
      transportType = "demo";
      showConnAlert(res.message, "success");
    }

    resetMinMax();
    prevDpfState = null;
    updateConnectionHeader();
    closeConnectModal();
    syncScreenWakeLock();
    const countBadge = document.getElementById("sensorCountBadge");
    if (countBadge) countBadge.innerText = String(getSupportedIds().length);
    renderAllSensors();
    await refreshVehicleInfo();
    const autoDetectWanted = Boolean(document.getElementById("chkAutoDetectOnConnect")?.checked ?? AppSettings.get("autoDetectOnConnect"));
    if (autoDetectWanted) {
      await autoMatchVehicleByVin({ fromConnect: true, silentIfUnchanged: true });
    }
    await scanDTCs();
    await refreshSqliteSessions();
    updateClientRawCount();
    drawThermalChart();
    if (AppSettings.get("autoRecordOnConnect") && !isRecordingCsv) {
      await startCsvLogging();
    }
    startPolling();
  } finally {
    savedBtnStates.forEach(({ btn, html, disabled }) => {
      btn.disabled = disabled;
      btn.removeAttribute("aria-busy");
      btn.innerHTML = html;
    });
    detectCapabilities();
  }
}

async function disconnectOBD(silent = false) {
  stopPolling();
  if (activeTransport) {
    await activeTransport.disconnect();
    activeTransport = null;
  }
  transportType = "disconnected";
  vehicleInfo = null;
  prevDpfState = null;
  document.getElementById("vehicleInfoBar")?.classList.add("hidden");
  document.getElementById("replayStatusBanner")?.classList.add("hidden");
  updateConnectionHeader();
  closeConnectModal();
  syncScreenWakeLock();
  await refreshSqliteSessions();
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
    btn.className = "min-h-[48px] py-3 px-4 rounded-xl text-xs font-semibold bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 flex items-center justify-center gap-1.5";
  } else if (wifi.vlink_visible) {
    lbl.innerText = "Conectar V-LINK";
    btn.className = "min-h-[48px] py-3 px-4 rounded-xl text-xs font-semibold bg-amber-950/50 border border-amber-500/40 text-amber-300 flex items-center justify-center gap-1.5";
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

  if (transportType === "disconnected") {
    if (badge) badge.className = "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-800 text-slate-300 border border-slate-700 shrink-0";
    if (dot) dot.className = "w-2 h-2 rounded-full bg-slate-500";
    if (txt) txt.innerText = "Desconectado";
    if (sub) sub.innerText = "Escáner Multi-Vehículo • SAE J1979 / ISO-TP / UDS (ISO 14229)";
    discBtn?.classList.add("hidden");
    discBtnTop?.classList.add("hidden");
    modalDiscSec?.classList.add("hidden");
    if (toggleLbl) toggleLbl.innerText = "Conectar";
  } else {
    const labels = {
      ble: ["BLE", "bg-sky-500/20 text-sky-300 border-sky-500/40", "bg-sky-400"],
      serial: ["Serial", "bg-indigo-500/20 text-indigo-300 border-indigo-500/40", "bg-indigo-400"],
      wifi: ["Wi-Fi", "bg-emerald-500/20 text-emerald-300 border-emerald-500/40", "bg-emerald-400"],
      demo: ["Demo", "bg-amber-500/20 text-amber-300 border-amber-500/40", "bg-amber-400"],
      replay: [activeTransport?.replayBadge || "REPLAY", "bg-purple-500/20 text-purple-200 border-purple-500/40", "bg-purple-400"],
    };
    const [label, cls, dotCls] = labels[transportType] || ["Conectado", "bg-sky-500/20 text-sky-300", "bg-sky-400"];
    if (badge) badge.className = `inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold border shrink-0 ${cls}`;
    if (dot) dot.className = `w-2 h-2 rounded-full ${dotCls} pulse-dot`;
    if (txt) txt.innerText = label;
    if (sub) sub.innerText = `${activeTransport?.adapterVersion || "ELM327"} • ${activeTransport?.protocol || ""}`;
    discBtn?.classList.remove("hidden");
    discBtnTop?.classList.remove("hidden");
    modalDiscSec?.classList.remove("hidden");
    if (toggleLbl) toggleLbl.innerText = "Cambiar";
    updateReplayBanner();
  }
  syncDisconnectedHero();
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

function showConnAlert(msg, type = "info") {
  const el = document.getElementById("connAlert");
  if (!el) return;
  if (connAlertTimer) {
    clearTimeout(connAlertTimer);
    connAlertTimer = null;
  }
  el.classList.remove("hidden");
  const styles = {
    error: "bg-red-950/95 border-red-500/60 text-red-200",
    success: "bg-emerald-950/95 border-emerald-500/60 text-emerald-200",
    info: "bg-sky-950/95 border-sky-500/60 text-sky-200",
  };
  el.className = `pointer-events-auto w-full max-w-2xl px-3.5 py-2.5 rounded-xl text-xs sm:text-sm border shadow-2xl backdrop-blur-md flex items-center justify-between gap-3 ${styles[type] || styles.info}`;
  el.innerHTML = `<span class="leading-snug">${escapeHtml(msg)}</span><button type="button" onclick="this.parentElement.classList.add('hidden')" class="min-w-[36px] min-h-[36px] rounded-lg flex items-center justify-center opacity-80 hover:opacity-100 hover:bg-black/15 transition shrink-0" aria-label="Cerrar notificación"><svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>`;
  if (type !== "error") {
    connAlertTimer = setTimeout(() => {
      el.classList.add("hidden");
      connAlertTimer = null;
    }, 6000);
  }
}

// =========================================================
// ALERTAS SONORAS & MIN/MAX
// =========================================================
function syncAudioButtonUI() {
  const btn = document.getElementById("btnAudio");
  const ico = document.getElementById("audioIcon");
  const ectWarn = AppSettings.get("alertEctWarn");
  const batLow = AppSettings.get("alertBatLow");
  if (audioAlertsEnabled) {
    if (ico) ico.innerText = "🔔";
    if (btn) {
      btn.className = "w-8 h-8 rounded-lg flex items-center justify-center text-xs font-semibold bg-amber-500/20 border border-amber-500/40 text-amber-300";
      btn.title = `Alarma acústica activa (ECT >= ${ectWarn}°C o Batería < ${batLow}V)`;
    }
  } else {
    if (ico) ico.innerText = "🔕";
    if (btn) {
      btn.className = "w-8 h-8 rounded-lg flex items-center justify-center text-xs font-semibold text-slate-400 hover:text-amber-300 hover:bg-slate-800/80 transition";
      btn.title = `Alarma acústica si Refrigerante >= ${ectWarn}°C o Batería < ${batLow}V`;
    }
  }
}

function toggleAudioAlert() {
  const next = !audioAlertsEnabled;
  AppSettings.set("audioEnabled", next);
  if (audioAlertsEnabled) {
    playBeep(880, 0.09);
    showConnAlert(
      `Alarma sonora activada (Refrigerante >= ${AppSettings.get("alertEctWarn")}°C o Batería < ${AppSettings.get("alertBatLow")}V).`,
      "info"
    );
  }
}

function playBeep(freq = 920, dur = 0.16, options = {}) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === "suspended" && typeof sharedAudioCtx.resume === "function") {
      sharedAudioCtx.resume().catch(() => {});
    }
    const ctx = sharedAudioCtx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const tone = options.tone || AppSettings.get("audioTone") || "soft";
    const vol = _clampNum(options.volume ?? AppSettings.get("audioVolume"), 0.05, 1.0, 0.25);

    let oscType = "sine";
    let effFreq = Number(freq) || 920;
    let effVol = vol;
    if (tone === "workshop") {
      oscType = "triangle";
      effFreq = Math.round(effFreq * 1.05);
    } else if (tone === "critical") {
      oscType = "sawtooth";
      effFreq = Math.round(effFreq * 1.15);
      effVol = Math.max(0.04, vol * 0.65);
    }

    osc.type = oscType;
    osc.frequency.value = effFreq;
    gain.gain.setValueAtTime(effVol, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + dur);
  } catch (_) {}
}

function testSettingsAudio() {
  playBeep(780, 0.12);
  setTimeout(() => playBeep(1040, 0.16), 140);
}

function updateMinMaxStats(latest) {
  for (const [id, entry] of Object.entries(latest)) {
    const v = entry?.value;
    if (typeof v !== "number" || Number.isNaN(v)) continue;
    if (!sessionMinMax[id]) sessionMinMax[id] = { min: v, max: v };
    else {
      if (v < sessionMinMax[id].min) sessionMinMax[id].min = v;
      if (v > sessionMinMax[id].max) sessionMinMax[id].max = v;
    }
  }
}

function resetMinMax() {
  sessionMinMax = {};
  if (activeTab === "post_assembly") updatePostAssemblyUI();
}

// =========================================================
// POLLING LOOP UNIFICADO
// =========================================================
function startPolling() {
  stopPolling();
  const interval = transportType === "demo"
    ? _clampNum(AppSettings.get("demoPollIntervalMs"), 200, 3000, 500)
    : _clampNum(AppSettings.get("pollIntervalMs"), 200, 3000, 450);
  pollTimer = setInterval(async () => {
    if (!activeTransport || isPolling || transportType === "disconnected") return;
    const watchIds = getWatchIdsForActiveTab();
    if (!watchIds.length) return;
    isPolling = true;
    try {
      await activeTransport.pollIds(watchIds, OBDCore.ProfileStore.getSignals());
      if (activeTransport.mode === "disconnected") {
        await disconnectOBD(true);
        showConnAlert("Se perdió la conexión con el adaptador.", "error");
        return;
      }

      updateMinMaxStats(activeTransport.latest || {});
      updateClientRawCount();

      if (activeTransport.batteryVoltage) {
        document.getElementById("batBadge").innerText = `${Number(activeTransport.batteryVoltage).toFixed(1)} V`;
      }
      document.getElementById("pollBadge").innerText = `${activeTransport.lastPollMs || "--"} ms`;

      const cooldownMs = _clampNum(AppSettings.get("audioCooldownSec"), 1, 60, 5) * 1000;
      const ectWarn = AppSettings.get("alertEctWarn");
      const ectCrit = AppSettings.get("alertEctCrit");
      const batLow = AppSettings.get("alertBatLow");
      if (audioAlertsEnabled && Date.now() - lastBeepTs > cooldownMs) {
        const ect = activeTransport.latest["0105"]?.value;
        const bat = activeTransport.latest["ATRV"]?.value ?? activeTransport.batteryVoltage;
        if ((typeof ect === "number" && ect >= ectWarn) || (typeof bat === "number" && bat > 1 && bat < batLow)) {
          playBeep(typeof ect === "number" && ect >= ectCrit ? 1100 : 780, 0.2);
          lastBeepTs = Date.now();
        }
      }

      if (isRecordingCsv) captureCsvRow();
      if (transportType === "replay") updateReplayBanner();

      if (activeTab === "post_assembly") updatePostAssemblyUI();
      else if (activeTab === "all_sensors") updateAllSensorsValues();
      else if (activeTab === "custom_views") updateCustomViewValues();
    } catch (_) {
    } finally {
      isPolling = false;
    }
  }, interval);
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  isPolling = false;
}

// =========================================================
// TAB 2: MÓDULOS ECU & FUNCIONES DEL VEHÍCULO
// =========================================================
function renderModulesAndFunctions() {
  const modules = OBDCore.ProfileStore.getModules();
  const modGrid = document.getElementById("modulesTopologyGrid");
  if (modGrid) {
    if (!modules.length) {
      modGrid.innerHTML = `<div class="col-span-full text-xs text-slate-400 p-4 text-center">No hay módulos configurados para este vehículo.</div>`;
    } else {
      modGrid.innerHTML = modules.map((m) => {
        const st = m.discovery_status || "assumed";
        const stCls = st === "verified"
          ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
          : st === "discovered"
            ? "bg-sky-500/20 text-sky-300 border-sky-500/40"
            : "bg-amber-500/20 text-amber-300 border-amber-500/40";
        return `
          <div class="bg-slate-950/80 border border-slate-800 rounded-2xl p-4 flex flex-col justify-between gap-3 min-w-0">
            <div class="min-w-0">
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0">
                  <span class="px-2 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-sky-300 font-mono text-xs font-bold">${escapeHtml(m.code)}</span>
                  <h3 class="text-sm font-bold text-white mt-1.5 break-words">${escapeHtml(m.name)}</h3>
                </div>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-bold border ${stCls}">${escapeHtml(st)}</span>
              </div>
              <div class="mt-2 grid grid-cols-2 gap-1.5 text-[11px] font-mono text-slate-400">
                <div>Proto: <span class="text-slate-200">${escapeHtml(m.protocol || "obd2_j1979")}</span></div>
                <div>Bus: <span class="text-sky-300 font-bold">${escapeHtml(m.bus_protocol || "ATSP6")}</span></div>
                <div>TX→RX: <span class="text-slate-200">${escapeHtml(m.tx_id || "7DF")} → ${escapeHtml(m.rx_id || "*")}</span></div>
                <div>Sesión: <span class="text-slate-200">${escapeHtml(m.session_cmd || "--")}</span></div>
                <div>Baud: <span class="text-slate-200">${escapeHtml(m.can_baud || 500)} kbps</span></div>
              </div>
              ${m.notes ? `<p class="text-[11px] text-slate-400 mt-2">${escapeHtml(m.notes)}</p>` : ""}
            </div>
            <div class="flex flex-wrap gap-1.5 pt-2 border-t border-slate-800/80">
              <button onclick="readModuleIdentSheet('${escapeHtml(m.code)}')" class="min-h-[36px] px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30">🪪 Ficha ECU (F180–F19E)</button>
              <button onclick="readModuleDtcsDetailed('${escapeHtml(m.code)}')" class="min-h-[36px] px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/30">🚨 DTCs UDS (19 02/04/06)</button>
              <button onclick="clearModuleDtcs('${escapeHtml(m.code)}')" class="min-h-[36px] px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/30">🧹 Borrar DTCs (14)</button>
              <button onclick="selectModuleForDidSweep('${escapeHtml(m.code)}')" class="min-h-[36px] px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-300 border border-indigo-500/30">🔎 Barrer DIDs</button>
              <button onclick="switchToModule('${escapeHtml(m.code)}')" class="min-h-[36px] px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700">🔀 Activar Bus</button>
              <button type="button" onclick="openModuleModal('${escapeHtml(m.code)}')" aria-label="Editar módulo ${escapeHtml(m.code)}" title="Editar módulo ${escapeHtml(m.code)}" class="min-h-[36px] px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700 transition">✏️ Editar</button>
              <button type="button" onclick="deleteModuleProfile('${escapeHtml(m.code)}')" aria-label="Eliminar módulo ${escapeHtml(m.code)}" title="Eliminar módulo ${escapeHtml(m.code)}" class="min-h-[36px] px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30 transition">🗑️ Eliminar</button>
            </div>
          </div>`;
      }).join("");
    }
  }

  const funcs = OBDCore.ProfileStore.getFunctions();
  const fnGrid = document.getElementById("vehicleFunctionsGrid");
  if (fnGrid) {
    if (!funcs.length) {
      fnGrid.innerHTML = `<div class="col-span-full text-xs text-slate-400 p-4 text-center">No hay funciones definidas para este vehículo.</div>`;
    } else {
      fnGrid.innerHTML = funcs.map((f) => {
        const safety = f.safety_level || "read_only";
        const safetyCls = safety === "read_only"
          ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
          : "bg-amber-500/15 text-amber-300 border-amber-500/30";
        const typeLabel = f.function_type === "live_preset" ? "Preset Vivo" : f.function_type || "Función";
        const isLive = f.function_type === "live_preset";
        return `
          <div class="bg-slate-950/80 border border-slate-800 rounded-2xl p-4 flex flex-col justify-between gap-3">
            <div>
              <div class="flex flex-wrap items-center justify-between gap-1.5">
                <span class="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-slate-800 text-sky-300">${escapeHtml(f.module_code || "ECM")} • ${escapeHtml(typeLabel)}</span>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-bold border ${safetyCls}">${escapeHtml(safety)}</span>
              </div>
              <h3 class="text-sm font-bold text-white mt-2">${escapeHtml(f.name)}</h3>
              <p class="text-[11px] text-slate-400 mt-1">${escapeHtml(f.description || "")}</p>
              <div class="mt-2 text-[10px] font-mono text-slate-500">
                ${isLive ? `Señales (${(f.watch_ids || []).length}): ${escapeHtml((f.watch_ids || []).join(", "))}` : `Comandos: ${escapeHtml((f.commands || []).join(", "))}`}
              </div>
            </div>
            <button onclick="executeVehicleFunction('${escapeHtml(f.code)}')" class="w-full py-2 rounded-xl text-xs font-bold transition ${isLive ? "bg-emerald-500 hover:bg-emerald-400 text-slate-950" : "bg-sky-500 hover:bg-sky-400 text-slate-950"}">
              ${isLive ? "📊 Aplicar Preset al Monitor" : "▶ Ejecutar Función"}
            </button>
          </div>`;
      }).join("");
    }
  }

  // Sincronizar selector de módulos en Terminal y Barrido DIDs
  const termSel = document.getElementById("termModuleSelect");
  if (termSel) {
    termSel.innerHTML = `<option value="">Módulo actual (${escapeHtml(activeTransport?.activeModuleCode || "ECM")})</option>` +
      modules.map((m) => `<option value="${escapeHtml(m.code)}">${escapeHtml(m.code)} (${escapeHtml(m.tx_id)}→${escapeHtml(m.rx_id || "*")})</option>`).join("");
  }
  const sweepSel = document.getElementById("didSweepModuleSelect");
  if (sweepSel) {
    const prev = sweepSel.value;
    sweepSel.innerHTML = modules.length
      ? modules.map((m) => `<option value="${escapeHtml(m.code)}">${escapeHtml(m.code)} — ${escapeHtml(m.name)} (${escapeHtml(m.tx_id)}→${escapeHtml(m.rx_id || "*")})</option>`).join("")
      : `<option value="ECM">ECM (7E0→7E8)</option>`;
    if (prev && modules.some((m) => m.code === prev)) sweepSel.value = prev;
  }
}

let lastDiscoveredEcus = [];

const SCAN_MODE_LABELS = {
  powertrain_11bit: "Tren Motriz 11-bit",
  standard_can_11bit: "CAN 11-bit Ampliado",
  full_11bit_700_7ff: "Barrido 700..7FF",
  can_29bit: "CAN 29-bit",
  kwp2000_legacy: "KWP2000 Legacy",
};

async function runEcuDiscovery() {
  if (!activeTransport || !activeTransport.discoverEcus) {
    return showConnAlert("Conecte un adaptador (BLE, Serial, Wi-Fi o Demo) para escanear módulos.", "error");
  }
  const scanSelect = document.getElementById("ecuScanModeSelect");
  const scanMode = scanSelect?.value || "powertrain_11bit";
  const modeLabel = SCAN_MODE_LABELS[scanMode] || scanMode;
  const btn = document.getElementById("btnDiscoverEcus");
  if (btn) { btn.disabled = true; btn.innerText = `⏳ Escaneando (${modeLabel})...`; }
  try {
    const res = await activeTransport.discoverEcus(scanMode, null, 400);
    updateClientRawCount();
    const panel = document.getElementById("ecuDiscoveryPanel");
    const listEl = document.getElementById("ecuDiscoveryList");
    const sumEl = document.getElementById("ecuDiscoverySummary");
    panel?.classList.remove("hidden");
    const ecus = res?.ecus || [];
    lastDiscoveredEcus = ecus;
    if (sumEl) {
      sumEl.innerText = `Modo: ${modeLabel} (${res?.bus_protocol || "ATSP6"}) • Detectados: ${ecus.length} ECU(s) • VIN: ${res?.vin || "No reportado"}`;
    }
    if (listEl) {
      listEl.innerHTML = ecus.length
        ? ecus.map((e, idx) => {
          const protoBadge = e.protocol === "kwp2000_iso14230"
            ? "KWP2000"
            : (e.supports_uds ? "UDS OK" : "OBD-II");
          return `
          <div class="p-3 rounded-xl bg-slate-900 border border-slate-800 space-y-2 text-xs">
            <div class="flex items-center justify-between gap-2">
              <span class="font-mono font-bold text-sky-300">${escapeHtml(e.suggested_code || "ECU")} • ${escapeHtml(e.tx_id)} → ${escapeHtml(e.rx_id)}</span>
              <div class="flex items-center gap-1">
                <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-sky-300 border border-slate-700">${escapeHtml(e.bus_protocol || "ATSP6")}</span>
                <span class="px-2 py-0.5 rounded text-[10px] font-bold ${e.supports_uds ? "bg-emerald-500/20 text-emerald-300" : "bg-slate-800 text-slate-300"}">
                  ${protoBadge}
                </span>
              </div>
            </div>
            <div class="text-[11px] font-mono text-slate-400">
              Sistema: <span class="text-slate-200">${escapeHtml(e.system_name || e.name || "--")}</span><br/>
              VIN: <span class="text-slate-200">${escapeHtml(e.vin || "--")}</span><br/>
              Parte OEM: <span class="text-slate-200">${escapeHtml(e.part_number || "--")}</span>
            </div>
            <div class="flex flex-wrap gap-1.5 pt-1">
              <button onclick="switchDiscoveredModule(${idx})" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">
                🔀 Activar Bus
              </button>
              <button onclick="identifyDiscoveredModule(${idx})" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30">
                🪪 Identificar
              </button>
              <button onclick="saveDiscoveredModule(${idx})" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30">
                💾 Guardar en perfil
              </button>
            </div>
          </div>`;
        }).join("")
        : `<div class="col-span-full text-xs text-slate-400">No se detectaron respuestas en modo ${escapeHtml(modeLabel)}.</div>`;
    }
    if (OBDCore.ProfileStore.backendAvailable && res?.persisted_modules?.length) {
      await OBDCore.ProfileStore.refreshVehicle(OBDCore.ProfileStore.getActiveVehicleSlug());
      applyActiveVehicleToUI();
    }
    showConnAlert(`Descubrimiento finalizado (${modeLabel}): ${ecus.length} módulo(s) encontrados.`, "success");
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "📡 Escanear Módulos (Discovery)"; }
  }
}

function _discoveredToModuleDef(ecu) {
  const bp = ecu.bus_protocol || "ATSP6";
  const proto = ecu.protocol || (["ATSP3", "ATSP4", "ATSP5"].includes(bp) ? "kwp2000_iso14230" : "uds_iso14229");
  return {
    code: ecu.suggested_code || `ECU_${ecu.tx_id}`,
    name: ecu.name || ecu.system_name || `Módulo ${ecu.tx_id}`,
    tx_id: ecu.tx_id,
    rx_id: ecu.rx_id,
    protocol: proto,
    bus_protocol: bp,
    session_cmd: proto === "kwp2000_iso14230" ? "1081" : (proto === "uds_iso14229" ? "1003" : null),
    can_baud: ["ATSP8", "ATSP9"].includes(bp) ? 250 : (["ATSP3", "ATSP4", "ATSP5"].includes(bp) ? 10 : 500),
    discovery_status: "discovered",
  };
}

async function switchDiscoveredModule(idx) {
  const ecu = lastDiscoveredEcus[idx];
  if (!ecu || !activeTransport?.switchModule) return;
  const mod = _discoveredToModuleDef(ecu);
  const res = await activeTransport.switchModule(mod);
  updateClientRawCount();
  showConnAlert(`Bus direccionado a ${mod.code} [${mod.bus_protocol}] (${mod.tx_id} → ${mod.rx_id})`, res.ok ? "success" : "info");
}

async function identifyDiscoveredModule(idx) {
  const ecu = lastDiscoveredEcus[idx];
  if (!ecu || !activeTransport?.execScannerCommand) return;
  const mod = _discoveredToModuleDef(ecu);
  const cmds = mod.protocol === "kwp2000_iso14230"
    ? ["1A80", "1A90"]
    : (mod.protocol === "obd2_j1979" ? ["0902", "0904", "090A"] : ["22F190", "22F187", "22F197", "22F188"]);
  const res = await activeTransport.execScannerCommand(mod, cmds, {
    vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
    signals: OBDCore.ProfileStore.getSignals(),
  });
  updateClientRawCount();
  renderFunctionExecutionResult(`Identificación de ${mod.code} (${mod.bus_protocol})`, `${mod.tx_id} → ${mod.rx_id}`, res);
}

async function saveDiscoveredModule(idx) {
  const ecu = lastDiscoveredEcus[idx];
  if (!ecu) return;
  const defaultCode = ecu.suggested_code || (ecu.tx_id === "7E0" ? "ECM" : ecu.tx_id === "7E1" ? "TCM" : `ECU_${ecu.tx_id}`);
  const code = await showAppPrompt("Código del módulo (ej: ECM, TCM, ABS):", defaultCode, {
    title: "Guardar módulo descubierto",
    confirmLabel: "Guardar",
  });
  if (!code || !code.trim()) return;
  const mod = _discoveredToModuleDef(ecu);
  const slug = OBDCore.ProfileStore.getActiveVehicleSlug();
  const cleanCode = code.trim().toUpperCase();
  const payload = {
    ...mod,
    code: cleanCode,
    name: ecu.system_name || (ecu.part_number ? `${cleanCode} (${ecu.part_number})` : `Módulo ${cleanCode}`),
    discovery_status: "discovered",
  };
  await persistModuleToProfile(slug, payload);
}

let editingModuleCode = null;
let editingModuleVehicleSlug = null;

function openModuleModal(editCode = null, targetSlug = null) {
  const modal = document.getElementById("moduleModal");
  if (!modal) return;
  const vSlug = targetSlug ? String(targetSlug) : OBDCore.ProfileStore.getActiveVehicleSlug();
  editingModuleVehicleSlug = vSlug;
  const targetCode = editCode ? String(editCode).trim().toUpperCase() : null;
  const mod = targetCode ? OBDCore.ProfileStore.getModule(targetCode, vSlug) : null;
  editingModuleCode = mod ? mod.code : null;
  const isEdit = Boolean(editingModuleCode);

  const titleEl = document.getElementById("moduleModalTitle");
  if (titleEl) {
    titleEl.innerText = isEdit ? `Editar Módulo ECU (${vSlug})` : `Agregar Módulo ECU (${vSlug})`;
  }

  const codeEl = document.getElementById("modCode");
  if (codeEl) {
    codeEl.value = isEdit ? mod.code : "";
    codeEl.disabled = isEdit;
    codeEl.classList.toggle("opacity-60", isEdit);
    codeEl.classList.toggle("cursor-not-allowed", isEdit);
  }

  document.getElementById("modName").value = isEdit ? (mod.name || mod.code) : "";
  document.getElementById("modProtocol").value = isEdit ? (mod.protocol || "uds_iso14229") : "uds_iso14229";
  document.getElementById("modBusProtocol").value = isEdit ? (mod.bus_protocol || "ATSP6") : "ATSP6";
  document.getElementById("modTx").value = isEdit ? (mod.tx_id || mod.tx_header || "7E0") : "7E1";
  document.getElementById("modRx").value = isEdit ? (mod.rx_id || mod.rx_header || "7E8") : "7E9";
  document.getElementById("modSessionCmd").value = isEdit ? (mod.session_cmd || "") : "1003";
  document.getElementById("modDiscoveryStatus").value = isEdit ? (mod.discovery_status || "assumed") : "assumed";
  const keepaliveEl = document.getElementById("modKeepaliveCmd");
  if (keepaliveEl) keepaliveEl.value = isEdit ? (mod.keepalive_cmd || "") : "3E80";
  const baudEl = document.getElementById("modCanBaud");
  if (baudEl) baudEl.value = isEdit && mod.can_baud != null ? String(mod.can_baud) : "500";
  const notesEl = document.getElementById("modNotes");
  if (notesEl) notesEl.value = isEdit ? (mod.notes || "") : "";

  modal.classList.remove("hidden");
  document.body.classList.add("overflow-hidden");
}

function closeModuleModal() {
  editingModuleCode = null;
  editingModuleVehicleSlug = null;
  document.getElementById("moduleModal")?.classList.add("hidden");
  if (!_hasOtherOpenModal()) {
    document.body.classList.remove("overflow-hidden");
  }
}

async function saveModuleFromModal() {
  const code = (editingModuleCode || document.getElementById("modCode").value).trim().toUpperCase();
  const name = document.getElementById("modName").value.trim() || code;
  if (!code) return showConnAlert("Ingrese el código del módulo (ej: TCM).", "error");
  const busProtocol = document.getElementById("modBusProtocol")?.value || "ATSP6";
  const rawBaud = Number(document.getElementById("modCanBaud")?.value);
  const canBaud = Number.isFinite(rawBaud) && rawBaud > 0
    ? Math.round(rawBaud)
    : (["ATSP8", "ATSP9"].includes(busProtocol) ? 250 : (["ATSP3", "ATSP4", "ATSP5"].includes(busProtocol) ? 10 : 500));
  const keepaliveVal = document.getElementById("modKeepaliveCmd")?.value.trim().toUpperCase() || null;
  const notesVal = document.getElementById("modNotes")?.value.trim() || null;
  const slug = editingModuleVehicleSlug || OBDCore.ProfileStore.getActiveVehicleSlug();
  const payload = {
    code,
    name,
    protocol: document.getElementById("modProtocol").value,
    bus_protocol: busProtocol,
    tx_id: document.getElementById("modTx").value.trim().toUpperCase() || "7DF",
    rx_id: document.getElementById("modRx").value.trim().toUpperCase() || "7E8",
    session_cmd: document.getElementById("modSessionCmd").value.trim().toUpperCase() || null,
    keepalive_cmd: keepaliveVal,
    discovery_status: document.getElementById("modDiscoveryStatus").value,
    can_baud: canBaud,
    notes: notesVal,
  };
  if (editingModuleCode) {
    const res = await OBDCore.ProfileStore.updateModule(slug, editingModuleCode, payload);
    if (!res.ok) {
      return showConnAlert(res.error || "Error actualizando módulo.", "error");
    }
    const savedCode = editingModuleCode;
    closeModuleModal();
    await refreshAfterProfileMutation(false);
    showConnAlert(`Módulo ${savedCode} actualizado.`, "success");
    return;
  }
  const saved = await persistModuleToProfile(slug, payload);
  if (saved) closeModuleModal();
}

async function persistModuleToProfile(slug, modPayload) {
  const res = await OBDCore.ProfileStore.createModule(slug, modPayload);
  if (!res.ok) {
    showConnAlert(res.error || "Error guardando módulo.", "error");
    return false;
  }
  await refreshAfterProfileMutation(false);
  showConnAlert(
    `Módulo ${modPayload.code} guardado ${OBDCore.ProfileStore.backendAvailable ? "en SQLite" : "localmente"}.`,
    "success"
  );
  return true;
}

async function deleteModuleProfile(moduleCode) {
  const slug = OBDCore.ProfileStore.getActiveVehicleSlug();
  const mod = OBDCore.ProfileStore.getModule(moduleCode);
  if (!mod) return;
  if (OBDCore.ProfileStore.backendAvailable && mod.inherited_from && mod.inherited_from !== slug) {
    return showConnAlert(
      `El módulo '${mod.code}' es heredado de '${mod.inherited_from}'. Cambie a ese perfil para eliminarlo.`,
      "info"
    );
  }
  const confirmed = await showAppConfirm(
    `¿Eliminar el módulo ECU "${mod.name || mod.code}" (${mod.code}) del perfil activo?`,
    {
      title: "Eliminar Módulo ECU",
      confirmLabel: "Eliminar",
      danger: true,
    }
  );
  if (!confirmed) return;

  const res = await OBDCore.ProfileStore.deleteModule(slug, mod.code);
  if (!res.ok) {
    return showConnAlert(res.error || "No se pudo eliminar el módulo.", "error");
  }
  applyActiveVehicleToUI();
  showConnAlert(`Módulo ${mod.code} eliminado.`, "success");
}

async function switchToModule(moduleCode) {
  if (!activeTransport || !activeTransport.switchModule) {
    return showConnAlert("Conecte un adaptador primero.", "error");
  }
  const mod = OBDCore.ProfileStore.getModule(moduleCode);
  const res = await activeTransport.switchModule(mod);
  updateClientRawCount();
  showConnAlert(`Bus direccionado a ${moduleCode} (${mod?.tx_id || "7DF"} → ${mod?.rx_id || "*"})`, res.ok ? "success" : "info");
}

async function identifyModule(moduleCode) {
  if (!activeTransport || !activeTransport.execScannerCommand) {
    return showConnAlert("Conecte un adaptador primero.", "error");
  }
  const mod = OBDCore.ProfileStore.getModule(moduleCode);
  const cmds = mod?.protocol === "kwp2000_iso14230"
    ? ["1A80", "1A90"]
    : (mod?.protocol === "obd2_j1979" ? ["0902", "0904", "090A"] : ["22F190", "22F187", "22F197", "22F188", "22F194", "22F195"]);
  const res = await activeTransport.execScannerCommand(mod, cmds, {
    vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
    signals: OBDCore.ProfileStore.getSignals(),
  });
  updateClientRawCount();
  renderFunctionExecutionResult(`Identificación de ${moduleCode}`, `${mod?.tx_id || "7DF"} → ${mod?.rx_id || "*"}`, res);
}

async function readModuleDtcs(moduleCode) {
  return readModuleDtcsDetailed(moduleCode);
}

async function readModuleIdentSheet(moduleCode) {
  if (!activeTransport || !activeTransport.readEcuIdentSheet) {
    return showConnAlert("Conecte un adaptador (BLE, Serial, Wi-Fi o Demo) primero.", "error");
  }
  const mod = OBDCore.ProfileStore.getModule(moduleCode);
  const panel = document.getElementById("functionExecPanel");
  const titleEl = document.getElementById("functionExecTitle");
  const subEl = document.getElementById("functionExecSubtitle");
  const contentEl = document.getElementById("functionExecContent");
  panel?.classList.remove("hidden");
  if (titleEl) titleEl.innerText = `Ficha Técnica ECU (ISO 14229 F180–F19E) • ${moduleCode}`;
  if (subEl) subEl.innerText = `${mod?.tx_id || "7DF"} → ${mod?.rx_id || "*"} • Consultando 18 identificadores...`;
  if (contentEl) contentEl.innerHTML = `<div class="text-xs text-sky-300 p-3">Leyendo DIDs estándar F180..F19E...</div>`;

  const res = await activeTransport.readEcuIdentSheet(mod, {
    vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
  });
  updateClientRawCount();
  if (!res || !res.ok) {
    if (contentEl) contentEl.innerHTML = `<div class="text-xs text-red-300 p-3 rounded-xl bg-red-950/30 border border-red-500/30">${escapeHtml(res?.error || "No se pudo leer la ficha ECU.")}</div>`;
    return;
  }

  const dids = res.dids || [];
  if (subEl) {
    subEl.innerText = `${mod?.tx_id || "7DF"} → ${mod?.rx_id || "*"} • Soportados: ${res.supported_count || 0}/${dids.length}`;
  }
  if (contentEl) {
    contentEl.innerHTML = `
      <div class="overflow-x-auto rounded-xl border border-slate-800">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-900 text-slate-400 font-mono text-[11px]">
            <tr>
              <th class="py-2 px-3">DID</th>
              <th class="py-2 px-3">Descripción ISO 14229</th>
              <th class="py-2 px-3">Valor Decodificado</th>
              <th class="py-2 px-3">Bytes Hex</th>
              <th class="py-2 px-3">Estado</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-800/80 bg-slate-950/70">
            ${dids.map((d) => `
              <tr class="hover:bg-slate-900/50">
                <td class="py-2 px-3 font-mono font-bold text-sky-300">${escapeHtml(d.did)}</td>
                <td class="py-2 px-3 text-slate-300">${escapeHtml(d.label)}</td>
                <td class="py-2 px-3 font-mono font-semibold ${d.ok ? "text-emerald-300" : "text-slate-500"}">${d.ok ? escapeHtml(d.value ?? "--") : "--"}</td>
                <td class="py-2 px-3 font-mono text-[11px] text-slate-400">${d.ok ? escapeHtml(d.raw_hex || "--") : ""}</td>
                <td class="py-2 px-3 text-[11px]">
                  ${d.ok
                    ? `<span class="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-bold">OK</span>`
                    : `<span class="px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 font-mono">${escapeHtml(d.nrc ? `NRC 0x${d.nrc.nrc}` : (d.error || "N/A"))}</span>`}
                </td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>`;
  }
  panel?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function _renderSnapshotHtml(snap) {
  if (!snap) return "";
  if (!snap.ok) {
    return `<div class="text-[11px] text-slate-400 font-mono">Snapshot (19 04): ${escapeHtml(snap.nrc ? `NRC 0x${snap.nrc.nrc} (${snap.nrc.description})` : (snap.error || "No disponible"))}</div>`;
  }
  const recs = snap.records || [];
  if (!recs.length) {
    return `<div class="text-[11px] text-slate-400 font-mono">Snapshot (19 04): Sin registros almacenados.</div>`;
  }
  return recs.map((r) => `
    <div class="p-2.5 rounded-lg bg-slate-900/90 border border-slate-700/80 space-y-1.5">
      <div class="text-[11px] font-mono font-bold text-sky-300">Snapshot Registro 0x${escapeHtml(r.record_number)} (${(r.items || []).length} DIDs)</div>
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
        ${(r.items || []).map((it) => `
          <div class="px-2 py-1 rounded bg-slate-950 border border-slate-800 text-[11px] flex justify-between gap-2">
            <span class="text-slate-300"><code class="text-sky-400">${escapeHtml(it.did)}</code> ${escapeHtml(it.label)}</span>
            <span class="font-mono font-bold text-emerald-300">${escapeHtml(it.value ?? "--")} ${escapeHtml(it.unit || "")}</span>
          </div>`).join("")}
      </div>
    </div>`).join("");
}

function _renderExtendedDataHtml(ext) {
  if (!ext) return "";
  if (!ext.ok) {
    return `<div class="text-[11px] text-slate-400 font-mono">Extended Data (19 06): ${escapeHtml(ext.nrc ? `NRC 0x${ext.nrc.nrc} (${ext.nrc.description})` : (ext.error || "No disponible"))}</div>`;
  }
  const recs = ext.records || [];
  if (!recs.length) {
    return `<div class="text-[11px] text-slate-400 font-mono">Extended Data (19 06): Sin registros adicionales.</div>`;
  }
  return `
    <div class="p-2.5 rounded-lg bg-slate-900/90 border border-slate-700/80 space-y-1">
      <div class="text-[11px] font-mono font-bold text-purple-300">Extended Data (19 06)</div>
      <div class="flex flex-wrap gap-2 text-[11px] font-mono">
        ${recs.map((r) => `<span class="px-2 py-1 rounded bg-slate-950 border border-slate-800 text-slate-200">Rec 0x${escapeHtml(r.record_number)}: <strong class="text-purple-300">${escapeHtml(r.data_hex || "--")}</strong>${r.uint_be !== null && r.uint_be !== undefined ? ` (${escapeHtml(r.uint_be)})` : ""}</span>`).join("")}
      </div>
    </div>`;
}

async function readModuleDtcsDetailed(moduleCode) {
  if (!activeTransport || !activeTransport.readModuleDtcsDetailed) {
    return showConnAlert("Conecte un adaptador primero.", "error");
  }
  const mod = OBDCore.ProfileStore.getModule(moduleCode);
  const panel = document.getElementById("functionExecPanel");
  const titleEl = document.getElementById("functionExecTitle");
  const subEl = document.getElementById("functionExecSubtitle");
  const contentEl = document.getElementById("functionExecContent");
  panel?.classList.remove("hidden");
  if (titleEl) titleEl.innerText = `DTCs UDS (19 02 / 19 04 / 19 06) • ${moduleCode}`;
  if (subEl) subEl.innerText = `${mod?.tx_id || "7DF"} → ${mod?.rx_id || "*"} • Consultando memoria de fallas...`;
  if (contentEl) contentEl.innerHTML = `<div class="text-xs text-sky-300 p-3">Leyendo DTCs, Snapshot y Extended Data...</div>`;

  const res = await activeTransport.readModuleDtcsDetailed(mod, {
    includeDetails: true,
    vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
    signals: OBDCore.ProfileStore.getSignals(),
  });
  updateClientRawCount();

  if (!res || !res.ok) {
    if (contentEl) contentEl.innerHTML = `<div class="text-xs text-red-300 p-3 rounded-xl bg-red-950/30 border border-red-500/30">${escapeHtml(res?.error || "Error leyendo DTCs del módulo.")}</div>`;
    return;
  }

  const dtcs = res.dtcs || [];
  if (subEl) {
    subEl.innerText = `${mod?.tx_id || "7DF"} → ${mod?.rx_id || "*"} • ${dtcs.length} falla(s)${res.availability_mask ? ` • Máscara 0x${res.availability_mask}` : ""}`;
  }
  if (contentEl) {
    if (!dtcs.length) {
      contentEl.innerHTML = `<div class="px-3 py-2.5 rounded-xl bg-emerald-950/30 border border-emerald-500/30 text-xs text-emerald-300">✅ Módulo ${escapeHtml(moduleCode)} sin DTCs registrados.</div>`;
    } else {
      contentEl.innerHTML = dtcs.map((dt) => {
        const flags = Object.entries(dt.status_flags || {}).filter(([, v]) => v).map(([k]) => k).join(", ");
        return `
          <div class="p-3 rounded-xl bg-red-950/20 border border-red-500/30 space-y-2 text-xs">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="font-mono font-black text-sm text-red-300">${escapeHtml(dt.full_code || dt.code)}</span>
              ${dt.status_hex ? `<span class="font-mono text-[10px] text-slate-400">Status 0x${escapeHtml(dt.status_hex)}${flags ? ` (${escapeHtml(flags)})` : ""}</span>` : `<span class="font-mono text-[10px] text-slate-400">Modo ${escapeHtml(dt.mode_cmd || "03")}</span>`}
            </div>
            <div class="text-slate-200">${escapeHtml(dt.description || "")}</div>
            ${_renderSnapshotHtml(dt.snapshot)}
            ${_renderExtendedDataHtml(dt.extended_data)}
          </div>`;
      }).join("");
    }
  }
  panel?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function clearModuleDtcs(moduleCode) {
  if (!activeTransport || !activeTransport.clearModuleDtcs) {
    return showConnAlert("Conecte un adaptador primero.", "error");
  }
  const mod = OBDCore.ProfileStore.getModule(moduleCode);
  const confirmed = await showAppConfirm(
    `Borrado UDS de DTCs (14 FF FF FF) en módulo ${moduleCode}\n\n` +
    "PRECONDICIÓN KOEO OBLIGATORIA:\n" +
    "• Llave en contacto (ON) con motor APAGADO (0 RPM).\n" +
    "• Se verificará RPM (010C) antes de enviar 14 FF FF FF.\n\n" +
    "¿Desea continuar?",
    { title: `Borrar DTCs UDS (${moduleCode})`, confirmLabel: "Continuar", danger: true }
  );
  if (!confirmed) return;

  let res = await activeTransport.clearModuleDtcs(mod, false, {
    vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
  });
  updateClientRawCount();

  if (res && res.koeo_warning) {
    const force = await showAppConfirm(
      `GUARDIA KOEO ACTIVA: ${res.error}\n\n` +
      "Recomendado: apagar el motor, dejar en contacto ON y reintentar.\n" +
      "¿Desea FORZAR el envío de 14 FF FF FF de todas formas?",
      { title: "Advertencia KOEO", confirmLabel: "Forzar envío", danger: true }
    );
    if (!force) {
      return showConnAlert(res.error, "error");
    }
    res = await activeTransport.clearModuleDtcs(mod, true, {
      vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
    });
    updateClientRawCount();
  }

  if (res && res.ok) {
    showConnAlert(res.message || `DTCs borrados en ${moduleCode}.`, "success");
    await readModuleDtcsDetailed(moduleCode);
  } else {
    showConnAlert(res?.error || `No se pudieron borrar los DTCs de ${moduleCode}.`, "error");
  }
}

function selectModuleForDidSweep(moduleCode) {
  const sel = document.getElementById("didSweepModuleSelect");
  if (sel) sel.value = moduleCode;
  document.getElementById("didSweepPanel")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function _saveCapturedDidsOffline(slug, moduleCode, hits) {
  const v = OBDCore.ProfileStore.getVehicle(slug);
  if (!v) return { inserted: [], skipped_verified: [] };
  const existing = [...(v.signals || [])];
  const byKey = new Map(existing.map((s) => [s.signal_key, s]));
  const inserted = [];
  const skippedVerified = [];

  for (const h of hits || []) {
    const did = String(h.did || "").toUpperCase();
    if (did.length !== 4) continue;
    const cmd = `22${did}`;
    const prevCmd = byKey.get(cmd);
    const sigKey = (prevCmd && String(prevCmd.module_code || "").toUpperCase() !== moduleCode)
      ? `${moduleCode}_${cmd}`
      : cmd;
    const prev = byKey.get(sigKey);
    if (prev && prev.validation_status === "verified") {
      skippedVerified.push(sigKey);
      continue;
    }
    const identMeta = OBDCore.ISO14229_IDENT_DIDS?.[did];
    const isAscii = Boolean(identMeta?.mode === "ascii") ||
      (Boolean(h.ascii_preview) && h.ascii_preview.length >= Math.max(3, (h.byte_length || 1) - 1));
    const sigObj = {
      ...(prev || {}),
      signal_key: sigKey,
      module_code: moduleCode,
      command: cmd,
      response_prefix: `62${did}`,
      name: identMeta?.label || `DID ${did} (${moduleCode})`,
      short_name: did,
      unit: "",
      category: did.startsWith("F1") ? "identification" : "general",
      min_val: 0,
      max_val: isAscii ? 0 : 65535,
      description: `DID ${did} capturado en barrido read-only (${moduleCode}). Muestra: ${h.ascii_preview || h.payload_hex || "--"}`,
      bix: 0,
      bit_len: isAscii ? 0 : Math.min(32, (h.byte_length || 1) * 8),
      endian: "big",
      signed: false,
      mul: 1,
      div: 1,
      add_offset: 0,
      min_bytes: Math.max(1, h.byte_length || 1),
      special_decoder: isAscii ? "ascii" : null,
      validation_status: "captured",
      access_mode: "read_only",
      source: "did_sweep",
    };
    byKey.set(sigKey, sigObj);
    inserted.push(sigKey);
  }
  v.signals = Array.from(byKey.values());
  OBDCore.ProfileStore.saveOfflineVehicle(v);
  return { inserted, skipped_verified: skippedVerified };
}

async function runDidSweep() {
  if (!activeTransport || !activeTransport.sweepUdsDids) {
    return showConnAlert("Conecte un adaptador (BLE, Serial, Wi-Fi o Demo) para barrer DIDs.", "error");
  }
  const modCode = document.getElementById("didSweepModuleSelect")?.value || "ECM";
  const startDid = (document.getElementById("didSweepStart")?.value || "F180").trim().toUpperCase();
  const endDid = (document.getElementById("didSweepEnd")?.value || "F19F").trim().toUpperCase();
  const sessionCmd = document.getElementById("didSweepSession")?.value || null;
  const saveToCatalog = Boolean(document.getElementById("didSweepSaveCatalog")?.checked);
  const mod = OBDCore.ProfileStore.getModule(modCode);
  const slug = OBDCore.ProfileStore.getActiveVehicleSlug();

  const btn = document.getElementById("btnRunDidSweep");
  const outEl = document.getElementById("didSweepResults");
  if (btn) { btn.disabled = true; btn.innerText = "⏳ Barriendo DIDs..."; }
  if (outEl) {
    outEl.innerHTML = `<div class="text-xs text-indigo-300 py-3">Ejecutando barrido read-only <code>22 ${escapeHtml(startDid)}..${escapeHtml(endDid)}</code> en ${escapeHtml(modCode)}...</div>`;
  }

  try {
    const res = await activeTransport.sweepUdsDids(mod, {
      startDid,
      endDid,
      delayMs: 40,
      maxCount: 256,
      sessionCmd: sessionCmd || null,
      saveToCatalog,
      vehicleSlug: slug,
    });
    updateClientRawCount();

    if (!res || !res.ok) {
      if (outEl) outEl.innerHTML = `<div class="text-xs text-red-300 text-left">${escapeHtml(res?.error || "Error ejecutando barrido DIDs.")}</div>`;
      return;
    }

    let savedSummary = res.saved_catalog || null;
    if (saveToCatalog && (res.hits || []).length) {
      if (OBDCore.ProfileStore.backendAvailable && transportType === "wifi") {
        await OBDCore.ProfileStore.refreshVehicle(slug);
        applyActiveVehicleToUI();
      } else {
        savedSummary = _saveCapturedDidsOffline(slug, modCode, res.hits);
        applyActiveVehicleToUI();
      }
    }

    const hits = res.hits || [];
    const nrcCount = res.nrc_count ?? (res.nrc_responses || []).length;
    const savedHtml = savedSummary
      ? `<span class="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">Catálogo: +${(savedSummary.inserted || []).length} nuevas, ${(savedSummary.updated || []).length} act., ${(savedSummary.skipped_verified || []).length} verified protegidas</span>`
      : "";

    const hitsTable = hits.length
      ? `<div class="overflow-x-auto rounded-xl border border-slate-800 text-left">
          <table class="w-full text-xs">
            <thead class="bg-slate-900 text-slate-400 font-mono text-[11px]">
              <tr>
                <th class="py-2 px-3">DID</th>
                <th class="py-2 px-3">Etiqueta / Nota</th>
                <th class="py-2 px-3">Bytes</th>
                <th class="py-2 px-3">Payload Hex (62)</th>
                <th class="py-2 px-3">Vista Previa ASCII</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-800/80 bg-slate-950/70">
              ${hits.map((h) => `
                <tr class="hover:bg-slate-900/50">
                  <td class="py-2 px-3 font-mono font-bold text-indigo-300">${escapeHtml(h.did)}</td>
                  <td class="py-2 px-3 text-slate-300">${escapeHtml(h.known_label || "DID propietario")}</td>
                  <td class="py-2 px-3 font-mono text-slate-400">${escapeHtml(h.byte_length)}</td>
                  <td class="py-2 px-3 font-mono text-emerald-300">${escapeHtml(h.payload_hex)}</td>
                  <td class="py-2 px-3 font-mono text-slate-200">${escapeHtml(h.ascii_preview || "--")}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>`
      : `<div class="text-xs text-slate-400 py-2">No se detectaron respuestas positivas <code>62</code> en el rango ${escapeHtml(res.start_did)}..${escapeHtml(res.end_did)}.</div>`;

    const nrcSummaryHtml = nrcCount
      ? `<details class="text-left bg-slate-900/60 border border-slate-800 rounded-xl p-2.5">
          <summary class="cursor-pointer text-[11px] font-mono text-amber-300 font-semibold">Respuestas NRC 7F 22 (${nrcCount}) — clic para ver detalle</summary>
          <div class="mt-2 flex flex-wrap gap-1.5 text-[10px] font-mono">
            ${(res.nrc_responses || []).slice(0, 64).map((n) => `<span class="px-2 py-0.5 rounded bg-slate-950 border border-slate-800 text-slate-300">${escapeHtml(n.did)}: <strong class="text-amber-300">0x${escapeHtml(n.nrc)}</strong></span>`).join("")}
          </div>
        </details>`
      : "";

    if (outEl) {
      outEl.innerHTML = `
        <div class="space-y-3 text-left">
          <div class="flex flex-wrap items-center gap-2 text-[11px] font-mono">
            <span class="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-200">Rango: ${escapeHtml(res.start_did)}..${escapeHtml(res.end_did)}${res.truncated ? " (cap 256)" : ""}</span>
            <span class="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300">Sondeados: ${escapeHtml(res.scanned_count)}</span>
            <span class="px-2 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 font-bold">Hits 62: ${hits.length}</span>
            <span class="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300">NRCs: ${nrcCount}</span>
            <span class="px-2 py-0.5 rounded bg-slate-800 text-slate-400">NO DATA: ${escapeHtml(res.no_data_count || 0)}</span>
            ${savedHtml}
          </div>
          ${hitsTable}
          ${nrcSummaryHtml}
        </div>`;
    }
    showConnAlert(`Barrido DIDs completado en ${modCode}: ${hits.length} DID(s) positivos.`, "success");
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "🚀 Iniciar Barrido DIDs"; }
  }
}

async function executeVehicleFunction(functionCode) {
  const fn = OBDCore.ProfileStore.getFunction(functionCode);
  if (!fn) return;

  if (fn.function_type === "live_preset") {
    const watch = fn.watch_ids || [];
    if (watch.length) {
      activeLiveWatchIds = [...watch];
      activeLivePresetName = fn.name;
      const banner = document.getElementById("activePresetBanner");
      if (banner) banner.classList.remove("hidden");
      document.getElementById("activePresetName").innerText = fn.name;
      document.getElementById("activePresetCount").innerText = `(${watch.length} señales)`;
      renderPostAssemblySkeleton();

      if (OBDCore.ProfileStore.backendAvailable && transportType === "wifi") {
        try {
          await apiFetchJson("/api/scanner/exec", {
            method: "POST",
            body: JSON.stringify({
              function_code: fn.code,
              vehicle_slug: OBDCore.ProfileStore.getActiveVehicleSlug(),
            }),
          });
        } catch (_) {}
      }
      switchMainTab("post_assembly");
      showConnAlert(`Preset '${fn.name}' aplicado al Monitor en Vivo.`, "success");
    }
    return;
  }

  if (!activeTransport || !activeTransport.execScannerCommand) {
    return showConnAlert("Conecte un adaptador primero.", "error");
  }
  if (fn.safety_level && fn.safety_level !== "read_only") {
    const ok = await showAppConfirm(
      `Esta función requiere precondición (${fn.safety_level}): ${fn.description}\n\n¿Desea continuar?`,
      { title: fn.name || "Confirmar función", confirmLabel: "Ejecutar", danger: true }
    );
    if (!ok) return;
  }

  const mod = OBDCore.ProfileStore.getModule(fn.module_code);
  const res = await activeTransport.execScannerCommand(mod, fn.commands || [], {
    functionCode: fn.code,
    vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
    signals: OBDCore.ProfileStore.getSignals(),
  });
  updateClientRawCount();
  renderFunctionExecutionResult(fn.name, `Módulo ${fn.module_code} • ${fn.code}`, res);
}

function resetLiveWatchPreset() {
  activeLivePresetName = null;
  document.getElementById("activePresetBanner")?.classList.add("hidden");
  applyActiveVehicleToUI();
}

function renderFunctionExecutionResult(title, subtitle, res) {
  const panel = document.getElementById("functionExecPanel");
  const titleEl = document.getElementById("functionExecTitle");
  const subEl = document.getElementById("functionExecSubtitle");
  const contentEl = document.getElementById("functionExecContent");
  if (!panel || !contentEl) return;

  panel.classList.remove("hidden");
  if (titleEl) titleEl.innerText = title;
  if (subEl) subEl.innerText = subtitle;

  const results = res?.results || [];
  if (!results.length) {
    contentEl.innerHTML = `<div class="text-xs text-red-300">${escapeHtml(res?.error || "Sin respuesta del módulo.")}</div>`;
    return;
  }

  contentEl.innerHTML = results.map((r) => {
    const decodedHtml = (r.decoded || []).map((d) => {
      if (d.type === "signal") {
        return `<div class="px-2.5 py-1.5 rounded-lg bg-emerald-950/40 border border-emerald-500/30 text-xs flex justify-between">
          <span class="text-slate-200 font-semibold">${escapeHtml(d.name)}</span>
          <span class="font-mono font-bold text-emerald-300">${escapeHtml(d.value)} ${escapeHtml(d.unit)}</span>
        </div>`;
      }
      if (d.type === "uds_dtcs" && d.data) {
        const dtcs = d.data.dtcs || [];
        if (!dtcs.length) {
          return `<div class="px-2.5 py-1.5 rounded-lg bg-emerald-950/30 border border-emerald-500/30 text-xs text-emerald-300">Sin DTCs UDS registrados (Máscara: ${escapeHtml(d.data.availability_mask || "--")}).</div>`;
        }
        return dtcs.map((dt) => {
          const flags = Object.entries(dt.status_flags || {}).filter(([, v]) => v).map(([k]) => k).join(", ");
          return `<div class="p-2.5 rounded-lg bg-red-950/30 border border-red-500/30 text-xs space-y-1">
            <div class="flex items-center justify-between">
              <span class="font-mono font-black text-red-300">${escapeHtml(dt.full_code || dt.code)}</span>
              <span class="font-mono text-[10px] text-slate-400">Status 0x${escapeHtml(dt.status_hex)} (${escapeHtml(flags)})</span>
            </div>
            <div class="text-slate-200">${escapeHtml(dt.description)}</div>
          </div>`;
        }).join("");
      }
      if (d.type === "uds_snapshot" && d.data) {
        return _renderSnapshotHtml(d.data);
      }
      if (d.type === "uds_extended_data" && d.data) {
        return _renderExtendedDataHtml(d.data);
      }
      if (d.type === "uds_clear_dtcs" && d.data) {
        return `<div class="px-2.5 py-1.5 rounded-lg bg-emerald-950/30 border border-emerald-500/30 text-xs text-emerald-300">${escapeHtml(d.data.message || "Memoria UDS borrada (54).")}</div>`;
      }
      if (d.type === "im_readiness" && d.data?.ok) {
        const sc = d.data.since_clear;
        const ignLabel = d.data.ignition_type === "compression" ? "Diésel (Compresión)" : "Gasolina (Chispa)";
        const mons = [...(sc?.continuous || []), ...(sc?.non_continuous || [])];
        return `<div class="p-2.5 rounded-lg bg-slate-900 border border-slate-700 text-xs space-y-1.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="font-bold text-sky-300">Readiness ${escapeHtml(d.pid || "0101")} • ${escapeHtml(ignLabel)}</span>
            <span class="font-mono text-[11px] text-slate-300">MIL: ${d.data.mil_on ? "ON" : "OFF"} • DTCs: ${d.data.dtc_count} • ${sc?.ready_count || 0}/${sc?.supported_count || 0} listos</span>
          </div>
          <div class="flex flex-wrap gap-1.5">
            ${mons.map((m) => {
              const cls = m.status === "ready" ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" : m.status === "not_ready" ? "bg-amber-500/15 text-amber-300 border-amber-500/30" : "bg-slate-800 text-slate-500 border-slate-700";
              const stTxt = m.status === "ready" ? "Completado" : m.status === "not_ready" ? "Pendiente" : "N/A";
              return `<span class="px-2 py-0.5 rounded border text-[10px] font-mono ${cls}">${escapeHtml(m.label)}: ${stTxt}</span>`;
            }).join("")}
          </div>
        </div>`;
      }
      if (d.type === "mode06" && d.data?.ok) {
        const mids = d.data.supported_mids || [];
        const rows = d.data.results || [];
        if (mids.length && !rows.length) {
          return `<div class="px-2.5 py-1.5 rounded-lg bg-sky-950/30 border border-sky-500/30 text-xs font-mono text-sky-300">MIDs Modo 06 soportados: ${escapeHtml(mids.join(", "))}</div>`;
        }
        return rows.map((mr) => `
          <div class="px-2.5 py-1.5 rounded-lg bg-slate-900 border ${mr.passed ? "border-emerald-500/30" : "border-red-500/40"} text-xs flex flex-wrap items-center justify-between gap-2 font-mono">
            <span class="text-slate-200">MID ${escapeHtml(mr.mid)} TID ${escapeHtml(mr.tid)} <span class="text-slate-400">(${escapeHtml(mr.tid_label || "")})</span></span>
            <span class="${mr.passed ? "text-emerald-300" : "text-red-300"} font-bold">${escapeHtml(mr.value)} ${escapeHtml(mr.unit)} [${escapeHtml(mr.min)}..${escapeHtml(mr.max)}] ${mr.passed ? "PASS" : "FAIL"}</span>
          </div>`).join("");
      }
      if (d.type === "mode09_cvn" && d.data?.ok) {
        return `<div class="px-2.5 py-1.5 rounded-lg bg-emerald-950/40 border border-emerald-500/30 text-xs flex justify-between">
          <span class="text-slate-200 font-semibold">CVN (Calibración 0906)</span>
          <span class="font-mono font-bold text-emerald-300">${escapeHtml((d.data.cvns || []).join(", ") || "--")}</span>
        </div>`;
      }
      if (d.type === "mode09_ipt" && d.data?.ok) {
        const cnts = d.data.counters || [];
        return `<div class="p-2.5 rounded-lg bg-slate-900 border border-slate-700 text-xs space-y-1">
          <div class="font-bold text-sky-300">Contadores IPT (0908)</div>
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5 font-mono text-[11px]">
            ${cnts.map((c) => `<div class="px-2 py-1 rounded bg-slate-950 border border-slate-800 flex justify-between gap-1"><span class="text-slate-400">${escapeHtml(c.code)}</span><span class="text-white font-bold">${escapeHtml(c.value)}</span></div>`).join("")}
          </div>
        </div>`;
      }
      return "";
    }).join("");

    const nrcHtml = (r.frames || []).filter((f) => f.is_negative && f.nrc).map((f) => `
      <div class="px-2.5 py-1.5 rounded-lg bg-amber-950/40 border border-amber-500/30 text-xs text-amber-200">
        NRC 0x${escapeHtml(f.nrc.nrc)} (SID ${escapeHtml(f.nrc.request_sid)}): ${escapeHtml(f.nrc.description)}
      </div>
    `).join("");

    return `
      <div class="p-3 rounded-xl bg-slate-950/80 border border-slate-800 space-y-2">
        <div class="flex items-center justify-between text-xs font-mono">
          <span class="text-sky-300 font-bold">&gt;&gt; ${escapeHtml(r.cmd)}</span>
          <span class="text-slate-500">${(r.frames || []).length} trama(s)</span>
        </div>
        <pre class="text-[11px] font-mono text-slate-300 bg-slate-900 p-2 rounded-lg overflow-x-auto">${escapeHtml(r.raw || "(sin respuesta)")}</pre>
        ${decodedHtml}
        ${nrcHtml}
      </div>
    `;
  }).join("");

  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function runReadinessScan() {
  const bodyEl = document.getElementById("readinessPanelBody");
  if (!activeTransport || !activeTransport.readReadiness) {
    return showConnAlert("Conecte un adaptador (BLE, Serial, Wi-Fi o Demo) para consultar Readiness I/M.", "error");
  }
  const btn = document.getElementById("btnRunReadiness");
  if (btn) {
    btn.disabled = true;
    btn.innerText = "⏳ Consultando 0101 / 0141 / Modo 06 / 09...";
  }
  if (bodyEl) {
    bodyEl.innerHTML = `<div class="text-xs text-sky-300 p-4 text-center">Ejecutando secuencia SAE J1979 (Readiness I/M, historial post-borrado, Modo 06 y Modo 09 CVN/IPT)...</div>`;
  }
  try {
    const res = await activeTransport.readReadiness({
      vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
      signals: OBDCore.ProfileStore.getSignals(),
    });
    updateClientRawCount();
    if (!res || !res.ok) {
      if (bodyEl) {
        bodyEl.innerHTML = `<div class="text-xs text-red-300 bg-red-950/40 border border-red-500/30 rounded-xl p-4">${escapeHtml(res?.error || "Error consultando Readiness I/M.")}</div>`;
      }
      return;
    }
    renderReadinessResult(res);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = "🔍 Escanear Readiness & Modo 06";
    }
  }
}

function renderReadinessResult(res) {
  const bodyEl = document.getElementById("readinessPanelBody");
  if (!bodyEl) return;

  const rd = res.readiness || {};
  const sc = rd.since_clear;
  const tc = rd.this_cycle;
  const hist = res.post_clear_history || {};
  const ignLabel = res.ignition_type === "compression" ? "Diésel (Compresión)" : "Gasolina (Spark)";
  const fuelLabel = res.fuel_type || (res.fuel_type_code !== null && res.fuel_type_code !== undefined ? `Código ${res.fuel_type_code}` : "No reportado");

  const statusBadge = (mon) => {
    if (!mon || mon.status === "na") {
      return `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-800 text-slate-500 border border-slate-700">N/A</span>`;
    }
    if (mon.status === "ready") {
      return `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">Completado</span>`;
    }
    return `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40">Pendiente</span>`;
  };

  const scMonitors = [...(sc?.continuous || []), ...(sc?.non_continuous || [])];
  const tcMap = tc?.monitors || {};

  const monitorRowsHtml = scMonitors.length
    ? scMonitors.map((m) => `
      <tr class="hover:bg-slate-900/60">
        <td class="py-2 px-2.5 text-slate-200 font-medium">${escapeHtml(m.label)}</td>
        <td class="py-2 px-2.5 text-[11px] font-mono text-slate-400">${m.group === "continuous" ? "Continuo" : "No continuo"}</td>
        <td class="py-2 px-2.5">${statusBadge(m)}</td>
        <td class="py-2 px-2.5">${tc ? statusBadge(tcMap[m.key]) : `<span class="text-[11px] text-slate-500">--</span>`}</td>
      </tr>`).join("")
    : `<tr><td colspan="4" class="py-3 text-center text-slate-500">Sin datos de monitores 0101 disponibles.</td></tr>`;

  const mode06Rows = res.mode06?.results || [];
  const mode06Html = mode06Rows.length
    ? mode06Rows.map((r) => `
      <tr class="hover:bg-slate-900/60 font-mono text-xs">
        <td class="py-2 px-2.5 text-sky-300 font-bold">${escapeHtml(r.mid)} <span class="font-sans font-normal text-[11px] text-slate-400">${escapeHtml(r.mid_label || "")}</span></td>
        <td class="py-2 px-2.5 text-slate-200">${escapeHtml(r.tid)} <span class="font-sans text-[11px] text-slate-400">${escapeHtml(r.tid_label || "")}</span></td>
        <td class="py-2 px-2.5 text-white font-bold">${escapeHtml(r.value)} ${escapeHtml(r.unit || "")}</td>
        <td class="py-2 px-2.5 text-slate-400">${escapeHtml(r.min)}</td>
        <td class="py-2 px-2.5 text-slate-400">${escapeHtml(r.max)}</td>
        <td class="py-2 px-2.5">
          <span class="px-2 py-0.5 rounded text-[10px] font-bold border ${r.passed ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40" : "bg-red-500/20 text-red-300 border-red-500/40"}">
            ${r.passed ? "PASS" : "FAIL"}
          </span>
        </td>
      </tr>`).join("")
    : `<tr><td colspan="6" class="py-3 text-center text-slate-500">Sin resultados de prueba Modo 06 reportados por la ECU.</td></tr>`;

  const cvns = res.mode09?.cvns || [];
  const iptCounters = res.mode09?.ipt_counters || [];

  const fmtHist = (val, unit = "") => (val !== null && val !== undefined ? `${val}${unit ? " " + unit : ""}` : "--");

  bodyEl.innerHTML = `
    <div class="space-y-4">
      <!-- Resumen superior MIL, DTCs, Combustible, Encendido -->
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="p-3 rounded-xl bg-slate-950/80 border border-slate-800">
          <div class="text-[11px] text-slate-400">Testigo MIL (0101)</div>
          <div class="mt-1 text-sm font-black ${res.mil_on ? "text-red-300" : "text-emerald-300"}">
            ${res.mil_on ? "⚠️ ENCENDIDO" : "✅ APAGADO"}
          </div>
          <div class="text-[11px] font-mono text-slate-400 mt-0.5">DTCs en memoria: <strong class="text-white">${escapeHtml(res.dtc_count ?? 0)}</strong></div>
        </div>
        <div class="p-3 rounded-xl bg-slate-950/80 border border-slate-800">
          <div class="text-[11px] text-slate-400">Tipo de Combustible (0151)</div>
          <div class="mt-1 text-sm font-bold text-sky-300">${escapeHtml(fuelLabel)}</div>
          <div class="text-[11px] font-mono text-slate-400 mt-0.5">Encendido: <strong class="text-slate-200">${escapeHtml(ignLabel)}</strong></div>
        </div>
        <div class="p-3 rounded-xl bg-slate-950/80 border border-slate-800">
          <div class="text-[11px] text-slate-400">Monitores Listos (0101)</div>
          <div class="mt-1 text-sm font-black font-mono text-white">${escapeHtml(sc?.ready_count ?? 0)} / ${escapeHtml(sc?.supported_count ?? 0)}</div>
          <div class="text-[11px] font-mono text-slate-400 mt-0.5">Pendientes: <strong class="${(sc?.pending_count || 0) > 0 ? "text-amber-300" : "text-emerald-300"}">${escapeHtml(sc?.pending_count ?? 0)}</strong></div>
        </div>
        <div class="p-3 rounded-xl bg-slate-950/80 border border-slate-800">
          <div class="text-[11px] text-slate-400">CVN Modo 09 (0906)</div>
          <div class="mt-1 text-xs font-mono font-bold text-emerald-300 break-all">${escapeHtml(cvns.length ? cvns.join(", ") : "--")}</div>
          <div class="text-[11px] font-mono text-slate-400 mt-0.5">MIDs Modo 06: <strong class="text-slate-200">${escapeHtml((res.mode06?.supported_mids || []).join(", ") || "--")}</strong></div>
        </div>
      </div>

      <!-- Historial Post-Borrado -->
      <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800">
        <div class="text-xs font-bold text-slate-200 mb-2">Historial Post-Borrado &amp; MIL (0121 / 0130 / 0131 / 014D / 014E)</div>
        <div class="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs font-mono">
          <div class="p-2 rounded-lg bg-slate-900 border border-slate-800">
            <div class="text-[10px] text-slate-400">Dist. con MIL (0121)</div>
            <div class="font-bold text-white mt-0.5">${escapeHtml(fmtHist(hist["0121"], "km"))}</div>
          </div>
          <div class="p-2 rounded-lg bg-slate-900 border border-slate-800">
            <div class="text-[10px] text-slate-400">Calentamientos (0130)</div>
            <div class="font-bold text-white mt-0.5">${escapeHtml(fmtHist(hist["0130"], "ciclos"))}</div>
          </div>
          <div class="p-2 rounded-lg bg-slate-900 border border-slate-800">
            <div class="text-[10px] text-slate-400">Dist. Post-Borrado (0131)</div>
            <div class="font-bold text-white mt-0.5">${escapeHtml(fmtHist(hist["0131"], "km"))}</div>
          </div>
          <div class="p-2 rounded-lg bg-slate-900 border border-slate-800">
            <div class="text-[10px] text-slate-400">Tiempo con MIL (014D)</div>
            <div class="font-bold text-white mt-0.5">${escapeHtml(fmtHist(hist["014D"], "min"))}</div>
          </div>
          <div class="p-2 rounded-lg bg-slate-900 border border-slate-800">
            <div class="text-[10px] text-slate-400">Tiempo Post-Borrado (014E)</div>
            <div class="font-bold text-white mt-0.5">${escapeHtml(fmtHist(hist["014E"], "min"))}</div>
          </div>
        </div>
      </div>

      <!-- Tabla de Monitores I/M -->
      <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 overflow-x-auto">
        <div class="text-xs font-bold text-slate-200 mb-2">Monitores I/M Continuos y No Continuos (0101 vs 0141)</div>
        <table class="w-full text-left text-xs border-collapse">
          <thead>
            <tr class="text-[11px] text-slate-400 border-b border-slate-800">
              <th class="py-2 px-2.5">Monitor</th>
              <th class="py-2 px-2.5">Tipo</th>
              <th class="py-2 px-2.5">Desde Borrado (0101)</th>
              <th class="py-2 px-2.5">Ciclo Actual (0141)</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-800/60">
            ${monitorRowsHtml}
          </tbody>
        </table>
      </div>

      <!-- Tabla de Pruebas Modo 06 -->
      <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 overflow-x-auto">
        <div class="text-xs font-bold text-slate-200 mb-2">Resultados de Monitores a Bordo (Modo 06)</div>
        <table class="w-full text-left text-xs border-collapse">
          <thead>
            <tr class="text-[11px] text-slate-400 border-b border-slate-800">
              <th class="py-2 px-2.5">MID</th>
              <th class="py-2 px-2.5">TID</th>
              <th class="py-2 px-2.5">Valor</th>
              <th class="py-2 px-2.5">Mín</th>
              <th class="py-2 px-2.5">Máx</th>
              <th class="py-2 px-2.5">Estado</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-800/60">
            ${mode06Html}
          </tbody>
        </table>
      </div>

      <!-- Contadores IPT Modo 09 (0908) -->
      <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800">
        <div class="text-xs font-bold text-slate-200 mb-2">In-Use Performance Tracking — IPT (Modo 09 PID 0908)</div>
        ${iptCounters.length
          ? `<div class="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-2 text-xs font-mono">
              ${iptCounters.map((c) => `
                <div class="p-2 rounded-lg bg-slate-900 border border-slate-800" title="${escapeHtml(c.label)}">
                  <div class="text-[10px] text-slate-400 truncate">${escapeHtml(c.code)}</div>
                  <div class="font-bold text-white mt-0.5">${escapeHtml(c.value)}</div>
                </div>`).join("")}
            </div>`
          : `<div class="text-xs text-slate-500">Sin contadores IPT (0908) reportados por la ECU.</div>`}
      </div>
    </div>
  `;
}

// =========================================================
// TAB 3: CATÁLOGO DE SEÑALES & TEST DECODE
// =========================================================
function renderSignalFilterOptions() {
  const modSel = document.getElementById("sigFilterModule");
  if (!modSel) return;
  const cur = modSel.value || "all";
  const mods = OBDCore.ProfileStore.getModules();
  modSel.innerHTML = `<option value="all">Todos los módulos</option>` +
    mods.map((m) => `<option value="${escapeHtml(m.code)}">${escapeHtml(m.code)} — ${escapeHtml(m.name)}</option>`).join("");
  if (mods.some((m) => m.code === cur)) modSel.value = cur;
}

let editingSignalRef = null;
let editingSignalVehicleSlug = null;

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
    titleEl.innerText = isEdit ? `Editar Señal (${vSlug})` : `Definir Señal & Probar Decodificador (${vSlug})`;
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
          outEl.innerText = `OK (Backend): ${res.data.value} ${res.data.unit || ""} | Bytes: ${(res.data.data_bytes || []).join(" ")}`;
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
    outEl.innerText = "No se pudo extraer/decodificar la señal con esa configuración.";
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

// =========================================================
// GRABADOR PERSISTENTE EN NAVEGADOR (INDEXEDDB) + SESIONES SQLITE
// =========================================================
function updateClientRawCount() {
  const cnt = OBDTransports?.rawBusBuffer?.list().length || 0;
  const el = document.getElementById("clientRawCount");
  if (el) el.innerText = String(cnt);
}

async function refreshSqliteSessions() {
  const listEl = document.getElementById("sqliteSessionsList");
  updateClientRawCount();
  if (!listEl) return;

  if (!OBDCore.ProfileStore.backendAvailable) {
    listEl.innerHTML = `<div class="text-xs text-slate-400 bg-slate-950/60 border border-slate-800 rounded-xl p-3">Servidor SQLite no activo. Use <strong>Bus Local</strong> arriba para inspeccionar y exportar las tramas de la sesión actual.</div>`;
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
            Inicio: ${escapeHtml((s.started_at || "").slice(0, 19).replace("T", " "))} • Tramas: <strong class="text-white">${s.raw_count || 0}</strong> • Muestras: <strong class="text-white">${s.sample_count || 0}</strong>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <button onclick="startSqliteReplay(${s.id})" class="px-3 py-1.5 rounded-lg text-xs font-bold bg-purple-500 hover:bg-purple-400 text-slate-950">
            ▶ Replay
          </button>
          <button onclick="inspectSqliteSession(${s.id})" class="px-3 py-1.5 rounded-lg text-xs font-bold bg-sky-500 hover:bg-sky-400 text-slate-950">
            🔍 Inspeccionar Bus
          </button>
          <a href="${escapeHtml(getApiPrefix())}/api/sessions/${s.id}/export?format=jsonl" download="obd2_session_${s.id}.jsonl" onclick="return handleSqliteJsonlExport(event, ${s.id})" class="px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30">
            ⬇ JSONL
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
    renderRawBusInspector(`Sesión SQLite #${sessionId}`, `${currentRawBusRows.length} transacciones registradas`);
  } catch (_) {}
}

function loadClientRawBus() {
  const rows = OBDTransports?.rawBusBuffer?.list() || [];
  currentRawBusSource = { type: "client", sessionId: null };
  currentRawBusRows = rows;
  renderRawBusInspector("Buffer Local del Navegador (RawBusBuffer)", `${rows.length} transacciones en memoria`);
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
  renderAllSensors();
  await refreshVehicleInfo();
  if (document.getElementById("chkAutoDetectOnConnect")?.checked) {
    await autoMatchVehicleByVin({ fromConnect: true, silentIfUnchanged: true });
  }
  await scanDTCs();
  if (typeof runReadinessScan === "function") {
    await runReadinessScan();
  }
  updatePostAssemblyUI();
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

async function handleSqliteJsonlExport(ev, sessionId) {
  if (!window.OBDTransports?.isCapacitorNative?.()) return true;
  if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
  try {
    const resp = await fetch(`${getApiPrefix()}/api/sessions/${sessionId}/export?format=jsonl`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const jsonl = await resp.text();
    const res = await OBDTransports.saveOrShareNativeFile(`obd2_session_${sessionId}.jsonl`, jsonl, "application/x-ndjson");
    if (res?.ok) {
      showConnAlert(`Sesión #${sessionId} exportada (${res.filename}).`, "success");
    }
  } catch (e) {
    showConnAlert(`Error exportando sesión #${sessionId}: ${e.message}`, "error");
  }
  return false;
}

async function uploadJsonlFileToSql(ev) {
  const file = ev?.target?.files?.[0];
  if (!file) return;
  try {
    const content = await file.text();
    const res = await apiFetchJson("/api/sessions/import-jsonl", {
      method: "POST",
      body: JSON.stringify({
        content,
        filename: file.name,
        vehicle_slug: OBDCore.ProfileStore.getActiveVehicleSlug(),
        vin: vehicleInfo?.vin || null,
      }),
    });
    if (!res.ok || !res.data?.ok) {
      return showConnAlert(res.data?.error || "Error importando JSONL a SQLite.", "error");
    }
    OBDCore.ProfileStore.backendAvailable = true;
    updateBackendBadge();
    await refreshSqliteSessions();
    showConnAlert(
      `JSONL importado a SQLite como Sesión #${res.data.session_id} (${res.data.imported_count} tramas).`,
      "success"
    );
  } catch (e) {
    showConnAlert(`Error subiendo JSONL (¿sin conexión al backend SQLite?): ${e.message}`, "error");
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
    const res = await apiFetchJson("/api/sessions/import-jsonl", {
      method: "POST",
      body: JSON.stringify({
        content,
        filename,
        vehicle_slug: OBDCore.ProfileStore.getActiveVehicleSlug(),
        vin: vehicleInfo?.vin || null,
      }),
    });
    if (!res.ok || !res.data?.ok) {
      return showConnAlert(res.data?.error || "Error subiendo Bus Local a SQLite.", "error");
    }
    OBDCore.ProfileStore.backendAvailable = true;
    updateBackendBadge();
    await refreshSqliteSessions();
    showConnAlert(
      `Bus Local guardado en SQLite como Sesión #${res.data.session_id} (${res.data.imported_count} tramas).`,
      "success"
    );
  } catch (e) {
    showConnAlert(`Error subiendo Bus Local (¿sin conexión al backend SQLite?): ${e.message}`, "error");
  }
}

async function startClientBufferReplay() {
  const rows = OBDTransports?.rawBusBuffer?.list() || [];
  if (!rows.length) {
    return showConnAlert("El Bus Local está vacío. Conecte o ejecute comandos primero.", "info");
  }
  await disconnectOBD(true);
  const t = new OBDTransports.ReplayTransport(getBridgeUrl());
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
    const t = new OBDTransports.ReplayTransport(getBridgeUrl());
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
  if (activeTab === "post_assembly") updatePostAssemblyUI();
  else if (activeTab === "all_sensors") updateAllSensorsValues();
  else if (activeTab === "custom_views") updateCustomViewValues();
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
      <tr id="rawBusRow_${idx}" onclick="toggleRawBusRow(${idx})" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();toggleRawBusRow(${idx});}" tabindex="0" role="button" aria-expanded="false" class="hover:bg-slate-900/60 cursor-pointer focus:bg-slate-900/80">
        <td class="py-2 px-2 text-slate-400 whitespace-nowrap">${escapeHtml(tStr)}</td>
        <td class="py-2 px-2 text-sky-300 font-bold whitespace-nowrap">${escapeHtml(r.module_code || "ECM")}</td>
        <td class="py-2 px-2 text-slate-300 whitespace-nowrap">${escapeHtml(r.tx_id || "7DF")} → ${escapeHtml(r.rx_id || "--")}</td>
        <td class="py-2 px-2 text-white font-bold whitespace-nowrap">${escapeHtml(r.cmd)}</td>
        <td class="py-2 px-2 text-slate-300 max-w-[160px] sm:max-w-xs truncate" title="${escapeHtml(r.raw)}">
          <span class="text-sky-400 mr-1">▸</span>${escapeHtml(r.raw)}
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

function exportRawBusCsv() {
  if (!currentRawBusRows.length) return showConnAlert("No hay tramas para exportar.", "info");
  const csv = OBDTransports.rawBusBuffer.exportCsv(currentRawBusRows);
  const filename = currentRawBusSource.type === "sqlite" && currentRawBusSource.sessionId
    ? `raw_bus_session_${currentRawBusSource.sessionId}.csv`
    : `raw_bus_${Date.now()}.csv`;
  triggerDownload(filename, csv, "text/csv;charset=utf-8;");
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
  };
  await OBDStorage.saveRecording(activeRecording);
  if (dot) dot.className = "w-2 h-2 rounded-full bg-red-500 pulse-dot";
  if (lbl) lbl.innerText = "Guardar";
  pill?.classList.remove("hidden");
  if (cnt) cnt.innerText = "0";
  showConnAlert("Grabando en almacenamiento del navegador (IndexedDB)...", "info");
  await refreshStoredRecordingsList();
}

async function stopCsvLogging() {
  if (!isRecordingCsv) return;
  const dot = document.getElementById("logDot");
  const lbl = document.getElementById("logLabel");
  const pill = document.getElementById("recLivePill");
  isRecordingCsv = false;
  if (dot) dot.className = "w-2 h-2 rounded-full bg-slate-500";
  if (lbl) lbl.innerText = "CSV";
  pill?.classList.add("hidden");
  if (activeRecording) {
    activeRecording.endedAt = new Date().toISOString();
    await OBDStorage.saveRecording(activeRecording);
    const total = activeRecording.rows.length;
    activeRecording = null;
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
  OBDCore.SENSOR_CATALOG.forEach((s) => {
    row[s.id] = latest[s.id] ? latest[s.id].value : "";
  });
  activeRecording.rows.push(row);
  const n = activeRecording.rows.length;
  const cnt = document.getElementById("recLiveCount");
  if (cnt) cnt.innerText = String(n);
  if (n % 5 === 0) OBDStorage.saveRecording(activeRecording);
}

function rowsToCsv(rows) {
  if (!rows || !rows.length) return "";
  const esc = (v) => {
    const s = String(v === null || v === undefined ? "" : v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const headers = Object.keys(rows[0]);
  const lines = [headers.map(esc).join(",")];
  for (const r of rows) {
    lines.push(headers.map((h) => esc(r[h])).join(","));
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
    container.innerHTML = `<div class="glass-card rounded-2xl p-6 text-center text-xs text-slate-400">No hay grabaciones guardadas aún. Presione <strong>CSV</strong> en la barra superior para grabar una sesión.</div>`;
    return;
  }

  container.innerHTML = list.map((rec) => {
    const rows = rec.rows || [];
    const dt = rec.startedAt ? new Date(rec.startedAt).toLocaleString() : rec.id;
    const isCurrent = activeRecording && activeRecording.id === rec.id;
    const maxCool = rows.reduce((m, r) => (typeof r["0105"] === "number" && r["0105"] > m ? r["0105"] : m), -99);
    const maxRpm = rows.reduce((m, r) => (typeof r["010C"] === "number" && r["010C"] > m ? r["010C"] : m), 0);
    return `
      <div class="glass-card rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 min-w-0">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-sm font-bold text-white">${escapeHtml(dt)}</span>
            ${isCurrent ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-red-500/20 text-red-300 border border-red-500/40">GRABANDO</span>` : ""}
            <span class="px-2 py-0.5 rounded-full text-[10px] font-mono bg-slate-800 text-sky-300">${escapeHtml((rec.transport || "obd").toUpperCase())}</span>
          </div>
          <div class="text-xs text-slate-400 font-mono mt-1">
            Muestras: <strong class="text-white">${rows.length}</strong> • VIN: ${escapeHtml(rec.vin || "--")} • Máx ECT: ${maxCool > -99 ? maxCool + "°C" : "--"} • Máx RPM: ${maxRpm || "--"}
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <button onclick="viewStoredRecording('${escapeHtml(rec.id)}')" class="px-3 py-1.5 rounded-lg text-xs font-bold bg-sky-500 hover:bg-sky-400 text-slate-950">👁️ Ver Gráfica</button>
          <button onclick="shareStoredRecording('${escapeHtml(rec.id)}')" class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30">📤 Compartir</button>
          <button onclick="downloadStoredCsv('${escapeHtml(rec.id)}')" class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30">⬇️ CSV</button>
          <button onclick="downloadStoredJson('${escapeHtml(rec.id)}')" class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">⬇️ JSON</button>
          <button onclick="deleteStoredRecording('${escapeHtml(rec.id)}')" class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/30">🗑️</button>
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
    <div class="bg-slate-950/70 border border-slate-800 rounded-xl p-2.5"><div class="text-[10px] text-slate-400">Coolant Máx</div><div class="text-base font-bold font-mono text-sky-400">${calcStats("0105", (a) => Math.max(...a) + " °C")}</div></div>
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
  if (!rec || !rec.rows?.length) return showConnAlert("La grabación no tiene muestras.", "info");
  const stamp = (rec.startedAt || id).replace(/[:.]/g, "-").slice(0, 19);
  triggerDownload(`obd2_log_${stamp}.csv`, rowsToCsv(rec.rows), "text/csv;charset=utf-8;");
}

async function downloadStoredJson(id) {
  const rec = await OBDStorage.getRecording(id);
  if (!rec) return;
  const stamp = (rec.startedAt || id).replace(/[:.]/g, "-").slice(0, 19);
  triggerDownload(`obd2_log_${stamp}.json`, JSON.stringify(rec, null, 2), "application/json");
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
  if (navigator.share) {
    await shareOrDownloadFile(filename, html, "text/html", "Reporte de Diagnóstico OBD2 Studio", `Reporte OBD-II - VIN: ${vehicleInfo?.vin || "--"}`);
  } else {
    triggerDownload(filename, html, "text/html;charset=utf-8;");
    showConnAlert("Reporte HTML descargado.", "success");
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

// =========================================================
// NAVEGACIÓN PRINCIPAL
// =========================================================
function switchTab(tabId) {
  return switchMainTab(tabId);
}

function switchMainTab(tab) {
  activeTab = tab;
  ["post_assembly", "modules_functions", "all_sensors", "custom_views", "terminal", "recordings"].forEach((t) => {
    document.getElementById(`tab_${t}`)?.classList.toggle("hidden", t !== tab);
    const isActive = t === tab;
    const btn = document.getElementById(`nav_${t}`);
    if (btn) {
      btn.setAttribute("aria-selected", String(isActive));
      btn.className = isActive
        ? "px-3.5 py-1.5 rounded-xl text-sm font-bold whitespace-nowrap transition bg-sky-500 text-slate-950 shadow"
        : "px-3.5 py-1.5 rounded-xl text-sm font-bold whitespace-nowrap transition text-slate-300 hover:bg-slate-800 bg-slate-900/60";
    }
    const mBtn = document.getElementById(`mnav_${t}`);
    if (mBtn) {
      mBtn.setAttribute("aria-selected", String(isActive));
      mBtn.className = isActive
        ? "min-h-[44px] min-w-0 px-0.5 flex flex-col items-center justify-center rounded-xl text-[10px] sm:text-[11px] font-bold transition bg-sky-500/20 text-sky-300 border border-sky-500/40"
        : "min-h-[44px] min-w-0 px-0.5 flex flex-col items-center justify-center rounded-xl text-[10px] sm:text-[11px] font-semibold transition text-slate-400 hover:text-slate-200";
    }
  });
  if (tab === "post_assembly") {
    drawThermalChart();
  }
  if (tab === "modules_functions") renderModulesAndFunctions();
  if (tab === "custom_views") renderActiveCustomView();
  if (tab === "recordings") {
    refreshStoredRecordingsList();
    refreshSqliteSessions();
    redrawActiveRecordingChart();
  }
  if (tab === "terminal") initTerminalSuggestions();
}

// =========================================================
// TAB 1: MONITOR EN VIVO (DTCs, TÉRMICO, ADMISIÓN, DPF CONTEXTUAL)
// =========================================================
async function scanDTCs() {
  const container = document.getElementById("dtcContainer");
  if (!activeTransport) {
    container.innerHTML = `<div class="text-xs text-amber-300 p-4 text-center bg-amber-950/20 border border-amber-500/30 rounded-xl">Conecte primero por BLE, USB Serial, Wi-Fi Bridge o Simulador Demo.</div>`;
    return;
  }
  container.innerHTML = `<div class="text-xs text-sky-300 p-4 text-center">Consultando ECU (Modos 0101, 03, 07, 0A y Freeze Frame 02)...</div>`;
  const res = await activeTransport.readDTCs();
  lastDtcResult = res;
  if (!res.ok) {
    container.innerHTML = `<div class="text-xs text-red-300 bg-red-950/40 border border-red-500/30 rounded-xl p-4">${escapeHtml(res.error)}</div>`;
    return;
  }

  const totalDtcs = (res.confirmed?.length || 0) + (res.pending?.length || 0) + (res.permanent?.length || 0);
  if (totalDtcs > 0 && AppSettings.get("audioEnabled") && AppSettings.get("alertOnDtc")) {
    playBeep(980, 0.18);
    lastBeepTs = Date.now();
  }

  const milBadge = res.mil_on
    ? `<span class="px-2.5 py-1 rounded-lg bg-red-500/20 border border-red-500/40 text-red-300 font-bold text-xs">⚠️ Check Engine (MIL): ENCENDIDO</span>`
    : `<span class="px-2.5 py-1 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-bold text-xs">✅ Check Engine (MIL): APAGADO</span>`;

  const renderList = (title, items, badgeClass) => {
    if (!items || !items.length) {
      return `
        <div class="bg-slate-950/60 border border-slate-800 rounded-xl p-3">
          <div class="text-xs font-bold text-slate-300 mb-1">${title}</div>
          <div class="text-xs text-emerald-400">Sin códigos detectados (Limpio)</div>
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
    monitorsHtml = `
      <div class="mt-3 flex flex-wrap gap-2">
        ${Object.entries(res.monitors).map(([k, v]) => `
          <span class="px-2.5 py-1 rounded-lg text-[11px] font-mono border ${v === "OK" ? "bg-emerald-950/40 border-emerald-500/30 text-emerald-300" : "bg-amber-950/40 border-amber-500/30 text-amber-300"}">
            ${escapeHtml(k.toUpperCase())}: ${escapeHtml(v)}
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
            ${isConnected ? "Telemetría en Vivo Activa" : "Conecte para comparar en vivo"}
          </span>
        </div>
        <div class="mt-3 overflow-x-auto">
          <table class="w-full text-left text-xs border-collapse">
            <thead>
              <tr class="text-[11px] text-slate-400 border-b border-slate-800">
                <th class="py-2 px-2.5 font-medium">Sensor / Parámetro</th>
                <th class="py-2 px-2.5 text-amber-300 font-bold">📸 Snapshot ECU</th>
                <th class="py-2 px-2.5 text-sky-300 font-bold">📡 En Vivo</th>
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
      ${renderList("Pendientes Ciclo Actual (Modo 07)", res.pending, "bg-amber-500/20 text-amber-300")}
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
  updateClientRawCount();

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
    updateClientRawCount();
  }

  if (res && res.ok) {
    showConnAlert(res.message, "success");
    await scanDTCs();
  } else {
    showConnAlert(res?.error || "Error al borrar códigos.", "error");
  }
}

function renderPostAssemblySkeleton() {
  const thermalMinis = ["0167", "015C", "016B", "010F", "0177", "0146"];
  const thermalGrid = document.getElementById("thermalMiniGrid");
  if (thermalGrid) {
    thermalGrid.innerHTML = thermalMinis.map((id) => {
      const s = getSignalMeta(id);
      return `
        <div id="pa_card_${id}" class="bg-slate-950/70 border border-slate-800 rounded-xl p-3">
          <div class="text-[11px] text-slate-300 truncate" title="${escapeHtml(s.name)}">${escapeHtml(s.short)}</div>
          <div class="mt-1 flex items-baseline gap-1">
            <span id="pa_val_${id}" class="text-xl font-black font-mono text-white">--</span>
            <span class="text-xs text-slate-400">${escapeHtml(s.unit)}</span>
          </div>
          <div id="mm_${id}" class="text-[11px] font-mono text-slate-400 mt-0.5">-- / --</div>
        </div>`;
    }).join("");
  }

  const excluded = new Set(["0105", ...thermalMinis]);
  const gridIds = activeLiveWatchIds.filter((id) => !excluded.has(id));
  const intakeGrid = document.getElementById("intakeLevelsGrid");
  if (intakeGrid) {
    intakeGrid.innerHTML = gridIds.map((id) => {
      const s = getSignalMeta(id);
      return `
        <div id="pa_card_${id}" class="bg-slate-950/70 border border-slate-800 rounded-xl p-3 transition-colors">
          <div class="flex justify-between items-center gap-1">
            <span class="text-[11px] text-slate-300 font-medium truncate" title="${escapeHtml(s.description || s.name)}">${escapeHtml(s.short)}</span>
            <span class="text-[11px] font-mono text-slate-400">${escapeHtml(s.pid)}</span>
          </div>
          <div class="mt-1 flex items-baseline gap-1">
            <span id="pa_val_${id}" class="text-xl font-black font-mono text-white">--</span>
            <span class="text-xs text-slate-400">${escapeHtml(s.unit)}</span>
          </div>
          <div id="mm_${id}" class="text-[11px] font-mono text-slate-400 mt-0.5">Mín -- / Máx --</div>
        </div>`;
    }).join("");
  }
  syncDisconnectedHero();
  drawThermalChart();
}

function updatePostAssemblyUI() {
  const latest = activeTransport?.latest || {};
  const history = activeTransport?.history || {};

  const ect = latest["0105"];
  if (ect) {
    const v = ect.value;
    document.getElementById("val_0105").innerText = v;
    const mm = sessionMinMax["0105"];
    if (mm) document.getElementById("mm_0105").innerText = `Mín ${mm.min}° / Máx ${mm.max}°`;

    const bar = document.getElementById("coolantBar");
    const tag = document.getElementById("coolantStatusTag");
    const phase = document.getElementById("thermalPhasePill");
    const card = document.getElementById("coolantMainCard");
    const ectWarn = AppSettings.get("alertEctWarn");
    const ectCrit = AppSettings.get("alertEctCrit");
    bar.style.width = `${Math.min(100, Math.max(0, (v / 115) * 100))}%`;

    if (v >= ectCrit) {
      bar.className = "h-full bg-red-500 transition-all duration-300";
      tag.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300";
      tag.innerText = "CRÍTICO";
      phase.className = "px-3 py-1 rounded-full text-xs font-bold bg-red-500/20 text-red-300 border border-red-500/40";
      phase.innerText = "🔥 ALERTA SOBRETEMPERATURA — Revisar circuito térmico";
      card.className = "bg-red-950/30 border border-red-500 rounded-2xl p-4 flex flex-col justify-between";
    } else if (v >= ectWarn) {
      bar.className = "h-full bg-amber-400 transition-all duration-300";
      tag.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-amber-500/20 text-amber-300";
      tag.innerText = "ALTO";
      phase.className = "px-3 py-1 rounded-full text-xs font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40";
      phase.innerText = `⚠️ Vigilancia Térmica (>=${ectWarn}°C)`;
      card.className = "bg-amber-950/20 border border-amber-500/60 rounded-2xl p-4 flex flex-col justify-between";
    } else if (v >= 80) {
      bar.className = "h-full bg-emerald-400 transition-all duration-300";
      tag.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-500/20 text-emerald-300";
      tag.innerText = "ÓPTIMO";
      phase.className = "px-3 py-1 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40";
      phase.innerText = "✅ Régimen Normal / Termostato Abierto (80-95°C)";
      card.className = "bg-slate-950/80 border border-emerald-500/30 rounded-2xl p-4 flex flex-col justify-between";
    } else {
      bar.className = "h-full bg-sky-400 transition-all duration-300";
      tag.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-sky-500/20 text-sky-300";
      tag.innerText = "CALENTANDO";
      phase.className = "px-3 py-1 rounded-full text-xs font-bold bg-sky-500/20 text-sky-300 border border-sky-500/40";
      phase.innerText = "🌡️ Calentamiento Inicial (<80°C)";
      card.className = "bg-slate-950/80 border border-slate-800 rounded-2xl p-4 flex flex-col justify-between";
    }
  }

  const allWatch = new Set(["0167", "015C", "016B", "010F", "0177", "0146", ...activeLiveWatchIds]);
  allWatch.forEach((id) => {
    if (id === "0105") return;
    const valEl = document.getElementById(`pa_val_${id}`);
    const cardEl = document.getElementById(`pa_card_${id}`);
    const mmEl = document.getElementById(`mm_${id}`);
    const entry = latest[id];
    if (!valEl || !cardEl) return;
    if (entry) valEl.innerText = entry.value;
    const mm = sessionMinMax[id];
    if (mmEl) mmEl.innerText = mm ? `Mín ${mm.min} / Máx ${mm.max}` : "Mín -- / Máx --";
    if (!entry) return;
    const status = evaluateAlert(getSignalMeta(id), entry.value);
    if (status === "crit") {
      cardEl.className = "bg-red-950/30 border border-red-500/60 rounded-xl p-3";
      valEl.className = "text-xl font-black font-mono text-red-400";
    } else if (status === "warn") {
      cardEl.className = "bg-amber-950/20 border border-amber-500/50 rounded-xl p-3";
      valEl.className = "text-xl font-black font-mono text-amber-300";
    } else {
      cardEl.className = "bg-slate-950/70 border border-slate-800 rounded-xl p-3";
      valEl.className = "text-xl font-black font-mono text-white";
    }
  });

  if (latest["010B"]) {
    const baro = latest["0133"] ? latest["0133"].value : 100;
    const boost = ((latest["010B"].value - baro) / 100).toFixed(2);
    document.getElementById("boostDeltaPill").innerText = `Boost Neto: ${boost >= 0 ? "+" : ""}${boost} bar`;
  }

  drawMultiSeriesChart(document.getElementById("thermalChart"), history, [
    { id: "0105", color: "#38bdf8" },
    { id: "016B", color: "#fbbf24" },
    { id: "015C", color: "#34d399" },
  ]);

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
// DPF CONTEXTUAL (SOLO VEHÍCULOS DIÉSEL)
// =========================================================
function initDpfProfileSelector() {
  const sel = document.getElementById("selDpfProfile");
  if (!sel) return;
  const profiles = OBDCore.VEHICLE_PROFILES || [];
  sel.innerHTML = profiles.map((p) => `
    <option value="${escapeHtml(p.id)}" ${p.id === activeVehicleProfileId ? "selected" : ""}>${escapeHtml(p.name)}</option>
  `).join("");
}

function onDpfProfileChange(profileId) {
  AppSettings.set("dpfProfileId", profileId);
}

function updateDpfRegenUI(latest = {}) {
  const profiles = OBDCore.VEHICLE_PROFILES || [];
  const baseProfile = profiles.find((p) => p.id === activeVehicleProfileId) || profiles[0];
  const activeVeh = OBDCore.ProfileStore.getActiveVehicle();
  const resolvedDpf = OBDCore.resolveDpfConfig
    ? OBDCore.resolveDpfConfig(activeVeh, baseProfile)
    : (baseProfile?.dpf || {});
  const evalRes = dpfMonitor.evaluate({ dpf: resolvedDpf }, latest);

  if (prevDpfState !== "REGENERATING" && evalRes.state === "REGENERATING") {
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
    if (evalRes.egt === null) { egtTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-slate-800 text-slate-300"; egtTagEl.innerText = "--"; }
    else if (evalRes.egt >= tempCritical) { egtTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300 animate-pulse"; egtTagEl.innerText = "CRÍTICO"; }
    else if (evalRes.isRegenerating) { egtTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300"; egtTagEl.innerText = "QUEMADO ACTIVO"; }
    else if (evalRes.egt >= (resolvedDpf.temp_preheat || 450)) { egtTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-amber-500/20 text-amber-300"; egtTagEl.innerText = "PRECALENTANDO"; }
    else { egtTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-500/20 text-emerald-300"; egtTagEl.innerText = "NORMAL"; }
  }
  if (adviceEl && evalRes.advice) adviceEl.innerText = evalRes.advice;

  const dpValEl = document.getElementById("dpfDpVal");
  const dpTagEl = document.getElementById("dpfDpTag");
  if (dpValEl) dpValEl.innerText = evalRes.dp !== null ? evalRes.dp : "--";
  if (dpTagEl) {
    if (evalRes.dp === null) { dpTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-slate-800 text-slate-400"; dpTagEl.innerText = "--"; }
    else if (evalRes.dp > (resolvedDpf.dp_load_warn || 60)) { dpTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300"; dpTagEl.innerText = "MUY ALTA"; }
    else if (evalRes.dp > (resolvedDpf.dp_idle_warn || 20)) { dpTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-amber-500/20 text-amber-300"; dpTagEl.innerText = "ELEVADA"; }
    else { dpTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-500/20 text-emerald-300"; dpTagEl.innerText = "ÓPTIMA"; }
  }

  const sootWarn = resolvedDpf.soot_warn_pct ?? 50;
  const sootCrit = resolvedDpf.soot_crit_pct ?? 80;
  const sootValEl = document.getElementById("dpfSootVal");
  const sootTagEl = document.getElementById("dpfSootTag");
  if (sootValEl) sootValEl.innerText = evalRes.soot !== null ? evalRes.soot : "--";
  if (sootTagEl) {
    if (evalRes.soot === null) { sootTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-slate-800 text-slate-400"; sootTagEl.innerText = "--"; }
    else if (evalRes.soot >= sootCrit) { sootTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300"; sootTagEl.innerText = "SATURADO"; }
    else if (evalRes.soot >= sootWarn) { sootTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-amber-500/20 text-amber-300"; sootTagEl.innerText = "MEDIO"; }
    else { sootTagEl.className = "px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-500/20 text-emerald-300"; sootTagEl.innerText = "LIMPIO"; }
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
      btnDemoTrigger.innerText = isSimActive ? "⏹️ Detener Regeneración" : "🧪 Simular Regeneración";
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

function evaluateAlert(meta, val) {
  if (!meta || val === null || val === undefined) return "ok";
  if (meta.crit_high !== undefined && meta.crit_high !== null && val >= meta.crit_high) return "crit";
  if (meta.crit_low !== undefined && meta.crit_low !== null && val <= meta.crit_low) return "crit";
  if (meta.warn_high !== undefined && meta.warn_high !== null && val >= meta.warn_high) return "warn";
  if (meta.warn_low !== undefined && meta.warn_low !== null && val <= meta.warn_low) return "warn";
  return "ok";
}

// =========================================================
// CHECKLIST
// =========================================================
function renderChecklist() {
  const saved = JSON.parse(localStorage.getItem("musso_post_checklist") || "{}");
  document.getElementById("checklistGrid").innerHTML = CHECKLIST_ITEMS.map((item) => {
    const checked = !!saved[item.id];
    return `
      <label class="flex items-start gap-2.5 p-3 rounded-xl border cursor-pointer transition ${checked ? "bg-emerald-950/20 border-emerald-500/40 text-emerald-200" : "bg-slate-950/60 border-slate-800 text-slate-300 hover:border-slate-700"}">
        <input type="checkbox" ${checked ? "checked" : ""} onchange="toggleCheckItem('${item.id}', this.checked)" class="mt-0.5 accent-emerald-400 w-4 h-4 rounded" />
        <span class="${checked ? "line-through opacity-80" : ""}">${escapeHtml(item.text)}</span>
      </label>`;
  }).join("");
}

function toggleCheckItem(id, checked) {
  const saved = JSON.parse(localStorage.getItem("musso_post_checklist") || "{}");
  saved[id] = checked;
  localStorage.setItem("musso_post_checklist", JSON.stringify(saved));
  renderChecklist();
}

function resetChecklist() {
  localStorage.removeItem("musso_post_checklist");
  renderChecklist();
}

// =========================================================
// TAB 3: CATÁLOGO & SEÑALES (CON FILTROS MÓDULO/PROTOCOLO/VALIDACIÓN)
// =========================================================
function renderCategoryPills() {
  const cats = OBDCore.ProfileStore.categories || OBDCore.CATEGORIES;
  const pills = [{ id: "all", name: "Todas", icon: "📋" }, ...cats, { id: "identification", name: "Identificación", icon: "🪪" }];
  document.getElementById("categoryPills").innerHTML = pills.map((c) => `
    <button onclick="setCategoryFilter('${c.id}')" class="px-3 py-1.5 rounded-xl text-xs font-bold transition ${activeCategoryFilter === c.id ? "bg-sky-500 text-slate-950" : "bg-slate-900 border border-slate-800 text-slate-300 hover:bg-slate-800"}">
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
        <div class="glass-card rounded-xl p-4 flex flex-col justify-between gap-2 min-w-0">
          <div class="min-w-0">
            <div class="flex items-start justify-between gap-2">
              <span class="text-xs font-bold text-white leading-snug min-w-0 break-words">${escapeHtml(s.name)}</span>
              <button onclick="openQuickAdd('${escapeHtml(s.id)}')" class="shrink-0 min-h-[28px] px-2.5 py-1 rounded bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 text-[11px] font-bold border border-sky-500/30">+ Visor</button>
            </div>
            <div class="flex flex-wrap items-center gap-1 mt-1">
              <span class="px-1.5 py-0.5 rounded text-[11px] font-mono bg-slate-800 text-slate-300">${escapeHtml(s.module_code || "ECM")}</span>
              <span class="px-1.5 py-0.5 rounded text-[11px] font-mono ${stCls}">${escapeHtml(st)}</span>
            </div>
            <p class="text-[11px] text-slate-400 mt-1 line-clamp-2">${escapeHtml(s.description || "")}</p>
          </div>
          <div class="pt-2 border-t border-slate-800/80 flex items-end justify-between gap-2">
            <div class="flex items-baseline gap-1 min-w-0">
              <span id="all_val_${escapeHtml(s.id)}" class="text-2xl font-black font-mono text-emerald-400">${entry ? escapeHtml(entry.value) : "--"}</span>
              <span class="text-xs text-slate-400">${escapeHtml(s.unit || "")}</span>
            </div>
            <span id="all_raw_${escapeHtml(s.id)}" class="text-[11px] font-mono text-slate-400 truncate">${entry?.raw ? "HEX: " + escapeHtml(entry.raw) : "CMD " + escapeHtml(s.pid)}</span>
          </div>
          <div class="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-end gap-1.5">
            <button type="button" onclick="openSignalModal('${escapeHtml(s.signal_key || s.id)}')" aria-label="Editar señal ${escapeHtml(s.name)}" title="Editar señal" class="min-h-[36px] px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-sky-300 text-[11px] font-semibold border border-slate-700 transition">✏️ Editar</button>
            <button type="button" onclick="deleteSignalProfile('${escapeHtml(s.signal_key || s.id)}')" aria-label="Eliminar señal ${escapeHtml(s.name)}" title="Eliminar señal" class="min-h-[36px] px-2.5 py-1 rounded-lg bg-red-500/15 hover:bg-red-500/25 text-red-300 text-[11px] font-semibold border border-red-500/30 transition">🗑️ Eliminar</button>
          </div>
        </div>`;
    }).join("")
    : `<div class="col-span-full text-xs text-slate-400 p-6 text-center glass-card rounded-2xl">No hay señales que coincidan con los filtros seleccionados.</div>`;
}

function updateAllSensorsValues() {
  const latest = activeTransport?.latest || {};
  getFilteredCatalog().forEach((s) => {
    const entry = latest[s.id];
    if (!entry) return;
    const valEl = document.getElementById(`all_val_${s.id}`);
    const rawEl = document.getElementById(`all_raw_${s.id}`);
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
  updateClientRawCount();
  btn.innerText = "⚡ Barrido Completo";
  btn.disabled = false;
  updateAllSensorsValues();
  showConnAlert(`Barrido completado: ${Object.keys(activeTransport.latest).length} señales leídas.`, "success");
}

// =========================================================
// TAB 4: VISORES CUSTOM + BACKEND SYNC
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
  document.getElementById("viewsCountBadge").innerText = String(customViews.length);
  renderCustomViewTabs();
}

async function saveCustomViews() {
  localStorage.setItem("obd2_custom_views", JSON.stringify(customViews));
  document.getElementById("viewsCountBadge").innerText = String(customViews.length);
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
    <button onclick="selectCustomView('${escapeHtml(v.id)}')" class="px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 ${v.id === activeCustomViewId ? "bg-emerald-500 text-slate-950 shadow" : "bg-slate-900 border border-slate-800 text-slate-300 hover:bg-slate-800"}">
      <span>${v.icon || "🎛️"}</span>
      <span>${escapeHtml(v.name)}</span>
      <span class="opacity-70 font-mono text-[10px]">(${v.widgets.length})</span>
    </button>`).join("");
  if (activeTab === "custom_views") renderActiveCustomView();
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
    container.innerHTML = `<div class="col-span-full text-center text-xs text-slate-400 p-8 glass-card rounded-2xl">No hay visores custom. Presione "+ Nuevo Visor Custom" para crear uno.</div>`;
    return;
  }

  header.classList.remove("hidden");
  document.getElementById("cvTitle").innerText = `${view.icon || ""} ${view.name}`;
  document.getElementById("cvDesc").innerText = view.description || "";

  container.innerHTML = view.widgets.map((w, idx) => {
    const meta = getSignalMeta(w.sensor_id);
    if (w.type === "chart") {
      return `
        <div class="glass-card rounded-2xl p-4 md:col-span-2 flex flex-col justify-between">
          <div class="flex justify-between items-center mb-2">
            <div><span class="text-xs font-bold text-white">${escapeHtml(meta.name)}</span><span class="text-[11px] font-mono text-slate-400 ml-2">${escapeHtml(meta.pid)}</span></div>
            <div class="flex items-baseline gap-1"><span id="cv_val_${idx}" class="text-2xl font-black font-mono text-sky-400">--</span><span class="text-xs text-slate-400">${escapeHtml(meta.unit)}</span></div>
          </div>
          <div class="h-36 w-full bg-slate-950/70 rounded-xl p-1 border border-slate-800"><canvas id="cv_canvas_${idx}" class="w-full h-full"></canvas></div>
        </div>`;
    }
    if (w.type === "gauge") {
      return `
        <div class="glass-card rounded-2xl p-4 flex flex-col justify-between">
          <div class="flex justify-between items-start"><span class="text-xs font-bold text-slate-200">${escapeHtml(meta.name)}</span><span class="text-[11px] font-mono text-slate-400">${escapeHtml(meta.pid)}</span></div>
          <div class="my-3 flex items-baseline gap-1.5"><span id="cv_val_${idx}" class="text-3xl font-black font-mono text-sky-400">--</span><span class="text-sm text-slate-400">${escapeHtml(meta.unit)}</span></div>
          <div>
            <div class="w-full h-2.5 bg-slate-800 rounded-full overflow-hidden"><div id="cv_bar_${idx}" class="h-full bg-emerald-400 transition-all duration-300" style="width: 0%"></div></div>
            <div class="flex justify-between text-[11px] font-mono text-slate-400 mt-1"><span>${meta.min ?? 0}</span><span>${meta.max ?? 100} ${escapeHtml(meta.unit)}</span></div>
          </div>
        </div>`;
    }
    return `
      <div class="glass-card rounded-2xl p-4 flex flex-col justify-between">
        <div class="flex justify-between items-start"><span class="text-xs font-bold text-slate-200">${escapeHtml(meta.name)}</span><span class="text-[11px] font-mono text-slate-400">${escapeHtml(meta.pid)}</span></div>
        <div class="mt-3 flex items-baseline gap-1.5"><span id="cv_val_${idx}" class="text-3xl font-black font-mono text-sky-400">--</span><span class="text-sm text-slate-400">${escapeHtml(meta.unit)}</span></div>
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
    const sizeCls = w.type === "chart" ? "text-2xl" : "text-3xl";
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
// TAB 5: TERMINAL RAW OBD / AT / UDS
// =========================================================
function appendTerminalLine(text, cls = "text-slate-300", isHtml = false) {
  const out = document.getElementById("termOutput");
  if (!out) return;
  const div = document.createElement("div");
  div.className = cls;
  if (isHtml) div.innerHTML = text;
  else div.textContent = text;
  out.appendChild(div);
  out.scrollTop = out.scrollHeight;
}

function clearTerminal() {
  document.getElementById("termOutput").innerHTML = `<div class="text-slate-500">// Consola limpia.</div>`;
}

async function onTermModuleChange(code) {
  if (!code) return;
  if (!activeTransport || !activeTransport.switchModule) {
    appendTerminalLine("[-] Conecte un adaptador para cambiar el direccionamiento CAN.", "text-amber-300");
    return;
  }
  const mod = OBDCore.ProfileStore.getModule(code);
  const res = await activeTransport.switchModule(mod);
  updateClientRawCount();
  appendTerminalLine(`[Módulo -> ${code}] ${(res.cmds || []).join(" ; ")}`, "text-sky-300");
}

function sendQuickCmd(cmd) {
  const inp = document.getElementById("termInput");
  inp.value = cmd;
  onTermInput({ target: inp });
  sendTermCommand();
}

const KNOWN_COMMANDS = [
  { cmd: "ATZ", desc: "Reset del adaptador ELM327" },
  { cmd: "ATRV", desc: "Lectura de voltaje de batería (V)" },
  { cmd: "ATDP", desc: "Describir protocolo activo" },
  { cmd: "ATDPN", desc: "Número de protocolo actual" },
  { cmd: "ATE0", desc: "Eco de caracteres OFF" },
  { cmd: "ATH0", desc: "Encabezados CAN/OBD OFF" },
  { cmd: "ATH1", desc: "Encabezados CAN/OBD ON" },
  { cmd: "ATSP0", desc: "Protocolo automático" },
  { cmd: "ATSP3", desc: "ISO 9141-2 (5 baud, 10.4k)" },
  { cmd: "ATSP4", desc: "ISO 14230-4 KWP2000 (5 baud)" },
  { cmd: "ATSP5", desc: "ISO 14230-4 KWP2000 (Fast init)" },
  { cmd: "ATSP6", desc: "ISO 15765-4 CAN (11-bit / 500k)" },
  { cmd: "ATSP7", desc: "ISO 15765-4 CAN (29-bit / 500k)" },
  { cmd: "ATSP8", desc: "ISO 15765-4 CAN (11-bit / 250k)" },
  { cmd: "ATSP9", desc: "ISO 15765-4 CAN (29-bit / 250k)" },
  { cmd: "ATAL", desc: "Permitir tramas largas CAN" },
  { cmd: "ATAR", desc: "Restaurar filtro RX automático" },
  { cmd: "ATSH 7E0", desc: "Fijar Header CAN al ECM (7E0)" },
  { cmd: "1A80", desc: "KWP2000: Leer Identificación ECU" },
  { cmd: "1A90", desc: "KWP2000: Leer VIN" },
  { cmd: "22F197", desc: "UDS: Leer System Name (DID F197)" },
  { cmd: "0100", desc: "Modo 01: PIDs soportados 01 a 20" },
  { cmd: "020200", desc: "Modo 02: DTC Freeze Frame" },
  { cmd: "03", desc: "Modo 03: DTCs Confirmados" },
  { cmd: "04", desc: "Modo 04: Borrar DTCs (KOEO)" },
  { cmd: "07", desc: "Modo 07: DTCs Pendientes" },
  { cmd: "0902", desc: "Modo 09: VIN del Vehículo" },
  { cmd: "0904", desc: "Modo 09: Calibration ID" },
  { cmd: "0A", desc: "Modo 0A: DTCs Permanentes" },
  { cmd: "1003", desc: "UDS: Sesión Extendida" },
  { cmd: "1902AF", desc: "UDS: Reportar DTCs por máscara AF" },
  { cmd: "1902FF", desc: "UDS: Reportar DTCs por máscara FF" },
  { cmd: "22F190", desc: "UDS: Leer VIN por DID F190" },
  { cmd: "22F187", desc: "UDS: Leer Número de Parte OEM (DID F187)" },
];

function getKnownCommandsList() {
  const list = [...KNOWN_COMMANDS];
  for (const s of getResolvedCatalog()) {
    if (!list.some((c) => c.cmd === s.pid)) {
      list.push({ cmd: s.pid, desc: `${s.name} (${s.unit || ""})` });
    }
  }
  return list;
}

function initTerminalSuggestions() {
  const dl = document.getElementById("termSuggestions");
  if (!dl) return;
  dl.innerHTML = getKnownCommandsList().map((c) => `<option value="${escapeHtml(c.cmd)}">${escapeHtml(c.desc)}</option>`).join("");
}

function onTermInput(ev) {
  const val = ev.target.value.trim().toUpperCase();
  const hintEl = document.getElementById("termHint");
  if (!hintEl) return;
  if (!val) { hintEl.innerText = ""; return; }
  const match = getKnownCommandsList().find((c) => c.cmd === val);
  if (match) {
    hintEl.innerHTML = `<span class="text-sky-300 font-bold">${escapeHtml(match.cmd)}</span>: ${escapeHtml(match.desc)}`;
  } else {
    const partial = getKnownCommandsList().filter((c) => c.cmd.startsWith(val));
    if (partial.length > 0) {
      hintEl.innerHTML = `<span class="text-slate-500">Sugerencia (Tab):</span> <span class="text-sky-300 font-bold">${escapeHtml(partial[0].cmd)}</span> — ${escapeHtml(partial[0].desc)}`;
    } else {
      hintEl.innerText = "";
    }
  }
}

function onTermKey(ev) {
  if (ev.key === "Enter") {
    sendTermCommand();
  } else if (ev.key === "Tab") {
    const val = ev.target.value.trim().toUpperCase();
    if (val) {
      const match = getKnownCommandsList().find((c) => c.cmd.startsWith(val));
      if (match) {
        ev.preventDefault();
        ev.target.value = match.cmd;
        onTermInput(ev);
      }
    }
  } else if (ev.key === "ArrowUp") {
    if (!termHistory.length) return;
    ev.preventDefault();
    termHistoryIdx = Math.min(termHistory.length - 1, termHistoryIdx + 1);
    ev.target.value = termHistory[termHistory.length - 1 - termHistoryIdx];
    onTermInput(ev);
  } else if (ev.key === "ArrowDown") {
    ev.preventDefault();
    termHistoryIdx = Math.max(-1, termHistoryIdx - 1);
    ev.target.value = termHistoryIdx === -1 ? "" : termHistory[termHistory.length - 1 - termHistoryIdx];
    onTermInput(ev);
  }
}

function tryDecodeTerminalResponse(cmd, raw) {
  if (!raw || /NO DATA|ERROR|UNABLE|STOPPED|\?/i.test(raw)) return null;
  const cleanCmd = cmd.trim().toUpperCase();

  if (window.OBDCore?.parseElmFrames) {
    const parsed = OBDCore.parseElmFrames(raw);
    if (parsed.negative_responses.length) {
      const n = parsed.negative_responses[0];
      return `<span class="text-amber-300 font-bold">NRC 0x${escapeHtml(n.nrc)}</span> (SID ${escapeHtml(n.request_sid)}): ${escapeHtml(n.description)}`;
    }
    for (const f of parsed.frames) {
      if (!f.is_negative && f.payload.length >= 3 && f.payload[0] === "59" && f.payload[1] === "02") {
        const uds = OBDCore.decodeUdsDtcs(f.payload);
        if (uds.ok) {
          return uds.dtcs.length
            ? `UDS DTCs: ${uds.dtcs.map((d) => `<span class="text-red-300 font-bold">${escapeHtml(d.full_code)}</span>`).join(", ")}`
            : "UDS 59 02: Sin DTCs activos.";
        }
      }
      if (!f.is_negative && f.payload.length >= 6 && f.payload[0] === "59" && f.payload[1] === "04") {
        const snap = OBDCore.decodeUdsSnapshot(f.payload, OBDCore.ProfileStore.getSignals());
        if (snap.ok) {
          const items = (snap.records || []).flatMap((r) => r.items || []);
          return `UDS Snapshot ${escapeHtml(snap.full_code)}: ${items.map((it) => `${escapeHtml(it.did)}=<span class="text-emerald-300 font-bold">${escapeHtml(it.value)} ${escapeHtml(it.unit || "")}</span>`).join(", ") || "sin registros"}`;
        }
      }
      if (!f.is_negative && f.payload.length >= 6 && f.payload[0] === "59" && f.payload[1] === "06") {
        const ext = OBDCore.decodeUdsExtendedData(f.payload);
        if (ext.ok) {
          return `UDS Extended ${escapeHtml(ext.full_code)}: <span class="text-purple-300 font-bold">${escapeHtml(ext.raw_data_hex || "sin datos")}</span>`;
        }
      }
      if (!f.is_negative && f.payload.length >= 1 && f.payload[0] === "54") {
        return `<span class="text-emerald-300 font-bold">UDS 54: DTCs borrados</span>`;
      }
    }
  }

  // Señal declarativa del vehículo para este comando
  const matchedSignals = OBDCore.ProfileStore.getSignals().filter((s) => String(s.command || "").toUpperCase() === cleanCmd);
  if (matchedSignals.length && OBDCore.extractResponsePayload) {
    const out = [];
    for (const sig of matchedSignals) {
      const { dataBytes } = OBDCore.extractResponsePayload(raw, sig.response_prefix);
      if (dataBytes.length) {
        const val = OBDCore.decodeSignal(sig, dataBytes, raw);
        if (val !== null && val !== undefined) {
          out.push(`<span class="text-sky-300 font-bold">${escapeHtml(val)} ${escapeHtml(sig.unit || "")}</span> (${escapeHtml(sig.name)})`);
        }
      }
    }
    if (out.length) return out.join(" | ");
  }

  if (cleanCmd.startsWith("01") && cleanCmd.length === 4 && window.OBDCore) {
    const sensor = OBDCore.CATALOG_BY_ID[cleanCmd];
    if (sensor && sensor.decoder) {
      const bytes = OBDCore.extractDataBytes(raw, "41", cleanCmd.slice(2));
      if (bytes && bytes.length >= (sensor.min_bytes || 1)) {
        try {
          const val = sensor.decoder(bytes);
          if (val !== null && val !== undefined) {
            return `<span class="text-sky-300 font-bold">${escapeHtml(val)} ${escapeHtml(sensor.unit)}</span> (${escapeHtml(sensor.name)})`;
          }
        } catch (_) {}
      }
    }
  }

  if (cleanCmd === "0902" && window.OBDCore?.parseMode09Ascii) {
    const vin = OBDCore.parseMode09Ascii(raw, "02");
    if (vin) return `VIN: <span class="text-purple-300 font-mono font-bold">${escapeHtml(vin)}</span>`;
  }
  if (cleanCmd === "0904" && window.OBDCore?.parseMode09Ascii) {
    const cal = OBDCore.parseMode09Ascii(raw, "04");
    if (cal) return `Calibration ID: <span class="text-purple-300 font-mono font-bold">${escapeHtml(cal)}</span>`;
  }
  if (cleanCmd === "020200" && window.OBDCore?.decodeDtcPair) {
    const bytes = OBDCore.extractDataBytes(raw, "42", "02");
    if (bytes.length >= 3) {
      const dtc = OBDCore.decodeDtcPair(bytes[1], bytes[2]);
      if (dtc) return `DTC Freeze Frame: <span class="text-amber-300 font-bold">${escapeHtml(dtc)}</span> — ${escapeHtml(OBDCore.describeDtc(dtc))}`;
    }
  }
  if (cleanCmd === "ATRV") {
    const m = raw.match(/([0-9]+\.?[0-9]*)\s*V?/i);
    if (m) return `Batería: <span class="text-emerald-300 font-bold">${escapeHtml(m[1])} V</span>`;
  }
  return null;
}

async function sendTermCommand() {
  const inp = document.getElementById("termInput");
  const cmd = inp.value.trim().toUpperCase();
  if (!cmd) return;
  if (!activeTransport || !activeTransport.sendRaw) {
    appendTerminalLine("[-] Error: Conecte primero un adaptador o el Simulador Demo.", "text-red-400");
    return;
  }

  if (!termHistory.length || termHistory[termHistory.length - 1] !== cmd) {
    termHistory.push(cmd);
    if (termHistory.length > 60) termHistory = termHistory.slice(-60);
    try { localStorage.setItem(TERM_HISTORY_KEY, JSON.stringify(termHistory)); } catch (_) {}
  }
  termHistoryIdx = -1;

  inp.value = "";
  const hintEl = document.getElementById("termHint");
  if (hintEl) hintEl.innerText = "";

  appendTerminalLine(`>> ${cmd}`, "text-sky-400 font-bold");
  const res = await activeTransport.sendRaw(cmd);
  updateClientRawCount();
  appendTerminalLine(`<< ${res.raw || "(sin respuesta)"}`, "text-emerald-300");

  const decoded = tryDecodeTerminalResponse(cmd, res.raw);
  if (decoded) {
    appendTerminalLine(`   ↳ Decodificado: ${decoded}`, "text-amber-300 font-medium pl-3", true);
  }
}

// =========================================================
// CONSTRUCTOR MODAL & QUICK ADD (VISORES CUSTOM)
// =========================================================
function openViewBuilder(viewToEdit) {
  editingViewId = viewToEdit ? viewToEdit.id : null;
  builderSelections = {};
  if (viewToEdit) {
    document.getElementById("builderModalTitle").innerText = "Editar Visor Custom";
    document.getElementById("vbName").value = viewToEdit.name;
    document.getElementById("vbDesc").value = viewToEdit.description || "";
    document.getElementById("vbIcon").value = viewToEdit.icon || "🌡️";
    viewToEdit.widgets.forEach((w) => (builderSelections[w.sensor_id] = w.type));
  } else {
    document.getElementById("builderModalTitle").innerText = "Crear Nuevo Visor Custom";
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
      <div class="flex items-center justify-between gap-2 p-2 rounded-xl border ${selected ? "bg-sky-950/30 border-sky-500/40" : "bg-slate-950/60 border-slate-800"}">
        <label class="flex items-center gap-2 cursor-pointer flex-1">
          <input type="checkbox" ${selected ? "checked" : ""} onchange="toggleBuilderSensor('${escapeHtml(s.id)}', this.checked)" class="accent-sky-400 w-4 h-4" />
          <div>
            <div class="text-white font-semibold">${escapeHtml(s.name)} <span class="text-slate-500 font-mono">(${escapeHtml(s.unit || "")})</span></div>
            <div class="text-[10px] text-slate-400">${escapeHtml(s.category || "")} • CMD ${escapeHtml(s.pid)}</div>
          </div>
        </label>
        <select onchange="changeBuilderWidgetType('${escapeHtml(s.id)}', this.value)" class="px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 text-[11px]" ${selected ? "" : "disabled"}>
          <option value="gauge" ${wType === "gauge" ? "selected" : ""}>Barra / Gauge</option>
          <option value="chart" ${wType === "chart" ? "selected" : ""}>Gráfica Vivo</option>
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
    ? customViews.map((v) => `<option value="${escapeHtml(v.id)}">${v.icon || ""} ${escapeHtml(v.name)}</option>`).join("")
    : `<option value="__new__">+ Crear Visor Nuevo</option>`;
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
      name: "Mi Visor Custom",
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
  showConnAlert("Señal agregada al visor custom.", "success");
}

// =========================================================
// GRÁFICAS CANVAS
// =========================================================
function drawMultiSeriesChart(canvas, historyTelemetry, seriesList) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);

  const allVals = [];
  seriesList.forEach((s) => {
    (historyTelemetry[s.id] || []).forEach((pt) => {
      if (typeof pt.v === "number") allVals.push(pt.v);
    });
  });

  const isLightTheme = document.documentElement.classList.contains("theme-light");
  const gridColor = isLightTheme ? "#cbd5e1" : "#1e293b";
  const labelColor = isLightTheme ? "#475569" : "#94a3b8";

  if (allVals.length < 2) {
    ctx.fillStyle = labelColor;
    ctx.font = "12px monospace";
    ctx.textAlign = "center";
    ctx.fillText("Esperando muestras en vivo...", w / 2, h / 2);
    return;
  }

  let minV = Math.min(...allVals);
  let maxV = Math.max(...allVals);
  if (maxV - minV < 5) { minV -= 5; maxV += 5; }
  else { const pad = (maxV - minV) * 0.12; minV -= pad; maxV += pad; }

  const padL = 36, padR = 10, padT = 10, padB = 18;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  ctx.fillStyle = labelColor;
  ctx.font = "10px monospace";
  ctx.textAlign = "right";
  for (let i = 0; i <= 3; i++) {
    const y = padT + (plotH * i) / 3;
    const lbl = (maxV - ((maxV - minV) * i) / 3).toFixed(0);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
    ctx.fillText(lbl, padL - 5, y + 3);
  }

  seriesList.forEach((s) => {
    const arr = historyTelemetry[s.id] || [];
    if (arr.length < 2) return;
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    arr.forEach((pt, i) => {
      const x = padL + (i / (arr.length - 1)) * plotW;
      const y = padT + plotH - ((pt.v - minV) / (maxV - minV)) * plotH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  });
}

// =========================================================
// CENTRO DE CONFIGURACIONES Y MANTENEDORES (#settingsModal)
// =========================================================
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

let activeSettingsSection = "appearance";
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
    <div class="flex flex-wrap items-center gap-2">
      <label for="${escapeHtml(selectId)}" class="text-[11px] font-semibold text-slate-300 shrink-0">Vehículo objetivo:</label>
      <select id="${escapeHtml(selectId)}" onchange="setSettingsTargetSlug(this.value)" class="flex-1 min-w-[200px] max-w-md px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-sky-300">
        ${vehicles.map((v) => `<option value="${escapeHtml(v.slug)}" ${v.slug === selectedSlug ? "selected" : ""}>${escapeHtml(v.name || v.slug)} (${escapeHtml(v.slug)})</option>`).join("")}
      </select>
    </div>`;
}

function openSettingsModal(section = null) {
  const modal = document.getElementById("settingsModal");
  if (!modal) return;
  _getSettingsTargetSlug();
  syncSettingsControlsFromStore();
  modal.classList.remove("hidden");
  document.body.classList.add("overflow-hidden");
  const searchEl = document.getElementById("settingsSectionSearch");
  if (searchEl) {
    searchEl.value = "";
    filterSettingsSections("");
  }
  switchSettingsSection(section || activeSettingsSection);
}

function closeSettingsModal() {
  document.getElementById("settingsModal")?.classList.add("hidden");
  if (!_hasOtherOpenModal()) {
    document.body.classList.remove("overflow-hidden");
  }
}

function switchSettingsSection(sectionId) {
  const target = SETTINGS_SECTIONS.includes(sectionId) ? sectionId : "appearance";
  activeSettingsSection = target;
  SETTINGS_SECTIONS.forEach((sec) => {
    const isAct = sec === target;
    document.getElementById(`setSec_${sec}`)?.classList.toggle("hidden", !isAct);
    const nav = document.getElementById(`setNav_${sec}`);
    if (nav) {
      nav.className = isAct
        ? "shrink-0 md:w-full text-left px-3 py-2 rounded-xl text-xs font-bold transition flex items-center gap-2 bg-sky-500 text-slate-950 shadow"
        : "shrink-0 md:w-full text-left px-3 py-2 rounded-xl text-xs font-semibold transition flex items-center gap-2 text-slate-300 hover:bg-slate-800";
    }
  });
  renderSettingsSection(target);
}

function filterSettingsSections(query) {
  const q = String(query || "").trim().toLowerCase();
  let firstVisible = null;
  SETTINGS_SECTIONS.forEach((sec) => {
    const nav = document.getElementById(`setNav_${sec}`);
    if (!nav) return;
    const hay = `${nav.innerText} ${nav.getAttribute("data-keywords") || ""}`.toLowerCase();
    const match = !q || hay.includes(q);
    nav.classList.toggle("hidden", !match);
    if (match && !firstVisible) firstVisible = sec;
  });
  const activeNav = document.getElementById(`setNav_${activeSettingsSection}`);
  if (q && activeNav && activeNav.classList.contains("hidden") && firstVisible) {
    switchSettingsSection(firstVisible);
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
}

async function testCloudConnection() {
  const box = document.getElementById("setCloudTestResult");
  const cloudUrl = (document.getElementById("setCloudUrl")?.value || AppSettings.get("cloudUrl")).trim().replace(/\/+$/, "");
  const isSameOrigin = window.location.protocol !== "file:" && !window.location.hostname.endsWith("github.io") && !window.OBDTransports?.isCapacitorNative?.();
  const target = (isSameOrigin && (!cloudUrl || cloudUrl === window.location.origin))
    ? ""
    : cloudUrl;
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

// --- 4. VEHÍCULOS ---
function renderSettingsVehicles() {
  const box = document.getElementById("settingsVehiclesBody");
  if (!box) return;
  const vehicles = OBDCore.ProfileStore.listVehicles();
  const activeSlug = OBDCore.ProfileStore.getActiveVehicleSlug();
  box.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h3 class="text-sm sm:text-base font-bold text-white">🚘 Mantenedor de Vehículos (${vehicles.length})</h3>
        <p class="text-[11px] text-slate-400">Active, edite metadatos, clone perfiles con herencia o administre sus módulos y señales.</p>
      </div>
      <button type="button" onclick="openVehicleProfileModal()" class="min-h-[36px] px-3.5 py-1.5 rounded-xl text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950 transition">
        + Nuevo / Clonar Vehículo
      </button>
    </div>
    <div class="space-y-2.5">
      ${vehicles.map((v) => {
        const isActive = v.slug === activeSlug;
        const isRoot = v.slug === "generic_obd2";
        return `
          <div class="p-3.5 rounded-2xl bg-slate-950/70 border ${isActive ? "border-sky-500/60" : "border-slate-800"} flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="font-bold text-white text-sm">${escapeHtml(v.name || v.slug)}</span>
                ${isActive ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-500/20 text-sky-300 border border-sky-500/40">Activo</span>` : ""}
                <span class="px-2 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-slate-300">${escapeHtml(v.slug)}</span>
                ${v.is_builtin ? `<span class="px-2 py-0.5 rounded text-[10px] bg-slate-800 text-slate-400">Base</span>` : `<span class="px-2 py-0.5 rounded text-[10px] bg-emerald-500/15 text-emerald-300">Personalizado</span>`}
              </div>
              <div class="text-[11px] font-mono text-slate-400 flex flex-wrap gap-x-3 gap-y-0.5">
                <span>${escapeHtml([v.make, v.model, v.year].filter(Boolean).join(" ") || "Sin marca/modelo")}</span>
                <span>Motor: <strong class="text-slate-200">${escapeHtml(v.engine || "--")}</strong></span>
                <span>Combustible: <strong class="text-slate-200">${escapeHtml(v.fuel_type || "universal")}</strong></span>
                <span>Hereda: <strong class="text-slate-200">${escapeHtml(v.extends_slug || "raíz")}</strong></span>
                <span>${(v.modules || []).length} mód • ${(v.signals || []).length} señ • ${(v.functions || []).length} func</span>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-1.5 shrink-0">
              ${!isActive ? `<button type="button" onclick="activateVehicleFromSettings('${escapeHtml(v.slug)}')" class="px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-sky-500 hover:bg-sky-400 text-slate-950">✓ Activar</button>` : ""}
              <button type="button" onclick="manageVehicleInSettings('${escapeHtml(v.slug)}')" class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-300 border border-indigo-500/30">🧩 Administrar</button>
              <button type="button" onclick="openVehicleProfileModal('${escapeHtml(v.slug)}')" class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">✏️ Editar</button>
              <button type="button" onclick="openVehicleProfileModal(null, '${escapeHtml(v.slug)}')" class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30">🧬 Clonar</button>
              ${!isRoot ? `<button type="button" onclick="deleteVehicleFromSettings('${escapeHtml(v.slug)}')" class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30">🗑️</button>` : ""}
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
      <div>
        <h3 class="text-sm sm:text-base font-bold text-white">🧩 Mantenedor de Módulos ECU (${mods.length})</h3>
        <p class="text-[11px] text-slate-400">Edite direcciones CAN TX/RX, protocolo de bus ELM327, keepalive y velocidad baud.</p>
      </div>
      <button type="button" onclick="openModuleModal(null, '${escapeHtml(slug)}')" class="min-h-[36px] px-3.5 py-1.5 rounded-xl text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950 transition">
        + Agregar Módulo
      </button>
    </div>
    <div class="p-3 rounded-2xl bg-slate-950/60 border border-slate-800">
      ${_renderMaintainerVehicleSelect("setModVehicleSel", slug)}
    </div>
    <div class="space-y-2">
      ${mods.length ? mods.map((m) => {
        const isInherited = m.inherited_from && m.inherited_from !== slug;
        return `
          <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="px-2 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30 font-mono font-bold">${escapeHtml(m.code)}</span>
                <span class="font-bold text-white">${escapeHtml(m.name)}</span>
                <span class="px-2 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-slate-300">${escapeHtml(m.discovery_status || "assumed")}</span>
                ${isInherited ? `<span class="px-2 py-0.5 rounded text-[10px] font-mono bg-amber-500/15 text-amber-300 border border-amber-500/30">heredado de ${escapeHtml(m.inherited_from)}</span>` : ""}
              </div>
              <div class="text-[11px] font-mono text-slate-400 flex flex-wrap gap-x-3 gap-y-0.5">
                <span>TX→RX: <strong class="text-slate-200">${escapeHtml(m.tx_id || "7DF")} → ${escapeHtml(m.rx_id || "*")}</strong></span>
                <span>Proto: <strong class="text-slate-200">${escapeHtml(m.protocol || "obd2_j1979")}</strong></span>
                <span>Bus: <strong class="text-sky-300">${escapeHtml(m.bus_protocol || "ATSP6")}</strong></span>
                <span>Sesión: <strong class="text-slate-200">${escapeHtml(m.session_cmd || "--")}</strong></span>
                <span>Keepalive: <strong class="text-slate-200">${escapeHtml(m.keepalive_cmd || "--")}</strong></span>
                <span>Baud: <strong class="text-slate-200">${escapeHtml(m.can_baud || 500)} kbps</strong></span>
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" onclick="openModuleModal('${escapeHtml(m.code)}', '${escapeHtml(slug)}')" class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700">✏️ Editar</button>
              <button type="button" onclick="deleteModuleFromSettings('${escapeHtml(slug)}', '${escapeHtml(m.code)}')" class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30">🗑️</button>
            </div>
          </div>`;
      }).join("") : `<div class="p-4 text-center text-slate-400 rounded-xl bg-slate-950/60 border border-slate-800">Sin módulos configurados para este vehículo.</div>`}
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
function renderSettingsSignals() {
  const box = document.getElementById("settingsSignalsBody");
  if (!box) return;
  const slug = _getSettingsTargetSlug();
  const allSigs = OBDCore.ProfileStore.getSignals(slug);
  const mods = OBDCore.ProfileStore.getModules(slug);
  const q = settingsSignalSearch.trim().toLowerCase();
  const filtered = allSigs.filter((s) => {
    if (settingsSignalModuleFilter !== "all" && (s.module_code || "ECM") !== settingsSignalModuleFilter) return false;
    if (q) {
      const hay = `${s.signal_key} ${s.command} ${s.name} ${s.short_name} ${s.module_code}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  box.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h3 class="text-sm sm:text-base font-bold text-white">📊 Mantenedor de Señales y PIDs (${filtered.length}/${allSigs.length})</h3>
        <p class="text-[11px] text-slate-400">Administre PIDs SAE J1979 y DIDs UDS, fórmulas declarativas y umbrales de alerta.</p>
      </div>
      <button type="button" onclick="openSignalModal(null, '${escapeHtml(slug)}')" class="min-h-[36px] px-3.5 py-1.5 rounded-xl text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950 transition">
        + Nueva Señal / Test Decode
      </button>
    </div>
    <div class="p-3 rounded-2xl bg-slate-950/60 border border-slate-800 space-y-2.5">
      ${_renderMaintainerVehicleSelect("setSigVehicleSel", slug)}
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input id="setSigSearchInput" type="search" value="${escapeHtml(settingsSignalSearch)}" oninput="onSettingsSignalFilterChange()" placeholder="Buscar señal por clave, comando o nombre..." class="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white" />
        <select id="setSigModFilter" onchange="onSettingsSignalFilterChange()" class="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-700 text-xs text-slate-200">
          <option value="all">Todos los módulos (${allSigs.length})</option>
          ${mods.map((m) => `<option value="${escapeHtml(m.code)}" ${settingsSignalModuleFilter === m.code ? "selected" : ""}>${escapeHtml(m.code)} — ${escapeHtml(m.name)}</option>`).join("")}
        </select>
      </div>
    </div>
    <div class="space-y-2 max-h-[46vh] overflow-y-auto pr-1">
      ${filtered.length ? filtered.map((s) => {
        const isInherited = s.inherited_from && s.inherited_from !== slug;
        const formula = s.special_decoder
          ? `decoder:${s.special_decoder}`
          : `bix=${s.bix ?? 0}, len=${s.bit_len ?? 8}, *${s.mul ?? 1}/${s.div ?? 1}${Number(s.add_offset || 0) ? ` + (${s.add_offset})` : ""}`;
        return `
          <div class="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div class="min-w-0 space-y-0.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 font-mono font-bold text-[11px]">${escapeHtml(s.signal_key)}</span>
                <span class="font-bold text-white">${escapeHtml(s.name)}</span>
                ${s.unit ? `<span class="text-slate-400 font-mono">[${escapeHtml(s.unit)}]</span>` : ""}
                <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-slate-300">${escapeHtml(s.module_code || "ECM")}</span>
                <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-emerald-300">${escapeHtml(s.validation_status || "unverified")}</span>
                ${isInherited ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-amber-500/15 text-amber-300">de ${escapeHtml(s.inherited_from)}</span>` : ""}
              </div>
              <div class="text-[11px] font-mono text-slate-400 truncate">CMD: ${escapeHtml(s.command)} • ${escapeHtml(formula)}</div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" onclick="openSignalModal('${escapeHtml(s.signal_key)}', '${escapeHtml(slug)}')" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700">✏️ Editar</button>
              <button type="button" onclick="deleteSignalFromSettings('${escapeHtml(slug)}', '${escapeHtml(s.signal_key)}')" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30">🗑️</button>
            </div>
          </div>`;
      }).join("") : `<div class="p-4 text-center text-slate-400 rounded-xl bg-slate-950/60 border border-slate-800">No hay señales que coincidan con el filtro.</div>`}
    </div>`;
}

function onSettingsSignalFilterChange() {
  const inp = document.getElementById("setSigSearchInput");
  const modSel = document.getElementById("setSigModFilter");
  settingsSignalSearch = inp ? inp.value : "";
  settingsSignalModuleFilter = modSel ? modSel.value : "all";
  const caretPos = inp ? inp.selectionStart : null;
  renderSettingsSignals();
  const nextInp = document.getElementById("setSigSearchInput");
  if (nextInp && inp && document.activeElement !== nextInp) {
    nextInp.focus();
    if (caretPos !== null) {
      try { nextInp.setSelectionRange(caretPos, caretPos); } catch (_) {}
    }
  }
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
      <div>
        <h3 class="text-sm sm:text-base font-bold text-white">⚡ Mantenedor de Funciones del Vehículo (${funcs.length})</h3>
        <p class="text-[11px] text-slate-400">Cree o edite presets en vivo (watch_ids) y secuencias diagnósticas UDS/OBD-II.</p>
      </div>
      <button type="button" onclick="openSettingsFunctionEditor(null)" class="min-h-[36px] px-3.5 py-1.5 rounded-xl text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950 transition">
        + Nueva Función
      </button>
    </div>
    <div class="p-3 rounded-2xl bg-slate-950/60 border border-slate-800">
      ${_renderMaintainerVehicleSelect("setFnVehicleSel", slug)}
    </div>

    <div id="setFnEditorBox" class="${settingsFnFormOpen ? "" : "hidden"} p-4 rounded-2xl bg-slate-950/80 border border-sky-500/40 space-y-3">
      <div class="flex items-center justify-between">
        <span class="font-bold text-sky-300 text-xs sm:text-sm">${isEdit ? `Editar Función: ${escapeHtml(editFn.code)}` : "Nueva Función del Vehículo"}</span>
        <button type="button" onclick="cancelSettingsFunctionEditor()" class="text-xs text-slate-400 hover:text-white">Cancelar</button>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <div>
          <label for="setFnCode" class="block text-[11px] text-slate-300 mb-1">Código (code)</label>
          <input id="setFnCode" type="text" value="${escapeHtml(editFn?.code || "")}" ${isEdit ? "disabled" : ""} placeholder="ej: check_dpf_custom" class="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono ${isEdit ? "opacity-60 cursor-not-allowed" : ""}" />
        </div>
        <div class="sm:col-span-2">
          <label for="setFnName" class="block text-[11px] text-slate-300 mb-1">Nombre visible</label>
          <input id="setFnName" type="text" value="${escapeHtml(editFn?.name || "")}" placeholder="ej: Lectura Rápida DPF" class="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white" />
        </div>
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
        <div>
          <label for="setFnCategory" class="block text-[11px] text-slate-300 mb-1">Categoría</label>
          <input id="setFnCategory" type="text" value="${escapeHtml(editFn?.category || "diagnostics")}" placeholder="diagnostics" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setFnModule" class="block text-[11px] text-slate-300 mb-1">Módulo</label>
          <input id="setFnModule" type="text" value="${escapeHtml(editFn?.module_code || "ECM")}" placeholder="ECM" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono uppercase" />
        </div>
        <div>
          <label for="setFnType" class="block text-[11px] text-slate-300 mb-1">Tipo</label>
          <select id="setFnType" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white">
            ${["preset", "live_preset", "uds_service", "diagnostics"].map((t) => `<option value="${t}" ${(editFn?.function_type || "preset") === t ? "selected" : ""}>${t}</option>`).join("")}
          </select>
        </div>
        <div>
          <label for="setFnSafety" class="block text-[11px] text-slate-300 mb-1">Seguridad</label>
          <select id="setFnSafety" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white">
            ${["read_only", "koeo_required", "active_test"].map((s) => `<option value="${s}" ${(editFn?.safety_level || "read_only") === s ? "selected" : ""}>${s}</option>`).join("")}
          </select>
        </div>
        <div>
          <label for="setFnValidation" class="block text-[11px] text-slate-300 mb-1">Validación</label>
          <select id="setFnValidation" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white">
            ${["verified", "captured", "unverified"].map((v) => `<option value="${v}" ${(editFn?.validation_status || "unverified") === v ? "selected" : ""}>${v}</option>`).join("")}
          </select>
        </div>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div>
          <label for="setFnCommands" class="block text-[11px] text-slate-300 mb-1">Comandos (uno por línea o separados por coma)</label>
          <textarea id="setFnCommands" rows="3" placeholder="22F190&#10;1902AF" class="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono">${escapeHtml((editFn?.commands || []).join("\n"))}</textarea>
        </div>
        <div>
          <label for="setFnWatchIds" class="block text-[11px] text-slate-300 mb-1">Watch IDs (para live_preset, separados por coma)</label>
          <textarea id="setFnWatchIds" rows="3" placeholder="0105, 010C, 017A" class="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono">${escapeHtml((editFn?.watch_ids || []).join(", "))}</textarea>
        </div>
      </div>
      <div>
        <label for="setFnDesc" class="block text-[11px] text-slate-300 mb-1">Descripción</label>
        <input id="setFnDesc" type="text" value="${escapeHtml(editFn?.description || "")}" placeholder="Descripción de la función" class="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white" />
      </div>
      <div class="flex justify-end gap-2">
        <button type="button" onclick="cancelSettingsFunctionEditor()" class="px-3.5 py-1.5 rounded-xl text-xs bg-slate-800 text-slate-200">Cancelar</button>
        <button type="button" onclick="saveSettingsFunction()" class="px-4 py-1.5 rounded-xl text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950">💾 Guardar Función</button>
      </div>
    </div>

    <div class="space-y-2">
      ${funcs.length ? funcs.map((f) => {
        const isInherited = f.inherited_from && f.inherited_from !== slug;
        const cmdsTxt = (f.commands || []).join(", ");
        const watchTxt = (f.watch_ids || []).join(", ");
        return `
          <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 font-mono font-bold text-[11px]">${escapeHtml(f.code)}</span>
                <span class="font-bold text-white">${escapeHtml(f.name)}</span>
                <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-slate-300">${escapeHtml(f.module_code || "ECM")} • ${escapeHtml(f.function_type || "preset")}</span>
                <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-emerald-300">${escapeHtml(f.safety_level || "read_only")}</span>
                ${isInherited ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-amber-500/15 text-amber-300">de ${escapeHtml(f.inherited_from)}</span>` : ""}
              </div>
              <div class="text-[11px] text-slate-400">${escapeHtml(f.description || "")}</div>
              <div class="text-[10px] font-mono text-slate-400">${cmdsTxt ? `CMD: ${escapeHtml(cmdsTxt)}` : ""}${watchTxt ? `${cmdsTxt ? " • " : ""}Watch: ${escapeHtml(watchTxt)}` : ""}</div>
            </div>
            <div class="flex flex-wrap items-center gap-1.5 shrink-0">
              <button type="button" onclick="runFunctionFromSettings('${escapeHtml(slug)}', '${escapeHtml(f.code)}')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30">▶ Probar</button>
              <button type="button" onclick="openSettingsFunctionEditor('${escapeHtml(f.code)}')" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">✏️ Editar</button>
              <button type="button" onclick="deleteSettingsFunction('${escapeHtml(slug)}', '${escapeHtml(f.code)}')" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30">🗑️</button>
            </div>
          </div>`;
      }).join("") : `<div class="p-4 text-center text-slate-400 rounded-xl bg-slate-950/60 border border-slate-800">Sin funciones definidas para este vehículo.</div>`}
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
    <div class="p-3 rounded-2xl bg-slate-950/60 border border-slate-800">
      ${_renderMaintainerVehicleSelect("setCfgVehicleSel", slug)}
    </div>

    <!-- Editor Estructurado DPF -->
    <div class="p-4 rounded-2xl bg-slate-950/75 border border-red-500/30 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div class="font-bold text-white text-xs sm:text-sm">Editor de Parámetros DPF (${escapeHtml(slug)})</div>
          <div class="text-[11px] text-slate-400">Se guarda como clave <code>dpf</code> en <code>vehicle_configs</code> y actualiza el Monitor DPF en vivo.</div>
        </div>
        <button type="button" onclick="saveSettingsDpfConfig()" class="px-3.5 py-1.5 rounded-xl text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950">💾 Guardar Config DPF</button>
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
        <div>
          <label for="setDpfSootWarn" class="block text-[11px] text-slate-300 mb-1">Hollín Advertencia (%)</label>
          <input id="setDpfSootWarn" type="number" step="1" value="${escapeHtml(resolvedDpf.soot_warn_pct ?? 50)}" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setDpfSootCrit" class="block text-[11px] text-slate-300 mb-1">Hollín Crítico (%)</label>
          <input id="setDpfSootCrit" type="number" step="1" value="${escapeHtml(resolvedDpf.soot_crit_pct ?? 80)}" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setDpfTempMin" class="block text-[11px] text-slate-300 mb-1">Temp. Regen Mín (°C)</label>
          <input id="setDpfTempMin" type="number" step="5" value="${escapeHtml(resolvedDpf.regen_temp_min_c ?? resolvedDpf.temp_regen_active ?? 550)}" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setDpfSootPid" class="block text-[11px] text-slate-300 mb-1">PID Hollín (soot_pid)</label>
          <input id="setDpfSootPid" type="text" value="${escapeHtml(resolvedDpf.soot_pid || resolvedDpf.soot_sensor_id || "018C")}" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono uppercase" />
        </div>
        <div>
          <label for="setDpfTempPid" class="block text-[11px] text-slate-300 mb-1">PID Temp EGT (temp_pid)</label>
          <input id="setDpfTempPid" type="text" value="${escapeHtml(resolvedDpf.temp_pid || (resolvedDpf.egt_sensor_ids || [])[0] || "017C_IN")}" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono uppercase" />
        </div>
        <div>
          <label for="setDpfStatusPid" class="block text-[11px] text-slate-300 mb-1">PID Estado Regen (opcional)</label>
          <input id="setDpfStatusPid" type="text" value="${escapeHtml(resolvedDpf.status_pid || "")}" placeholder="ej: 221234" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono uppercase" />
        </div>
      </div>
    </div>

    <!-- CRUD Genérico vehicle_configs -->
    <div class="p-4 rounded-2xl bg-slate-950/70 border border-slate-800 space-y-3">
      <div class="font-bold text-slate-200">Mantenedor Genérico <code>vehicle_configs</code></div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <div>
          <label for="setCfgKey" class="block text-[11px] text-slate-300 mb-1">Clave (config_key)</label>
          <input id="setCfgKey" type="text" value="${escapeHtml(editingSettingsCfgKey || "")}" placeholder="ej: custom_thresholds" class="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div class="sm:col-span-2">
          <label for="setCfgJson" class="block text-[11px] text-slate-300 mb-1">Valor JSON</label>
          <textarea id="setCfgJson" rows="3" placeholder='{"nota": "valor"}' class="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono">${escapeHtml(editingJsonStr)}</textarea>
        </div>
      </div>
      <div class="flex justify-end gap-2">
        <button type="button" onclick="clearSettingsGenericConfigForm()" class="px-3 py-1.5 rounded-xl text-xs bg-slate-800 text-slate-200">Limpiar</button>
        <button type="button" onclick="saveSettingsGenericConfig()" class="px-3.5 py-1.5 rounded-xl text-xs font-bold bg-sky-500 hover:bg-sky-400 text-slate-950">💾 Guardar Config JSON</button>
      </div>
      <div class="space-y-2 pt-2 border-t border-slate-800/80">
        ${configsMeta.length ? configsMeta.map((c) => {
          const isInherited = c.inherited_from && c.inherited_from !== slug;
          const preview = JSON.stringify(c.value);
          return `
            <div class="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="font-mono font-bold text-sky-300">${escapeHtml(c.config_key)}</span>
                  ${isInherited ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-amber-500/15 text-amber-300">de ${escapeHtml(c.inherited_from)}</span>` : ""}
                </div>
                <div class="text-[11px] font-mono text-slate-400 truncate max-w-xl">${escapeHtml(preview)}</div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" onclick="editSettingsGenericConfig('${escapeHtml(c.config_key)}')" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700">✏️ Editar</button>
                <button type="button" onclick="deleteSettingsGenericConfig('${escapeHtml(slug)}', '${escapeHtml(c.config_key)}')" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30">🗑️</button>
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
  const sootPid = (document.getElementById("setDpfSootPid")?.value || "").trim().toUpperCase() || "018C";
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
      <div>
        <h3 class="text-sm sm:text-base font-bold text-white">🔌 Mantenedor de Conexiones Guardadas (${savedConnections.length})</h3>
        <p class="text-[11px] text-slate-400">Cree, edite, marque como predeterminada o lance cualquier perfil de conexión.</p>
      </div>
      <button type="button" onclick="openSettingsConnectionEditor(null)" class="min-h-[36px] px-3.5 py-1.5 rounded-xl text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950 transition">
        + Nueva Conexión
      </button>
    </div>

    <div class="${settingsConnFormOpen ? "" : "hidden"} p-4 rounded-2xl bg-slate-950/80 border border-sky-500/40 space-y-3">
      <div class="flex items-center justify-between">
        <span class="font-bold text-sky-300 text-xs sm:text-sm">${isEdit ? `Editar Conexión: ${escapeHtml(editConn.name)}` : "Nueva Conexión Guardada"}</span>
        <button type="button" onclick="cancelSettingsConnectionEditor()" class="text-xs text-slate-400 hover:text-white">Cancelar</button>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <div>
          <label for="setConnName" class="block text-[11px] text-slate-300 mb-1">Nombre</label>
          <input id="setConnName" type="text" value="${escapeHtml(editConn?.name || "")}" placeholder="ej: Taller vLinker Wi-Fi" class="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white" />
        </div>
        <div>
          <label for="setConnTransport" class="block text-[11px] text-slate-300 mb-1">Transporte</label>
          <select id="setConnTransport" class="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white">
            ${[["wifi_tcp", "Wi-Fi TCP"], ["webbluetooth", "BLE (WebBluetooth)"], ["webserial", "USB Serial"], ["demo", "Demo / Simulador"]].map(([val, lbl]) => `<option value="${val}" ${(editConn?.transport || "wifi_tcp") === val ? "selected" : ""}>${lbl}</option>`).join("")}
          </select>
        </div>
        <div>
          <label for="setConnVehicle" class="block text-[11px] text-slate-300 mb-1">Vehículo asociado</label>
          <select id="setConnVehicle" class="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white">
            <option value="">(Sin vehículo fijo)</option>
            ${vehicles.map((v) => `<option value="${escapeHtml(v.slug)}" ${(editConn?.vehicle_slug || "") === v.slug ? "selected" : ""}>${escapeHtml(v.name || v.slug)}</option>`).join("")}
          </select>
        </div>
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div>
          <label for="setConnHost" class="block text-[11px] text-slate-300 mb-1">Host / IP</label>
          <input id="setConnHost" type="text" value="${escapeHtml(editConn?.host || AppSettings.get("defaultWifiIp"))}" placeholder="192.168.0.10" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setConnPort" class="block text-[11px] text-slate-300 mb-1">Puerto TCP</label>
          <input id="setConnPort" type="number" value="${escapeHtml(editConn?.port ?? AppSettings.get("defaultWifiPort"))}" placeholder="35000" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setConnBaud" class="block text-[11px] text-slate-300 mb-1">Baudrate Serial</label>
          <input id="setConnBaud" type="number" value="${escapeHtml(editConn?.baud_rate ?? AppSettings.get("defaultSerialBaud"))}" placeholder="38400" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
        <div>
          <label for="setConnFilter" class="block text-[11px] text-slate-300 mb-1">Filtro BLE</label>
          <input id="setConnFilter" type="text" value="${escapeHtml(editConn?.device_filter || "")}" placeholder="V-LINK" class="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        </div>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <input id="setConnBleSvc" type="text" value="${escapeHtml(cfg.service_uuid || "")}" placeholder="BLE Service UUID (opcional)" class="px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        <input id="setConnBleNot" type="text" value="${escapeHtml(cfg.notify_uuid || "")}" placeholder="BLE Notify UUID (opcional)" class="px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
        <input id="setConnBleWrt" type="text" value="${escapeHtml(cfg.write_uuid || "")}" placeholder="BLE Write UUID (opcional)" class="px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono" />
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <label class="flex items-center gap-2 cursor-pointer text-slate-200">
          <input id="setConnDefault" type="checkbox" ${editConn?.is_default ? "checked" : ""} class="accent-amber-400 w-4 h-4" />
          <span>Marcar como conexión predeterminada (⭐)</span>
        </label>
        <div class="flex gap-2">
          <button type="button" onclick="cancelSettingsConnectionEditor()" class="px-3.5 py-1.5 rounded-xl text-xs bg-slate-800 text-slate-200">Cancelar</button>
          <button type="button" onclick="saveSettingsConnection()" class="px-4 py-1.5 rounded-xl text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950">💾 Guardar Conexión</button>
        </div>
      </div>
    </div>

    <div class="space-y-2">
      ${savedConnections.length ? savedConnections.map((c) => {
        const icon = c.transport === "webbluetooth" ? "🔵" : c.transport === "webserial" ? "🔌" : c.transport === "demo" ? "🎮" : "📡";
        const detail = c.transport === "wifi_tcp"
          ? `${c.host || "192.168.0.10"}:${c.port || 35000}`
          : (c.transport === "webserial" ? `${c.baud_rate || 38400} baud` : (c.device_filter ? `Filtro: ${c.device_filter}` : c.transport));
        return `
          <div class="p-3 rounded-xl bg-slate-950/70 border ${c.is_default ? "border-amber-500/40" : "border-slate-800"} flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div class="min-w-0 space-y-0.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span>${icon}</span>
                <span class="font-bold text-white">${escapeHtml(c.name)}</span>
                ${c.is_default ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40">⭐ Predeterminada</span>` : ""}
                <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-sky-300">${escapeHtml(c.transport)}</span>
              </div>
              <div class="text-[11px] font-mono text-slate-400">
                ${escapeHtml(detail)}${c.vehicle_slug ? ` • Vehículo: ${escapeHtml(c.vehicle_slug)}` : ""}
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-1.5 shrink-0">
              <button type="button" onclick="connectFromSettingsConnection('${escapeHtml(String(c.id))}')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-sky-500 hover:bg-sky-400 text-slate-950">⚡ Conectar</button>
              <button type="button" onclick="openSettingsConnectionEditor('${escapeHtml(String(c.id))}')" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">✏️ Editar</button>
              <button type="button" onclick="deleteConnectionFromSettings('${escapeHtml(String(c.id))}')" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30">🗑️</button>
            </div>
          </div>`;
      }).join("") : `<div class="p-4 text-center text-slate-400 rounded-xl bg-slate-950/60 border border-slate-800">No hay conexiones guardadas.</div>`}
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

  let appMeta = { versionName: "1.0.0", versionCode: 1, commit: "local" };
  try {
    const mResp = await fetchWithTimeout("./app-meta.json", { cache: "no-store" }, 1500);
    if (mResp.ok) appMeta = { ...appMeta, ...(await mResp.json()) };
  } catch (_) {}

  const swStatus = ("serviceWorker" in navigator)
    ? (navigator.serviceWorker.controller ? "Activo (offline listo)" : "Registrado")
    : "No soportado";
  const vehicles = OBDCore.ProfileStore.listVehicles();
  const editSession = editingSettingsSessionId !== null
    ? sessions.find((s) => s.id === editingSettingsSessionId)
    : null;
  let editSummary = {};
  if (editSession?.summary_json) {
    try { editSummary = JSON.parse(editSession.summary_json) || {}; } catch (_) {}
  }

  box.innerHTML = `
    <div>
      <h3 class="text-sm sm:text-base font-bold text-white">💾 Sesiones, Datos Locales y Respaldo</h3>
      <p class="text-[11px] text-slate-400">Administre sesiones SQLite, grabaciones IndexedDB, respaldos JSON completos y restablecimiento.</p>
    </div>

    <!-- Sesiones SQLite -->
    <div class="p-4 rounded-2xl bg-slate-950/70 border border-slate-800 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="font-bold text-slate-200">🗄️ Sesiones de Diagnóstico SQLite (${sessions.length})</div>
        <button type="button" onclick="renderSettingsDataBackup()" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">🔄 Actualizar</button>
      </div>
      ${editSession ? `
        <div class="p-3 rounded-xl bg-slate-900 border border-sky-500/40 space-y-2.5">
          <div class="flex items-center justify-between">
            <span class="font-bold text-sky-300">Editar Sesión #${editSession.id}</span>
            <button type="button" onclick="cancelSettingsSessionEdit()" class="text-xs text-slate-400 hover:text-white">Cancelar</button>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div>
              <label for="setSesLabel" class="block text-[11px] text-slate-300 mb-1">Etiqueta</label>
              <input id="setSesLabel" type="text" value="${escapeHtml(editSummary.label || "")}" placeholder="ej: Revisión post-egr" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white" />
            </div>
            <div>
              <label for="setSesVin" class="block text-[11px] text-slate-300 mb-1">VIN</label>
              <input id="setSesVin" type="text" value="${escapeHtml(editSession.vin || "")}" placeholder="VIN" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white font-mono uppercase" />
            </div>
            <div>
              <label for="setSesVehicle" class="block text-[11px] text-slate-300 mb-1">Vehículo</label>
              <select id="setSesVehicle" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white">
                <option value="">(Sin vehículo)</option>
                ${vehicles.map((v) => `<option value="${escapeHtml(v.slug)}" ${editSession.vehicle_slug === v.slug ? "selected" : ""}>${escapeHtml(v.name || v.slug)}</option>`).join("")}
              </select>
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div class="sm:col-span-2">
              <label for="setSesNotes" class="block text-[11px] text-slate-300 mb-1">Notas</label>
              <input id="setSesNotes" type="text" value="${escapeHtml(editSummary.notes || "")}" placeholder="Observaciones del diagnóstico" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white" />
            </div>
            <div>
              <label for="setSesStatus" class="block text-[11px] text-slate-300 mb-1">Estado</label>
              <select id="setSesStatus" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white">
                ${["active", "closed"].map((st) => `<option value="${st}" ${editSession.status === st ? "selected" : ""}>${st}</option>`).join("")}
              </select>
            </div>
          </div>
          <div class="flex justify-end gap-2">
            <button type="button" onclick="cancelSettingsSessionEdit()" class="px-3 py-1 rounded-lg text-xs bg-slate-800 text-slate-200">Cancelar</button>
            <button type="button" onclick="saveSettingsSessionEdit(${editSession.id})" class="px-3.5 py-1 rounded-lg text-xs font-bold bg-emerald-500 text-slate-950">💾 Guardar Sesión</button>
          </div>
        </div>
      ` : ""}
      ${!OBDCore.ProfileStore.backendAvailable
        ? `<div class="text-xs text-slate-400">Backend SQLite no conectado.</div>`
        : sessions.length
          ? `<div class="space-y-1.5 max-h-56 overflow-y-auto pr-1">
              ${sessions.map((s) => {
                let sMeta = {};
                try { sMeta = JSON.parse(s.summary_json || "{}") || {}; } catch (_) {}
                return `
                  <div class="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div class="min-w-0">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="font-bold text-white">#${s.id}</span>
                        ${sMeta.label ? `<span class="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] font-bold">${escapeHtml(sMeta.label)}</span>` : ""}
                        <span class="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 font-mono text-[10px]">${escapeHtml(s.vehicle_slug || "--")}</span>
                        <span class="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono text-[10px]">${escapeHtml(s.mode)} • ${escapeHtml(s.status)}</span>
                        ${s.vin ? `<span class="px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-300 font-mono text-[10px]">${escapeHtml(s.vin)}</span>` : ""}
                      </div>
                      <div class="text-[11px] font-mono text-slate-400 mt-0.5">
                        ${escapeHtml((s.started_at || "").slice(0, 19).replace("T", " "))} • ${s.raw_count || 0} tramas • ${s.sample_count || 0} muestras${sMeta.notes ? ` • "${escapeHtml(sMeta.notes)}"` : ""}
                      </div>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                      <button type="button" onclick="editSettingsSession(${s.id})" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700">✏️ Editar</button>
                      <button type="button" onclick="deleteSettingsSession(${s.id})" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30">🗑️</button>
                    </div>
                  </div>`;
              }).join("")}
            </div>`
          : `<div class="text-xs text-slate-400">No hay sesiones registradas en SQLite.</div>`}
    </div>

    <!-- IndexedDB & Limpieza -->
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="p-4 rounded-2xl bg-slate-950/70 border border-slate-800 space-y-2.5">
        <div class="font-bold text-slate-200">📁 Grabaciones Locales (IndexedDB)</div>
        <div class="text-xs font-mono text-slate-400">Sesiones grabadas: <strong class="text-white">${recordings.length}</strong> • Muestras totales: <strong class="text-white">${totalSamples}</strong></div>
        <button type="button" onclick="clearStoredRecordingsFromSettings()" class="px-3 py-1.5 rounded-xl text-xs font-semibold bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/30">🗑️ Borrar Grabaciones Locales</button>
      </div>

      <div class="p-4 rounded-2xl bg-slate-950/70 border border-slate-800 space-y-2.5">
        <div class="font-bold text-slate-200">🧹 Limpieza y Valores de Fábrica</div>
        <div class="flex flex-wrap gap-1.5">
          <button type="button" onclick="clearTerminalHistoryFromSettings()" class="px-2.5 py-1.5 rounded-xl text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">🧹 Limpiar Terminal (${termHistory.length})</button>
          <button type="button" onclick="resetChecklistFromSettings()" class="px-2.5 py-1.5 rounded-xl text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">☑️ Reiniciar Checklist</button>
          <button type="button" onclick="resetAppSettingsFromUI()" class="px-2.5 py-1.5 rounded-xl text-[11px] font-semibold bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/30">↺ Restablecer Ajustes</button>
        </div>
      </div>
    </div>

    <!-- Respaldo Completo JSON -->
    <div class="p-4 rounded-2xl bg-slate-950/70 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div>
        <div class="font-bold text-white">📦 Respaldo Completo (JSON)</div>
        <div class="text-[11px] text-slate-400">Exporta o restaura preferencias, perfiles locales personalizados, visores custom y conexiones guardadas.</div>
      </div>
      <div class="flex flex-wrap items-center gap-2 shrink-0">
        <button type="button" onclick="exportFullBackupJson()" class="px-3.5 py-2 rounded-xl text-xs font-bold bg-sky-500 hover:bg-sky-400 text-slate-950">⬇️ Exportar Respaldo (JSON)</button>
        <label class="px-3.5 py-2 rounded-xl text-xs font-bold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30 cursor-pointer">
          ⬆️ Importar Respaldo (JSON)
          <input type="file" accept=".json" onchange="importFullBackupJson(event)" class="hidden" />
        </label>
      </div>
    </div>

    <!-- Info App -->
    <div class="p-3.5 rounded-2xl bg-slate-950/60 border border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-400">
      <span>OBD2 Studio v${escapeHtml(appMeta.versionName || "1.0.0")} (build ${escapeHtml(appMeta.versionCode || 1)} • ${escapeHtml(appMeta.commit || "local")})</span>
      <span>Modo: <strong class="${OBDCore.ProfileStore.backendAvailable ? "text-emerald-300" : "text-sky-300"}">${OBDCore.ProfileStore.backendAvailable ? "SQLite Backend" : "Offline PWA"}</strong> • SW: ${escapeHtml(swStatus)}</span>
    </div>`;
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

function resetChecklistFromSettings() {
  resetChecklist();
  showConnAlert("Checklist de taller reiniciado.", "success");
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
    checklist: safeParse("musso_post_checklist", {}),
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
      if (parsed.checklist && typeof parsed.checklist === "object") {
        localStorage.setItem("musso_post_checklist", JSON.stringify(parsed.checklist));
        renderChecklist();
      }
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

window.addEventListener("DOMContentLoaded", initApp);
