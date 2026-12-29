/**
 * OBD2 Studio — Cloud OAuth & Isolated Account Client.
 *
 * Security invariants:
 *   - All auth requests are strictly pinned to AUTH_API_ORIGIN (never sent to user-editable cloudUrl/bridgeUrl).
 *   - Web PWA relies strictly on HttpOnly __Host-obd2_sid cookie (zero tokens in localStorage).
 *   - Switching accounts or logging out resets OBDStorage scope to prevent cross-account local leakage.
 *   - DOM rendering uses textContent / createElement only (zero innerHTML sinks).
 */

(function (global) {
  const ORIGIN =
    typeof AUTH_API_ORIGIN === "string" && AUTH_API_ORIGIN
      ? AUTH_API_ORIGIN
      : "https://obd2.cognifycl.online";

  let currentUser = null;
  let mobileAccessToken = null; // In-memory only on native APK; persistent refresh lives in Keystore.
  let authModalEl = null;

  function isNativeApp() {
    return Boolean(
      global.OBDTransports?.isCapacitorNative?.() ||
        global.location?.protocol === "capacitor:" ||
        global.location?.protocol === "ionic:"
    );
  }

  function getAccessToken() {
    return isNativeApp() ? mobileAccessToken : null;
  }

  function setMobileAccessToken(token) {
    mobileAccessToken = typeof token === "string" && token ? token : null;
  }

  function getCurrentUser() {
    return currentUser;
  }

  function authFetch(path, opts = {}) {
    const cleanPath = String(path || "");
    if (!cleanPath.startsWith("/")) throw new Error("invalid_auth_path");
    const targetUrl = `${ORIGIN}${cleanPath}`;
    if (new URL(targetUrl).origin !== ORIGIN) {
      throw new Error("auth_origin_mismatch");
    }
    const headers = { ...(opts.headers || {}) };
    const bearer = getAccessToken();
    if (bearer && !headers.Authorization) {
      headers.Authorization = `Bearer ${bearer}`;
    }
    return fetch(targetUrl, {
      ...opts,
      headers,
      credentials: "include",
    });
  }

  function applyAccountScope(user) {
    currentUser = user || null;
    if (global.OBDStorage && typeof global.OBDStorage.setScope === "function") {
      if (currentUser && currentUser.vault_id) {
        global.OBDStorage.setScope(`u_${currentUser.vault_id}`);
      } else {
        global.OBDStorage.setScope("guest");
      }
    }
    updateHeaderButton();
  }

  async function checkSession() {
    try {
      const resp = await authFetch("/auth/me", { method: "GET", cache: "no-store" });
      if (!resp.ok) {
        applyAccountScope(null);
        return null;
      }
      const data = await resp.json();
      if (data?.ok && data.user?.vault_id) {
        applyAccountScope(data.user);
        return data.user;
      }
      applyAccountScope(null);
      return null;
    } catch (_) {
      // Offline or Worker not yet routed: stay gracefully in guest/local mode.
      applyAccountScope(null);
      return null;
    }
  }

  function login(provider) {
    if (provider !== "google" && provider !== "github") {
      throw new Error("unsupported_provider");
    }
    if (isNativeApp()) {
      if (typeof global.showConnAlert === "function") {
        global.showConnAlert(
          "En Android, el inicio de sesión usa el navegador del sistema (Custom Tabs + App Link verificado).",
          "info"
        );
      }
      return;
    }
    global.location.assign(`${ORIGIN}/auth/login/${provider}`);
  }

  async function logout(allDevices = false) {
    try {
      await authFetch(allDevices ? "/auth/logout-all" : "/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
    } catch (_) {
      // Always clear local state even if network is offline.
    }
    mobileAccessToken = null;
    applyAccountScope(null);
    closeModal();
    if (typeof global.showConnAlert === "function") {
      global.showConnAlert("Sesión cerrada. Almacenamiento local cambiado a modo invitado.", "info");
    }
  }

  async function fetchAccountStats() {
    const resp = await authFetch("/api/account", { method: "GET", cache: "no-store" });
    const data = await resp.json();
    if (!resp.ok || !data?.ok) throw new Error(data?.error || `HTTP ${resp.status}`);
    return data.account;
  }

  async function exportAccountData() {
    const resp = await authFetch("/api/account/export", { method: "GET", cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `obd2_account_${(currentUser?.vault_id || "export").slice(0, 8)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function getDownloadTicket(sessionId, format = "jsonl") {
    const resp = await authFetch(`/api/sessions/${encodeURIComponent(sessionId)}/download-ticket`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format }),
    });
    const data = await resp.json();
    if (!resp.ok || !data?.ok) throw new Error(data?.error || `HTTP ${resp.status}`);
    return data;
  }

  async function deleteAccount() {
    const resp = await authFetch("/api/account", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const data = await resp.json();
    if (!resp.ok || !data?.ok) throw new Error(data?.error || `HTTP ${resp.status}`);
    mobileAccessToken = null;
    applyAccountScope(null);
    closeModal();
    if (typeof global.showConnAlert === "function") {
      global.showConnAlert("Cuenta marcada para eliminación definitiva y sesiones revocadas.", "success");
    }
  }

  function updateHeaderButton() {
    const btn = global.document?.getElementById("nav_account");
    if (!btn) return;
    btn.textContent = currentUser
      ? `Cuenta: ${(currentUser.display_name || "Usuario").slice(0, 14)}`
      : "Iniciar sesión";
    btn.setAttribute(
      "title",
      currentUser ? `Vault aislado: ${String(currentUser.vault_id || "").slice(0, 8)}` : "Iniciar sesión en la nube"
    );
  }

  function el(tag, attrs = {}, text = null) {
    const node = global.document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "className") node.className = v;
      else if (k === "onClick") node.addEventListener("click", v);
      else node.setAttribute(k, String(v));
    }
    if (text !== null) node.textContent = String(text);
    return node;
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function closeModal() {
    if (authModalEl) {
      authModalEl.remove();
      authModalEl = null;
    }
  }

  async function openAccountModal() {
    closeModal();
    const overlay = el("div", {
      className: "fixed inset-0 z-50 bg-slate-950/80 flex items-center justify-center p-4",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": "Cuenta OBD2 Studio",
    });
    const card = el("div", {
      className:
        "w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 p-5 shadow-2xl space-y-4 text-slate-100",
    });
    const header = el("div", { className: "flex items-center justify-between gap-2" });
    header.appendChild(el("h3", { className: "text-base font-bold" }, "Cuenta y Almacenamiento Aislado"));
    header.appendChild(
      el(
        "button",
        {
          type: "button",
          className: "min-w-[36px] min-h-[36px] rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200",
          "aria-label": "Cerrar",
          onClick: closeModal,
        },
        "X"
      )
    );
    card.appendChild(header);

    if (!currentUser) {
      card.appendChild(
        el(
          "p",
          { className: "text-xs text-slate-300 leading-relaxed" },
          "Cada cuenta tiene su propia base SQLite aislada en Cloudflare (sin mezclar vehículos ni sesiones). En modo invitado los datos quedan solo en este dispositivo."
        )
      );
      const btns = el("div", { className: "flex flex-col gap-2" });
      btns.appendChild(
        el(
          "button",
          {
            type: "button",
            className: "w-full min-h-[44px] rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold text-sm",
            onClick: () => login("google"),
          },
          "Continuar con Google"
        )
      );
      btns.appendChild(
        el(
          "button",
          {
            type: "button",
            className: "w-full min-h-[44px] rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600 text-white font-semibold text-sm",
            onClick: () => login("github"),
          },
          "Continuar con GitHub"
        )
      );
      card.appendChild(btns);
    } else {
      const info = el("div", { className: "text-xs space-y-1 bg-slate-950/60 p-3 rounded-xl border border-slate-800" });
      info.appendChild(el("div", { className: "font-bold text-white" }, currentUser.display_name || "Usuario"));
      if (currentUser.email) info.appendChild(el("div", { className: "text-slate-400" }, currentUser.email));
      info.appendChild(el("div", { className: "text-slate-500 font-mono" }, `Vault: ${currentUser.vault_id}`));
      const statsBox = el("div", { className: "text-slate-300 pt-1" }, "Cargando cuota...");
      info.appendChild(statsBox);
      card.appendChild(info);

      fetchAccountStats()
        .then((st) => {
          statsBox.textContent = `Espacio: ${formatBytes(st.storageUsedBytes)} / ${formatBytes(st.storageQuotaBytes)} (${st.archiveBackend}) · Lecturas hoy: ${st.daily.reads}/${st.daily.readLimit} · Escrituras hoy: ${st.daily.writes}/${st.daily.writeLimit}`;
        })
        .catch(() => {
          statsBox.textContent = "Cuota no disponible offline.";
        });

      const actions = el("div", { className: "flex flex-col gap-2" });
      actions.appendChild(
        el(
          "button",
          {
            type: "button",
            className: "w-full min-h-[40px] rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-100 text-xs font-semibold",
            onClick: () => exportAccountData().catch((e) => global.showConnAlert?.(`Error exportando cuenta: ${e.message}`, "error")),
          },
          "Exportar mis datos (JSON)"
        )
      );
      actions.appendChild(
        el(
          "button",
          {
            type: "button",
            className: "w-full min-h-[40px] rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-100 text-xs font-semibold",
            onClick: () => logout(false),
          },
          "Cerrar sesión"
        )
      );
      actions.appendChild(
        el(
          "button",
          {
            type: "button",
            className: "w-full min-h-[40px] rounded-xl bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-200 text-xs font-semibold",
            onClick: () => {
              const ok = global.confirm(
                "Esta acción revoca todas tus sesiones y elimina definitivamente tu bóveda aislada. ¿Deseas continuar?"
              );
              if (ok) deleteAccount().catch((e) => global.showConnAlert?.(`Error eliminando cuenta: ${e.message}`, "error"));
            },
          },
          "Eliminar cuenta y bóveda"
        )
      );
      card.appendChild(actions);
    }

    overlay.appendChild(card);
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay) closeModal();
    });
    global.document.body.appendChild(overlay);
    authModalEl = overlay;
  }

  global.OBDAuth = {
    ORIGIN,
    checkSession,
    getCurrentUser,
    getAccessToken,
    setMobileAccessToken,
    login,
    logout,
    fetchAccountStats,
    exportAccountData,
    getDownloadTicket,
    deleteAccount,
    openAccountModal,
  };

  if (global.document) {
    global.document.addEventListener("DOMContentLoaded", () => {
      updateHeaderButton();
      // Only probe /auth/me automatically when running from the pinned cloud origin.
      if (global.location?.origin === ORIGIN) {
        checkSession();
      }
    });
  }
})(window);
