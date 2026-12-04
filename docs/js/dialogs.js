/**
 * OBD2 Studio — In-App Modal Dialogs & Toast Alerts
 */

let activeDialogCleanup = null;
let connAlertTimer = null;

function _hasOtherOpenModal() {
  return ["settingsModal", "connectionModal", "vehicleProfileModal", "moduleModal", "signalModal", "builderModal", "quickAddModal"]
    .some((id) => {
      const el = document.getElementById(id);
      return el && !el.classList.contains("hidden");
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
