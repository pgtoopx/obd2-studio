/**
 * OBD2 Studio — Direct AT / OBD-II / UDS Terminal
 */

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
  if (typeof updateClientRawCount === "function") updateClientRawCount();
  appendTerminalLine(`[Módulo -> ${code}] ${(res.cmds || []).join(" ; ")}`, "text-sky-300");
}

function sendQuickCmd(cmd) {
  const inp = document.getElementById("termInput");
  inp.value = cmd;
  onTermInput({ target: inp });
  sendTermCommand();
}

const KNOWN_COMMANDS = [
  { cmd: "ATZ", desc: "Reiniciar adaptador ELM327" },
  { cmd: "ATRV", desc: "Lectura de voltaje de batería (V)" },
  { cmd: "ATDP", desc: "Describir protocolo activo" },
  { cmd: "ATDPN", desc: "Número de protocolo actual" },
  { cmd: "ATE0", desc: "Desactivar eco de caracteres" },
  { cmd: "ATH0", desc: "Desactivar encabezados CAN/OBD" },
  { cmd: "ATH1", desc: "Activar encabezados CAN/OBD" },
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
  { cmd: "ATSH 7E0", desc: "Fijar cabecera CAN al ECM (7E0)" },
  { cmd: "1A80", desc: "KWP2000: Leer identificación ECU" },
  { cmd: "1A90", desc: "KWP2000: Leer VIN" },
  { cmd: "22F197", desc: "UDS: Leer nombre de sistema (DID F197)" },
  { cmd: "0100", desc: "Modo 01: PIDs soportados 01 a 20" },
  { cmd: "020200", desc: "Modo 02: DTC Freeze Frame" },
  { cmd: "03", desc: "Modo 03: DTCs confirmados" },
  { cmd: "04", desc: "Modo 04: Borrar DTCs (KOEO)" },
  { cmd: "07", desc: "Modo 07: DTCs pendientes" },
  { cmd: "0902", desc: "Modo 09: VIN del vehículo" },
  { cmd: "0904", desc: "Modo 09: Calibration ID" },
  { cmd: "0A", desc: "Modo 0A: DTCs permanentes" },
  { cmd: "1003", desc: "UDS: Sesión extendida" },
  { cmd: "1902AF", desc: "UDS: Reportar DTCs por máscara AF" },
  { cmd: "1902FF", desc: "UDS: Reportar DTCs por máscara FF" },
  { cmd: "22F190", desc: "UDS: Leer VIN por DID F190" },
  { cmd: "22F187", desc: "UDS: Leer número de parte OEM (DID F187)" },
];

const KNOWN_SLCAN_COMMANDS = [
  { cmd: "V", desc: "SLCAN: Consultar versión de hardware" },
  { cmd: "v", desc: "SLCAN: Consultar versión de firmware" },
  { cmd: "N", desc: "SLCAN: Número de serie del adaptador" },
  { cmd: "F", desc: "SLCAN: Leer flags de error del bus CAN" },
  { cmd: "C", desc: "SLCAN: Cerrar canal CAN" },
  { cmd: "L", desc: "SLCAN: Abrir canal en Solo Escucha (pasivo)" },
  { cmd: "O", desc: "SLCAN: Abrir canal en modo normal TX/RX" },
  { cmd: "S6", desc: "SLCAN: Fijar CAN 500 kbps (HS-CAN)" },
  { cmd: "S5", desc: "SLCAN: Fijar CAN 250 kbps (MS-CAN)" },
  { cmd: "S4", desc: "SLCAN: Fijar CAN 125 kbps (LS-CAN)" },
  { cmd: "S8", desc: "SLCAN: Fijar CAN 1000 kbps (1 Mbps)" },
];

function _isSlcanTerminalMode() {
  return connectionMode === "can_direct" || connectionMode === "can_listen_only" || activeTransport?.dialect === "slcan";
}

let _lastTermModeKey = null;
let _lastSuggestionsMode = null;

function updateTerminalModeUI() {
  const isCan = _isSlcanTerminalMode();
  const isListen = connectionMode === "can_listen_only" || Boolean(activeTransport?.listenOnly);
  const modeKey = isCan ? (isListen ? "slcan_listen" : "slcan") : "obd2";
  if (_lastTermModeKey === modeKey) return;
  _lastTermModeKey = modeKey;
  const titleEl = document.getElementById("termTitle");
  const subEl = document.getElementById("termSubtitle");
  const noticeEl = document.getElementById("termModeNotice");
  const modSel = document.getElementById("termModuleSelect");
  const inp = document.getElementById("termInput");

  document.getElementById("termQuickCmdsObd")?.classList.toggle("hidden", isCan);
  document.getElementById("termQuickCmdsSlcan")?.classList.toggle("hidden", !isCan);
  modSel?.classList.toggle("hidden", isCan);

  if (titleEl) {
    titleEl.innerText = isCan
      ? (isListen ? "💻 Terminal SLCAN (Solo Escucha L)" : "💻 Terminal Directa SLCAN / CAN")
      : "💻 Terminal Directa OBD-II / AT / UDS";
  }
  if (subEl) {
    subEl.innerText = isCan
      ? "Envía comandos Lawicel (V, v, N, F, C, L, O, S0..S8) o tramas CAN crudas (t/T) en el bus directo."
      : "Envía comandos al adaptador o módulo ECU con decodificación automática de tramas y NRC.";
  }
  if (inp) {
    inp.placeholder = isCan
      ? "Comando SLCAN (ej: V, F, L, O, t7DF802010C0000000000)"
      : "Comando AT / OBD / UDS (ej: 0105, 22F190, 1902AF)";
  }
  if (noticeEl) {
    if (isCan && isListen) {
      noticeEl.innerText = "Canal en Solo Escucha (L): la transmisión TX (t/T/r/R/O y consultas OBD2) está bloqueada para proteger el bus.";
      noticeEl.classList.remove("hidden");
    } else if (isCan) {
      noticeEl.innerText = "Modo CAN Directo (O): evita mezclar tráfico mientras el monitor pasivo esté activo.";
      noticeEl.classList.remove("hidden");
    } else {
      noticeEl.classList.add("hidden");
    }
  }
  initTerminalSuggestions();
}

function getKnownCommandsList() {
  if (_isSlcanTerminalMode()) {
    return [...KNOWN_SLCAN_COMMANDS];
  }
  const list = [...KNOWN_COMMANDS];
  for (const s of getResolvedCatalog()) {
    if (!list.some((c) => c.cmd === s.pid)) {
      list.push({ cmd: s.pid, desc: `${s.name} (${s.unit || ""})` });
    }
  }
  return list;
}

function initTerminalSuggestions(force = false) {
  const dl = document.getElementById("termSuggestions");
  if (!dl) return;
  const modeKey = _isSlcanTerminalMode() ? "slcan" : "obd2";
  if (!force && _lastSuggestionsMode === modeKey && dl.children && dl.children.length > 0) return;
  _lastSuggestionsMode = modeKey;
  dl.innerHTML = getKnownCommandsList().map((c) => `<option value="${escapeHtml(c.cmd)}">${escapeHtml(c.desc)}</option>`).join("");
}

function onTermInput(ev) {
  const val = ev.target.value.trim().toUpperCase();
  const hintEl = document.getElementById("termHint");
  if (!hintEl) return;
  if (!val) {
    hintEl.innerText = "";
    return;
  }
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
  if (_isSlcanTerminalMode()) return null;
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
          return `UDS Instantánea ${escapeHtml(snap.full_code)}: ${items.map((it) => `${escapeHtml(it.did)}=<span class="text-emerald-300 font-bold">${escapeHtml(it.value)} ${escapeHtml(it.unit || "")}</span>`).join(", ") || "sin registros"}`;
        }
      }
      if (!f.is_negative && f.payload.length >= 6 && f.payload[0] === "59" && f.payload[1] === "06") {
        const ext = OBDCore.decodeUdsExtendedData(f.payload);
        if (ext.ok) {
          return `UDS Extendidos ${escapeHtml(ext.full_code)}: <span class="text-purple-300 font-bold">${escapeHtml(ext.raw_data_hex || "sin datos")}</span>`;
        }
      }
      if (!f.is_negative && f.payload.length >= 1 && f.payload[0] === "54") {
        return `<span class="text-emerald-300 font-bold">UDS 54: DTCs borrados</span>`;
      }
    }
  }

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

function _isPotentiallyMutatingCommand(cmd) {
  const compact = String(cmd || "").replace(/\s+/g, "").toUpperCase();
  if (!compact || compact.startsWith("AT")) return false;
  if (compact === "04" || compact.startsWith("14")) return true;
  if (/^(11|27|28|2E|2F|31)/.test(compact)) return true;
  if (compact === "1002") return true;
  return false;
}

async function sendTermCommand() {
  const inp = document.getElementById("termInput");
  const isCan = _isSlcanTerminalMode();
  const rawVal = inp.value.trim();
  const cmd = isCan ? rawVal : rawVal.toUpperCase();
  if (!cmd) return;
  if (!activeTransport || !activeTransport.sendRaw) {
    appendTerminalLine("[-] Error: Conecte primero un adaptador o el Modo Demo.", "text-red-400");
    return;
  }
  if (activeTransport._monitoring) {
    appendTerminalLine("[!] Monitor pasivo activo: detén el monitor antes de enviar comandos para no contaminar la captura.", "text-amber-300");
    return;
  }
  const isListenOnly = connectionMode === "can_listen_only" || Boolean(activeTransport?.listenOnly);
  if (isListenOnly && !/^(?:[VvNFCL]|S[0-8])$/.test(cmd)) {
    appendTerminalLine("[!] Canal en Solo Escucha (L): transmisión TX bloqueada para proteger el bus.", "text-amber-300");
    return;
  }

  let confirmedMutating = false;
  if ((_isPotentiallyMutatingCommand(cmd) || (isCan && isListenOnly && cmd === "O")) && typeof showAppConfirm === "function") {
    const rpm = activeTransport.latest?.["010C"]?.value;
    const rpmNote = typeof rpm === "number" && rpm > 0
      ? `\n\n⚠️ El motor registra ${rpm} RPM: muchas ECUs requieren contacto ON con motor APAGADO (0 RPM, KOEO).`
      : "\n\nVerifica estar en contacto ON con motor apagado (KOEO) antes de continuar.";
    const ok = await showAppConfirm(
      `El comando "${cmd}" puede borrar memorias o alterar el estado de la ECU.${rpmNote}`,
      {
        title: "Confirmar comando de escritura/borrado",
        confirmLabel: `Enviar ${cmd}`,
        danger: true,
      }
    );
    if (!ok) {
      appendTerminalLine(`[!] Comando ${cmd} cancelado por el usuario.`, "text-amber-300");
      return;
    }
    confirmedMutating = true;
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
  const res = await activeTransport.sendRaw(cmd, confirmedMutating ? { confirm: true } : undefined);
  if (isCan && res?.ok && (cmd === "L" || cmd === "O") && OBDCore.resolveConnectionMode) {
    connectionMode = OBDCore.resolveConnectionMode({
      transportType,
      dialect: activeTransport?.dialect,
      listenOnly: Boolean(activeTransport?.listenOnly),
      monitoring: Boolean(activeTransport?._monitoring),
    });
    if (typeof applyConnectionModeUI === "function") applyConnectionModeUI();
  }
  if (typeof updateClientRawCount === "function") updateClientRawCount();
  appendTerminalLine(`<< ${res.raw || "(sin respuesta)"}`, "text-emerald-300");

  const decoded = tryDecodeTerminalResponse(cmd, res.raw);
  if (decoded) {
    appendTerminalLine(`   ↳ Decodificado: ${decoded}`, "text-amber-300 font-medium pl-3", true);
  }
}
