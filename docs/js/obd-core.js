/**
 * OBD2 Studio — Client-side Multi-Protocol Engine (SAE J1979 + ISO-TP + UDS ISO 14229).
 * Runs 100% in the browser for Web Bluetooth, Web Serial, Wi-Fi Bridge, and Demo modes.
 */

(function (global) {
  let _traceHook = null;
  const _traceRateMap = new Map();

  function setTraceHook(fn) {
    _traceHook = typeof fn === "function" ? fn : null;
    _traceRateMap.clear();
  }

  function _emitTrace(level, scope, event, message, data = null, rateKey = null, minIntervalMs = 30000) {
    try {
      if (rateKey) {
        const now = Date.now();
        const prev = _traceRateMap.get(rateKey);
        if (prev !== undefined && now - prev < minIntervalMs) return;
        if (_traceRateMap.size >= 500 && !_traceRateMap.has(rateKey)) {
          const first = _traceRateMap.keys().next().value;
          if (first !== undefined) _traceRateMap.delete(first);
        }
        _traceRateMap.set(rateKey, now);
      }
      if (typeof _traceHook === "function") {
        _traceHook({ level, scope, event, message, data });
        return;
      }
      const logger = global.OBDAppLogger || (typeof globalThis !== "undefined" ? globalThis.OBDAppLogger : null);
      if (logger && typeof logger.log === "function") {
        logger.log(level, scope, event, message, data, { layer: "js" });
      }
    } catch (_) {}
  }

  const u8 = (b) => parseInt(b, 16);
  const u16 = (b1, b2) => (parseInt(b1, 16) << 8) + parseInt(b2, 16);

  const decLoad = (d) => Math.round((u8(d[0]) * 1000) / 255) / 10;
  const decTemp40 = (d) => u8(d[0]) - 40;
  const decU8 = (d) => u8(d[0]);
  const decRpm = (d) => Math.round(u16(d[0], d[1]) / 4);
  const decMaf = (d) => Math.round(u16(d[0], d[1])) / 100;
  const decPct = (d) => Math.round((u8(d[0]) * 1000) / 255) / 10;
  const decU16 = (d) => u16(d[0], d[1]);
  const decRail = (d) => Math.round((u16(d[0], d[1]) * 10) / 10) / 10; // kPa*10 -> bar
  const decEgrErr = (d) => Math.round(((u8(d[0]) - 128) * 1000) / 128) / 10;
  const decVolt = (d) => Math.round(u16(d[0], d[1]) / 10) / 100;
  const decFuelRate = (d) => Math.round(u16(d[0], d[1]) * 5) / 100;
  const decTorquePct = (d) => u8(d[0]) - 125;

  const decBoostCmd = (d) => (d.length >= 3 ? Math.round(u16(d[1], d[2]) * 0.03125 * 10) / 10 : null);
  const decBoostAct = (d) => (d.length >= 5 ? Math.round(u16(d[3], d[4]) * 0.03125 * 10) / 10 : null);
  const decVgtPos = (d) => (d.length >= 2 && (u8(d[0]) & 0x01) ? Math.round((u8(d[1]) * 1000) / 255) / 10 : null);
  const decVgtAct = (d) => (d.length >= 3 && (u8(d[0]) & 0x02) ? Math.round((u8(d[2]) * 1000) / 255) / 10 : null);
  const s16 = (a, b) => {
    const v = u16(a, b);
    return v & 0x8000 ? v - 0x10000 : v;
  };
  const decDpfDeltaP = (d) => (d.length >= 3 && (u8(d[0]) & 0x01) ? Math.round(s16(d[1], d[2]) * 0.01 * 100) / 100 : null);
  const decDpfInletP = (d) => (d.length >= 5 && (u8(d[0]) & 0x02) ? Math.round(u16(d[3], d[4]) * 0.01 * 100) / 100 : null);
  const decDpfOutletP = (d) => (d.length >= 7 && (u8(d[0]) & 0x04) ? Math.round(u16(d[5], d[6]) * 0.01 * 100) / 100 : null);
  const decDpfTempIn = (d) => (d.length >= 3 ? Math.round((u16(d[1], d[2]) * 0.1 - 40) * 10) / 10 : null);
  const decDpfTempOut = (d) => (d.length >= 5 ? Math.round((u16(d[3], d[4]) * 0.1 - 40) * 10) / 10 : null);
  const decO28cS1 = (d) => {
    if (d.length < 11) return null;
    const v = u16(d[9], d[10]);
    return v === 0xffff ? null : Math.round((v / 8192) * 1000) / 1000;
  };
  const decO28cS2 = (d) => {
    if (d.length < 13) return null;
    const v = u16(d[11], d[12]);
    return v === 0xffff ? null : Math.round((v / 8192) * 1000) / 1000;
  };
  const decDpfSoot = decO28cS1;
  const decTemp6x = (d) => {
    if (d.length < 2) return null;
    const support = u8(d[0]);
    if ((support & 0x7f) === 0) return null;
    const candidates = [];
    for (let i = 0; i < 4; i++) {
      if ((support & (1 << i)) && 1 + i < d.length) candidates.push([u8(d[1 + i]), 1]);
    }
    for (let i = 0; i < 3; i++) {
      if ((support & (1 << (4 + i))) && 1 + i < d.length) candidates.push([u8(d[1 + i]), 4]);
    }
    for (const [rawV, scale] of candidates) {
      if (rawV !== 0 && rawV !== 255) return rawV * scale - 40;
    }
    for (const [rawV, scale] of candidates) {
      if (rawV !== 255) return rawV * scale - 40;
    }
    return null;
  };
  const decEgt78 = (d) => (d.length >= 3 && (u8(d[0]) & 0x01) ? Math.round((u16(d[1], d[2]) * 0.1 - 40) * 10) / 10 : null);
  const decEgt78S2 = (d) => (d.length >= 5 && (u8(d[0]) & 0x02) ? Math.round((u16(d[3], d[4]) * 0.1 - 40) * 10) / 10 : null);
  const decEgt78S3 = (d) => (d.length >= 7 && (u8(d[0]) & 0x04) ? Math.round((u16(d[5], d[6]) * 0.1 - 40) * 10) / 10 : null);
  const _decSupportedPct = (d, bitMask, idx) => (d.length > idx && (u8(d[0]) & bitMask) ? Math.round((u8(d[idx]) * 1000) / 255) / 10 : null);
  const decEgr69CmdA = (d) => _decSupportedPct(d, 0x01, 1);
  const decEgr69ActA = (d) => _decSupportedPct(d, 0x02, 2);
  const decEgr69CmdB = (d) => _decSupportedPct(d, 0x08, 4);
  const decEgr69ActB = (d) => _decSupportedPct(d, 0x10, 5);
  const _decSupportedRailBar = (d, bitMask, hiIdx) => (d.length > hiIdx + 1 && (u8(d[0]) & bitMask) ? Math.round(u16(d[hiIdx], d[hiIdx + 1]) * 0.1 * 10) / 10 : null);
  const decRail6dCmd = (d) => _decSupportedRailBar(d, 0x01, 1);
  const decRail6dAct = (d) => _decSupportedRailBar(d, 0x02, 3);
  const decTurboInlet6f = (d) => {
    if (d.length >= 2 && (u8(d[0]) & 0x01)) return u8(d[1]);
    if (d.length >= 3 && (u8(d[0]) & 0x02)) return u8(d[2]);
    return null;
  };
  const decDpfAftertreatmentStatus = (d) => (d.length >= 2 && (u8(d[0]) & 0x01) ? ((u8(d[1]) & 0x01) ? "Regen Activa" : "Inactivo") : null);
  const decDpfRegenTrigger = (d) => _decSupportedPct(d, 0x04, 2);
  const decDpfRegenAvgT = (d) => (d.length >= 5 && (u8(d[0]) & 0x20) ? u16(d[3], d[4]) : null);
  const decDpfRegenAvgD = (d) => (d.length >= 7 && (u8(d[0]) & 0x40) ? u16(d[5], d[6]) : null);

  const CATEGORIES = [
    { id: "cooling", name: "Refrigerante y Temperaturas", icon: "🌡️" },
    { id: "intake_boost", name: "Admisión, Turbo y EGR", icon: "🌀" },
    { id: "electrical_levels", name: "Niveles, Voltaje y Tiempos", icon: "🔋" },
    { id: "fuel_engine", name: "Motor e Inyección", icon: "⚙️" },
    { id: "dpf_exhaust", name: "DPF y Escape", icon: "🛡️" },
  ];

  const SENSOR_CATALOG = [
    { id: "0105", pid: "0105", name: "Temp. Refrigerante (ECT)", short: "Refrigerante", unit: "°C", category: "cooling", min: -20, max: 120, warn_high: 96, crit_high: 103, description: "Temperatura principal del líquido refrigerante y apertura de termostato (~82-88°C).", decoder: decTemp40, min_bytes: 1 },
    { id: "0167", pid: "0167", name: "Temp. Refrigerante Sensor 2", short: "ECT Auxiliar", unit: "°C", category: "cooling", min: -20, max: 120, warn_high: 96, crit_high: 103, description: "Lectura de sensor de temperatura de refrigerante extendido (PID 67).", decoder: (d) => (d.length >= 2 ? u8(d[1]) - 40 : null), min_bytes: 2 },
    { id: "015C", pid: "015C", name: "Temp. Aceite Motor", short: "Aceite", unit: "°C", category: "cooling", min: -20, max: 140, warn_high: 115, crit_high: 125, description: "Temperatura del aceite del motor. Debe subir progresivamente detrás del refrigerante.", decoder: decTemp40, min_bytes: 1 },
    { id: "016B", pid: "016B", name: "Temp. Gases EGR (Enfriador)", short: "Temp EGR", unit: "°C", category: "cooling", min: -20, max: 450, warn_high: 320, crit_high: 400, description: "Temperatura de los gases en el enfriador de recirculación EGR.", decoder: decTemp6x, min_bytes: 2 },
    { id: "010F", pid: "010F", name: "Temp. Aire Admisión (IAT)", short: "Aire Admisión", unit: "°C", category: "cooling", min: -20, max: 100, warn_high: 65, crit_high: 80, description: "Temperatura del aire entrando al motor. Confirma que el sensor IAT quedó conectado y leyendo coherente.", decoder: decTemp40, min_bytes: 1 },
    { id: "0168", pid: "0168", name: "Temp. Aire Admisión Sensor 2", short: "IAT Múltiple", unit: "°C", category: "cooling", min: -20, max: 100, warn_high: 65, crit_high: 80, description: "Sensor secundario de temperatura de aire de admisión (PID 68).", decoder: (d) => (d.length >= 2 ? u8(d[1]) - 40 : null), min_bytes: 2 },
    { id: "0177", pid: "0177", name: "Temp. Post-Intercooler (CAC)", short: "Intercooler", unit: "°C", category: "cooling", min: -20, max: 120, warn_high: 75, crit_high: 90, description: "Temperatura del aire a la salida del intercooler.", decoder: decTemp6x, min_bytes: 2 },
    { id: "0175", pid: "0175", name: "Temp. Turbocompresor", short: "Temp Turbo", unit: "°C", category: "cooling", min: -20, max: 900, warn_high: 750, crit_high: 850, description: "Temperatura medida en carcasa o zona de turbo.", decoder: decTemp6x, min_bytes: 2 },
    { id: "0146", pid: "0146", name: "Temp. Aire Ambiente", short: "Ambiente", unit: "°C", category: "cooling", min: -30, max: 60, description: "Temperatura exterior medida por el vehículo.", decoder: decTemp40, min_bytes: 1 },

    { id: "010B", pid: "010B", name: "Presión Múltiple (MAP)", short: "MAP Absoluta", unit: "kPa", category: "intake_boost", min: 20, max: 280, warn_low: 80, description: "Presión absoluta en la admisión. Con motor apagado debe igualar la barométrica (~100 kPa).", decoder: decU8, min_bytes: 1 },
    { id: "0133", pid: "0133", name: "Presión Barométrica", short: "Baro", unit: "kPa", category: "intake_boost", min: 60, max: 110, description: "Presión atmosférica local de referencia.", decoder: decU8, min_bytes: 1 },
    { id: "0170_CMD", pid: "0170", name: "Turbo Solicitado (Objetivo ECU)", short: "Turbo Cmd", unit: "kPa", category: "intake_boost", min: 80, max: 280, description: "Presión de sobrealimentación exigida por la computadora.", decoder: decBoostCmd, min_bytes: 3 },
    { id: "0170_ACT", pid: "0170", name: "Turbo Real (Medido)", short: "Turbo Act", unit: "kPa", category: "intake_boost", min: 80, max: 280, description: "Presión real medida en el sistema de sobrealimentación.", decoder: decBoostAct, min_bytes: 5 },
    { id: "0171", pid: "0171", name: "Comando Geometría Turbo (VGT)", short: "VGT Cmd", unit: "%", category: "intake_boost", min: 0, max: 100, description: "Posición comandada al actuador electrónico de geometría variable (Byte B).", decoder: decVgtPos, min_bytes: 2 },
    { id: "0171_ACT", pid: "0171", name: "Posición Real Turbo (VGT)", short: "VGT Real", unit: "%", category: "intake_boost", min: 0, max: 100, description: "Posición real medida del actuador VGT (Byte C, según soporte Byte A).", decoder: decVgtAct, min_bytes: 3 },
    { id: "016F", pid: "016F", name: "Presión Entrada Compresor Turbo", short: "Presión In Turbo", unit: "kPa", category: "intake_boost", min: 0, max: 255, description: "Presión absoluta en la entrada del compresor del turbo (PID 016F).", decoder: decTurboInlet6f, min_bytes: 2 },
    { id: "0169_CMD_A", pid: "0169", name: "EGR A Comandada (0169)", short: "EGR A Cmd", unit: "%", category: "intake_boost", min: 0, max: 100, description: "Porcentaje comandado válvula EGR A (PID 0169 Byte B).", decoder: decEgr69CmdA, min_bytes: 2 },
    { id: "0169_ACT_A", pid: "0169", name: "EGR A Real (0169)", short: "EGR A Real", unit: "%", category: "intake_boost", min: 0, max: 100, description: "Posición real medida válvula EGR A (PID 0169 Byte C).", decoder: decEgr69ActA, min_bytes: 3 },
    { id: "0169_CMD_B", pid: "0169", name: "EGR B Comandada (0169)", short: "EGR B Cmd", unit: "%", category: "intake_boost", min: 0, max: 100, description: "Porcentaje comandado válvula EGR B (PID 0169 Byte E).", decoder: decEgr69CmdB, min_bytes: 5 },
    { id: "0169_ACT_B", pid: "0169", name: "EGR B Real (0169)", short: "EGR B Real", unit: "%", category: "intake_boost", min: 0, max: 100, description: "Posición real medida válvula EGR B (PID 0169 Byte F).", decoder: decEgr69ActB, min_bytes: 6 },
    { id: "0110", pid: "0110", name: "Flujo Masa de Aire (MAF)", short: "MAF", unit: "g/s", category: "intake_boost", min: 0, max: 250, description: "Caudal de aire entrando por el filtro. Ralentí ~7-11 g/s.", decoder: decMaf, min_bytes: 2 },
    { id: "012C", pid: "012C", name: "EGR Comandada", short: "EGR Cmd", unit: "%", category: "intake_boost", min: 0, max: 100, description: "Porcentaje de apertura comandado a la válvula EGR.", decoder: decPct, min_bytes: 1 },
    { id: "012D", pid: "012D", name: "Error de Posición EGR", short: "Error EGR", unit: "%", category: "intake_boost", min: -100, max: 100, warn_high: 15, warn_low: -15, description: "Desvío entre la apertura EGR comandada y la posición medida.", decoder: decEgrErr, min_bytes: 1 },
    { id: "0111", pid: "0111", name: "Posición Mariposa Admisión", short: "Mariposa", unit: "%", category: "intake_boost", min: 0, max: 100, description: "Apertura de la mariposa de admisión.", decoder: decPct, min_bytes: 1 },
    { id: "014C", pid: "014C", name: "Actuador Mariposa Comandado", short: "Cmd Mariposa", unit: "%", category: "intake_boost", min: 0, max: 100, description: "Orden enviada al cuerpo de mariposa en la admisión.", decoder: decPct, min_bytes: 1 },

    { id: "ATRV", pid: "ATRV", name: "Voltaje Batería (OBD Pin 16)", short: "Batería OBD", unit: "V", category: "electrical_levels", min: 10, max: 16, warn_low: 12.1, crit_low: 11.6, warn_high: 15.0, description: "Voltaje en el puerto OBD2. Motor en marcha ~13.8-14.5V.", decoder: null, min_bytes: 0 },
    { id: "0142", pid: "0142", name: "Voltaje Módulo Control (ECU)", short: "Voltaje ECU", unit: "V", category: "electrical_levels", min: 10, max: 16, warn_low: 12.0, warn_high: 15.0, description: "Voltaje interno medido por la computadora del motor.", decoder: decVolt, min_bytes: 2 },
    { id: "012F", pid: "012F", name: "Nivel de Combustible", short: "Combustible", unit: "%", category: "electrical_levels", min: 0, max: 100, warn_low: 12, description: "Nivel porcentual de combustible en el estanque.", decoder: decPct, min_bytes: 1 },
    { id: "011F", pid: "011F", name: "Tiempo Motor Encendido", short: "Tiempo Marcha", unit: "s", category: "electrical_levels", min: 0, max: 65535, description: "Segundos transcurridos desde el último arranque.", decoder: decU16, min_bytes: 2 },
    { id: "0121", pid: "0121", name: "Distancia con Check Engine (MIL)", short: "Dist. MIL", unit: "km", category: "electrical_levels", min: 0, max: 65535, description: "Kilómetros recorridos con testigo MIL encendido.", decoder: decU16, min_bytes: 2 },
    { id: "0131", pid: "0131", name: "Distancia desde Borrado DTCs", short: "Dist. Borrado", unit: "km", category: "electrical_levels", min: 0, max: 65535, description: "Kilómetros recorridos desde el último reseteo de fallas.", decoder: decU16, min_bytes: 2 },
    { id: "014D", pid: "014D", name: "Tiempo Motor con MIL Encendido", short: "Tiempo MIL", unit: "min", category: "electrical_levels", min: 0, max: 65535, description: "Minutos acumulados con la luz Check Engine (MIL) activa (PID 014D).", decoder: decU16, min_bytes: 2 },
    { id: "014E", pid: "014E", name: "Tiempo desde Borrado DTCs", short: "Tiempo Borrado", unit: "min", category: "electrical_levels", min: 0, max: 65535, description: "Minutos de funcionamiento del motor desde el último borrado de fallas (PID 014E).", decoder: decU16, min_bytes: 2 },

    { id: "010C", pid: "010C", name: "Revoluciones del Motor", short: "RPM", unit: "RPM", category: "fuel_engine", min: 0, max: 5000, warn_high: 4200, description: "Velocidad de giro del cigüeñal.", decoder: decRpm, min_bytes: 2 },
    { id: "010D", pid: "010D", name: "Velocidad del Vehículo", short: "Velocidad", unit: "km/h", category: "fuel_engine", min: 0, max: 220, description: "Velocidad de desplazamiento en ruta.", decoder: decU8, min_bytes: 1 },
    { id: "0104", pid: "0104", name: "Carga Calculada del Motor", short: "Carga Motor", unit: "%", category: "fuel_engine", min: 0, max: 100, description: "Porcentaje de carga demandada al motor.", decoder: decLoad, min_bytes: 1 },
    { id: "0149", pid: "0149", name: "Posición Pedal Acelerador (D)", short: "Pedal", unit: "%", category: "fuel_engine", min: 0, max: 100, description: "Posición del sensor de pedal.", decoder: decPct, min_bytes: 1 },
    { id: "0123", pid: "0123", name: "Presión Riel Combustible", short: "Riel Diésel", unit: "bar", category: "fuel_engine", min: 0, max: 2200, warn_low: 200, description: "Presión Common Rail (~250-300 bar en ralentí).", decoder: decRail, min_bytes: 2 },
    { id: "015E", pid: "015E", name: "Consumo Instantáneo Combustible", short: "Caudal L/h", unit: "L/h", category: "fuel_engine", min: 0, max: 60, description: "Tasa de consumo por hora.", decoder: decFuelRate, min_bytes: 2 },
    { id: "0161", pid: "0161", name: "Torque Demandado Conductor", short: "Torque Dem.", unit: "%", category: "fuel_engine", min: -125, max: 130, description: "Porcentaje de torque solicitado por el conductor (PID 0161).", decoder: decTorquePct, min_bytes: 1 },
    { id: "0162", pid: "0162", name: "Torque Actual Motor", short: "Torque %", unit: "%", category: "fuel_engine", min: -50, max: 120, description: "Porcentaje de torque actual.", decoder: decTorquePct, min_bytes: 1 },
    { id: "0163", pid: "0163", name: "Torque de Referencia Motor", short: "Torque Ref", unit: "Nm", category: "fuel_engine", min: 0, max: 800, description: "Torque nominal máximo configurado en ECU.", decoder: decU16, min_bytes: 2 },
    { id: "016D_CMD", pid: "016D", name: "Presión Riel Comandada (016D)", short: "Riel Cmd", unit: "bar", category: "fuel_engine", min: 0, max: 2500, description: "Presión objetivo de riel de combustible (PID 016D bytes B-C).", decoder: decRail6dCmd, min_bytes: 3 },
    { id: "016D_ACT", pid: "016D", name: "Presión Riel Real (016D)", short: "Riel Real", unit: "bar", category: "fuel_engine", min: 0, max: 2500, description: "Presión real medida en riel de combustible (PID 016D bytes D-E).", decoder: decRail6dAct, min_bytes: 5 },

    { id: "017A", pid: "017A", name: "Presión Diferencial DPF", short: "DPF Delta-P", unit: "kPa", category: "dpf_exhaust", min: -10, max: 100, warn_high: 25, crit_high: 45, description: "Contrapresión diferencial a través del DPF en kPa (ralentí típico ~1-3 kPa, carga alta ~10-20 kPa; rango sensor 0-100 kPa).", decoder: decDpfDeltaP, min_bytes: 3 },
    { id: "017A_IN", pid: "017A", name: "Presión Entrada DPF", short: "DPF Entrada", unit: "kPa", category: "dpf_exhaust", min: 0, max: 655, description: "Presión absoluta a la entrada del filtro DPF (PID 017A bytes D-E).", decoder: decDpfInletP, min_bytes: 5 },
    { id: "017A_OUT", pid: "017A", name: "Presión Salida DPF", short: "DPF Salida", unit: "kPa", category: "dpf_exhaust", min: 0, max: 655, description: "Presión absoluta a la salida del filtro DPF (PID 017A bytes F-G).", decoder: decDpfOutletP, min_bytes: 7 },
    { id: "017C_IN", pid: "017C", name: "Temp. Entrada DPF (EGT)", short: "EGT Entrada", unit: "°C", category: "dpf_exhaust", min: 0, max: 800, warn_high: 680, description: "Temperatura antes del filtro DPF.", decoder: decDpfTempIn, min_bytes: 3 },
    { id: "017C_OUT", pid: "017C", name: "Temp. Salida DPF (EGT)", short: "EGT Salida", unit: "°C", category: "dpf_exhaust", min: 0, max: 800, warn_high: 680, description: "Temperatura a la salida del DPF.", decoder: decDpfTempOut, min_bytes: 5 },
    { id: "018C", pid: "018C", name: "Sensor O2 Banda Ancha (λ1)", short: "Lambda B1S1", unit: "λ", category: "dpf_exhaust", min: 0, max: 8, description: "Relación aire-combustible Lambda sensor 1 de banda ancha (PID 018C bytes J-K / 8192; 0xFFFF = saturado).", decoder: decO28cS1, min_bytes: 11 },
    { id: "018C_S2", pid: "018C", name: "Sensor O2 Banda Ancha (λ2)", short: "Lambda B1S2", unit: "λ", category: "dpf_exhaust", min: 0, max: 8, description: "Relación aire-combustible Lambda sensor 2 de banda ancha (PID 018C bytes L-M / 8192; 0xFFFF = saturado).", decoder: decO28cS2, min_bytes: 13 },
    { id: "0178", pid: "0178", name: "Temp. Gases Escape B1S1", short: "EGT B1S1", unit: "°C", category: "dpf_exhaust", min: 0, max: 900, warn_high: 750, description: "Sensor 1 de temperatura de escape Banco 1 (PID 0178 bytes B-C).", decoder: decEgt78, min_bytes: 3 },
    { id: "0178_S2", pid: "0178", name: "Temp. Gases Escape B1S2", short: "EGT B1S2", unit: "°C", category: "dpf_exhaust", min: 0, max: 900, warn_high: 750, description: "Sensor 2 de temperatura de escape Banco 1 (PID 0178 bytes D-E).", decoder: decEgt78S2, min_bytes: 5 },
    { id: "0178_S3", pid: "0178", name: "Temp. Gases Escape B1S3", short: "EGT B1S3", unit: "°C", category: "dpf_exhaust", min: 0, max: 900, warn_high: 750, description: "Sensor 3 de temperatura de escape Banco 1 (PID 0178 bytes F-G).", decoder: decEgt78S3, min_bytes: 7 },
    { id: "018B", pid: "018B", name: "Estado Postratamiento y Regen DPF", short: "Regen DPF", unit: "", category: "dpf_exhaust", min: 0, max: 1, description: "Estado de regeneración activa del DPF en post-tratamiento diésel (PID 018B Byte B).", decoder: decDpfAftertreatmentStatus, min_bytes: 2 },
    { id: "018B_TRIG", pid: "018B", name: "Disparador Regeneración DPF", short: "Trigger DPF", unit: "%", category: "dpf_exhaust", min: 0, max: 100, warn_high: 85, crit_high: 98, description: "Carga/disparador normalizado para próxima regeneración DPF (PID 018B Byte C).", decoder: decDpfRegenTrigger, min_bytes: 3 },
    { id: "018B_AVGT", pid: "018B", name: "Tiempo Medio Entre Regeneraciones", short: "T. Medio Regen", unit: "min", category: "dpf_exhaust", min: 0, max: 65535, description: "Tiempo promedio entre regeneraciones activas del DPF (PID 018B bytes D-E).", decoder: decDpfRegenAvgT, min_bytes: 5 },
    { id: "018B_AVGD", pid: "018B", name: "Distancia Media Entre Regeneraciones", short: "Dist. Regen", unit: "km", category: "dpf_exhaust", min: 0, max: 65535, description: "Distancia promedio entre regeneraciones activas del DPF (PID 018B bytes F-G).", decoder: decDpfRegenAvgD, min_bytes: 7 },
  ];

  const DTC_DESCRIPTIONS = {
    P00AF: "Actuador de Control de Presión de Turbo 'A' - Rendimiento / Trabado",
    P0299: "Turbo / Supercargador - Presión de Sobrealimentación Baja (Underboost)",
    P0234: "Turbo / Supercargador - Sobrepresión (Overboost)",
    P0100: "Circuito de Sensor de Flujo de Masa de Aire (MAF) - Falla",
    P0101: "Sensor MAF - Rango / Rendimiento",
    P0102: "Sensor MAF - Señal Baja (¿Desconectado o cableado?)",
    P0103: "Sensor MAF - Señal Alta",
    P0105: "Circuito de Sensor MAP - Falla",
    P0106: "Sensor MAP / Barométrico - Rango / Rendimiento",
    P0107: "Sensor MAP - Señal Baja",
    P0108: "Sensor MAP - Señal Alta",
    P0110: "Sensor Temperatura Aire Admisión (IAT) - Falla Circuito",
    P0112: "Sensor IAT - Señal Baja",
    P0113: "Sensor IAT - Señal Alta (circuito abierto o desconectado)",
    P0115: "Sensor Temperatura Refrigerante (ECT) - Falla Circuito",
    P0116: "Sensor ECT - Rango / Rendimiento",
    P0117: "Sensor ECT - Señal Baja (Temperatura muy alta o corto)",
    P0118: "Sensor ECT - Señal Alta (¿Sensor desconectado?)",
    P0128: "Termostato Refrigerante - Temperatura por debajo del umbral",
    P0217: "Condición de Sobretemperatura del Motor",
    P0400: "Flujo EGR - Falla",
    P0401: "EGR - Flujo Insuficiente",
    P0402: "EGR - Flujo Excesivo",
    P0403: "Circuito Control Válvula EGR - Falla Eléctrica",
    P0404: "EGR - Rango / Rendimiento Control",
    P0405: "Sensor Posición EGR 'A' - Señal Baja",
    P0406: "Sensor Posición EGR 'A' - Señal Alta",
    P2002: "Eficiencia DPF por debajo del umbral",
    P2452: "Sensor Presión Diferencial DPF - Falla Circuito",
    P2453: "Sensor Presión Diferencial DPF - Rango / Rendimiento",
    P2463: "Filtro DPF - Acumulación de Hollín",
    P2263: "Sistema de Sobrealimentación - Rendimiento",
    P0087: "Presión Riel Combustible Demasiado Baja",
    P0088: "Presión Riel Combustible Demasiado Alta",
    P0562: "Voltaje del Sistema Bajo",
    P0563: "Voltaje del Sistema Alto",
    U0100: "Pérdida de Comunicación con ECM/PCM",
  };

  // Códigos de respuesta negativa ISO 14229 (UDS NRC)
  const NRC_DESCRIPTIONS = {
    "10": "Rechazo general del servicio (General Reject)",
    "11": "Servicio no soportado por el módulo (Service Not Supported)",
    "12": "Subfunción no soportada (Sub-Function Not Supported)",
    "13": "Longitud de mensaje incorrecta o formato inválido (Incorrect Message Length)",
    "14": "Respuesta demasiado larga (Response Too Long)",
    "21": "Módulo ocupado, reintentar solicitud (Busy Repeat Request)",
    "22": "Condiciones no correctas para ejecutar el servicio (Conditions Not Correct)",
    "24": "Error de secuencia de solicitud (Request Sequence Error)",
    "25": "Sin respuesta de componente de subred (No Response From Subnet Component)",
    "26": "Falla impide la ejecución de la acción solicitada",
    "31": "Solicitud fuera de rango — DID o parámetro no soportado (Request Out Of Range)",
    "33": "Acceso de seguridad denegado (Security Access Denied)",
    "35": "Llave de seguridad inválida (Invalid Key)",
    "36": "Cantidad máxima de intentos de seguridad excedida",
    "37": "Tiempo de retardo de seguridad aún no expirado",
    "70": "Carga o descarga no aceptada (Upload Download Not Accepted)",
    "71": "Transferencia de datos suspendida (Transfer Data Suspended)",
    "72": "Falla general de programación (General Programming Failure)",
    "73": "Contador de secuencia de bloque incorrecto",
    "78": "Solicitud recibida correctamente — respuesta pendiente (Response Pending)",
    "7E": "Subfunción no soportada en la sesión de diagnóstico activa",
    "7F": "Servicio no soportado en la sesión de diagnóstico activa",
  };

  function describeNrc(nrc) {
    let nrcInt = 0;
    if (typeof nrc === "number") {
      nrcInt = nrc & 0xff;
    } else {
      const cleaned = String(nrc || "").replace(/^0x/i, "").trim();
      nrcInt = parseInt(cleaned, 16);
      if (Number.isNaN(nrcInt)) nrcInt = 0;
    }
    const hex = nrcInt.toString(16).toUpperCase().padStart(2, "0");
    return NRC_DESCRIPTIONS[hex] || `Código de respuesta negativa UDS desconocido (0x${hex})`;
  }

  function describeDtc(code) {
    if (DTC_DESCRIPTIONS[code]) return DTC_DESCRIPTIONS[code];
    const p = code[0];
    if (p === "P") return "Código de Tren Motriz (Powertrain) OBD-II";
    if (p === "C") return "Código de Chasis (ABS / ESP / Tracción)";
    if (p === "B") return "Código de Carrocería (BCM / SRS / Confort)";
    if (p === "U") return "Código de Red CAN Bus";
    return "Código de falla OBD-II";
  }

  function decodeDtcPair(b1Hex, b2Hex) {
    const b1 = parseInt(b1Hex, 16);
    const b2 = parseInt(b2Hex, 16);
    if (!b1 && !b2) return null;
    const prefix = ["P", "C", "B", "U"][(b1 & 0xc0) >> 6];
    const d1 = (b1 & 0x30) >> 4;
    const d2 = (b1 & 0x0f).toString(16).toUpperCase();
    return `${prefix}${d1}${d2}${b2.toString(16).toUpperCase().padStart(2, "0")}`;
  }

  const _ELM_IGNORE_LINES = new Set([
    "OK",
    "SEARCHING...",
    "BUS INIT...",
    "BUS INIT: ...OK",
    "ACT ALERT",
    "LV RESET",
  ]);

  const _ELM_ERROR_MARKERS = [
    "NO DATA",
    "UNABLE TO CONNECT",
    "CAN ERROR",
    "BUS INIT: ERROR",
    "BUS ERROR",
    "DATA ERROR",
    "BUFFER FULL",
    "STOPPED",
    "?",
  ];

  const _HEX_PAIR_RE = /^[0-9A-Fa-f]{2}$/;
  const _CAN_ID_RE = /^(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{8})$/;
  const _INDEXED_LINE_RE = /^([0-9A-Fa-f]+):\s*(.*)$/;

  const BUS_PROTOCOLS = {
    ATSP0: {
      code: "ATSP0",
      name: "Auto (Detección Automática ELM327)",
      family: "auto",
      can_bits: null,
      baud_kbps: null,
      protocol: "obd2_j1979",
    },
    ATSP1: {
      code: "ATSP1",
      name: "SAE J1850 PWM (41.6 kbps)",
      family: "j1850_pwm",
      can_bits: null,
      baud_kbps: 41.6,
      protocol: "j1850",
    },
    ATSP2: {
      code: "ATSP2",
      name: "SAE J1850 VPW (10.4 kbps)",
      family: "j1850_vpw",
      can_bits: null,
      baud_kbps: 10.4,
      protocol: "j1850",
    },
    ATSP3: {
      code: "ATSP3",
      name: "ISO 9141-2 (5 baud init, 10.4 kbps)",
      family: "iso9141",
      can_bits: null,
      baud_kbps: 10.4,
      protocol: "kwp2000_iso14230",
    },
    ATSP4: {
      code: "ATSP4",
      name: "ISO 14230-4 KWP2000 (5 baud init, 10.4 kbps)",
      family: "kwp2000",
      can_bits: null,
      baud_kbps: 10.4,
      protocol: "kwp2000_iso14230",
    },
    ATSP5: {
      code: "ATSP5",
      name: "ISO 14230-4 KWP2000 (Fast init, 10.4 kbps)",
      family: "kwp2000",
      can_bits: null,
      baud_kbps: 10.4,
      protocol: "kwp2000_iso14230",
    },
    ATSP6: {
      code: "ATSP6",
      name: "ISO 15765-4 CAN (11-bit, 500 kbps)",
      family: "can_11bit",
      can_bits: 11,
      baud_kbps: 500,
      protocol: "uds_iso14229",
    },
    ATSP7: {
      code: "ATSP7",
      name: "ISO 15765-4 CAN (29-bit, 500 kbps)",
      family: "can_29bit",
      can_bits: 29,
      baud_kbps: 500,
      protocol: "uds_iso14229",
    },
    ATSP8: {
      code: "ATSP8",
      name: "ISO 15765-4 CAN (11-bit, 250 kbps)",
      family: "can_11bit",
      can_bits: 11,
      baud_kbps: 250,
      protocol: "uds_iso14229",
    },
    ATSP9: {
      code: "ATSP9",
      name: "ISO 15765-4 CAN (29-bit, 250 kbps)",
      family: "can_29bit",
      can_bits: 29,
      baud_kbps: 250,
      protocol: "uds_iso14229",
    },
    ATSPA: {
      code: "ATSPA",
      name: "SAE J1939 CAN (29-bit, 250 kbps)",
      family: "j1939",
      can_bits: 29,
      baud_kbps: 250,
      protocol: "j1939",
    },
    ATSPB: {
      code: "ATSPB",
      name: "CAN User1 (11-bit, 125 kbps)",
      family: "can_user1",
      can_bits: 11,
      baud_kbps: 125,
      protocol: "uds_iso14229",
    },
    ATSPC: {
      code: "ATSPC",
      name: "CAN User2 (11-bit, 50 kbps)",
      family: "can_user2",
      can_bits: 11,
      baud_kbps: 50,
      protocol: "uds_iso14229",
    },
    STP53: {
      code: "STP53",
      name: "STN MS-CAN ISO 15765 (11-bit, 125 kbps)",
      family: "ms_can",
      can_bits: 11,
      baud_kbps: 125,
      protocol: "uds_iso14229",
      requires_stn: true,
    },
    STP54: {
      code: "STP54",
      name: "STN MS-CAN ISO 15765 (29-bit, 125 kbps)",
      family: "ms_can_29bit",
      can_bits: 29,
      baud_kbps: 125,
      protocol: "uds_iso14229",
      requires_stn: true,
    },
    STP63: {
      code: "STP63",
      name: "STN SW-CAN GMLAN ISO 15765 (11-bit, 33.3 kbps)",
      family: "sw_can",
      can_bits: 11,
      baud_kbps: 33.3,
      protocol: "uds_iso14229",
      requires_stn: true,
    },
    STP64: {
      code: "STP64",
      name: "STN SW-CAN GMLAN ISO 15765 (29-bit, 33.3 kbps)",
      family: "sw_can_29bit",
      can_bits: 29,
      baud_kbps: 33.3,
      protocol: "uds_iso14229",
      requires_stn: true,
    },
  };

  function normalizeBusProtocol(code) {
    return String(code || "").trim().toUpperCase().replace(/\s+/g, "");
  }

  function formatBusProtocolCmd(code) {
    const norm = normalizeBusProtocol(code);
    if (norm.startsWith("STP") && norm.length > 3) {
      return `STP ${norm.slice(3)}`;
    }
    return norm || "ATSP6";
  }

  const _STANDARD_CAN_11BIT_EXTRA = [
    "700", "710", "720", "726", "730", "740",
    "750", "760", "780", "7A0", "7C0", "7D0",
  ];
  const _SW_CAN_11BIT_IDS = ["241", "244", "24C", "252", "640", "7E0", "7E1", "7E2"];
  const _CAN_29BIT_ECU_IDS = ["00", "10", "11", "18", "28", "30", "40", "50", "60", "70", "F1"];
  const _KWP2000_TARGET_ADDRS = ["10", "11", "28", "33", "40"];
  const _J1850_TARGET_ADDRS = ["10", "11", "28", "40", "58", "60"];

  const _J1850_PWM_VALID_SIDS = new Set([0x41, 0x42, 0x43, 0x44, 0x46, 0x47, 0x49, 0x4a, 0x50, 0x5a, 0x62, 0x7f]);

  function _extractLegacyBusFrame(hexOnly) {
    if (hexOnly.length < 5) return { rxId: "DEFAULT", payload: hexOnly };
    const b0 = parseInt(hexOnly[0], 16);
    const b1 = hexOnly[1];
    const b1Int = parseInt(b1, 16);
    const kwpLen = b0 & 0x3f;
    if (((b0 & 0xc0) === 0x80 || (b0 & 0xc0) === 0xc0) && b1 === "F1") {
      if (kwpLen > 0 && hexOnly.length === kwpLen + 4) {
        return { rxId: hexOnly[2], payload: hexOnly.slice(3, -1) };
      }
      if (kwpLen === 0 && hexOnly.length >= 6 && hexOnly.length === parseInt(hexOnly[3], 16) + 5) {
        return { rxId: hexOnly[2], payload: hexOnly.slice(4, -1) };
      }
    } else if (
      (b0 === 0x48 && b1Int === 0x6b) ||
      (b0 === 0x68 && b1Int === 0x6a) ||
      (b0 === 0x61 && b1Int === 0x6a) ||
      (b0 === 0x6c && b1 === "F1")
    ) {
      return { rxId: hexOnly[2], payload: hexOnly.slice(3, -1) };
    } else if (b0 === 0x41 && b1Int === 0x6b) {
      const b3Int = parseInt(hexOnly[3], 16);
      if (hexOnly.length >= 6 && _J1850_PWM_VALID_SIDS.has(b3Int) && (b3Int !== 0x41 || hexOnly.length >= 7)) {
        return { rxId: hexOnly[2], payload: hexOnly.slice(3, -1) };
      }
    }
    return { rxId: "DEFAULT", payload: hexOnly };
  }

  function _isHexByte(token) {
    return _HEX_PAIR_RE.test(token);
  }

  function _isCanId(token) {
    return _CAN_ID_RE.test(token);
  }

  function _finalizePayload(rxId, payloadHex, isotpValid, frameCount, rawFrames) {
    const payloadUpper = payloadHex.map((b) => String(b).toUpperCase());
    const payloadBytes = payloadUpper.map((b) => parseInt(b, 16));
    const sid = payloadUpper.length ? payloadUpper[0] : null;
    const isNegative = payloadUpper.length >= 3 && payloadUpper[0] === "7F";
    let nrc = null;
    if (isNegative) {
      const nrcHex = payloadUpper[2];
      nrc = {
        request_sid: payloadUpper[1],
        nrc: nrcHex,
        nrc_int: parseInt(nrcHex, 16),
        description: describeNrc(nrcHex),
      };
    }
    return {
      rx_id: rxId,
      payload: payloadUpper,
      payload_bytes: payloadBytes,
      sid,
      is_negative: isNegative,
      nrc,
      isotp_valid: isotpValid,
      frame_count: frameCount,
      raw_frames: rawFrames,
    };
  }

  function _splitLinesOrFlatFrames(rawText) {
    const cleaned = String(rawText).replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/>/g, "");
    const rawLines = cleaned.split("\n").map((ln) => ln.trim()).filter(Boolean);
    const expanded = [];
    for (const ln of rawLines) {
      const upper = ln.toUpperCase();
      if (_ELM_IGNORE_LINES.has(upper) || _ELM_ERROR_MARKERS.some((err) => upper === err || upper.includes(err))) {
        expanded.push(ln);
        continue;
      }
      if (ln.includes(":")) {
        expanded.push(ln);
        continue;
      }
      const tokens = ln.split(/\s+/);
      const canPositions = [];
      tokens.forEach((tok, idx) => {
        if (_isCanId(tok)) canPositions.push(idx);
      });
      if (canPositions.length > 1 && canPositions[0] === 0) {
        for (let i = 0; i < canPositions.length; i++) {
          const start = canPositions[i];
          const end = i + 1 < canPositions.length ? canPositions[i + 1] : tokens.length;
          expanded.push(tokens.slice(start, end).join(" "));
        }
      } else {
        expanded.push(ln);
      }
    }
    return expanded;
  }

  /**
   * Parsea respuestas ELM327 con encabezados CAN (ATH1: 11-bit y 29-bit) o sin ellos (ATH0 / líneas '0:').
   * Agrupa por `rx_id`, reensambla tramas ISO-TP (SF/FF/CF) y extrae NRCs UDS (`7F <SID> <NRC>`).
   */
  function parseElmFrames(rawText) {
    const result = {
      frames: [],
      by_rx_id: {},
      negative_responses: [],
      errors: [],
    };
    if (!rawText || typeof rawText !== "string") return result;

    const lines = _splitLinesOrFlatFrames(rawText);
    const isotpState = {};
    let indexedChunks = [];
    let indexedExpectedLen = null;

    function flushIndexed() {
      if (!indexedChunks.length) return;
      let flat = [];
      for (const chunk of indexedChunks) flat = flat.concat(chunk);
      let valid = true;
      if (indexedExpectedLen !== null) {
        if (flat.length < indexedExpectedLen) {
          valid = false;
          _emitTrace(
            "warn",
            "obd_core",
            "indexed_frame_malformed",
            `Truncated indexed ELM frame (${flat.length}/${indexedExpectedLen} bytes)`,
            { expected_len: indexedExpectedLen, actual_len: flat.length },
            "indexed_frame_malformed",
            30000
          );
        } else {
          flat = flat.slice(0, indexedExpectedLen);
        }
      }
      const frameObj = _finalizePayload("DEFAULT", flat, valid, indexedChunks.length, []);
      result.frames.push(frameObj);
      result.by_rx_id["DEFAULT"] = frameObj;
      if (frameObj.is_negative) {
        result.negative_responses.push({ rx_id: "DEFAULT", ...frameObj.nrc });
        _emitTrace(
          "debug",
          "obd_core",
          "uds_negative_response",
          `UDS NRC 0x${frameObj.nrc?.nrc || "??"} (${frameObj.nrc?.description || ""})`,
          { rx_id: "DEFAULT", ...frameObj.nrc },
          `nrc:DEFAULT:${frameObj.nrc?.sid}:${frameObj.nrc?.nrc}`,
          30000
        );
      }
      indexedChunks = [];
      indexedExpectedLen = null;
    }

    function commitIsotp(rxId, state) {
      const payload = state.buffer;
      const expected = state.expected_len;
      const valid = state.valid && payload.length >= expected;
      if (!valid) {
        _emitTrace(
          "warn",
          "obd_core",
          "isotp_malformed",
          `Incomplete/invalid ISO-TP frame from ${rxId} (${payload.length}/${expected} bytes)`,
          { rx_id: rxId, expected_len: expected, actual_len: payload.length, state_valid: state.valid },
          `isotp_malformed:${rxId}`,
          30000
        );
      }
      const finalBytes = expected !== null && expected !== undefined ? payload.slice(0, expected) : payload;
      const frameObj = _finalizePayload(rxId, finalBytes, valid, state.frame_count, state.raw_frames);
      result.frames.push(frameObj);
      result.by_rx_id[rxId] = frameObj;
      if (frameObj.is_negative) {
        result.negative_responses.push({ rx_id: rxId, ...frameObj.nrc });
        _emitTrace(
          "debug",
          "obd_core",
          "uds_negative_response",
          `UDS NRC 0x${frameObj.nrc?.nrc || "??"} (${frameObj.nrc?.description || ""})`,
          { rx_id: rxId, ...frameObj.nrc },
          `nrc:${rxId}:${frameObj.nrc?.sid}:${frameObj.nrc?.nrc}`,
          30000
        );
      }
    }

    for (const ln of lines) {
      const upper = ln.trim().toUpperCase();
      if (!upper || _ELM_IGNORE_LINES.has(upper)) continue;

      const matchedErr = _ELM_ERROR_MARKERS.find((m) => upper === m || upper.startsWith(m));
      if (matchedErr) {
        result.errors.push(upper);
        _emitTrace(
          "warn",
          "obd_core",
          "elm_error_marker",
          `ELM error response: ${upper}`,
          { marker: matchedErr, line: upper },
          `elm_err:${matchedErr}`,
          30000
        );
        continue;
      }

      // Caso 1: Línea indexada ELM327 ("0: 62 F1 90 ...")
      const mIdx = upper.match(_INDEXED_LINE_RE);
      if (mIdx) {
        const restTokens = mIdx[2].split(/\s+/).filter(_isHexByte);
        if (restTokens.length) indexedChunks.push(restTokens);
        continue;
      }

      const tokens = upper.split(/\s+/);
      if (tokens.length === 1 && _isCanId(tokens[0]) && tokens[0].length === 3) {
        const parsedLen = parseInt(tokens[0], 16);
        if (!Number.isNaN(parsedLen)) {
          indexedExpectedLen = parsedLen;
          continue;
        }
      }

      // Caso 2: Línea ATH1 con CAN ID al inicio (11-bit 3 chars o 29-bit 8 chars)
      if (tokens.length >= 2 && _isCanId(tokens[0]) && tokens.slice(1).every(_isHexByte)) {
        flushIndexed();
        const rxId = tokens[0];
        const frameBytes = tokens.slice(1);
        const pci = parseInt(frameBytes[0], 16);
        const pciType = (pci & 0xf0) >> 4;

        if (pciType === 0) {
          let sfLen = pci & 0x0f;
          let dataSlice = frameBytes.slice(1);
          if (sfLen === 0 && frameBytes.length >= 2) {
            sfLen = parseInt(frameBytes[1], 16);
            dataSlice = frameBytes.slice(2);
          }
          const valid = sfLen > 0 && dataSlice.length >= sfLen;
          const payload = sfLen > 0 ? dataSlice.slice(0, sfLen) : dataSlice;
          const frameObj = _finalizePayload(rxId, payload, valid, 1, [ln]);
          result.frames.push(frameObj);
          result.by_rx_id[rxId] = frameObj;
          if (frameObj.is_negative) {
            result.negative_responses.push({ rx_id: rxId, ...frameObj.nrc });
            _emitTrace(
              "debug",
              "obd_core",
              "uds_negative_response",
              `UDS NRC 0x${frameObj.nrc?.nrc || "??"} (${frameObj.nrc?.description || ""})`,
              { rx_id: rxId, ...frameObj.nrc },
              `nrc:${rxId}:${frameObj.nrc?.sid}:${frameObj.nrc?.nrc}`,
              30000
            );
          }
        } else if (pciType === 1) {
          if (frameBytes.length < 2) {
            _emitTrace("warn", "obd_core", "isotp_malformed", `Short ISO-TP FF from ${rxId}`, { rx_id: rxId, line: upper }, `isotp_ff:${rxId}`, 30000);
            continue;
          }
          const totalLen = ((pci & 0x0f) << 8) | parseInt(frameBytes[1], 16);
          if (isotpState[rxId]) {
            commitIsotp(rxId, isotpState[rxId]);
            delete isotpState[rxId];
          }
          const firstData = frameBytes.slice(2);
          isotpState[rxId] = {
            expected_len: totalLen,
            buffer: firstData.slice(),
            next_seq: 1,
            valid: totalLen > 0,
            frame_count: 1,
            raw_frames: [ln],
          };
          if (isotpState[rxId].buffer.length >= totalLen) {
            commitIsotp(rxId, isotpState[rxId]);
            delete isotpState[rxId];
          }
        } else if (pciType === 2) {
          const seq = pci & 0x0f;
          const state = isotpState[rxId];
          if (!state) {
            _emitTrace(
              "warn",
              "obd_core",
              "isotp_malformed",
              `Unexpected ISO-TP CF without FF from ${rxId}`,
              { rx_id: rxId, seq, line: upper },
              `isotp_cf_orphan:${rxId}`,
              30000
            );
            const frameObj = _finalizePayload(rxId, frameBytes.slice(1), false, 1, [ln]);
            result.frames.push(frameObj);
            result.by_rx_id[rxId] = frameObj;
            continue;
          }
          if (seq !== state.next_seq) {
            state.valid = false;
            _emitTrace(
              "warn",
              "obd_core",
              "isotp_malformed",
              `ISO-TP sequence mismatch on ${rxId} (expected ${state.next_seq}, got ${seq})`,
              { rx_id: rxId, expected_seq: state.next_seq, actual_seq: seq },
              `isotp_seq:${rxId}`,
              30000
            );
          }
          state.next_seq = (seq + 1) & 0x0f;
          state.buffer.push(...frameBytes.slice(1));
          state.frame_count += 1;
          state.raw_frames.push(ln);
          if (state.buffer.length >= state.expected_len) {
            commitIsotp(rxId, state);
            delete isotpState[rxId];
          }
        } else if (pciType === 3) {
          continue;
        } else {
          _emitTrace(
            "warn",
            "obd_core",
            "isotp_malformed",
            `Unknown ISO-TP PCI type ${pciType} from ${rxId}`,
            { rx_id: rxId, pci_type: pciType, line: upper },
            `isotp_pci:${rxId}:${pciType}`,
            30000
          );
          const frameObj = _finalizePayload(rxId, frameBytes, false, 1, [ln]);
          result.frames.push(frameObj);
          result.by_rx_id[rxId] = frameObj;
        }
        continue;
      }

      // Caso 3: Línea KWP2000/ISO-9141/J1850 con encabezado ATH1 o línea ATH0 plana con bytes hex
      const hexOnly = tokens.filter(_isHexByte).map((t) => t.toUpperCase());
      if (hexOnly.length) {
        flushIndexed();
        const { rxId: frameRxId, payload: framePayload } = _extractLegacyBusFrame(hexOnly);
        const frameObj = _finalizePayload(frameRxId, framePayload, true, 1, [ln]);
        result.frames.push(frameObj);
        result.by_rx_id[frameRxId] = frameObj;
        if (frameObj.is_negative) {
          result.negative_responses.push({ rx_id: frameRxId, ...frameObj.nrc });
        }
      }
    }

    flushIndexed();
    for (const [rxId, state] of Object.entries(isotpState)) {
      commitIsotp(rxId, state);
    }

    return result;
  }

  const SLCAN_BAUD_CMDS = {
    10: "S0",
    20: "S1",
    50: "S2",
    100: "S3",
    125: "S4",
    250: "S5",
    500: "S6",
    800: "S7",
    1000: "S8",
  };

  const _SLCAN_HEX_RE = /^[0-9A-F]+$/;

  function parseSlcanFrame(line) {
    const raw = String(line || "").trim().replace(/[\r\n]+/g, "");
    if (raw.length < 5) return null;
    const kind = raw[0];
    if (!["t", "T", "r", "R"].includes(kind)) return null;
    const extended = kind === "T" || kind === "R";
    const rtr = kind === "r" || kind === "R";
    const idLen = extended ? 8 : 3;
    if (raw.length < 1 + idLen + 1) return null;

    const canId = raw.slice(1, 1 + idLen).toUpperCase();
    if (!_SLCAN_HEX_RE.test(canId)) return null;
    const dlcCh = raw[1 + idLen];
    if (!/^[0-8]$/.test(dlcCh)) return null;
    const dlc = parseInt(dlcCh, 10);

    const rest = raw.slice(1 + idLen + 1).toUpperCase();
    if (rest && !_SLCAN_HEX_RE.test(rest)) return null;

    if (rtr) {
      if (rest.length !== 0 && rest.length !== 4) return null;
      return {
        kind,
        can_id: canId,
        extended,
        rtr: true,
        dlc,
        data: [],
        payload_hex: "",
        timestamp_hex: rest.length === 4 ? rest : null,
        raw,
      };
    }

    const expectedHexLen = dlc * 2;
    let tsHex = null;
    if (rest.length === expectedHexLen + 4) {
      tsHex = rest.slice(expectedHexLen);
    } else if (rest.length !== expectedHexLen) {
      return null;
    }

    const dataHex = rest.slice(0, expectedHexLen);
    const data = [];
    for (let i = 0; i < expectedHexLen; i += 2) {
      data.push(dataHex.slice(i, i + 2));
    }
    return {
      kind,
      can_id: canId,
      extended,
      rtr: false,
      dlc,
      data,
      payload_hex: data.join(" "),
      timestamp_hex: tsHex,
      raw,
    };
  }

  function encodeSlcanFrame(canId, dataBytes = [], extended = null, rtr = false) {
    let cidClean = String(canId || "").trim().toUpperCase().replace(/\s+/g, "");
    if (cidClean.startsWith("0X")) cidClean = cidClean.slice(2);
    if (!cidClean || !_SLCAN_HEX_RE.test(cidClean)) {
      throw new Error(`Invalid CAN ID for SLCAN: ${canId}`);
    }
    const isExt = extended === null || extended === undefined ? cidClean.length > 3 : Boolean(extended);
    const cidFmt = isExt ? cidClean.padStart(8, "0") : cidClean.padStart(3, "0");
    if (cidFmt.length !== (isExt ? 8 : 3)) {
      throw new Error(`CAN ID out of range for SLCAN: ${canId}`);
    }

    const rawItems = Array.isArray(dataBytes) ? dataBytes : Array.from(dataBytes || []);
    if (rawItems.length > 8) {
      throw new Error(`Max CAN DLC is 8 bytes (got ${rawItems.length})`);
    }
    const dlc = rawItems.length;
    if (rtr) {
      return `${isExt ? "R" : "r"}${cidFmt}${dlc}`;
    }

    const hexBytes = rawItems.map((item) => {
      if (typeof item === "number") {
        if (!Number.isInteger(item) || item < 0 || item > 255) {
          throw new Error(`Byte out of range: ${item}`);
        }
        return item.toString(16).toUpperCase().padStart(2, "0");
      }
      const bStr = String(item).trim().toUpperCase().padStart(2, "0");
      if (!_isHexByte(bStr)) {
        throw new Error(`Invalid hex byte for SLCAN: ${item}`);
      }
      return bStr;
    });

    return `${isExt ? "T" : "t"}${cidFmt}${dlc}${hexBytes.join("")}`;
  }

  function parseElmMonitorLine(line) {
    const raw = String(line || "").trim().replace(/>/g, "").trim();
    if (!raw) return null;
    const upper = raw.toUpperCase();
    if (_ELM_IGNORE_LINES.has(upper) || _ELM_ERROR_MARKERS.some((m) => upper === m || upper.startsWith(m))) {
      return null;
    }
    const hasDataError = upper.includes("<DATA ERROR>");
    const cleanUpper = upper.replace(/<DATA ERROR>/g, "").trim();
    const tokens = cleanUpper.split(/\s+/);
    if (!tokens.length || !_isCanId(tokens[0])) return null;
    const canId = tokens[0];
    const data = tokens.slice(1).filter(_isHexByte);
    if (data.length !== tokens.length - 1 || data.length > 8) return null;
    return {
      can_id: canId,
      extended: canId.length === 8,
      dlc: data.length,
      data,
      payload_hex: data.join(" "),
      error: hasDataError ? "DATA ERROR" : null,
      raw,
    };
  }

  function _inferDbcCategory(name, unit) {
    const text = `${name || ""} ${unit || ""}`.toLowerCase();
    const u = String(unit || "").trim();
    if (text.includes("rpm") || text.includes("engine") || text.includes("torque")) return "engine";
    if (text.includes("temp") || text.includes("coolant") || ["C", "°C", "degC", "F"].includes(u)) return "thermal";
    if (text.includes("volt") || text.includes("amp") || text.includes("batt") || text.includes("soc") || ["V", "A", "mV"].includes(u)) return "electrical";
    if (text.includes("press") || text.includes("boost") || text.includes("map") || text.includes("kpa") || text.includes("bar")) return "air_fuel";
    if (text.includes("speed") || text.includes("km/h") || text.includes("mph") || text.includes("wheel")) return "vehicle";
    return "can_dbc";
  }

  function _formatDbcCanId(rawIdNum) {
    const extended = (rawIdNum & 0x80000000) !== 0;
    const canIdInt = rawIdNum & 0x1FFFFFFF;
    const canIdHex = (extended || canIdInt > 0x7FF)
      ? canIdInt.toString(16).toUpperCase().padStart(8, "0")
      : canIdInt.toString(16).toUpperCase().padStart(3, "0");
    return { canIdHex, canIdInt, extended };
  }

  function parseDbc(dbcText, opts = {}) {
    if (typeof dbcText !== "string" || !dbcText.trim()) {
      throw new Error("El archivo/texto DBC está vacío.");
    }
    const moduleCode = String(opts.moduleCode || opts.module_code || "CAN_MON").trim().toUpperCase() || "CAN_MON";
    const boRe = /^\s*BO_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(\d+)\s+([A-Za-z0-9_]+)/;
    const sgRe = /^\s*SG_\s+([A-Za-z0-9_]+)(?:\s+(M|m\d+))?\s*:\s*(\d+)\|(\d+)@([01])([+-])\s*\(\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*,\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*\)\s*\[\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*\|\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*\]\s*"([^"]*)"/;
    const valBlockRe = /VAL_\s+(\d+)\s+([A-Za-z0-9_]+)\s+((?:-?\d+\s+"[^"]*"\s*)+)\s*;/g;
    const valPairRe = /(-?\d+)\s+"([^"]*)"/g;
    const cmSgRe = /CM_\s+SG_\s+(\d+)\s+([A-Za-z0-9_]+)\s+"((?:[^"\\]|\\.)*)"\s*;/gs;

    const messages = [];
    const signals = [];
    const warnings = [];
    const lookup = new Map();
    let currentMsg = null;

    for (const line of dbcText.split(/\r?\n/)) {
      const boM = line.match(boRe);
      if (boM) {
        const rawId = Number(boM[1]);
        const msgName = boM[2];
        const dlc = Number(boM[3]);
        const txNode = boM[4];
        if (msgName === "VECTOR__INDEPENDENT_SIG_MSG" || rawId === 0xC0000000) {
          currentMsg = null;
          warnings.push(`Mensaje auxiliar omitido: ${msgName}`);
          continue;
        }
        const { canIdHex, canIdInt, extended } = _formatDbcCanId(rawId);
        currentMsg = {
          raw_id: rawId,
          can_id: canIdHex,
          can_id_int: canIdInt,
          extended,
          name: msgName,
          dlc,
          transmitter: txNode,
        };
        messages.push(currentMsg);
        continue;
      }

      const sgM = line.match(sgRe);
      if (sgM) {
        if (!currentMsg) continue;
        const sigName = sgM[1];
        const mux = sgM[2];
        const startBit = Number(sgM[3]);
        const bitLen = Math.max(1, Number(sgM[4]));
        const byteOrder = sgM[5];
        const signChar = sgM[6];
        const factor = Number(sgM[7]);
        const offset = Number(sgM[8]);
        let minVal = Number(sgM[9]);
        let maxVal = Number(sgM[10]);
        const unit = sgM[11].trim();

        if (mux) {
          warnings.push(`Señal ${sigName} (${currentMsg.can_id}) usa multiplexor '${mux}'; importada con layout directo.`);
        }
        const endian = byteOrder === "0" ? "big" : "little";
        const bix = byteOrder === "0"
          ? Math.floor(startBit / 8) * 8 + (7 - (startBit % 8))
          : startBit;

        if (minVal === 0 && maxVal === 0) maxVal = 100;
        const dlcCap = currentMsg.dlc > 0 ? currentMsg.dlc : 8;
        const minBytes = Math.max(1, Math.min(dlcCap, Math.ceil((bix + bitLen) / 8)));
        const cleanKey = sigName.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "SIG";
        const signalKey = `CAN_${currentMsg.can_id}_${cleanKey}`;

        const sigObj = {
          signal_key: signalKey,
          module_code: moduleCode,
          command: `CAN:${currentMsg.can_id}`,
          response_prefix: currentMsg.can_id,
          name: sigName,
          short_name: sigName.slice(0, 18),
          unit,
          category: _inferDbcCategory(sigName, unit),
          min_val: minVal,
          max_val: maxVal,
          description: `DBC ${currentMsg.name} (0x${currentMsg.can_id})`,
          bix,
          bit_len: bitLen,
          endian,
          signed: signChar === "-" ? 1 : 0,
          mul: factor,
          div: 1.0,
          add_offset: offset,
          round_digits: null,
          min_bytes: minBytes,
          enum_map: null,
          validation_status: "community",
          access_mode: "read_only",
          source: "dbc",
        };
        signals.push(sigObj);
        lookup.set(`${currentMsg.raw_id}|${sigName}`, sigObj);
        continue;
      }

      if (currentMsg && !line.trim()) {
        currentMsg = null;
      }
    }

    for (const vm of dbcText.matchAll(valBlockRe)) {
      const target = lookup.get(`${Number(vm[1])}|${vm[2]}`);
      if (!target) continue;
      const enumMap = {};
      for (const pm of vm[3].matchAll(valPairRe)) {
        enumMap[String(Number(pm[1]))] = pm[2];
      }
      if (Object.keys(enumMap).length) target.enum_map = enumMap;
    }

    for (const cm of dbcText.matchAll(cmSgRe)) {
      const target = lookup.get(`${Number(cm[1])}|${cm[2]}`);
      if (!target) continue;
      const desc = cm[3].replace(/\\"/g, '"').trim();
      if (desc) target.description = desc;
    }

    return {
      ok: true,
      messages_parsed: messages.length,
      signals_parsed: signals.length,
      messages,
      signals,
      warnings,
    };
  }

  function _stripHexPrefix(payloadHex, prefixHex) {
    if (!prefixHex) return payloadHex;
    const prefTokens = String(prefixHex).replace(/\s+/g, "").toUpperCase().match(/.{2}/g) || [];
    if (!prefTokens.length) return payloadHex;
    if (payloadHex.length < prefTokens.length) return null;
    for (let i = 0; i < prefTokens.length; i++) {
      if (String(payloadHex[i] || "").toUpperCase() !== prefTokens[i]) return null;
    }
    return payloadHex.slice(prefTokens.length);
  }

  /**
   * Reprocesa offline tramas crudas (OBD/UDS + Monitor pasivo ELM/STM/SLCAN) contra
   * el catálogo de señales/DBC vigente, sin conexión al adaptador.
   */
  function reprocessRawEntries(rawEntries, opts = {}) {
    const entries = Array.isArray(rawEntries) ? rawEntries : [];
    const activeSlug = opts.vehicleSlug || ProfileStore?.getActiveVehicleSlug?.();
    const profSignals = Array.isArray(opts.signals)
      ? opts.signals
      : (ProfileStore?.getSignals ? ProfileStore.getSignals(activeSlug) : []);

    const byCmd = new Map();
    const registerSig = (sig) => {
      const cmd = String(sig.command || sig.pid || "").replace(/\s+/g, "").toUpperCase();
      if (!cmd) return;
      if (!byCmd.has(cmd)) byCmd.set(cmd, []);
      byCmd.get(cmd).push(sig);
    };
    for (const sig of profSignals) registerSig(sig);
    for (const catSig of SENSOR_CATALOG) {
      const pid = String(catSig.pid || "").replace(/\s+/g, "").toUpperCase();
      if (pid && !byCmd.has(pid)) {
        registerSig({
          signal_key: catSig.id,
          id: catSig.id,
          command: pid,
          response_prefix: pid.startsWith("01") && pid.length === 4 ? `41${pid.slice(2)}` : null,
          name: catSig.name,
          unit: catSig.unit || "",
          min_bytes: catSig.min_bytes || 1,
          special_decoder: pid === "ATRV" ? "atrv" : null,
          legacy_decoder: catSig.decoder,
        });
      }
    }

    const signalStats = {};
    const passiveCan = {};
    const rows = [];
    let rowMapByTime = new Map();
    let totalSamples = 0;
    let passiveFrameCount = 0;

    const recordStatAndRow = (sigDef, value, entry) => {
      if (value === null || value === undefined || Number.isNaN(value)) return;
      totalSamples += 1;
      const key = sigDef.signal_key || sigDef.id;
      const isNum = typeof value === "number" && !Number.isNaN(value);
      let st = signalStats[key];
      if (!st) {
        st = {
          signal_key: key,
          name: sigDef.name || key,
          unit: sigDef.unit || "",
          command: sigDef.command || "",
          count: 0,
          first: value,
          last: value,
          min: isNum ? value : null,
          max: isNum ? value : null,
          avg: isNum ? value : null,
          _sum: isNum ? value : 0,
          _numCount: isNum ? 1 : 0,
        };
        signalStats[key] = st;
      } else {
        st.last = value;
        if (isNum) {
          st.min = st.min === null ? value : Math.min(st.min, value);
          st.max = st.max === null ? value : Math.max(st.max, value);
          st._sum += value;
          st._numCount += 1;
          st.avg = Math.round((st._sum / st._numCount) * 1000) / 1000;
        }
      }
      st.count += 1;

      const tsKey = entry.iso_time || (entry.ts !== undefined ? String(entry.ts) : `row_${rows.length}`);
      let row = rowMapByTime.get(tsKey);
      if (!row) {
        row = { Timestamp: entry.iso_time || new Date((entry.ts || 0) * 1000).toISOString() };
        rowMapByTime.set(tsKey, row);
        rows.push(row);
      }
      row[key] = value;
    };

    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const rawText = String(entry.raw_response ?? entry.raw ?? "").trim();
      const cmdRaw = String(entry.command ?? entry.cmd ?? "").trim().toUpperCase();
      const cmdCompact = cmdRaw.replace(/\s+/g, "");
      const isExplicitPassive = entry.direction === "rx_passive" || cmdCompact === "MONITOR";
      const lines = rawText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const slcanOne = lines.length === 1 ? parseSlcanFrame(lines[0]) : null;
      const isPassive = isExplicitPassive || ((cmdCompact === "" || cmdCompact === "RAW") && Boolean(slcanOne));

      if (isPassive) {
        let frames = [];
        for (const ln of lines) {
          const fr = parseSlcanFrame(ln) || parseElmMonitorLine(ln);
          if (fr && !fr.error) frames.push(fr);
        }
        if (!frames.length && isExplicitPassive && entry.rx_id && entry.assembled_hex) {
          const data = String(entry.assembled_hex).trim().split(/\s+/).filter(_isHexByte).map((x) => x.toUpperCase());
          if (data.length) frames.push({ can_id: String(entry.rx_id).toUpperCase(), data });
        }
        for (const fr of frames) {
          passiveFrameCount += 1;
          const cid = String(fr.can_id || "").toUpperCase();
          if (!passiveCan[cid]) {
            passiveCan[cid] = { can_id: cid, count: 0, dlc: (fr.data || []).length, last_hex: "", known_signals: new Set() };
          }
          const pRec = passiveCan[cid];
          pRec.count += 1;
          pRec.last_hex = (fr.data || []).join(" ");
          const sigs = [...(byCmd.get(`CAN:${cid}`) || [])];
          for (const ms of (byCmd.get("MONITOR") || [])) {
            if (String(ms.response_prefix || "").trim().toUpperCase() === cid) sigs.push(ms);
          }
          for (const sig of sigs) {
            const val = decodeSignal(sig, fr.data || [], rawText);
            if (val !== null && val !== undefined) {
              pRec.known_signals.add(sig.signal_key || sig.id);
              recordStatAndRow(sig, val, entry);
            }
          }
        }
        continue;
      }

      if (cmdCompact === "ATRV") {
        const atrvSig = (byCmd.get("ATRV") || [])[0] || { signal_key: "ATRV", name: "Battery Voltage", unit: "V", special_decoder: "atrv" };
        const val = typeof atrvSig.legacy_decoder === "function"
          ? atrvSig.legacy_decoder([], rawText)
          : decodeSignal(atrvSig, [], rawText);
        recordStatAndRow(atrvSig, val, entry);
        continue;
      }

      const parsed = parseElmFrames(rawText);
      const matched = [...(byCmd.get(cmdCompact) || [])];
      for (const fr of parsed.frames || []) {
        if (fr.is_negative || !fr.payload?.length) continue;
        let frameSigs = matched;
        if (!frameSigs.length && (!cmdCompact || cmdCompact === "RAW")) {
          frameSigs = [];
          for (const arr of byCmd.values()) {
            for (const s of arr) {
              if (s.response_prefix && _stripHexPrefix(fr.payload, s.response_prefix) !== null) {
                frameSigs.push(s);
              }
            }
          }
        }
        for (const sig of frameSigs) {
          const cmdStr = String(sig.command || "").toUpperCase();
          const pref = sig.response_prefix || (cmdStr.startsWith("01") && cmdStr.length === 4 ? `41${cmdStr.slice(2)}` : null);
          const dataBytes = pref ? _stripHexPrefix(fr.payload, pref) : fr.payload;
          if (!dataBytes) continue;
          const val = typeof sig.legacy_decoder === "function"
            ? sig.legacy_decoder(dataBytes, rawText)
            : decodeSignal(sig, dataBytes, rawText);
          recordStatAndRow(sig, val, entry);
        }
      }
    }

    for (const st of Object.values(signalStats)) {
      delete st._sum;
      delete st._numCount;
    }
    const cleanPassiveCan = {};
    for (const [cid, info] of Object.entries(passiveCan)) {
      cleanPassiveCan[cid] = { ...info, known_signals: [...info.known_signals].sort() };
    }

    return {
      ok: true,
      summary: {
        total_entries: entries.length,
        total_samples_decoded: totalSamples,
        decoded_signal_count: Object.keys(signalStats).length,
        passive_frame_count: passiveFrameCount,
      },
      rows,
      signals: signalStats,
      passive_can: cleanPassiveCan,
    };
  }

  function extractResponsePayload(rawText, expectedPrefixHex = null) {
    const parsed = parseElmFrames(rawText);
    let prefixBytes = [];
    if (expectedPrefixHex) {
      const cleanP = String(expectedPrefixHex).replace(/\s+/g, "").toUpperCase();
      for (let i = 0; i + 1 < cleanP.length; i += 2) {
        prefixBytes.push(cleanP.slice(i, i + 2));
      }
    }

    for (const frame of parsed.frames) {
      if (frame.is_negative) continue;
      const payload = frame.payload;
      if (!prefixBytes.length) {
        return { dataBytes: payload, frameOrNrc: frame, parsed };
      }
      if (payload.length >= prefixBytes.length && prefixBytes.every((b, idx) => payload[idx] === b)) {
        return { dataBytes: payload.slice(prefixBytes.length), frameOrNrc: frame, parsed };
      }
    }

    const firstNrc = parsed.negative_responses.length ? parsed.negative_responses[0] : null;
    return { dataBytes: [], frameOrNrc: firstNrc, parsed };
  }

  function _normalizeDataBytes(dataBytes) {
    if (dataBytes === null || dataBytes === undefined) return { ints: [], hexs: [] };
    if (typeof dataBytes === "string") {
      const tokens = dataBytes.replace(/:/g, " ").trim().split(/\s+/).filter(_isHexByte);
      return {
        ints: tokens.map((t) => parseInt(t, 16)),
        hexs: tokens.map((t) => t.toUpperCase()),
      };
    }
    if (dataBytes instanceof Uint8Array || Array.isArray(dataBytes)) {
      const ints = [];
      const hexs = [];
      for (const item of dataBytes) {
        if (typeof item === "number") {
          const v = item & 0xff;
          ints.push(v);
          hexs.push(v.toString(16).toUpperCase().padStart(2, "0"));
        } else if (typeof item === "string" && _isHexByte(item.trim())) {
          const v = parseInt(item.trim(), 16) & 0xff;
          ints.push(v);
          hexs.push(v.toString(16).toUpperCase().padStart(2, "0"));
        }
      }
      return { ints, hexs };
    }
    return { ints: [], hexs: [] };
  }

  function _extractBits(bytesInt, bix, bitLen, endian = "big", signed = false) {
    if (bitLen <= 0 || bix < 0) return null;
    const totalBits = bytesInt.length * 8;
    if (bix + bitLen > totalBits) return null;

    const isLittle = String(endian || "big").toLowerCase() === "little";
    let rawVal = 0n;

    if (bix % 8 === 0 && bitLen % 8 === 0) {
      const byteStart = bix / 8;
      const byteCount = bitLen / 8;
      const chunk = bytesInt.slice(byteStart, byteStart + byteCount);
      if (isLittle) {
        for (let i = chunk.length - 1; i >= 0; i--) {
          rawVal = (rawVal << 8n) | BigInt(chunk[i] & 0xff);
        }
      } else {
        for (let i = 0; i < chunk.length; i++) {
          rawVal = (rawVal << 8n) | BigInt(chunk[i] & 0xff);
        }
      }
    } else if (isLittle) {
      let total = 0n;
      for (let i = bytesInt.length - 1; i >= 0; i--) {
        total = (total << 8n) | BigInt(bytesInt[i] & 0xff);
      }
      const mask = (1n << BigInt(bitLen)) - 1n;
      rawVal = (total >> BigInt(bix)) & mask;
    } else {
      let total = 0n;
      for (let i = 0; i < bytesInt.length; i++) {
        total = (total << 8n) | BigInt(bytesInt[i] & 0xff);
      }
      const shift = BigInt(totalBits - (bix + bitLen));
      const mask = (1n << BigInt(bitLen)) - 1n;
      rawVal = (total >> shift) & mask;
    }

    if (signed) {
      const signBit = 1n << BigInt(bitLen - 1);
      if (rawVal & signBit) {
        rawVal -= 1n << BigInt(bitLen);
      }
    }
    return Number(rawVal);
  }

  const FUEL_SYSTEM_STATUS_BITS = [
    [0x01, "Lazo abierto (temp. motor insuficiente)"],
    [0x02, "Lazo cerrado (control por sonda O2)"],
    [0x04, "Lazo abierto (carga de motor / corte desacel.)"],
    [0x08, "Lazo abierto (falla del sistema)"],
    [0x10, "Lazo cerrado (falla en realimentación O2)"],
  ];

  function _decodeFuelSystemByte(byteVal) {
    if (byteVal === 0) return "Inactivo";
    const parts = FUEL_SYSTEM_STATUS_BITS.filter(([mask]) => Boolean(byteVal & mask)).map(([, label]) => label);
    if (parts.length) return parts.join(" + ");
    return `Desconocido (0x${byteVal.toString(16).toUpperCase().padStart(2, "0")})`;
  }

  function parseAtrvVoltage(rawText) {
    if (rawText === null || rawText === undefined) return null;
    const lines = String(rawText).replace(/>/g, "").replace(/\r/g, "\n").split("\n");
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.toUpperCase() === "ATRV") continue;
      const m = line.match(/^(\d+(?:\.\d+)?)V$/i);
      if (m) return Math.round(parseFloat(m[1]) * 100) / 100;
    }
    return null;
  }

  function _runSpecialDecoder(name, ints, hexs, rawText = null) {
    if (name === "fuel_system_03") {
      if (!ints.length) return null;
      const s1 = _decodeFuelSystemByte(ints[0]);
      if (ints.length >= 2 && ints[1] !== 0) {
        return `S1: ${s1} | S2: ${_decodeFuelSystemByte(ints[1])}`;
      }
      return s1;
    }
    if (name === "egr_temp_6b" || name === "cac_temp_77" || name === "turbo_temp_75") {
      return decTemp6x(hexs);
    }
    if (name === "vgt_pos") return decVgtPos(hexs);
    if (name === "vgt_act") return decVgtAct(hexs);
    if (name === "dpf_deltap") return decDpfDeltaP(hexs);
    if (name === "dpf_inlet_p") return decDpfInletP(hexs);
    if (name === "dpf_outlet_p") return decDpfOutletP(hexs);
    if (name === "o2_wide_8c_s1" || name === "dpf_soot") return decO28cS1(hexs);
    if (name === "o2_wide_8c_s2") return decO28cS2(hexs);
    if (name === "egt_78_s1") return decEgt78(hexs);
    if (name === "egt_78_s2") return decEgt78S2(hexs);
    if (name === "egt_78_s3") return decEgt78S3(hexs);
    if (name === "egr_69_cmd_a") return decEgr69CmdA(hexs);
    if (name === "egr_69_act_a") return decEgr69ActA(hexs);
    if (name === "egr_69_cmd_b") return decEgr69CmdB(hexs);
    if (name === "egr_69_act_b") return decEgr69ActB(hexs);
    if (name === "rail_6d_cmd") return decRail6dCmd(hexs);
    if (name === "rail_6d_act") return decRail6dAct(hexs);
    if (name === "turbo_inlet_6f") return decTurboInlet6f(hexs);
    if (name === "dpf_aftertreatment_status") return decDpfAftertreatmentStatus(hexs);
    if (name === "dpf_regen_trigger") return decDpfRegenTrigger(hexs);
    if (name === "dpf_regen_avgt") return decDpfRegenAvgT(hexs);
    if (name === "dpf_regen_avgd") return decDpfRegenAvgD(hexs);
    if (name === "atrv") {
      return parseAtrvVoltage(rawText);
    }
    if (name === "ascii") {
      if (!ints.length) return null;
      const chars = ints.filter((b) => b >= 32 && b <= 126).map((b) => String.fromCharCode(b));
      const text = chars.join("").trim();
      return text || null;
    }
    if (name === "hex") {
      return hexs.length ? hexs.join(" ") : null;
    }
    return null;
  }

  /**
   * Decodifica una señal usando campos declarativos (`bix`, `bit_len`, `endian`,
   * `signed`, `mul`, `div`, `add_offset`, `round_digits`, `enum_map`, `special_decoder`).
   */
  function decodeSignal(signalDef, dataBytes, rawText = null) {
    if (!signalDef) {
      _emitTrace("warn", "obd_core", "decode_signal_missing_def", "decodeSignal called without signalDef", null, "decode_missing_def", 30000);
      return null;
    }
    const sigKey = signalDef.signal_key || signalDef.id || signalDef.command || "unknown";
    const { ints, hexs } = _normalizeDataBytes(dataBytes);
    const minBytes = Number(signalDef.min_bytes || 0);
    const special = signalDef.special_decoder;

    if (special) {
      if (minBytes && ints.length < minBytes) {
        _emitTrace(
          "debug",
          "obd_core",
          "decode_signal_short_bytes",
          `Insufficient bytes for ${sigKey} (${ints.length}/${minBytes})`,
          { signal_key: sigKey, min_bytes: minBytes, actual_bytes: ints.length, special_decoder: special },
          `short_bytes:${sigKey}`,
          60000
        );
        return null;
      }
      return _runSpecialDecoder(special, ints, hexs, rawText);
    }

    if (minBytes && ints.length < minBytes) {
      _emitTrace(
        "debug",
        "obd_core",
        "decode_signal_short_bytes",
        `Insufficient bytes for ${sigKey} (${ints.length}/${minBytes})`,
        { signal_key: sigKey, min_bytes: minBytes, actual_bytes: ints.length },
        `short_bytes:${sigKey}`,
        60000
      );
      return null;
    }

    const bix = Number(signalDef.bix ?? 0);
    const bitLen = Number(signalDef.bit_len ?? 8);
    const endian = signalDef.endian || "big";
    const signed = Boolean(signalDef.signed);

    const rawVal = _extractBits(ints, bix, bitLen, endian, signed);
    if (rawVal === null || Number.isNaN(rawVal)) {
      _emitTrace(
        "debug",
        "obd_core",
        "decode_signal_extract_failed",
        `Failed bit extraction for ${sigKey}`,
        { signal_key: sigKey, bix, bit_len: bitLen, actual_bytes: ints.length },
        `extract_fail:${sigKey}`,
        60000
      );
      return null;
    }

    let enumMap = signalDef.enum_map;
    if (enumMap) {
      if (typeof enumMap === "string") {
        try {
          enumMap = JSON.parse(enumMap);
        } catch (err) {
          _emitTrace(
            "warn",
            "obd_core",
            "decode_signal_enum_parse_error",
            `Invalid enum_map JSON for ${sigKey}`,
            { signal_key: sigKey, error: err?.message || String(err) },
            `enum_err:${sigKey}`,
            60000
          );
          enumMap = null;
        }
      }
      if (enumMap && typeof enumMap === "object") {
        const kStr = String(rawVal);
        if (Object.prototype.hasOwnProperty.call(enumMap, kStr)) return enumMap[kStr];
        if (Object.prototype.hasOwnProperty.call(enumMap, rawVal)) return enumMap[rawVal];
      }
    }

    const mul = signalDef.mul !== undefined && signalDef.mul !== null ? Number(signalDef.mul) : 1.0;
    let div = signalDef.div !== undefined && signalDef.div !== null ? Number(signalDef.div) : 1.0;
    const addOffset = signalDef.add_offset !== undefined && signalDef.add_offset !== null ? Number(signalDef.add_offset) : 0.0;
    if (!div) div = 1.0;

    if (mul === 1.0 && div === 1.0 && Number.isInteger(addOffset)) {
      return Math.trunc(rawVal + addOffset);
    }

    const val = (rawVal * mul) / div + addOffset;
    const rd = signalDef.round_digits;
    if (rd !== null && rd !== undefined && rd !== "") {
      const digits = Number(rd);
      if (!Number.isNaN(digits)) {
        const factor = Math.pow(10, digits);
        return digits === 0 ? Math.round(val) : Math.round(val * factor) / factor;
      }
    }
    return val;
  }

  function _decodeUdsStatusFlags(status) {
    return {
      test_failed: Boolean(status & 0x01),
      test_failed_this_cycle: Boolean(status & 0x02),
      pending: Boolean(status & 0x04),
      confirmed: Boolean(status & 0x08),
      not_completed_since_clear: Boolean(status & 0x10),
      failed_since_clear: Boolean(status & 0x20),
      not_completed_this_cycle: Boolean(status & 0x40),
      warning_indicator: Boolean(status & 0x80),
    };
  }

  /**
   * Decodifica respuesta UDS Service 0x19 subfunción 0x02:
   * `59 02 <DTCStatusAvailabilityMask> [<B1> <B2> <B3> <STATUS>]*`
   */
  function decodeUdsDtcs(payloadBytes) {
    const { ints, hexs } = _normalizeDataBytes(payloadBytes);
    if (ints.length < 3) {
      return { ok: false, error: "Payload UDS 0x59 demasiado corto", dtcs: [] };
    }
    if (ints[0] !== 0x59 || ints[1] !== 0x02) {
      return {
        ok: false,
        error: `Se esperaba respuesta 59 02, se recibió ${hexs[0]} ${hexs[1]}`,
        dtcs: [],
      };
    }

    const availMask = ints[2];
    const dtcs = [];
    for (let i = 3; i <= ints.length - 4; i += 4) {
      const b1 = ints[i];
      const b2 = ints[i + 1];
      const b3 = ints[i + 2];
      const status = ints[i + 3];
      const b1h = b1.toString(16).toUpperCase().padStart(2, "0");
      const b2h = b2.toString(16).toUpperCase().padStart(2, "0");
      const code = decodeDtcPair(b1h, b2h);
      if (!code) continue;
      const ftb = b3.toString(16).toUpperCase().padStart(2, "0");
      dtcs.push({
        code,
        ftb,
        full_code: b3 ? `${code}-${ftb}` : code,
        dtc_bytes_hex: `${b1h}${b2h}${ftb}`,
        status_hex: status.toString(16).toUpperCase().padStart(2, "0"),
        status_flags: _decodeUdsStatusFlags(status),
        description: describeDtc(code),
      });
    }

    return {
      ok: true,
      availability_mask: availMask.toString(16).toUpperCase().padStart(2, "0"),
      dtcs,
    };
  }

  const ISO14229_IDENT_DIDS = {
    F180: { did: "F180", label: "Identificación de software de arranque (Boot)", mode: "ascii" },
    F181: { did: "F181", label: "Identificación de software de aplicación", mode: "ascii" },
    F182: { did: "F182", label: "Identificación de datos de aplicación", mode: "hex_or_ascii" },
    F186: { did: "F186", label: "Sesión diagnóstica activa", mode: "session" },
    F187: { did: "F187", label: "N.º de repuesto fabricante (Spare Part)", mode: "ascii" },
    F188: { did: "F188", label: "N.º de software ECU fabricante", mode: "ascii" },
    F189: { did: "F189", label: "Versión de software ECU fabricante", mode: "ascii" },
    F18A: { did: "F18A", label: "Identificador del proveedor", mode: "ascii" },
    F18B: { did: "F18B", label: "Fecha de fabricación ECU", mode: "hex_or_ascii" },
    F18C: { did: "F18C", label: "N.º de serie ECU", mode: "ascii" },
    F190: { did: "F190", label: "VIN (Número de identificación vehicular)", mode: "ascii" },
    F191: { did: "F191", label: "N.º de hardware ECU fabricante", mode: "ascii" },
    F192: { did: "F192", label: "N.º de hardware ECU proveedor", mode: "ascii" },
    F194: { did: "F194", label: "N.º de software ECU proveedor", mode: "ascii" },
    F195: { did: "F195", label: "Versión de software ECU proveedor", mode: "ascii" },
    F197: { did: "F197", label: "Nombre de sistema o tipo de motor", mode: "ascii" },
    F19D: { did: "F19D", label: "Fecha de instalación ECU", mode: "hex_or_ascii" },
    F19E: { did: "F19E", label: "Identificador de archivo ODX", mode: "ascii" },
  };

  const _UDS_SESSION_NAMES = {
    0x01: "Sesión por defecto",
    0x02: "Sesión de programación",
    0x03: "Sesión diagnóstica extendida",
    0x04: "Sesión de sistema de seguridad",
  };

  const _STANDARD_SNAPSHOT_DIDS = {
    F404: { label: "Carga calculada de motor", unit: "%", byte_len: 1, bix: 0, bit_len: 8, mul: 100, div: 255, round_digits: 1 },
    F405: { label: "Temp. refrigerante (ECT)", unit: "°C", byte_len: 1, bix: 0, bit_len: 8, add_offset: -40 },
    F40B: { label: "Presión múltiple admisión (MAP)", unit: "kPa", byte_len: 1, bix: 0, bit_len: 8 },
    F40C: { label: "Régimen motor (RPM)", unit: "RPM", byte_len: 2, bix: 0, bit_len: 16, div: 4, round_digits: 0 },
    F40D: { label: "Velocidad del vehículo", unit: "km/h", byte_len: 1, bix: 0, bit_len: 8 },
    F40F: { label: "Temp. aire admisión (IAT)", unit: "°C", byte_len: 1, bix: 0, bit_len: 8, add_offset: -40 },
    F410: { label: "Flujo masa de aire (MAF)", unit: "g/s", byte_len: 2, bix: 0, bit_len: 16, div: 100, round_digits: 2 },
    F411: { label: "Posición acelerador (TPS)", unit: "%", byte_len: 1, bix: 0, bit_len: 8, mul: 100, div: 255, round_digits: 1 },
    F423: { label: "Presión riel combustible", unit: "kPa", byte_len: 2, bix: 0, bit_len: 16, mul: 10, round_digits: 0 },
    F442: { label: "Control Module Voltage", unit: "V", byte_len: 2, bix: 0, bit_len: 16, div: 1000, round_digits: 2 },
    F446: { label: "Ambient Air Temp", unit: "°C", byte_len: 1, bix: 0, bit_len: 8, add_offset: -40 },
    F186: { label: "Active Diagnostic Session", unit: "", byte_len: 1 },
    F190: { label: "VIN", unit: "", byte_len: 17, special_decoder: "ascii" },
  };

  function _decodeIdentDidValue(dataBytes, mode = "hex_or_ascii") {
    const { ints, hexs } = _normalizeDataBytes(dataBytes);
    if (!ints.length) return null;
    if (mode === "session") {
      const sid = ints[0];
      const sname = _UDS_SESSION_NAMES[sid] || "Vendor/Custom Session";
      return `${sname} (0x${sid.toString(16).toUpperCase().padStart(2, "0")})`;
    }
    const nonNull = ints.filter((b) => b !== 0);
    const printable = nonNull.filter((b) => b >= 32 && b <= 126).map((b) => String.fromCharCode(b));
    if (mode === "ascii") {
      if (nonNull.length && printable.length === nonNull.length) {
        const text = printable.join("").trim();
        if (text) return text;
      }
      if (printable.length && printable.length >= Math.max(2, Math.floor(nonNull.length / 2))) {
        const text = printable.join("").trim();
        if (text) return text;
      }
      return hexs.join(" ");
    }
    if (nonNull.length && printable.length === nonNull.length && printable.length >= 3) {
      if (printable.some((ch) => /[A-Za-z\-_./:]/.test(ch))) {
        return printable.join("").trim();
      }
    }
    return hexs.join(" ");
  }

  function _formatAsciiPreview(hexTokens) {
    return (hexTokens || [])
      .map((t) => parseInt(t, 16))
      .filter((v) => !Number.isNaN(v) && v >= 32 && v <= 126)
      .map((v) => String.fromCharCode(v))
      .join("")
      .trim();
  }

  function decodeUdsSnapshot(payloadBytes, signalCatalog = null) {
    const { ints, hexs } = _normalizeDataBytes(payloadBytes);
    if (ints.length < 6) {
      return { ok: false, error: "Payload UDS 59 04 demasiado corto", records: [] };
    }
    if (ints[0] !== 0x59 || ints[1] !== 0x04) {
      return {
        ok: false,
        error: `Se esperaba respuesta 59 04, se recibió ${hexs[0]} ${hexs[1]}`,
        records: [],
      };
    }

    const [b1, b2, b3, status] = [ints[2], ints[3], ints[4], ints[5]];
    const b1h = hexs[2];
    const b2h = hexs[3];
    const ftb = hexs[4];
    const code = decodeDtcPair(b1h, b2h) || `${b1h}${b2h}`;

    const catalogByDid = {};
    if (Array.isArray(signalCatalog)) {
      for (const sig of signalCatalog) {
        if (!sig || typeof sig !== "object") continue;
        const cmd = String(sig.command || sig.signal_key || "").trim().toUpperCase();
        if (cmd.startsWith("22") && cmd.length === 6 && !catalogByDid[cmd.slice(2)]) {
          catalogByDid[cmd.slice(2)] = sig;
        } else if (cmd.length === 4 && !catalogByDid[cmd]) {
          catalogByDid[cmd] = sig;
        }
      }
    } else if (signalCatalog && typeof signalCatalog === "object") {
      for (const [k, sig] of Object.entries(signalCatalog)) {
        const dk = String(k).trim().toUpperCase();
        catalogByDid[dk.startsWith("22") && dk.length === 6 ? dk.slice(2) : dk] = sig;
      }
    }

    const records = [];
    let pos = 6;
    while (pos + 1 < ints.length) {
      const recNum = ints[pos];
      const numDids = ints[pos + 1];
      pos += 2;
      const items = [];
      let unparsedHex = null;

      for (let didIdx = 0; didIdx < numDids; didIdx++) {
        if (pos + 1 >= ints.length) break;
        const didHex = `${hexs[pos]}${hexs[pos + 1]}`;
        pos += 2;

        const sigDef = catalogByDid[didHex];
        const stdDef = _STANDARD_SNAPSHOT_DIDS[didHex];
        let byteLen = null;

        if (sigDef) {
          if (sigDef.byte_len) byteLen = Number(sigDef.byte_len);
          else if (sigDef.special_decoder === "ascii" && stdDef) byteLen = stdDef.byte_len;
          else {
            const bix = Number(sigDef.bix || 0);
            const blen = Number(sigDef.bit_len || 8);
            const minB = Number(sigDef.min_bytes || 1);
            byteLen = blen > 0 ? Math.max(minB, Math.ceil((bix + blen) / 8)) : minB;
          }
        } else if (stdDef && stdDef.byte_len) {
          byteLen = Number(stdDef.byte_len);
        } else if (didIdx === numDids - 1) {
          byteLen = ints.length - pos;
        }

        if (!byteLen || byteLen <= 0 || pos + byteLen > ints.length) {
          const rem = hexs.slice(pos);
          unparsedHex = rem.length ? rem.join(" ") : null;
          items.push({
            did: didHex,
            label: sigDef?.name || stdDef?.label || `DID ${didHex}`,
            data_hex: unparsedHex || "",
            value: null,
            unit: sigDef?.unit || stdDef?.unit || "",
            unparsed: true,
          });
          pos = ints.length;
          break;
        }

        const sliceHexs = hexs.slice(pos, pos + byteLen);
        pos += byteLen;

        let decodedVal = null;
        let label = `DID ${didHex}`;
        let unit = "";
        if (sigDef) {
          label = sigDef.name || label;
          unit = sigDef.unit || "";
          decodedVal = decodeSignal(sigDef, sliceHexs);
        } else if (stdDef) {
          label = stdDef.label || label;
          unit = stdDef.unit || "";
          if (didHex === "F186") {
            decodedVal = _decodeIdentDidValue(sliceHexs, "session");
          } else if ("bit_len" in stdDef || stdDef.special_decoder) {
            decodedVal = decodeSignal(stdDef, sliceHexs);
          }
        }

        if (decodedVal === null || decodedVal === undefined) {
          const asciiP = _formatAsciiPreview(sliceHexs);
          decodedVal = (asciiP && asciiP.length === sliceHexs.length) ? asciiP : sliceHexs.join(" ");
        }

        items.push({
          did: didHex,
          label,
          data_hex: sliceHexs.join(" "),
          byte_length: byteLen,
          value: decodedVal,
          unit,
        });
      }

      records.push({
        record_number: recNum.toString(16).toUpperCase().padStart(2, "0"),
        num_dids: numDids,
        items,
        unparsed_hex: unparsedHex,
      });
    }

    return {
      ok: true,
      code,
      ftb,
      full_code: b3 ? `${code}-${ftb}` : code,
      dtc_bytes_hex: `${b1h}${b2h}${ftb}`,
      status_hex: hexs[5],
      status_flags: _decodeUdsStatusFlags(status),
      description: describeDtc(code),
      records,
    };
  }

  function decodeUdsExtendedData(payloadBytes) {
    const { ints, hexs } = _normalizeDataBytes(payloadBytes);
    if (ints.length < 6) {
      return { ok: false, error: "Payload UDS 59 06 demasiado corto", records: [] };
    }
    if (ints[0] !== 0x59 || ints[1] !== 0x06) {
      return {
        ok: false,
        error: `Se esperaba respuesta 59 06, se recibió ${hexs[0]} ${hexs[1]}`,
        records: [],
      };
    }

    const [b1h, b2h, ftb, statusHex] = [hexs[2], hexs[3], hexs[4], hexs[5]];
    const status = ints[5];
    const code = decodeDtcPair(b1h, b2h) || `${b1h}${b2h}`;

    const tailInts = ints.slice(6);
    const tailHexs = hexs.slice(6);
    const records = [];
    if (tailInts.length) {
      const recNum = tailHexs[0];
      const dataInts = tailInts.slice(1);
      const dataHexs = tailHexs.slice(1);
      let uintBe = null;
      if (dataInts.length) {
        uintBe = dataInts.reduce((acc, b) => acc * 256 + b, 0);
      }
      records.push({
        record_number: recNum,
        data_hex: dataHexs.join(" "),
        byte_length: dataInts.length,
        bytes: dataInts,
        uint_be: uintBe,
      });
    }

    return {
      ok: true,
      code,
      ftb,
      full_code: ints[4] ? `${code}-${ftb}` : code,
      dtc_bytes_hex: `${b1h}${b2h}${ftb}`,
      status_hex: statusHex,
      status_flags: _decodeUdsStatusFlags(status),
      description: describeDtc(code),
      raw_data_hex: tailHexs.join(" "),
      records,
    };
  }

  const READINESS_CONTINUOUS = [
    ["misfire", "Fallos de encendido (Misfire)", 0x01, 0x10],
    ["fuel_system", "Sistema de combustible", 0x02, 0x20],
    ["components", "Componentes integrales", 0x04, 0x40],
  ];

  const READINESS_SPARK_NON_CONTINUOUS = [
    [0, "catalyst", "Catalizador"],
    [1, "heated_catalyst", "Catalizador calentado"],
    [2, "evap_system", "Sistema evaporativo (EVAP)"],
    [3, "secondary_air", "Aire secundario"],
    [4, "ac_refrigerant", "Refrigerante A/C"],
    [5, "o2_sensor", "Sensor de oxígeno (O2)"],
    [6, "o2_sensor_heater", "Calefactor sensor O2"],
    [7, "egr_vvt", "Sistema EGR / VVT"],
  ];

  const READINESS_COMPRESSION_NON_CONTINUOUS = [
    [0, "nmhc_catalyst", "Catalizador NMHC"],
    [1, "nox_scr_monitor", "Post-tratamiento NOx / SCR"],
    [3, "boost_pressure", "Control de presión turbo"],
    [5, "exhaust_gas_sensor", "Sensor de gases de escape"],
    [6, "pm_filter", "Filtro de partículas (DPF)"],
    [7, "egr_vvt", "Sistema EGR / VVT"],
  ];

  function _stripMode01ReadinessHeader(ints) {
    if (ints.length >= 6 && ints[0] === 0x41 && (ints[1] === 0x01 || ints[1] === 0x41)) {
      return ints.slice(2);
    }
    return ints;
  }

  function _decodeReadinessBlock(dataInts, forcedIgnitionType = null) {
    if (dataInts.length < 4) return null;
    const b = dataInts[1];
    const c = dataInts[2];
    const d = dataInts[3];
    const ignType = forcedIgnitionType || ((b & 0x08) ? "compression" : "spark");

    const continuous = [];
    const nonContinuous = [];
    const monitors = {};

    for (const [key, label, supMask, incMask] of READINESS_CONTINUOUS) {
      const supported = Boolean(b & supMask);
      const ready = Boolean(supported && !(b & incMask));
      const status = !supported ? "na" : (ready ? "ready" : "not_ready");
      const entry = { key, label, group: "continuous", supported, ready, status };
      continuous.push(entry);
      monitors[key] = entry;
    }

    const table = ignType === "compression" ? READINESS_COMPRESSION_NON_CONTINUOUS : READINESS_SPARK_NON_CONTINUOUS;
    for (const [bitIdx, key, label] of table) {
      const mask = 1 << bitIdx;
      const supported = Boolean(c & mask);
      const ready = Boolean(supported && !(d & mask));
      const status = !supported ? "na" : (ready ? "ready" : "not_ready");
      const entry = { key, label, group: "non_continuous", supported, ready, status };
      nonContinuous.push(entry);
      monitors[key] = entry;
    }

    const allMons = [...continuous, ...nonContinuous];
    const supportedCount = allMons.filter((m) => m.supported).length;
    const readyCount = allMons.filter((m) => m.supported && m.ready).length;
    return {
      ignition_type: ignType,
      continuous,
      non_continuous: nonContinuous,
      monitors,
      supported_count: supportedCount,
      ready_count: readyCount,
      pending_count: supportedCount - readyCount,
    };
  }

  function decodeImReadiness(pid0101Bytes, pid0141Bytes = null) {
    const ints01 = _stripMode01ReadinessHeader(_normalizeDataBytes(pid0101Bytes).ints);
    if (ints01.length < 4) {
      return {
        ok: false,
        error: "Payload PID 0101 requiere al menos 4 bytes",
        mil_on: false,
        dtc_count: 0,
        ignition_type: "spark",
        since_clear: null,
        this_cycle: null,
      };
    }
    const a = ints01[0];
    const milOn = Boolean(a & 0x80);
    const dtcCount = a & 0x7f;
    const sinceClear = _decodeReadinessBlock(ints01);
    const ignType = sinceClear.ignition_type;

    let thisCycle = null;
    if (pid0141Bytes !== null && pid0141Bytes !== undefined) {
      const ints41 = _stripMode01ReadinessHeader(_normalizeDataBytes(pid0141Bytes).ints);
      if (ints41.length >= 4) {
        thisCycle = _decodeReadinessBlock(ints41, ignType);
      }
    }

    return {
      ok: true,
      mil_on: milOn,
      dtc_count: dtcCount,
      ignition_type: ignType,
      since_clear: sinceClear,
      this_cycle: thisCycle,
    };
  }

  const MODE06_UASID_TABLE = {
    0x01: [1.0, 0.0, "count", 0],
    0x02: [0.1, 0.0, "count", 1],
    0x03: [0.01, 0.0, "count", 2],
    0x04: [0.001, 0.0, "count", 3],
    0x05: [0.0000305, 0.0, "count", 6],
    0x06: [0.000305, 0.0, "count", 5],
    0x07: [0.25, 0.0, "RPM", 2],
    0x08: [0.01, 0.0, "km/h", 2],
    0x09: [1.0, 0.0, "km/h", 0],
    0x0A: [0.122, 0.0, "mV", 2],
    0x0B: [0.001, 0.0, "V", 3],
    0x0C: [0.01, 0.0, "V", 2],
    0x0D: [0.00390625, 0.0, "mA", 4],
    0x0E: [0.001, 0.0, "A", 3],
    0x0F: [0.01, 0.0, "A", 2],
    0x10: [1.0, 0.0, "ms", 0],
    0x11: [100.0, 0.0, "ms", 0],
    0x12: [1.0, 0.0, "s", 0],
    0x13: [1.0, 0.0, "mΩ", 0],
    0x14: [1.0, 0.0, "Ω", 0],
    0x15: [1.0, 0.0, "kΩ", 0],
    0x16: [0.1, -40.0, "°C", 1],
    0x17: [0.01, 0.0, "kPa", 2],
    0x18: [0.0117, 0.0, "kPa", 3],
    0x19: [0.079, 0.0, "kPa", 3],
    0x1A: [1.0, 0.0, "kPa", 0],
    0x1B: [10.0, 0.0, "kPa", 0],
    0x1C: [0.01, 0.0, "°", 2],
    0x1D: [0.5, 0.0, "°", 1],
    0x1E: [0.0000305, 0.0, "ratio", 6],
    0x1F: [0.05, 0.0, "ratio", 2],
    0x20: [0.00390625, 0.0, "ratio", 4],
    0x21: [1.0, 0.0, "mHz", 0],
    0x22: [1.0, 0.0, "Hz", 0],
    0x23: [1.0, 0.0, "kHz", 0],
    0x24: [1.0, 0.0, "counts", 0],
    0x25: [1.0, 0.0, "km", 0],
    0x26: [0.1, 0.0, "mV/ms", 1],
    0x27: [0.01, 0.0, "g/s", 2],
    0x28: [1.0, 0.0, "g/s", 0],
    0x29: [0.25, 0.0, "Pa", 2],
    0x2A: [0.001, 0.0, "kg/h", 3],
    0x2B: [1.0, 0.0, "switches", 0],
    0x2C: [0.01, 0.0, "g", 2],
    0x2D: [0.01, 0.0, "mg/stroke", 2],
    0x2E: [1.0, 0.0, "%", 0],
    0x2F: [0.01, 0.0, "%", 2],
    0x30: [0.001526, 0.0, "%", 4],
    0x81: [1.0, 0.0, "count", 0],
    0x82: [0.1, 0.0, "count", 1],
    0x83: [0.01, 0.0, "count", 2],
    0x84: [0.001, 0.0, "count", 3],
    0x8A: [0.122, 0.0, "mV", 2],
    0x8B: [0.001, 0.0, "V", 3],
    0x8C: [0.01, 0.0, "V", 2],
    0x8D: [0.00390625, 0.0, "mA", 4],
    0x8E: [0.001, 0.0, "A", 3],
    0x90: [1.0, 0.0, "ms", 0],
    0x96: [0.1, 0.0, "°C", 1],
    0x97: [0.01, 0.0, "kPa", 2],
    0x98: [0.0117, 0.0, "kPa", 3],
    0x99: [0.079, 0.0, "kPa", 3],
    0x9C: [0.01, 0.0, "°", 2],
    0x9D: [0.5, 0.0, "°", 1],
    0xA7: [0.01, 0.0, "g/s", 2],
    0xA9: [0.25, 0.0, "Pa", 2],
    0xAD: [0.01, 0.0, "mg/stroke", 2],
    0xAE: [0.01, 0.0, "%", 2],
    0xAF: [0.01, 0.0, "%", 2],
    0xB0: [0.003052, 0.0, "%", 4],
    0xFC: [0.01, 0.0, "kPa", 2],
    0xFD: [0.001, 0.0, "kPa", 3],
    0xFE: [0.25, 0.0, "Pa", 2],
  };

  const MODE06_MID_LABELS = {
    0x01: "Monitor sensor O2 B1S1",
    0x02: "Monitor sensor O2 B1S2",
    0x05: "Monitor sensor O2 B2S1",
    0x06: "Monitor sensor O2 B2S2",
    0x21: "Monitor catalizador Banco 1",
    0x22: "Monitor catalizador Banco 2",
    0x31: "Monitor EGR Banco 1",
    0x35: "Monitor VVT Banco 1",
    0x3A: 'Monitor EVAP (0.090")',
    0x3B: 'Monitor EVAP (0.040")',
    0x3C: 'Monitor EVAP (0.020")',
    0x3D: "Monitor flujo de purga",
    0x41: "Calefactor sensor O2 B1S1",
    0x42: "Calefactor sensor O2 B1S2",
    0x71: "Control presión turbo B1",
    0x81: "Monitor combustible B1",
    0xA1: "Monitor Misfire general",
    0xA2: "Misfire Cilindro 1",
    0xA3: "Misfire Cilindro 2",
    0xA4: "Misfire Cilindro 3",
    0xA5: "Misfire Cilindro 4",
    0xB2: "Monitor filtro DPF Banco 1",
  };

  const MODE06_TID_LABELS = {
    0x01: "Umbral sensor rico a pobre",
    0x02: "Umbral sensor pobre a rico",
    0x03: "Voltaje bajo para tiempo de conmutación",
    0x04: "Voltaje alto para tiempo de conmutación",
    0x05: "Tiempo conmutación rico a pobre",
    0x06: "Tiempo conmutación pobre a rico",
    0x07: "Voltaje mínimo del sensor",
    0x08: "Voltaje máximo del sensor",
    0x09: "Tiempo entre transiciones",
    0x0A: "Período del sensor",
  };

  function _scaleMode06Value(rawU16, uasid) {
    const isSigned = Boolean(uasid & 0x80);
    const raw = isSigned && rawU16 >= 32768 ? rawU16 - 65536 : rawU16;
    const [scale, offset, unit, roundDigits] = MODE06_UASID_TABLE[uasid] || [1.0, 0.0, "", null];
    if (scale === 1.0 && offset === 0.0) return { val: Math.trunc(raw), unit };
    let val = raw * scale + offset;
    if (roundDigits !== null && roundDigits !== undefined) {
      const f = Math.pow(10, roundDigits);
      val = roundDigits === 0 ? Math.round(val) : Math.round(val * f) / f;
    }
    return { val, unit };
  }

  function decodeMode06Results(payloadBytes) {
    const { ints } = _normalizeDataBytes(payloadBytes);
    if (ints.length < 2 || ints[0] !== 0x46) {
      return {
        ok: false,
        error: "Payload Modo 06 inválido (se esperaba encabezado 0x46)",
        results: [],
        supported_mids: [],
      };
    }

    if (ints.length === 6 && [0x00, 0x20, 0x40, 0x60, 0x80, 0xA0, 0xC0, 0xE0].includes(ints[1])) {
      const baseMid = ints[1];
      const supportedMids = [];
      for (let byteIdx = 0; byteIdx < 4; byteIdx++) {
        const val = ints[2 + byteIdx];
        for (let bit = 0; bit < 8; bit++) {
          if (val & (1 << (7 - bit))) {
            supportedMids.push((baseMid + byteIdx * 8 + bit + 1).toString(16).toUpperCase().padStart(2, "0"));
          }
        }
      }
      return { ok: true, supported_mids: supportedMids, results: [] };
    }

    const results = [];
    for (let i = 1; i <= ints.length - 9; i += 9) {
      const mid = ints[i];
      const tid = ints[i + 1];
      const uasid = ints[i + 2];
      const rawVal = (ints[i + 3] << 8) | ints[i + 4];
      const rawMin = (ints[i + 5] << 8) | ints[i + 6];
      const rawMax = (ints[i + 7] << 8) | ints[i + 8];

      const { val, unit } = _scaleMode06Value(rawVal, uasid);
      const { val: minVal } = _scaleMode06Value(rawMin, uasid);
      const { val: maxVal } = _scaleMode06Value(rawMax, uasid);
      const midHex = mid.toString(16).toUpperCase().padStart(2, "0");
      const tidHex = tid.toString(16).toUpperCase().padStart(2, "0");
      const uasHex = uasid.toString(16).toUpperCase().padStart(2, "0");

      results.push({
        mid: midHex,
        mid_label: MODE06_MID_LABELS[mid] || `Monitor 0x${midHex}`,
        tid: tidHex,
        tid_label: MODE06_TID_LABELS[tid] || `Test 0x${tidHex}`,
        uasid: uasHex,
        unit,
        value: val,
        min: minVal,
        max: maxVal,
        passed: val >= minVal && val <= maxVal,
        raw_value: rawVal,
        raw_min: rawMin,
        raw_max: rawMax,
      });
    }
    return { ok: true, results, supported_mids: [] };
  }

  function decodeMode09Cvn(payloadBytes) {
    const { ints, hexs } = _normalizeDataBytes(payloadBytes);
    if (ints.length < 6 || ints[0] !== 0x49 || ints[1] !== 0x06) {
      return {
        ok: false,
        error: "Payload Modo 0906 inválido (se esperaba encabezado 49 06)",
        cvns: [],
        count: 0,
      };
    }

    const remWithNodi = ints.length - 3;
    const remNoNodi = ints.length - 2;
    let start = 3;
    if (remWithNodi >= 4 && (remWithNodi % 4 === 0 || (ints[2] > 0 && ints[2] * 4 <= remWithNodi))) {
      start = 3;
    } else if (remNoNodi >= 4 && remNoNodi % 4 === 0) {
      start = 2;
    }

    const cvns = [];
    for (let i = start; i <= hexs.length - 4; i += 4) {
      cvns.push(hexs.slice(i, i + 4).join(""));
    }
    return { ok: true, cvns, count: cvns.length };
  }

  const MODE09_IPT_LABELS = [
    ["OBDCOND", "OBD Monitoring Conditions Encountered"],
    ["IGNCNTR", "Ignition Cycle Counter"],
    ["CATCOMP1", "Catalyst Monitor Completion Counts B1"],
    ["CATCOND1", "Catalyst Monitor Conditions Encountered B1"],
    ["CATCOMP2", "Catalyst Monitor Completion Counts B2"],
    ["CATCOND2", "Catalyst Monitor Conditions Encountered B2"],
    ["O2SCOMP1", "O2 Sensor Monitor Completion Counts B1"],
    ["O2SCOND1", "O2 Sensor Monitor Conditions Encountered B1"],
    ["O2SCOMP2", "O2 Sensor Monitor Completion Counts B2"],
    ["O2SCOND2", "O2 Sensor Monitor Conditions Encountered B2"],
    ["EGRCOMP", "EGR / VVT Monitor Completion Counts"],
    ["EGRCOND", "EGR / VVT Monitor Conditions Encountered"],
    ["AIRCOMP", "Secondary Air Monitor Completion Counts"],
    ["AIRCOND", "Secondary Air Monitor Conditions Encountered"],
    ["EVAPCOMP", "EVAP Monitor Completion Counts"],
    ["EVAPCOND", "EVAP Monitor Conditions Encountered"],
    ["SO2SCOMP1", "Secondary O2 Sensor Completion Counts B1"],
    ["SO2SCOND1", "Secondary O2 Sensor Conditions Encountered B1"],
    ["SO2SCOMP2", "Secondary O2 Sensor Completion Counts B2"],
    ["SO2SCOND2", "Secondary O2 Sensor Conditions Encountered B2"],
  ];

  function decodeMode09Ipt(payloadBytes) {
    const { ints } = _normalizeDataBytes(payloadBytes);
    if (ints.length < 5 || ints[0] !== 0x49 || ints[1] !== 0x08) {
      return {
        ok: false,
        error: "Payload Modo 0908 inválido (se esperaba encabezado 49 08)",
        nodi: 0,
        counters: [],
      };
    }

    const nodi = ints[2];
    let data = ints.slice(3);
    if (nodi > 0 && data.length >= nodi * 2) {
      data = data.slice(0, nodi * 2);
    }

    const counters = [];
    for (let idx = 0, i = 0; i <= data.length - 2; i += 2, idx++) {
      const val = (data[i] << 8) | data[i + 1];
      const [code, label] = idx < MODE09_IPT_LABELS.length
        ? MODE09_IPT_LABELS[idx]
        : [`IPT_${idx + 1}`, `IPT Counter ${idx + 1}`];
      counters.push({ index: idx, code, label, value: val });
    }
    return { ok: true, nodi, counters };
  }

  function responseMatchesCommandEcho(cmd, rawStr) {
    if (!cmd || !rawStr || typeof rawStr !== "string") return true;
    const normCmd = String(cmd).replace(/\s+/g, "").toUpperCase();
    const lines = rawStr.replace(/>/g, "").replace(/\r/g, "\n").split("\n");
    for (const ln of lines) {
      const trimmed = ln.trim();
      if (!trimmed) continue;
      const compact = trimmed.replace(/\s+/g, "").toUpperCase();
      if (/^(?:AT[A-Z0-9]+|0[1-9A-F][0-9A-F]{2}|[123][0-9A-F]{3,5})$/.test(compact) && !trimmed.includes(":")) {
        if (compact.length <= 6 && compact !== normCmd) {
          return false;
        }
      }
      break;
    }
    return true;
  }

  function extractDataBytes(rawStr, expectedMode, expectedPidHex) {
    if (!rawStr || typeof rawStr !== "string") return [];
    const m = String(expectedMode || "").toUpperCase();
    const p = String(expectedPidHex || "").toUpperCase();

    const { dataBytes, parsed } = extractResponsePayload(rawStr, `${m}${p}`);
    if (dataBytes && dataBytes.length) return dataBytes;
    if ((parsed?.frames?.length || 0) > 0 || (parsed?.negative_responses?.length || 0) > 0) {
      return [];
    }

    if (/NO DATA|ERROR|UNABLE|STOPPED/i.test(rawStr)) return [];
    const tokens = rawStr.replace(/[\r\n:]/g, " ").trim().split(/\s+/);
    const hexBytes = [];
    for (const t of tokens) {
      if (t.length === 2 && /^[0-9A-Fa-f]{2}$/.test(t)) {
        hexBytes.push(t.toUpperCase());
      }
    }
    for (let i = 0; i < hexBytes.length - 1; i++) {
      if (hexBytes[i] === m && hexBytes[i + 1] === p) {
        return hexBytes.slice(i + 2);
      }
    }
    return [];
  }

  function parseBitmaskPids(basePid, dataBytes) {
    const out = [];
    if (dataBytes.length < 4) return out;
    for (let byteIdx = 0; byteIdx < 4; byteIdx++) {
      const val = parseInt(dataBytes[byteIdx], 16);
      for (let bit = 0; bit < 8; bit++) {
        if (val & (1 << (7 - bit))) {
          const num = basePid + byteIdx * 8 + bit + 1;
          out.push("01" + num.toString(16).toUpperCase().padStart(2, "0"));
        }
      }
    }
    return out;
  }

  function parseMode09Ascii(rawStr, pidHex) {
    if (!rawStr || /NO DATA|ERROR|UNABLE|STOPPED/i.test(rawStr)) return null;
    const targetPid = String(pidHex || "").trim().toUpperCase();
    if (typeof parseElmFrames === "function") {
      const parsed = parseElmFrames(rawStr);
      for (const frame of parsed?.frames || []) {
        if (frame.is_negative) continue;
        const p = frame.payload || [];
        if (p.length > 3 && p[0] === "49" && p[1] === targetPid) {
          let txt = "";
          for (const hx of p.slice(3)) {
            const code = parseInt(hx, 16);
            if (code >= 32 && code <= 126) txt += String.fromCharCode(code);
          }
          const clean = txt.trim();
          if (clean) return clean;
        }
      }
    }
    const tokens = rawStr.replace(/[\r\n:]/g, " ").trim().split(/\s+/).filter((t) => /^[0-9A-Fa-f]{2}$/.test(t)).map((t) => t.toUpperCase());
    const idx = tokens.indexOf("49");
    if (idx === -1 || tokens[idx + 1] !== targetPid) return null;
    const payload = tokens.slice(idx + 3);
    let text = "";
    for (const hx of payload) {
      const code = parseInt(hx, 16);
      if (code >= 32 && code <= 126) text += String.fromCharCode(code);
    }
    return text.trim() || null;
  }

  const VEHICLE_PROFILES = [
    {
      id: "generic_diesel",
      name: "Diésel Universal (SAE J1979-DA)",
      engine: "Euro 5 / Euro 6 Estándar",
      description: "Modo 01 estándar con PIDs universales de temperatura EGT y presión diferencial.",
      dpf: {
        egt_sensor_ids: ["017C_IN", "017C_OUT", "0178"],
        dp_sensor_id: "017A",
        soot_sensor_id: "",
        temp_preheat: 450,
        temp_regen_active: 550,
        temp_critical: 750,
        dp_idle_warn: 20,
        dp_load_warn: 45,
      },
    },
    {
      id: "ssangyong_d22dtr",
      name: "SsangYong 2.2 e-XDi (D22DTR)",
      engine: "Musso / Rexton 2.2 (Delphi DCM6.2AP)",
      description: "Perfil optimizado para motor D22DTR. Calibrado para EGT pre-DOC y DPF Delta-P.",
      dpf: {
        egt_sensor_ids: ["017C_IN", "017C_OUT", "0178"],
        dp_sensor_id: "017A",
        soot_sensor_id: "",
        temp_preheat: 480,
        temp_regen_active: 570,
        temp_critical: 780,
        dp_idle_warn: 20,
        dp_load_warn: 45,
      },
    },
  ];

  function resolveDpfConfig(profileOrVehicle, baseCalibration = null) {
    const base = baseCalibration?.dpf || VEHICLE_PROFILES[0].dpf;
    const custom = (profileOrVehicle?.configs?.dpf && typeof profileOrVehicle.configs.dpf === "object")
      ? profileOrVehicle.configs.dpf
      : ((profileOrVehicle?.dpf && typeof profileOrVehicle.dpf === "object") ? profileOrVehicle.dpf : {});
    const tempRegenActive = Number(custom.regen_temp_min_c ?? custom.temp_regen_active ?? base.temp_regen_active ?? 550);
    const defaultPreheat = custom.regen_temp_min_c !== undefined && custom.temp_preheat === undefined
      ? Math.max(300, tempRegenActive - 100)
      : (base.temp_preheat ?? 450);
    const tempPreheat = Number(custom.temp_preheat ?? defaultPreheat);
    const tempCritical = Number(custom.temp_critical ?? base.temp_critical ?? 750);
    const tempPid = custom.temp_pid ? String(custom.temp_pid).trim().toUpperCase() : null;
    const baseEgtIds = Array.isArray(custom.egt_sensor_ids) && custom.egt_sensor_ids.length
      ? custom.egt_sensor_ids.map((x) => String(x).trim())
      : [...(base.egt_sensor_ids || ["017C_IN", "017C_OUT", "0178"])];
    const egtSensorIds = tempPid
      ? [tempPid, ...baseEgtIds.filter((x) => x.toUpperCase() !== tempPid)]
      : baseEgtIds;
    const sootSensorId = String(custom.soot_pid ?? custom.soot_sensor_id ?? base.soot_sensor_id ?? "").trim();
    const dpSensorId = String(custom.dp_sensor_id || base.dp_sensor_id || "017A").trim();
    const statusPid = custom.status_pid ? String(custom.status_pid).trim().toUpperCase() : null;
    return {
      ...base,
      ...custom,
      egt_sensor_ids: egtSensorIds,
      temp_pid: tempPid,
      dp_sensor_id: dpSensorId,
      soot_sensor_id: sootSensorId,
      soot_pid: sootSensorId,
      status_pid: statusPid,
      temp_preheat: Number.isFinite(tempPreheat) ? tempPreheat : 450,
      temp_regen_active: Number.isFinite(tempRegenActive) ? tempRegenActive : 550,
      regen_temp_min_c: Number.isFinite(tempRegenActive) ? tempRegenActive : 550,
      temp_critical: Number.isFinite(tempCritical) ? tempCritical : 750,
      dp_idle_warn: Number(custom.dp_idle_warn ?? base.dp_idle_warn ?? 20),
      dp_load_warn: Number(custom.dp_load_warn ?? base.dp_load_warn ?? 45),
      soot_warn_pct: Number(custom.soot_warn_pct ?? 50),
      soot_crit_pct: Number(custom.soot_crit_pct ?? 80),
    };
  }

  class DpfRegenMonitor {
    constructor() {
      this.state = "INACTIVE";
      this.regenStartTs = null;
      this.lastStateChangeTs = Date.now();
      this.activeDurationSec = 0;
    }

    evaluate(profile, latestTelemetry = {}) {
      const p = resolveDpfConfig(profile);

      let egt = null;
      let egtSensorName = "EGT";
      for (const sid of p.egt_sensor_ids) {
        if (latestTelemetry[sid] && typeof latestTelemetry[sid].value === "number") {
          egt = latestTelemetry[sid].value;
          const sMeta = SENSOR_CATALOG.find((x) => x.id === sid) || ProfileStore.getSignal(sid);
          if (sMeta) egtSensorName = sMeta.short || sMeta.short_name || sMeta.name || sid;
          else egtSensorName = sid;
          break;
        }
      }

      const dpEntry = latestTelemetry[p.dp_sensor_id];
      const dp = dpEntry && typeof dpEntry.value === "number" ? dpEntry.value : null;

      const sootEntry = latestTelemetry[p.soot_sensor_id];
      const soot = sootEntry && typeof sootEntry.value === "number" ? sootEntry.value : null;

      const statusEntry = p.status_pid ? latestTelemetry[p.status_pid] : null;
      const statusRaw = statusEntry ? statusEntry.value : null;
      const statusForcesRegen = statusRaw !== null && statusRaw !== undefined && (
        statusRaw === true ||
        statusRaw === 1 ||
        /regen|active|activo|on/i.test(String(statusRaw))
      );

      if (egt === null && !statusForcesRegen) {
        return {
          state: "NO_DATA",
          label: "Esperando sensores EGT...",
          badgeCls: "bg-slate-800 text-slate-400 border-slate-700",
          barColor: "bg-slate-600",
          advice: "Conecte el vehículo para leer sensores térmicos de escape.",
          egt: null,
          dp,
          soot,
          statusValue: statusRaw,
          egtSensorName,
          activeDurationSec: 0,
          egtProgress: 0,
          tempRegenThreshold: p.temp_regen_active,
          dpfConfig: p,
          isRegenerating: false,
        };
      }

      const now = Date.now();
      let newState = this.state;

      if (statusForcesRegen || (egt !== null && egt >= (p.temp_regen_active || 550))) {
        newState = "REGENERATING";
        if (this.state !== "REGENERATING") {
          this.regenStartTs = now;
        }
      } else if (egt !== null && egt >= (p.temp_preheat || 450)) {
        newState = this.state === "REGENERATING" ? "COOLING" : "PREHEATING";
      } else {
        newState = "INACTIVE";
        this.regenStartTs = null;
      }

      if (newState !== this.state) {
        this.state = newState;
        this.lastStateChangeTs = now;
      }

      if (this.state === "REGENERATING" && this.regenStartTs) {
        this.activeDurationSec = Math.round((now - this.regenStartTs) / 1000);
      } else {
        this.activeDurationSec = 0;
      }

      const denom = Math.max(50, (p.temp_regen_active || 550) - 150);
      const egtProgress = egt !== null
        ? Math.min(100, Math.max(0, Math.round(((egt - 150) / denom) * 100)))
        : (this.state === "REGENERATING" ? 100 : 0);

      const statesMeta = {
        INACTIVE: {
          label: "Inactivo (Régimen Estándar)",
          icon: "⚪",
          badgeCls: "bg-slate-900 border-slate-700 text-slate-300",
          barColor: "bg-sky-400",
          advice: `Temperaturas en rango estándar (<${p.temp_preheat}°C). Sin post-inyección activa.`,
        },
        PREHEATING: {
          label: "Precalentamiento / Carga Alta",
          icon: "🟡",
          badgeCls: "bg-amber-950/60 border-amber-500/40 text-amber-300 animate-pulse",
          barColor: "bg-amber-400",
          advice: `Elevación de temperatura EGT (${p.temp_preheat}-${p.temp_regen_active}°C). Posible ciclo en preparación.`,
        },
        REGENERATING: {
          label: "🔥 REGENERACIÓN ACTIVA EN PROGRESO",
          icon: "🔴",
          badgeCls: "bg-red-950/70 border-red-500 text-red-200 font-black animate-pulse",
          barColor: "bg-red-500",
          advice: "No apague el motor: la ECU está incinerando hollín a alta temperatura.",
        },
        COOLING: {
          label: "Enfriamiento / Ciclo Concluido",
          icon: "🟢",
          badgeCls: "bg-emerald-950/60 border-emerald-500/40 text-emerald-300",
          barColor: "bg-emerald-400",
          advice: "Temperatura bajando post-regeneración. Monolito estabilizándose.",
        },
      };

      const meta = statesMeta[this.state] || statesMeta.INACTIVE;

      return {
        state: this.state,
        label: meta.label,
        icon: meta.icon,
        badgeCls: meta.badgeCls,
        barColor: meta.barColor,
        advice: meta.advice,
        egt,
        dp,
        soot,
        statusValue: statusRaw,
        egtSensorName,
        egtProgress,
        activeDurationSec: this.activeDurationSec,
        tempRegenThreshold: p.temp_regen_active,
        dpfConfig: p,
        isRegenerating: this.state === "REGENERATING",
      };
    }
  }

  // =========================================================================
  // ProfileStore — Carga perfiles resueltos desde Backend SQLite o catalog.json
  // =========================================================================
  const LOCAL_CUSTOM_PROFILES_KEY = "obd2_local_custom_profiles";
  const LOCAL_DELETED_PROFILES_KEY = "obd2_local_deleted_profiles";
  const ACTIVE_VEHICLE_LS_KEY = "obd2_active_vehicle_slug";

  const ProfileStore = {
    vehicles: {},
    categories: [...CATEGORIES],
    activeSlug: "generic_obd2",
    backendAvailable: false,
    baseUrl: "",
    initialized: false,

    _apiPrefix() {
      if (!this.baseUrl && typeof window !== "undefined" && typeof window.getApiPrefix === "function") {
        return window.getApiPrefix();
      }
      if (!this.baseUrl) return "";
      if (typeof window !== "undefined" && window.location && window.location.origin && window.location.origin.startsWith(this.baseUrl)) {
        return "";
      }
      return this.baseUrl;
    },

    _readLocalOverrides() {
      try {
        return JSON.parse(localStorage.getItem(LOCAL_CUSTOM_PROFILES_KEY) || "{}");
      } catch (_) {
        return {};
      }
    },

    _writeLocalOverrides(map) {
      try {
        localStorage.setItem(LOCAL_CUSTOM_PROFILES_KEY, JSON.stringify(map));
      } catch (_) {}
    },

    _readLocalDeleted() {
      try {
        const arr = JSON.parse(localStorage.getItem(LOCAL_DELETED_PROFILES_KEY) || "[]");
        return Array.isArray(arr) ? arr : [];
      } catch (_) {
        return [];
      }
    },

    _writeLocalDeleted(list) {
      try {
        localStorage.setItem(LOCAL_DELETED_PROFILES_KEY, JSON.stringify([...new Set(list)]));
      } catch (_) {}
    },

    async _fetchWithTimeout(url, opts = {}, timeoutMs = 2500) {
      if (typeof globalThis !== "undefined" && typeof globalThis.fetchWithTimeout === "function") {
        return globalThis.fetchWithTimeout(url, opts, timeoutMs);
      }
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
    },

    async init(baseUrl = "", timeoutMs = 2500) {
      this.baseUrl = baseUrl || "";
      let loadedFromBackend = false;

      const syncDisabled = typeof window !== "undefined" &&
        typeof window.isBackendSyncEnabled === "function" &&
        !window.isBackendSyncEnabled();
      const isStaticHost = typeof window !== "undefined" &&
        typeof window.isStaticHostedOrigin === "function"
        ? window.isStaticHostedOrigin()
        : (typeof window !== "undefined" &&
            (window.location?.protocol === "file:" || String(window.location?.hostname || "").endsWith(".github.io")));
      const sameOriginApi = typeof window !== "undefined" && !isStaticHost;

      if (!syncDisabled && (this.baseUrl || sameOriginApi)) {
        const prefix = this.baseUrl && window.location?.origin !== this.baseUrl ? this.baseUrl : "";
        try {
          const listResp = await this._fetchWithTimeout(`${prefix}/api/vehicles`, { method: "GET" }, timeoutMs);
          if (listResp.ok) {
            const listData = await listResp.json();
            if (listData && Array.isArray(listData.vehicles)) {
              const resolvedMap = {};
              await Promise.all(
                listData.vehicles.map(async (v) => {
                  try {
                    const r = await this._fetchWithTimeout(`${prefix}/api/vehicles/${encodeURIComponent(v.slug)}`, {}, timeoutMs);
                    if (r.ok) {
                      const d = await r.json();
                      if (d && d.vehicle) resolvedMap[v.slug] = d.vehicle;
                    }
                  } catch (_) {}
                })
              );
              if (Object.keys(resolvedMap).length > 0) {
                this.vehicles = resolvedMap;
                this.activeSlug = listData.active_slug || Object.keys(resolvedMap)[0];
                this.backendAvailable = true;
                loadedFromBackend = true;
              }
            }
          }
        } catch (_) {
          this.backendAvailable = false;
        }
      }

      if (!loadedFromBackend) {
        this.backendAvailable = false;
        try {
          const catResp = await fetch("./profiles/catalog.json");
          if (catResp.ok) {
            const cat = await catResp.json();
            if (cat.categories && Array.isArray(cat.categories)) {
              this.categories = cat.categories;
            }
            if (cat.nrc_descriptions) {
              Object.assign(NRC_DESCRIPTIONS, cat.nrc_descriptions);
            }
            if (cat.dtc_descriptions) {
              Object.assign(DTC_DESCRIPTIONS, cat.dtc_descriptions);
            }
            if (cat.vehicles) {
              this.vehicles = { ...cat.vehicles };
            }
            const savedSlug = localStorage.getItem(ACTIVE_VEHICLE_LS_KEY);
            this.activeSlug = (savedSlug && this.vehicles[savedSlug])
              ? savedSlug
              : (cat.active_vehicle_slug && this.vehicles[cat.active_vehicle_slug] ? cat.active_vehicle_slug : Object.keys(this.vehicles)[0]);
          }
        } catch (_) {}

        // Aplicar eliminaciones y perfiles personalizados guardados offline
        const deletedSlugs = new Set(this._readLocalDeleted());
        for (const delSlug of deletedSlugs) {
          if (delSlug !== "generic_obd2") {
            delete this.vehicles[delSlug];
          }
        }
        const localOverrides = this._readLocalOverrides();
        for (const [slug, prof] of Object.entries(localOverrides)) {
          this.vehicles[slug] = prof;
        }
        const savedSlug = localStorage.getItem(ACTIVE_VEHICLE_LS_KEY);
        if (savedSlug && this.vehicles[savedSlug]) {
          this.activeSlug = savedSlug;
        } else if (!this.vehicles[this.activeSlug]) {
          this.activeSlug = this.vehicles["generic_obd2"] ? "generic_obd2" : Object.keys(this.vehicles)[0];
        }
      }

      this.initialized = true;
      return this.getActiveVehicle();
    },

    listVehicles() {
      return Object.values(this.vehicles).sort((a, b) => {
        if (a.slug === this.activeSlug) return -1;
        if (b.slug === this.activeSlug) return 1;
        return (a.name || a.slug).localeCompare(b.name || b.slug);
      });
    },

    getVehicle(slug) {
      return this.vehicles[slug] || null;
    },

    getActiveVehicleSlug() {
      return this.activeSlug;
    },

    getActiveVehicle() {
      return this.vehicles[this.activeSlug] || Object.values(this.vehicles)[0] || null;
    },

    async setActiveVehicle(slug) {
      if (!this.vehicles[slug]) return { ok: false, error: `Perfil '${slug}' no encontrado` };
      this.activeSlug = slug;
      try {
        localStorage.setItem(ACTIVE_VEHICLE_LS_KEY, slug);
      } catch (_) {}

      if (this.backendAvailable) {
        try {
          const prefix = this.baseUrl && !window.location.origin.startsWith(this.baseUrl) ? this.baseUrl : "";
          const resp = await fetch(`${prefix}/api/vehicles/select`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ slug }),
          });
          if (resp.ok) {
            const detail = await fetch(`${prefix}/api/vehicles/${encodeURIComponent(slug)}`);
            if (detail.ok) {
              const d = await detail.json();
              if (d?.vehicle) this.vehicles[slug] = d.vehicle;
            }
          }
        } catch (_) {}
      }
      return { ok: true, vehicle: this.getActiveVehicle() };
    },

    getModules(slug = null) {
      const v = this.getVehicle(slug || this.activeSlug);
      return v?.modules || [];
    },

    getModule(code, slug = null) {
      const target = String(code || "").toUpperCase();
      return this.getModules(slug).find((m) => String(m.code).toUpperCase() === target) || null;
    },

    getSignals(slug = null) {
      const v = this.getVehicle(slug || this.activeSlug);
      return v?.signals || [];
    },

    getSignal(signalKey, slug = null) {
      return this.getSignals(slug).find((s) => s.signal_key === signalKey) || null;
    },

    getFunctions(slug = null) {
      const v = this.getVehicle(slug || this.activeSlug);
      return v?.functions || [];
    },

    getFunction(code, slug = null) {
      return this.getFunctions(slug).find((f) => f.code === code) || null;
    },

    vehicleHasDpf(vehicle = null) {
      const v = vehicle || this.getActiveVehicle();
      if (!v) return false;
      if (v.fuel_type === "diesel") return true;
      if (v.configs && v.configs.dpf) return true;
      return (v.functions || []).some((f) => f.code && f.code.includes("aftertreatment"));
    },

    matchVehicleByVin(vin) {
      const clean = String(vin || "").trim().toUpperCase();
      if (!clean) return null;
      const res = matchVehicleProfile(this.vehicles, { vin: clean });
      if (res.confidence === "vin_pattern" && res.vehicle) return res.vehicle;
      return null;
    },

    matchVehicleProfile(opts = {}) {
      return matchVehicleProfile(this.vehicles, opts);
    },

    async refreshVehicle(slug) {
      if (!this.backendAvailable) return this.getVehicle(slug);
      try {
        const prefix = this.baseUrl && !window.location.origin.startsWith(this.baseUrl) ? this.baseUrl : "";
        const resp = await fetch(`${prefix}/api/vehicles/${encodeURIComponent(slug)}`);
        if (resp.ok) {
          const data = await resp.json();
          if (data?.vehicle) {
            this.vehicles[slug] = data.vehicle;
            return data.vehicle;
          }
        }
      } catch (_) {}
      return this.getVehicle(slug);
    },

    saveOfflineVehicle(vehicleObj) {
      if (!vehicleObj || !vehicleObj.slug) return;
      this.vehicles[vehicleObj.slug] = vehicleObj;
      const overrides = this._readLocalOverrides();
      overrides[vehicleObj.slug] = vehicleObj;
      this._writeLocalOverrides(overrides);
      const deleted = this._readLocalDeleted().filter((s) => s !== vehicleObj.slug);
      this._writeLocalDeleted(deleted);
    },

    async _apiRequest(path, method = "GET", payload = null) {
      const prefix = this._apiPrefix();
      const opts = { method, headers: {} };
      if (payload !== null && method !== "GET" && method !== "DELETE") {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(payload);
      }
      const resp = await fetch(`${prefix}${path}`, opts);
      let data = null;
      try {
        data = await resp.json();
      } catch (_) {}
      return { ok: resp.ok && Boolean(data?.ok ?? true), status: resp.status, data };
    },

    async createVehicle(payload) {
      const slug = String(payload?.slug || "").trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
      const name = String(payload?.name || "").trim();
      if (!slug || !name) {
        return { ok: false, error: "Ingrese un slug y nombre para el nuevo perfil." };
      }
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest("/api/vehicles", "POST", { ...payload, slug, name });
          if (!res.ok || !res.data?.vehicle) {
            return { ok: false, error: res.data?.error || "Error guardando perfil en SQLite." };
          }
          this.vehicles[slug] = res.data.vehicle;
          return { ok: true, vehicle: res.data.vehicle };
        } catch (e) {
          return { ok: false, error: `Error de red guardando perfil: ${e.message}` };
        }
      }
      if (this.vehicles[slug]) {
        return { ok: false, error: `Ya existe un vehículo con el slug '${slug}'.` };
      }
      const parent = payload?.extends_slug ? this.getVehicle(payload.extends_slug) : null;
      const newProfile = {
        slug,
        name,
        make: payload?.make || parent?.make || null,
        model: payload?.model || parent?.model || null,
        year: payload?.year ?? null,
        engine: payload?.engine || parent?.engine || null,
        fuel_type: payload?.fuel_type || "universal",
        vin_pattern: payload?.vin_pattern || null,
        extends_slug: payload?.extends_slug || null,
        default_protocol: payload?.default_protocol || "obd2_j1979",
        description: payload?.description || "",
        is_builtin: 0,
        modules: JSON.parse(JSON.stringify(parent?.modules || [])),
        signals: JSON.parse(JSON.stringify(parent?.signals || [])),
        functions: JSON.parse(JSON.stringify(parent?.functions || [])),
        configs: JSON.parse(JSON.stringify(parent?.configs || {})),
      };
      this.saveOfflineVehicle(newProfile);
      return { ok: true, vehicle: newProfile };
    },

    async cloneVehicle(sourceSlug, payload) {
      const newSlug = String(payload?.new_slug || payload?.slug || "").trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
      const name = String(payload?.name || "").trim();
      if (!newSlug || !name) {
        return { ok: false, error: "Ingrese un slug y nombre para el perfil clonado." };
      }
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(
            `/api/vehicles/${encodeURIComponent(sourceSlug)}/clone`,
            "POST",
            {
              new_slug: newSlug,
              name,
              extends_slug: payload?.extends_slug ?? sourceSlug,
              copy_items: Boolean(payload?.copy_items),
            }
          );
          if (!res.ok || !res.data?.vehicle) {
            return { ok: false, error: res.data?.error || "Error clonando perfil en SQLite." };
          }
          let vehicle = res.data.vehicle;
          const extraFields = {};
          for (const f of ["make", "model", "year", "engine", "fuel_type", "vin_pattern", "default_protocol", "description"]) {
            if (payload?.[f] !== undefined) extraFields[f] = payload[f];
          }
          if (Object.keys(extraFields).length) {
            const upd = await this.updateVehicle(newSlug, extraFields);
            if (upd.ok && upd.vehicle) vehicle = upd.vehicle;
          }
          this.vehicles[newSlug] = vehicle;
          return { ok: true, vehicle };
        } catch (e) {
          return { ok: false, error: `Error de red clonando perfil: ${e.message}` };
        }
      }
      if (this.vehicles[newSlug]) {
        return { ok: false, error: `Ya existe un vehículo con el slug '${newSlug}'.` };
      }
      const extendsSlug = payload?.extends_slug !== undefined ? (payload.extends_slug || null) : sourceSlug;
      const base = this.getVehicle(extendsSlug || sourceSlug);
      const src = this.getVehicle(sourceSlug);
      const ref = base || src;
      const cloned = {
        slug: newSlug,
        name,
        make: payload?.make || ref?.make || null,
        model: payload?.model || ref?.model || null,
        year: payload?.year ?? ref?.year ?? null,
        engine: payload?.engine || ref?.engine || null,
        fuel_type: payload?.fuel_type || ref?.fuel_type || "universal",
        vin_pattern: payload?.vin_pattern ?? null,
        extends_slug: extendsSlug,
        default_protocol: payload?.default_protocol || ref?.default_protocol || "obd2_j1979",
        description: payload?.description ?? ref?.description ?? "",
        is_builtin: 0,
        modules: JSON.parse(JSON.stringify(ref?.modules || [])),
        signals: JSON.parse(JSON.stringify(ref?.signals || [])),
        functions: JSON.parse(JSON.stringify(ref?.functions || [])),
        configs: JSON.parse(JSON.stringify(ref?.configs || {})),
      };
      this.saveOfflineVehicle(cloned);
      return { ok: true, vehicle: cloned };
    },

    async updateVehicle(slug, payload) {
      if (!slug) return { ok: false, error: "Slug inválido." };
      if (payload?.extends_slug && payload.extends_slug === slug) {
        return { ok: false, error: "Un perfil no puede heredarse a sí mismo." };
      }
      const cleanPayload = { ...(payload || {}) };
      delete cleanPayload.slug;
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(`/api/vehicles/${encodeURIComponent(slug)}`, "PUT", cleanPayload);
          if (!res.ok || !res.data?.vehicle) {
            return { ok: false, error: res.data?.error || "Error actualizando perfil en SQLite." };
          }
          this.vehicles[slug] = res.data.vehicle;
          return { ok: true, vehicle: res.data.vehicle };
        } catch (e) {
          return { ok: false, error: `Error de red actualizando perfil: ${e.message}` };
        }
      }
      const cur = this.getVehicle(slug);
      if (!cur) return { ok: false, error: `Perfil '${slug}' no encontrado.` };
      const allowed = [
        "name",
        "make",
        "model",
        "year",
        "engine",
        "fuel_type",
        "vin_pattern",
        "extends_slug",
        "default_protocol",
        "description",
      ];
      const updated = { ...cur };
      for (const field of allowed) {
        if (cleanPayload[field] !== undefined) {
          updated[field] = cleanPayload[field];
        }
      }
      if (cleanPayload.dpf && typeof cleanPayload.dpf === "object") {
        updated.configs = { ...(updated.configs || {}), dpf: { ...cleanPayload.dpf } };
      }
      updated.slug = slug;
      this.saveOfflineVehicle(updated);
      return { ok: true, vehicle: updated };
    },

    async deleteVehicle(slug) {
      if (!slug) return { ok: false, error: "Slug inválido." };
      if (slug === "generic_obd2") {
        return { ok: false, error: "No se puede eliminar el perfil raíz 'generic_obd2'." };
      }
      if (Object.keys(this.vehicles).length <= 1) {
        return { ok: false, error: "No se puede eliminar el único perfil de vehículo disponible." };
      }
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(`/api/vehicles/${encodeURIComponent(slug)}`, "DELETE");
          if (!res.ok) {
            return { ok: false, error: res.data?.error || res.data?.message || "No se pudo eliminar el vehículo." };
          }
          delete this.vehicles[slug];
          const fallback = (res.data?.active_slug && this.vehicles[res.data.active_slug])
            ? res.data.active_slug
            : (this.vehicles["generic_obd2"] ? "generic_obd2" : Object.keys(this.vehicles)[0]);
          if (this.activeSlug === slug || !this.vehicles[this.activeSlug]) {
            await this.setActiveVehicle(fallback);
          }
          return { ok: true, fallbackSlug: this.activeSlug, message: res.data?.message || "Vehículo eliminado" };
        } catch (e) {
          return { ok: false, error: `Error de red eliminando vehículo: ${e.message}` };
        }
      }
      if (!this.vehicles[slug]) {
        return { ok: false, error: `Perfil '${slug}' no encontrado.` };
      }
      delete this.vehicles[slug];
      const overrides = this._readLocalOverrides();
      delete overrides[slug];
      this._writeLocalOverrides(overrides);
      const deleted = this._readLocalDeleted();
      deleted.push(slug);
      this._writeLocalDeleted(deleted);
      const fallback = this.vehicles["generic_obd2"] ? "generic_obd2" : Object.keys(this.vehicles)[0];
      if (this.activeSlug === slug || !this.vehicles[this.activeSlug]) {
        this.activeSlug = fallback;
        try {
          localStorage.setItem(ACTIVE_VEHICLE_LS_KEY, fallback);
        } catch (_) {}
      }
      return { ok: true, fallbackSlug: this.activeSlug, message: "Vehículo eliminado localmente" };
    },

    async createModule(slug, modPayload) {
      const code = String(modPayload?.code || "").trim().toUpperCase();
      if (!code) return { ok: false, error: "El código del módulo es obligatorio." };
      const cleanPayload = { ...modPayload, code };
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(`/api/vehicles/${encodeURIComponent(slug)}/modules`, "POST", cleanPayload);
          if (!res.ok) {
            return { ok: false, error: res.data?.error || "Error guardando módulo." };
          }
          await this.refreshVehicle(slug);
          return { ok: true, module: res.data?.module || cleanPayload, vehicle: this.getVehicle(slug) };
        } catch (e) {
          return { ok: false, error: `Error de red guardando módulo: ${e.message}` };
        }
      }
      return this._upsertOfflineModule(slug, code, cleanPayload);
    },

    async updateModule(slug, code, modPayload) {
      if (typeof code === "object" && modPayload === undefined) {
        modPayload = code;
        code = modPayload?.code;
      }
      const targetCode = String(code || modPayload?.code || "").trim().toUpperCase();
      if (!targetCode) return { ok: false, error: "El código del módulo es obligatorio." };
      const cleanPayload = { ...(modPayload || {}), code: targetCode };
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(
            `/api/vehicles/${encodeURIComponent(slug)}/modules/${encodeURIComponent(targetCode)}`,
            "PUT",
            cleanPayload
          );
          if (!res.ok) {
            return { ok: false, error: res.data?.error || "Error actualizando módulo." };
          }
          await this.refreshVehicle(slug);
          return { ok: true, module: res.data?.module || cleanPayload, vehicle: this.getVehicle(slug) };
        } catch (e) {
          return { ok: false, error: `Error de red actualizando módulo: ${e.message}` };
        }
      }
      return this._upsertOfflineModule(slug, targetCode, cleanPayload);
    },

    _upsertOfflineModule(slug, code, modPayload) {
      const v = this.getVehicle(slug);
      if (!v) return { ok: false, error: `Perfil '${slug}' no encontrado.` };
      const list = [...(v.modules || [])];
      const idx = list.findIndex((m) => String(m.code).toUpperCase() === code);
      const base = idx >= 0 ? list[idx] : {};
      const nextMod = {
        ...base,
        ...modPayload,
        code,
        name: modPayload?.name || base.name || code,
        tx_id: String(modPayload?.tx_id || base.tx_id || "7DF").toUpperCase(),
        rx_id: String(modPayload?.rx_id || base.rx_id || "7E8").toUpperCase(),
        protocol: modPayload?.protocol || base.protocol || "uds_iso14229",
        bus_protocol: modPayload?.bus_protocol || base.bus_protocol || _resolveBusProtocol({ ...base, ...modPayload }),
        discovery_status: modPayload?.discovery_status || base.discovery_status || "assumed",
        inherited_from: slug,
      };
      if (idx >= 0) list[idx] = nextMod;
      else list.push(nextMod);
      v.modules = list;
      this.saveOfflineVehicle(v);
      return { ok: true, module: nextMod, vehicle: v };
    },

    async deleteModule(slug, code) {
      const targetCode = String(code || "").trim().toUpperCase();
      if (!targetCode) return { ok: false, error: "Código de módulo inválido." };
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(
            `/api/vehicles/${encodeURIComponent(slug)}/modules/${encodeURIComponent(targetCode)}`,
            "DELETE"
          );
          if (!res.ok) {
            return { ok: false, error: res.data?.error || "No se pudo eliminar el módulo." };
          }
          await this.refreshVehicle(slug);
          return { ok: true, vehicle: this.getVehicle(slug) };
        } catch (e) {
          return { ok: false, error: `Error de red eliminando módulo: ${e.message}` };
        }
      }
      const v = this.getVehicle(slug);
      if (!v) return { ok: false, error: `Perfil '${slug}' no encontrado.` };
      const before = (v.modules || []).length;
      v.modules = (v.modules || []).filter((m) => String(m.code).toUpperCase() !== targetCode);
      if (v.modules.length === before) {
        return { ok: false, error: `Módulo '${targetCode}' no encontrado.` };
      }
      this.saveOfflineVehicle(v);
      return { ok: true, vehicle: v };
    },

    async createSignal(slug, sigPayload) {
      const sigKey = String(sigPayload?.signal_key || sigPayload?.id || "").trim();
      if (!sigKey) return { ok: false, error: "El campo signal_key es obligatorio." };
      const cleanPayload = { ...sigPayload, signal_key: sigKey };
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(`/api/vehicles/${encodeURIComponent(slug)}/signals`, "POST", cleanPayload);
          if (!res.ok) {
            return { ok: false, error: res.data?.error || "Error guardando señal." };
          }
          await this.refreshVehicle(slug);
          return { ok: true, signal: res.data?.signal || cleanPayload, vehicle: this.getVehicle(slug) };
        } catch (e) {
          return { ok: false, error: `Error de red guardando señal: ${e.message}` };
        }
      }
      return this._upsertOfflineSignal(slug, sigKey, cleanPayload);
    },

    async updateSignal(slug, signalRef, sigPayload) {
      if (typeof signalRef === "object" && sigPayload === undefined) {
        sigPayload = signalRef;
        signalRef = sigPayload?.signal_key || sigPayload?.id;
      }
      const refStr = String(signalRef || sigPayload?.signal_key || "").trim();
      if (!refStr) return { ok: false, error: "El identificador de señal es obligatorio." };
      const cleanPayload = { ...(sigPayload || {}) };
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(
            `/api/vehicles/${encodeURIComponent(slug)}/signals/${encodeURIComponent(refStr)}`,
            "PUT",
            cleanPayload
          );
          if (!res.ok) {
            return { ok: false, error: res.data?.error || "Error actualizando señal." };
          }
          await this.refreshVehicle(slug);
          return { ok: true, signal: res.data?.signal || cleanPayload, vehicle: this.getVehicle(slug) };
        } catch (e) {
          return { ok: false, error: `Error de red actualizando señal: ${e.message}` };
        }
      }
      return this._upsertOfflineSignal(slug, refStr, cleanPayload);
    },

    _upsertOfflineSignal(slug, refStr, sigPayload) {
      const v = this.getVehicle(slug);
      if (!v) return { ok: false, error: `Perfil '${slug}' no encontrado.` };
      const list = [...(v.signals || [])];
      const idx = list.findIndex((s) => s.signal_key === refStr || String(s.id ?? "") === refStr);
      const base = idx >= 0 ? list[idx] : {};
      const lockedKey = base.signal_key || String(sigPayload?.signal_key || refStr).trim();
      const nextSig = {
        ...base,
        ...sigPayload,
        signal_key: lockedKey,
        inherited_from: slug,
      };
      if (idx >= 0) list[idx] = nextSig;
      else list.push(nextSig);
      v.signals = list;
      this.saveOfflineVehicle(v);
      return { ok: true, signal: nextSig, vehicle: v };
    },

    async importDbcSignals(slug, dbcText, opts = {}) {
      const targetSlug = String(slug || this.activeSlug || "").trim();
      if (!targetSlug) return { ok: false, error: "Debe especificar un vehicle_slug." };
      let parsed;
      try {
        parsed = parseDbc(dbcText, opts);
      } catch (e) {
        return { ok: false, error: e?.message || String(e) };
      }

      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(
            `/api/vehicles/${encodeURIComponent(targetSlug)}/import-dbc`,
            "POST",
            {
              dbc_text: dbcText,
              module_code: opts.moduleCode || opts.module_code || "CAN_MON",
              base_slug: opts.baseSlug || null,
              vehicle_name: opts.vehicleName || null,
            }
          );
          if (!res.ok) {
            return { ok: false, error: res.data?.error || "Error importando archivo DBC." };
          }
          await this.refreshVehicle(targetSlug);
          return { ...res.data, ok: true, vehicle: this.getVehicle(targetSlug) };
        } catch (e) {
          return { ok: false, error: `Error de red importando DBC: ${e.message}` };
        }
      }

      const v = this.getVehicle(targetSlug);
      if (!v) return { ok: false, error: `Perfil '${targetSlug}' no encontrado.` };
      const modCode = String(opts.moduleCode || opts.module_code || "CAN_MON").trim().toUpperCase() || "CAN_MON";
      if (parsed.signals.length && typeof this.upsertModule === "function") {
        await this.upsertModule(targetSlug, {
          code: modCode,
          name: "Monitor Pasivo CAN (DBC)",
          tx_id: "7DF",
          rx_id: "",
          protocol: "can_passive",
          discovery_status: "community",
        });
      }
      for (const sig of parsed.signals) {
        this._upsertOfflineSignal(targetSlug, sig.signal_key, sig);
      }
      return {
        ok: true,
        vehicle_slug: targetSlug,
        messages_parsed: parsed.messages_parsed,
        signals_imported: parsed.signals.length,
        signals: parsed.signals,
        warnings: parsed.warnings,
        vehicle: this.getVehicle(targetSlug),
      };
    },

    async deleteSignal(slug, signalRef) {
      const refStr = String(signalRef || "").trim();
      if (!refStr) return { ok: false, error: "Identificador de señal inválido." };
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(
            `/api/vehicles/${encodeURIComponent(slug)}/signals/${encodeURIComponent(refStr)}`,
            "DELETE"
          );
          if (!res.ok) {
            return { ok: false, error: res.data?.error || "No se pudo eliminar la señal." };
          }
          await this.refreshVehicle(slug);
          return { ok: true, vehicle: this.getVehicle(slug) };
        } catch (e) {
          return { ok: false, error: `Error de red eliminando señal: ${e.message}` };
        }
      }
      const v = this.getVehicle(slug);
      if (!v) return { ok: false, error: `Perfil '${slug}' no encontrado.` };
      const before = (v.signals || []).length;
      v.signals = (v.signals || []).filter((s) => s.signal_key !== refStr && String(s.id ?? "") !== refStr);
      if (v.signals.length === before) {
        return { ok: false, error: `Señal '${refStr}' no encontrada.` };
      }
      this.saveOfflineVehicle(v);
      return { ok: true, vehicle: v };
    },

    async upsertFunction(slug, fnData) {
      const code = String(fnData?.code || "").trim();
      if (!code) return { ok: false, error: "El código de la función es obligatorio." };
      const cleanPayload = {
        ...fnData,
        code,
        name: String(fnData?.name || code).trim() || code,
        category: String(fnData?.category || "diagnostics").trim() || "diagnostics",
        module_code: String(fnData?.module_code || "ECM").trim().toUpperCase() || "ECM",
        function_type: String(fnData?.function_type || "preset").trim() || "preset",
        commands: Array.isArray(fnData?.commands) ? fnData.commands : [],
        watch_ids: Array.isArray(fnData?.watch_ids) ? fnData.watch_ids : [],
        safety_level: String(fnData?.safety_level || "read_only").trim() || "read_only",
        validation_status: String(fnData?.validation_status || "unverified").trim() || "unverified",
        description: String(fnData?.description || ""),
      };
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(
            `/api/vehicles/${encodeURIComponent(slug)}/functions/${encodeURIComponent(code)}`,
            "PUT",
            cleanPayload
          );
          if (!res.ok) {
            return { ok: false, error: res.data?.error || "Error guardando función." };
          }
          await this.refreshVehicle(slug);
          return { ok: true, function: res.data?.function || cleanPayload, vehicle: this.getVehicle(slug) };
        } catch (e) {
          return { ok: false, error: `Error de red guardando función: ${e.message}` };
        }
      }
      const v = this.getVehicle(slug);
      if (!v) return { ok: false, error: `Perfil '${slug}' no encontrado.` };
      const list = [...(v.functions || [])];
      const idx = list.findIndex((f) => f.code === code);
      const nextFn = {
        ...(idx >= 0 ? list[idx] : {}),
        ...cleanPayload,
        code,
        inherited_from: slug,
      };
      if (idx >= 0) list[idx] = nextFn;
      else list.push(nextFn);
      v.functions = list;
      this.saveOfflineVehicle(v);
      return { ok: true, function: nextFn, vehicle: v };
    },

    async deleteFunction(slug, code) {
      const targetCode = String(code || "").trim();
      if (!targetCode) return { ok: false, error: "Código de función inválido." };
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(
            `/api/vehicles/${encodeURIComponent(slug)}/functions/${encodeURIComponent(targetCode)}`,
            "DELETE"
          );
          if (!res.ok) {
            return { ok: false, error: res.data?.error || "No se pudo eliminar la función." };
          }
          await this.refreshVehicle(slug);
          return { ok: true, vehicle: this.getVehicle(slug) };
        } catch (e) {
          return { ok: false, error: `Error de red eliminando función: ${e.message}` };
        }
      }
      const v = this.getVehicle(slug);
      if (!v) return { ok: false, error: `Perfil '${slug}' no encontrado.` };
      const before = (v.functions || []).length;
      v.functions = (v.functions || []).filter((f) => f.code !== targetCode);
      if (v.functions.length === before) {
        return { ok: false, error: `Función '${targetCode}' no encontrada.` };
      }
      this.saveOfflineVehicle(v);
      return { ok: true, vehicle: v };
    },

    getConfig(configKey, slug = null) {
      const v = this.getVehicle(slug || this.activeSlug);
      return v?.configs?.[configKey];
    },

    getConfigsMeta(slug = null) {
      const v = this.getVehicle(slug || this.activeSlug);
      if (!v) return [];
      if (Array.isArray(v.configs_meta) && v.configs_meta.length) return v.configs_meta;
      return Object.entries(v.configs || {}).map(([config_key, value]) => ({
        config_key,
        value,
        inherited_from: v.slug,
      }));
    },

    async upsertConfig(slug, configKey, value) {
      const key = String(configKey || "").trim();
      if (!key) return { ok: false, error: "La clave de configuración (config_key) es obligatoria." };
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(
            `/api/vehicles/${encodeURIComponent(slug)}/configs/${encodeURIComponent(key)}`,
            "PUT",
            { value }
          );
          if (!res.ok) {
            return { ok: false, error: res.data?.error || "Error guardando configuración." };
          }
          await this.refreshVehicle(slug);
          return { ok: true, config: res.data?.config || { config_key: key, value }, vehicle: this.getVehicle(slug) };
        } catch (e) {
          return { ok: false, error: `Error de red guardando configuración: ${e.message}` };
        }
      }
      const v = this.getVehicle(slug);
      if (!v) return { ok: false, error: `Perfil '${slug}' no encontrado.` };
      v.configs = { ...(v.configs || {}), [key]: value };
      const nowIso = new Date().toISOString();
      const metaList = Array.isArray(v.configs_meta) ? [...v.configs_meta] : [];
      const mIdx = metaList.findIndex((c) => c.config_key === key);
      const nextMeta = { config_key: key, value, updated_at: nowIso, inherited_from: slug };
      if (mIdx >= 0) metaList[mIdx] = nextMeta;
      else metaList.push(nextMeta);
      v.configs_meta = metaList;
      this.saveOfflineVehicle(v);
      return { ok: true, config: nextMeta, vehicle: v };
    },

    async deleteConfig(slug, configKey) {
      const key = String(configKey || "").trim();
      if (!key) return { ok: false, error: "Clave de configuración inválida." };
      if (this.backendAvailable) {
        try {
          const res = await this._apiRequest(
            `/api/vehicles/${encodeURIComponent(slug)}/configs/${encodeURIComponent(key)}`,
            "DELETE"
          );
          if (!res.ok) {
            return { ok: false, error: res.data?.error || "No se pudo eliminar la configuración." };
          }
          await this.refreshVehicle(slug);
          return { ok: true, vehicle: this.getVehicle(slug) };
        } catch (e) {
          return { ok: false, error: `Error de red eliminando configuración: ${e.message}` };
        }
      }
      const v = this.getVehicle(slug);
      if (!v) return { ok: false, error: `Perfil '${slug}' no encontrado.` };
      if (!v.configs || !Object.prototype.hasOwnProperty.call(v.configs, key)) {
        return { ok: false, error: `Configuración '${key}' no encontrada.` };
      }
      delete v.configs[key];
      if (Array.isArray(v.configs_meta)) {
        v.configs_meta = v.configs_meta.filter((c) => c.config_key !== key);
      }
      this.saveOfflineVehicle(v);
      return { ok: true, vehicle: v };
    },
  };

  function _resolveBusProtocol(moduleDef) {
    if (!moduleDef) return "ATSP6";
    const rawBp = normalizeBusProtocol(moduleDef.bus_protocol || "");
    if (BUS_PROTOCOLS[rawBp]) return rawBp;
    const proto = String(moduleDef.protocol || "obd2_j1979").trim().toLowerCase();
    const txId = String(moduleDef.tx_id || "").trim().toUpperCase();
    const canBaud = Number(moduleDef.can_baud || 500);
    if (proto === "j1850_pwm") return "ATSP1";
    if (proto === "j1850_vpw" || proto === "j1850") return "ATSP2";
    if (["kwp2000_iso14230", "kwp2000", "iso9141", "iso9141_2"].includes(proto)) {
      return ["iso9141", "iso9141_2"].includes(proto) ? "ATSP3" : "ATSP5";
    }
    if (proto === "j1939") return "ATSPA";
    if (proto === "ms_can") return txId.length === 8 ? "STP54" : "STP53";
    if (proto === "sw_can") return txId.length === 8 ? "STP64" : "STP63";
    if (txId.length === 8) {
      return canBaud === 250 ? "ATSP9" : "ATSP7";
    }
    return canBaud === 250 ? "ATSP8" : "ATSP6";
  }

  function buildModuleSwitchCmds(moduleDef, adapterCaps = null) {
    if (!moduleDef) {
      return ["ATSP6", "ATH1", "ATAL", "ATCAF1", "ATSH 7DF", "ATAR"];
    }
    const proto = String(moduleDef.protocol || "obd2_j1979").trim().toLowerCase();
    let busProtocol = _resolveBusProtocol(moduleDef);
    if (adapterCaps && adapterCaps.supports_stn === false && (busProtocol === "STP53" || busProtocol === "STP54")) {
      busProtocol = "ATSPB";
    }
    const isKwp = ["ATSP3", "ATSP4", "ATSP5"].includes(busProtocol) ||
      ["kwp2000_iso14230", "kwp2000", "iso9141", "iso9141_2"].includes(proto);
    const isJ1850 = ["ATSP1", "ATSP2"].includes(busProtocol) ||
      ["j1850", "j1850_pwm", "j1850_vpw"].includes(proto);
    const defaultTx = isKwp || isJ1850 ? "10" : "7DF";
    const txId = String(moduleDef.tx_id || moduleDef.tx_header || defaultTx).trim().toUpperCase();
    const rxId = String(moduleDef.rx_id || moduleDef.rx_header || "").trim().toUpperCase();
    const sessionCmd = String(moduleDef.session_cmd || "").trim().toUpperCase();
    let bpCmd = formatBusProtocolCmd(busProtocol);

    if (isKwp) {
      const cmds = [bpCmd, "ATH1"];
      if (txId.length === 2) {
        cmds.push(`ATIIA ${txId}`);
        if (busProtocol === "ATSP4" || busProtocol === "ATSP5") {
          cmds.push(`ATSH 81${txId}F1`);
        } else {
          cmds.push("ATSH 686AF1");
        }
      } else {
        cmds.push(`ATSH ${txId}`);
      }
      cmds.push("ATSW 96");
      if (busProtocol === "ATSP5") cmds.push("ATFI");
      if (sessionCmd) cmds.push(sessionCmd);
      return cmds;
    }

    if (isJ1850) {
      const defaultHdr = busProtocol === "ATSP1" ? "616AF1" : "686AF1";
      let jHdr = defaultHdr;
      if (txId.length === 2) jHdr = `6C${txId}F1`;
      else if (txId.length === 6) jHdr = txId;
      const cmds = [bpCmd, "ATH1", "ATAL", `ATSH ${jHdr}`];
      if (sessionCmd) cmds.push(sessionCmd);
      return cmds;
    }

    const is29Bit = txId.length === 8 || ["ATSP7", "ATSP9", "ATSPA", "STP54", "STP64"].includes(busProtocol);
    if (is29Bit) {
      if (!["ATSP7", "ATSP9", "ATSPA", "STP54", "STP64"].includes(busProtocol)) {
        busProtocol = Number(moduleDef.can_baud || 500) === 250 ? "ATSP9" : "ATSP7";
        bpCmd = formatBusProtocolCmd(busProtocol);
      }
      const cmds = [bpCmd, "ATH1", "ATAL", "ATCAF1"];
      if (txId.length === 8) {
        cmds.push(`ATCP ${txId.slice(0, 2)}`);
        cmds.push(`ATSH ${txId.slice(2)}`);
      } else {
        cmds.push(`ATSH ${txId}`);
      }
      if (rxId.length === 8 && txId !== "18DB33F1" && txId !== "18EAFFFE") {
        cmds.push(`ATCRA ${rxId}`);
      } else {
        cmds.push("ATAR");
      }
      if (sessionCmd) cmds.push(sessionCmd);
      return cmds;
    }

    const cmds = [bpCmd, "ATH1", "ATAL", "ATCAF1", `ATSH ${txId}`];
    if (rxId && txId !== "7DF") {
      cmds.push(`ATCRA ${rxId}`);
    } else {
      cmds.push("ATAR");
    }
    if (sessionCmd) cmds.push(sessionCmd);
    return cmds;
  }

  function _decodeVinFromFrames(parsed) {
    for (const frame of parsed?.frames || []) {
      if (frame.is_negative) continue;
      const p = frame.payload || [];
      if (p.length > 3 && p[0] === "62" && p[1] === "F1" && p[2] === "90") {
        const vin = p.slice(3).map((b) => parseInt(b, 16)).filter((c) => c >= 32 && c <= 126).map((c) => String.fromCharCode(c)).join("").trim();
        if (vin) return vin;
      }
      if (p.length > 3 && p[0] === "49" && p[1] === "02") {
        const vin = p.slice(3).map((b) => parseInt(b, 16)).filter((c) => c >= 32 && c <= 126).map((c) => String.fromCharCode(c)).join("").trim();
        if (vin) return vin;
      }
      if (p.length > 2 && p[0] === "5A" && p[1] === "90") {
        const vin = p.slice(2).map((b) => parseInt(b, 16)).filter((c) => c >= 32 && c <= 126).map((c) => String.fromCharCode(c)).join("").trim();
        if (vin) return vin;
      }
    }
    return null;
  }

  function _decodeAsciiDid(parsed, hi, lo) {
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

  function _decodeKwpIdent(parsed, optionHex) {
    const opt = optionHex.toUpperCase();
    for (const frame of parsed?.frames || []) {
      if (frame.is_negative) continue;
      const p = frame.payload || [];
      if (p.length > 2 && p[0] === "5A" && p[1] === opt) {
        const txt = p.slice(2).map((b) => parseInt(b, 16)).filter((c) => c >= 32 && c <= 126).map((c) => String.fromCharCode(c)).join("").trim();
        if (txt) return txt;
        return p.slice(2).join(" ");
      }
    }
    return null;
  }

  function _suggestModuleCode(txId, rxId = null, systemName = null, partNumber = null) {
    const tx = String(txId || "").trim().toUpperCase();
    const rx = String(rxId || "").trim().toUpperCase();
    const combined = `${systemName || ""} ${partNumber || ""}`.toUpperCase();
    if (["7E0", "7DF", "18DA00F1", "18DA10F1", "10"].includes(tx) || (["686AF1", "616AF1"].includes(tx) && ["10", "00"].includes(rx))) return "ECM";
    if (["7E1", "18DA18F1", "11"].includes(tx) || rx === "11") return "TCM";
    if (combined.includes("ABS") || combined.includes("ESP") || ["7D0", "760", "18DA28F1", "28"].includes(tx) || rx === "28") return "ABS";
    if (combined.includes("BCM") || combined.includes("BODY") || ["726", "740", "18DA40F1", "40"].includes(tx) || rx === "40") return "BCM";
    if (combined.includes("IPC") || combined.includes("CLUSTER") || ["720", "7C0"].includes(tx)) return "IPC";
    if (combined.includes("EPS") || combined.includes("STEER") || ["730", "18DA30F1"].includes(tx)) return "EPS";
    if (combined.includes("SRS") || combined.includes("AIRBAG") || ["750", "18DA50F1"].includes(tx)) return "SRS";
    if (combined.includes("HVAC") || tx === "7A0") return "HVAC";
    return tx ? `ECU_${tx}` : "ECU";
  }

  async function discoverEcus(transactFn, scanMode = "powertrain_11bit", busProtocol = null, timeoutMs = 400) {
    let mode = String(scanMode || "powertrain_11bit").trim().toLowerCase();
    let effTimeout = timeoutMs;
    if (typeof scanMode === "number") {
      effTimeout = scanMode;
      mode = "powertrain_11bit";
    }
    const rawBp = normalizeBusProtocol(busProtocol || "");
    let effBp = BUS_PROTOCOLS[rawBp] ? rawBp : null;
    if (!effBp) {
      if (mode === "can_29bit") effBp = "ATSP7";
      else if (mode === "j1939") effBp = "ATSPA";
      else if (mode === "ms_can") effBp = "STP53";
      else if (mode === "sw_can") effBp = "STP63";
      else if (mode === "j1850_legacy") effBp = "ATSP2";
      else if (mode === "kwp2000_legacy") effBp = "ATSP5";
      else effBp = "ATSP6";
    }
    const effBpCmd = formatBusProtocolCmd(effBp);

    const rawLogs = [];
    const atstUnits = Math.max(0x10, Math.min(0xff, Math.round(Number(effTimeout || 400) / 4)));
    const atstCmd = mode === "full_11bit_700_7ff"
      ? "ATST19"
      : `ATST${atstUnits.toString(16).toUpperCase().padStart(2, "0")}`;

    const runCmd = async (cmd, ctx = {}) => {
      const raw = await transactFn(cmd, effTimeout, ctx);
      const parsed = parseElmFrames(raw);
      rawLogs.push({
        cmd,
        raw,
        frames: parsed.frames.map((f) => ({
          rx_id: f.rx_id,
          payload: f.payload,
          is_negative: f.is_negative,
          nrc: f.nrc,
        })),
        errors: parsed.errors,
      });
      return { raw, parsed };
    };

    const ecusByKey = {};
    let broadcastVin = null;

    const upsertFound = ({ txId, rxId, frames, protoName, vin = null, partNum = null, sysName = null, obd0902 = false, bpOverride = null }) => {
      if (vin && !broadcastVin) broadcastVin = vin;
      const key = `${txId}->${rxId}`;
      const existing = ecusByKey[key] || ecusByKey[`7DF->${rxId}`] || ecusByKey[`18DB33F1->${rxId}`] || {};
      if (key !== `7DF->${rxId}`) delete ecusByKey[`7DF->${rxId}`];
      if (key !== `18DB33F1->${rxId}`) delete ecusByKey[`18DB33F1->${rxId}`];

      const supportsUds = Boolean(existing.supports_uds) || (!["kwp2000_iso14230", "j1850"].includes(protoName) && frames.length > 0);
      const nrcs = [...(existing.nrcs || []), ...frames.filter((f) => f.is_negative && f.nrc).map((f) => f.nrc)];
      const effVin = vin || existing.vin || broadcastVin || null;
      const effPart = partNum || existing.part_number || null;
      const effSys = sysName || existing.system_name || null;
      const code = _suggestModuleCode(txId, rxId, effSys, effPart);
      const modName = effSys || (effPart ? `${code} (${effPart})` : `Módulo ${code}`);

      ecusByKey[key] = {
        bus_protocol: bpOverride || effBp,
        protocol: protoName,
        tx_id: txId,
        rx_id: rxId,
        suggested_code: code,
        name: modName,
        vin: effVin,
        part_number: effPart,
        system_name: effSys,
        discovery_status: "discovered",
        supports_obd2_0902: Boolean(existing.supports_obd2_0902 || obd0902),
        supports_uds: !["kwp2000_iso14230", "j1850"].includes(protoName) ? supportsUds : false,
        nrcs,
      };
    };

    try {
      if (mode === "kwp2000_legacy") {
        for (const sc of [effBpCmd, "ATH1", atstCmd, "ATSW 96"]) {
          await runCmd(sc, { module_code: "DISCOVERY", tx_id: "10", rx_id: "" });
        }
        for (const addr of _KWP2000_TARGET_ADDRS) {
          const ctx = { module_code: `ECU_${addr}`, tx_id: addr, rx_id: addr };
          await runCmd(`ATIIA ${addr}`, ctx);
          if (effBp === "ATSP4" || effBp === "ATSP5") {
            await runCmd(`ATSH 81${addr}F1`, ctx);
          }
          if (effBp === "ATSP5") {
            await runCmd("ATFI", ctx);
          }
          const { parsed: pId } = await runCmd("1A80", ctx);
          const { parsed: pVin } = await runCmd("1A90", ctx);
          const allFrames = [...pId.frames, ...pVin.frames];
          if (!allFrames.length) continue;

          const respRx = (allFrames.find((f) => f.rx_id && f.rx_id !== "DEFAULT") || {}).rx_id || addr;
          const vin = _decodeVinFromFrames(pVin);
          const partNum = _decodeKwpIdent(pId, "80");
          upsertFound({
            txId: addr,
            rxId: respRx,
            frames: allFrames,
            protoName: "kwp2000_iso14230",
            vin,
            partNum,
            sysName: partNum,
          });
        }
        if (!Object.keys(ecusByKey).length) {
          for (const sc of ["ATSP3", "ATH1", atstCmd, "ATSH 686AF1", "ATAR"]) {
            await runCmd(sc, { module_code: "DISCOVERY", tx_id: "686AF1", rx_id: "" });
          }
          const { parsed: p0100 } = await runCmd("0100", { module_code: "DISCOVERY", tx_id: "686AF1", rx_id: "" });
          const { parsed: p0902 } = await runCmd("0902", { module_code: "DISCOVERY", tx_id: "686AF1", rx_id: "" });
          const isoVin = _decodeVinFromFrames(p0902);
          for (const frame of [...p0100.frames, ...p0902.frames]) {
            const rxId = frame.rx_id;
            if (!rxId || rxId === "DEFAULT") continue;
            upsertFound({
              txId: rxId,
              rxId,
              frames: [frame],
              protoName: "obd2_j1979",
              vin: isoVin,
              obd0902: p0902.frames.some((f) => f.rx_id === rxId && f.payload?.[0] === "49" && f.payload?.[1] === "02"),
              bpOverride: "ATSP3",
            });
          }
        }
      } else if (mode === "j1850_legacy") {
        const funcHdr = effBp === "ATSP1" ? "616AF1" : "686AF1";
        for (const sc of [effBpCmd, "ATH1", "ATAL", atstCmd, `ATSH ${funcHdr}`, "ATAR"]) {
          await runCmd(sc, { module_code: "DISCOVERY", tx_id: funcHdr, rx_id: "" });
        }
        const { parsed: p0100 } = await runCmd("0100", { module_code: "DISCOVERY", tx_id: funcHdr, rx_id: "" });
        const { parsed: p0902 } = await runCmd("0902", { module_code: "DISCOVERY", tx_id: funcHdr, rx_id: "" });
        broadcastVin = _decodeVinFromFrames(p0902);
        for (const frame of [...p0100.frames, ...p0902.frames]) {
          const rxId = frame.rx_id;
          if (!rxId || rxId === "DEFAULT") continue;
          upsertFound({
            txId: funcHdr,
            rxId,
            frames: [frame],
            protoName: "j1850",
            vin: broadcastVin,
            obd0902: p0902.frames.some((f) => f.rx_id === rxId && f.payload?.[0] === "49" && f.payload?.[1] === "02"),
          });
        }
        for (const addr of _J1850_TARGET_ADDRS) {
          const ctx = { module_code: `ECU_${addr}`, tx_id: `6C${addr}F1`, rx_id: addr };
          await runCmd(`ATSH 6C${addr}F1`, ctx);
          const { parsed: pSess } = await runCmd("1001", ctx);
          if (!pSess.frames.length) continue;
          const { parsed: pVin } = await runCmd("22F190", ctx);
          const allFrames = [...pSess.frames, ...pVin.frames];
          const respRx = (allFrames.find((f) => f.rx_id && f.rx_id !== "DEFAULT") || {}).rx_id || addr;
          upsertFound({
            txId: addr,
            rxId: respRx,
            frames: allFrames,
            protoName: "j1850",
            vin: _decodeVinFromFrames(pVin) || broadcastVin,
          });
        }
      } else if (mode === "can_29bit" || mode === "j1939") {
        for (const sc of [effBpCmd, "ATH1", "ATAL", "ATCAF1", atstCmd, "ATCP 18", "ATSH DB33F1", "ATAR"]) {
          await runCmd(sc, { module_code: "DISCOVERY", tx_id: "18DB33F1", rx_id: "" });
        }
        const { parsed: p0902 } = await runCmd("0902", { module_code: "DISCOVERY", tx_id: "18DB33F1", rx_id: "" });
        broadcastVin = _decodeVinFromFrames(p0902);
        const proto29 = mode === "j1939" ? "j1939" : "obd2_j1979";
        for (const frame of p0902.frames) {
          const rxId = frame.rx_id;
          if (!rxId || rxId === "DEFAULT") continue;
          const inferredTx = (rxId.length === 8 && rxId.startsWith("18DAF1")) ? `18DA${rxId.slice(6, 8)}F1` : "18DB33F1";
          upsertFound({
            txId: inferredTx,
            rxId,
            frames: [frame],
            protoName: proto29,
            vin: broadcastVin,
            obd0902: !frame.is_negative,
          });
        }
        if (mode === "j1939") {
          await runCmd("ATCP 18", { module_code: "DISCOVERY", tx_id: "18EAFFFE", rx_id: "" });
          await runCmd("ATSH EAFFFE", { module_code: "DISCOVERY", tx_id: "18EAFFFE", rx_id: "" });
          await runCmd("00FEEC", { module_code: "DISCOVERY", tx_id: "18EAFFFE", rx_id: "" });
        }

        for (const ecuId of _CAN_29BIT_ECU_IDS) {
          const txId = `18DA${ecuId}F1`;
          const ctx = { module_code: `ECU_${txId}`, tx_id: txId, rx_id: "" };
          await runCmd("ATCP 18", ctx);
          await runCmd(`ATSH DA${ecuId}F1`, ctx);
          await runCmd("ATAR", ctx);

          const { parsed: pSess } = await runCmd("1001", ctx);
          let pPart = { frames: [] };
          if (!pSess.frames.length) {
            pPart = (await runCmd("22F187", ctx)).parsed;
            if (!pPart.frames.length) continue;
          }
          const { parsed: pVin } = await runCmd("22F190", ctx);
          if (pSess.frames.length) pPart = (await runCmd("22F187", ctx)).parsed;
          const { parsed: pSys } = await runCmd("22F197", ctx);

          const allFrames = [...pSess.frames, ...pVin.frames, ...pPart.frames, ...pSys.frames];
          const respRx = (allFrames.find((f) => f.rx_id && f.rx_id !== "DEFAULT") || {}).rx_id || `18DAF1${ecuId}`;
          upsertFound({
            txId,
            rxId: respRx,
            frames: allFrames,
            protoName: mode === "j1939" ? "j1939" : "uds_iso14229",
            vin: _decodeVinFromFrames(pVin) || broadcastVin,
            partNum: _decodeAsciiDid(pPart, "F1", "87"),
            sysName: _decodeAsciiDid(pSys, "F1", "97"),
          });
        }
      } else {
        for (const sc of [effBpCmd, "ATH1", "ATAL", "ATCAF1", atstCmd, "ATSH 7DF", "ATAR"]) {
          await runCmd(sc, { module_code: "DISCOVERY", tx_id: "7DF", rx_id: "" });
        }
        const { parsed: p0902 } = await runCmd("0902", { module_code: "DISCOVERY", tx_id: "7DF", rx_id: "" });
        broadcastVin = _decodeVinFromFrames(p0902);
        for (const frame of p0902.frames) {
          const rxId = frame.rx_id;
          if (!rxId || rxId === "DEFAULT") continue;
          const inferredTx = (rxId.length === 3 && rxId.startsWith("7E"))
            ? (parseInt(rxId, 16) - 8).toString(16).toUpperCase().padStart(3, "0")
            : "7DF";
          upsertFound({
            txId: inferredTx,
            rxId,
            frames: [frame],
            protoName: "obd2_j1979",
            vin: broadcastVin,
            obd0902: !frame.is_negative,
          });
        }

        let probeTxIds;
        if (mode === "full_11bit_700_7ff") {
          probeTxIds = [];
          for (let cid = 0x700; cid <= 0x7ff; cid++) {
            if (cid !== 0x7df) probeTxIds.push(cid.toString(16).toUpperCase().padStart(3, "0"));
          }
        } else if (mode === "standard_can_11bit" || mode === "ms_can") {
          probeTxIds = [
            ...Array.from({ length: 8 }, (_, i) => `7E${i.toString(16).toUpperCase()}`),
            ..._STANDARD_CAN_11BIT_EXTRA,
          ];
        } else if (mode === "sw_can") {
          probeTxIds = [..._SW_CAN_11BIT_IDS];
        } else {
          probeTxIds = Array.from({ length: 8 }, (_, i) => `7E${i.toString(16).toUpperCase()}`);
        }

        for (const txId of probeTxIds) {
          const ctx = { module_code: `ECU_${txId}`, tx_id: txId, rx_id: "" };
          await runCmd(`ATSH ${txId}`, ctx);
          await runCmd("ATAR", ctx);

          const { parsed: pSess } = await runCmd("1001", ctx);
          let pVin = { frames: [] };
          let pPart = { frames: [] };
          let pSys = { frames: [] };
          if (mode === "full_11bit_700_7ff") {
            if (!pSess.frames.length) continue;
            pVin = (await runCmd("22F190", ctx)).parsed;
            pPart = (await runCmd("22F187", ctx)).parsed;
            pSys = (await runCmd("22F197", ctx)).parsed;
          } else if (!pSess.frames.length) {
            pPart = (await runCmd("22F187", ctx)).parsed;
            if (!pPart.frames.length) continue;
            pVin = (await runCmd("22F190", ctx)).parsed;
            pSys = (await runCmd("22F197", ctx)).parsed;
          } else {
            pVin = (await runCmd("22F190", ctx)).parsed;
            pPart = (await runCmd("22F187", ctx)).parsed;
            pSys = (await runCmd("22F197", ctx)).parsed;
          }

          const allFrames = [...pSess.frames, ...pVin.frames, ...pPart.frames, ...pSys.frames];
          if (!allFrames.length) continue;

          const defaultRx = (parseInt(txId, 16) + 8).toString(16).toUpperCase().padStart(3, "0");
          const respRx = (allFrames.find((f) => f.rx_id && f.rx_id !== "DEFAULT") || {}).rx_id || defaultRx;
          upsertFound({
            txId,
            rxId: respRx,
            frames: allFrames,
            protoName: "uds_iso14229",
            vin: _decodeVinFromFrames(pVin) || broadcastVin,
            partNum: _decodeAsciiDid(pPart, "F1", "87"),
            sysName: _decodeAsciiDid(pSys, "F1", "97"),
          });
        }
      }
    } finally {
      if (mode === "full_11bit_700_7ff") {
        await runCmd("ATST32", { module_code: "DISCOVERY", tx_id: "7DF", rx_id: "" });
      }
      if (mode === "can_29bit" || mode === "j1939") {
        await runCmd("ATCP 18", { module_code: "ECM", tx_id: "18DB33F1", rx_id: "" });
        await runCmd("ATSH DB33F1", { module_code: "ECM", tx_id: "18DB33F1", rx_id: "" });
        await runCmd("ATAR", { module_code: "ECM", tx_id: "18DB33F1", rx_id: "" });
      } else if (mode === "j1850_legacy") {
        const funcHdr = effBp === "ATSP1" ? "616AF1" : "686AF1";
        await runCmd(`ATSH ${funcHdr}`, { module_code: "ECM", tx_id: funcHdr, rx_id: "" });
        await runCmd("ATAR", { module_code: "ECM", tx_id: funcHdr, rx_id: "" });
      } else if (mode !== "kwp2000_legacy") {
        await runCmd("ATSH 7DF", { module_code: "ECM", tx_id: "7DF", rx_id: "" });
        await runCmd("ATAR", { module_code: "ECM", tx_id: "7DF", rx_id: "" });
      }
    }

    const ecus = Object.values(ecusByKey).sort((a, b) =>
      a.rx_id.localeCompare(b.rx_id) || a.tx_id.localeCompare(b.tx_id)
    );
    const topVin = broadcastVin || (ecus.find((e) => e.vin)?.vin || null);

    return {
      ok: true,
      scan_mode: mode,
      bus_protocol: effBp,
      ecus,
      vin: topVin,
      raw_logs: rawLogs,
    };
  }

  function _parseDidHex(val) {
    if (typeof val === "number" && Number.isInteger(val) && val >= 0 && val <= 0xffff) {
      return val;
    }
    let s = String(val || "").trim().toUpperCase();
    if (s.startsWith("0X")) s = s.slice(2);
    if (s.startsWith("22") && s.length === 6) s = s.slice(2);
    if (!/^[0-9A-F]{1,4}$/.test(s)) return null;
    return parseInt(s, 16);
  }

  async function readEcuIdentSheet(transactFn, moduleDef = null, didList = null, sessionCmd = null, timeoutMs = 400) {
    const effMod = moduleDef ? { ...moduleDef } : {};
    if (sessionCmd !== null && sessionCmd !== undefined) {
      const scClean = String(sessionCmd).trim().toUpperCase();
      if (scClean) effMod.session_cmd = scClean;
      else delete effMod.session_cmd;
    }

    const switchCmds = buildModuleSwitchCmds(Object.keys(effMod).length ? effMod : null);
    const ctx = {
      module_code: effMod.code || "ECM",
      tx_id: effMod.tx_id || "7DF",
      rx_id: effMod.rx_id || "",
    };
    const rawLogs = [];
    const switchLogs = [];

    const runLogged = async (cmd) => {
      const raw = await transactFn(cmd, timeoutMs, ctx);
      const parsed = parseElmFrames(raw);
      rawLogs.push({
        cmd,
        raw,
        frames: parsed.frames.map((f) => ({
          rx_id: f.rx_id,
          payload: f.payload,
          is_negative: f.is_negative,
          nrc: f.nrc,
        })),
        errors: parsed.errors,
      });
      return { raw, parsed };
    };

    for (const sc of switchCmds) {
      const { raw } = await runLogged(sc);
      switchLogs.push({ cmd: sc, raw });
    }

    const targetDids = (didList || Object.keys(ISO14229_IDENT_DIDS))
      .map(_parseDidHex)
      .filter((d) => d !== null)
      .map((d) => d.toString(16).toUpperCase().padStart(4, "0"));

    const dids = [];
    const values = {};
    let supportedCount = 0;
    let unsupportedCount = 0;

    for (const did of targetDids) {
      const hi = did.slice(0, 2);
      const lo = did.slice(2);
      const meta = ISO14229_IDENT_DIDS[did] || { did, label: `DID ${did}`, mode: "hex_or_ascii" };
      const cmd = `22${did}`;
      const { parsed } = await runLogged(cmd);

      const posFrame = parsed.frames.find(
        (f) => !f.is_negative && f.payload.length > 3 && f.payload[0] === "62" && f.payload[1] === hi && f.payload[2] === lo
      );
      if (posFrame) {
        const dataHex = posFrame.payload.slice(3);
        const decodedVal = _decodeIdentDidValue(dataHex, meta.mode || "hex_or_ascii");
        supportedCount++;
        if (decodedVal !== null && decodedVal !== undefined) values[did] = decodedVal;
        dids.push({
          did,
          command: cmd,
          label: meta.label,
          mode: meta.mode || "hex_or_ascii",
          ok: true,
          value: decodedVal,
          raw_hex: dataHex.join(" "),
          byte_length: dataHex.length,
          rx_id: posFrame.rx_id,
          nrc: null,
          error: null,
        });
      } else {
        unsupportedCount++;
        const negFrame = parsed.frames.find((f) => f.is_negative && f.nrc);
        const nrc = negFrame?.nrc || null;
        const errMsg = nrc
          ? `NRC 0x${nrc.nrc}: ${nrc.description}`
          : (parsed.errors.length ? parsed.errors.join(", ") : "Sin respuesta");
        dids.push({
          did,
          command: cmd,
          label: meta.label,
          mode: meta.mode || "hex_or_ascii",
          ok: false,
          value: null,
          raw_hex: "",
          byte_length: 0,
          rx_id: negFrame?.rx_id || null,
          nrc,
          error: errMsg,
        });
      }
    }

    return {
      ok: true,
      module: Object.keys(effMod).length ? effMod : null,
      dids,
      values,
      supported_count: supportedCount,
      unsupported_count: unsupportedCount,
      switch_logs: switchLogs,
      raw_logs: rawLogs,
    };
  }

  async function sweepUdsDids(
    transactFn,
    moduleDef = null,
    startDidOrOpts = "F180",
    endDid = "F19F",
    delayMs = 40,
    maxCount = 256,
    sessionCmd = null,
    timeoutMs = 400
  ) {
    let startDid = startDidOrOpts;
    let effEndDid = endDid;
    let effDelayMs = delayMs;
    let effMaxCount = maxCount;
    let effSessionCmd = sessionCmd;
    let effTimeoutMs = timeoutMs;
    if (startDidOrOpts && typeof startDidOrOpts === "object") {
      startDid = startDidOrOpts.start_did ?? startDidOrOpts.startDid ?? "F180";
      effEndDid = startDidOrOpts.end_did ?? startDidOrOpts.endDid ?? "F19F";
      effDelayMs = startDidOrOpts.delay_ms ?? startDidOrOpts.delayMs ?? 40;
      effMaxCount = startDidOrOpts.max_count ?? startDidOrOpts.maxCount ?? 256;
      effSessionCmd = startDidOrOpts.session_cmd ?? startDidOrOpts.sessionCmd ?? null;
      effTimeoutMs = startDidOrOpts.timeout_ms ?? startDidOrOpts.timeoutMs ?? 400;
    }

    const startInt = _parseDidHex(startDid);
    const endInt = _parseDidHex(effEndDid);
    if (startInt === null || endInt === null) {
      return {
        ok: false,
        error: "Rango de DID inválido: use hexadecimal de 4 dígitos (0000..FFFF).",
        hits: [],
        nrc_responses: [],
      };
    }
    if (startInt < 0 || endInt > 0xffff || startInt > endInt) {
      return {
        ok: false,
        error: `Rango inválido: ${startInt.toString(16).toUpperCase().padStart(4, "0")}..${endInt.toString(16).toUpperCase().padStart(4, "0")} (debe cumplir 0000 <= start <= end <= FFFF).`,
        hits: [],
        nrc_responses: [],
      };
    }

    const reqMax = parseInt(effMaxCount ?? 256, 10);
    if (Number.isNaN(reqMax) || reqMax <= 0) {
      return { ok: false, error: "max_count debe ser mayor que 0.", hits: [], nrc_responses: [] };
    }
    const cappedMax = Math.min(256, reqMax);
    const cleanDelayMs = Math.max(0, Number(effDelayMs ?? 40));

    const totalRequested = endInt - startInt + 1;
    const truncated = totalRequested > cappedMax;
    const cappedEndInt = Math.min(endInt, startInt + cappedMax - 1);

    const effMod = moduleDef ? { ...moduleDef } : {};
    if (effSessionCmd !== null && effSessionCmd !== undefined) {
      const scClean = String(effSessionCmd).trim().toUpperCase();
      if (scClean) effMod.session_cmd = scClean;
      else delete effMod.session_cmd;
    }

    const switchCmds = buildModuleSwitchCmds(Object.keys(effMod).length ? effMod : null);
    const ctx = {
      module_code: effMod.code || "ECM",
      tx_id: effMod.tx_id || "7DF",
      rx_id: effMod.rx_id || "",
    };
    const rawLogs = [];
    const switchLogs = [];

    const runLogged = async (cmd) => {
      const raw = await transactFn(cmd, effTimeoutMs, ctx);
      const parsed = parseElmFrames(raw);
      rawLogs.push({
        cmd,
        raw,
        frames: parsed.frames.map((f) => ({
          rx_id: f.rx_id,
          payload: f.payload,
          is_negative: f.is_negative,
          nrc: f.nrc,
        })),
        errors: parsed.errors,
      });
      return { raw, parsed };
    };

    for (const sc of switchCmds) {
      const { raw } = await runLogged(sc);
      switchLogs.push({ cmd: sc, raw });
    }

    const hits = [];
    const nrcResponses = [];
    const nrcCounts = {};
    let noDataCount = 0;

    for (let didInt = startInt; didInt <= cappedEndInt; didInt++) {
      if (didInt > startInt && cleanDelayMs > 0) {
        await new Promise((r) => setTimeout(r, cleanDelayMs));
      }
      const did = didInt.toString(16).toUpperCase().padStart(4, "0");
      const hi = did.slice(0, 2);
      const lo = did.slice(2);
      const cmd = `22${did}`;
      const { parsed } = await runLogged(cmd);

      const posFrame = parsed.frames.find(
        (f) => !f.is_negative && f.payload.length > 3 && f.payload[0] === "62" && f.payload[1] === hi && f.payload[2] === lo
      );
      if (posFrame) {
        const dataHex = posFrame.payload.slice(3);
        const meta = ISO14229_IDENT_DIDS[did];
        hits.push({
          did,
          command: cmd,
          rx_id: posFrame.rx_id,
          payload_hex: dataHex.join(" "),
          byte_length: dataHex.length,
          ascii_preview: _formatAsciiPreview(dataHex),
          known_label: meta ? meta.label : null,
        });
        continue;
      }

      const negFrame = parsed.frames.find((f) => f.is_negative && f.nrc);
      if (negFrame) {
        const nrcObj = negFrame.nrc;
        nrcCounts[nrcObj.nrc] = (nrcCounts[nrcObj.nrc] || 0) + 1;
        nrcResponses.push({
          did,
          command: cmd,
          rx_id: negFrame.rx_id,
          nrc: nrcObj.nrc,
          description: nrcObj.description,
        });
      } else {
        noDataCount++;
      }
    }

    return {
      ok: true,
      start_did: startInt.toString(16).toUpperCase().padStart(4, "0"),
      end_did: cappedEndInt.toString(16).toUpperCase().padStart(4, "0"),
      requested_end_did: endInt.toString(16).toUpperCase().padStart(4, "0"),
      truncated,
      max_count: cappedMax,
      delay_ms: cleanDelayMs,
      scanned_count: cappedEndInt - startInt + 1,
      hits,
      hit_count: hits.length,
      nrc_responses: nrcResponses,
      nrc_count: nrcResponses.length,
      nrc_counts: nrcCounts,
      no_data_count: noDataCount,
      switch_logs: switchLogs,
      raw_logs: rawLogs,
    };
  }

  const GASOLINE_FUEL_CODES = new Set([1, 2, 3, 5, 6, 7, 9, 10, 11, 12, 13, 14, 17, 18, 19, 20, 21, 22, 23]);

  function _parseFuelTypeCode(val) {
    if (val === null || val === undefined || typeof val === "boolean") return null;
    if (typeof val === "number") return Number.isFinite(val) ? val : null;
    const s = String(val).trim();
    if (!s) return null;
    if (/^0x/i.test(s)) {
      const n = parseInt(s, 16);
      return Number.isNaN(n) ? null : n;
    }
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    if (/^[0-9A-Fa-f]{1,2}$/.test(s)) return parseInt(s, 16);
    return null;
  }

  function _matchVinPattern(cleanVin, rawPattern) {
    if (!cleanVin || !rawPattern) return null;
    const tokens = Array.isArray(rawPattern) ? rawPattern : String(rawPattern).split(/[,;\s]+/);
    let bestPat = null;
    for (const tok of tokens) {
      const pat = String(tok || "").trim().toUpperCase();
      if (!pat) continue;
      let matched = false;
      if (pat.includes("*") || pat.includes("?")) {
        const regexSrc = "^" + Array.from(pat).map((ch) => (ch === "*" ? ".*" : ch === "?" ? "." : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("");
        matched = new RegExp(regexSrc).test(cleanVin);
      } else {
        matched = cleanVin.startsWith(pat);
      }
      if (matched && (!bestPat || pat.length > bestPat.length)) {
        bestPat = pat;
      }
    }
    return bestPat;
  }

  const WMI_EXACT = {
    "1FA": "Ford", "1FB": "Ford", "1FC": "Ford", "1FD": "Ford", "1FM": "Ford", "1FT": "Ford", "1F1": "Ford", "1F6": "Ford", "3FA": "Ford",
    "1G1": "Chevrolet", "1GC": "Chevrolet", "1GT": "GMC",
    "1HG": "Honda", "2HG": "Honda", "5J6": "Honda", "JHM": "Honda",
    "1N4": "Nissan", "1N6": "Nissan", "3N1": "Nissan", "JN1": "Nissan", "JN8": "Nissan",
    "5NP": "Hyundai", "KM8": "Hyundai", "KMH": "Hyundai",
    "KNA": "Kia", "KND": "Kia", "5XX": "Kia",
    "KPA": "SsangYong", "KPT": "SsangYong",
    "9BW": "Volkswagen", "WVW": "Volkswagen", "WV1": "Volkswagen", "WV2": "Volkswagen", "3VW": "Volkswagen",
    "WAU": "Audi", "WBA": "BMW", "WBS": "BMW", "WBY": "BMW",
    "WDB": "Mercedes-Benz", "WDD": "Mercedes-Benz", "WDC": "Mercedes-Benz",
    "8AD": "Peugeot", "VF3": "Peugeot", "8AE": "Peugeot",
    "VF1": "Renault", "93Y": "Renault", "VF7": "Citroen",
    "ZFA": "Fiat", "9BD": "Fiat", "9BG": "Chevrolet", "8AG": "Chevrolet",
    "YV1": "Volvo", "JF1": "Subaru", "JF2": "Subaru", "JM1": "Mazda", "JM3": "Mazda",
    "5YJ": "Tesla", "7SA": "Tesla",
  };
  const WMI_PREFIX2 = {
    JT: "Toyota", "2T": "Toyota", "4T": "Toyota", "5T": "Toyota", "8A": "Toyota",
    "9B": "Volkswagen",
  };

  function lookupWmiOffline(vin) {
    const cleaned = String(vin || "").trim().toUpperCase();
    if (cleaned.length < 3) return null;
    const wmi = cleaned.slice(0, 3);
    const make = WMI_EXACT[wmi] || WMI_PREFIX2[wmi.slice(0, 2)] || null;
    if (!make) return null;
    return { wmi, make };
  }

  function matchVehicleProfile(profiles, optsOrVin = {}, fuelTypeCodeArg = null, ignitionTypeArg = null, supportedPidsArg = null) {
    const opts = (optsOrVin && typeof optsOrVin === "object" && !Array.isArray(optsOrVin))
      ? optsOrVin
      : {
          vin: optsOrVin,
          fuelTypeCode: fuelTypeCodeArg,
          ignitionType: ignitionTypeArg,
          supportedPids: supportedPidsArg,
        };
    const vin = opts.vin ?? null;
    const fuelTypeCode = opts.fuel_type_code ?? opts.fuelTypeCode ?? null;
    const ignitionType = opts.ignition_type ?? opts.ignitionType ?? null;

    const profileMap = {};
    if (Array.isArray(profiles)) {
      for (const p of profiles) {
        if (p && typeof p === "object" && p.slug) profileMap[String(p.slug)] = p;
      }
    } else if (profiles && typeof profiles === "object") {
      for (const [k, v] of Object.entries(profiles)) {
        if (v && typeof v === "object") {
          profileMap[String(k)] = v.slug ? v : { ...v, slug: String(k) };
        }
      }
    }

    const pickTarget = (preferredSlug, fallbackFuel = null) => {
      if (profileMap[preferredSlug]) return [preferredSlug, profileMap[preferredSlug]];
      if (fallbackFuel) {
        for (const [s, p] of Object.entries(profileMap)) {
          if (String(p.fuel_type || "").toLowerCase() === fallbackFuel) return [s, p];
        }
      }
      if (profileMap["generic_obd2"]) return ["generic_obd2", profileMap["generic_obd2"]];
      const firstSlug = Object.keys(profileMap)[0] || preferredSlug;
      return [firstSlug, profileMap[firstSlug] || null];
    };

    const cleanVin = String(vin || "").trim().toUpperCase();
    if (cleanVin) {
      const candidates = [];
      for (const [slug, prof] of Object.entries(profileMap)) {
        const pat = _matchVinPattern(cleanVin, prof.vin_pattern);
        if (pat) {
          const isSpecific = slug.startsWith("generic_") ? 0 : 1;
          candidates.push({ isSpecific, patLen: pat.length, slug, prof, pat });
        }
      }
      if (candidates.length) {
        candidates.sort((a, b) => (b.isSpecific - a.isSpecific) || (b.patLen - a.patLen) || a.slug.localeCompare(b.slug));
        const best = candidates[0];
        return {
          slug: best.slug,
          vehicle: best.prof,
          confidence: "vin_pattern",
          reason: `VIN '${cleanVin}' coincide con patrón '${best.pat}'`,
          matched_pattern: best.pat,
        };
      }
    }

    const ftCode = _parseFuelTypeCode(fuelTypeCode);
    if (ftCode !== null) {
      if (ftCode === 4) {
        const [slug, prof] = pickTarget("generic_diesel", "diesel");
        return { slug, vehicle: prof, confidence: "fuel_type", reason: `PID 0151=${ftCode} (Diésel)`, matched_pattern: null };
      }
      if (GASOLINE_FUEL_CODES.has(ftCode)) {
        const [slug, prof] = pickTarget("generic_gasoline", "gasoline");
        return { slug, vehicle: prof, confidence: "fuel_type", reason: `PID 0151=${ftCode} (Gasolina/Spark)`, matched_pattern: null };
      }
    }

    const ign = String(ignitionType || "").trim().toLowerCase();
    if (["compression", "diesel", "ci"].includes(ign)) {
      const [slug, prof] = pickTarget("generic_diesel", "diesel");
      return { slug, vehicle: prof, confidence: "ignition_type", reason: "PID 0101 encendido por compresión (Diésel)", matched_pattern: null };
    }
    if (["spark", "gasoline", "si"].includes(ign)) {
      const [slug, prof] = pickTarget("generic_gasoline", "gasoline");
      return { slug, vehicle: prof, confidence: "ignition_type", reason: "PID 0101 encendido por chispa (Gasolina)", matched_pattern: null };
    }

    const [slug, prof] = pickTarget("generic_obd2");
    return {
      slug,
      vehicle: prof,
      confidence: "fallback",
      reason: "Sin coincidencia de VIN, combustible o encendido; usando perfil universal OBD-II",
      matched_pattern: null,
    };
  }

  const _VIN_ISO3779_RE = /^[A-HJ-NPR-Z0-9]{17}$/;

  function normalizeAndValidateVin(rawVin) {
    if (rawVin === null || rawVin === undefined) return null;
    const cleaned = String(rawVin).replace(/[\x00-\x20]/g, "").toUpperCase();
    if (!cleaned) return null;
    return _VIN_ISO3779_RE.test(cleaned) ? cleaned : null;
  }

  function classifyBusStatus(rawResponse, hasNrc = false) {
    if (hasNrc) return "nrc";
    const text = String(rawResponse ?? "").trim();
    if (!text) return "empty";
    if (/BUS INIT|UNABLE TO CONNECT|CAN ERROR/i.test(text)) return "bus_error";
    if (/NO DATA/i.test(text)) return "no_data";
    if (/^\s*\?\s*$|STOPPED|BUFFER FULL|\bERROR\b/i.test(text)) return "elm_error";
    const parsed = typeof parseElmFrames === "function" ? parseElmFrames(text) : null;
    if (parsed && Array.isArray(parsed.negative_responses) && parsed.negative_responses.length > 0) {
      return "nrc";
    }
    return "ok";
  }

  const CONNECTION_MODES = Object.freeze({
    DISCONNECTED: "disconnected",
    OBD2_FULL: "obd2_full",
    CAN_DIRECT: "can_direct",
    CAN_LISTEN_ONLY: "can_listen_only",
  });

  /**
   * Resolve the unified application connection mode from transport metadata.
   */
  function resolveConnectionMode({ transportType = "disconnected", dialect = null, listenOnly = false, monitoring = false } = {}) {
    const tType = String(transportType || "disconnected").trim().toLowerCase();
    if (!tType || tType === "disconnected") return CONNECTION_MODES.DISCONNECTED;
    const d = String(dialect || "").trim().toLowerCase();
    if (d === "slcan" || tType === "slcan") {
      return listenOnly ? CONNECTION_MODES.CAN_LISTEN_ONLY : CONNECTION_MODES.CAN_DIRECT;
    }
    if (monitoring && listenOnly) {
      return CONNECTION_MODES.CAN_LISTEN_ONLY;
    }
    return CONNECTION_MODES.OBD2_FULL;
  }

  /**
   * Define which UI tabs and controls are active for a given connection mode.
   * Clean separation: OBD2-only surfaces are hidden in direct/listen-only CAN modes.
   */
  function getUiSurfacePolicy(connectionMode = CONNECTION_MODES.DISCONNECTED) {
    const isCan = connectionMode === CONNECTION_MODES.CAN_DIRECT || connectionMode === CONNECTION_MODES.CAN_LISTEN_ONLY;
    const isListenOnly = connectionMode === CONNECTION_MODES.CAN_LISTEN_ONLY;
    if (isCan) {
      return {
        mode: connectionMode,
        isCanMode: true,
        isListenOnly,
        allowPolling: false,
        showVehicleInfoBar: false,
        showBatteryBadge: false,
        showPollBadge: false,
        showCanBanner: true,
        visibleTabs: ["sessions", "terminal"],
        defaultTab: "sessions",
        defaultSubTab: { sessions: "rawbus" },
        terminalMode: isListenOnly ? "slcan_listen" : "slcan",
        badgeLabel: isListenOnly ? "CAN Pasivo" : "CAN Directo",
      };
    }
    return {
      mode: connectionMode || CONNECTION_MODES.DISCONNECTED,
      isCanMode: false,
      isListenOnly: false,
      allowPolling: connectionMode === CONNECTION_MODES.OBD2_FULL,
      showVehicleInfoBar: connectionMode === CONNECTION_MODES.OBD2_FULL,
      showBatteryBadge: true,
      showPollBadge: true,
      showCanBanner: false,
      visibleTabs: ["monitor", "diagnostics", "terminal", "sessions", "explore"],
      defaultTab: "monitor",
      defaultSubTab: { sessions: "recordings" },
      terminalMode: "obd2",
      badgeLabel: "OBD2",
    };
  }

  global.OBDCore = {
    CONNECTION_MODES,
    resolveConnectionMode,
    getUiSurfacePolicy,
    CATEGORIES,
    SENSOR_CATALOG,
    CATALOG_BY_ID: Object.fromEntries(SENSOR_CATALOG.map((s) => [s.id, s])),
    VEHICLE_PROFILES,
    DTC_DESCRIPTIONS,
    NRC_DESCRIPTIONS,
    BUS_PROTOCOLS,
    SLCAN_BAUD_CMDS,
    normalizeBusProtocol,
    formatBusProtocolCmd,
    parseSlcanFrame,
    encodeSlcanFrame,
    parseElmMonitorLine,
    parseDbc,
    reprocessRawEntries,
    ISO14229_IDENT_DIDS,
    resolveDpfConfig,
    DpfRegenMonitor,
    describeDtc,
    describeNrc,
    decodeDtcPair,
    extractDataBytes,
    responseMatchesCommandEcho,
    parseBitmaskPids,
    parseMode09Ascii,
    parseElmFrames,
    extractResponsePayload,
    buildModuleSwitchCmds,
    discoverEcus,
    readEcuIdentSheet,
    sweepUdsDids,
    decodeSignal,
    decodeUdsDtcs,
    decodeUdsSnapshot,
    decodeUdsExtendedData,
    decodeImReadiness,
    parseAtrvVoltage,
    decodeMode06Results,
    decodeMode09Cvn,
    decodeMode09Ipt,
    lookupWmiOffline,
    matchVehicleProfile,
    normalizeAndValidateVin,
    classifyBusStatus,
    setTraceHook,
    ProfileStore,
  };
})(window);
