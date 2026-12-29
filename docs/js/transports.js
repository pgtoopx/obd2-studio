/**
 * OBD2 Studio — Multi-Transport Abstraction Layer.
 * Soporta:
 *  1) Web Bluetooth (BLE GATT) con soporte de UUIDs personalizados
 *  2) Web Serial (USB / Bluetooth Classic COM / /dev/ttyUSB0)
 *  3) Wi-Fi Bridge (server.py local en 127.0.0.1:8080 con respaldo SQLite)
 *  4) Simulador Demo Client-Side multi-vehículo y multi-módulo (UDS / OBD-II)
 */

(function (global) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function _tlog(level, scope, event, message, data = null, meta = {}) {
    try {
      const logger = global.OBDAppLogger || (typeof globalThis !== "undefined" ? globalThis.OBDAppLogger : null);
      if (logger && typeof logger.log === "function") {
        logger.log(level, scope, event, message, data, { layer: "js", ...meta });
      }
    } catch (_) {}
  }

  function _tlogOnce(key, level, scope, event, message, data = null, minIntervalMs = 30000) {
    try {
      const logger = global.OBDAppLogger || (typeof globalThis !== "undefined" ? globalThis.OBDAppLogger : null);
      if (logger && typeof logger.logOnce === "function") {
        logger.logOnce(key, level, scope, event, message, data, minIntervalMs, { layer: "js" });
      }
    } catch (_) {}
  }

  // UUIDs conocidos de adaptadores ELM327 BLE (Vgate iCar Pro BLE, WiCAN-OBD, Veepeak, OBDLink CX, HM-10, Nordic)
  const BLE_PROFILES = [
    { service: "0000fff0-0000-1000-8000-00805f9b34fb", notify: "0000fff1-0000-1000-8000-00805f9b34fb", write: "0000fff2-0000-1000-8000-00805f9b34fb" },
    // MeatPi WiCAN-OBD: 0xFEE1 is both notify (TX) and write (RX, AUTO_RSP); 0xFEE3 is ble_config (RSP_BY_APP, hangs writes)
    { service: "0000fee0-0000-1000-8000-00805f9b34fb", notify: "0000fee1-0000-1000-8000-00805f9b34fb", write: "0000fee1-0000-1000-8000-00805f9b34fb" },
    { service: "0000ffe0-0000-1000-8000-00805f9b34fb", notify: "0000ffe1-0000-1000-8000-00805f9b34fb", write: "0000ffe1-0000-1000-8000-00805f9b34fb" },
    { service: "e7810a71-73ae-499d-8c15-faa9aef0c3f2", notify: "bef8d6c9-9c21-4c9e-b632-bd58c100999f", write: "bef8d6c9-9c21-4c9e-b632-bd58c100999f" },
    { service: "6e400001-b5a3-f393-e0a9-e50e24dcca9e", notify: "6e400003-b5a3-f393-e0a9-e50e24dcca9e", write: "6e400002-b5a3-f393-e0a9-e50e24dcca9e" },
    { service: "000018f0-0000-1000-8000-00805f9b34fb", notify: "00002af0-0000-1000-8000-00805f9b34fb", write: "00002af1-0000-1000-8000-00805f9b34fb" },
  ];

  /** Buffer circular client-side para auditoría del bus crudo y exportación offline. */
  class RawBusBuffer {
    constructor(maxEntries = 2000) {
      this.maxEntries = maxEntries;
      this.entries = [];
      this._seq = 0;
      this._listeners = new Set();
    }

    addListener(fn) {
      if (typeof fn !== "function") return () => {};
      this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    }

    push(entry) {
      this._seq += 1;
      const item = {
        id: this._seq,
        ts: entry.ts || Date.now() / 1000,
        iso_time: entry.iso_time || new Date().toISOString(),
        module_code: entry.module_code || "ECM",
        tx_id: entry.tx_id || "7DF",
        rx_id: entry.rx_id || "--",
        cmd: entry.cmd || "",
        raw: entry.raw || "",
        assembled_hex: entry.assembled_hex || "",
        nrc: entry.nrc || null,
        latency_ms: entry.latency_ms !== undefined ? entry.latency_ms : 0,
        bus_protocol: entry.bus_protocol || null,
        dialect: entry.dialect || "elm",
      };
      this.entries.push(item);
      if (this.entries.length > this.maxEntries) {
        this.entries.shift();
      }
      for (const fn of this._listeners) {
        try {
          fn(item);
        } catch {
          // Never break bus capture if a UI/storage listener throws
        }
      }
      return item;
    }

    list() {
      return this.entries.slice();
    }

    clear() {
      this.entries = [];
    }

    exportJsonl() {
      return this.entries.map((e) => JSON.stringify(e)).join("\n");
    }

    exportCsv(entries = this.entries) {
      const esc = (v) => {
        const s = String(v === null || v === undefined ? "" : v);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const headers = ["iso_time", "module_code", "tx_id", "rx_id", "bus_protocol", "dialect", "cmd", "raw", "assembled_hex", "nrc", "latency_ms"];
      const lines = [headers.join(",")];
      for (const e of entries || []) {
        const nrcStr = e.nrc ? (typeof e.nrc === "string" ? e.nrc : `${e.nrc.nrc || ""}:${e.nrc.description || ""}`) : "";
        lines.push([
          esc(e.iso_time),
          esc(e.module_code),
          esc(e.tx_id),
          esc(e.rx_id),
          esc(e.bus_protocol || ""),
          esc(e.dialect || "elm"),
          esc(e.cmd),
          esc(e.raw),
          esc(e.assembled_hex),
          esc(nrcStr),
          esc(e.latency_ms),
        ].join(","));
      }
      return lines.join("\n");
    }
  }

  const sharedRawBusBuffer = new RawBusBuffer(2000);

  function _normalizeModuleDef(moduleDef) {
    if (!moduleDef) return null;
    const txId = moduleDef.tx_id || moduleDef.tx_header;
    const rxId = moduleDef.rx_id || moduleDef.rx_header;
    if (txId === moduleDef.tx_id && rxId === moduleDef.rx_id) return moduleDef;
    return { ...moduleDef, tx_id: txId, rx_id: rxId };
  }

  function buildModuleSwitchCmds(moduleDef, adapterCaps = null) {
    return OBDCore.buildModuleSwitchCmds(_normalizeModuleDef(moduleDef), adapterCaps);
  }

  function detectAdapterCapabilities(atzText = "", stiText = "", atdpnText = "", fallbackBp = "ATSP6") {
    const atzUp = String(atzText || "").toUpperCase();
    const stiUp = String(stiText || "").toUpperCase();
    const stiOk = Boolean(stiUp) && !stiUp.includes("?") && !stiUp.includes("ERROR");
    const isVlinker = stiUp.includes("VLINKER") || atzUp.includes("VLINKER");
    const isStn = stiOk && (stiUp.includes("STN") || isVlinker);
    const adapterFamily = isVlinker ? "vlinker" : (isStn ? "stn" : "elm327");
    const dialect = (isStn || isVlinker) ? "stn" : "elm";

    const atdpnClean = String(atdpnText || "").replace(/ATDPN/gi, "").replace(/\s+/g, "").toUpperCase();
    let protoNum = "";
    if (atdpnClean && !["OK", "?", "ERROR", "NODATA"].includes(atdpnClean)) {
      protoNum = (atdpnClean.startsWith("A") && atdpnClean.length >= 2) ? atdpnClean.slice(1) : atdpnClean;
    }

    const normFallback = OBDCore.normalizeBusProtocol ? OBDCore.normalizeBusProtocol(fallbackBp) : String(fallbackBp || "ATSP6").toUpperCase();
    let resolvedBp = normFallback || "ATSP6";
    if (protoNum) {
      const candAtsp = `ATSP${protoNum}`;
      const candStp = `STP${protoNum}`;
      if (OBDCore.BUS_PROTOCOLS?.[candAtsp]) resolvedBp = candAtsp;
      else if (OBDCore.BUS_PROTOCOLS?.[candStp]) resolvedBp = candStp;
    }

    return {
      bus_protocol: resolvedBp,
      dialect,
      capabilities: {
        adapter_family: adapterFamily,
        sti: stiOk ? String(stiText || "").trim() : null,
        protocol_number: protoNum || null,
        supports_stn: Boolean(isStn || isVlinker),
        supports_ms_can: Boolean(isStn || isVlinker),
        supports_sw_can: Boolean(isStn && (stiUp.includes("STN21") || stiUp.includes("STN22") || isVlinker)),
        supports_j1850: Boolean(isStn || isVlinker || atzUp.includes("ELM327")),
      },
    };
  }

  function _hasExplicitProfileDecoder(profMeta) {
    if (!profMeta) return false;
    return Boolean(
      profMeta.special_decoder ||
        profMeta.enum_map ||
        profMeta.bix !== undefined && profMeta.bix !== null ||
        profMeta.bit_len !== undefined && profMeta.bit_len !== null ||
        profMeta.mul !== undefined && profMeta.mul !== null ||
        profMeta.div !== undefined && profMeta.div !== null ||
        profMeta.add_offset !== undefined && profMeta.add_offset !== null
    );
  }

  function _resolveResponsePrefix(cmd, profMeta) {
    if (profMeta?.response_prefix) return profMeta.response_prefix;
    if (cmd.startsWith("01") && cmd.length === 4) return `41${cmd.slice(2)}`;
    if (cmd.startsWith("22") && cmd.length === 6) return `62${cmd.slice(2)}`;
    return null;
  }

  function _decodePolledSignal(cmd, raw, catMeta, profMeta) {
    if (OBDCore.responseMatchesCommandEcho && !OBDCore.responseMatchesCommandEcho(cmd, raw)) {
      _tlogOnce(`echo_mismatch:${cmd}`, "warn", "transports", "echo_pid_mismatch", `Discarded mismatched response for ${cmd}`, {
        cmd,
        rawPreview: String(raw || "").slice(0, 80),
      });
      return null;
    }
    const cUp = String(cmd || "").replace(/\s+/g, "").toUpperCase();
    if (cUp === "ATRV") {
      const v = OBDCore.parseAtrvVoltage(raw);
      return v === null ? null : { value: v, rawHex: raw, isBattery: true };
    }

    if (_hasExplicitProfileDecoder(profMeta)) {
      const prefix = _resolveResponsePrefix(cUp, profMeta);
      let { dataBytes } = OBDCore.extractResponsePayload(raw, prefix);
      if (!dataBytes.length && cUp.startsWith("01") && cUp.length === 4) {
        dataBytes = OBDCore.extractDataBytes(raw, "41", cUp.slice(2));
      }
      if (dataBytes.length) {
        const val = OBDCore.decodeSignal(profMeta, dataBytes, raw);
        if (val !== null && val !== undefined && !(typeof val === "number" && Number.isNaN(val))) {
          return { value: val, rawHex: dataBytes.join(" "), isBattery: false };
        }
      }
      return null;
    }

    if (catMeta && catMeta.decoder) {
      const data = OBDCore.extractDataBytes(raw, "41", cUp.slice(2));
      if (data.length >= catMeta.min_bytes) {
        const val = catMeta.decoder(data);
        if (val !== null && val !== undefined && !(typeof val === "number" && Number.isNaN(val))) {
          return { value: val, rawHex: data.join(" "), isBattery: false };
        }
      }
      return null;
    }

    if (profMeta) {
      const prefix = _resolveResponsePrefix(cUp, profMeta);
      const { dataBytes } = OBDCore.extractResponsePayload(raw, prefix);
      if (dataBytes.length) {
        const val = OBDCore.decodeSignal(profMeta, dataBytes, raw);
        if (val !== null && val !== undefined && !(typeof val === "number" && Number.isNaN(val))) {
          return { value: val, rawHex: dataBytes.join(" "), isBattery: false };
        }
      }
      return null;
    }

    if (cUp.startsWith("22") && cUp.length === 6) {
      const { dataBytes } = OBDCore.extractResponsePayload(raw, `62${cUp.slice(2)}`);
      if (dataBytes.length) {
        const ascii = OBDCore.decodeSignal({ special_decoder: "ascii" }, dataBytes, raw);
        return { value: ascii || dataBytes.join(" "), rawHex: dataBytes.join(" "), isBattery: false };
      }
    }
    return null;
  }

  function _groupTargetsByModule(targetIds, profileSignals = null) {
    const sigMap = new Map();
    const list = profileSignals || OBDCore.ProfileStore?.getSignals() || [];
    for (const s of list) sigMap.set(s.signal_key, s);

    const modBuckets = new Map();
    for (const id of targetIds || []) {
      const catMeta = OBDCore.CATALOG_BY_ID[id];
      const profMeta = sigMap.get(id);
      if (!catMeta && !profMeta && !/^22[0-9A-Fa-f]{4}$/i.test(String(id))) continue;
      const cmd = String(profMeta?.command || catMeta?.pid || id).replace(/\s+/g, "").toUpperCase();
      const modCode = String(profMeta?.module_code || "ECM").trim().toUpperCase() || "ECM";
      if (!modBuckets.has(modCode)) {
        const rawModDef = OBDCore.ProfileStore?.getModule?.(modCode) || null;
        modBuckets.set(modCode, {
          modCode,
          modDef: _normalizeModuleDef(rawModDef),
          cmdMap: new Map(),
          signalIds: [],
        });
      }
      const bucket = modBuckets.get(modCode);
      bucket.signalIds.push(id);
      if (!bucket.cmdMap.has(cmd)) bucket.cmdMap.set(cmd, []);
      bucket.cmdMap.get(cmd).push({ id, catMeta, profMeta });
    }

    const ordered = Array.from(modBuckets.values());
    ordered.sort((a, b) => (a.modCode === "ECM" ? -1 : b.modCode === "ECM" ? 1 : 0));
    return ordered;
  }

  function _decodeScannerFrames(parsed, raw, signalsForCmd) {
    const decoded = [];
    for (const frame of parsed.frames) {
      if (frame.is_negative) continue;
      const p = frame.payload || [];
      if (p.length >= 3 && p[0] === "59" && p[1] === "02") {
        decoded.push({ type: "uds_dtcs", rx_id: frame.rx_id, data: OBDCore.decodeUdsDtcs(p) });
      } else if (p.length >= 6 && p[0] === "59" && p[1] === "04") {
        decoded.push({ type: "uds_snapshot", rx_id: frame.rx_id, data: OBDCore.decodeUdsSnapshot(p, OBDCore.ProfileStore?.getSignals() || []) });
      } else if (p.length >= 6 && p[0] === "59" && p[1] === "06") {
        decoded.push({ type: "uds_extended_data", rx_id: frame.rx_id, data: OBDCore.decodeUdsExtendedData(p) });
      } else if (p.length >= 1 && p[0] === "54") {
        decoded.push({ type: "uds_clear_dtcs", rx_id: frame.rx_id, data: { ok: true, message: "Memoria UDS borrada (54)" } });
      } else if (p.length >= 6 && p[0] === "41" && (p[1] === "01" || p[1] === "41")) {
        decoded.push({
          type: "im_readiness",
          rx_id: frame.rx_id,
          pid: `01${p[1]}`,
          data: OBDCore.decodeImReadiness(p.slice(2)),
        });
      } else if (p.length >= 2 && p[0] === "46") {
        decoded.push({ type: "mode06", rx_id: frame.rx_id, data: OBDCore.decodeMode06Results(p) });
      } else if (p.length >= 6 && p[0] === "49" && p[1] === "06") {
        decoded.push({ type: "mode09_cvn", rx_id: frame.rx_id, data: OBDCore.decodeMode09Cvn(p) });
      } else if (p.length >= 5 && p[0] === "49" && p[1] === "08") {
        decoded.push({ type: "mode09_ipt", rx_id: frame.rx_id, data: OBDCore.decodeMode09Ipt(p) });
      }
    }

    for (const sig of signalsForCmd || []) {
      const { dataBytes } = OBDCore.extractResponsePayload(raw, sig.response_prefix);
      if (dataBytes.length) {
        const val = OBDCore.decodeSignal(sig, dataBytes, raw);
        if (val !== null && val !== undefined) {
          decoded.push({
            type: "signal",
            signal_key: sig.signal_key,
            name: sig.name,
            value: val,
            unit: sig.unit || "",
            validation_status: sig.validation_status || "unverified",
          });
        }
      }
    }
    return decoded;
  }

  async function _runReadinessSequence(execCmdFn, opts = {}) {
    const slug = opts.vehicleSlug || OBDCore.ProfileStore?.getActiveVehicleSlug() || "generic_obd2";
    const profileSignals = opts.signals || OBDCore.ProfileStore?.getSignals(slug) || [];
    const sigMap = new Map(profileSignals.map((s) => [s.signal_key, s]));

    for (const setup of ["ATH1", "ATCAF1", "ATSH 7DF", "ATCRA"]) {
      await execCmdFn(setup);
    }

    const queryPid = async (cmd, pref) => {
      const raw = await execCmdFn(cmd);
      const parsed = OBDCore.parseElmFrames(raw);
      const extracted = pref ? OBDCore.extractResponsePayload(raw, pref) : { dataBytes: [] };
      return { raw, parsed, dataBytes: extracted.dataBytes || [] };
    };

    const r0101 = await queryPid("0101", "4101");
    const r0141 = await queryPid("0141", "4141");
    const readiness = OBDCore.decodeImReadiness(r0101.dataBytes, r0141.dataBytes.length ? r0141.dataBytes : null);

    const r0151 = await queryPid("0151", "4151");
    let fuelType = null;
    let fuelTypeCode = null;
    if (r0151.dataBytes.length) {
      fuelTypeCode = parseInt(r0151.dataBytes[0], 16);
      const sig51 = sigMap.get("0151") || { bix: 0, bit_len: 8, min_bytes: 1 };
      fuelType = OBDCore.decodeSignal(sig51, r0151.dataBytes, r0151.raw);
    }

    const histSpecs = [
      ["0121", "4121", "dist_mil_km"],
      ["0130", "4130", "warmups_since_clear"],
      ["0131", "4131", "dist_since_clear_km"],
      ["014D", "414D", "time_mil_min"],
      ["014E", "414E", "time_since_clear_min"],
    ];
    const postClearHistory = {};
    for (const [cmd, pref, field] of histSpecs) {
      const r = await queryPid(cmd, pref);
      let val = null;
      if (r.dataBytes.length) {
        const sigDef = sigMap.get(cmd) || { bix: 0, bit_len: r.dataBytes.length >= 2 ? 16 : 8, min_bytes: 1 };
        val = OBDCore.decodeSignal(sigDef, r.dataBytes, r.raw);
      }
      postClearHistory[cmd] = val;
      postClearHistory[field] = val;
    }

    const mode06SupportedMids = [];
    const mode06Results = [];
    if (opts.includeMode06 !== false) {
      const r0600 = await queryPid("0600");
      for (const fr of r0600.parsed.frames) {
        if (!fr.is_negative && fr.payload?.length && fr.payload[0] === "46") {
          const d06 = OBDCore.decodeMode06Results(fr.payload);
          mode06SupportedMids.push(...(d06.supported_mids || []));
        }
      }
      const midCmds = mode06SupportedMids.length
        ? mode06SupportedMids.slice(0, 6).map((m) => `06${m}`)
        : ["0601", "0602"];
      for (const mcmd of midCmds) {
        const rm = await queryPid(mcmd);
        for (const fr of rm.parsed.frames) {
          if (!fr.is_negative && fr.payload?.length && fr.payload[0] === "46") {
            const dm = OBDCore.decodeMode06Results(fr.payload);
            mode06Results.push(...(dm.results || []));
          }
        }
      }
    }

    const mode09Cvn = [];
    let mode09Ipt = [];
    if (opts.includeMode09 !== false) {
      const r0906 = await queryPid("0906");
      for (const fr of r0906.parsed.frames) {
        if (!fr.is_negative && fr.payload?.length >= 6 && fr.payload[0] === "49" && fr.payload[1] === "06") {
          const dCvn = OBDCore.decodeMode09Cvn(fr.payload);
          mode09Cvn.push(...(dCvn.cvns || []));
        }
      }
      const r0908 = await queryPid("0908");
      for (const fr of r0908.parsed.frames) {
        if (!fr.is_negative && fr.payload?.length >= 5 && fr.payload[0] === "49" && fr.payload[1] === "08") {
          const dIpt = OBDCore.decodeMode09Ipt(fr.payload);
          mode09Ipt = dIpt.counters || [];
          break;
        }
      }
    }

    return {
      ok: true,
      vehicle_slug: slug,
      readiness,
      mil_on: readiness.mil_on,
      dtc_count: readiness.dtc_count,
      ignition_type: readiness.ignition_type,
      fuel_type: fuelType,
      fuel_type_code: fuelTypeCode,
      post_clear_history: postClearHistory,
      mode06: {
        supported_mids: mode06SupportedMids,
        results: mode06Results,
      },
      mode09: {
        cvns: mode09Cvn,
        ipt_counters: mode09Ipt,
      },
    };
  }

  function decodeVinFromFrames(parsed) {
    const toAscii = (bytes) =>
      bytes.map((b) => parseInt(b, 16)).filter((c) => c >= 32 && c <= 126).map((c) => String.fromCharCode(c)).join("").trim();
    const validate = (candidate, rawHex = null) => {
      if (!candidate) return null;
      const valid = typeof OBDCore.normalizeAndValidateVin === "function"
        ? OBDCore.normalizeAndValidateVin(candidate)
        : candidate;
      if (!valid) {
        _tlog("warn", "transports", "vin_invalid_discarded", `Discarded invalid VIN '${candidate}'`, { candidate, rawHex });
        return null;
      }
      return valid;
    };
    for (const frame of parsed?.frames || []) {
      if (frame.is_negative) continue;
      const p = frame.payload || [];
      if (p.length > 3 && p[0] === "62" && p[1] === "F1" && p[2] === "90") {
        const vin = validate(toAscii(p.slice(3)), p.slice(3).join(" "));
        if (vin) return vin;
      }
      if (p.length > 3 && p[0] === "49" && p[1] === "02") {
        const vin = validate(toAscii(p.slice(3)), p.slice(3).join(" "));
        if (vin) return vin;
      }
      if (p.length > 2 && p[0] === "5A" && p[1] === "90") {
        const vin = validate(toAscii(p.slice(2)), p.slice(2).join(" "));
        if (vin) return vin;
      }
    }
    return null;
  }

  function decodeAsciiDid(parsed, hi, lo) {
    for (const frame of parsed?.frames || []) {
      if (frame.is_negative) continue;
      const p = frame.payload || [];
      if (p.length > 3 && p[0] === "62" && p[1] === hi.toUpperCase() && p[2] === lo.toUpperCase()) {
        const txt = p.slice(3).map((b) => parseInt(b, 16)).filter((c) => c >= 32 && c <= 126).map((c) => String.fromCharCode(c)).join("").trim();
        if (txt) return txt;
      }
    }
    return null;
  }

  /** Clase base para drivers ELM327 directos en el navegador (BLE, Serial y Wi-Fi Bridge). */
  class DirectELMEngine {
    constructor() {
      this.mode = "disconnected";
      this.adapterVersion = null;
      this.protocol = null;
      this.busProtocol = "ATSP6";
      this.dialect = "elm";
      this.adapterCapabilities = {};
      this.batteryVoltage = null;
      this.supportedIds = OBDCore.SENSOR_CATALOG.map((s) => s.id);
      this.latest = {};
      this.history = {};
      this.lastPollMs = 0;
      this.lastError = null;
      this._busy = false;
      this._queue = Promise.resolve();
      this.activeModuleCode = "ECM";
      this.activeTxId = "7DF";
      this.activeRxId = "";
      this.rawBusBuffer = sharedRawBusBuffer;
      this._monitoring = false;
      this._monitorCount = 0;
      this._monitorStartedAt = 0;
      this._monitorFilters = [];
      this._monitorOnFrame = null;
    }

    _pushMonitorFrame(frame, dialect = "monitor") {
      if (!frame || frame.error) return null;
      const cid = String(frame.can_id || "").trim().toUpperCase();
      if (this._monitorFilters.length && !this._monitorFilters.includes(cid)) {
        return null;
      }
      this._monitorCount += 1;
      const payloadHex = frame.payload_hex || (Array.isArray(frame.data)
        ? frame.data.map((b) => (typeof b === "number" ? b.toString(16).toUpperCase().padStart(2, "0") : String(b).toUpperCase().padStart(2, "0"))).join(" ")
        : "");
      const item = this.rawBusBuffer.push({
        module_code: "MON",
        tx_id: "MON",
        rx_id: cid || "--",
        cmd: "MONITOR",
        raw: frame.raw || `${cid} ${payloadHex}`.trim(),
        assembled_hex: payloadHex,
        latency_ms: 0,
        bus_protocol: this.busProtocol || null,
        dialect,
      });
      if (OBDCore.ProfileStore?.getSignals && OBDCore.decodeSignal && Array.isArray(frame.data) && frame.data.length) {
        const sigs = OBDCore.ProfileStore.getSignals(this.vehicleSlug || OBDCore.ProfileStore.getActiveVehicleSlug?.());
        const targetCmd = `CAN:${cid}`;
        for (const sig of sigs) {
          const sCmd = String(sig.command || "").trim().toUpperCase();
          const sPref = String(sig.response_prefix || "").trim().toUpperCase();
          if (sCmd === targetCmd || (sCmd === "MONITOR" && sPref === cid)) {
            const val = OBDCore.decodeSignal(sig, frame.data, item.raw);
            if (val !== null && val !== undefined && sig.signal_key) {
              this._record(sig.signal_key, val, payloadHex);
            }
          }
        }
      }
      if (typeof this._monitorOnFrame === "function") {
        try {
          this._monitorOnFrame(frame, item);
        } catch {
          // Ignore callback error
        }
      }
      return item;
    }

    supportsPassiveBusMonitor() {
      return false;
    }

    _consumeElmMonitorChunk(chunk, dialect = null) {
      this._monitorRxBuffer = (this._monitorRxBuffer || "") + String(chunk || "");
      const lines = this._monitorRxBuffer.split(/[\r\n]+/);
      this._monitorRxBuffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === ">" || trimmed === "STOPPED" || trimmed === "SEARCHING...") continue;
        const parsed = OBDCore.parseElmMonitorLine ? OBDCore.parseElmMonitorLine(trimmed) : null;
        if (parsed) {
          this._pushMonitorFrame(parsed, dialect || this.dialect || "elm");
        }
      }
    }

    async _startElmBusMonitor(writeRawFn, opts = {}) {
      if (this._monitoring) {
        await this.stopBusMonitor();
      }
      const filters = (opts.filterIds || opts.filter_ids || [])
        .map((x) => String(x || "").trim().toUpperCase().replace(/^0X/, ""))
        .filter(Boolean);
      this._monitorFilters = filters;
      this._monitorOnFrame = typeof opts.onFrame === "function" ? opts.onFrame : null;
      const useStn = Boolean(this.adapterCapabilities?.supports_stn || this.dialect === "stn");

      if (useStn) {
        await this.sendAT("STFAC", 200);
        for (const fid of filters) {
          const mask = fid.length > 3 ? "1FFFFFFF" : "7FF";
          await this.sendAT(`STFAP ${fid},${mask}`, 200);
        }
      } else if (filters.length === 1) {
        await this.sendAT(`ATCRA ${filters[0]}`, 200);
      } else {
        await this.sendAT("ATAR", 200);
      }

      this._monitorCount = 0;
      this._monitorStartedAt = Date.now() / 1000;
      this._monitorRxBuffer = "";
      this._monitoring = true;
      const monCmd = useStn ? "STM" : "ATMA";
      await writeRawFn(monCmd + "\r");
      return { ok: true, command: monCmd, status: this.getBusMonitorStatus() };
    }

    async _stopElmBusMonitor(writeRawFn, canResetFilters = true) {
      const wasActive = Boolean(this._monitoring);
      if (wasActive && writeRawFn) {
        try {
          await writeRawFn("\r");
          await new Promise((r) => setTimeout(r, 40));
        } catch {
          // Ignore write abort errors when disconnecting
        }
      }
      this._monitoring = false;
      this._monitorRxBuffer = "";
      this._rxBuffer = "";
      this._monitorOnFrame = null;
      if (wasActive && canResetFilters && this.mode !== "disconnected") {
        const useStn = Boolean(this.adapterCapabilities?.supports_stn || this.dialect === "stn");
        await this.sendAT(useStn ? "STFAC" : "ATAR", 150);
      }
      this._monitorFilters = [];
      return { ok: true, status: this.getBusMonitorStatus() };
    }

    getBusMonitorStatus() {
      return {
        active: Boolean(this._monitoring),
        count: this._monitorCount,
        started_at: this._monitorStartedAt,
        filters: [...this._monitorFilters],
      };
    }

    async startBusMonitor() {
      throw new Error("El monitor pasivo no está soportado en este transporte.");
    }

    async stopBusMonitor() {
      this._monitoring = false;
      return this.getBusMonitorStatus();
    }

    _enqueue(fn) {
      const p = this._queue.then(fn, fn);
      this._queue = p.catch(() => {});
      return p;
    }

    _logBus(cmd, raw, latencyMs, ctx = {}) {
      let rxId = ctx.rx_id || this.activeRxId || "--";
      let assembledHex = "";
      let nrc = null;
      if (raw && OBDCore.parseElmFrames) {
        const parsed = OBDCore.parseElmFrames(raw);
        if (parsed.frames.length) {
          const f0 = parsed.frames[0];
          if (f0.rx_id && f0.rx_id !== "DEFAULT") rxId = f0.rx_id;
          assembledHex = (f0.payload || []).join(" ");
        }
        if (parsed.negative_responses.length) {
          nrc = parsed.negative_responses[0];
          _tlogOnce(
            `nrc:${ctx.module_code || this.activeModuleCode || "ECM"}:${cmd}:${nrc.nrc}`,
            "warn",
            "transports",
            "uds_nrc_response",
            `UDS NRC 0x${nrc.nrc} on ${cmd}: ${nrc.description || ""}`,
            { cmd, module_code: ctx.module_code || this.activeModuleCode || "ECM", rx_id: rxId, nrc }
          );
        }
        if (parsed.errors.length) {
          _tlogOnce(
            `elm_err:${cmd}:${parsed.errors[0]}`,
            "warn",
            "transports",
            "elm_error_response",
            `ELM error on ${cmd}: ${parsed.errors[0]}`,
            { cmd, module_code: ctx.module_code || this.activeModuleCode || "ECM", errors: parsed.errors }
          );
        }
      }
      const status = typeof OBDCore.classifyBusStatus === "function"
        ? OBDCore.classifyBusStatus(raw, Boolean(nrc))
        : (nrc ? "nrc" : (raw ? "ok" : "empty"));
      this.rawBusBuffer.push({
        module_code: ctx.module_code || this.activeModuleCode || "ECM",
        tx_id: ctx.tx_id || this.activeTxId || "7DF",
        rx_id: rxId,
        cmd,
        raw,
        status,
        assembled_hex: assembledHex,
        nrc,
        latency_ms: Math.round(latencyMs),
        bus_protocol: ctx.bus_protocol || this.busProtocol || "ATSP6",
        dialect: ctx.dialect || this.dialect || "elm",
      });
    }

    async _sendTracked(cmd, timeoutMs = 1500, ctx = {}) {
      const t0 = performance.now();
      const raw = await this.sendAT(cmd, timeoutMs);
      const normCmd = OBDCore.normalizeBusProtocol ? OBDCore.normalizeBusProtocol(cmd) : String(cmd || "").trim().toUpperCase();
      if (normCmd && OBDCore.BUS_PROTOCOLS?.[normCmd] && !/(\?|ERROR|UNABLE)/i.test(raw || "")) {
        this.busProtocol = normCmd;
      }
      this._logBus(cmd, raw, performance.now() - t0, ctx);
      return raw;
    }

    async initELM() {
      _tlog("info", "transports", "elm_init_start", "Initializing ELM327 adapter");
      let anyResponse = false;
      const sendInit = async (cmd, timeoutMs) => {
        const res = await this._sendTracked(cmd, timeoutMs);
        if (this.mode === "disconnected") {
          throw new Error(this.lastError || `Adaptador desconectado durante inicialización (${cmd})`);
        }
        if (String(res || "").trim().length > 0) {
          anyResponse = true;
        }
        return res;
      };
      try {
        const atz = await sendInit("ATZ", 600);
        if (!atz) _tlog("warn", "transports", "elm_init_empty_atz", "ATZ returned empty response");
        await sendInit("ATE0", 150);
        await sendInit("ATL0", 150);
        await sendInit("ATH1", 150);
        await sendInit("ATSP0", 200);
        await sendInit("ATST10", 150);
        const ati = await sendInit("ATI", 150);
        const sti = await sendInit("STI", 150);
        const atdp = await sendInit("ATDP", 150);
        const atdpn = await sendInit("ATDPN", 150);
        const fp = detectAdapterCapabilities(atz || ati, sti, atdpn, "ATSP0");
        this.busProtocol = fp.bus_protocol;
        this.dialect = fp.dialect;
        this.adapterCapabilities = fp.capabilities;

        const atdpClean = String(atdp || "").replace(/ATDP/gi, "").trim();
        const atdpUp = atdpClean.toUpperCase();
        const detectedProto = (atdpClean && !["OK", "?", "ERROR", "NO DATA"].includes(atdpUp))
          ? atdpClean
          : (OBDCore.BUS_PROTOCOLS?.[fp.bus_protocol]?.name || "CAN / Auto (Directo Navegador)");

        const atrv = await sendInit("ATRV", 200);
        const parsedV = OBDCore.parseAtrvVoltage(atrv);
        if (parsedV !== null) {
          this.batteryVoltage = parsedV;
          this.voltageValid = parsedV >= 9.0 && parsedV <= 16.5;
        }
        this.adapterVersion = (atz || ati || "ELM327").replace(/ATZ|ATI/gi, "").trim() || "ELM327 Browser";
        this.protocol = detectedProto;
        await this.discoverPids();
        if (this.mode === "disconnected") {
          throw new Error(this.lastError || "Adaptador desconectado durante inicialización");
        }
        if (!this._last0100Ok && this.busProtocol === "ATSP0" && /BUS INIT|UNABLE TO CONNECT|NO DATA/i.test(this._last0100Raw || "")) {
          let lockedProto = null;
          for (const proto of ["ATSP6", "ATSP7", "ATSP8", "ATSP9"]) {
            const spRes = await sendInit(proto, 200);
            if (/(\?|ERROR)/i.test(spRes || "")) continue;
            const probe = await sendInit("0100", 600);
            const bytes = OBDCore.extractDataBytes(probe, "41", "00");
            if (bytes.length >= 4) {
              lockedProto = proto;
              this.busProtocol = proto;
              this.protocol = OBDCore.BUS_PROTOCOLS?.[proto]?.name || proto;
              _tlog("info", "transports", "elm_protocol_fallback_locked", `Locked explicit CAN protocol ${proto} after ATSP0 failed`, {
                protocol: proto,
                response: String(probe || "").slice(0, 80),
              });
              await this.discoverPids();
              break;
            }
          }
          if (!lockedProto) {
            this.busProtocol = "ATSP0";
          }
        }
        if (this._last0100Ok || String(this._last0100Raw || "").trim().length > 0) {
          anyResponse = true;
        }
        if (!anyResponse) {
          this.mode = "disconnected";
          this.busState = "NO_RESPONSE";
          this.lastError = "El adaptador no respondió ningún comando AT/ELM327. Si es un WiCAN en modo slcan, usa el perfil o tarjeta SLCAN (CAN Puro).";
          _tlog("error", "transports", "elm_init_no_response", this.lastError, {
            busProtocol: this.busProtocol,
            dialect: this.dialect,
          });
          throw new Error(this.lastError);
        }
        if (this._last0100Ok) {
          this.busState = "OK_ECU_ONLINE";
        } else if (/BUS INIT|UNABLE TO CONNECT|NO DATA/i.test(this._last0100Raw || "")) {
          this.busState = "BUS_SILENT";
          this._lastIdleProbeMs = Date.now();
        } else {
          this.busState = "OK_ECU_ONLINE";
        }
        _tlog("info", "transports", "elm_init_complete", "ELM327 initialized", {
          adapterVersion: this.adapterVersion,
          batteryVoltage: this.batteryVoltage,
          voltageValid: this.voltageValid !== false,
          busState: this.busState,
          busProtocol: this.busProtocol,
          dialect: this.dialect,
          adapterCapabilities: this.adapterCapabilities,
          supportedCount: this.supportedIds.length,
        });
      } catch (err) {
        _tlog("error", "transports", "elm_init_error", err?.message || String(err), { error: err });
        throw err;
      }
    }

    _clearLatest(id) {
      if (this.latest && Object.prototype.hasOwnProperty.call(this.latest, id)) {
        delete this.latest[id];
      }
    }

    async discoverPids() {
      const found = new Set();
      const ranges = [["0100", 0x00], ["0120", 0x20], ["0140", 0x40], ["0160", 0x60], ["0180", 0x80]];
      this._last0100Ok = false;
      for (const [cmd, base] of ranges) {
        const raw = await this._sendTracked(cmd, 500);
        if (cmd === "0100") this._last0100Raw = raw || "";
        if (this.mode === "disconnected") {
          throw new Error(this.lastError || `Adaptador desconectado durante discoverPids (${cmd})`);
        }
        const bytes = OBDCore.extractDataBytes(raw, "41", cmd.slice(2));
        if (bytes.length >= 4) {
          if (cmd === "0100") this._last0100Ok = true;
          OBDCore.parseBitmaskPids(base, bytes).forEach((p) => found.add(p));
        } else {
          break;
        }
      }
      if (found.size > 0) {
        const matched = [];
        const seen = new Set();
        const profileSigs = OBDCore.ProfileStore?.getSignals ? OBDCore.ProfileStore.getSignals() : [];
        for (const sig of profileSigs) {
          const cmd = String(sig.command || "").trim().toUpperCase();
          const sid = sig.signal_key;
          if (sid && (cmd === "ATRV" || found.has(cmd)) && !seen.has(sid)) {
            matched.push(sid);
            seen.add(sid);
          }
        }
        for (const s of OBDCore.SENSOR_CATALOG) {
          if ((s.pid === "ATRV" || found.has(s.pid)) && !seen.has(s.id)) {
            matched.push(s.id);
            seen.add(s.id);
          }
        }
        if (matched.length) this.supportedIds = matched;
      }
    }

    async _switchModuleDirect(moduleDef) {
      const cmds = buildModuleSwitchCmds(moduleDef, this.adapterCapabilities);
      const ctx = {
        module_code: moduleDef?.code || "ECM",
        tx_id: moduleDef?.tx_id || "7DF",
        rx_id: moduleDef?.rx_id || "",
      };
      const logs = [];
      for (const sc of cmds) {
        const raw = await this._sendTracked(sc, 200, ctx);
        logs.push({ cmd: sc, raw });
      }
      this.activeModuleCode = ctx.module_code;
      this.activeTxId = ctx.tx_id;
      this.activeRxId = ctx.rx_id;
      return { ok: true, cmds, logs };
    }

    async switchModule(moduleDef) {
      return this._enqueue(() => this._switchModuleDirect(moduleDef));
    }

    async discoverEcus(scanMode = "powertrain_11bit", busProtocol = null, timeoutMs = 400) {
      return this._enqueue(async () => {
        const effTimeout = typeof scanMode === "number" ? scanMode : (timeoutMs || 400);
        const res = await OBDCore.discoverEcus(
          (cmd, tMs, ctx) => this._sendTracked(cmd, Math.max(250, tMs || effTimeout), ctx || { module_code: "DISCOVERY" }),
          scanMode,
          busProtocol,
          effTimeout
        );
        this.activeModuleCode = "ECM";
        const is29 = ["ATSP7", "ATSP9", "ATSPA", "STP54", "STP64"].includes(res.bus_protocol);
        const isJ1850 = ["ATSP1", "ATSP2"].includes(res.bus_protocol);
        this.activeTxId = is29 ? "18DB33F1" : (isJ1850 ? (res.bus_protocol === "ATSP1" ? "616AF1" : "686AF1") : "7DF");
        this.activeRxId = "";
        return res;
      });
    }

    async execScannerCommand(moduleDef, cmd, opts = {}) {
      return this._enqueue(async () => {
        const cmdList = Array.isArray(cmd) ? cmd : [cmd];
        const cleanCmds = cmdList.map((c) => String(c || "").trim().toUpperCase()).filter(Boolean);
        if (!cleanCmds.length) {
          return { ok: false, error: "No se especificaron comandos a ejecutar", results: [] };
        }

        let switchRes = { logs: [] };
        if (!opts.skipSwitch) {
          switchRes = await this._switchModuleDirect(moduleDef);
        }

        const profileSignals = opts.signals || OBDCore.ProfileStore?.getSignals(this.vehicleSlug) || [];
        const signalsByCmd = new Map();
        for (const sig of profileSignals) {
          const k = String(sig.command || "").trim().toUpperCase();
          if (!signalsByCmd.has(k)) signalsByCmd.set(k, []);
          signalsByCmd.get(k).push(sig);
        }

        const ctx = {
          module_code: moduleDef?.code || this.activeModuleCode || "ECM",
          tx_id: moduleDef?.tx_id || this.activeTxId || "7DF",
          rx_id: moduleDef?.rx_id || this.activeRxId || "",
        };

        const results = [];
        for (const cUp of cleanCmds) {
          const raw = await this._sendTracked(cUp, opts.timeoutMs || 500, ctx);
          const parsed = OBDCore.parseElmFrames(raw);
          const decoded = _decodeScannerFrames(parsed, raw, signalsByCmd.get(cUp) || []);

          results.push({
            cmd: cUp,
            raw,
            frames: parsed.frames.map((f) => ({
              rx_id: f.rx_id,
              payload: f.payload,
              is_negative: f.is_negative,
              nrc: f.nrc,
            })),
            errors: parsed.errors,
            decoded,
          });
        }

        return {
          ok: true,
          module_code: ctx.module_code,
          switch_logs: switchRes.logs,
          results,
        };
      });
    }

    async readReadiness(opts = {}) {
      return this._enqueue(async () => {
        const ctx = { module_code: "ECM", tx_id: "7DF", rx_id: "" };
        return _runReadinessSequence(
          (c) => this._sendTracked(c, 350, ctx),
          { ...opts, vehicleSlug: opts.vehicleSlug || this.vehicleSlug }
        );
      });
    }

    _restoreCmdsForModule(moduleDef) {
      const bp = OBDCore.normalizeBusProtocol
        ? OBDCore.normalizeBusProtocol(moduleDef?.bus_protocol || "")
        : String(moduleDef?.bus_protocol || "").toUpperCase();
      const tx = String(moduleDef?.tx_id || "").toUpperCase();
      const restoreBp = (this.busProtocol && OBDCore.BUS_PROTOCOLS?.[this.busProtocol]) ? this.busProtocol : "ATSP6";
      const restoreCmd = OBDCore.formatBusProtocolCmd ? OBDCore.formatBusProtocolCmd(restoreBp) : restoreBp;
      const isNonDefault = (Boolean(bp) && bp !== restoreBp) ||
        ["ATSP1", "ATSP2", "ATSP3", "ATSP4", "ATSP5", "ATSP7", "ATSP8", "ATSP9", "ATSPA", "ATSPB", "ATSPC", "STP53", "STP54", "STP63", "STP64"].includes(bp) ||
        tx.length === 8;
      return isNonDefault ? [restoreCmd, "ATSH 7DF", "ATAR"] : ["ATSH 7DF", "ATAR"];
    }

    async _restoreFunctionalBusDirect(moduleDef) {
      const cmds = this._restoreCmdsForModule(moduleDef);
      for (const sc of cmds) {
        await this._sendTracked(sc, 150, { module_code: "ECM", tx_id: "7DF", rx_id: "" });
      }
      this.activeModuleCode = "ECM";
      this.activeTxId = "7DF";
      this.activeRxId = "";
    }

    async readEcuIdentSheet(moduleDef, opts = {}) {
      return this._enqueue(async () => {
        const ctx = {
          module_code: moduleDef?.code || "ECM",
          tx_id: moduleDef?.tx_id || "7DF",
          rx_id: moduleDef?.rx_id || "",
        };
        try {
          const res = await OBDCore.readEcuIdentSheet(
            (cmd, tMs, c) => this._sendTracked(cmd, Math.max(250, tMs || 400), c || ctx),
            moduleDef,
            opts.didList || null,
            opts.sessionCmd ?? null,
            opts.timeoutMs || 400
          );
          res.module = moduleDef || null;
          res.vehicle_slug = opts.vehicleSlug || this.vehicleSlug || OBDCore.ProfileStore?.getActiveVehicleSlug();
          return res;
        } finally {
          await this._restoreFunctionalBusDirect(moduleDef);
        }
      });
    }

    async readModuleDtcsDetailed(moduleDef, opts = {}) {
      return this._enqueue(async () => {
        const includeDetails = opts.includeDetails !== false;
        const signals = opts.signals || OBDCore.ProfileStore?.getSignals(this.vehicleSlug) || [];
        const proto = String(moduleDef?.protocol || "uds_iso14229").toLowerCase();
        const ctx = {
          module_code: moduleDef?.code || "ECM",
          tx_id: moduleDef?.tx_id || "7DF",
          rx_id: moduleDef?.rx_id || "",
        };
        const rawLogs = [];
        try {
          const sw = await this._switchModuleDirect(moduleDef);
          if (proto === "obd2_j1979" || proto === "kwp2000_iso14230") {
            const dtcs = [];
            for (const [cmd, respMode] of [["03", "43"], ["07", "47"], ["0A", "4A"]]) {
              const raw = await this._sendTracked(cmd, 450, ctx);
              rawLogs.push({ cmd, raw });
              const parsed = OBDCore.parseElmFrames(raw);
              for (const fr of parsed.frames) {
                if (fr.is_negative || !fr.payload.length || fr.payload[0] !== respMode) continue;
                let p = fr.payload.slice(1);
                if (p.length % 2 !== 0) p = p.slice(1);
                for (let i = 0; i < p.length - 1; i += 2) {
                  const code = OBDCore.decodeDtcPair(p[i], p[i + 1]);
                  if (code) dtcs.push({ code, full_code: code, mode_cmd: cmd, description: OBDCore.describeDtc(code) });
                }
              }
            }
            return { ok: true, module: moduleDef, protocol: proto, availability_mask: null, dtcs, switch_logs: sw.logs, raw_logs: rawLogs };
          }

          const raw1902 = await this._sendTracked("1902AF", 600, ctx);
          rawLogs.push({ cmd: "1902AF", raw: raw1902 });
          const p1902 = OBDCore.parseElmFrames(raw1902);
          const neg1902 = p1902.frames.find((f) => f.is_negative && f.nrc);
          const pos1902 = p1902.frames.find((f) => !f.is_negative && f.payload.length >= 3 && f.payload[0] === "59" && f.payload[1] === "02");
          if (!pos1902) {
            return {
              ok: false,
              module: moduleDef,
              protocol: proto,
              error: neg1902 ? `NRC 0x${neg1902.nrc.nrc}: ${neg1902.nrc.description}` : `Sin respuesta 59 02 (${raw1902 || "NO DATA"})`,
              nrc: neg1902?.nrc || null,
              dtcs: [],
              switch_logs: sw.logs,
              raw_logs: rawLogs,
            };
          }

          const decoded = OBDCore.decodeUdsDtcs(pos1902.payload);
          const dtcs = decoded.dtcs || [];
          if (includeDetails && dtcs.length) {
            for (const dtc of dtcs.slice(0, 10)) {
              const dtcHex = dtc.dtc_bytes_hex;
              if (!dtcHex) continue;
              const cmdSnap = `1904${dtcHex}FF`;
              const rawSnap = await this._sendTracked(cmdSnap, 500, ctx);
              rawLogs.push({ cmd: cmdSnap, raw: rawSnap });
              const pSnap = OBDCore.parseElmFrames(rawSnap);
              const posSnap = pSnap.frames.find((f) => !f.is_negative && f.payload.length >= 6 && f.payload[0] === "59" && f.payload[1] === "04");
              const negSnap = pSnap.frames.find((f) => f.is_negative && f.nrc);
              if (posSnap) dtc.snapshot = OBDCore.decodeUdsSnapshot(posSnap.payload, signals);
              else if (negSnap) dtc.snapshot = { ok: false, nrc: negSnap.nrc, error: negSnap.nrc.description, records: [] };
              else dtc.snapshot = { ok: false, error: rawSnap || "NO DATA", records: [] };

              const cmdExt = `1906${dtcHex}FF`;
              const rawExt = await this._sendTracked(cmdExt, 500, ctx);
              rawLogs.push({ cmd: cmdExt, raw: rawExt });
              const pExt = OBDCore.parseElmFrames(rawExt);
              const posExt = pExt.frames.find((f) => !f.is_negative && f.payload.length >= 6 && f.payload[0] === "59" && f.payload[1] === "06");
              const negExt = pExt.frames.find((f) => f.is_negative && f.nrc);
              if (posExt) dtc.extended_data = OBDCore.decodeUdsExtendedData(posExt.payload);
              else if (negExt) dtc.extended_data = { ok: false, nrc: negExt.nrc, error: negExt.nrc.description, records: [] };
              else dtc.extended_data = { ok: false, error: rawExt || "NO DATA", records: [] };
            }
          }

          return {
            ok: true,
            module: moduleDef,
            protocol: proto,
            availability_mask: decoded.availability_mask,
            dtcs,
            switch_logs: sw.logs,
            raw_logs: rawLogs,
          };
        } finally {
          await this._restoreFunctionalBusDirect(moduleDef);
        }
      });
    }

    async clearModuleDtcs(moduleDef, force = false) {
      return this._enqueue(async () => {
        const ctx = {
          module_code: moduleDef?.code || "ECM",
          tx_id: moduleDef?.tx_id || "7DF",
          rx_id: moduleDef?.rx_id || "",
        };
        await this._restoreFunctionalBusDirect(moduleDef);
        const rawRpm = await this._sendTracked("010C", 200, { module_code: "ECM", tx_id: "7DF", rx_id: "" });
        const dRpm = OBDCore.extractDataBytes(rawRpm, "41", "0C");
        const rpm = dRpm.length >= 2 ? Math.round((parseInt(dRpm[0], 16) * 256 + parseInt(dRpm[1], 16)) / 4) : null;
        if (rpm === null && !force) {
          return {
            ok: false,
            koeo_warning: true,
            rpm: null,
            module: moduleDef,
            module_code: ctx.module_code,
            error: `No se pudo verificar RPM (010C sin datos o inválido). El borrado UDS (14 FF FF FF) en ${ctx.module_code} exige contacto ON con motor APAGADO (0 RPM, KOEO).`,
          };
        }
        if (rpm !== null && rpm > 0 && !force) {
          return {
            ok: false,
            koeo_warning: true,
            rpm,
            module: moduleDef,
            module_code: ctx.module_code,
            error: `El motor está en marcha (${rpm} RPM). El borrado UDS (14 FF FF FF) en ${ctx.module_code} exige contacto ON con motor APAGADO (0 RPM, KOEO).`,
          };
        }

        try {
          const sw = await this._switchModuleDirect(moduleDef);
          const rawClr = await this._sendTracked("14FFFFFF", 700, ctx);
          const pClr = OBDCore.parseElmFrames(rawClr);
          const posClr = pClr.frames.find((f) => !f.is_negative && f.payload.length && f.payload[0] === "54");
          const negClr = pClr.frames.find((f) => f.is_negative && f.nrc);
          if (posClr) {
            return {
              ok: true,
              module: moduleDef,
              module_code: ctx.module_code,
              rpm,
              raw: rawClr,
              switch_logs: sw.logs,
              message: `Memoria de fallas borrada en ${ctx.module_code} (Respuesta 54).`,
            };
          }
          if (negClr) {
            return {
              ok: false,
              module: moduleDef,
              module_code: ctx.module_code,
              rpm,
              raw: rawClr,
              nrc: negClr.nrc,
              error: `NRC 0x${negClr.nrc.nrc} en ${ctx.module_code}: ${negClr.nrc.description}`,
            };
          }
          return {
            ok: false,
            module: moduleDef,
            module_code: ctx.module_code,
            rpm,
            raw: rawClr,
            error: `El módulo ${ctx.module_code} respondió '${rawClr || "sin datos"}' (se esperaba 54).`,
          };
        } finally {
          await this._restoreFunctionalBusDirect(moduleDef);
        }
      });
    }

    async sweepUdsDids(moduleDef, opts = {}) {
      return this._enqueue(async () => {
        const ctx = {
          module_code: moduleDef?.code || "ECM",
          tx_id: moduleDef?.tx_id || "7DF",
          rx_id: moduleDef?.rx_id || "",
        };
        try {
          const res = await OBDCore.sweepUdsDids(
            (cmd, tMs, c) => this._sendTracked(cmd, Math.max(250, tMs || 400), c || ctx),
            moduleDef,
            {
              startDid: opts.startDid || opts.start_did || "F180",
              endDid: opts.endDid || opts.end_did || "F19F",
              delayMs: opts.delayMs ?? opts.delay_ms ?? 40,
              maxCount: opts.maxCount ?? opts.max_count ?? 256,
              sessionCmd: opts.sessionCmd ?? opts.session_cmd ?? null,
              timeoutMs: opts.timeoutMs || 400,
            }
          );
          res.module = moduleDef || null;
          res.module_code = ctx.module_code;
          res.vehicle_slug = opts.vehicleSlug || this.vehicleSlug || OBDCore.ProfileStore?.getActiveVehicleSlug();
          return res;
        } finally {
          await this._restoreFunctionalBusDirect(moduleDef);
        }
      });
    }

    _record(id, val, rawHex = "") {
      const ts = Date.now() / 1000;
      const d = new Date();
      const timeStr = d.toTimeString().slice(0, 8);
      this.latest[id] = { id, value: val, raw: rawHex, ts, time: timeStr };
      if (!this.history[id]) this.history[id] = [];
      this.history[id].push({ t: timeStr, v: val });
      if (this.history[id].length > 180) this.history[id].shift();
    }

    async pollIds(targetIds, profileSignals = null) {
      return this._enqueue(async () => {
        const t0 = performance.now();
        if (this.busState === "BUS_SILENT" && this.mode !== "disconnected") {
          const now = Date.now();
          if (now - (this._lastIdleProbeMs || 0) >= 4000) {
            this._lastIdleProbeMs = now;
            const rawAtrv = await this._sendTracked("ATRV", 250, { module_code: "ECM" });
            const parsedV = OBDCore.parseAtrvVoltage(rawAtrv);
            if (parsedV !== null) {
              this.batteryVoltage = parsedV;
              this.voltageValid = parsedV >= 9.0 && parsedV <= 16.5;
              this._record("ATRV", parsedV, rawAtrv);
            }
            const probe = await this._sendTracked("0100", 600, { module_code: "ECM" });
            if (OBDCore.extractDataBytes(probe, "41", "00").length >= 4) {
              this.busState = "OK_ECU_ONLINE";
              _tlog("info", "transports", "ecu_bus_recovered", "ECU responded to idle 0100 probe; resuming full polling");
              await this.discoverPids();
            }
          }
          this.lastPollMs = Math.round(performance.now() - t0);
          return;
        }
        const modBuckets = _groupTargetsByModule(targetIds, profileSignals);
        let switchedMod = null;

        try {
          for (const bucket of modBuckets) {
            if (this.mode === "disconnected") break;
            const { modCode, modDef, cmdMap } = bucket;
            const hasBusCmds = Array.from(cmdMap.keys()).some((c) => c !== "ATRV");
            const modHasHeader = Boolean(modDef && (modDef.tx_id || modDef.rx_id || modDef.bus_protocol));

            if (hasBusCmds) {
              if (modCode !== "ECM" && modHasHeader) {
                await this._switchModuleDirect(modDef);
                switchedMod = modDef;
              } else if (modCode === "ECM" && switchedMod) {
                await this._restoreFunctionalBusDirect(switchedMod);
                switchedMod = null;
              }
            }

            const ctx = {
              module_code: modCode,
              tx_id: (modDef && modDef.tx_id) || this.activeTxId || "7DF",
              rx_id: (modDef && modDef.rx_id) || this.activeRxId || "",
            };

            for (const [cmd, items] of cmdMap.entries()) {
              if (this.mode === "disconnected") break;
              const raw = await this._sendTracked(cmd, cmd === "ATRV" ? 250 : 600, ctx);
              const hasRaw = Boolean(String(raw || "").trim());
              for (const it of items) {
                const decoded = _decodePolledSignal(cmd, raw, it.catMeta, it.profMeta);
                if (decoded) {
                  if (decoded.isBattery) {
                    this.batteryVoltage = decoded.value;
                    this.voltageValid = decoded.value >= 9.0 && decoded.value <= 16.5;
                  }
                  this._record(it.id, decoded.value, decoded.rawHex);
                } else if (hasRaw) {
                  this._clearLatest(it.id);
                }
              }
            }
          }
        } finally {
          if (switchedMod && this.mode !== "disconnected") {
            await this._restoreFunctionalBusDirect(switchedMod);
          }
        }
        this.lastPollMs = Math.round(performance.now() - t0);
      });
    }

    async readDTCs() {
      return this._enqueue(async () => {
        const raw0101 = await this._sendTracked("0101", 600);
        const b0101 = OBDCore.extractDataBytes(raw0101, "41", "01");
        let milOn = false;
        let dtcCount = 0;
        const monitors = {};
        let readiness = null;
        if (b0101.length >= 4) {
          readiness = OBDCore.decodeImReadiness(b0101);
          if (readiness?.ok) {
            milOn = Boolean(readiness.mil_on);
            dtcCount = Number(readiness.dtc_count || 0);
            const scMons = readiness.since_clear?.monitors || {};
            for (const [k, m] of Object.entries(scMons)) {
              if (m && m.supported) {
                monitors[k] = m.status === "ready" ? "OK" : "Pendiente";
              }
            }
          }
        }

        const parseMode = async (cmdHex, respMode) => {
          const raw = await this._sendTracked(cmdHex, 600);
          if (!raw) return [];
          const parsed = OBDCore.parseElmFrames(raw);
          const list = [];
          const seen = new Set();

          for (const frame of parsed.frames || []) {
            if (frame.is_negative || !frame.payload?.length) continue;
            const idx = frame.payload.indexOf(respMode);
            if (idx === -1) continue;
            let data = frame.payload.slice(idx + 1);
            // En ISO 15765-4 CAN (tramas ATH1 reensambladas o ATH0 sin padding), el primer byte tras 43/47/4A es el conteo DTC
            if ((frame.rx_id && frame.rx_id !== "DEFAULT") || data.length % 2 !== 0) {
              if (data.length >= 1) data = data.slice(1);
            }
            for (let i = 0; i < data.length - 1; i += 2) {
              const code = OBDCore.decodeDtcPair(data[i], data[i + 1]);
              if (code && !seen.has(code)) {
                seen.add(code);
                list.push({ code, description: OBDCore.describeDtc(code) });
              }
            }
          }
          return list;
        };

        const confirmed = await parseMode("03", "43");
        const pending = await parseMode("07", "47");
        const permanent = await parseMode("0A", "4A");

        let ff = null;
        const rawFf = await this._sendTracked("020200", 600);
        const ffBytes = OBDCore.extractDataBytes(rawFf, "42", "02");
        if (ffBytes.length >= 3) {
          const ffCode = OBDCore.decodeDtcPair(ffBytes[1], ffBytes[2]);
          if (ffCode) {
            ff = { dtc: ffCode, description: OBDCore.describeDtc(ffCode), params: {}, items: [] };
            const sigMap = new Map();
            if (OBDCore.ProfileStore?.getSignals) {
              for (const sig of OBDCore.ProfileStore.getSignals()) {
                if (sig?.signal_key) sigMap.set(sig.signal_key, sig);
              }
            }
            const coreOrder = ["010C", "010D", "0105", "0104", "010B", "010F"];
            const extraOrder = ["0111", "0110", "0106", "0107", "010E", "0123", "0142"];
            const supSet = new Set(this.supportedIds || []);
            const candidates = [...coreOrder];
            for (const pid of extraOrder) {
              if (sigMap.has(pid) || supSet.has(pid)) candidates.push(pid);
            }
            const seenPids = new Set();
            let queriedCount = 0;
            for (const sid of candidates) {
              if (queriedCount >= 12) break;
              const sigDef = sigMap.get(sid) || null;
              const catMeta = OBDCore.CATALOG_BY_ID?.[sid] || null;
              if (!sigDef && !catMeta) continue;
              const cmd = String(sigDef?.command || catMeta?.pid || sid).trim().toUpperCase();
              if (!/^01[0-9A-F]{2}$/.test(cmd)) continue;
              const qp = cmd.slice(2);
              if (seenPids.has(qp) || qp === "02") continue;
              seenPids.add(qp);
              queriedCount += 1;

              const qr = await this._sendTracked(`02${qp}00`, 150);
              const qb = OBDCore.extractDataBytes(qr, "42", qp);
              if (qb.length < 2) continue;
              const payload = qb.slice(1);
              let val = null;
              try {
                if (sigDef) {
                  val = OBDCore.decodeSignal(sigDef, payload, qr);
                } else if (catMeta && payload.length >= (catMeta.min_bytes || 1) && typeof catMeta.decoder === "function") {
                  val = catMeta.decoder(payload);
                }
              } catch (decErr) {
                _tlogOnce(
                  `ff_decode:${sid}`,
                  "warn",
                  "transports",
                  "freeze_frame_decode_error",
                  decErr?.message || `Failed decoding freeze frame ${sid}`,
                  { signal_id: sid, error: decErr }
                );
                val = null;
              }
              if (val !== null && val !== undefined) {
                const name = sigDef?.name || catMeta?.name || sid;
                const short = sigDef?.short_name || catMeta?.short || sid;
                const unit = sigDef?.unit ?? catMeta?.unit ?? "";
                const formatted = `${val} ${unit}`.trim();
                ff.params[short] = formatted;
                ff.params[name] = formatted;
                ff.items.push({
                  pid: sid,
                  name,
                  short,
                  value: val,
                  unit,
                  formatted,
                });
              }
            }
          }
        }

        return { ok: true, mil_on: milOn, dtc_count: dtcCount, confirmed, pending, permanent, monitors, readiness, freeze_frame: ff };
      });
    }

    async clearDTCs(force = false) {
      return this._enqueue(async () => {
        const rawRpm = await this._sendTracked("010C", 150);
        const dRpm = OBDCore.extractDataBytes(rawRpm, "41", "0C");
        const rpm = dRpm.length >= 2 ? Math.round((parseInt(dRpm[0], 16) * 256 + parseInt(dRpm[1], 16)) / 4) : null;
        if (rpm === null && !force) {
          return {
            ok: false,
            koeo_warning: true,
            rpm: null,
            error: "No se pudo verificar RPM (010C sin datos o inválido). Verifique contacto ON con motor APAGADO (0 RPM) para borrar fallas (KOEO).",
          };
        }
        if (rpm !== null && rpm > 0 && !force) {
          return {
            ok: false,
            koeo_warning: true,
            rpm,
            error: `Motor en marcha (${rpm} RPM). Ponga contacto ON con motor APAGADO (0 RPM) para borrar fallas (KOEO).`,
          };
        }
        const res = await this._sendTracked("04", 600);
        const parsed = OBDCore.parseElmFrames ? OBDCore.parseElmFrames(res) : { frames: [] };
        const hasPos44 = (parsed.frames || []).some((f) => !f.is_negative && (f.payload || [])[0] === "44");
        if (hasPos44 || /\bOK\b/i.test(res || "")) return { ok: true, message: "Memoria de fallas borrada correctamente." };
        return { ok: false, error: `La ECU respondió '${res || "sin datos"}'. Verifique contacto ON sin marcha.` };
      });
    }

    async readVehicleInfo() {
      return this._enqueue(async () => {
        const rawVin = await this._sendTracked("0902", 300);
        const rawCal = await this._sendTracked("0904", 250);
        const rawEcu = await this._sendTracked("090A", 250);
        const rawProto = await this._sendTracked("ATDP", 150);
        return {
          vin: OBDCore.parseMode09Ascii(rawVin, "02"),
          cal_id: OBDCore.parseMode09Ascii(rawCal, "04"),
          ecu_name: OBDCore.parseMode09Ascii(rawEcu, "0A"),
          protocol: rawProto || this.protocol,
        };
      });
    }

    async sendRaw(cmd) {
      return this._enqueue(async () => {
        const raw = await this._sendTracked(cmd, 800);
        return { ok: true, cmd, raw: raw || "(sin respuesta)" };
      });
    }

    async detectVehicleSignature() {
      return this._enqueue(async () => {
        const ctx = { module_code: "ECM", tx_id: "7DF", rx_id: "" };
        for (const rst of ["ATH1", "ATCAF1", "ATSH 7DF", "ATAR"]) {
          await this._sendTracked(rst, 150, ctx);
        }

        const extractVinFromRaw = (rawText) => {
          if (!rawText) return null;
          const m09 = OBDCore.parseMode09Ascii(rawText, "02");
          if (m09) return m09;
          const parsed = OBDCore.parseElmFrames ? OBDCore.parseElmFrames(rawText) : { frames: [] };
          return decodeVinFromFrames(parsed);
        };

        const rawVin09 = await this._sendTracked("0902", 350, ctx);
        let vin = extractVinFromRaw(rawVin09);
        if (!vin) {
          await this._sendTracked("ATSH 7E0", 150, { module_code: "ECM", tx_id: "7E0", rx_id: "7E8" });
          const rawF190 = await this._sendTracked("22F190", 350, { module_code: "ECM", tx_id: "7E0", rx_id: "7E8" });
          vin = extractVinFromRaw(rawF190);
          await this._sendTracked("ATSH 7DF", 150, ctx);
          await this._sendTracked("ATAR", 150, ctx);
        }

        const raw51 = await this._sendTracked("0151", 250, ctx);
        const { dataBytes: b51 } = OBDCore.extractResponsePayload(raw51, "4151");
        const fuelTypeCode = b51.length ? parseInt(b51[0], 16) : null;

        const raw01 = await this._sendTracked("0101", 250, ctx);
        const { dataBytes: b01 } = OBDCore.extractResponsePayload(raw01, "4101");
        let ignitionType = null;
        if (b01.length >= 4 && OBDCore.decodeImReadiness) {
          const rd = OBDCore.decodeImReadiness(b01);
          if (rd?.ok) ignitionType = rd.ignition_type;
        }

        const match = OBDCore.matchVehicleProfile(OBDCore.ProfileStore?.vehicles || {}, {
          vin,
          fuelTypeCode,
          ignitionType,
          supportedPids: this.supportedIds,
        });

        return {
          ok: true,
          vin,
          fuel_type_code: Number.isNaN(fuelTypeCode) ? null : fuelTypeCode,
          ignition_type: ignitionType,
          matched_slug: match.slug,
          confidence: match.confidence,
          reason: match.reason,
          matched_pattern: match.matched_pattern || null,
          vehicle: match.vehicle,
          applied: false,
        };
      });
    }
  }

  /** Driver 1: Web Bluetooth (BLE) directo desde Chrome/Edge Desktop y Android */
  class WebBluetoothTransport extends DirectELMEngine {
    constructor() {
      super();
      this.device = null;
      this.writeChar = null;
      this.notifyChar = null;
      this._rxBuffer = "";
      this._rxResolver = null;
    }

    async connect(options = {}) {
      if (!navigator.bluetooth) {
        return { ok: false, message: "Su navegador no soporta Web Bluetooth. Use Chrome o Edge en Android, Windows, macOS o Linux." };
      }
      try {
        const customService = (options.serviceUuid || "").trim().toLowerCase();
        const customNotify = (options.notifyUuid || "").trim().toLowerCase();
        const customWrite = (options.writeUuid || "").trim().toLowerCase();
        const deviceFilter = (options.deviceFilter || "").trim();

        const candidateProfiles = customService
          ? [{ service: customService, notify: customNotify || null, write: customWrite || null }, ...BLE_PROFILES]
          : BLE_PROFILES;

        const optionalServices = Array.from(new Set(candidateProfiles.map((p) => p.service)));
        const reqOpts = deviceFilter
          ? { filters: [{ namePrefix: deviceFilter }], optionalServices }
          : { acceptAllDevices: true, optionalServices };

        this.device = await navigator.bluetooth.requestDevice(reqOpts);
        this.device.addEventListener("gattserverdisconnected", () => {
          this.mode = "disconnected";
          this._monitoring = false;
          this._monitorOnFrame = null;
          this._monitorRxBuffer = "";
          this._monitorFilters = [];
          this._notifyListenerAttached = false;
          if (this._rxResolver) {
            const res = this._rxResolver;
            this._rxResolver = null;
            res("");
          }
          this.lastError = "Adaptador Bluetooth BLE desconectado.";
          _tlog("warn", "transports", "ble_gatt_disconnected", "Web Bluetooth GATT server disconnected", {
            deviceName: this.device?.name || null,
          });
        });

        const server = await this.device.gatt.connect();
        for (const prof of candidateProfiles) {
          try {
            const svc = await server.getPrimaryService(prof.service);
            const chars = await svc.getCharacteristics();
            this.notifyChar = (prof.notify ? chars.find((c) => c.uuid.toLowerCase() === prof.notify) : null)
              || chars.find((c) => c.properties.notify || c.properties.indicate);
            this.writeChar = (prof.write ? chars.find((c) => c.uuid.toLowerCase() === prof.write) : null)
              || chars.find((c) => c.properties.write || c.properties.writeWithoutResponse);
            if (this.notifyChar && this.writeChar) break;
          } catch (profErr) {
            _tlog("debug", "transports", "ble_profile_probe_skip", `BLE profile ${prof.service} unavailable`, {
              service: prof.service,
              error: profErr?.message || String(profErr),
            });
          }
        }

        if (!this.notifyChar || !this.writeChar) {
          throw new Error("No se encontraron características UART/ELM327 compatibles en este dispositivo BLE.");
        }

        await this.notifyChar.startNotifications();
        this._attachNotifyListener();

        this.mode = "ble";
        await this.initELM();
        _tlog("info", "transports", "ble_connected", `Connected Web Bluetooth to ${this.device.name || "ELM327"}`);
        return { ok: true, message: `Conectado por Bluetooth BLE a ${this.device.name || "ELM327"}` };
      } catch (e) {
        this.mode = "disconnected";
        _tlog("error", "transports", "ble_connect_error", e?.message || String(e), { error: e });
        return { ok: false, message: `Error Web Bluetooth: ${e.message}` };
      }
    }

    supportsPassiveBusMonitor() {
      return true;
    }

    _attachNotifyListener() {
      if (!this.notifyChar || this._notifyListenerAttached) return;
      this._notifyListenerAttached = true;
      this.notifyChar.addEventListener("characteristicvaluechanged", (ev) => {
        const text = new TextDecoder().decode(ev.target.value);
        if (this._monitoring) {
          this._consumeElmMonitorChunk(text, this.dialect || "elm");
          return;
        }
        this._rxBuffer += text;
        if (this._rxBuffer.includes(">") && this._rxResolver) {
          const out = this._rxBuffer.replace(/>/g, "").trim();
          this._rxBuffer = "";
          const res = this._rxResolver;
          this._rxResolver = null;
          res(out);
        }
      });
    }

    async _writeBleRaw(text) {
      if (!this.writeChar) return;
      const payload = new TextEncoder().encode(text);
      if (this.writeChar.properties?.writeWithoutResponse) {
        await this.writeChar.writeValueWithoutResponse(payload);
      } else {
        await this.writeChar.writeValue(payload);
      }
    }

    async startBusMonitor(opts = {}) {
      if (this.mode === "disconnected" || !this.writeChar) {
        return { ok: false, error: "Web Bluetooth no está conectado" };
      }
      return this._startElmBusMonitor((txt) => this._writeBleRaw(txt), opts);
    }

    async stopBusMonitor() {
      return this._stopElmBusMonitor(
        this.writeChar ? (txt) => this._writeBleRaw(txt) : null,
        Boolean(this.writeChar)
      );
    }

    async sendAT(cmd, timeoutMs = 1500) {
      if (!this.writeChar) return "";
      if (this._pendingLatePrompt) {
        await new Promise((r) => setTimeout(r, 60));
        this._pendingLatePrompt = false;
      }
      this._rxBuffer = "";
      const payload = new TextEncoder().encode(cmd + "\r");
      return new Promise(async (resolve) => {
        const timer = setTimeout(() => {
          const out = this._rxBuffer.replace(/>/g, "").trim();
          this._rxBuffer = "";
          this._rxResolver = null;
          this._pendingLatePrompt = true;
          _tlogOnce(`ble_timeout:${cmd}`, "warn", "transports", "ble_at_timeout", `BLE AT timeout for ${cmd}`, {
            cmd,
            timeoutMs,
            partialLen: out.length,
          });
          resolve(out);
        }, timeoutMs);

        this._rxResolver = (out) => {
          clearTimeout(timer);
          resolve(out);
        };

        try {
          if (this.writeChar.properties.writeWithoutResponse) {
            await this.writeChar.writeValueWithoutResponse(payload);
          } else {
            await this.writeChar.writeValue(payload);
          }
        } catch (err) {
          clearTimeout(timer);
          this._rxResolver = null;
          _tlog("error", "transports", "ble_write_error", err?.message || String(err), { cmd, error: err });
          resolve("");
        }
      });
    }

    async disconnect() {
      if (this._monitoring) {
        await this.stopBusMonitor();
      }
      this.mode = "disconnected";
      this._notifyListenerAttached = false;
      try {
        if (this.device && this.device.gatt.connected) this.device.gatt.disconnect();
      } catch (_) {}
    }
  }

  /** Driver 2: Web Serial (USB / Bluetooth Classic COM / /dev/ttyUSB0) directo en Chrome/Edge PC */
  class WebSerialTransport extends DirectELMEngine {
    constructor() {
      super();
      this.port = null;
      this.reader = null;
      this.writer = null;
      this._rxBuffer = "";
      this._rxResolver = null;
      this._reading = false;
    }

    async connect(baudRate = 38400, opts = {}) {
      const nav = global.navigator || (typeof navigator !== "undefined" ? navigator : null);
      if (!nav?.serial) {
        return { ok: false, message: "Su navegador no soporta Web Serial. Use Chrome o Edge en Windows, Linux o macOS." };
      }
      const initialBaud = Number(baudRate) || 38400;
      try {
        this.port = await nav.serial.requestPort();
        await this.port.open({ baudRate: initialBaud });
        this.writer = this.port.writable.getWriter();
        this.reader = this.port.readable.getReader();
        this._reading = true;
        this._readLoop();
        this.mode = "serial";
        this.baudRate = initialBaud;
        await this.initELM();
        if (opts.targetStnBaud && this.adapterCapabilities?.supports_stn && Number(opts.targetStnBaud) !== initialBaud) {
          await this.negotiateStnBaud(Number(opts.targetStnBaud));
        }
        _tlog("info", "transports", "serial_connected", `Connected Web Serial (${this.baudRate} baud)`);
        return { ok: true, message: `Conectado por Web Serial (${this.baudRate} baud)` };
      } catch (e) {
        this.mode = "disconnected";
        _tlog("error", "transports", "serial_connect_error", e?.message || String(e), { baudRate: initialBaud, error: e });
        return { ok: false, message: `Error Web Serial: ${e.message}` };
      }
    }

    async negotiateStnBaud(targetBaud = 500000) {
      const target = Number(targetBaud);
      if (!this.port || !target || target === this.baudRate) return { ok: false, baudRate: this.baudRate };
      const ack = await this._sendTracked(`STBR ${target}`, 300);
      if (!/OK/i.test(ack || "")) {
        return { ok: false, baudRate: this.baudRate, message: ack || "STBR rejected" };
      }
      const prevBaud = this.baudRate || 38400;
      this._reading = false;
      try { if (this.reader) { await this.reader.cancel(); this.reader.releaseLock(); } } catch (_) {}
      try { if (this.writer) this.writer.releaseLock(); } catch (_) {}
      try { await this.port.close(); } catch (_) {}
      try {
        await this.port.open({ baudRate: target });
        this.writer = this.port.writable.getWriter();
        this.reader = this.port.readable.getReader();
        this._reading = true;
        this._readLoop();
        const stiCheck = await this.sendAT("STI", 300);
        if (stiCheck && /STN|VLINKER/i.test(stiCheck)) {
          this.baudRate = target;
          return { ok: true, baudRate: target, sti: stiCheck };
        }
      } catch (_) {}
      // Safe fallback to previous baud
      try {
        this._reading = false;
        try { if (this.reader) { await this.reader.cancel(); this.reader.releaseLock(); } } catch (_) {}
        try { if (this.writer) this.writer.releaseLock(); } catch (_) {}
        try { await this.port.close(); } catch (_) {}
        await this.port.open({ baudRate: prevBaud });
        this.writer = this.port.writable.getWriter();
        this.reader = this.port.readable.getReader();
        this._reading = true;
        this._readLoop();
        this.baudRate = prevBaud;
      } catch (_) {}
      return { ok: false, baudRate: this.baudRate };
    }

    async _readLoop() {
      const dec = new TextDecoder();
      let unexpectedDisconnect = false;
      while (this._reading && this.reader) {
        try {
          const { value, done } = await this.reader.read();
          if (done) {
            if (this._reading) unexpectedDisconnect = true;
            break;
          }
          if (value) {
            const chunk = dec.decode(value, { stream: true });
            if (this._monitoring) {
              this._consumeElmMonitorChunk(chunk, this.dialect || "elm");
            } else {
              this._rxBuffer += chunk;
              if (this._rxBuffer.includes(">") && this._rxResolver) {
                const out = this._rxBuffer.replace(/>/g, "").trim();
                this._rxBuffer = "";
                const res = this._rxResolver;
                this._rxResolver = null;
                res(out);
              }
            }
          }
        } catch (err) {
          if (this._reading) {
            this.lastError = err?.message || String(err);
            unexpectedDisconnect = true;
            _tlog("error", "transports", "serial_read_error", this.lastError, { error: err });
          }
          break;
        }
      }
      if (unexpectedDisconnect || this._reading) {
        if (unexpectedDisconnect) {
          _tlog("warn", "transports", "serial_unexpected_disconnect", "Web Serial stream closed unexpectedly", { lastError: this.lastError });
        }
        this._reading = false;
        this._monitoring = false;
        this._monitorRxBuffer = "";
        this._monitorOnFrame = null;
        this._monitorFilters = [];
        this.mode = "disconnected";
        if (this._rxResolver) {
          const res = this._rxResolver;
          this._rxResolver = null;
          res("");
        }
        try { if (this.reader) this.reader.releaseLock(); } catch (_) {}
        try { if (this.writer) this.writer.releaseLock(); } catch (_) {}
        try { if (this.port) await this.port.close(); } catch (_) {}
        this.reader = null;
        this.writer = null;
        this.port = null;
      }
    }

    async sendAT(cmd, timeoutMs = 1500) {
      if (this.mode === "disconnected" || !this.writer) return "";
      if (this._pendingLatePrompt) {
        await new Promise((r) => setTimeout(r, 60));
        this._pendingLatePrompt = false;
      }
      this._rxBuffer = "";
      const payload = new TextEncoder().encode(cmd + "\r");
      return new Promise(async (resolve) => {
        const timer = setTimeout(() => {
          const out = this._rxBuffer.replace(/>/g, "").trim();
          this._rxBuffer = "";
          this._rxResolver = null;
          this._pendingLatePrompt = true;
          _tlogOnce(`serial_timeout:${cmd}`, "warn", "transports", "serial_at_timeout", `Web Serial AT timeout for ${cmd}`, {
            cmd,
            timeoutMs,
            partialLen: out.length,
          });
          resolve(out);
        }, timeoutMs);

        this._rxResolver = (out) => {
          clearTimeout(timer);
          resolve(out);
        };

        try {
          await this.writer.write(payload);
        } catch (err) {
          clearTimeout(timer);
          this._rxResolver = null;
          this.lastError = err?.message || String(err);
          this._reading = false;
          this.mode = "disconnected";
          _tlog("error", "transports", "serial_write_error", this.lastError, { cmd, error: err });
          resolve("");
        }
      });
    }

    supportsPassiveBusMonitor() {
      return true;
    }

    async startBusMonitor(opts = {}) {
      if (this.mode === "disconnected" || !this.writer) {
        return { ok: false, error: "Web Serial no está conectado" };
      }
      return this._startElmBusMonitor(
        (txt) => this.writer.write(new TextEncoder().encode(txt)),
        opts
      );
    }

    async stopBusMonitor() {
      return this._stopElmBusMonitor(
        this.writer ? (txt) => this.writer.write(new TextEncoder().encode(txt)) : null,
        Boolean(this.writer)
      );
    }

    async disconnect() {
      if (this._monitoring) {
        await this.stopBusMonitor();
      }
      this._reading = false;
      this.mode = "disconnected";
      if (this._rxResolver) {
        const res = this._rxResolver;
        this._rxResolver = null;
        res("");
      }
      try { if (this.reader) { await this.reader.cancel(); this.reader.releaseLock(); } } catch (_) {}
      try { if (this.writer) this.writer.releaseLock(); } catch (_) {}
      try { if (this.port) await this.port.close(); } catch (_) {}
      this.reader = null;
      this.writer = null;
      this.port = null;
    }
  }

  /** Driver 2B: SLCAN (Lawicel ASCII CAN frames over USB Serial: ESP32-S3 / CANable / WiCAN) */
  class SLCANTransport extends DirectELMEngine {
    constructor() {
      super();
      this.port = null;
      this.reader = null;
      this.writer = null;
      this._rxBuffer = "";
      this._reading = false;
      this._frameSink = null;
      this._cmdWaiter = null;
      this.listenOnly = false;
      this._currentTxId = "7DF";
      this._currentRxId = "";
      this.baudRate = 115200;
      this.canBaud = 500;
      this.dialect = "slcan";
      this.busProtocol = "SLCAN";
      this.adapterCapabilities = {
        supports_slcan: true,
        supports_can_monitor: true,
        supports_hw_filters: true,
        max_isotp_bytes: 4095,
      };
    }

    async _writeLine(line) {
      if (!this.writer) return;
      await this.writer.write(new TextEncoder().encode(String(line).trim() + "\r"));
    }

    _resolveCmdWaiter(result) {
      const waiter = this._cmdWaiter;
      if (!waiter) return false;
      this._cmdWaiter = null;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(result);
      return true;
    }

    async _sendCmdExpectAck(cmd, timeoutMs = 450) {
      if (!this.writer) {
        return { ok: false, nack: false, timeout: false, line: "", error: "Puerto SLCAN no abierto" };
      }
      if (this._cmdWaiter) {
        this._resolveCmdWaiter({ ok: false, nack: false, timeout: true, line: "" });
      }
      return new Promise(async (resolve) => {
        const timer = setTimeout(() => {
          this._resolveCmdWaiter({ ok: false, nack: false, timeout: true, line: "" });
        }, Math.max(80, timeoutMs));
        this._cmdWaiter = { resolve, timer };
        try {
          await this._writeLine(cmd);
        } catch (err) {
          this._resolveCmdWaiter({ ok: false, nack: false, timeout: false, line: "", error: err?.message || String(err) });
        }
      });
    }

    async _readLoop() {
      const dec = new TextDecoder();
      let unexpectedDisconnect = false;
      while (this._reading && this.reader) {
        try {
          const { value, done } = await this.reader.read();
          if (done) {
            unexpectedDisconnect = this._reading;
            break;
          }
          if (value) {
            this._rxBuffer += dec.decode(value, { stream: true });
            while (true) {
              const m = this._rxBuffer.match(/[\r\n\x07]/);
              if (!m) break;
              const idx = m.index;
              const sep = m[0];
              const rawLine = this._rxBuffer.slice(0, idx);
              this._rxBuffer = this._rxBuffer.slice(idx + 1);
              const trimmed = rawLine.trim();
              if (sep === "\x07") {
                if (this._cmdWaiter) {
                  this._resolveCmdWaiter({ ok: false, nack: true, timeout: false, line: trimmed });
                }
                continue;
              }
              if (trimmed) {
                const fr = OBDCore.parseSlcanFrame ? OBDCore.parseSlcanFrame(trimmed) : null;
                if (fr && !fr.error) {
                  if (this._monitoring) {
                    this._pushMonitorFrame(fr, "slcan");
                  } else if (typeof this._frameSink === "function") {
                    this._frameSink(fr);
                  }
                  continue;
                }
              }
              if (sep === "\r" && this._cmdWaiter) {
                this._resolveCmdWaiter({ ok: true, nack: false, timeout: false, line: trimmed });
              }
            }
          }
        } catch (err) {
          if (this._reading) {
            unexpectedDisconnect = true;
            this.lastError = err?.message || String(err);
            _tlog("error", "transports", "slcan_read_error", this.lastError, { error: err });
          }
          break;
        }
      }
      if (this._cmdWaiter) {
        this._resolveCmdWaiter({ ok: false, nack: false, timeout: false, line: "", error: this.lastError || "Puerto cerrado" });
      }
      if (unexpectedDisconnect || this._reading) {
        this._reading = false;
        this._monitoring = false;
        this.mode = "disconnected";
        try { if (this.reader) this.reader.releaseLock(); } catch (_) {}
        try { if (this.writer) this.writer.releaseLock(); } catch (_) {}
        try { if (this.port) await this.port.close(); } catch (_) {}
        this.reader = null;
        this.writer = null;
        this.port = null;
      }
    }

    async _cleanupFailedConnect() {
      this._reading = false;
      this._monitoring = false;
      this._monitorRxBuffer = "";
      this._monitorOnFrame = null;
      this._monitorFilters = [];
      this._frameSink = null;
      if (this._cmdWaiter) {
        this._resolveCmdWaiter({ ok: false, nack: false, timeout: false, line: "" });
      }
      this.mode = "disconnected";
      try { if (this.reader) { await this.reader.cancel(); this.reader.releaseLock(); } } catch (_) {}
      try { if (this.writer) this.writer.releaseLock(); } catch (_) {}
      try { if (this.port) await this.port.close(); } catch (_) {}
      this.reader = null;
      this.writer = null;
      this.port = null;
    }

    async connect(opts = {}) {
      const optsObj = typeof opts === "object" && opts !== null ? opts : { baudRate: Number(opts) || 115200 };
      const interfaceType = optsObj.interfaceType || "serial";
      if (interfaceType !== "serial") {
        return { ok: false, message: "SLCAN directo usa Web Serial; para TCP/Wi-Fi seleccione Modo SLCAN en Wi-Fi Bridge." };
      }
      const nav = global.navigator || (typeof navigator !== "undefined" ? navigator : null);
      if (!nav?.serial) {
        return { ok: false, message: "Su navegador no soporta Web Serial. Use Chrome o Edge." };
      }
      const baudRate = Number(optsObj.baudRate) || 115200;
      const canBaud = Number(optsObj.canBaud) || 500;
      const listenOnly = Boolean(optsObj.listenOnly);
      const baudCmd = OBDCore.SLCAN_BAUD_CMDS?.[canBaud] || "S6";
      const openCmd = listenOnly ? "L" : "O";
      try {
        this.port = await nav.serial.requestPort();
        await this.port.open({ baudRate });
        this.writer = this.port.writable.getWriter();
        this.reader = this.port.readable.getReader();
        this._rxBuffer = "";
        this._reading = true;
        this._readLoop();

        await this._sendCmdExpectAck("C", 250);
        const verRes = await this._sendCmdExpectAck("V", 300);
        const fwVersion = verRes.ok && verRes.line ? verRes.line : "";
        const baudRes = await this._sendCmdExpectAck(baudCmd, 450);
        if (!baudRes.ok) {
          const reason = baudRes.nack
            ? `El adaptador rechazó ${baudCmd} (${canBaud} kbps).`
            : (baudRes.error || `Sin respuesta ACK al configurar ${baudCmd} (${canBaud} kbps). Verifica baud serial (${baudRate}) o que el adaptador esté en modo SLCAN.`);
          await this._cleanupFailedConnect();
          return { ok: false, message: `Handshake SLCAN fallido: ${reason}` };
        }
        const openRes = await this._sendCmdExpectAck(openCmd, 450);
        if (!openRes.ok) {
          const reason = openRes.nack
            ? `El adaptador rechazó ${openCmd} (${listenOnly ? "solo escucha" : "TX/RX"}).`
            : (openRes.error || `Sin respuesta ACK al abrir el bus CAN (${openCmd}).`);
          await this._cleanupFailedConnect();
          return { ok: false, message: `Handshake SLCAN fallido: ${reason}` };
        }

        this.mode = "slcan";
        this.dialect = "slcan";
        this.listenOnly = listenOnly;
        this.baudRate = baudRate;
        this.canBaud = canBaud;
        this.busProtocol = "SLCAN";
        this.busState = listenOnly ? "OK_LISTEN_ONLY" : "OK_CAN_OPEN";
        this.adapterVersion = fwVersion ? `SLCAN ${fwVersion}` : "SLCAN (Lawicel)";
        this.protocol = listenOnly
          ? `SLCAN Pasivo ${canBaud} kbps (L)`
          : `SLCAN ${canBaud} kbps (O)`;
        return {
          ok: true,
          dialect: "slcan",
          listenOnly,
          canBaud,
          adapterVersion: this.adapterVersion,
          message: `Conectado ${this.protocol} @ ${baudRate} baud`,
        };
      } catch (err) {
        await this._cleanupFailedConnect();
        return { ok: false, message: `Error SLCAN Serial: ${err?.message || err}` };
      }
    }

    _matchesExpectedRx(rxId, txId) {
      const rxUp = String(rxId || "").toUpperCase();
      if (this._currentRxId) return rxUp === this._currentRxId;
      if (txId === "7DF") {
        const n = parseInt(rxUp, 16);
        return !Number.isNaN(n) && n >= 0x7E8 && n <= 0x7EF;
      }
      if (txId === "18DB33F1") {
        return rxUp.startsWith("18DAF1");
      }
      const txNum = parseInt(txId, 16);
      const rxNum = parseInt(rxUp, 16);
      if (!Number.isNaN(txNum) && !Number.isNaN(rxNum) && txId.length <= 3) {
        return rxNum === txNum + 8;
      }
      return rxUp !== txId;
    }

    _derivePhysicalTxForRx(rxId, txId) {
      if (txId !== "7DF" && txId !== "18DB33F1") return txId;
      if (rxId.length === 8 && rxId.startsWith("18DAF1")) {
        return `18DA${rxId.slice(6, 8)}F1`;
      }
      const n = parseInt(rxId, 16);
      if (!Number.isNaN(n) && n >= 0x7E8 && n <= 0x7EF) {
        return (n - 8).toString(16).toUpperCase().padStart(3, "0");
      }
      return txId;
    }

    async sendAT(cmd, timeoutMs = 1500) {
      if (this.mode === "disconnected" || !this.writer) return "";
      const rawCmd = String(cmd || "").trim().toUpperCase();
      if (!rawCmd) return "";

      if (rawCmd.startsWith("AT") || rawCmd.startsWith("ST")) {
        if (rawCmd.startsWith("ATSH")) {
          this._currentTxId = rawCmd.slice(4).trim().replace(/^0X/i, "") || "7DF";
          return "OK";
        }
        if (rawCmd.startsWith("ATCRA")) {
          this._currentRxId = rawCmd.slice(5).trim().replace(/^0X/i, "");
          return "OK";
        }
        if (rawCmd === "ATAR") {
          this._currentRxId = "";
          return "OK";
        }
        if (rawCmd === "ATZ" || rawCmd === "ATI") return this.adapterVersion || "SLCAN (Lawicel)";
        if (rawCmd === "ATDP") return this.protocol || `SLCAN ${this.canBaud} kbps`;
        if (rawCmd === "ATDPN") return this._currentTxId.length > 3 ? "7" : "6";
        if (rawCmd === "ATRV") return "";
        if (rawCmd.startsWith("ATSP") || rawCmd.startsWith("STP")) {
          this.busProtocol = OBDCore.normalizeBusProtocol ? (OBDCore.normalizeBusProtocol(rawCmd) || this.busProtocol) : rawCmd;
          return "OK";
        }
        return "OK";
      }

      if (this.listenOnly) {
        return "LISTEN_ONLY";
      }

      const compact = rawCmd.replace(/\s+/g, "");
      if (!/^[0-9A-F]+$/.test(compact) || compact.length < 2 || compact.length % 2 !== 0) {
        return "";
      }
      const reqBytes = [];
      for (let i = 0; i < compact.length; i += 2) {
        reqBytes.push(parseInt(compact.slice(i, i + 2), 16));
      }

      const txId = (this._currentTxId || this.activeTxId || "7DF").replace(/^0X/i, "").toUpperCase();
      const extended = txId.length > 3;
      const padded = [reqBytes.length, ...reqBytes.slice(0, 7)];
      while (padded.length < 8) padded.push(0x00);
      const encodedTx = OBDCore.encodeSlcanFrame(txId, padded, extended);

      const collected = [];
      const activeMultiframe = new Map();
      const effTimeout = Math.max(80, Math.min(timeoutMs || 500, 3000));

      return new Promise(async (resolve) => {
        let settled = false;
        let idleTimer = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(overallTimer);
          if (idleTimer) clearTimeout(idleTimer);
          this._frameSink = null;
          if (!collected.length) {
            resolve("NO DATA");
            return;
          }
          const outLines = collected.map((fr) => {
            const hex = fr.payload_hex || (fr.data || []).map((b) => (
              typeof b === "number" ? b.toString(16).toUpperCase().padStart(2, "0") : String(b).toUpperCase().padStart(2, "0")
            )).join(" ");
            return `${fr.can_id} ${hex}`;
          });
          resolve(outLines.join("\n"));
        };

        const overallTimer = setTimeout(finish, effTimeout);
        const scheduleIdleFinish = (delayMs) => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(finish, delayMs);
        };

        this._frameSink = (fr) => {
          if (!this._matchesExpectedRx(fr.can_id, txId)) return;
          const d = (fr.data || []).map((b) => (typeof b === "number" ? b : parseInt(String(b), 16)));
          if (!d.length || Number.isNaN(d[0])) return;
          collected.push(fr);

          const pci = d[0] & 0xF0;
          if (pci === 0x10 && d.length >= 2) {
            const totalLen = ((d[0] & 0x0F) << 8) | d[1];
            const received = d.length - 2;
            activeMultiframe.set(fr.can_id, { totalLen, received });
            const fcTxId = this._derivePhysicalTxForRx(fr.can_id, txId);
            const fcFrame = OBDCore.encodeSlcanFrame(fcTxId, [0x30, 0x00, 0x00, 0, 0, 0, 0, 0], fcTxId.length > 3);
            this._writeLine(fcFrame).catch(() => {});
            scheduleIdleFinish(Math.min(180, effTimeout));
            return;
          }
          if (pci === 0x20 && activeMultiframe.has(fr.can_id)) {
            const st = activeMultiframe.get(fr.can_id);
            st.received += Math.max(0, d.length - 1);
            if (st.received >= st.totalLen) {
              activeMultiframe.delete(fr.can_id);
              if (activeMultiframe.size === 0) {
                scheduleIdleFinish(txId === "7DF" ? 15 : 4);
                return;
              }
            }
            scheduleIdleFinish(Math.min(150, effTimeout));
            return;
          }

          if (activeMultiframe.size === 0) {
            scheduleIdleFinish(txId === "7DF" ? 15 : 4);
          }
        };

        try {
          await this._writeLine(encodedTx);
        } catch {
          finish();
        }
      });
    }

    async pollIds(targetIds, profileSignals = null) {
      if (this._monitoring || this.listenOnly) {
        return;
      }
      return super.pollIds(targetIds, profileSignals);
    }

    async sendRaw(cmd) {
      const clean = String(cmd || "").trim();
      if (!clean) return { ok: false, cmd: "", raw: "(comando vacío)" };
      if (this.mode === "disconnected" || !this.writer) {
        return { ok: false, cmd: clean, raw: "(SLCAN no conectado)" };
      }
      if (/^(?:[VvNFCLO]|S[0-8]|[tTrR][0-9A-Fa-f]+)$/.test(clean)) {
        if (this.listenOnly && /^[tTrRO]/.test(clean)) {
          return { ok: false, cmd: clean, raw: "BLOCKED: Canal abierto en solo escucha (L). Cambia a TX/RX para transmitir." };
        }
        const ack = await this._sendCmdExpectAck(clean, 450);
        if (ack.ok) {
          if (clean === "L") {
            this.listenOnly = true;
            this.protocol = `SLCAN Pasivo ${this.canBaud} kbps (L)`;
          } else if (clean === "O") {
            this.listenOnly = false;
            this.protocol = `SLCAN ${this.canBaud} kbps (O)`;
          }
          return { ok: true, cmd: clean, raw: ack.line || "ACK (\\r)" };
        }
        return { ok: false, cmd: clean, raw: ack.nack ? "NACK (\\x07)" : (ack.error || "TIMEOUT") };
      }
      if (this.listenOnly) {
        return { ok: false, cmd: clean, raw: "LISTEN_ONLY: Transmisión bloqueada en modo solo escucha (L)." };
      }
      return super.sendRaw(clean);
    }

    supportsPassiveBusMonitor() {
      return true;
    }

    async startBusMonitor(opts = {}) {
      if (this.mode === "disconnected" || !this.writer) {
        return { ok: false, error: "SLCAN no está conectado" };
      }
      this._monitorFilters = (opts.filterIds || opts.filter_ids || [])
        .map((x) => String(x || "").trim().toUpperCase().replace(/^0X/, ""))
        .filter(Boolean);
      this._monitorOnFrame = typeof opts.onFrame === "function" ? opts.onFrame : null;
      this._monitorCount = 0;
      this._monitorStartedAt = Date.now() / 1000;
      this._monitoring = true;
      return { ok: true, status: this.getBusMonitorStatus() };
    }

    async stopBusMonitor() {
      this._monitoring = false;
      this._monitorOnFrame = null;
      this._monitorFilters = [];
      return { ok: true, status: this.getBusMonitorStatus() };
    }

    async disconnect() {
      this._monitoring = false;
      this._monitorOnFrame = null;
      if (this.writer) {
        try {
          await this._writeLine("C");
          await new Promise((r) => setTimeout(r, 10));
        } catch {
          // Ignore close write errors
        }
      }
      this._reading = false;
      this.mode = "disconnected";
      this._frameSink = null;
      if (this._cmdWaiter) {
        this._resolveCmdWaiter({ ok: false, nack: false, timeout: false, line: "" });
      }
      try { if (this.reader) { await this.reader.cancel(); this.reader.releaseLock(); } } catch (_) {}
      try { if (this.writer) this.writer.releaseLock(); } catch (_) {}
      try { if (this.port) await this.port.close(); } catch (_) {}
      this.reader = null;
      this.writer = null;
      this.port = null;
    }
  }

  /** Driver 3: Simulador Demo Multi-Vehículo y Multi-Módulo (100% client-side) */
  class DemoTransport extends DirectELMEngine {
    constructor(vehicleSlug = null) {
      super();
      this.mode = "demo";
      this.startTs = Date.now();
      this.vehicleSlug = vehicleSlug || OBDCore.ProfileStore?.getActiveVehicleSlug() || "generic_obd2";
      this.adapterVersion = "Simulador Multi-Protocolo ELM327 v2.1";
      this.protocol = "ISO 15765-4 CAN (11-bit 500 kbps)";
      this.batteryVoltage = 14.2;
      this.lastPollMs = 18;
      this.demoDpfRegen = false;
      this.demoDpfStartTime = null;
      this.demoSootMass = 78.5;
      this.demoDtcCleared = false;
      this._demoAth1 = false;
      this._demoTx = "7DF";
      this._demoRx = "";
      this._demoBusProtocol = "ATSP6";
      this._demoCp = "18";
      this._demoIia = "";
      this._demoSession = "01";
    }

    setVehicleSlug(slug) {
      this.vehicleSlug = slug || "generic_obd2";
      const v = OBDCore.ProfileStore?.getVehicle(this.vehicleSlug);
      this.adapterVersion = `Simulador: ${v ? v.name : this.vehicleSlug}`;
    }

    _isMusso() {
      return String(this.vehicleSlug || "").includes("musso");
    }

    _isGasoline() {
      const v = OBDCore.ProfileStore?.getVehicle(this.vehicleSlug);
      return v?.fuel_type === "gasoline";
    }

    toggleDemoDpfRegen() {
      this.demoDpfRegen = !this.demoDpfRegen;
      if (this.demoDpfRegen) {
        this.demoDpfStartTime = Date.now();
      } else {
        this.demoSootMass = 78.5;
      }
      _tlog("info", "transports", "demo_dpf_regen_toggled", `Demo DPF regen ${this.demoDpfRegen ? "started" : "stopped"}`, {
        demoDpfRegen: this.demoDpfRegen,
        vehicleSlug: this.vehicleSlug,
      });
      return this.demoDpfRegen;
    }

    async connect(options = {}) {
      if (options.vehicleSlug) this.setVehicleSlug(options.vehicleSlug);
      else this.setVehicleSlug(this.vehicleSlug || OBDCore.ProfileStore?.getActiveVehicleSlug() || "generic_obd2");
      this.mode = "demo";
      this.startTs = Date.now();
      return { ok: true, message: "Modo Simulador Demo iniciado (100% en navegador)" };
    }

    async disconnect() {
      if (this._monitoring) {
        await this.stopBusMonitor();
      }
      this.mode = "disconnected";
    }

    supportsPassiveBusMonitor() {
      return true;
    }

    async startBusMonitor(opts = {}) {
      if (this.mode === "disconnected") {
        return { ok: false, error: "Simulador Demo desconectado" };
      }
      if (this._monitoring) {
        await this.stopBusMonitor();
      }
      this._monitorFilters = (opts.filterIds || opts.filter_ids || [])
        .map((x) => String(x || "").trim().toUpperCase().replace(/^0X/, ""))
        .filter(Boolean);
      this._monitorOnFrame = typeof opts.onFrame === "function" ? opts.onFrame : null;
      this._monitorCount = 0;
      this._monitorStartedAt = Date.now() / 1000;
      this._monitoring = true;
      let seq = 0;
      const emitSample = () => {
        if (!this._monitoring || this.mode === "disconnected") return;
        seq += 1;
        const t = (Date.now() - this.startTs) / 1000;
        const rpmByte = Math.min(255, Math.max(20, Math.round(90 + 40 * Math.sin(t))));
        const samples = [
          { can_id: "0CF", data: ["80", rpmByte.toString(16).toUpperCase().padStart(2, "0"), "34", "00", "FF", "1A", "2B", "3C"] },
          { can_id: "180", data: ["00", "01", ((100 + (seq % 40)) & 0xff).toString(16).toUpperCase().padStart(2, "0"), "00", "00", "00", "00", "00"] },
          { can_id: "240", data: ["45", "12", "00", "00", "88", "00", "00", "00"] },
        ];
        const pick = samples[seq % samples.length];
        this._pushMonitorFrame({
          can_id: pick.can_id,
          extended: false,
          dlc: pick.data.length,
          data: pick.data,
          payload_hex: pick.data.join(" "),
          raw: `${pick.can_id} ${pick.data.join(" ")}`,
        }, "demo_monitor");
      };
      emitSample();
      this._demoMonitorTimer = setInterval(emitSample, 55);
      return { ok: true, command: "DEMO_ATMA", status: this.getBusMonitorStatus() };
    }

    async stopBusMonitor() {
      if (this._demoMonitorTimer) {
        clearInterval(this._demoMonitorTimer);
        this._demoMonitorTimer = null;
      }
      this._monitoring = false;
      this._monitorOnFrame = null;
      this._monitorFilters = [];
      return { ok: true, status: this.getBusMonitorStatus() };
    }

    _formatIsotpAth1(rxId, payloadHex) {
      const n = payloadHex.length;
      if (n <= 7) {
        const padded = [...payloadHex, ...Array(7 - n).fill("00")];
        return `${rxId} ${n.toString(16).toUpperCase().padStart(2, "0")} ${padded.slice(0, 7).join(" ")}`;
      }
      const lines = [];
      const lenHi = (0x10 | ((n >> 8) & 0x0f)).toString(16).toUpperCase().padStart(2, "0");
      const lenLo = (n & 0xff).toString(16).toUpperCase().padStart(2, "0");
      lines.push(`${rxId} ${lenHi} ${lenLo} ${payloadHex.slice(0, 6).join(" ")}`);
      let idx = 6;
      let seq = 1;
      while (idx < n) {
        const chunk = payloadHex.slice(idx, idx + 7);
        while (chunk.length < 7) chunk.push("00");
        lines.push(`${rxId} 2${(seq & 0x0f).toString(16).toUpperCase()} ${chunk.join(" ")}`);
        idx += 7;
        seq += 1;
      }
      return lines.join("\n");
    }

    _formatKwpAth1(rxId, payloadHex) {
      const n = payloadHex.length;
      const fmt = 0x80 | (n & 0x3f);
      const src = parseInt(String(rxId || "10"), 16) & 0xff;
      const frame = [fmt, 0xf1, src, ...payloadHex.map((b) => parseInt(b, 16))];
      const cs = frame.reduce((a, b) => a + b, 0) & 0xff;
      frame.push(cs);
      return frame.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
    }

    _simulateRaw(cmd) {
      const c = String(cmd || "").trim().toUpperCase();
      const cCompact = c.replace(/\s+/g, "");

      if (cCompact === "ATZ") {
        this._demoAth1 = false;
        this._demoTx = "7DF";
        this._demoRx = "";
        this._demoBusProtocol = "ATSP6";
        this._demoCp = "18";
        this._demoIia = "";
        this._demoSession = "01";
        return "ELM327 v2.1 (Simulador OBD2 Studio)";
      }
      if (["ATE0", "ATL0", "ATCAF1", "ATAL"].includes(cCompact) || cCompact.startsWith("ATST") || cCompact.startsWith("ATSW")) return "OK";
      if (OBDCore.BUS_PROTOCOLS?.[cCompact]) {
        this._demoBusProtocol = cCompact;
        return "OK";
      }
      if (cCompact === "ATI") return "ELM327 v2.1";
      if (cCompact === "STI") return "?";
      if (cCompact === "ATFI" || cCompact === "ATSI") return "BUS INIT: ...OK";
      if (cCompact === "ATH1") { this._demoAth1 = true; return "OK"; }
      if (cCompact === "ATH0") { this._demoAth1 = false; return "OK"; }
      if (cCompact.startsWith("ATIIA")) { this._demoIia = cCompact.slice(5) || "10"; return "OK"; }
      if (cCompact.startsWith("ATCP")) { this._demoCp = cCompact.slice(4) || "18"; return "OK"; }
      if (cCompact.startsWith("ATSH")) { this._demoTx = cCompact.slice(4) || "7DF"; return "OK"; }
      if (cCompact === "ATAR") { this._demoRx = ""; return "OK"; }
      if (cCompact.startsWith("ATCRA")) { this._demoRx = cCompact.slice(5); return "OK"; }
      if (cCompact === "ATRV") return `${this.batteryVoltage || 14.2}V`;
      if (cCompact === "ATDP") return "AUTO, ISO 15765-4 (CAN 11/500)";
      if (cCompact === "ATDPN") {
        const bp = this._demoBusProtocol || "ATSP6";
        const num = bp.startsWith("ATSP") ? bp.slice(4) : bp.slice(3);
        return `A${num || "6"}`;
      }

      const isMusso = this._isMusso();
      const isDiesel = this._isMusso() || (OBDCore.ProfileStore?.getVehicle(this.vehicleSlug)?.fuel_type === "diesel");
      const tx = this._demoTx || "7DF";
      const bp = this._demoBusProtocol || "ATSP6";
      const isKwp = ["ATSP3", "ATSP4", "ATSP5"].includes(bp) || (tx.length === 6 && tx.startsWith("81"));
      const is29Bit = !isKwp && (["ATSP7", "ATSP9"].includes(bp) || tx.length === 6);

      let rxId = null;
      if (isKwp) {
        const target = (tx.length === 6 && tx.startsWith("81")) ? tx.slice(2, 4) : (this._demoIia || tx);
        if (target !== "10") return "NO DATA";
        rxId = "10";
      } else if (is29Bit) {
        const fullTx = tx.length === 6 ? `${this._demoCp}${tx}` : tx;
        if (fullTx === "18DB33F1" || fullTx === "18DA10F1") rxId = "18DAF110";
        else if (fullTx === "18DA18F1" && isMusso) rxId = "18DAF118";
        else return "NO DATA";
      } else {
        if (tx === "7E1") rxId = "7E9";
        else if (tx === "7D0") rxId = "7D8";
        else if (tx === "7E0" || tx === "7DF") rxId = "7E8";
        else return "NO DATA";
        if (tx === "7E1" && !isMusso) return "NO DATA";
      }

      if (!isKwp && this._demoRx && this._demoRx !== rxId) return "NO DATA";

      const wrap = (payloadHex) => {
        if (isKwp) {
          if (this._demoAth1) return this._formatKwpAth1(rxId, payloadHex);
          return payloadHex.join(" ");
        }
        if (this._demoAth1) return this._formatIsotpAth1(rxId, payloadHex);
        if (payloadHex.length <= 7) return payloadHex.join(" ");
        const lines = [payloadHex.length.toString(16).toUpperCase().padStart(3, "0")];
        for (let i = 0; i < payloadHex.length; i += 7) {
          lines.push(`${Math.floor(i / 7)}: ${payloadHex.slice(i, i + 7).join(" ")}`);
        }
        return lines.join("\n");
      };

      const asciiHex = (txt) => Array.from(txt).map((ch) => ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));

      if (isKwp) {
        if (cCompact === "1A80") return wrap(["5A", "80", ...asciiHex("KWP2000-ECM-01")]);
        if (cCompact === "1A90") return wrap(["5A", "90", ...asciiHex("1HGCM82633A004352")]);
        if (cCompact === "1081" || cCompact === "1001" || cCompact === "1003") return wrap(["50", cCompact.slice(2)]);
      }

      if (cCompact === "0902") {
        const vin = isMusso ? "KPA2022MUSSOD2201" : "1HGCM82633A004352";
        return wrap(["49", "02", "01", ...asciiHex(vin)]);
      }
      if (cCompact === "0904") {
        const cal = isMusso ? "DCM62AP-SY22-CAL" : "GENERIC-CAL-01";
        return wrap(["49", "04", "01", ...asciiHex(cal)]);
      }
      if (cCompact === "0906") {
        const cvn = isMusso ? ["A3", "4F", "91", "C2"] : ["4B", "82", "19", "04"];
        return wrap(["49", "06", "01", ...cvn]);
      }
      if (cCompact === "0908") {
        return wrap([
          "49", "08", "10",
          "01", "20", "02", "45",
          "00", "FA", "01", "10",
          "00", "00", "00", "00",
          "01", "04", "01", "18",
          "00", "00", "00", "00",
          "00", "E8", "01", "02",
          "00", "00", "00", "00",
          "00", "DC", "00", "F8",
        ]);
      }
      if (cCompact === "090A") {
        const ecuName = isMusso ? "ECM-DelphiDCM62AP" : "ECM-EngineControl";
        return wrap(["49", "0A", "01", ...asciiHex(ecuName)]);
      }

      if (cCompact === "1001" || cCompact === "1003") {
        this._demoSession = cCompact.slice(2);
        return wrap(["50", cCompact.slice(2), "00", "32", "01", "F4"]);
      }
      if (cCompact === "3E00" || cCompact === "3E80") {
        return wrap(["7E", "00"]);
      }

      if (cCompact.startsWith("22") && cCompact.length === 6) {
        const did = cCompact.slice(2);
        if (rxId === "7E8" || rxId === "18DAF110") {
          if (did === "F186") return wrap(["62", "F1", "86", this._demoSession || "01"]);
          if (did === "F18B") return wrap(["62", "F1", "8B", "20", "22", "04", "18"]);
          const map = {
            F180: isMusso ? "BOOT-DCM62-100" : "BOOT-GEN-01",
            F181: isMusso ? "APP-D22DTR-2204" : "APP-GEN-01",
            F187: (isMusso && rxId === "7E8") ? "DCM62AP-SY22" : (rxId === "18DAF110" ? "ECU-29BIT-01" : "GEN-ECU-001"),
            F188: isMusso ? "SW-D22DTR-01" : "SW-GEN-01",
            F189: isMusso ? "V2.4.18-R04" : "V1.0.0",
            F18A: isMusso ? "DELPHI" : "OEM-SUPPLIER",
            F18C: isMusso ? "SN202204881" : "SN0000001",
            F190: isMusso ? "KPA2022MUSSOD2201" : "1HGCM82633A004352",
            F191: isMusso ? "HW-DCM62AP-R2" : "HW-GEN-01",
            F194: isMusso ? "DELPHI-DCM62" : "OEM-STD",
            F195: isMusso ? "V2.4.18" : "V1.0.0",
            F197: (isMusso && rxId === "7E8") ? "Delphi DCM6.2AP" : (rxId === "18DAF110" ? "ECM 29-bit Demo" : "Generic Engine ECM"),
            F19E: isMusso ? "ODX_DCM62AP_Q200" : "ODX_GEN_ECM_01",
          };
          if (map[did]) return wrap(["62", did.slice(0, 2), did.slice(2), ...asciiHex(map[did])]);
          return wrap(["7F", "22", "31"]);
        }
        if (rxId === "7E9" || rxId === "18DAF118") {
          if (did === "F186") return wrap(["62", "F1", "86", this._demoSession || "01"]);
          if (did === "F187") return wrap(["62", "F1", "87", ...asciiHex("TCM-6AT-MUSSO")]);
          if (did === "F197") return wrap(["62", "F1", "97", ...asciiHex("6AT Transmission TCU")]);
          if (did === "F190") return wrap(["62", "F1", "90", ...asciiHex("KPA2022MUSSOD2201")]);
          return wrap(["7F", "22", "31"]);
        }
        if (rxId === "7D8") {
          const absMap = {
            F187: "ABS-ESP-MK100",
            F197: "ABS/ESP Controller",
            F190: isMusso ? "KPA2022MUSSOD2201" : "1HGCM82633A004352",
          };
          if (absMap[did]) return wrap(["62", did.slice(0, 2), did.slice(2), ...asciiHex(absMap[did])]);
          return wrap(["7F", "22", "31"]);
        }
      }

      if (cCompact.startsWith("1902")) {
        if ((rxId === "7E8" || rxId === "18DAF110") && !this.demoDtcCleared) {
          return wrap(["59", "02", "AF", "02", "99", "00", "2F"]);
        }
        return wrap(["59", "02", "AF"]);
      }
      if (cCompact.startsWith("1904")) {
        if ((rxId === "7E8" || rxId === "18DAF110") && !this.demoDtcCleared) {
          return wrap([
            "59", "04", "02", "99", "00", "2F",
            "01", "03",
            "F4", "0C", "26", "48",
            "F4", "0D", "52",
            "F4", "05", "84",
          ]);
        }
        const b1 = cCompact.length >= 10 ? cCompact.slice(4, 6) : "02";
        const b2 = cCompact.length >= 10 ? cCompact.slice(6, 8) : "99";
        const b3 = cCompact.length >= 10 ? cCompact.slice(8, 10) : "00";
        return wrap(["59", "04", b1, b2, b3, "00"]);
      }
      if (cCompact.startsWith("1906")) {
        if ((rxId === "7E8" || rxId === "18DAF110") && !this.demoDtcCleared) {
          return wrap(["59", "06", "02", "99", "00", "2F", "01", "03", "0A", "01"]);
        }
        const b1 = cCompact.length >= 10 ? cCompact.slice(4, 6) : "02";
        const b2 = cCompact.length >= 10 ? cCompact.slice(6, 8) : "99";
        const b3 = cCompact.length >= 10 ? cCompact.slice(8, 10) : "00";
        return wrap(["59", "06", b1, b2, b3, "00"]);
      }
      if (cCompact.startsWith("14")) {
        this.demoDtcCleared = true;
        return wrap(["54"]);
      }

      if (["0100", "0120", "0140", "0160", "0180"].includes(cCompact)) {
        return wrap(["41", cCompact.slice(2), "BE", "3F", "A8", "13"]);
      }
      if (cCompact === "0101") {
        const byteA = this.demoDtcCleared ? "00" : "81";
        if (isDiesel) {
          return wrap(["41", "01", byteA, "0F", "EB", this.demoDtcCleared ? "40" : "00"]);
        }
        return wrap(["41", "01", byteA, "07", "E5", this.demoDtcCleared ? "04" : "00"]);
      }
      if (cCompact === "0141") {
        return wrap(isDiesel ? ["41", "41", "00", "0F", "EB", "20"] : ["41", "41", "00", "07", "E5", "04"]);
      }
      if (cCompact === "0103") return wrap(["41", "03", "02", "00"]);
      if (cCompact === "0105") return wrap(["41", "05", "7C"]);
      if (cCompact === "0106") return wrap(["41", "06", "83"]);
      if (cCompact === "0107") return wrap(["41", "07", "7E"]);
      if (cCompact === "0108") return wrap(["41", "08", "82"]);
      if (cCompact === "0109") return wrap(["41", "09", "7F"]);
      if (cCompact === "010C") return wrap(["41", "0C", "0C", "E4"]);
      if (cCompact === "010D") return wrap(["41", "0D", "00"]);
      if (cCompact === "010E") return wrap(["41", "0E", "9A"]);
      if (cCompact === "0104") return wrap(["41", "04", "31"]);
      if (cCompact === "010B") return wrap(["41", "0B", "65"]);
      if (cCompact === "010F") return wrap(["41", "0F", "43"]);
      if (cCompact === "0114") return wrap(["41", "14", "8C", "80"]);
      if (cCompact === "0115") return wrap(["41", "15", "82", "FF"]);
      if (cCompact === "0121") return wrap(this.demoDtcCleared ? ["41", "21", "00", "00"] : ["41", "21", "00", "2A"]);
      if (cCompact === "0123") return wrap(["41", "23", "0A", "8C"]);
      if (cCompact === "0124") return wrap(["41", "24", "80", "00", "80", "00"]);
      if (cCompact === "0130") return wrap(["41", "30", this.demoDtcCleared ? "03" : "1E"]);
      if (cCompact === "0131") return wrap(this.demoDtcCleared ? ["41", "31", "00", "0C"] : ["41", "31", "01", "F4"]);
      if (cCompact === "0134") return wrap(["41", "34", "7F", "D0", "80", "00"]);
      if (cCompact === "0146") return wrap(["41", "46", "3D"]);
      if (cCompact === "014D") return wrap(this.demoDtcCleared ? ["41", "4D", "00", "00"] : ["41", "4D", "00", "55"]);
      if (cCompact === "014E") return wrap(this.demoDtcCleared ? ["41", "4E", "00", "19"] : ["41", "4E", "03", "E8"]);
      if (cCompact === "0151") return wrap(["41", "51", isDiesel ? "04" : "01"]);
      if (cCompact === "0600") return wrap(["46", "00", "C0", "00", "00", "00"]);
      if (cCompact === "0601") {
        if (isDiesel) {
          return wrap(["46", "01", "05", "10", "00", "28", "00", "00", "00", "78", "B2", "01", "2C", "00", "50", "00", "00", "01", "90"]);
        }
        return wrap(["46", "01", "05", "10", "00", "2D", "00", "00", "00", "78", "01", "07", "0B", "02", "BC", "00", "64", "03", "84"]);
      }
      if (cCompact === "0602") {
        return wrap(["46", "02", "07", "0B", "02", "58", "00", "64", "03", "84"]);
      }
      if (cCompact === "020200") return wrap(["42", "02", "00", "02", "99"]);
      if (cCompact === "03") return wrap(this.demoDtcCleared ? ["43", "00"] : ["43", "01", "02", "99"]);
      if (cCompact === "07") return wrap(["47", "00"]);
      if (cCompact === "0A") return wrap(["4A", "00"]);
      if (cCompact === "04") {
        this.demoDtcCleared = true;
        return wrap(["44"]);
      }
      return "NO DATA";
    }

    async _sendTracked(cmd, _timeoutMs = 1500, ctx = {}) {
      const raw = this._simulateRaw(cmd);
      this._logBus(cmd, raw, ctx.latencyMs || 10, ctx);
      return raw;
    }

    async sendAT(cmd, timeoutMs = 1500, delayMs = 0) {
      return this._enqueue(() => this._sendTracked(cmd, timeoutMs, { delayMs }));
    }

    async _restoreFunctionalBusDirect() {
      this._resetDemoBus();
    }

    async discoverEcus(scanMode = "powertrain_11bit", busProtocol = null, timeoutMs = 400) {
      const effTimeout = typeof scanMode === "number" ? scanMode : (timeoutMs || 400);
      const res = await super.discoverEcus(scanMode, busProtocol, timeoutMs);
      this._resetDemoBus();
      await sleep(Math.min(180, Math.round(effTimeout / 4)));
      return res;
    }

    _resetDemoBus() {
      this._demoBusProtocol = "ATSP6";
      this._demoTx = "7DF";
      this._demoRx = "";
      this._demoCp = "18";
      this._demoIia = "";
      this._demoSession = "01";
      this.activeModuleCode = "ECM";
      this.activeTxId = "7DF";
      this.activeRxId = "";
    }

    async pollIds(targetIds, profileSignals = null) {
      const elapsed = (Date.now() - this.startTs) / 1000;
      const coolant = Math.min(87.5, 42.0 + elapsed * 0.45) + Math.sin(elapsed * 0.2) * 0.4;
      const wave = Math.max(0, Math.sin(elapsed * 0.35));
      const rev = wave > 0.65 ? (wave - 0.65) / 0.35 : 0;
      const isGas = this._isGasoline();

      const sim = {
        "0105": Math.round(coolant * 10) / 10,
        "0167": Math.round((coolant - 0.5) * 10) / 10,
        "015C": Math.round(Math.min(84, 38 + elapsed * 0.35) * 10) / 10,
        "016B": Math.round((78 + rev * 65) * 10) / 10,
        "010F": Math.round((27 + Math.sin(elapsed * 0.1) * 1.2) * 10) / 10,
        "0168": Math.round((29 + rev * 4) * 10) / 10,
        "0177": Math.round((31 + rev * 9) * 10) / 10,
        "0175": Math.round((165 + rev * 120) * 10) / 10,
        "0146": 21,
        "010B": isGas ? Math.round(34 + rev * 62) : Math.round(102 + rev * 42),
        "0133": 100,
        "0170_CMD": Math.round((109 + rev * 48) * 10) / 10,
        "0170_ACT": Math.round((102 + rev * 42) * 10) / 10,
        "0171": Math.round((72 - rev * 35) * 10) / 10,
        "0110": Math.round((isGas ? 3.1 + rev * 28 : 8.5 + rev * 36) * 100) / 100,
        "012C": Math.round(35 * (1 - rev) * 10) / 10,
        "012D": Math.round(Math.sin(elapsed * 0.5) * 1.8 * 10) / 10,
        "0111": Math.round((isGas ? 14 + rev * 60 : 84 + rev * 15) * 10) / 10,
        "014C": Math.round((isGas ? 14 + rev * 60 : 84 + rev * 15) * 10) / 10,
        ATRV: 14.2,
        "0142": 14.15,
        "012F": 64.5,
        "011F": Math.round(elapsed + 120),
        "0121": this.demoDtcCleared ? 0 : 42,
        "0130": this.demoDtcCleared ? 3 : 30,
        "0131": this.demoDtcCleared ? 12 : 500,
        "014D": this.demoDtcCleared ? 0 : 85,
        "014E": this.demoDtcCleared ? 25 : 1000,
        "0103": "Closed loop (O2 sensor feedback)",
        "0151": isGas ? "Gasoline" : "Diesel",
        "0106": Math.round(Math.sin(elapsed * 0.7) * 25) / 10,
        "0107": -1.6,
        "0108": Math.round(Math.sin(elapsed * 0.65) * 20) / 10,
        "0109": -0.8,
        "010E": Math.round((12.5 + rev * 14) * 10) / 10,
        "0114": Math.round((0.45 + Math.sin(elapsed * 2.5) * 0.35) * 1000) / 1000,
        "0115": 0.65,
        "0124": Math.round((1 + Math.sin(elapsed * 0.5) * 0.015) * 1000) / 1000,
        "0134": Math.round((1 + Math.cos(elapsed * 0.5) * 0.012) * 1000) / 1000,
        "010C": Math.round((isGas ? 720 + rev * 2400 : 780 + rev * 1750) + Math.sin(elapsed * 3) * 8),
        "010D": 0,
        "0104": Math.round((17.5 + rev * 32) * 10) / 10,
        "0149": Math.round((18.8 + rev * 24) * 10) / 10,
        "0123": isGas ? 38.0 : Math.round((265 + rev * 490) * 10) / 10,
        "015E": Math.round((0.9 + rev * 4.2) * 100) / 100,
        "0162": Math.round(12 + rev * 35),
        "0163": isGas ? 240 : 420,
        "017A": Math.round((1.4 + rev * 11.2) * 100) / 100,
        "017C_IN": Math.round((105 + rev * 90) * 10) / 10,
        "017C_OUT": Math.round((92 + rev * 72) * 10) / 10,
        "018C": Math.round((1.45 - rev * 0.25) * 1000) / 1000,
        "0178": Math.round((140 + rev * 110) * 10) / 10,
      };

      if (this.demoDpfRegen) {
        const elapsedRegen = (Date.now() - (this.demoDpfStartTime || Date.now())) / 1000;
        sim["017C_IN"] = Math.round((585 + Math.sin(elapsedRegen * 0.3) * 35) * 10) / 10;
        sim["017C_OUT"] = Math.round((615 + Math.sin(elapsedRegen * 0.35) * 25) * 10) / 10;
        sim["0178"] = Math.round((570 + Math.sin(elapsedRegen * 0.25) * 30) * 10) / 10;
        sim["017A"] = Math.round((14 + rev * 8) * 100) / 100;
        this.demoSootMass = Math.max(9.5, this.demoSootMass - 0.35);
        sim["018C"] = 1.12;
      }

      const list = profileSignals || OBDCore.ProfileStore?.getSignals(this.vehicleSlug) || [];
      const sigMap = new Map();
      for (const s of list) sigMap.set(s.signal_key, s);

      const timeStr = new Date().toTimeString().slice(0, 8);
      const ts = Date.now() / 1000;
      const recordSample = (id, value, raw = "SIM") => {
        this.latest[id] = { id, value, raw, ts, time: timeStr };
        if (!this.history[id]) this.history[id] = [];
        this.history[id].push({ t: timeStr, v: value });
        if (this.history[id].length > 180) this.history[id].shift();
      };

      let switched = false;
      try {
        for (const id of targetIds) {
          if (sim[id] !== undefined) {
            recordSample(id, sim[id], "SIM");
            continue;
          }
          const catMeta = OBDCore.CATALOG_BY_ID[id];
          const profMeta = sigMap.get(id);
          const cmd = String(profMeta?.command || catMeta?.pid || id).replace(/\s+/g, "").toUpperCase();
          const modCode = String(profMeta?.module_code || "ECM").trim().toUpperCase();
          const modDef = modCode !== "ECM"
            ? _normalizeModuleDef(OBDCore.ProfileStore?.getModule?.(modCode, this.vehicleSlug))
            : null;
          if (modDef && (modDef.tx_id || modDef.rx_id || modDef.bus_protocol)) {
            for (const sc of buildModuleSwitchCmds(modDef)) {
              this._simulateRaw(sc);
            }
            switched = true;
          } else if (switched) {
            this._resetDemoBus();
            switched = false;
          }
          const raw = this._simulateRaw(cmd);
          const decoded = _decodePolledSignal(cmd, raw, catMeta, profMeta);
          if (decoded) {
            recordSample(id, decoded.value, decoded.rawHex || raw);
          }
        }
      } finally {
        if (switched) this._resetDemoBus();
      }
      await sleep(20);
    }

    async readDTCs() {
      if (this.demoDtcCleared) {
        return {
          ok: true,
          mil_on: false,
          dtc_count: 0,
          confirmed: [],
          pending: [],
          permanent: [],
          monitors: { misfire: "OK", fuel_system: "OK", components: "OK", egr_vvt: "OK", dpf_pm: "OK" },
          freeze_frame: null,
          note: "Modo Demo: Memoria de fallas borrada (sin códigos activos).",
        };
      }
      return {
        ok: true,
        mil_on: true,
        dtc_count: 1,
        confirmed: [
          {
            code: "P0299",
            description: "Turbo / Supercargador - Presión de Sobrealimentación Baja (Underboost)",
          },
        ],
        pending: [],
        permanent: [],
        monitors: { misfire: "OK", fuel_system: "OK", components: "OK", egr_vvt: "OK", dpf_pm: "OK" },
        freeze_frame: {
          dtc: "P0299",
          description: "Turbo / Supercargador - Presión de Sobrealimentación Baja (Underboost)",
          params: {
            "RPM": "2450 RPM",
            "Velocidad": "82 km/h",
            "Refrigerante": "92 °C",
            "Carga Motor": "84.3%",
            "MAP Absoluta": "138 kPa",
            "Aire Admisión": "41 °C",
          },
          items: [
            { pid: "010C", name: "Revoluciones del Motor", short: "RPM", value: 2450, unit: "RPM", formatted: "2450 RPM" },
            { pid: "010D", name: "Velocidad del Vehículo", short: "Velocidad", value: 82, unit: "km/h", formatted: "82 km/h" },
            { pid: "0105", name: "Temp. Refrigerante (ECT)", short: "Refrigerante", value: 92, unit: "°C", formatted: "92 °C" },
            { pid: "0104", name: "Carga Calculada del Motor", short: "Carga Motor", value: 84.3, unit: "%", formatted: "84.3%" },
            { pid: "010B", name: "Presión Múltiple (MAP)", short: "MAP Absoluta", value: 138, unit: "kPa", formatted: "138 kPa" },
            { pid: "010F", name: "Temp. Aire Admisión (IAT)", short: "Aire Admisión", value: 41, unit: "°C", formatted: "41 °C" },
          ],
        },
        note: "Modo Demo: Falla simulada P0299 con Freeze Frame activa para comparación en vivo.",
      };
    }

    async clearDTCs() {
      this.demoDtcCleared = true;
      return { ok: true, message: "Modo Demo: Códigos limpiados correctamente." };
    }

    async readVehicleInfo() {
      const isMusso = this._isMusso();
      return {
        vin: isMusso ? "KPA2022MUSSOD2201" : "1HGCM82633A004352",
        cal_id: isMusso ? "DCM62AP-SY22-CAL" : "GENERIC-CAL-01",
        ecu_name: isMusso ? "ECM-DelphiDCM62AP" : "ECM-EngineControl",
        protocol: "ISO 15765-4 CAN (500 kbps)",
      };
    }

    async sendRaw(cmd) {
      const raw = this._simulateRaw(cmd);
      this._logBus(cmd, raw, 10);
      return { ok: true, cmd, raw: raw || "(sin respuesta)" };
    }
  }

  /** Driver 4: Bridge Local Python (Windows / Linux) con backend SQLite */
  class WiFiBridgeTransport extends DirectELMEngine {
    constructor(baseUrl = "http://127.0.0.1:8080") {
      super();
      this.baseUrl = baseUrl;
    }

    async _api(path, opts = {}) {
      const origin = (typeof window !== "undefined" && window.location && window.location.origin) || "";
      const url = (origin.startsWith("http://127.0.0.1") || origin.startsWith("http://localhost"))
        ? path
        : this.baseUrl + path;
      const res = await fetch(url, { headers: { "Content-Type": "application/json" }, ...opts });
      let data = null;
      try {
        data = await res.json();
      } catch (_) {
        data = null;
      }
      const errMsg = String(data?.error || data?.message || "");
      const isNotFoundMsg = /not found|endpoint no encontrado|unsupported/i.test(errMsg);
      if (!res.ok) {
        const isUnsupportedStatus = res.status === 404 || res.status === 405 || res.status === 501 || res.status === undefined;
        _tlog(
          isUnsupportedStatus ? "debug" : "warn",
          "transports",
          "bridge_http_error",
          `Bridge HTTP ${res.status || "error"} on ${path}: ${errMsg || "request failed"}`,
          { path, status: res.status, unsupported: isUnsupportedStatus }
        );
        if (isUnsupportedStatus || res.status >= 500 || !data || isNotFoundMsg) {
          const err = new Error(errMsg || `HTTP ${res.status || "error"}`);
          err.status = res.status;
          err.data = data;
          err.unsupported = isUnsupportedStatus || isNotFoundMsg;
          throw err;
        }
      }
      return data;
    }

    _isUnsupportedResponse(res) {
      if (!res) return true;
      if (res.ok === false && /not found|endpoint no encontrado|unsupported/i.test(String(res.error || res.message || ""))) {
        return true;
      }
      return false;
    }

    async connect(ip = "192.168.0.10", port = 35000, opts = {}) {
      try {
        const res = await this._api("/api/connect", {
          method: "POST",
          body: JSON.stringify({
            ip,
            port,
            mode: opts.mode || "relay",
            can_baud: opts.canBaud || opts.can_baud || 500,
            listen_only: opts.listenOnly !== undefined ? Boolean(opts.listenOnly) : Boolean(opts.listen_only),
            vehicle_slug: opts.vehicleSlug || OBDCore.ProfileStore?.getActiveVehicleSlug(),
            connection_id: opts.connectionId || null,
          }),
        });
        if (res.ok) {
          this.mode = "wifi";
          this.adapterVersion = res.obd?.adapter_version || "ELM327 Wi-Fi";
          this.protocol = res.obd?.protocol || "ISO 15765-4 CAN (Wi-Fi Bridge)";
          this.busProtocol = res.obd?.bus_protocol || "ATSP6";
          this.dialect = res.obd?.dialect || (opts.mode === "slcan" ? "slcan" : "elm");
          this.listenOnly = Boolean(res.obd?.listen_only ?? (this.dialect === "slcan" ? Boolean(opts.listenOnly) : false));
          this.canBaud = Number(res.obd?.adapter_capabilities?.can_baud || opts.canBaud || opts.can_baud || 500);
          this.adapterCapabilities = res.obd?.adapter_capabilities || {};
          this.batteryVoltage = res.obd?.battery_voltage;
          if (this.dialect !== "slcan") {
            await this.discoverPids();
          }
          _tlog("info", "transports", "wifi_bridge_connected", `Connected Wi-Fi Bridge (${ip}:${port})`, {
            ip,
            port,
            adapterVersion: this.adapterVersion,
          });
        } else {
          _tlog("warn", "transports", "wifi_bridge_connect_rejected", res.message || res.error || "Bridge connect rejected", { ip, port });
        }
        return res;
      } catch (e) {
        _tlog("error", "transports", "wifi_bridge_connect_error", e?.message || String(e), { ip, port, error: e });
        return {
          ok: false,
          message: "No se detectó el Bridge local en 127.0.0.1:8080. Descargue y ejecute obd2-wifi-bridge.py.",
        };
      }
    }

    async sendAT(cmd, timeoutMs = 1500) {
      try {
        const delay = Math.min(0.4, Math.max(0.05, timeoutMs / 3500));
        const res = await this._api("/api/raw", {
          method: "POST",
          body: JSON.stringify({ cmd, delay }),
        });
        if (!res.ok && res.error && /no conectado|not connected/i.test(res.error)) {
          this.mode = "disconnected";
          _tlog("warn", "transports", "wifi_bridge_disconnected", res.error, { cmd });
        }
        return res.raw || "";
      } catch (err) {
        _tlogOnce(`bridge_at_err:${cmd}`, "warn", "transports", "wifi_bridge_at_error", err?.message || String(err), { cmd, error: err });
        return "";
      }
    }

    _ingestMonitorResponse(res) {
      if (!res || !res.ok) return res;
      const totalCount = typeof res.total_count === "number"
        ? res.total_count
        : (typeof res.count === "number" ? res.count : this._monitorCount);
      const filters = Array.isArray(res.filter_ids)
        ? res.filter_ids
        : (Array.isArray(res.filters) ? res.filters : this._monitorFilters);
      this._monitoring = Boolean(res.active);
      this._monitorFilters = filters;
      const frames = Array.isArray(res.frames) ? res.frames : [];
      let prevSeq = Number(this._monitorSinceSeq || 0);
      for (const fr of frames) {
        const seq = typeof fr.seq === "number" ? fr.seq : null;
        if (seq !== null && seq <= prevSeq) continue;
        if (seq !== null) prevSeq = seq;
        const cid = String(fr.can_id || "--").trim().toUpperCase();
        const payloadHex = fr.payload_hex || (Array.isArray(fr.data)
          ? fr.data.map((b) => (typeof b === "number" ? b.toString(16).toUpperCase().padStart(2, "0") : String(b).toUpperCase().padStart(2, "0"))).join(" ")
          : "");
        const item = this.rawBusBuffer.push({
          ts: fr.ts,
          iso_time: fr.iso_time,
          module_code: "MON",
          tx_id: "MON",
          rx_id: cid,
          cmd: "MONITOR",
          raw: fr.raw || `${cid} ${payloadHex}`.trim(),
          assembled_hex: payloadHex,
          latency_ms: 0,
          bus_protocol: res.bus_protocol || this.busProtocol || null,
          dialect: res.dialect || this.dialect || "monitor",
        });
        if (typeof this._monitorOnFrame === "function") {
          try {
            this._monitorOnFrame(fr, item);
          } catch {
            // Ignore callback error
          }
        }
      }
      this._monitorSinceSeq = prevSeq;
      this._monitorCount = totalCount;
      return {
        ...res,
        count: totalCount,
        total_count: totalCount,
        filters,
        filter_ids: filters,
      };
    }

    supportsPassiveBusMonitor() {
      return true;
    }

    async startBusMonitor(opts = {}) {
      const filters = opts.filterIds || opts.filter_ids || [];
      this._monitorSinceSeq = 0;
      this._monitorCount = 0;
      this._monitorOnFrame = typeof opts.onFrame === "function" ? opts.onFrame : null;
      const res = await this._api("/api/monitor/start", {
        method: "POST",
        body: JSON.stringify({
          filter_ids: filters,
          use_stm: opts.useStm !== false,
          can_baud: opts.canBaud || opts.can_baud || null,
        }),
      });
      if (res?.ok) {
        this._monitoring = true;
        this._monitorFilters = (Array.isArray(res.filter_ids) ? res.filter_ids : filters)
          .map((x) => String(x || "").trim().toUpperCase());
        this._monitorStartedAt = Date.now() / 1000;
      }
      return res;
    }

    async stopBusMonitor() {
      const res = await this._api("/api/monitor/stop", {
        method: "POST",
        body: JSON.stringify({}),
      });
      const normalized = this._ingestMonitorResponse(res) || res;
      this._monitoring = false;
      this._monitorOnFrame = null;
      const totalCount = typeof normalized?.count === "number"
        ? normalized.count
        : (typeof normalized?.total_count === "number" ? normalized.total_count : this._monitorCount);
      return {
        ...(normalized || {}),
        ok: normalized?.ok !== false,
        count: totalCount,
        total_count: totalCount,
        status: {
          active: false,
          count: totalCount,
          filters: this._monitorFilters,
        },
      };
    }

    async getBusMonitorStatus(since = null, limit = 200) {
      try {
        const effSince = since !== null && since !== undefined ? Number(since) : Number(this._monitorSinceSeq || 0);
        const effLimit = Number(limit) || 200;
        const res = await this._api(`/api/monitor/status?since=${effSince}&limit=${effLimit}`);
        return this._ingestMonitorResponse(res) || res;
      } catch {
        return super.getBusMonitorStatus();
      }
    }

    async discoverEcus(scanMode = "powertrain_11bit", busProtocol = null, timeoutMs = 400) {
      const effMode = typeof scanMode === "number" ? "powertrain_11bit" : (scanMode || "powertrain_11bit");
      const effTimeout = typeof scanMode === "number" ? scanMode : (timeoutMs || 400);
      try {
        const res = await this._api("/api/scanner/discover-ecus", {
          method: "POST",
          body: JSON.stringify({
            scan_mode: effMode,
            bus_protocol: busProtocol,
            timeout_ms: effTimeout,
          }),
        });
        if (this._isUnsupportedResponse(res)) {
          return super.discoverEcus(effMode, busProtocol, effTimeout);
        }
        if (res && Array.isArray(res.raw_logs)) {
          for (const entry of res.raw_logs) {
            this._logBus(entry.cmd, entry.raw, 15, { module_code: "DISCOVERY" });
          }
        }
        return res;
      } catch (e) {
        _tlog("warn", "transports", "bridge_fallback_super", `discoverEcus falling back to DirectELMEngine: ${e?.message || e}`);
        return super.discoverEcus(effMode, busProtocol, effTimeout);
      }
    }

    async execScannerCommand(moduleDef, cmd, opts = {}) {
      try {
        const payload = {
          module_code: moduleDef?.code || opts.moduleCode || "ECM",
          vehicle_slug: opts.vehicleSlug || OBDCore.ProfileStore?.getActiveVehicleSlug(),
        };
        if (opts.functionCode) payload.function_code = opts.functionCode;
        if (cmd) payload.commands = Array.isArray(cmd) ? cmd : [cmd];

        const res = await this._api("/api/scanner/exec", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        if (this._isUnsupportedResponse(res)) {
          return super.execScannerCommand(moduleDef, cmd, opts);
        }
        if (res && Array.isArray(res.results)) {
          for (const r of res.results) {
            this._logBus(r.cmd, r.raw, 20, {
              module_code: payload.module_code,
              tx_id: moduleDef?.tx_id || "7DF",
              rx_id: moduleDef?.rx_id || "",
            });
          }
        }
        return res;
      } catch (err) {
        _tlog("warn", "transports", "bridge_fallback_super", `execScannerCommand falling back to DirectELMEngine: ${err?.message || err}`);
        return super.execScannerCommand(moduleDef, cmd, opts);
      }
    }

    async readReadiness(opts = {}) {
      try {
        const res = await this._api("/api/scanner/readiness", {
          method: "POST",
          body: JSON.stringify({
            include_mode06: opts.includeMode06 !== false,
            include_mode09: opts.includeMode09 !== false,
            vehicle_slug: opts.vehicleSlug || OBDCore.ProfileStore?.getActiveVehicleSlug(),
          }),
        });
        if (res && !this._isUnsupportedResponse(res)) return res;
      } catch (err) {
        _tlog("warn", "transports", "bridge_fallback_super", `readReadiness falling back to DirectELMEngine: ${err?.message || err}`);
      }
      return super.readReadiness(opts);
    }

    _logBridgeRawLogs(res, fallbackCtx) {
      if (res && Array.isArray(res.raw_logs)) {
        for (const entry of res.raw_logs) {
          this._logBus(entry.cmd, entry.raw, 15, fallbackCtx);
        }
      }
    }

    async readEcuIdentSheet(moduleDef, opts = {}) {
      const ctx = {
        module_code: moduleDef?.code || "ECM",
        tx_id: moduleDef?.tx_id || "7DF",
        rx_id: moduleDef?.rx_id || "",
      };
      try {
        const res = await this._api("/api/scanner/ident-sheet", {
          method: "POST",
          body: JSON.stringify({
            module_code: ctx.module_code,
            did_list: opts.didList || null,
            session_cmd: opts.sessionCmd ?? null,
            vehicle_slug: opts.vehicleSlug || OBDCore.ProfileStore?.getActiveVehicleSlug(),
          }),
        });
        if (this._isUnsupportedResponse(res)) {
          return super.readEcuIdentSheet(moduleDef, opts);
        }
        this._logBridgeRawLogs(res, ctx);
        return res;
      } catch (_) {
        return super.readEcuIdentSheet(moduleDef, opts);
      }
    }

    async readModuleDtcsDetailed(moduleDef, opts = {}) {
      const ctx = {
        module_code: moduleDef?.code || "ECM",
        tx_id: moduleDef?.tx_id || "7DF",
        rx_id: moduleDef?.rx_id || "",
      };
      try {
        const res = await this._api("/api/scanner/module-dtcs", {
          method: "POST",
          body: JSON.stringify({
            module_code: ctx.module_code,
            include_details: opts.includeDetails !== false,
            vehicle_slug: opts.vehicleSlug || OBDCore.ProfileStore?.getActiveVehicleSlug(),
          }),
        });
        if (this._isUnsupportedResponse(res)) {
          return super.readModuleDtcsDetailed(moduleDef, opts);
        }
        this._logBridgeRawLogs(res, ctx);
        return res;
      } catch (_) {
        return super.readModuleDtcsDetailed(moduleDef, opts);
      }
    }

    async clearModuleDtcs(moduleDef, force = false, opts = {}) {
      const ctx = {
        module_code: moduleDef?.code || "ECM",
        tx_id: moduleDef?.tx_id || "7DF",
        rx_id: moduleDef?.rx_id || "",
      };
      try {
        const res = await this._api("/api/scanner/module-clear-dtcs", {
          method: "POST",
          body: JSON.stringify({
            module_code: ctx.module_code,
            force: Boolean(force),
            vehicle_slug: opts.vehicleSlug || OBDCore.ProfileStore?.getActiveVehicleSlug(),
          }),
        });
        if (this._isUnsupportedResponse(res)) {
          return super.clearModuleDtcs(moduleDef, force);
        }
        if (res && res.raw) {
          this._logBus("14FFFFFF", res.raw, 20, ctx);
        }
        return res;
      } catch (_) {
        return super.clearModuleDtcs(moduleDef, force);
      }
    }

    async sweepUdsDids(moduleDef, opts = {}) {
      const ctx = {
        module_code: moduleDef?.code || "ECM",
        tx_id: moduleDef?.tx_id || "7DF",
        rx_id: moduleDef?.rx_id || "",
      };
      try {
        const res = await this._api("/api/scanner/did-sweep", {
          method: "POST",
          body: JSON.stringify({
            module_code: ctx.module_code,
            start_did: opts.startDid || opts.start_did || "F180",
            end_did: opts.endDid || opts.end_did || "F19F",
            delay_ms: opts.delayMs ?? opts.delay_ms ?? 40,
            max_count: opts.maxCount ?? opts.max_count ?? 256,
            session_cmd: opts.sessionCmd ?? opts.session_cmd ?? null,
            save_to_catalog: Boolean(opts.saveToCatalog ?? opts.save_to_catalog),
            vehicle_slug: opts.vehicleSlug || OBDCore.ProfileStore?.getActiveVehicleSlug(),
          }),
        });
        if (this._isUnsupportedResponse(res)) {
          return super.sweepUdsDids(moduleDef, opts);
        }
        this._logBridgeRawLogs(res, ctx);
        return res;
      } catch (err) {
        _tlog("warn", "transports", "bridge_fallback_super", `sweepUdsDids falling back to DirectELMEngine: ${err?.message || err}`);
        return super.sweepUdsDids(moduleDef, opts);
      }
    }

    async readDTCs() {
      try {
        const res = await this._api("/api/dtcs", { method: "GET" });
        if (res && res.ok) return res;
      } catch (_) {}
      return super.readDTCs();
    }

    async sendRaw(cmd, opts = null) {
      const clean = String(cmd || "").trim();
      if (this._monitoring) {
        return { ok: false, cmd: clean, raw: "MONITOR_ACTIVE: Detén el monitor pasivo antes de enviar comandos." };
      }
      if (this.listenOnly && !/^(?:[VvNFCL]|S[0-8])$/.test(clean)) {
        return { ok: false, cmd: clean, raw: "BLOCKED: Canal en solo escucha (L). Transmisión bloqueada." };
      }
      const res = opts && opts.confirm === true
        ? await this._enqueue(async () => {
            const t0 = performance.now();
            const delay = Math.min(0.4, Math.max(0.05, 800 / 3500));
            const apiRes = await this._api("/api/raw", {
              method: "POST",
              body: JSON.stringify({ cmd: clean, delay, confirm: true }),
            });
            if (!apiRes.ok && apiRes.error && /no conectado|not connected/i.test(apiRes.error)) {
              this.mode = "disconnected";
              _tlog("warn", "transports", "wifi_bridge_disconnected", apiRes.error, { cmd: clean });
            }
            const raw = apiRes.raw || apiRes.error || "";
            this._logBus(clean, raw, performance.now() - t0, {});
            return { ok: Boolean(apiRes.ok), cmd: clean, raw: raw || "(sin respuesta)", blocked: Boolean(apiRes.blocked) };
          })
        : await super.sendRaw(clean);
      if (this.dialect === "slcan" && (clean === "L" || clean === "O")) {
        const rawUpper = String(res?.raw || "").trim().toUpperCase();
        if (res?.ok && rawUpper === "OK") {
          this.listenOnly = clean === "L";
          const baud = this.canBaud || 500;
          this.protocol = this.listenOnly
            ? `SLCAN Pasivo ${baud} kbps (L)`
            : `SLCAN Raw CAN (${baud} kbps)`;
        } else {
          return { ...res, ok: false };
        }
      }
      return res;
    }

    async pollIds(targetIds, profileSignals = null) {
      if (this._monitoring || this.dialect === "slcan" || this.listenOnly) {
        return;
      }
      return this._enqueue(async () => {
        const t0 = performance.now();
        if (this.busState === "BUS_SILENT" && this.mode !== "disconnected") {
          const now = Date.now();
          if (now - (this._lastIdleProbeMs || 0) >= 4000) {
            this._lastIdleProbeMs = now;
            const rawAtrv = await this._sendTracked("ATRV", 250, { module_code: "ECM" });
            const parsedV = OBDCore.parseAtrvVoltage(rawAtrv);
            if (parsedV !== null) {
              this.batteryVoltage = parsedV;
              this.voltageValid = parsedV >= 9.0 && parsedV <= 16.5;
              this._record("ATRV", parsedV, rawAtrv);
            }
            const probe = await this._sendTracked("0100", 600, { module_code: "ECM" });
            if (OBDCore.extractDataBytes(probe, "41", "00").length >= 4) {
              this.busState = "OK_ECU_ONLINE";
              _tlog("info", "transports", "ecu_bus_recovered", "ECU responded to idle 0100 probe; resuming full polling");
              await this.discoverPids();
            }
          }
          this.lastPollMs = Math.round(performance.now() - t0);
          return;
        }
        const modBuckets = _groupTargetsByModule(targetIds, profileSignals);
        if (!modBuckets.length) return;
        try {
          for (const bucket of modBuckets) {
            if (this.mode === "disconnected") break;
            const { modCode, modDef, cmdMap, signalIds } = bucket;
            const cmds = Array.from(cmdMap.keys());
            const hasBusCmds = cmds.some((c) => c !== "ATRV");
            const modHasHeader = Boolean(modDef && (modDef.tx_id || modDef.rx_id || modDef.bus_protocol));
            let batchCmds = cmds;
            if (hasBusCmds && modCode !== "ECM" && modHasHeader) {
              const restoreCmds = this._restoreCmdsForModule(modDef);
              batchCmds = [...buildModuleSwitchCmds(modDef, this.adapterCapabilities), ...cmds, ...restoreCmds];
            }

            const res = await this._api("/api/batch", {
              method: "POST",
              body: JSON.stringify({
                cmds: batchCmds,
                delay: 0.05,
                watch_ids: signalIds,
                module_code: modCode,
              }),
            });
            if (!res || !res.ok) {
              if (res?.error && /no conectado|not connected/i.test(res.error)) this.mode = "disconnected";
              return;
            }
            const results = res.results || {};
            for (const [cmd, items] of cmdMap.entries()) {
              const raw = results[cmd] || "";
              const hasRaw = Boolean(String(raw).trim());
              for (const it of items) {
                const decoded = _decodePolledSignal(cmd, raw, it.catMeta, it.profMeta);
                if (decoded) {
                  if (decoded.isBattery) {
                    this.batteryVoltage = decoded.value;
                    this.voltageValid = decoded.value >= 9.0 && decoded.value <= 16.5;
                  }
                  this._record(it.id, decoded.value, decoded.rawHex);
                } else if (hasRaw) {
                  this._clearLatest(it.id);
                }
              }
            }
          }
          this.lastPollMs = Math.round(performance.now() - t0);
        } catch (err) {
          this.mode = "disconnected";
          this.lastError = err?.message || String(err);
          _tlog("error", "transports", "wifi_bridge_poll_error", this.lastError, { error: err });
        }
      });
    }

    async disconnect() {
      this.mode = "disconnected";
      try { await this._api("/api/disconnect", { method: "POST", body: "{}" }); } catch (_) {}
    }

    async detectVehicleSignature(opts = {}) {
      try {
        const res = await this._api("/api/scanner/auto-detect", {
          method: "POST",
          body: JSON.stringify({ apply_profile: opts.applyProfile !== false }),
        });
        if (res && !this._isUnsupportedResponse(res)) {
          if (res.ok && res.vehicle && res.matched_slug && OBDCore.ProfileStore) {
            OBDCore.ProfileStore.vehicles[res.matched_slug] = res.vehicle;
          }
          return res;
        }
      } catch (_) {}
      return super.detectVehicleSignature(opts);
    }
  }

  /** Driver 4B: Capacitor TCP Wi-Fi Nativo (Android directo via Plugin ElmTcp) */
  function isCapacitorNative() {
    return Boolean(
      global.Capacitor &&
        ((typeof global.Capacitor.isNativePlatform === "function" && global.Capacitor.isNativePlatform()) ||
          global.Capacitor.Plugins?.ElmTcp ||
          global.Capacitor.Plugins?.ElmBluetooth)
    );
  }

  async function saveOrShareNativeFile(filename, content, mimeType = "text/plain") {
    const cleanName = String(filename || `obd2_export_${Date.now()}.txt`).replace(/[\\/:*?"<>|]/g, "_");
    const textContent = typeof content === "string" ? content : String(content ?? "");
    const fs = global.Capacitor?.Plugins?.Filesystem;
    const share = global.Capacitor?.Plugins?.Share;

    if (isCapacitorNative() && fs && typeof fs.writeFile === "function") {
      try {
        const targetDir = share && typeof share.share === "function" ? "CACHE" : "DOCUMENTS";
        const writeRes = await fs.writeFile({
          path: cleanName,
          data: textContent,
          directory: targetDir,
          encoding: "utf8",
        });
        let fileUri = writeRes?.uri || null;
        if (!fileUri && typeof fs.getUri === "function") {
          try {
            const uriRes = await fs.getUri({ path: cleanName, directory: targetDir });
            fileUri = uriRes?.uri || null;
          } catch (_) {}
        }

        if (share && typeof share.share === "function" && fileUri) {
          await share.share({
            title: cleanName,
            text: `Archivo OBD2 Studio: ${cleanName}`,
            url: fileUri,
            dialogTitle: `Compartir ${cleanName}`,
          });
          return { ok: true, method: "capacitor-share", uri: fileUri, filename: cleanName };
        }
        return { ok: true, method: "capacitor-filesystem", uri: fileUri, filename: cleanName };
      } catch (err) {
        if (err && (err.name === "AbortError" || /cancel/i.test(String(err.message || "")))) {
          return { ok: false, cancelled: true, method: "capacitor-share", filename: cleanName };
        }
      }
    }

    const blob = new Blob([textContent], { type: `${mimeType};charset=utf-8;` });
    try {
      if (global.navigator?.share) {
        let canShareFiles = false;
        let fileObj = null;
        try {
          fileObj = new File([blob], cleanName, { type: mimeType });
          canShareFiles = Boolean(global.navigator.canShare && global.navigator.canShare({ files: [fileObj] }));
        } catch (_) {}
        if (canShareFiles && fileObj) {
          await global.navigator.share({ title: cleanName, text: `Archivo OBD2 Studio: ${cleanName}`, files: [fileObj] });
          return { ok: true, method: "web-share", filename: cleanName };
        }
      }
    } catch (err) {
      if (err && err.name === "AbortError") {
        return { ok: false, cancelled: true, method: "web-share", filename: cleanName };
      }
    }

    if (typeof document !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = cleanName;
      a.click();
      URL.revokeObjectURL(url);
      return { ok: true, method: "download", filename: cleanName };
    }

    return { ok: false, error: "Entorno sin soporte de exportación de archivos.", filename: cleanName };
  }

  /** Base compartida para drivers nativos Capacitor (ElmTcp / ElmBluetooth). */
  class _CapacitorPluginTransport extends DirectELMEngine {
    constructor(pluginName) {
      super();
      this._pluginName = pluginName;
      this._plugin = null;
      this.dialect = "elm";
      this.canBaud = 500;
      this._monitorListener = null;
      this._monitorRxBuffer = "";
    }

    supportsPassiveBusMonitor() {
      const plugin = this._plugin || this._getPlugin();
      return Boolean(plugin && typeof plugin.startMonitor === "function");
    }

    async pollIds(targetIds, profileSignals = null) {
      if (this._monitoring || this.dialect === "slcan") {
        return;
      }
      return super.pollIds(targetIds, profileSignals);
    }

    async sendRaw(cmd) {
      const clean = String(cmd || "").trim();
      if (this._monitoring) {
        return { ok: false, cmd: clean, raw: "MONITOR_ACTIVE: Detén el monitor pasivo antes de enviar comandos." };
      }
      if (this.listenOnly) {
        const isSafeQuery = /^(?:[VvNFCL]|S[0-8])$/.test(clean);
        if (!isSafeQuery) {
          return { ok: false, cmd: clean, raw: "BLOCKED: Canal en solo escucha (L). Transmisión bloqueada." };
        }
      }
      return super.sendRaw(clean);
    }

    _consumeMonitorChunk(chunk) {
      this._monitorRxBuffer = (this._monitorRxBuffer || "") + String(chunk || "");
      const lines = this._monitorRxBuffer.split(/[\r\n]+/);
      this._monitorRxBuffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === ">" || trimmed === "STOPPED" || trimmed === "SEARCHING...") continue;
        const parsed = this.dialect === "slcan"
          ? (OBDCore.parseSlcanFrame ? OBDCore.parseSlcanFrame(trimmed) : null)
          : (OBDCore.parseElmMonitorLine ? OBDCore.parseElmMonitorLine(trimmed) : null);
        if (parsed) {
          this._pushMonitorFrame(parsed, this.dialect);
        }
      }
    }

    async startBusMonitor(opts = {}) {
      const label = this._pluginName === "ElmTcp" ? "Wi-Fi TCP" : "Bluetooth";
      const plugin = this._plugin || this._getPlugin();
      if (!plugin || typeof plugin.startMonitor !== "function") {
        throw new Error(`Esta versión del APK no soporta monitor pasivo CAN por ${label}.`);
      }
      if (this._monitoring) {
        await this.stopBusMonitor();
      }
      const filters = (opts.filterIds || opts.filter_ids || [])
        .map((x) => String(x || "").trim().toUpperCase().replace(/^0X/, ""))
        .filter(Boolean);
      this._monitorFilters = filters;
      this._monitorOnFrame = typeof opts.onFrame === "function" ? opts.onFrame : null;
      this._monitorCount = 0;
      this._monitorStartedAt = Date.now() / 1000;
      this._monitorRxBuffer = "";
      this._monitoring = true;

      if (typeof plugin.addListener === "function") {
        try {
          if (this._monitorListener && typeof this._monitorListener.remove === "function") {
            await this._monitorListener.remove();
          }
          this._monitorListener = await plugin.addListener("busMonitorChunk", (ev) => {
            if (!this._monitoring) return;
            this._consumeMonitorChunk(ev?.chunk || "");
          });
        } catch (err) {
          _tlog("warn", "transports", "capacitor_monitor_listener_error", err?.message || String(err), { plugin: this._pluginName, error: err });
        }
      }

      const monDialect = this.dialect === "slcan" ? "slcan" : "elm";
      const useStn = Boolean(this.adapterCapabilities?.supports_stn || this.dialect === "stn");
      const monCmd = monDialect === "slcan" ? "SLCAN" : (useStn ? "STM" : "ATMA");
      const res = await plugin.startMonitor({
        dialect: monDialect,
        canBaud: Number(opts.canBaud || this.canBaud || 500) || 500,
        listenOnly: opts.listenOnly !== undefined ? Boolean(opts.listenOnly) : (this.listenOnly !== false),
        command: monCmd,
      });
      if (res && res.ok === false) {
        await this.stopBusMonitor();
        throw new Error(res.message || res.error || `No se pudo iniciar monitor pasivo CAN por ${label}.`);
      }
      return { ok: true, command: monCmd, status: this.getBusMonitorStatus() };
    }

    async stopBusMonitor() {
      const wasActive = Boolean(this._monitoring);
      this._monitoring = false;
      this._monitorRxBuffer = "";
      this._monitorOnFrame = null;
      if (this._monitorListener && typeof this._monitorListener.remove === "function") {
        try { await this._monitorListener.remove(); } catch (_) {}
      }
      this._monitorListener = null;
      const plugin = this._plugin || this._getPlugin();
      if (wasActive && plugin && typeof plugin.stopMonitor === "function") {
        try { await plugin.stopMonitor(); } catch (_) {}
      }
      this._monitorFilters = [];
      return { ok: true, status: this.getBusMonitorStatus() };
    }

    _getPlugin() {
      return global.Capacitor?.Plugins?.[this._pluginName] || null;
    }

    async _sendPluginCommand(cmd, timeoutMs = 1500, delayMs = 0) {
      const plugin = this._plugin || this._getPlugin();
      if (!plugin) {
        _tlogOnce(`cap_missing:${this._pluginName}`, "error", "transports", "capacitor_plugin_missing", `Capacitor plugin ${this._pluginName} unavailable`, { plugin: this._pluginName, cmd });
        return "";
      }
      try {
        const res = await plugin.sendCommand({
          cmd: String(cmd || ""),
          timeoutMs: Number(timeoutMs) || 1500,
          delayMs: Number(delayMs) || 0,
        });
        if (res && typeof res === "object" && res.ok === false) {
          const errMsg = res.error || res.message || "Plugin command returned ok=false";
          if (/no conectado|not connected|closed|broken|cerrado/i.test(errMsg)) {
            this.mode = "disconnected";
            _tlog("warn", "transports", "capacitor_plugin_disconnected", errMsg, { plugin: this._pluginName, cmd });
          } else {
            _tlogOnce(`cap_cmd_fail:${this._pluginName}:${cmd}`, "warn", "transports", "capacitor_cmd_failed", errMsg, { plugin: this._pluginName, cmd });
          }
        }
        const raw = typeof res === "string" ? res : (res?.raw ?? res?.response ?? res?.data ?? "");
        return String(raw || "").replace(/>/g, "").trim();
      } catch (e) {
        this.lastError = e?.message || String(e);
        const errCode = String(e?.code || "").toUpperCase();
        const FATAL_CODES = new Set([
          "ERR_NOT_CONNECTED",
          "ERR_DISCONNECTED",
          "ERR_GATT_BUSY",
          "ERR_WRITE_START_FAILED",
          "ERR_WRITE_ACK_TIMEOUT",
          "ERR_AUTH_REQUIRED",
          "ERR_CCCD_FAILED",
        ]);
        if (
          FATAL_CODES.has(errCode) ||
          /no conectado|not connected|closed|broken|socket|cerrado|desconexi|error de comunicaci[oó]n|no se pudo escribir|timeout esperando confirmaci[oó]n|autenticaci[oó]n ble|error gatt/i.test(this.lastError)
        ) {
          this.mode = "disconnected";
        }
        _tlog("error", "transports", "capacitor_cmd_exception", this.lastError, { plugin: this._pluginName, cmd, code: errCode || null, error: e });
        return "";
      }
    }

    async _sendTracked(cmd, timeoutMs = 1500, ctx = {}) {
      const t0 = performance.now();
      const raw = await this._sendPluginCommand(cmd, timeoutMs, ctx.delayMs || 0);
      const normCmd = OBDCore.normalizeBusProtocol ? OBDCore.normalizeBusProtocol(cmd) : String(cmd || "").trim().toUpperCase();
      if (normCmd && OBDCore.BUS_PROTOCOLS?.[normCmd] && !/(\?|ERROR|UNABLE)/i.test(raw || "")) {
        this.busProtocol = normCmd;
      }
      this._logBus(cmd, raw, performance.now() - t0, ctx);
      return raw;
    }

    async sendAT(cmd, timeoutMs = 1500, delayMs = 0) {
      return this._enqueue(() => this._sendTracked(cmd, timeoutMs, { delayMs }));
    }

    async disconnect() {
      if (this._monitoring) {
        await this.stopBusMonitor();
      }
      this.mode = "disconnected";
      const plugin = this._plugin || this._getPlugin();
      this._plugin = null;
      if (plugin && typeof plugin.disconnect === "function") {
        try {
          await plugin.disconnect();
        } catch (_) {}
      }
    }
  }

  class CapacitorTcpTransport extends _CapacitorPluginTransport {
    constructor() {
      super("ElmTcp");
      this.host = "192.168.0.10";
      this.port = 35000;
      this.bindWifi = true;
    }

    async connect(hostOrOpts = "192.168.0.10", port = 35000, opts = {}) {
      const cfg = (hostOrOpts && typeof hostOrOpts === "object") ? hostOrOpts : (opts || {});
      const targetHost = (typeof hostOrOpts === "string" && hostOrOpts.trim())
        ? hostOrOpts.trim()
        : (String(cfg.host || "192.168.0.10").trim() || "192.168.0.10");
      const targetPort = Number(
        (hostOrOpts && typeof hostOrOpts === "object") ? (cfg.port ?? 35000) : (port ?? cfg.port ?? 35000)
      ) || 35000;
      const timeoutMs = Number(cfg.timeoutMs ?? 5000) || 5000;
      const bindWifi = cfg.bindWifi !== undefined ? Boolean(cfg.bindWifi) : true;
      const reqDialect = String(cfg.dialect || "elm").trim().toLowerCase() === "slcan" ? "slcan" : "elm";
      const reqCanBaud = Number(cfg.canBaud) || 500;

      const plugin = this._getPlugin();
      if (!plugin) {
        return { ok: false, message: "Plugin nativo Capacitor ElmTcp no disponible." };
      }

      try {
        const res = await plugin.connect({
          host: targetHost,
          port: targetPort,
          timeoutMs,
          bindWifi,
        });
        if (res && (res.ok === false || res.connected === false)) {
          this.mode = "disconnected";
          const msg = res.message || res.error || `No se pudo conectar a ${targetHost}:${targetPort} por TCP nativo.`;
          _tlog("warn", "transports", "capacitor_tcp_connect_failed", msg, { host: targetHost, port: targetPort });
          return { ok: false, message: msg };
        }

        this._plugin = plugin;
        this.host = targetHost;
        this.port = targetPort;
        this.bindWifi = bindWifi;
        this.mode = "wifi";
        this.dialect = reqDialect;
        this.canBaud = reqCanBaud;
        this.lastError = null;

        if (reqDialect === "slcan") {
          const listenOnly = cfg.listenOnly !== false;
          this.listenOnly = listenOnly;
          this.busProtocol = reqCanBaud === 250 ? "ATSP8" : "ATSP6";
          this.protocol = listenOnly
            ? `SLCAN TCP Pasivo (${reqCanBaud} kbps)`
            : `SLCAN TCP (${reqCanBaud} kbps)`;
          this.adapterVersion = "WiCAN / SLCAN TCP";
          this.adapterCapabilities = { supports_slcan: true, supports_stn: false, can_baud: reqCanBaud };
          this.supportedIds = [];
          this.busState = "READY_MONITOR";
          _tlog("info", "transports", "capacitor_tcp_connected", `Connected Capacitor TCP SLCAN (${targetHost}:${targetPort})`, {
            host: targetHost,
            port: targetPort,
            dialect: "slcan",
            canBaud: reqCanBaud,
            listenOnly,
          });
          return {
            ok: true,
            host: targetHost,
            port: targetPort,
            dialect: "slcan",
            canBaud: reqCanBaud,
            listenOnly,
            message: `Conectado por Wi-Fi TCP ${listenOnly ? "SLCAN Pasivo" : "SLCAN"} (${reqCanBaud} kbps) a ${targetHost}:${targetPort}. Inicia el monitor para abrir el canal CAN.`,
          };
        }

        await this._enqueue(() => this.initELM());
        if (this.mode === "disconnected") {
          throw new Error(this.lastError || "Conexión TCP cerrada durante inicialización ELM327.");
        }
        this.protocol = res?.protocol || this.protocol || `TCP Wi-Fi Nativo (${targetHost}:${targetPort})`;
        _tlog("info", "transports", "capacitor_tcp_connected", `Connected Capacitor TCP (${targetHost}:${targetPort})`, {
          host: targetHost,
          port: targetPort,
        });
        return {
          ok: true,
          host: targetHost,
          port: targetPort,
          dialect: this.dialect,
          message: `Conectado por TCP Wi-Fi Nativo (${targetHost}:${targetPort})`,
        };
      } catch (e) {
        this.mode = "disconnected";
        this._plugin = null;
        if (typeof plugin.disconnect === "function") {
          try { await plugin.disconnect(); } catch (_) {}
        }
        this.lastError = e?.message || String(e);
        _tlog("error", "transports", "capacitor_tcp_connect_error", this.lastError, { host: targetHost, port: targetPort, error: e });
        return { ok: false, message: `Error TCP Wi-Fi Nativo: ${this.lastError}` };
      }
    }
  }

  /** Driver 4C: Capacitor Bluetooth Nativo (Android BLE GATT + Classic SPP RFCOMM via Plugin ElmBluetooth) */
  class CapacitorBluetoothTransport extends _CapacitorPluginTransport {
    constructor() {
      super("ElmBluetooth");
      this.address = "";
      this.deviceName = "";
      this.btMode = "auto";
    }

    static _getPlugin() {
      return global.Capacitor?.Plugins?.ElmBluetooth || null;
    }

    static async listDevices(opts = {}) {
      const plugin = CapacitorBluetoothTransport._getPlugin();
      if (!plugin || typeof plugin.listDevices !== "function") {
        return { ok: false, devices: [], message: "Plugin nativo Capacitor ElmBluetooth no disponible." };
      }
      try {
        const res = await plugin.listDevices({
          scanMs: Number(opts.scanMs ?? 3000) || 3000,
          namePrefix: String(opts.namePrefix || "").trim(),
        });
        const devices = Array.isArray(res?.devices) ? res.devices : [];
        _tlog("info", "transports", "capacitor_bt_scan_done", `Found ${devices.length} Bluetooth device(s)`, { count: devices.length });
        return { ok: true, devices };
      } catch (e) {
        const msg = e?.message || String(e);
        _tlog("error", "transports", "capacitor_bt_scan_error", msg, { error: e });
        return { ok: false, devices: [], message: msg };
      }
    }

    async connect(options = {}) {
      const plugin = this._getPlugin();
      if (!plugin || typeof plugin.connect !== "function") {
        return { ok: false, message: "Plugin nativo Capacitor ElmBluetooth no disponible." };
      }

      const address = String(options.address || "").trim();
      if (!address) {
        return { ok: false, message: "Selecciona un adaptador Bluetooth de la lista para conectar." };
      }

      const reqDialect = String(options.dialect || "elm").trim().toLowerCase() === "slcan" ? "slcan" : "elm";
      const reqCanBaud = Number(options.canBaud) || 500;

      try {
        const res = await plugin.connect({
          address,
          transport: String(options.transport || "auto"),
          serviceUuid: String(options.serviceUuid || "").trim(),
          notifyUuid: String(options.notifyUuid || "").trim(),
          writeUuid: String(options.writeUuid || "").trim(),
          bleProfiles: BLE_PROFILES,
          timeoutMs: Number(options.timeoutMs ?? 8000) || 8000,
        });
        if (res && res.ok === false) {
          this.mode = "disconnected";
          const msg = res.message || res.error || `No se pudo conectar por Bluetooth a ${address}.`;
          _tlog("warn", "transports", "capacitor_bt_connect_failed", msg, { address });
          return { ok: false, message: msg };
        }

        this._plugin = plugin;
        this.address = res?.address || address;
        this.deviceName = res?.name || options.name || address;
        this.btMode = res?.mode || "ble";
        this.mode = "ble";
        this.dialect = reqDialect;
        this.canBaud = reqCanBaud;
        this.lastError = null;

        if (reqDialect === "slcan") {
          const listenOnly = options.listenOnly !== false;
          this.listenOnly = listenOnly;
          this.busProtocol = reqCanBaud === 250 ? "ATSP8" : "ATSP6";
          this.protocol = listenOnly
            ? `SLCAN ${this.btMode.toUpperCase()} Pasivo (${reqCanBaud} kbps)`
            : `SLCAN ${this.btMode.toUpperCase()} (${reqCanBaud} kbps)`;
          this.adapterVersion = "WiCAN / SLCAN BLE";
          this.adapterCapabilities = { supports_slcan: true, supports_stn: false, can_baud: reqCanBaud };
          this.supportedIds = [];
          this.busState = "READY_MONITOR";
          _tlog("info", "transports", "capacitor_bt_connected", `Connected Capacitor BT SLCAN (${this.btMode}) to ${this.deviceName}`, {
            address: this.address,
            btMode: this.btMode,
            dialect: "slcan",
            canBaud: reqCanBaud,
            listenOnly,
          });
          return {
            ok: true,
            address: this.address,
            name: this.deviceName,
            btMode: this.btMode,
            dialect: "slcan",
            canBaud: reqCanBaud,
            listenOnly,
            message: `Conectado por Bluetooth ${listenOnly ? "SLCAN Pasivo" : "SLCAN"} (${reqCanBaud} kbps) a ${this.deviceName}. Inicia el monitor para abrir el canal CAN.`,
          };
        }

        await this._enqueue(() => this.initELM());
        if (this.mode === "disconnected") {
          throw new Error(this.lastError || "Conexión Bluetooth cerrada durante inicialización ELM327.");
        }
        this.protocol = this.protocol || `Bluetooth Nativo (${this.btMode.toUpperCase()})`;
        _tlog("info", "transports", "capacitor_bt_connected", `Connected Capacitor BT (${this.btMode}) to ${this.deviceName}`, {
          address: this.address,
          btMode: this.btMode,
        });
        return {
          ok: true,
          address: this.address,
          name: this.deviceName,
          btMode: this.btMode,
          dialect: this.dialect,
          message: `Conectado por Bluetooth Nativo (${this.btMode.toUpperCase()}) a ${this.deviceName}`,
        };
      } catch (e) {
        this.mode = "disconnected";
        this._plugin = null;
        if (typeof plugin.disconnect === "function") {
          try { await plugin.disconnect(); } catch (_) {}
        }
        this.lastError = e?.message || String(e);
        _tlog("error", "transports", "capacitor_bt_connect_error", this.lastError, { address, error: e });
        return { ok: false, message: `Error Bluetooth Nativo: ${this.lastError}` };
      }
    }
  }

  /** Driver 5: Replay Offline de Sesiones SQLite (raw_bus_logs), JSONL o RawBusBuffer */
  class ReplayTransport extends DirectELMEngine {
    constructor(baseUrl = "http://127.0.0.1:8080") {
      super();
      this.baseUrl = baseUrl;
      this.replaySessionId = null;
      this.replayBadge = "REPLAY";
      this.replaySourceType = "buffer";
      this.replayPaused = false;
      this._backendReplayActive = false;
      this.vehicleSlug = null;
      this.stepCount = 0;
      this._logs = [];
      this._samples = [];
      this._byModCmd = new Map();
      this._byCmd = new Map();
      this._cursors = new Map();
      this._samplesByKey = new Map();
      this._sampleCursors = new Map();
      this._replayTx = "7DF";
      this._replayRx = "";
    }

    _logBus() {
      // No re-escribir en sharedRawBusBuffer durante Replay para evitar bucles
    }

    async _sendTracked(cmd, timeoutMs = 1500, ctx = {}) {
      return this.sendAT(cmd, timeoutMs, ctx);
    }

    _indexData(rawLogs = [], samples = []) {
      this._logs = [];
      this._samples = Array.isArray(samples) ? samples.slice() : [];
      this._byModCmd.clear();
      this._byCmd.clear();
      this._cursors.clear();
      this._samplesByKey.clear();
      this._sampleCursors.clear();

      for (const row of rawLogs || []) {
        if (!row || typeof row !== "object") continue;
        const cmdRaw = row.cmd !== undefined ? row.cmd : row.command;
        const cmdCompact = String(cmdRaw || "").replace(/\s+/g, "").toUpperCase();
        if (!cmdCompact) continue;
        const mod = String(row.module_code || "ECM").trim().toUpperCase();
        const rawResp = row.raw !== undefined ? row.raw : (row.raw_response !== undefined ? row.raw_response : "");
        const entry = {
          cmd: cmdCompact,
          raw: String(rawResp || ""),
          module_code: mod,
          tx_id: row.tx_id || "7DF",
          rx_id: row.rx_id || "",
        };
        this._logs.push(entry);

        const modKey = `${mod}::${cmdCompact}`;
        if (!this._byModCmd.has(modKey)) this._byModCmd.set(modKey, []);
        this._byModCmd.get(modKey).push(entry);

        if (!this._byCmd.has(cmdCompact)) this._byCmd.set(cmdCompact, []);
        this._byCmd.get(cmdCompact).push(entry);
      }

      for (const smp of this._samples) {
        const sk = smp?.signal_key;
        if (!sk) continue;
        if (!this._samplesByKey.has(sk)) this._samplesByKey.set(sk, []);
        this._samplesByKey.get(sk).push(smp);
      }
    }

    _parseJsonlOrExport(text) {
      const trimmed = String(text || "").trim();
      if (!trimmed) return { logs: [], samples: [], session: null };
      if (trimmed.startsWith("{")) {
        try {
          const obj = JSON.parse(trimmed);
          if (Array.isArray(obj.raw_logs)) {
            return {
              logs: obj.raw_logs,
              samples: Array.isArray(obj.telemetry_samples) ? obj.telemetry_samples : [],
              session: obj.session || null,
            };
          }
        } catch (_) {}
      }
      const logs = [];
      for (const line of trimmed.split(/\r?\n/)) {
        const ln = line.trim();
        if (!ln) continue;
        try {
          const parsed = JSON.parse(ln);
          if (parsed && typeof parsed === "object") logs.push(parsed);
        } catch (err) {
          _tlogOnce("replay_bad_jsonl_line", "warn", "transports", "replay_jsonl_parse_error", "Malformed JSONL line skipped during replay", { error: err?.message || String(err) });
        }
      }
      return { logs, samples: [], session: null };
    }

    _getApiPrefix() {
      if (this.baseUrl) return this.baseUrl;
      if (typeof window !== "undefined" && typeof window.getApiPrefix === "function") {
        return window.getApiPrefix();
      }
      return "";
    }

    async connect(opts = {}) {
      let logs = [];
      let samples = [];
      let sessionMeta = null;
      this._backendReplayActive = false;

      if (opts.sessionId !== undefined && opts.sessionId !== null) {
        const sid = Number(opts.sessionId);
        const prefix = this._getApiPrefix();
        const [sResp, rResp] = await Promise.all([
          fetch(`${prefix}/api/sessions/${sid}`),
          fetch(`${prefix}/api/sessions/${sid}/raw?limit=10000`),
        ]);
        const sData = sResp.ok ? await sResp.json() : null;
        const rData = rResp.ok ? await rResp.json() : null;
        if (!rData?.ok) {
          return { ok: false, message: rData?.error || `No se pudieron cargar tramas de sesión #${sid}` };
        }
        sessionMeta = sData?.session || null;
        logs = rData.logs || [];
        try {
          const smpResp = await fetch(`${prefix}/api/sessions/${sid}/samples?limit=50000`);
          if (smpResp.ok) {
            const smpData = await smpResp.json();
            if (smpData?.ok) samples = smpData.samples || [];
          }
        } catch (_) {}
        this.replaySessionId = sid;
        this.replaySourceType = "sqlite";
        this.replayBadge = `REPLAY #${sid}`;
        this.vehicleSlug = opts.vehicleSlug || sessionMeta?.vehicle_slug || null;
        this.adapterVersion = `Replay SQLite #${sid}`;
        this.protocol = sessionMeta?.protocol || "SQLite raw_bus_logs";
      } else if (typeof opts.jsonlText === "string") {
        const parsed = this._parseJsonlOrExport(opts.jsonlText);
        logs = parsed.logs;
        samples = parsed.samples;
        sessionMeta = parsed.session;
        if (!logs.length && !samples.length) {
          return { ok: false, message: "El archivo JSONL/JSON no contiene tramas válidas." };
        }
        this.replaySessionId = sessionMeta?.id || null;
        this.replaySourceType = "jsonl";
        this.replayBadge = opts.filename ? `REPLAY ${opts.filename.slice(0, 18)}` : "REPLAY JSONL";
        this.vehicleSlug = opts.vehicleSlug || sessionMeta?.vehicle_slug || null;
        this.adapterVersion = `Replay Archivo (${opts.filename || "JSONL"})`;
        this.protocol = sessionMeta?.protocol || "JSONL Offline Replay";
      } else if (opts.useBuffer || Array.isArray(opts.logs)) {
        logs = Array.isArray(opts.logs) ? opts.logs : sharedRawBusBuffer.list();
        samples = Array.isArray(opts.samples) ? opts.samples : [];
        if (!logs.length && !samples.length) {
          return { ok: false, message: "No hay tramas en el buffer para reproducir." };
        }
        this.replaySessionId = null;
        this.replaySourceType = "buffer";
        this.replayBadge = "REPLAY BUS";
        this.vehicleSlug = opts.vehicleSlug || null;
        this.adapterVersion = "Replay Bus Local (RawBusBuffer)";
        this.protocol = "Buffer Offline Replay";
      } else {
        return { ok: false, message: "Fuente de Replay no especificada." };
      }

      this._indexData(logs, samples);
      if (!this._logs.length && !this._samples.length) {
        return { ok: false, message: "La sesión seleccionada no tiene tramas ni muestras grabadas." };
      }

      this.mode = "replay";
      this.replayPaused = false;
      this.stepCount = 0;
      this.latest = {};
      this.history = {};

      const atrvStream = this._samplesByKey.get("ATRV");
      if (atrvStream?.length && atrvStream[0].value_num !== null && atrvStream[0].value_num !== undefined) {
        this.batteryVoltage = Number(atrvStream[0].value_num);
      } else if (this._byCmd.has("ATRV")) {
        const v = OBDCore.parseAtrvVoltage(this._byCmd.get("ATRV")[0].raw);
        if (v !== null) this.batteryVoltage = v;
      }

      await this.discoverPids();
      await this.pollIds(this.supportedIds.slice(0, 24), OBDCore.ProfileStore?.getSignals() || []);

      _tlog("info", "transports", "replay_connected", `${this.replayBadge} loaded`, {
        sourceType: this.replaySourceType,
        rawCount: this._logs.length,
        sampleCount: this._samples.length,
        sessionId: this.replaySessionId,
      });

      return {
        ok: true,
        message: `${this.replayBadge} cargado (${this._logs.length} tramas, ${this._samples.length} muestras).`,
        session: sessionMeta,
        rawCount: this._logs.length,
        sampleCount: this._samples.length,
      };
    }

    async disconnect() {
      const shouldResetBackend = this._backendReplayActive || this.replaySourceType === "sqlite";
      this.mode = "disconnected";
      this.replayPaused = false;
      this._backendReplayActive = false;
      if (shouldResetBackend) {
        try {
          await fetch(`${this._getApiPrefix()}/api/disconnect`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          });
        } catch (err) {
          _tlog("warn", "transports", "replay_backend_reset_error", err?.message || String(err), { error: err });
        }
      }
    }

    async discoverPids() {
      const found = new Set(this._samplesByKey.keys());
      for (const cmdKey of this._byCmd.keys()) {
        if (/^01[0-9A-F]{2}$/.test(cmdKey)) found.add(cmdKey);
      }
      const ranges = [["0100", 0x00], ["0120", 0x20], ["0140", 0x40], ["0160", 0x60], ["0180", 0x80]];
      for (const [cmd, base] of ranges) {
        if (!this._byCmd.has(cmd)) continue;
        const raw = await this.sendAT(cmd, 150, { module_code: "ECM" });
        const bytes = OBDCore.extractDataBytes(raw, "41", cmd.slice(2));
        if (bytes.length >= 4) {
          OBDCore.parseBitmaskPids(base, bytes).forEach((p) => found.add(p));
        }
      }
      const matched = [];
      const seen = new Set();
      const profileSigs = OBDCore.ProfileStore?.getSignals ? OBDCore.ProfileStore.getSignals() : [];
      for (const sig of profileSigs) {
        const cmd = String(sig.command || "").trim().toUpperCase();
        const sid = sig.signal_key;
        if (sid && (cmd === "ATRV" || found.has(cmd) || found.has(sid)) && !seen.has(sid)) {
          matched.push(sid);
          seen.add(sid);
        }
      }
      for (const s of OBDCore.SENSOR_CATALOG) {
        if ((s.pid === "ATRV" || found.has(s.pid) || found.has(s.id)) && !seen.has(s.id)) {
          matched.push(s.id);
          seen.add(s.id);
        }
      }
      if (matched.length) this.supportedIds = matched;
    }

    async sendAT(cmd, _timeoutMs = 500, ctx = {}) {
      const cCompact = String(cmd || "").replace(/\s+/g, "").toUpperCase();
      const effMod = String(ctx?.module_code || this.activeModuleCode || "ECM").trim().toUpperCase();

      if (cCompact === "ATZ") {
        this._replayTx = "7DF";
        this._replayRx = "";
      } else if (cCompact.startsWith("ATSH")) {
        this._replayTx = cCompact.slice(4) || "7DF";
      } else if (cCompact === "ATAR") {
        this._replayRx = "";
      } else if (cCompact.startsWith("ATCRA")) {
        this._replayRx = cCompact.slice(5);
      }

      const modKey = `${effMod}::${cCompact}`;
      if (this._byModCmd.has(modKey)) {
        const list = this._byModCmd.get(modKey);
        const curKey = `mod:${modKey}`;
        const idx = this._cursors.get(curKey) || 0;
        this._cursors.set(curKey, (idx + 1) % list.length);
        return list[idx].raw;
      }

      if (this._byCmd.has(cCompact)) {
        const list = this._byCmd.get(cCompact);
        const curKey = `cmd:${cCompact}`;
        const idx = this._cursors.get(curKey) || 0;
        this._cursors.set(curKey, (idx + 1) % list.length);
        return list[idx].raw;
      }

      if (cCompact === "ATRV") {
        const stream = this._samplesByKey.get("ATRV");
        if (stream?.length) {
          const idx = this._sampleCursors.get("ATRV") || 0;
          this._sampleCursors.set("ATRV", (idx + 1) % stream.length);
          const v = stream[idx].value_num;
          if (v !== null && v !== undefined) return `${v}V`;
        }
        return `${this.batteryVoltage || 14.0}V`;
      }

      if (/^01[0-9A-F]{2}$/.test(cCompact) && this._samplesByKey.has(cCompact)) {
        const stream = this._samplesByKey.get(cCompact);
        const idx = this._sampleCursors.get(cCompact) || 0;
        this._sampleCursors.set(cCompact, (idx + 1) % stream.length);
        const rawHex = String(stream[idx].raw_hex || "").trim().toUpperCase();
        const tokens = rawHex.split(/\s+/).filter((t) => /^[0-9A-F]{2}$/.test(t));
        if (tokens.length) {
          return `41 ${cCompact.slice(2)} ${tokens.join(" ")}`;
        }
      }

      if (cCompact === "ATZ") return this.adapterVersion || "ELM327 Replay";
      if (cCompact === "ATDP") return this.protocol || "Replay Offline";
      if (["ATE0", "ATL0", "ATH1", "ATH0", "ATCAF1", "ATAL", "ATAR", "ATFI", "ATSI"].includes(cCompact) ||
        ["ATSP", "ATST", "ATSH", "ATCRA", "ATCP", "ATIIA", "ATSW"].some((p) => cCompact.startsWith(p))) {
        return "OK";
      }

      return "NO DATA";
    }

    async pollIds(targetIds, profileSignals = null, opts = {}) {
      if (this.replayPaused && !opts.forceStep) return;
      const t0 = performance.now();
      const list = profileSignals || OBDCore.ProfileStore?.getSignals() || [];
      const sigMap = new Map();
      for (const s of list) sigMap.set(s.signal_key, s);

      for (const id of targetIds) {
        if (this.mode === "disconnected") break;
        const catMeta = OBDCore.CATALOG_BY_ID[id];
        const profMeta = sigMap.get(id);
        const cmd = String(profMeta?.command || catMeta?.pid || id).replace(/\s+/g, "").toUpperCase();
        const modCode = String(profMeta?.module_code || "ECM").trim().toUpperCase();

        let recordedFromRaw = false;
        if (this._byModCmd.has(`${modCode}::${cmd}`) || this._byCmd.has(cmd)) {
          const raw = await this.sendAT(cmd, 150, { module_code: modCode });
          const decoded = _decodePolledSignal(cmd, raw, catMeta, profMeta);
          if (decoded) {
            if (decoded.isBattery) this.batteryVoltage = decoded.value;
            this._record(id, decoded.value, decoded.rawHex);
            recordedFromRaw = true;
          }
        }

        if (!recordedFromRaw && this._samplesByKey.has(id)) {
          const stream = this._samplesByKey.get(id);
          const idx = this._sampleCursors.get(id) || 0;
          const smp = stream[idx % stream.length];
          this._sampleCursors.set(id, (idx + 1) % stream.length);
          const val = (smp.value_num !== null && smp.value_num !== undefined) ? smp.value_num : smp.value_text;
          if (val !== null && val !== undefined) {
            this._record(id, val, smp.raw_hex || "");
            if (cmd === "ATRV" && typeof val === "number") this.batteryVoltage = val;
          }
        }
      }

      this.stepCount += 1;
      this.lastPollMs = Math.round(performance.now() - t0);
    }

    async stepOnce(targetIds, profileSignals = null) {
      return this.pollIds(targetIds, profileSignals, { forceStep: true });
    }

    setPaused(paused) {
      this.replayPaused = Boolean(paused);
    }

    resetCursors() {
      this._cursors.clear();
      this._sampleCursors.clear();
      this.stepCount = 0;
    }

    getReplayStats() {
      return {
        badge: this.replayBadge,
        sourceType: this.replaySourceType,
        sessionId: this.replaySessionId,
        rawCount: this._logs.length,
        sampleCount: this._samples.length,
        stepCount: this.stepCount,
        paused: this.replayPaused,
      };
    }

    async clearDTCs() {
      return { ok: false, error: "Modo Replay (solo lectura): no se pueden borrar DTCs." };
    }

    async clearModuleDtcs() {
      return { ok: false, error: "Modo Replay (solo lectura): no se pueden borrar DTCs UDS." };
    }
  }

  global.OBDTransports = {
    BLE_PROFILES,
    RawBusBuffer,
    rawBusBuffer: sharedRawBusBuffer,
    DirectELMEngine,
    WebBluetoothTransport,
    WebSerialTransport,
    SLCANTransport,
    DemoTransport,
    WiFiBridgeTransport,
    CapacitorTcpTransport,
    CapacitorBluetoothTransport,
    ReplayTransport,
    isCapacitorNative,
    saveOrShareNativeFile,
  };
})(window);
