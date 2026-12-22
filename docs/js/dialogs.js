/**
 * OBD2 Studio — In-App Modal Dialogs & Toast Alerts
 */

let activeDialogCleanup = null;
let connAlertTimer = null;

const MANAGED_MODAL_IDS = ["settingsModal", "connectionModal", "vehicleProfileModal", "moduleModal", "signalModal", "builderModal", "quickAddModal"];
const _modalFocusReturnMap = new Map();

function _hasOtherOpenModal() {
  return MANAGED_MODAL_IDS
    .some((id) => {
      const el = document.getElementById(id);
      return el && !el.classList.contains("hidden");
    });
}

function _getFocusableElements(container) {
  if (!container) return [];
  const selector = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(",");
  return Array.from(container.querySelectorAll(selector)).filter(
    (el) => el.offsetParent !== null || el.getClientRects().length > 0
  );
}

function _trapModalTab(ev, modalEl) {
  if (ev.key !== "Tab" || !modalEl || modalEl.classList.contains("hidden")) return;
  const focusables = _getFocusableElements(modalEl);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (ev.shiftKey && (document.activeElement === first || !modalEl.contains(document.activeElement))) {
    ev.preventDefault();
    last.focus();
  } else if (!ev.shiftKey && (document.activeElement === last || !modalEl.contains(document.activeElement))) {
    ev.preventDefault();
    first.focus();
  }
}

function setupModalFocusManagement() {
  if (typeof MutationObserver === "undefined") return;
  MANAGED_MODAL_IDS.forEach((id) => {
    const modal = document.getElementById(id);
    if (!modal || modal.dataset.a11yBound === "1") return;
    modal.dataset.a11yBound = "1";
    modal.addEventListener("keydown", (ev) => _trapModalTab(ev, modal));

    let wasHidden = modal.classList.contains("hidden");
    const obs = new MutationObserver(() => {
      const isHidden = modal.classList.contains("hidden");
      if (isHidden === wasHidden) return;
      wasHidden = isHidden;
      if (!isHidden) {
        if (document.activeElement && !modal.contains(document.activeElement)) {
          _modalFocusReturnMap.set(id, document.activeElement);
        }
        setTimeout(() => {
          if (modal.classList.contains("hidden")) return;
          const focusables = _getFocusableElements(modal);
          const skipInputFocus = modal.dataset.noAutofocusInput === "true";
          let target = null;
          if (skipInputFocus) {
            target =
              modal.querySelector('[role="tab"][aria-selected="true"]') ||
              focusables.find((el) => el.tagName === "BUTTON") ||
              focusables[0];
          } else {
            target = focusables.find((el) => el.tagName === "INPUT" || el.tagName === "SELECT") || focusables[0];
          }
          if (target && typeof target.focus === "function") {
            try { target.focus({ preventScroll: true }); } catch (_) {
              try { target.focus(); } catch (_) {}
            }
          }
        }, 15);
      } else {
        const opener = _modalFocusReturnMap.get(id);
        _modalFocusReturnMap.delete(id);
        if (opener && typeof opener.focus === "function" && document.contains(opener)) {
          try { opener.focus(); } catch (_) {}
        }
      }
    });
    obs.observe(modal, { attributes: true, attributeFilter: ["class"] });
  });
}

function _openAppDialog({
  mode = "alert",
  title = "Aviso",
  message = "",
  defaultValue = "",
  confirmLabel = "Aceptar",
  cancelLabel = "Cancelar",
  danger = false,
}) {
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
      } else if (ev.key === "Tab") {
        _trapModalTab(ev, modal);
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

function showConnAlert(msg, type = "info", opts = {}) {
  const el = document.getElementById("connAlert");
  if (!el) return;
  const stack = document.getElementById("toastStack");
  const styles = {
    error: "bg-red-950/95 border-red-500/60 text-red-200",
    success: "bg-emerald-950/95 border-emerald-500/60 text-emerald-200",
    info: "bg-sky-950/95 border-sky-500/60 text-sky-200",
  };
  const cls = `pointer-events-auto w-full max-w-2xl px-3.5 py-2.5 rounded-xl text-xs sm:text-sm border shadow-2xl backdrop-blur-md flex items-center justify-between gap-3 ${styles[type] || styles.info}`;

  // Preserve recent visible alert in toastStack so rapid notifications don't vanish silently
  const prevMsg = el.dataset.msg || "";
  if (stack && !el.classList.contains("hidden") && prevMsg && prevMsg !== msg) {
    const prevType = el.dataset.type || "info";
    const item = document.createElement("div");
    item.className = `pointer-events-auto w-full max-w-2xl px-3 py-2 rounded-xl text-xs border shadow-xl backdrop-blur-md flex items-center justify-between gap-2 opacity-90 ${styles[prevType] || styles.info}`;
    item.innerHTML = `<span class="leading-snug">${escapeHtml(prevMsg)}</span><button type="button" onclick="this.parentElement.remove()" class="min-w-[32px] min-h-[32px] rounded-lg flex items-center justify-center opacity-80 hover:opacity-100 shrink-0" aria-label="Cerrar notificación">✕</button>`;
    stack.prepend(item);
    while (stack.children.length > 2) {
      stack.lastElementChild?.remove();
    }
    if (prevType !== "error") {
      setTimeout(() => item.remove(), 4500);
    }
  }

  if (connAlertTimer) {
    clearTimeout(connAlertTimer);
    connAlertTimer = null;
  }
  el.dataset.msg = String(msg || "");
  el.dataset.type = type;
  el.classList.remove("hidden");
  el.className = cls;

  const actionHtml = opts.actionLabel && typeof opts.onAction === "function"
    ? `<button type="button" id="connAlertActionBtn" class="px-2.5 py-1 rounded-lg text-xs font-bold bg-white/15 hover:bg-white/25 text-white shrink-0">${escapeHtml(opts.actionLabel)}</button>`
    : "";
  el.innerHTML = `<span class="leading-snug flex-1">${escapeHtml(msg)}</span><div class="flex items-center gap-1.5 shrink-0">${actionHtml}<button type="button" onclick="this.closest('#connAlert').classList.add('hidden')" class="min-w-[36px] min-h-[36px] rounded-lg flex items-center justify-center opacity-80 hover:opacity-100 hover:bg-black/15 transition shrink-0" aria-label="Cerrar notificación"><svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button></div>`;

  if (actionHtml) {
    document.getElementById("connAlertActionBtn")?.addEventListener("click", opts.onAction);
  }
  if (type !== "error" && !opts.sticky) {
    connAlertTimer = setTimeout(() => {
      el.classList.add("hidden");
      connAlertTimer = null;
    }, 6000);
  }
}
