/**
 * OBD2 Studio — ECU Diagnostics (Topology, Discovery, Ident Sheet, UDS DTCs, Readiness/Mode 06 & DID Sweep)
 */

let lastDiscoveredEcus = [];
let editingModuleCode = null;
let editingModuleVehicleSlug = null;

const SCAN_MODE_LABELS = {
  powertrain_11bit: "Tren Motriz 11-bit",
  standard_can_11bit: "CAN 11-bit Ampliado",
  full_11bit_700_7ff: "Barrido 700..7FF",
  can_29bit: "CAN 29-bit",
  ms_can: "MS-CAN 11-bit 125k (STN)",
  sw_can: "SW-CAN GMLAN 33.3k (STN)",
  j1939: "SAE J1939 29-bit",
  kwp2000_legacy: "KWP2000 / ISO 9141-2 Legacy",
  j1850_legacy: "SAE J1850 PWM / VPW Legacy",
};

function _discoveryStatusLabel(status) {
  if (status === "verified") return "Verificado";
  if (status === "discovered") return "Detectado";
  return "Asumido";
}

function _safetyLabel(safety) {
  if (safety === "read_only") return "Solo lectura";
  if (safety === "koeo_required") return "Requiere KOEO";
  if (safety === "active_test") return "Prueba activa";
  return safety || "Solo lectura";
}

function renderModulesAndFunctions() {
  const modules = OBDCore.ProfileStore.getModules();
  const modGrid = document.getElementById("modulesTopologyGrid");
  if (modGrid) {
    if (!modules.length) {
      modGrid.innerHTML = `<div class="col-span-full text-xs text-slate-400 p-3 text-center">No hay módulos configurados para este vehículo.</div>`;
    } else {
      modGrid.innerHTML = modules.map((m) => {
        const st = m.discovery_status || "assumed";
        const stCls = st === "verified"
          ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
          : st === "discovered"
            ? "bg-sky-500/20 text-sky-300 border-sky-500/40"
            : "bg-amber-500/20 text-amber-300 border-amber-500/40";
        return `
          <div class="bg-slate-950/80 border border-slate-800 rounded-xl p-2.5 flex flex-col justify-between gap-2 min-w-0">
            <div class="min-w-0 space-y-1.5">
              <div class="flex items-start justify-between gap-1.5">
                <div class="min-w-0 flex flex-wrap items-center gap-1.5">
                  <span class="chip-meta bg-sky-500/15 border border-sky-500/30 text-sky-300 font-mono font-bold">${escapeHtml(m.code)}</span>
                  <h3 class="text-xs font-bold text-white leading-tight break-words min-w-0">${escapeHtml(m.name)}</h3>
                </div>
                <span class="chip-meta shrink-0 font-bold border ${stCls}">${escapeHtml(_discoveryStatusLabel(st))}</span>
              </div>
              <div class="flex flex-wrap gap-1 font-mono text-slate-400">
                <span class="chip-meta bg-slate-900 border border-slate-800">Proto: <strong class="text-slate-200 ml-1">${escapeHtml(m.protocol || "obd2_j1979")}</strong></span>
                <span class="chip-meta bg-slate-900 border border-slate-800 text-sky-300 font-bold">${escapeHtml(m.bus_protocol || "ATSP6")}</span>
                <span class="chip-meta bg-slate-900 border border-slate-800 text-slate-200">${escapeHtml(m.tx_id || "7DF")}→${escapeHtml(m.rx_id || "*")}</span>
                <span class="chip-meta bg-slate-900 border border-slate-800">Ses: <strong class="text-slate-200 ml-0.5">${escapeHtml(m.session_cmd || "--")}</strong></span>
                <span class="chip-meta bg-slate-900 border border-slate-800 text-slate-300">${escapeHtml(m.can_baud || 500)}k</span>
              </div>
              ${m.notes ? `<p class="text-[10px] text-slate-400 leading-snug line-clamp-2">${escapeHtml(m.notes)}</p>` : ""}
            </div>
            <div class="flex flex-wrap items-center gap-1 pt-1.5 border-t border-slate-800/80">
              <button onclick="readModuleIdentSheet('${escapeHtml(m.code)}')" title="Ficha ECU (F180–F19E)" class="btn-icon-sm bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30">🪪 Ficha ECU</button>
              <button onclick="readModuleDtcsDetailed('${escapeHtml(m.code)}')" title="DTCs UDS (19 02/04/06)" class="btn-icon-sm bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/30">🚨 DTCs</button>
              <button onclick="clearModuleDtcs('${escapeHtml(m.code)}')" title="Borrar DTCs (14)" class="btn-icon-sm bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/30">🧹 Borrar</button>
              <button onclick="selectModuleForDidSweep('${escapeHtml(m.code)}')" title="Barrer DIDs" class="btn-icon-sm bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-300 border border-indigo-500/30">🔎 DIDs</button>
              <button onclick="switchToModule('${escapeHtml(m.code)}')" title="Activar Bus" class="btn-icon-sm bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700">🔀 Bus</button>
              <button type="button" onclick="openModuleModal('${escapeHtml(m.code)}')" aria-label="Editar módulo ${escapeHtml(m.code)}" title="Editar módulo ${escapeHtml(m.code)}" class="btn-icon-sm bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700">✏️</button>
              <button type="button" onclick="deleteModuleProfile('${escapeHtml(m.code)}')" aria-label="Eliminar módulo ${escapeHtml(m.code)}" title="Eliminar módulo ${escapeHtml(m.code)}" class="btn-icon-sm bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30">🗑️</button>
            </div>
          </div>`;
      }).join("");
    }
  }

  const funcs = OBDCore.ProfileStore.getFunctions();
  const fnGrid = document.getElementById("vehicleFunctionsGrid");
  if (fnGrid) {
    if (!funcs.length) {
      fnGrid.innerHTML = `<div class="col-span-full text-xs text-slate-400 p-3 text-center">No hay funciones definidas para este vehículo.</div>`;
    } else {
      fnGrid.innerHTML = funcs.map((f) => {
        const safety = f.safety_level || "read_only";
        const safetyCls = safety === "read_only"
          ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
          : "bg-amber-500/15 text-amber-300 border-amber-500/30";
        const typeLabel = f.function_type === "live_preset" ? "Preset en vivo" : f.function_type || "Función";
        const isLive = f.function_type === "live_preset";
        return `
          <div class="bg-slate-950/80 border border-slate-800 rounded-xl p-2.5 flex flex-col justify-between gap-2 min-w-0">
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center justify-between gap-1">
                <span class="chip-meta font-mono font-bold bg-slate-800 text-sky-300">${escapeHtml(f.module_code || "ECM")} • ${escapeHtml(typeLabel)}</span>
                <span class="chip-meta font-bold border ${safetyCls}">${escapeHtml(_safetyLabel(safety))}</span>
              </div>
              <h3 class="text-xs font-bold text-white leading-snug break-words">${escapeHtml(f.name)}</h3>
              ${f.description ? `<p class="text-[10px] text-slate-400 leading-snug line-clamp-2">${escapeHtml(f.description)}</p>` : ""}
              <div class="text-[10px] font-mono text-slate-500 truncate">
                ${isLive ? `Señales (${(f.watch_ids || []).length}): ${escapeHtml((f.watch_ids || []).join(", "))}` : `Comandos: ${escapeHtml((f.commands || []).join(", "))}`}
              </div>
            </div>
            <button onclick="executeVehicleFunction('${escapeHtml(f.code)}')" class="w-full min-h-[32px] py-1.5 rounded-lg text-[11px] font-bold transition ${isLive ? "bg-emerald-500 hover:bg-emerald-400 text-slate-950" : "bg-sky-500 hover:bg-sky-400 text-slate-950"}">
              ${isLive ? "📊 Aplicar preset al Monitor" : "▶ Ejecutar función"}
            </button>
          </div>`;
      }).join("");
    }
  }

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
  const udsSel = document.getElementById("udsCtrlModuleSelect");
  if (udsSel) {
    const prev = udsSel.value;
    udsSel.innerHTML = modules.length
      ? modules.map((m) => `<option value="${escapeHtml(m.code)}">${escapeHtml(m.code)} (${escapeHtml(m.tx_id)}→${escapeHtml(m.rx_id || "*")})</option>`).join("")
      : `<option value="ECM">ECM (7E0→7E8)</option>`;
    if (prev && modules.some((m) => m.code === prev)) udsSel.value = prev;
  }
}

async function runEcuDiscovery() {
  if (!activeTransport || !activeTransport.discoverEcus) {
    return showConnAlert("Conecte un adaptador (Bluetooth, Serial, Wi-Fi o Demo) para escanear módulos.", "error");
  }
  const scanSelect = document.getElementById("ecuScanModeSelect");
  const scanMode = scanSelect?.value || "powertrain_11bit";
  const modeLabel = SCAN_MODE_LABELS[scanMode] || scanMode;
  const btn = document.getElementById("btnDiscoverEcus");
  if (btn) { btn.disabled = true; btn.innerText = `⏳ Escaneando (${modeLabel})...`; }
  const span = typeof OBDAppLogger !== "undefined" ? OBDAppLogger.span("ecu_scanner", "ecu_discovery", `ECU discovery (${scanMode})`, { scanMode }) : null;
  try {
    const res = await activeTransport.discoverEcus(scanMode, null, 400);
    if (typeof updateClientRawCount === "function") updateClientRawCount();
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
          <div class="p-2.5 rounded-xl bg-slate-900 border border-slate-800 space-y-1.5 text-xs min-w-0">
            <div class="flex flex-wrap items-center justify-between gap-1.5">
              <div class="flex flex-wrap items-center gap-1 min-w-0">
                <span class="chip-meta font-mono font-bold bg-sky-500/15 border border-sky-500/30 text-sky-300">${escapeHtml(e.suggested_code || "ECU")}</span>
                <span class="chip-meta font-mono bg-slate-950 border border-slate-800 text-slate-200">${escapeHtml(e.tx_id)}→${escapeHtml(e.rx_id)}</span>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <span class="chip-meta font-mono bg-slate-800 text-sky-300 border border-slate-700">${escapeHtml(e.bus_protocol || "ATSP6")}</span>
                <span class="chip-meta font-bold ${e.supports_uds ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30" : "bg-slate-800 text-slate-300 border border-slate-700"}">
                  ${protoBadge}
                </span>
              </div>
            </div>
            <div class="text-[10px] font-mono text-slate-400 space-y-0.5 leading-snug">
              <div class="truncate">Sistema: <span class="text-slate-200">${escapeHtml(e.system_name || e.name || "--")}</span></div>
              <div class="flex flex-wrap gap-x-3 gap-y-0.5">
                <span class="truncate">VIN: <span class="text-slate-200">${escapeHtml(e.vin || "--")}</span></span>
                <span class="truncate">OEM: <span class="text-slate-200">${escapeHtml(e.part_number || "--")}</span></span>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-1 pt-1.5 border-t border-slate-800/80">
              <button onclick="switchDiscoveredModule(${idx})" class="btn-icon-sm bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700">
                🔀 Bus
              </button>
              <button onclick="identifyDiscoveredModule(${idx})" class="btn-icon-sm bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30">
                🪪 Identificar
              </button>
              <button onclick="saveDiscoveredModule(${idx})" class="btn-icon-sm bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30">
                💾 Guardar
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
    span?.end(`ECU discovery finished (${ecus.length} found)`, {
      scanMode,
      bus_protocol: res?.bus_protocol || null,
      ecus_count: ecus.length,
      vin: res?.vin || null,
    });
    showConnAlert(`Detección finalizada (${modeLabel}): ${ecus.length} módulo(s) encontrados.`, "success");
  } catch (err) {
    span?.fail(err, { scanMode });
    throw err;
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "📡 Escanear Módulos (Detección)"; }
  }
}

function _resolveBusBaudKbps(busProtocol) {
  const norm = OBDCore.normalizeBusProtocol ? OBDCore.normalizeBusProtocol(busProtocol) : String(busProtocol || "ATSP6").toUpperCase();
  const baud = OBDCore.BUS_PROTOCOLS?.[norm]?.baud_kbps;
  return baud !== null && baud !== undefined ? Math.round(Number(baud)) : 500;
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
    can_baud: _resolveBusBaudKbps(bp),
    discovery_status: "discovered",
  };
}

async function switchDiscoveredModule(idx) {
  const ecu = lastDiscoveredEcus[idx];
  if (!ecu || !activeTransport?.switchModule) return;
  const mod = _discoveredToModuleDef(ecu);
  const res = await activeTransport.switchModule(mod);
  if (typeof updateClientRawCount === "function") updateClientRawCount();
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
  if (typeof updateClientRawCount === "function") updateClientRawCount();
  renderFunctionExecutionResult(`Identificación de ${mod.code} (${mod.bus_protocol})`, `${mod.tx_id} → ${mod.rx_id}`, res);
}

async function saveDiscoveredModule(idx) {
  const ecu = lastDiscoveredEcus[idx];
  if (!ecu) return;
  const defaultCode = ecu.suggested_code || (ecu.tx_id === "7E0" ? "ECM" : ecu.tx_id === "7E1" ? "TCM" : `ECU_${ecu.tx_id}`);
  const code = await showAppPrompt("Código del módulo (ej: ECM, TCM, ABS):", defaultCode, {
    title: "Guardar módulo detectado",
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
    : _resolveBusBaudKbps(busProtocol);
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
  if (typeof updateClientRawCount === "function") updateClientRawCount();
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
  if (typeof updateClientRawCount === "function") updateClientRawCount();
  renderFunctionExecutionResult(`Identificación de ${moduleCode}`, `${mod?.tx_id || "7DF"} → ${mod?.rx_id || "*"}`, res);
}

async function readModuleDtcs(moduleCode) {
  return readModuleDtcsDetailed(moduleCode);
}

async function readModuleIdentSheet(moduleCode) {
  if (!activeTransport || !activeTransport.readEcuIdentSheet) {
    return showConnAlert("Conecte un adaptador (Bluetooth, Serial, Wi-Fi o Demo) primero.", "error");
  }
  if (activeTab !== "diagnostics" || activeSubTabs.diagnostics !== "modules") {
    switchMainTab("diagnostics");
    switchSubTab("diagnostics", "modules");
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

  const span = typeof OBDAppLogger !== "undefined" ? OBDAppLogger.span("ecu_scanner", "ident_sheet", `Read ECU ident sheet (${moduleCode})`, { moduleCode }) : null;
  try {
    const res = await activeTransport.readEcuIdentSheet(mod, {
      vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
    });
    if (typeof updateClientRawCount === "function") updateClientRawCount();
    if (!res || !res.ok) {
      span?.fail(res?.error || "Failed reading ECU ident sheet", { moduleCode });
      if (contentEl) contentEl.innerHTML = `<div class="text-xs text-red-300 p-2.5 rounded-xl bg-red-950/30 border border-red-500/30">${escapeHtml(res?.error || "No se pudo leer la ficha ECU.")}</div>`;
      return;
    }

    const dids = res.dids || [];
    span?.end(`Ident sheet ${moduleCode}: ${res.supported_count || 0}/${dids.length}`, {
      moduleCode,
      supported_count: res.supported_count || 0,
      total: dids.length,
    });
    if (subEl) {
      subEl.innerText = `${mod?.tx_id || "7DF"} → ${mod?.rx_id || "*"} • Soportados: ${res.supported_count || 0}/${dids.length}`;
    }
    if (contentEl) {
      contentEl.innerHTML = `
      <div class="overflow-x-auto rounded-xl border border-slate-800">
        <table class="w-full text-left text-[11px]">
          <thead class="bg-slate-900 text-slate-400 font-mono text-[10px]">
            <tr>
              <th class="py-1.5 px-2">DID</th>
              <th class="py-1.5 px-2">Descripción ISO 14229</th>
              <th class="py-1.5 px-2">Valor decodificado</th>
              <th class="py-1.5 px-2">Bytes Hex</th>
              <th class="py-1.5 px-2">Estado</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-800/80 bg-slate-950/70">
            ${dids.map((d) => `
              <tr class="hover:bg-slate-900/50">
                <td class="py-1.5 px-2 font-mono font-bold text-sky-300 whitespace-nowrap">${escapeHtml(d.did)}</td>
                <td class="py-1.5 px-2 text-slate-300">${escapeHtml(d.label)}</td>
                <td class="py-1.5 px-2 font-mono font-semibold ${d.ok ? "text-emerald-300" : "text-slate-500"}">${d.ok ? escapeHtml(d.value ?? "--") : "--"}</td>
                <td class="py-1.5 px-2 font-mono text-[10px] text-slate-400">${d.ok ? escapeHtml(d.raw_hex || "--") : ""}</td>
                <td class="py-1.5 px-2">
                  ${d.ok
                    ? `<span class="chip-meta bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-bold">OK</span>`
                    : `<span class="chip-meta bg-amber-500/15 text-amber-300 border border-amber-500/30 font-mono">${escapeHtml(d.nrc ? `NRC 0x${d.nrc.nrc}` : (d.error || "N/D"))}</span>`}
                </td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>`;
    }
    panel?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (err) {
    span?.fail(err, { moduleCode });
    throw err;
  }
}

function _renderSnapshotHtml(snap) {
  if (!snap) return "";
  if (!snap.ok) {
    return `<div class="text-[11px] text-slate-400 font-mono">Instantánea (19 04): ${escapeHtml(snap.nrc ? `NRC 0x${snap.nrc.nrc} (${snap.nrc.description})` : (snap.error || "No disponible"))}</div>`;
  }
  const recs = snap.records || [];
  if (!recs.length) {
    return `<div class="text-[11px] text-slate-400 font-mono">Instantánea (19 04): Sin registros almacenados.</div>`;
  }
  return recs.map((r) => `
    <div class="p-2 rounded-lg bg-slate-900/90 border border-slate-700/80 space-y-1">
      <div class="text-[10px] font-mono font-bold text-sky-300">Instantánea registro 0x${escapeHtml(r.record_number)} (${(r.items || []).length} DIDs)</div>
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1">
        ${(r.items || []).map((it) => `
          <div class="px-2 py-1 rounded bg-slate-950 border border-slate-800 text-[10px] flex justify-between gap-2">
            <span class="text-slate-300 truncate"><code class="text-sky-400">${escapeHtml(it.did)}</code> ${escapeHtml(it.label)}</span>
            <span class="font-mono font-bold text-emerald-300 whitespace-nowrap">${escapeHtml(it.value ?? "--")} ${escapeHtml(it.unit || "")}</span>
          </div>`).join("")}
      </div>
    </div>`).join("");
}

function _renderExtendedDataHtml(ext) {
  if (!ext) return "";
  if (!ext.ok) {
    return `<div class="text-[10px] text-slate-400 font-mono">Datos extendidos (19 06): ${escapeHtml(ext.nrc ? `NRC 0x${ext.nrc.nrc} (${ext.nrc.description})` : (ext.error || "No disponible"))}</div>`;
  }
  const recs = ext.records || [];
  if (!recs.length) {
    return `<div class="text-[10px] text-slate-400 font-mono">Datos extendidos (19 06): Sin registros adicionales.</div>`;
  }
  return `
    <div class="p-2 rounded-lg bg-slate-900/90 border border-slate-700/80 space-y-1">
      <div class="text-[10px] font-mono font-bold text-purple-300">Datos extendidos (19 06)</div>
      <div class="flex flex-wrap gap-1 font-mono">
        ${recs.map((r) => `<span class="chip-meta bg-slate-950 border border-slate-800 text-slate-200">Reg 0x${escapeHtml(r.record_number)}: <strong class="text-purple-300 ml-0.5">${escapeHtml(r.data_hex || "--")}</strong>${r.uint_be !== null && r.uint_be !== undefined ? ` (${escapeHtml(r.uint_be)})` : ""}</span>`).join("")}
      </div>
    </div>`;
}

async function readModuleDtcsDetailed(moduleCode) {
  if (!activeTransport || !activeTransport.readModuleDtcsDetailed) {
    return showConnAlert("Conecte un adaptador primero.", "error");
  }
  if (activeTab !== "diagnostics" || activeSubTabs.diagnostics !== "modules") {
    switchMainTab("diagnostics");
    switchSubTab("diagnostics", "modules");
  }
  const mod = OBDCore.ProfileStore.getModule(moduleCode);
  const panel = document.getElementById("functionExecPanel");
  const titleEl = document.getElementById("functionExecTitle");
  const subEl = document.getElementById("functionExecSubtitle");
  const contentEl = document.getElementById("functionExecContent");
  panel?.classList.remove("hidden");
  if (titleEl) titleEl.innerText = `DTCs UDS (19 02 / 19 04 / 19 06) • ${moduleCode}`;
  if (subEl) subEl.innerText = `${mod?.tx_id || "7DF"} → ${mod?.rx_id || "*"} • Consultando memoria de fallas...`;
  if (contentEl) contentEl.innerHTML = `<div class="text-xs text-sky-300 p-3">Leyendo DTCs, instantánea y datos extendidos...</div>`;

  const span = typeof OBDAppLogger !== "undefined" ? OBDAppLogger.span("ecu_scanner", "module_dtcs", `Read UDS DTCs (${moduleCode})`, { moduleCode }) : null;
  try {
    const res = await activeTransport.readModuleDtcsDetailed(mod, {
      includeDetails: true,
      vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
      signals: OBDCore.ProfileStore.getSignals(),
    });
    if (typeof updateClientRawCount === "function") updateClientRawCount();

    if (!res || !res.ok) {
      span?.fail(res?.error || "Failed reading module DTCs", { moduleCode, nrc: res?.nrc || null });
      if (contentEl) contentEl.innerHTML = `<div class="text-xs text-red-300 p-3 rounded-xl bg-red-950/30 border border-red-500/30">${escapeHtml(res?.error || "Error leyendo DTCs del módulo.")}</div>`;
      return;
    }

    const dtcs = res.dtcs || [];
    span?.end(`Module ${moduleCode} DTCs: ${dtcs.length}`, {
      moduleCode,
      dtcs_count: dtcs.length,
      availability_mask: res.availability_mask || null,
    });
    if (subEl) {
    subEl.innerText = `${mod?.tx_id || "7DF"} → ${mod?.rx_id || "*"} • ${dtcs.length} falla(s)${res.availability_mask ? ` • Máscara 0x${res.availability_mask}` : ""}`;
  }
  if (contentEl) {
    if (!dtcs.length) {
      contentEl.innerHTML = `<div class="px-2.5 py-2 rounded-xl bg-emerald-950/30 border border-emerald-500/30 text-xs text-emerald-300">✅ Módulo ${escapeHtml(moduleCode)} sin DTCs registrados.</div>`;
    } else {
      contentEl.innerHTML = dtcs.map((dt) => {
        const flags = Object.entries(dt.status_flags || {}).filter(([, v]) => v).map(([k]) => k).join(", ");
        return `
          <div class="p-2.5 rounded-xl bg-red-950/20 border border-red-500/30 space-y-1.5 text-xs">
            <div class="flex flex-wrap items-center justify-between gap-1.5">
              <span class="font-mono font-black text-xs sm:text-sm text-red-300">${escapeHtml(dt.full_code || dt.code)}</span>
              ${dt.status_hex ? `<span class="chip-meta font-mono bg-slate-950/60 border border-slate-800 text-slate-400">Estado 0x${escapeHtml(dt.status_hex)}${flags ? ` (${escapeHtml(flags)})` : ""}</span>` : `<span class="chip-meta font-mono bg-slate-950/60 border border-slate-800 text-slate-400">Modo ${escapeHtml(dt.mode_cmd || "03")}</span>`}
            </div>
            <div class="text-[11px] text-slate-200 leading-snug">${escapeHtml(dt.description || "")}</div>
            ${_renderSnapshotHtml(dt.snapshot)}
            ${_renderExtendedDataHtml(dt.extended_data)}
          </div>`;
      }).join("");
    }
  }
  panel?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (err) {
    span?.fail(err, { moduleCode });
    throw err;
  }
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
  if (typeof updateClientRawCount === "function") updateClientRawCount();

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
    if (typeof updateClientRawCount === "function") updateClientRawCount();
  }

  if (res && res.ok) {
    if (typeof OBDAppLogger !== "undefined") {
      OBDAppLogger.info("ecu_scanner", "clear_module_dtcs", `Cleared DTCs on ${moduleCode}`, { moduleCode, rpm: res.rpm ?? null });
    }
    showConnAlert(res.message || `DTCs borrados en ${moduleCode}.`, "success");
    await readModuleDtcsDetailed(moduleCode);
  } else {
    if (typeof OBDAppLogger !== "undefined") {
      OBDAppLogger.warn("ecu_scanner", "clear_module_dtcs_failed", res?.error || `Failed clearing DTCs on ${moduleCode}`, { moduleCode, nrc: res?.nrc || null });
    }
    showConnAlert(res?.error || `No se pudieron borrar los DTCs de ${moduleCode}.`, "error");
  }
}

function selectModuleForDidSweep(moduleCode) {
  const sel = document.getElementById("didSweepModuleSelect");
  if (sel) sel.value = moduleCode;
  if (typeof switchMainTab === "function") switchMainTab("diagnostics");
  if (typeof switchSubTab === "function") switchSubTab("diagnostics", "dids");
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
      description: `DID ${did} capturado en barrido de solo lectura (${moduleCode}). Muestra: ${h.ascii_preview || h.payload_hex || "--"}`,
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
    return showConnAlert("Conecte un adaptador (Bluetooth, Serial, Wi-Fi o Demo) para barrer DIDs.", "error");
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
    outEl.innerHTML = `<div class="text-xs text-indigo-300 py-3">Ejecutando barrido de solo lectura <code>22 ${escapeHtml(startDid)}..${escapeHtml(endDid)}</code> en ${escapeHtml(modCode)}...</div>`;
  }

  const span = typeof OBDAppLogger !== "undefined"
    ? OBDAppLogger.span("ecu_scanner", "did_sweep", `UDS DID sweep ${startDid}..${endDid} (${modCode})`, { moduleCode: modCode, startDid, endDid, sessionCmd })
    : null;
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
    if (typeof updateClientRawCount === "function") updateClientRawCount();

    if (!res || !res.ok) {
      span?.fail(res?.error || "DID sweep failed", { moduleCode: modCode });
      if (outEl) outEl.innerHTML = `<div class="text-xs text-red-300 text-left">${escapeHtml(res?.error || "Error ejecutando barrido DIDs.")}</div>`;
      return;
    }

    span?.end(`DID sweep ${modCode}: ${(res.hits || []).length} hits`, {
      moduleCode: modCode,
      hits_count: (res.hits || []).length,
      nrc_count: res.nrc_count ?? (res.nrc_responses || []).length,
    });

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
      ? `<span class="chip-meta bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">Catálogo: +${(savedSummary.inserted || []).length} nuevas, ${(savedSummary.updated || []).length} act., ${(savedSummary.skipped_verified || []).length} protegidas</span>`
      : "";

    const hitsTable = hits.length
      ? `<div class="overflow-x-auto rounded-xl border border-slate-800 text-left">
          <table class="w-full text-[11px]">
            <thead class="bg-slate-900 text-slate-400 font-mono text-[10px]">
              <tr>
                <th class="py-1.5 px-2">DID</th>
                <th class="py-1.5 px-2">Etiqueta / Nota</th>
                <th class="py-1.5 px-2">Bytes</th>
                <th class="py-1.5 px-2">Datos Hex (62)</th>
                <th class="py-1.5 px-2">Vista previa ASCII</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-800/80 bg-slate-950/70">
              ${hits.map((h) => `
                <tr class="hover:bg-slate-900/50">
                  <td class="py-1.5 px-2 font-mono font-bold text-indigo-300 whitespace-nowrap">${escapeHtml(h.did)}</td>
                  <td class="py-1.5 px-2 text-slate-300">${escapeHtml(h.known_label || "DID propietario")}</td>
                  <td class="py-1.5 px-2 font-mono text-slate-400">${escapeHtml(h.byte_length)}</td>
                  <td class="py-1.5 px-2 font-mono text-emerald-300">${escapeHtml(h.payload_hex)}</td>
                  <td class="py-1.5 px-2 font-mono text-slate-200">${escapeHtml(h.ascii_preview || "--")}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>`
      : `<div class="text-xs text-slate-400 py-2">No se detectaron respuestas positivas <code>62</code> en el rango ${escapeHtml(res.start_did)}..${escapeHtml(res.end_did)}.</div>`;

    const nrcSummaryHtml = nrcCount
      ? `<details class="text-left bg-slate-900/60 border border-slate-800 rounded-xl p-2">
          <summary class="cursor-pointer text-[11px] font-mono text-amber-300 font-semibold">Respuestas NRC 7F 22 (${nrcCount}) — clic para ver detalle</summary>
          <div class="mt-1.5 flex flex-wrap gap-1 font-mono">
            ${(res.nrc_responses || []).slice(0, 64).map((n) => `<span class="chip-meta bg-slate-950 border border-slate-800 text-slate-300">${escapeHtml(n.did)}: <strong class="text-amber-300 ml-0.5">0x${escapeHtml(n.nrc)}</strong></span>`).join("")}
          </div>
        </details>`
      : "";

    if (outEl) {
      outEl.innerHTML = `
        <div class="space-y-2 text-left">
          <div class="flex flex-wrap items-center gap-1.5 font-mono">
            <span class="chip-meta bg-slate-900 border border-slate-700 text-slate-200">Rango: ${escapeHtml(res.start_did)}..${escapeHtml(res.end_did)}${res.truncated ? " (máx. 256)" : ""}</span>
            <span class="chip-meta bg-slate-900 border border-slate-700 text-slate-300">Sondeados: ${escapeHtml(res.scanned_count)}</span>
            <span class="chip-meta bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 font-bold">Respuestas 62: ${hits.length}</span>
            <span class="chip-meta bg-amber-500/15 border border-amber-500/30 text-amber-300">NRCs: ${nrcCount}</span>
            <span class="chip-meta bg-slate-800 text-slate-400">Sin datos: ${escapeHtml(res.no_data_count || 0)}</span>
            ${savedHtml}
          </div>
          ${hitsTable}
          ${nrcSummaryHtml}
        </div>`;
    }
    showConnAlert(`Barrido DIDs completado en ${modCode}: ${hits.length} DID(s) positivos.`, "success");
  } catch (err) {
    span?.fail(err, { moduleCode: modCode });
    throw err;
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
      switchMainTab("monitor");
      showConnAlert(`Preset '${fn.name}' aplicado al Monitor en Vivo.`, "success");
    }
    return;
  }

  if (!activeTransport || !activeTransport.execScannerCommand) {
    return showConnAlert("Conecte un adaptador primero.", "error");
  }
  if (fn.safety_level && fn.safety_level !== "read_only") {
    const ok = await showAppConfirm(
      `Esta función requiere precondición (${_safetyLabel(fn.safety_level)}): ${fn.description}\n\n¿Desea continuar?`,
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
  if (typeof updateClientRawCount === "function") updateClientRawCount();
  renderFunctionExecutionResult(fn.name, `Módulo ${fn.module_code} • ${fn.code}`, res);
}

function resetLiveWatchPreset() {
  activeLivePresetName = null;
  document.getElementById("activePresetBanner")?.classList.add("hidden");
  applyActiveVehicleToUI();
}

function renderFunctionExecutionResult(title, subtitle, res) {
  if (activeTab !== "diagnostics" || activeSubTabs.diagnostics !== "modules") {
    switchMainTab("diagnostics");
    switchSubTab("diagnostics", "modules");
  }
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
        return `<div class="px-2 py-1 rounded-lg bg-emerald-950/40 border border-emerald-500/30 text-[11px] flex justify-between gap-2">
          <span class="text-slate-200 font-semibold truncate">${escapeHtml(d.name)}</span>
          <span class="font-mono font-bold text-emerald-300 whitespace-nowrap">${escapeHtml(d.value)} ${escapeHtml(d.unit)}</span>
        </div>`;
      }
      if (d.type === "uds_dtcs" && d.data) {
        const dtcs = d.data.dtcs || [];
        if (!dtcs.length) {
          return `<div class="px-2 py-1 rounded-lg bg-emerald-950/30 border border-emerald-500/30 text-[11px] text-emerald-300">Sin DTCs UDS registrados (Máscara: ${escapeHtml(d.data.availability_mask || "--")}).</div>`;
        }
        return dtcs.map((dt) => {
          const flags = Object.entries(dt.status_flags || {}).filter(([, v]) => v).map(([k]) => k).join(", ");
          return `<div class="p-2 rounded-lg bg-red-950/30 border border-red-500/30 text-[11px] space-y-0.5">
            <div class="flex flex-wrap items-center justify-between gap-1">
              <span class="font-mono font-black text-red-300">${escapeHtml(dt.full_code || dt.code)}</span>
              <span class="chip-meta font-mono bg-slate-950/60 border border-slate-800 text-slate-400">Estado 0x${escapeHtml(dt.status_hex)} (${escapeHtml(flags)})</span>
            </div>
            <div class="text-slate-200 leading-snug">${escapeHtml(dt.description)}</div>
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
        return `<div class="px-2 py-1 rounded-lg bg-emerald-950/30 border border-emerald-500/30 text-[11px] text-emerald-300">${escapeHtml(d.data.message || "Memoria UDS borrada (54).")}</div>`;
      }
      if (d.type === "im_readiness" && d.data?.ok) {
        const sc = d.data.since_clear;
        const ignLabel = d.data.ignition_type === "compression" ? "Diésel (Compresión)" : "Gasolina (Chispa)";
        const mons = [...(sc?.continuous || []), ...(sc?.non_continuous || [])];
        return `<div class="p-2 rounded-lg bg-slate-900 border border-slate-700 text-[11px] space-y-1">
          <div class="flex flex-wrap items-center justify-between gap-1.5">
            <span class="font-bold text-sky-300">Readiness ${escapeHtml(d.pid || "0101")} • ${escapeHtml(ignLabel)}</span>
            <span class="font-mono text-[10px] text-slate-300">MIL: ${d.data.mil_on ? "ENCENDIDO" : "APAGADO"} • DTCs: ${d.data.dtc_count} • ${sc?.ready_count || 0}/${sc?.supported_count || 0} listos</span>
          </div>
          <div class="flex flex-wrap gap-1">
            ${mons.map((m) => {
              const cls = m.status === "ready" ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" : m.status === "not_ready" ? "bg-amber-500/15 text-amber-300 border-amber-500/30" : "bg-slate-800 text-slate-500 border-slate-700";
              const stTxt = m.status === "ready" ? "Completado" : m.status === "not_ready" ? "Pendiente" : "N/D";
              return `<span class="chip-meta border font-mono ${cls}">${escapeHtml(m.label)}: ${stTxt}</span>`;
            }).join("")}
          </div>
        </div>`;
      }
      if (d.type === "mode06" && d.data?.ok) {
        const mids = d.data.supported_mids || [];
        const rows = d.data.results || [];
        if (mids.length && !rows.length) {
          return `<div class="px-2 py-1 rounded-lg bg-sky-950/30 border border-sky-500/30 text-[11px] font-mono text-sky-300">MIDs Modo 06 soportados: ${escapeHtml(mids.join(", "))}</div>`;
        }
        return rows.map((mr) => `
          <div class="px-2 py-1 rounded-lg bg-slate-900 border ${mr.passed ? "border-emerald-500/30" : "border-red-500/40"} text-[11px] flex flex-wrap items-center justify-between gap-1.5 font-mono">
            <span class="text-slate-200">MID ${escapeHtml(mr.mid)} TID ${escapeHtml(mr.tid)} <span class="text-slate-400">(${escapeHtml(mr.tid_label || "")})</span></span>
            <span class="${mr.passed ? "text-emerald-300" : "text-red-300"} font-bold">${escapeHtml(mr.value)} ${escapeHtml(mr.unit)} [${escapeHtml(mr.min)}..${escapeHtml(mr.max)}] ${mr.passed ? "OK" : "FALLA"}</span>
          </div>`).join("");
      }
      if (d.type === "mode09_cvn" && d.data?.ok) {
        return `<div class="px-2 py-1 rounded-lg bg-emerald-950/40 border border-emerald-500/30 text-[11px] flex justify-between gap-2">
          <span class="text-slate-200 font-semibold">CVN (Calibración 0906)</span>
          <span class="font-mono font-bold text-emerald-300">${escapeHtml((d.data.cvns || []).join(", ") || "--")}</span>
        </div>`;
      }
      if (d.type === "mode09_ipt" && d.data?.ok) {
        const cnts = d.data.counters || [];
        return `<div class="p-2 rounded-lg bg-slate-900 border border-slate-700 text-[11px] space-y-1">
          <div class="font-bold text-sky-300">Contadores IPT (0908)</div>
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-1 font-mono text-[10px]">
            ${cnts.map((c) => `<div class="px-1.5 py-1 rounded bg-slate-950 border border-slate-800 flex justify-between gap-1"><span class="text-slate-400 truncate">${escapeHtml(c.code)}</span><span class="text-white font-bold">${escapeHtml(c.value)}</span></div>`).join("")}
          </div>
        </div>`;
      }
      return "";
    }).join("");

    const nrcHtml = (r.frames || []).filter((f) => f.is_negative && f.nrc).map((f) => `
      <div class="px-2 py-1 rounded-lg bg-amber-950/40 border border-amber-500/30 text-[11px] text-amber-200">
        NRC 0x${escapeHtml(f.nrc.nrc)} (SID ${escapeHtml(f.nrc.request_sid)}): ${escapeHtml(f.nrc.description)}
      </div>
    `).join("");

    return `
      <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-1.5">
        <div class="flex items-center justify-between text-[11px] font-mono">
          <span class="text-sky-300 font-bold">&gt;&gt; ${escapeHtml(r.cmd)}</span>
          <span class="chip-meta bg-slate-900 border border-slate-800 text-slate-400">${(r.frames || []).length} trama(s)</span>
        </div>
        <pre class="text-[10px] font-mono text-slate-300 bg-slate-900 p-1.5 rounded-lg overflow-x-auto leading-snug">${escapeHtml(r.raw || "(sin respuesta)")}</pre>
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
    return showConnAlert("Conecte un adaptador (Bluetooth, Serial, Wi-Fi o Demo) para consultar Readiness.", "error");
  }
  const btn = document.getElementById("btnRunReadiness");
  if (btn) {
    btn.disabled = true;
    btn.innerText = "⏳ Consultando 0101 / 0141 / Modo 06 / 09...";
  }
  if (bodyEl) {
    bodyEl.innerHTML = `<div class="text-xs text-sky-300 p-4 text-center">Ejecutando secuencia SAE J1979 (Readiness, historial, Modo 06 y Modo 09 CVN/IPT)...</div>`;
  }
  const span = typeof OBDAppLogger !== "undefined" ? OBDAppLogger.span("ecu_scanner", "readiness_scan", "Running Readiness & Mode 06/09 scan") : null;
  try {
    const res = await activeTransport.readReadiness({
      vehicleSlug: OBDCore.ProfileStore.getActiveVehicleSlug(),
      signals: OBDCore.ProfileStore.getSignals(),
    });
    if (typeof updateClientRawCount === "function") updateClientRawCount();
    if (!res || !res.ok) {
      span?.fail(res?.error || "Readiness scan failed");
      if (bodyEl) {
        bodyEl.innerHTML = `<div class="text-xs text-red-300 bg-red-950/40 border border-red-500/30 rounded-xl p-4">${escapeHtml(res?.error || "Error consultando Readiness.")}</div>`;
      }
      return;
    }
    span?.end("Readiness scan complete", {
      ignition_type: res.ignition_type || null,
      fuel_type_code: res.fuel_type_code ?? null,
      mil_on: Boolean(res.readiness?.since_clear?.mil_on),
    });
    renderReadinessResult(res);
  } catch (err) {
    span?.fail(err);
    throw err;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = "🔍 Escanear Readiness y Modo 06";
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
  const ignLabel = res.ignition_type === "compression" ? "Diésel (Compresión)" : "Gasolina (Chispa)";
  const fuelLabel = res.fuel_type || (res.fuel_type_code !== null && res.fuel_type_code !== undefined ? `Código ${res.fuel_type_code}` : "No reportado");

  const statusBadge = (mon) => {
    if (!mon || mon.status === "na") {
      return `<span class="chip-meta font-bold bg-slate-800 text-slate-500 border border-slate-700">N/D</span>`;
    }
    if (mon.status === "ready") {
      return `<span class="chip-meta font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">Completado</span>`;
    }
    return `<span class="chip-meta font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40">Pendiente</span>`;
  };

  const scMonitors = [...(sc?.continuous || []), ...(sc?.non_continuous || [])];
  const tcMap = tc?.monitors || {};

  const monitorRowsHtml = scMonitors.length
    ? scMonitors.map((m) => `
      <tr class="hover:bg-slate-900/60">
        <td class="py-1.5 px-2 text-slate-200 font-medium">${escapeHtml(m.label)}</td>
        <td class="py-1.5 px-2 text-[10px] font-mono text-slate-400 whitespace-nowrap">${m.group === "continuous" ? "Continuo" : "No continuo"}</td>
        <td class="py-1.5 px-2">${statusBadge(m)}</td>
        <td class="py-1.5 px-2">${tc ? statusBadge(tcMap[m.key]) : `<span class="text-[10px] text-slate-500">--</span>`}</td>
      </tr>`).join("")
    : `<tr><td colspan="4" class="py-2.5 text-center text-slate-500">Sin datos de monitores 0101 disponibles.</td></tr>`;

  const mode06Rows = res.mode06?.results || [];
  const mode06Html = mode06Rows.length
    ? mode06Rows.map((r) => `
      <tr class="hover:bg-slate-900/60 font-mono text-[11px]">
        <td class="py-1.5 px-2 text-sky-300 font-bold">${escapeHtml(r.mid)} <span class="font-sans font-normal text-[10px] text-slate-400">${escapeHtml(r.mid_label || "")}</span></td>
        <td class="py-1.5 px-2 text-slate-200">${escapeHtml(r.tid)} <span class="font-sans text-[10px] text-slate-400">${escapeHtml(r.tid_label || "")}</span></td>
        <td class="py-1.5 px-2 text-white font-bold whitespace-nowrap">${escapeHtml(r.value)} ${escapeHtml(r.unit || "")}</td>
        <td class="py-1.5 px-2 text-slate-400">${escapeHtml(r.min)}</td>
        <td class="py-1.5 px-2 text-slate-400">${escapeHtml(r.max)}</td>
        <td class="py-1.5 px-2">
          <span class="chip-meta font-bold border ${r.passed ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40" : "bg-red-500/20 text-red-300 border-red-500/40"}">
            ${r.passed ? "OK" : "FALLA"}
          </span>
        </td>
      </tr>`).join("")
    : `<tr><td colspan="6" class="py-2.5 text-center text-slate-500">Sin resultados de prueba Modo 06 reportados por la ECU.</td></tr>`;

  const cvns = res.mode09?.cvns || [];
  const iptCounters = res.mode09?.ipt_counters || [];

  const fmtHist = (val, unit = "") => (val !== null && val !== undefined ? `${val}${unit ? " " + unit : ""}` : "--");

  bodyEl.innerHTML = `
    <div class="space-y-2.5">
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800">
          <div class="text-[10px] text-slate-400">Testigo MIL (0101)</div>
          <div class="mt-0.5 text-xs sm:text-sm font-black ${res.mil_on ? "text-red-300" : "text-emerald-300"}">
            ${res.mil_on ? "⚠️ ENCENDIDO" : "✅ APAGADO"}
          </div>
          <div class="text-[10px] font-mono text-slate-400 mt-0.5">DTCs: <strong class="text-white">${escapeHtml(res.dtc_count ?? 0)}</strong></div>
        </div>
        <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800">
          <div class="text-[10px] text-slate-400">Combustible (0151)</div>
          <div class="mt-0.5 text-xs sm:text-sm font-bold text-sky-300 truncate">${escapeHtml(fuelLabel)}</div>
          <div class="text-[10px] font-mono text-slate-400 mt-0.5 truncate">Encendido: <strong class="text-slate-200">${escapeHtml(ignLabel)}</strong></div>
        </div>
        <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800">
          <div class="text-[10px] text-slate-400">Monitores listos (0101)</div>
          <div class="mt-0.5 text-xs sm:text-sm font-black font-mono text-white">${escapeHtml(sc?.ready_count ?? 0)} / ${escapeHtml(sc?.supported_count ?? 0)}</div>
          <div class="text-[10px] font-mono text-slate-400 mt-0.5">Pendientes: <strong class="${(sc?.pending_count || 0) > 0 ? "text-amber-300" : "text-emerald-300"}">${escapeHtml(sc?.pending_count ?? 0)}</strong></div>
        </div>
        <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800">
          <div class="text-[10px] text-slate-400">CVN Modo 09 (0906)</div>
          <div class="mt-0.5 text-[11px] font-mono font-bold text-emerald-300 break-all">${escapeHtml(cvns.length ? cvns.join(", ") : "--")}</div>
          <div class="text-[10px] font-mono text-slate-400 mt-0.5 truncate">MIDs 06: <strong class="text-slate-200">${escapeHtml((res.mode06?.supported_mids || []).join(", ") || "--")}</strong></div>
        </div>
      </div>

      <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800">
        <div class="text-[11px] font-bold text-slate-200 mb-1.5">Historial post-borrado y MIL (0121 / 0130 / 0131 / 014D / 014E)</div>
        <div class="grid grid-cols-2 sm:grid-cols-5 gap-1.5 text-[11px] font-mono">
          <div class="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-800">
            <div class="text-[10px] text-slate-400">Dist. MIL (0121)</div>
            <div class="font-bold text-white mt-0.5">${escapeHtml(fmtHist(hist["0121"], "km"))}</div>
          </div>
          <div class="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-800">
            <div class="text-[10px] text-slate-400">Calentamientos (0130)</div>
            <div class="font-bold text-white mt-0.5">${escapeHtml(fmtHist(hist["0130"], "ciclos"))}</div>
          </div>
          <div class="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-800">
            <div class="text-[10px] text-slate-400">Dist. borrado (0131)</div>
            <div class="font-bold text-white mt-0.5">${escapeHtml(fmtHist(hist["0131"], "km"))}</div>
          </div>
          <div class="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-800">
            <div class="text-[10px] text-slate-400">Tiempo MIL (014D)</div>
            <div class="font-bold text-white mt-0.5">${escapeHtml(fmtHist(hist["014D"], "min"))}</div>
          </div>
          <div class="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-800">
            <div class="text-[10px] text-slate-400">Tiempo borrado (014E)</div>
            <div class="font-bold text-white mt-0.5">${escapeHtml(fmtHist(hist["014E"], "min"))}</div>
          </div>
        </div>
      </div>

      <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800 overflow-x-auto">
        <div class="text-[11px] font-bold text-slate-200 mb-1.5">Monitores de emisiones (0101 vs 0141)</div>
        <table class="w-full text-left text-[11px] border-collapse">
          <thead>
            <tr class="text-[10px] text-slate-400 border-b border-slate-800">
              <th class="py-1.5 px-2">Monitor</th>
              <th class="py-1.5 px-2">Tipo</th>
              <th class="py-1.5 px-2">Desde borrado (0101)</th>
              <th class="py-1.5 px-2">Ciclo actual (0141)</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-800/60">
            ${monitorRowsHtml}
          </tbody>
        </table>
      </div>

      <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800 overflow-x-auto">
        <div class="text-[11px] font-bold text-slate-200 mb-1.5">Pruebas de monitores a bordo (Modo 06)</div>
        <table class="w-full text-left text-[11px] border-collapse">
          <thead>
            <tr class="text-[10px] text-slate-400 border-b border-slate-800">
              <th class="py-1.5 px-2">MID</th>
              <th class="py-1.5 px-2">TID</th>
              <th class="py-1.5 px-2">Valor</th>
              <th class="py-1.5 px-2">Mín</th>
              <th class="py-1.5 px-2">Máx</th>
              <th class="py-1.5 px-2">Estado</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-800/60">
            ${mode06Html}
          </tbody>
        </table>
      </div>

      <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800">
        <div class="text-[11px] font-bold text-slate-200 mb-1.5">Seguimiento en servicio — IPT (Modo 09 PID 0908)</div>
        ${iptCounters.length
          ? `<div class="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-1.5 text-[11px] font-mono">
              ${iptCounters.map((c) => `
                <div class="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-800" title="${escapeHtml(c.label)}">
                  <div class="text-[10px] text-slate-400 truncate">${escapeHtml(c.code)}</div>
                  <div class="font-bold text-white mt-0.5">${escapeHtml(c.value)}</div>
                </div>`).join("")}
            </div>`
          : `<div class="text-xs text-slate-500">Sin contadores IPT (0908) reportados por la ECU.</div>`}
      </div>
    </div>
  `;
}

// --- Controles Bidireccionales UDS (Fase 2) ---
let _udsExtendedActive = false;

function _setUdsResultBox(obj) {
  const el = document.getElementById("udsCtrlResult");
  if (!el) return;
  el.textContent = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
}

function _updateUdsSessionBadge(active, sessionType = "01") {
  _udsExtendedActive = Boolean(active);
  const badge = document.getElementById("udsSessionBadge");
  const btn = document.getElementById("btnUdsSession");
  if (badge) {
    badge.textContent = `10 ${sessionType || (active ? "03" : "01")}`;
    badge.className = active
      ? "px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40"
      : "px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-slate-800 text-slate-300 border border-slate-700";
  }
  if (btn) btn.textContent = active ? "Cerrar 10 01" : "Abrir 10 03";
}

function _collectUdsPreconditions() {
  return {
    require_koeo: Boolean(document.getElementById("udsPreKoeo")?.checked),
    require_speed_zero: Boolean(document.getElementById("udsPreSpeedZero")?.checked),
    min_battery_v: document.getElementById("udsPreBattery")?.checked ? 11.8 : null,
  };
}

async function checkWicanStatusUI() {
  if (!OBDCore.ProfileStore.backendAvailable) {
    return _setUdsResultBox("Backend no disponible: la consulta WiCAN requiere el puente HTTP.");
  }
  const url = (document.getElementById("inpWicanUrl")?.value || "http://192.168.80.1").trim();
  const badge = document.getElementById("wicanStatusBadge");
  try {
    const res = await apiFetchJson(`/api/adapters/wican-status?url=${encodeURIComponent(url)}`);
    const payload = (res && typeof res === "object" && res.data && typeof res.data === "object") ? res.data : (res || {});
    if (badge) {
      if (!payload.reachable) {
        badge.textContent = "WiCAN: Offline";
        badge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-slate-800 text-slate-400 border border-slate-700";
      } else if (payload.ready_for_active_tx) {
        badge.textContent = `WiCAN: ${payload.can_mode || "normal"}`;
        badge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40";
      } else {
        badge.textContent = `WiCAN: ${payload.can_mode || "warn"}`;
        badge.className = "px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40";
      }
    }
    _setUdsResultBox(payload);
  } catch (err) {
    if (badge) badge.textContent = "WiCAN: Error";
    _setUdsResultBox(`Error consultando WiCAN: ${err?.message || err}`);
  }
}

async function refreshUdsStatusUI() {
  if (!OBDCore.ProfileStore.backendAvailable) {
    return _setUdsResultBox("Backend no disponible: los controles UDS requieren el puente HTTP.");
  }
  try {
    const res = await apiFetchJson("/api/uds/status");
    _updateUdsSessionBadge(res.session_active, res.session_type);
    _setUdsResultBox(res);
  } catch (err) {
    _setUdsResultBox(`Error consultando estado UDS: ${err?.message || err}`);
  }
}

async function udsToggleExtendedSession() {
  if (!OBDCore.ProfileStore.backendAvailable) {
    return showConnAlert("Conecta el backend para abrir sesión UDS.", "warning");
  }
  const modCode = document.getElementById("udsCtrlModuleSelect")?.value || "ECM";
  try {
    const res = await apiFetchJson("/api/uds/session", {
      method: "POST",
      body: JSON.stringify({
        action: _udsExtendedActive ? "close" : "open",
        module_code: modCode,
        session_type: "03",
        keepalive: true,
        vehicle_slug: OBDCore.ProfileStore.getActiveVehicleSlug(),
      }),
    });
    const nextActive = res.ok ? !_udsExtendedActive : _udsExtendedActive;
    _updateUdsSessionBadge(nextActive, nextActive ? "03" : "01");
    _setUdsResultBox(res);
    showConnAlert(res.ok ? "Sesión UDS actualizada." : (res.error || "Error cambiando sesión UDS."), res.ok ? "success" : "error");
  } catch (err) {
    _setUdsResultBox(`Error: ${err?.message || err}`);
  }
}

async function udsReturnAllControlsUI() {
  if (!OBDCore.ProfileStore.backendAvailable) {
    return showConnAlert("Conecta el backend para devolver controles.", "warning");
  }
  try {
    const res = await apiFetchJson("/api/uds/return-all", { method: "POST", body: JSON.stringify({}) });
    _updateUdsSessionBadge(false, "01");
    _setUdsResultBox(res);
    showConnAlert(res.ok ? "Controles devueltos a la ECU (2F 00 + 10 01)." : (res.error || "Error devolviendo controles."), res.ok ? "success" : "error");
  } catch (err) {
    _setUdsResultBox(`Error: ${err?.message || err}`);
  }
}

async function runUdsBidirectionalAction() {
  if (!OBDCore.ProfileStore.backendAvailable) {
    return showConnAlert("Conecta el backend para ejecutar controles UDS.", "warning");
  }
  const service = document.getElementById("udsCtrlService")?.value || "probe_routine";
  const modCode = document.getElementById("udsCtrlModuleSelect")?.value || "ECM";
  const rawId = (document.getElementById("udsCtrlId")?.value || "").trim().toUpperCase();
  const rawParam = (document.getElementById("udsCtrlParam")?.value || "").trim();
  const slug = OBDCore.ProfileStore.getActiveVehicleSlug();
  const preconditions = _collectUdsPreconditions();

  if (!rawId) return showConnAlert("Ingresa un DID o Routine ID en hexadecimal.", "error");

  try {
    if (service === "probe_routine" || service === "probe_io") {
      const ids = rawId.split(/[\s,;]+/).filter(Boolean);
      const res = await apiFetchJson("/api/uds/probe", {
        method: "POST",
        body: JSON.stringify({
          kind: service === "probe_io" ? "io_control" : "routine",
          ids,
          module_code: modCode,
          vehicle_slug: slug,
        }),
      });
      _setUdsResultBox(res);
      return;
    }

    if (service === "restore_did") {
      const res = await apiFetchJson("/api/uds/restore-did", {
        method: "POST",
        body: JSON.stringify({ did: rawId, module_code: modCode, vehicle_slug: slug }),
      });
      _setUdsResultBox(res);
      return;
    }

    const ok = await showAppConfirm(
      `Se enviará una operación ${service} al módulo ${modCode} (${rawId}). Verifica condiciones de seguridad del vehículo antes de continuar.`,
      { title: "Confirmar control UDS", confirmLabel: "Enviar", danger: true }
    );
    if (!ok) return;

    let res;
    if (service === "io_control") {
      const [cp, optHex] = rawParam.split(":");
      res = await apiFetchJson("/api/uds/io-control", {
        method: "POST",
        body: JSON.stringify({
          did: rawId,
          control_param: (cp || "return_control").trim().toLowerCase(),
          option_bytes: optHex ? optHex.trim() : null,
          module_code: modCode,
          preconditions,
          vehicle_slug: slug,
        }),
      });
    } else if (service === "routine_control") {
      const [sf, optHex] = rawParam.split(":");
      res = await apiFetchJson("/api/uds/routine-control", {
        method: "POST",
        body: JSON.stringify({
          routine_id: rawId,
          subfunction: (sf || "results").trim().toLowerCase(),
          option_bytes: optHex ? optHex.trim() : null,
          module_code: modCode,
          preconditions,
          vehicle_slug: slug,
        }),
      });
    } else if (service === "write_did") {
      res = await apiFetchJson("/api/uds/write-did", {
        method: "POST",
        body: JSON.stringify({
          did: rawId,
          data_bytes: rawParam,
          module_code: modCode,
          preconditions,
          backup: true,
          vehicle_slug: slug,
        }),
      });
    }
    _setUdsResultBox(res);
    showConnAlert(res?.ok ? "Operación UDS completada." : (res?.error || "Operación rechazada/bloqueada."), res?.ok ? "success" : "warning");
  } catch (err) {
    _setUdsResultBox(`Error: ${err?.message || err}`);
  }
}
