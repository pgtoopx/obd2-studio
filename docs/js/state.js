/**
 * OBD2 Studio — Shared State, Metadata, Settings, Theme & Audio Utilities
 */

const DEFAULT_WATCH_IDS = [
  "0105", "0167", "015C", "016B", "010F", "0177", "0146",
  "010B", "0133", "0170_CMD", "0170_ACT", "0171",
  "0110", "012C", "012D", "0111", "010C", "0123", "0149",
  "ATRV", "0142", "012F", "011F", "010D", "0104",
];

const DIESEL_EXTRA_WATCH_IDS = ["017A", "017C_IN", "017C_OUT", "018C", "0178"];

const DEFAULT_CUSTOM_VIEWS = [
  {
    id: "thermal_summary",
    name: "Resumen Térmico",
    icon: "🌡️",
    description: "Temperaturas de refrigerante, aceite y aire",
    widgets: [
      { sensor_id: "0105", type: "chart" },
      { sensor_id: "0167", type: "gauge" },
      { sensor_id: "015C", type: "gauge" },
      { sensor_id: "010F", type: "card" },
      { sensor_id: "011F", type: "card" },
      { sensor_id: "010C", type: "card" },
    ],
  },
  {
    id: "intake_load",
    name: "Admisión y Carga",
    icon: "🌀",
    description: "Presión de admisión, flujo MAF, RPM y carga de motor",
    widgets: [
      { sensor_id: "010B", type: "chart" },
      { sensor_id: "010C", type: "chart" },
      { sensor_id: "0110", type: "gauge" },
      { sensor_id: "0111", type: "gauge" },
      { sensor_id: "0104", type: "card" },
      { sensor_id: "0133", type: "card" },
    ],
  },
];

const APP_META_FALLBACK = {
  versionCode: 1,
  versionName: "1.0.0",
  commit: "local",
  builtAt: "",
  apkFilename: "obd2-studio-debug.apk",
  releaseRepo: "pgtoopx/obd2-studio",
  releaseTag: "latest",
  frontendMode: "split",
  defaultCloudUrl: "https://obd2-api.cognifycl.online",
  defaultBridgeUrl: "http://127.0.0.1:8080",
};

let appMetaState = { ...APP_META_FALLBACK };
let apkReleaseState = {
  href: `./downloads/${APP_META_FALLBACK.apkFilename}`,
  filename: APP_META_FALLBACK.apkFilename,
  metaLabel: "Última compilación",
  isExternal: false,
  status: "idle",
  hasUpdate: false,
  isNative: false,
  installedVersion: APP_META_FALLBACK.versionName,
  installedCode: APP_META_FALLBACK.versionCode,
  installedCommit: APP_META_FALLBACK.commit,
  latestVersion: null,
  latestCode: null,
  latestCommit: null,
  latestSizeBytes: null,
  latestBuiltAt: "",
  checkedAt: null,
  source: null,
  error: null,
};

let DEFAULT_CLOUD_URL = APP_META_FALLBACK.defaultCloudUrl;
let DEFAULT_BRIDGE_URL = APP_META_FALLBACK.defaultBridgeUrl;

// Runtime transport & navigation state
let activeTransport = null;
let transportType = "disconnected";
let connectionMode = "disconnected";
let preferredConnectMode = "obd2";
let activeTab = "monitor";
const activeSubTabs = {
  diagnostics: "modules",
  sessions: "recordings",
  explore: "signals",
};
let activeCategoryFilter = "all";
let customViews = [];
let activeCustomViewId = null;
let editingViewId = null;
let builderSelections = {};
let quickAddTargetSensor = null;
let pollTimer = null;
let isPolling = false;
let deferredInstallPrompt = null;

// Active live watch list / preset
let activeLiveWatchIds = [...DEFAULT_WATCH_IDS];
let activeLivePresetName = null;

// Session telemetry stats, vehicle info, DTCs
let sessionMinMax = {};
let vehicleInfo = null;
let lastDtcResult = null;

// Audio alerts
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

// IndexedDB logger state
let isRecordingCsv = false;
let activeRecording = null;
let isAutoRecording = false;
let autoRecording = null;
let isPureCanCapture = false;
let pureCanStartedRecording = false;
let viewedRecording = null;
let recFilterOrigin = "all";
let recFilterMode = "all";
let recFilterSearch = "";

// Storage keys
const LOCAL_CONNECTIONS_KEY = "obd2_saved_connections";
const AUTO_DETECT_ON_CONNECT_KEY = "obd2_auto_detect_on_connect";
const CLOUD_URL_KEY = "obd2_cloud_url";
const APP_SETTINGS_KEY = "obd2_app_settings";
const THEME_STORAGE_KEY = "obd2_theme";
let savedConnections = [];

const DEFAULT_APP_SETTINGS = {
  theme: "dark",
  keepScreenAwake: false,
  compactUi: false,
  showMinMaxBadges: true,
  monitorViewMode: "list",
  monitorThermalExpanded: false,
  monitorDpfExpanded: false,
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
  autoDetectOnConnect: true,
  autoRecordOnConnect: false,
  autoCloudSync: true,
  autoCloudSyncIntervalSec: 60,
  cloudMode: "auto",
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
let screenWakeLockPending = null;
let nativeWakeLockActive = false;
let keepAliveListenersRegistered = false;
let lastConnectContext = null;
let connectionEpoch = 0;
let isReconnecting = false;
let lastPollStartedAt = 0;
let prevDpfState = null;

// Raw bus inspector state
let currentRawBusRows = [];
let currentRawBusSource = { type: "client", sessionId: null };

// DPF monitor instance
const dpfMonitor = new OBDCore.DpfRegenMonitor();

function _clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function escapeHtml(str) {
  return String(str === null || str === undefined ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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

async function loadAppMeta() {
  try {
    const resp = await fetchWithTimeout("./app-meta.json", { cache: "no-store" }, 2000);
    if (resp.ok) {
      const parsed = await resp.json();
      if (parsed && typeof parsed === "object") {
        appMetaState = { ...APP_META_FALLBACK, ...parsed };
      }
    }
  } catch (_) {}

  DEFAULT_CLOUD_URL = String(appMetaState.defaultCloudUrl || APP_META_FALLBACK.defaultCloudUrl).trim().replace(/\/+$/, "");
  DEFAULT_BRIDGE_URL = String(appMetaState.defaultBridgeUrl || APP_META_FALLBACK.defaultBridgeUrl).trim().replace(/\/+$/, "");
  DEFAULT_APP_SETTINGS.cloudUrl = DEFAULT_CLOUD_URL;
  DEFAULT_APP_SETTINGS.bridgeUrl = DEFAULT_BRIDGE_URL;
  apkReleaseState.filename = appMetaState.apkFilename || APP_META_FALLBACK.apkFilename;
  apkReleaseState.href = `./downloads/${apkReleaseState.filename}`;
  return appMetaState;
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
      if (
        appMetaState?.frontendMode === "split" &&
        DEFAULT_CLOUD_URL &&
        next.cloudUrl === "https://obd2.cognifycl.online" &&
        DEFAULT_CLOUD_URL !== "https://obd2.cognifycl.online"
      ) {
        next.cloudUrl = DEFAULT_CLOUD_URL;
      }
      const legAuto = localStorage.getItem(AUTO_DETECT_ON_CONNECT_KEY);
      if (!("autoDetectOnConnect" in stored) && legAuto !== null) {
        next.autoDetectOnConnect = legAuto === "1";
      }
    } catch (_) {}

    this.data = this._normalize(next);
    this._syncLegacyKeys();
    return this.data;
  },

  _normalize(raw) {
    const d = { ...DEFAULT_APP_SETTINGS, ...(raw || {}) };
    delete d.dpfProfileId;
    d.theme = d.theme === "light" ? "light" : "dark";
    d.keepScreenAwake = Boolean(d.keepScreenAwake);
    d.compactUi = Boolean(d.compactUi);
    d.showMinMaxBadges = d.showMinMaxBadges !== false;
    d.monitorViewMode = d.monitorViewMode === "cards" ? "cards" : "list";
    d.monitorThermalExpanded = Boolean(d.monitorThermalExpanded);
    d.monitorDpfExpanded = Boolean(d.monitorDpfExpanded);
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
    d.cloudMode = ["auto", "cloud", "bridge", "offline"].includes(d.cloudMode) ? d.cloudMode : "auto";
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

function getCloudUrl() {
  const inputVal = document.getElementById("setCloudUrl")?.value?.trim();
  const chosen = (inputVal || AppSettings.get("cloudUrl") || DEFAULT_CLOUD_URL).trim().replace(/\/+$/, "");
  return chosen || DEFAULT_CLOUD_URL;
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

function isLocalDevHostname(hostname) {
  const h = String(hostname || "").toLowerCase();
  if (!h) return false;
  if (h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1" || h.endsWith(".local")) {
    return true;
  }
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
}

function isStaticHostedOrigin() {
  if (typeof window === "undefined" || !window.location) return false;
  const proto = window.location.protocol || "";
  const host = String(window.location.hostname || "").toLowerCase();
  if (proto === "file:") return true;
  return (
    host.endsWith(".github.io") ||
    host.endsWith(".pages.dev") ||
    host.endsWith(".workers.dev") ||
    host.endsWith(".netlify.app") ||
    host.endsWith(".vercel.app")
  );
}

function isBackendSyncEnabled() {
  return AppSettings.get("cloudMode") !== "offline";
}

function getApiPrefix() {
  const mode = AppSettings.get("cloudMode");
  const isNative = Boolean(
    window.OBDTransports?.isCapacitorNative?.() ||
      window.location?.protocol === "capacitor:" ||
      window.location?.protocol === "ionic:"
  );

  if (mode === "offline") {
    return "";
  }
  if (mode === "cloud") {
    return getCloudUrl();
  }
  if (mode === "bridge") {
    return getBridgeUrl();
  }

  if (isNative) {
    return getCloudUrl();
  }
  if (isStaticHostedOrigin()) {
    return getCloudUrl() || getBridgeUrl();
  }

  const host = window.location?.hostname || "";
  const origin = window.location?.origin || "";
  if (isLocalDevHostname(host)) {
    return "";
  }

  const cloudUrl = getCloudUrl();
  if (appMetaState?.frontendMode === "split" && cloudUrl) {
    return cloudUrl;
  }
  if (cloudUrl && origin && cloudUrl !== origin) {
    return cloudUrl;
  }
  return "";
}

const AUTH_API_ORIGIN = (() => {
  if (typeof window === "undefined" || !window.location) return "https://obd2.cognifycl.online";
  const isNative = Boolean(
    window.OBDTransports?.isCapacitorNative?.() ||
      window.location?.protocol === "capacitor:" ||
      window.location?.protocol === "ionic:"
  );
  if (isNative) return "https://obd2.cognifycl.online";
  const host = String(window.location.hostname || "").toLowerCase();
  if (host === "127.0.0.1" || host === "localhost") return window.location.origin;
  return "https://obd2.cognifycl.online";
})();

function isPinnedAuthOrigin(targetUrl) {
  try {
    const base = typeof window !== "undefined" && window.location ? window.location.origin : AUTH_API_ORIGIN;
    return new URL(String(targetUrl || ""), base).origin === AUTH_API_ORIGIN;
  } catch (_) {
    return false;
  }
}

async function apiFetchJson(path, opts = {}) {
  if (!isBackendSyncEnabled() && String(path || "").startsWith("/api/")) {
    return {
      ok: false,
      status: 0,
      offline: true,
      data: { ok: false, error: "Modo offline activo: servidor backend deshabilitado." },
    };
  }
  const url = `${getApiPrefix()}${path}`;
  const isAuthTarget = isPinnedAuthOrigin(url);
  const fetchOpts = {
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
  };
  // Never attach session cookies or Bearer tokens to user-editable cloudUrl or local bridgeUrl.
  if (isAuthTarget) {
    fetchOpts.credentials = "include";
    const bearer = typeof window !== "undefined" && window.OBDAuth?.getAccessToken?.();
    if (bearer && !fetchOpts.headers.Authorization) {
      fetchOpts.headers.Authorization = `Bearer ${bearer}`;
    }
  }
  const resp = await fetch(url, fetchOpts);
  return { ok: resp.ok, status: resp.status, data: await resp.json() };
}

// =========================================================
// THEME, DISPLAY PREFERENCES & SCREEN WAKE LOCK
// =========================================================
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
  if (typeof drawThermalChart === "function") drawThermalChart();
  if (activeTab === "explore" && activeSubTabs.explore === "views" && typeof updateCustomViewValues === "function") {
    updateCustomViewValues();
  }
  if (typeof redrawActiveRecordingChart === "function") redrawActiveRecordingChart();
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

function _getKeepAlivePlugin() {
  return (typeof window !== "undefined" ? window : globalThis)?.Capacitor?.Plugins?.ObdKeepAlive || null;
}

function toggleKeepScreenAwake() {
  const next = !Boolean(AppSettings.get("keepScreenAwake"));
  AppSettings.set("keepScreenAwake", next);
  if (typeof showConnAlert === "function") {
    showConnAlert(
      next ? "Pantalla siempre activa activada." : "Pantalla siempre activa desactivada.",
      "info",
    );
  }
  return next;
}

async function syncScreenWakeLock() {
  const want = Boolean(AppSettings.get("keepScreenAwake"));
  const plugin = _getKeepAlivePlugin();
  const hasNative = Boolean(plugin && typeof plugin.setKeepScreenOn === "function");
  const hasWeb = Boolean(typeof navigator !== "undefined" && navigator.wakeLock && typeof navigator.wakeLock.request === "function");

  if (!hasNative && !hasWeb) {
    nativeWakeLockActive = false;
    _updateWakeLockBadge();
    return;
  }

  const isVisible = typeof document === "undefined" || document.visibilityState === "visible";
  const shouldHold = want && isVisible;

  if (hasNative) {
    try {
      await plugin.setKeepScreenOn({ enabled: shouldHold });
      nativeWakeLockActive = shouldHold;
    } catch (_) {
      nativeWakeLockActive = false;
    }
  } else {
    nativeWakeLockActive = false;
  }

  if (!hasNative && hasWeb) {
    if (shouldHold) {
      if (!screenWakeLock && !screenWakeLockPending) {
        screenWakeLockPending = navigator.wakeLock.request("screen").then(async (sentinel) => {
          const stillWant = Boolean(AppSettings.get("keepScreenAwake")) &&
            (typeof document === "undefined" || document.visibilityState === "visible");
          if (!stillWant) {
            try { await sentinel.release(); } catch (_) {}
            return;
          }
          screenWakeLock = sentinel;
          sentinel.addEventListener("release", () => {
            if (screenWakeLock === sentinel) {
              screenWakeLock = null;
              _updateWakeLockBadge();
            }
          });
        }).catch(() => {
          screenWakeLock = null;
        }).finally(() => {
          screenWakeLockPending = null;
        });
      }
      if (screenWakeLockPending) {
        await screenWakeLockPending;
      }
    } else {
      if (screenWakeLockPending) {
        await screenWakeLockPending;
      }
      if (screenWakeLock) {
        try {
          await screenWakeLock.release();
        } catch (_) {}
        screenWakeLock = null;
      }
    }
  }
  _updateWakeLockBadge();
}

function _updateWakeLockBadge() {
  const badge = document.getElementById("setWakeLockStatus");
  const headerBtn = document.getElementById("btnWakeLock");
  const plugin = _getKeepAlivePlugin();
  const hasNative = Boolean(plugin && typeof plugin.setKeepScreenOn === "function");
  const hasWeb = Boolean(typeof navigator !== "undefined" && navigator.wakeLock && typeof navigator.wakeLock.request === "function");
  const supported = hasNative || hasWeb;
  const want = Boolean(AppSettings.get("keepScreenAwake"));
  const isActive = nativeWakeLockActive || Boolean(screenWakeLock);

  if (headerBtn) {
    headerBtn.setAttribute("aria-pressed", want ? "true" : "false");
    headerBtn.title = want
      ? "Pantalla siempre activa: ON (tocar para desactivar)"
      : "Mantener pantalla siempre activa (tocar para activar)";
    headerBtn.className = want
      ? "w-8 h-8 rounded-lg flex items-center justify-center text-xs font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/40 transition"
      : "w-8 h-8 rounded-lg flex items-center justify-center text-xs font-semibold text-slate-400 hover:text-amber-300 hover:bg-slate-800/80 transition";
  }

  if (!badge) return;
  if (!supported) {
    badge.innerText = "No soportado";
    badge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono bg-slate-800 text-slate-400 border border-slate-700";
    return;
  }
  if (isActive) {
    badge.innerText = "Activo";
    badge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono bg-emerald-500/20 text-emerald-300 border border-emerald-500/40";
  } else if (want) {
    badge.innerText = "En segundo plano";
    badge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono bg-sky-500/20 text-sky-300 border border-sky-500/40";
  } else {
    badge.innerText = "Inactivo";
    badge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono bg-slate-800 text-slate-300 border border-slate-700";
  }
}

function applyAppSettingsRuntime(changedKey = null) {
  syncDisplayPreferences();
  audioAlertsEnabled = Boolean(AppSettings.get("audioEnabled"));
  syncAudioButtonUI();

  if (!changedKey || changedKey === "theme") {
    applyTheme(AppSettings.get("theme"));
  }
  if (!changedKey || changedKey === "keepScreenAwake") {
    syncScreenWakeLock();
  }
  if (
    typeof prefillConnectionModalDefaults === "function" &&
    (!changedKey || ["cloudMode", "cloudUrl", "bridgeUrl", "defaultWifiIp", "defaultWifiPort", "defaultSerialBaud", "defaultBleFilter", "defaultBleServiceUuid", "defaultBleNotifyUuid", "defaultBleWriteUuid", "autoDetectOnConnect"].includes(changedKey))
  ) {
    prefillConnectionModalDefaults();
  }
  if (changedKey && ["cloudMode", "cloudUrl", "bridgeUrl"].includes(changedKey)) {
    if (typeof OBDCore !== "undefined" && OBDCore.ProfileStore) {
      OBDCore.ProfileStore.baseUrl = isBackendSyncEnabled() ? getApiPrefix() : "";
      if (!isBackendSyncEnabled()) {
        OBDCore.ProfileStore.backendAvailable = false;
      }
    }
    if (typeof updateBackendBadge === "function") {
      updateBackendBadge();
    }
  }
  if ((changedKey === "pollIntervalMs" || changedKey === "demoPollIntervalMs") && transportType !== "disconnected" && activeTransport && typeof startPolling === "function") {
    startPolling();
  }
  if ((changedKey === "alertEctWarn" || changedKey === "alertEctCrit") && activeTab === "monitor" && typeof updatePostAssemblyUI === "function") {
    updatePostAssemblyUI();
  }
  if (changedKey === "monitorViewMode" && typeof renderPostAssemblySkeleton === "function") {
    renderPostAssemblySkeleton();
  }
  if ((!changedKey || changedKey === "monitorThermalExpanded" || changedKey === "monitorDpfExpanded") && typeof syncMonitorSectionCollapseUI === "function") {
    syncMonitorSectionCollapseUI();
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
  setVal("setCloudMode", s.cloudMode);
  setVal("setCloudUrl", s.cloudUrl);
  setVal("setBridgeUrl", s.bridgeUrl);
  setVal("setDefaultWifiIp", s.defaultWifiIp);
  setVal("setDefaultWifiPort", s.defaultWifiPort);
  setVal("setDefaultSerialBaud", s.defaultSerialBaud);
  setVal("setDefaultBleFilter", s.defaultBleFilter);
  setVal("setDefaultBleServiceUuid", s.defaultBleServiceUuid);
  setVal("setDefaultBleNotifyUuid", s.defaultBleNotifyUuid);
  setVal("setDefaultBleWriteUuid", s.defaultBleWriteUuid);
  if (typeof updateSettingsNavSummaries === "function") {
    updateSettingsNavSummaries();
  }
}

function updateAppSetting(key, val) {
  AppSettings.set(key, val);
  if (key === "audioVolume") {
    const volLbl = document.getElementById("setAudioVolumeLabel");
    if (volLbl) volLbl.innerText = `${Math.round(AppSettings.get("audioVolume") * 100)}%`;
  }
}

// =========================================================
// AUDIO ALERTS & SESSION MIN/MAX STATS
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
  if (audioAlertsEnabled && typeof showConnAlert === "function") {
    playBeep(880, 0.09);
    showConnAlert(
      `Alarma sonora activada (Refrigerante >= ${AppSettings.get("alertEctWarn")}°C o Batería < ${AppSettings.get("alertBatLow")}V).`,
      "info"
    );
  } else if (audioAlertsEnabled) {
    playBeep(880, 0.09);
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
  if (activeTab === "monitor" && typeof updatePostAssemblyUI === "function") {
    updatePostAssemblyUI();
  }
}

// =========================================================
// RESOLVED CATALOG & WATCH LIST HELPERS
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
      module_code: fromProfile.module_code || "ECM",
      short: fromProfile.short_name || fromCatalog?.short || fromProfile.signal_key,
      min: fromProfile.min_val ?? fromCatalog?.min ?? 0,
      max: fromProfile.max_val ?? fromCatalog?.max ?? 100,
      decoder: fromCatalog?.decoder || null,
    };
  }
  if (fromCatalog) {
    return { ...fromCatalog, module_code: fromCatalog.module_code || "ECM" };
  }
  return { id, pid: id, module_code: "ECM", name: id, short: id, unit: "", min: 0, max: 100, description: "" };
}

function getSupportedIds() {
  const allIds = getResolvedCatalog().map((s) => s.id);
  if (activeTransport && activeTransport.supportedIds && activeTransport.mode !== "demo") {
    const set = new Set(activeTransport.supportedIds);
    return allIds.filter((id) => set.has(id) || !id.startsWith("01"));
  }
  return allIds;
}

function getWatchIdsForActiveTab() {
  let ids = [];
  if (activeTab === "monitor") {
    ids = [...activeLiveWatchIds];
  } else if (activeTab === "explore" && activeSubTabs.explore === "views") {
    const v = customViews.find((x) => x.id === activeCustomViewId);
    ids = v ? v.widgets.map((w) => w.sensor_id) : [];
  } else if (activeTab === "explore" && activeSubTabs.explore === "signals" && typeof getFilteredCatalog === "function") {
    ids = getFilteredCatalog().slice(0, 18).map((s) => s.id);
  }

  if (lastDtcResult && lastDtcResult.freeze_frame && lastDtcResult.freeze_frame.items) {
    for (const it of lastDtcResult.freeze_frame.items) {
      if (it.pid && !ids.includes(it.pid)) ids.push(it.pid);
    }
  }
  return ids;
}

function evaluateAlert(meta, val) {
  if (!meta || val === null || val === undefined) return "ok";
  if (meta.crit_high !== undefined && meta.crit_high !== null && val >= meta.crit_high) return "crit";
  if (meta.crit_low !== undefined && meta.crit_low !== null && val <= meta.crit_low) return "crit";
  if (meta.warn_high !== undefined && meta.warn_high !== null && val >= meta.warn_high) return "warn";
  if (meta.warn_low !== undefined && meta.warn_low !== null && val <= meta.warn_low) return "warn";
  return "ok";
}
