"""
Catálogo completo de PIDs SAE J1979 / OBD-II y decodificadores
para vehículos CAN 11/29-bit, KWP2000 e ISO 9141 estándar.
"""

def u8(b):
    return int(b, 16)

def u16(b1, b2):
    return (int(b1, 16) << 8) + int(b2, 16)

def s16(b1, b2):
    val = u16(b1, b2)
    return val - 65536 if val >= 32768 else val

def parse_bitmask_pids(base_pid, data_bytes):
    """Decodifica respuestas 0100, 0120, 0140, 0160, 0180 en lista de PIDs hex soportados."""
    supported = []
    if len(data_bytes) < 4:
        return supported
    for byte_idx in range(4):
        val = int(data_bytes[byte_idx], 16)
        for bit in range(8):
            if val & (1 << (7 - bit)):
                pid_num = base_pid + (byte_idx * 8) + bit + 1
                supported.append(f"01{pid_num:02X}")
    return supported

def decode_dtc_pair(b1_hex, b2_hex):
    b1 = int(b1_hex, 16)
    b2 = int(b2_hex, 16)
    if b1 == 0 and b2 == 0:
        return None
    prefix = ["P", "C", "B", "U"][(b1 & 0xC0) >> 6]
    d1 = (b1 & 0x30) >> 4
    d2 = b1 & 0x0F
    return f"{prefix}{d1}{d2:X}{b2:02X}"

# Diccionario de descripciones técnicas para DTCs comunes OBD-II
DTC_DESCRIPTIONS = {
    "P00AF": "Actuador de Control de Presión de Turbo 'A' - Rendimiento del Módulo / Trabado",
    "P0299": "Turbo / Supercargador - Presión de Sobrealimentación Baja (Underboost)",
    "P0234": "Turbo / Supercargador - Condición de Sobrepresión (Overboost)",
    "P0100": "Circuito de Sensor de Flujo de Masa de Aire (MAF) - Falla",
    "P0101": "Sensor MAF - Problema de Rango / Rendimiento",
    "P0102": "Sensor MAF - Señal de Entrada Baja (¿Desconectado o cableado?)",
    "P0103": "Sensor MAF - Señal de Entrada Alta",
    "P0105": "Circuito de Sensor de Presión Absoluta del Múltiple (MAP)",
    "P0106": "Sensor MAP / Barométrico - Rango / Rendimiento",
    "P0107": "Sensor MAP - Señal Baja",
    "P0108": "Sensor MAP - Señal Alta",
    "P0110": "Sensor de Temperatura de Aire de Admisión (IAT) - Falla de Circuito",
    "P0112": "Sensor IAT - Señal Baja",
    "P0113": "Sensor IAT - Señal Alta (¿Desconectado tras rearmado?)",
    "P0115": "Sensor de Temperatura de Refrigerante (ECT) - Falla de Circuito",
    "P0116": "Sensor ECT - Rango / Rendimiento",
    "P0117": "Sensor ECT - Señal Baja (Temperatura muy alta o corto)",
    "P0118": "Sensor ECT - Señal Alta (¿Sensor desconectado o circuito abierto?)",
    "P0128": "Termostato de Refrigerante - Temperatura por debajo del umbral de regulación",
    "P0217": "Condición de Sobretemperatura del Motor",
    "P0400": "Flujo de Recirculación de Gases de Escape (EGR) - Falla",
    "P0401": "EGR - Flujo Insuficiente Detectado (¿Obstrucción por carbonilla?)",
    "P0402": "EGR - Flujo Excesivo Detectado (¿Válvula EGR quedó abierta?)",
    "P0403": "Circuito de Control de Válvula EGR - Falla Eléctrica",
    "P0404": "EGR - Rango / Rendimiento del Circuito de Control",
    "P0405": "Sensor de Posición de EGR 'A' - Señal Baja",
    "P0406": "Sensor de Posición de EGR 'A' - Señal Alta",
    "P2002": "Eficiencia de Filtro de Partículas Diésel (DPF) por debajo del umbral",
    "P2452": "Sensor de Presión Diferencial DPF - Falla de Circuito",
    "P2453": "Sensor de Presión Diferencial DPF - Rango / Rendimiento",
    "P2463": "Filtro de Partículas Diésel (DPF) - Restricción / Acumulación de Hollín",
    "P2263": "Sistema de Sobrealimentación de Turbo - Rendimiento",
    "P0087": "Presión en Riel de Combustible (Common Rail) Demasiado Baja",
    "P0088": "Presión en Riel de Combustible Demasiado Alta",
    "P0562": "Voltaje del Sistema Bajo",
    "P0563": "Voltaje del Sistema Alto",
    "U0100": "Pérdida de Comunicación con ECM/PCM",
}

def describe_dtc(code):
    if code in DTC_DESCRIPTIONS:
        return DTC_DESCRIPTIONS[code]
    prefix = code[0]
    if prefix == "P":
        return "Código de Tren Motriz (Powertrain) específico o estándar OBD-II"
    if prefix == "C":
        return "Código de Chasis (ABS / ESP / Tracción)"
    if prefix == "B":
        return "Código de Carrocería (BCM / SRS Airbag / Confort)"
    if prefix == "U":
        return "Código de Red / Comunicación CAN Bus"
    return "Código de falla OBD-II"


# Decodificadores individuales para cada PID
def dec_load(d): return round(u8(d[0]) * 100.0 / 255.0, 1)
def dec_temp_offset40(d): return u8(d[0]) - 40
def dec_u8(d): return u8(d[0])
def dec_rpm(d): return round(u16(d[0], d[1]) / 4.0)
def dec_maf(d): return round(u16(d[0], d[1]) / 100.0, 2)
def dec_throttle(d): return round(u8(d[0]) * 100.0 / 255.0, 1)
def dec_runtime(d): return u16(d[0], d[1])
def dec_dist(d): return u16(d[0], d[1])
def dec_rail_gauge(d): return round((u16(d[0], d[1]) * 10.0) / 100.0, 1)  # bar
def dec_rail_abs(d): return round((u16(d[0], d[1]) * 10.0) / 100.0, 1)  # bar
def dec_egr_error(d): return round((u8(d[0]) - 128) * 100.0 / 128.0, 1)
def dec_voltage(d): return round(u16(d[0], d[1]) / 1000.0, 2)
def dec_fuel_rate(d): return round(u16(d[0], d[1]) * 0.05, 2)
def dec_timing(d): return round(u8(d[0]) / 2.0 - 64.0, 1)
def dec_torque_pct(d): return u8(d[0]) - 125
def dec_ref_torque(d): return u16(d[0], d[1])
def dec_egt_16b(d): return round(u16(d[0], d[1]) * 0.1 - 40.0, 1)

def dec_boost_cmd(d):
    # PID 0170: Byte A = support bits, B..C = Cmd Boost A (* 0.03125 kPa)
    if len(d) >= 3:
        return round(u16(d[1], d[2]) * 0.03125, 1)
    return None

def dec_boost_act(d):
    # PID 0170: Byte A = support, B..C = Cmd, D..E = Act Boost A (* 0.03125 kPa)
    if len(d) >= 5:
        return round(u16(d[3], d[4]) * 0.03125, 1)
    return None

def dec_vgt_pos(d):
    # PID 0171: Byte A = support bits (bit 0 = Cmd A, bit 1 = Act A), B = Cmd A, C = Act A
    if len(d) >= 2 and (u8(d[0]) & 0x01):
        return round((u8(d[1]) * 100.0) / 255.0, 1)
    return None

def dec_vgt_act(d):
    # PID 0171: Byte A bit 1 = Actual VGT A Position supported -> C * 100 / 255
    if len(d) >= 3 and (u8(d[0]) & 0x02):
        return round((u8(d[2]) * 100.0) / 255.0, 1)
    return None

def _s16(a, b):
    val = u16(a, b)
    return val - 0x10000 if (val & 0x8000) else val

def dec_dpf_deltap(d):
    # PID 017A: Byte A bit 0 = Delta-P supported, B..C = signed s16 * 0.01 kPa
    if len(d) >= 3 and (u8(d[0]) & 0x01):
        return round(_s16(d[1], d[2]) * 0.01, 2)
    return None

def dec_dpf_inlet_p(d):
    # PID 017A: Byte A bit 1 = Inlet Pressure supported, D..E = u16 * 0.01 kPa
    if len(d) >= 5 and (u8(d[0]) & 0x02):
        return round(u16(d[3], d[4]) * 0.01, 2)
    return None

def dec_dpf_outlet_p(d):
    # PID 017A: Byte A bit 2 = Outlet Pressure supported, F..G = u16 * 0.01 kPa
    if len(d) >= 7 and (u8(d[0]) & 0x04):
        return round(u16(d[5], d[6]) * 0.01, 2)
    return None

def dec_dpf_temp_in(d):
    # PID 017C: Byte A = support, B..C = Temp In (* 0.1 - 40)
    if len(d) >= 3:
        return round(u16(d[1], d[2]) * 0.1 - 40.0, 1)
    return None

def dec_dpf_temp_out(d):
    # PID 017C: D..E = Temp Out (* 0.1 - 40)
    if len(d) >= 5:
        return round(u16(d[3], d[4]) * 0.1 - 40.0, 1)
    return None

def dec_o2_8c_s1(d):
    # PID 018C: Sensor O2 banda ancha lambda1 = J..K / 8192 (0xFFFF = saturado/no disponible)
    if len(d) >= 11:
        val = u16(d[9], d[10])
        if val == 0xFFFF:
            return None
        return round(val / 8192.0, 3)
    return None

def dec_o2_8c_s2(d):
    # PID 018C: Sensor O2 banda ancha lambda2 = L..M / 8192 (0xFFFF = saturado/no disponible)
    if len(d) >= 13:
        val = u16(d[11], d[12])
        if val == 0xFFFF:
            return None
        return round(val / 8192.0, 3)
    return None

dec_dpf_soot = dec_o2_8c_s1

def dec_coolant_67(d):
    # PID 0167: Byte A = support mask, Byte B = Temp 1 (offset 40)
    if len(d) >= 2:
        return u8(d[1]) - 40
    return None

def dec_iat_68(d):
    # PID 0168: Byte A = support mask, Byte B = Temp 1 (offset 40)
    if len(d) >= 2:
        return u8(d[1]) - 40
    return None

def _dec_temp_supported(d):
    if len(d) < 2:
        return None
    support = u8(d[0])
    if (support & 0x7F) == 0:
        return None
    candidates = []
    for i in range(4):
        if (support & (1 << i)) and (1 + i) < len(d):
            candidates.append((u8(d[1 + i]), 1))
    for i in range(3):
        if (support & (1 << (4 + i))) and (1 + i) < len(d):
            candidates.append((u8(d[1 + i]), 4))
    for raw_v, scale in candidates:
        if raw_v != 0 and raw_v != 255:
            return raw_v * scale - 40
    for raw_v, scale in candidates:
        if raw_v != 255:
            return raw_v * scale - 40
    return None

def dec_egr_temp_6b(d):
    # PID 016B: Byte A = support mask, Byte B..E = sensors (offset 40)
    return _dec_temp_supported(d)

def dec_cac_temp_77(d):
    # PID 0177: Charge Air Cooler Temp (Intercooler)
    return _dec_temp_supported(d)

def dec_turbo_temp_75(d):
    # PID 0175: Turbocharger Temperature
    return _dec_temp_supported(d)

def dec_egt_78(d):
    # PID 0178: Byte A bit 0 = EGT Bank 1 Sensor 1 (B..C * 0.1 - 40)
    if len(d) >= 3 and (u8(d[0]) & 0x01):
        return round(u16(d[1], d[2]) * 0.1 - 40.0, 1)
    return None

def dec_egt_78_s2(d):
    # PID 0178: Byte A bit 1 = EGT Bank 1 Sensor 2 (D..E * 0.1 - 40)
    if len(d) >= 5 and (u8(d[0]) & 0x02):
        return round(u16(d[3], d[4]) * 0.1 - 40.0, 1)
    return None

def dec_egt_78_s3(d):
    # PID 0178: Byte A bit 2 = EGT Bank 1 Sensor 3 (F..G * 0.1 - 40)
    if len(d) >= 7 and (u8(d[0]) & 0x04):
        return round(u16(d[5], d[6]) * 0.1 - 40.0, 1)
    return None

def _dec_supported_pct(d, bit_mask, idx):
    if len(d) > idx and (u8(d[0]) & bit_mask):
        return round((u8(d[idx]) * 100.0) / 255.0, 1)
    return None

def dec_egr_69_cmd_a(d):
    return _dec_supported_pct(d, 0x01, 1)

def dec_egr_69_act_a(d):
    return _dec_supported_pct(d, 0x02, 2)

def dec_egr_69_cmd_b(d):
    return _dec_supported_pct(d, 0x08, 4)

def dec_egr_69_act_b(d):
    return _dec_supported_pct(d, 0x10, 5)

def _dec_supported_rail_bar(d, bit_mask, hi_idx):
    if len(d) > (hi_idx + 1) and (u8(d[0]) & bit_mask):
        return round(u16(d[hi_idx], d[hi_idx + 1]) * 0.1, 1)
    return None

def dec_rail_6d_cmd(d):
    return _dec_supported_rail_bar(d, 0x01, 1)

def dec_rail_6d_act(d):
    return _dec_supported_rail_bar(d, 0x02, 3)

def dec_turbo_inlet_6f(d):
    # PID 016F: Byte A bit 0 = Sensor A (Byte B kPa), bit 1 = Sensor B (Byte C kPa)
    if len(d) >= 2 and (u8(d[0]) & 0x01):
        return u8(d[1])
    if len(d) >= 3 and (u8(d[0]) & 0x02):
        return u8(d[2])
    return None

def dec_dpf_aftertreatment_status(d):
    # PID 018B: Byte A bit 0 = DPF Regen Status supported, Byte B bit 0 = Active
    if len(d) >= 2 and (u8(d[0]) & 0x01):
        return "Regen Activa" if (u8(d[1]) & 0x01) else "Inactivo"
    return None

def dec_dpf_regen_trigger(d):
    # PID 018B: Byte A bit 2 = Normalized trigger (Byte C * 100 / 255 %)
    return _dec_supported_pct(d, 0x04, 2)

def dec_dpf_regen_avgt(d):
    # PID 018B: Byte A bit 5 = Avg time between regens (D..E min)
    if len(d) >= 5 and (u8(d[0]) & 0x20):
        return u16(d[3], d[4])
    return None

def dec_dpf_regen_avgd(d):
    # PID 018B: Byte A bit 6 = Avg distance between regens (F..G km)
    if len(d) >= 7 and (u8(d[0]) & 0x40):
        return u16(d[5], d[6])
    return None

def dec_trim_pct(d):
    # PIDs 0106..0109: (A - 128) * 100 / 128
    return round((u8(d[0]) - 128) * 100.0 / 128.0, 1)

def dec_o2_narrow_v(d):
    # PIDs 0114..011B: A * 0.005 V
    return round(u8(d[0]) * 0.005, 3)

def dec_o2_wide_lambda(d):
    # PIDs 0124..013B: ((A*256)+B) * 2 / 65536
    return round(u16(d[0], d[1]) * 2.0 / 65536.0, 3)

_FUEL_SYS_BITS = (
    (0x01, "Open loop (insufficient engine temp)"),
    (0x02, "Closed loop (O2 sensor feedback)"),
    (0x04, "Open loop (engine load / decel fuel cut)"),
    (0x08, "Open loop (system failure)"),
    (0x10, "Closed loop (O2 feedback fault)"),
)

def _fmt_fuel_sys(val):
    if val == 0:
        return "Off / Inactive"
    parts = [lbl for mask, lbl in _FUEL_SYS_BITS if val & mask]
    return " + ".join(parts) if parts else f"Unknown (0x{val:02X})"

def dec_fuel_system_03(d):
    s1 = _fmt_fuel_sys(u8(d[0]))
    if len(d) >= 2 and u8(d[1]) != 0:
        return f"S1: {s1} | S2: {_fmt_fuel_sys(u8(d[1]))}"
    return s1

_FUEL_TYPE_LABELS = {
    0: "Not available",
    1: "Gasoline",
    2: "Methanol",
    3: "Ethanol",
    4: "Diesel",
    5: "LPG",
    6: "CNG",
    7: "Propane",
    8: "Electric",
    9: "Bifuel running Gasoline",
    10: "Bifuel running Methanol",
    11: "Bifuel running Ethanol",
    12: "Bifuel running LPG",
    13: "Bifuel running CNG",
    14: "Bifuel running Propane",
    15: "Bifuel running Electricity",
    16: "Bifuel running electric and combustion engine",
    17: "Hybrid Gasoline",
    18: "Hybrid Ethanol",
    19: "Hybrid Diesel",
    20: "Hybrid Electric",
    21: "Hybrid Electric and Combustion",
    22: "Hybrid Regenerative",
    23: "Bifuel running Diesel",
}

def dec_fuel_type_51(d):
    val = u8(d[0])
    return _FUEL_TYPE_LABELS.get(val, f"Unknown ({val})")


# Catálogo maestro de sensores disponibles
# Nota: varios sensores virtuales (como 0170_CMD y 0170_ACT) comparten el mismo PID físico OBD ("0170")
# para evitar enviar múltiples peticiones por red por un mismo frame.
SENSOR_CATALOG = [
    # --- CATEGORÍA: TEMPERATURAS Y REFRIGERANTE (CRÍTICO POST-ARMADO) ---
    {
        "id": "0105",
        "pid": "0105",
        "name": "Temp. Refrigerante (ECT)",
        "short": "Refrigerante",
        "unit": "°C",
        "category": "cooling",
        "min": -20,
        "max": 120,
        "warn_high": 96,
        "crit_high": 103,
        "description": "Temperatura principal del líquido refrigerante. Vital para verificar purgado sin burbujas y apertura de termostato (~82-88°C).",
        "decoder": dec_temp_offset40,
        "min_bytes": 1,
    },
    {
        "id": "0167",
        "pid": "0167",
        "name": "Temp. Refrigerante Sensor 2",
        "short": "ECT Auxiliar",
        "unit": "°C",
        "category": "cooling",
        "min": -20,
        "max": 120,
        "warn_high": 96,
        "crit_high": 103,
        "description": "Lectura de sensor de temperatura de refrigerante extendido (PID 67).",
        "decoder": dec_coolant_67,
        "min_bytes": 2,
    },
    {
        "id": "015C",
        "pid": "015C",
        "name": "Temp. Aceite Motor",
        "short": "Aceite",
        "unit": "°C",
        "category": "cooling",
        "min": -20,
        "max": 140,
        "warn_high": 115,
        "crit_high": 125,
        "description": "Temperatura del aceite del motor. Debe subir progresivamente detrás del refrigerante.",
        "decoder": dec_temp_offset40,
        "min_bytes": 1,
    },
    {
        "id": "016B",
        "pid": "016B",
        "name": "Temp. Gases EGR (Enfriador)",
        "short": "Temp EGR",
        "unit": "°C",
        "category": "cooling",
        "min": -20,
        "max": 450,
        "warn_high": 320,
        "crit_high": 400,
        "description": "Temperatura de recirculación EGR. Si el enfriador EGR tiene aire atrapado tras vaciar coolant, puede dispararse.",
        "decoder": dec_egr_temp_6b,
        "min_bytes": 2,
    },
    {
        "id": "010F",
        "pid": "010F",
        "name": "Temp. Aire Admisión (IAT)",
        "short": "Aire Admisión",
        "unit": "°C",
        "category": "cooling",
        "min": -20,
        "max": 100,
        "warn_high": 65,
        "crit_high": 80,
        "description": "Temperatura del aire entrando al motor. Confirma que el sensor IAT quedó conectado y leyendo coherente.",
        "decoder": dec_temp_offset40,
        "min_bytes": 1,
    },
    {
        "id": "0168",
        "pid": "0168",
        "name": "Temp. Aire Admisión Sensor 2",
        "short": "IAT Múltiple",
        "unit": "°C",
        "category": "cooling",
        "min": -20,
        "max": 100,
        "warn_high": 65,
        "crit_high": 80,
        "description": "Sensor secundario de temperatura de aire de admisión (PID 68).",
        "decoder": dec_iat_68,
        "min_bytes": 2,
    },
    {
        "id": "0177",
        "pid": "0177",
        "name": "Temp. Post-Intercooler (CAC)",
        "short": "Intercooler",
        "unit": "°C",
        "category": "cooling",
        "min": -20,
        "max": 120,
        "warn_high": 75,
        "crit_high": 90,
        "description": "Temperatura del aire a la salida del intercooler.",
        "decoder": dec_cac_temp_77,
        "min_bytes": 2,
    },
    {
        "id": "0175",
        "pid": "0175",
        "name": "Temp. Turbocompresor",
        "short": "Temp Turbo",
        "unit": "°C",
        "category": "cooling",
        "min": -20,
        "max": 900,
        "warn_high": 750,
        "crit_high": 850,
        "description": "Temperatura medida en carcasa o zona de turbo.",
        "decoder": dec_turbo_temp_75,
        "min_bytes": 2,
    },
    {
        "id": "0146",
        "pid": "0146",
        "name": "Temp. Aire Ambiente",
        "short": "Ambiente",
        "unit": "°C",
        "category": "cooling",
        "min": -30,
        "max": 60,
        "description": "Temperatura exterior medida por el vehículo (referencia base para motor frío).",
        "decoder": dec_temp_offset40,
        "min_bytes": 1,
    },

    # --- CATEGORÍA: ADMISIÓN, TURBO Y EGR (HERMETICIDAD POST-ARMADO) ---
    {
        "id": "010B",
        "pid": "010B",
        "name": "Presión Múltiple (MAP)",
        "short": "MAP Absoluta",
        "unit": "kPa",
        "category": "intake_boost",
        "min": 20,
        "max": 280,
        "warn_low": 80,
        "description": "Presión absoluta en la admisión. Con motor apagado debe igualar la barométrica (~100 kPa). Clave para detectar fugas o sensor tapado.",
        "decoder": dec_u8,
        "min_bytes": 1,
    },
    {
        "id": "0133",
        "pid": "0133",
        "name": "Presión Barométrica",
        "short": "Baro",
        "unit": "kPa",
        "category": "intake_boost",
        "min": 60,
        "max": 110,
        "description": "Presión atmosférica local de referencia.",
        "decoder": dec_u8,
        "min_bytes": 1,
    },
    {
        "id": "0170_CMD",
        "pid": "0170",
        "name": "Turbo Solicitado (Objetivo ECU)",
        "short": "Turbo Cmd",
        "unit": "kPa",
        "category": "intake_boost",
        "min": 80,
        "max": 280,
        "description": "Presión de sobrealimentación exigida por la computadora.",
        "decoder": dec_boost_cmd,
        "min_bytes": 3,
    },
    {
        "id": "0170_ACT",
        "pid": "0170",
        "name": "Turbo Real (Medido)",
        "short": "Turbo Act",
        "unit": "kPa",
        "category": "intake_boost",
        "min": 80,
        "max": 280,
        "description": "Presión real medida en el sistema de sobrealimentación. Si queda muy por debajo del objetivo, revisar abrazaderas de admisión o MAP.",
        "decoder": dec_boost_act,
        "min_bytes": 5,
    },
    {
        "id": "0171",
        "pid": "0171",
        "name": "Comando Geometría Turbo (VGT)",
        "short": "VGT Cmd",
        "unit": "%",
        "category": "intake_boost",
        "min": 0,
        "max": 100,
        "description": "Posición comandada al actuador electrónico de geometría variable (Byte B).",
        "decoder": dec_vgt_pos,
        "min_bytes": 2,
    },
    {
        "id": "0171_ACT",
        "pid": "0171",
        "name": "Posición Real Turbo (VGT)",
        "short": "VGT Real",
        "unit": "%",
        "category": "intake_boost",
        "min": 0,
        "max": 100,
        "description": "Posición real medida del actuador VGT (Byte C, si el bit de soporte A1 está activo).",
        "decoder": dec_vgt_act,
        "min_bytes": 3,
    },
    {
        "id": "016F",
        "pid": "016F",
        "name": "Presión Entrada Compresor Turbo",
        "short": "Presión In Turbo",
        "unit": "kPa",
        "category": "intake_boost",
        "min": 0,
        "max": 255,
        "description": "Presión absoluta en la entrada del compresor del turbo (PID 016F).",
        "decoder": dec_turbo_inlet_6f,
        "min_bytes": 2,
    },
    {
        "id": "0169_CMD_A",
        "pid": "0169",
        "name": "EGR A Comandada (0169)",
        "short": "EGR A Cmd",
        "unit": "%",
        "category": "intake_boost",
        "min": 0,
        "max": 100,
        "description": "Porcentaje comandado válvula EGR A (PID 0169 Byte B).",
        "decoder": dec_egr_69_cmd_a,
        "min_bytes": 2,
    },
    {
        "id": "0169_ACT_A",
        "pid": "0169",
        "name": "EGR A Real (0169)",
        "short": "EGR A Real",
        "unit": "%",
        "category": "intake_boost",
        "min": 0,
        "max": 100,
        "description": "Posición real medida válvula EGR A (PID 0169 Byte C).",
        "decoder": dec_egr_69_act_a,
        "min_bytes": 3,
    },
    {
        "id": "0169_CMD_B",
        "pid": "0169",
        "name": "EGR B Comandada (0169)",
        "short": "EGR B Cmd",
        "unit": "%",
        "category": "intake_boost",
        "min": 0,
        "max": 100,
        "description": "Porcentaje comandado válvula EGR B (PID 0169 Byte E).",
        "decoder": dec_egr_69_cmd_b,
        "min_bytes": 5,
    },
    {
        "id": "0169_ACT_B",
        "pid": "0169",
        "name": "EGR B Real (0169)",
        "short": "EGR B Real",
        "unit": "%",
        "category": "intake_boost",
        "min": 0,
        "max": 100,
        "description": "Posición real medida válvula EGR B (PID 0169 Byte F).",
        "decoder": dec_egr_69_act_b,
        "min_bytes": 6,
    },
    {
        "id": "0110",
        "pid": "0110",
        "name": "Flujo Masa de Aire (MAF)",
        "short": "MAF",
        "unit": "g/s",
        "category": "intake_boost",
        "min": 0,
        "max": 250,
        "description": "Caudal de aire entrando por el filtro. En ralentí ~7-11 g/s. Valores muy bajos indican fuga de aire después del MAF o EGR abierta.",
        "decoder": dec_maf,
        "min_bytes": 2,
    },
    {
        "id": "012C",
        "pid": "012C",
        "name": "EGR Comandada",
        "short": "EGR Cmd",
        "unit": "%",
        "category": "intake_boost",
        "min": 0,
        "max": 100,
        "description": "Apertura ordenada a la válvula EGR tras armar la admisión.",
        "decoder": dec_throttle,
        "min_bytes": 1,
    },
    {
        "id": "012D",
        "pid": "012D",
        "name": "Error de Posición EGR",
        "short": "Error EGR",
        "unit": "%",
        "category": "intake_boost",
        "min": -100,
        "max": 100,
        "warn_high": 15,
        "warn_low": -15,
        "description": "Desvío entre apertura EGR ordenada y real. Valores cercanos a 0% confirman que la EGR quedó bien armada y sin atascos.",
        "decoder": dec_egr_error,
        "min_bytes": 1,
    },
    {
        "id": "0111",
        "pid": "0111",
        "name": "Posición Mariposa Admisión",
        "short": "Mariposa",
        "unit": "%",
        "category": "intake_boost",
        "min": 0,
        "max": 100,
        "description": "Apertura de la mariposa de admisión (anti-shudder / control EGR).",
        "decoder": dec_throttle,
        "min_bytes": 1,
    },
    {
        "id": "014C",
        "pid": "014C",
        "name": "Actuador Mariposa Comandado",
        "short": "Cmd Mariposa",
        "unit": "%",
        "category": "intake_boost",
        "min": 0,
        "max": 100,
        "description": "Orden enviada al cuerpo de mariposa en la admisión.",
        "decoder": dec_throttle,
        "min_bytes": 1,
    },

    # --- CATEGORÍA: NIVELES, ELÉCTRICO Y TIEMPOS ---
    {
        "id": "ATRV",
        "pid": "ATRV",
        "name": "Voltaje Batería (OBD Pin 16)",
        "short": "Batería OBD",
        "unit": "V",
        "category": "electrical_levels",
        "min": 10,
        "max": 16,
        "warn_low": 12.1,
        "crit_low": 11.6,
        "warn_high": 15.0,
        "description": "Voltaje directo en el puerto OBD2. Motor apagado ~12.4-12.7V; motor en marcha (alternador cargando) ~13.8-14.5V.",
        "decoder": None,
        "min_bytes": 0,
    },
    {
        "id": "0142",
        "pid": "0142",
        "name": "Voltaje Módulo Control (ECU)",
        "short": "Voltaje ECU",
        "unit": "V",
        "category": "electrical_levels",
        "min": 10,
        "max": 16,
        "warn_low": 12.0,
        "warn_high": 15.0,
        "description": "Voltaje interno medido por la computadora del motor.",
        "decoder": dec_voltage,
        "min_bytes": 2,
    },
    {
        "id": "012F",
        "pid": "012F",
        "name": "Nivel de Combustible",
        "short": "Combustible",
        "unit": "%",
        "category": "electrical_levels",
        "min": 0,
        "max": 100,
        "warn_low": 12,
        "description": "Nivel porcentual de combustible en el estanque reportado a la ECU.",
        "decoder": dec_throttle,
        "min_bytes": 1,
    },
    {
        "id": "011F",
        "pid": "011F",
        "name": "Tiempo Motor Encendido",
        "short": "Tiempo Marcha",
        "unit": "s",
        "category": "electrical_levels",
        "min": 0,
        "max": 65535,
        "description": "Segundos transcurridos desde el último arranque. Útil para controlar el tiempo de purgado térmico.",
        "decoder": dec_runtime,
        "min_bytes": 2,
    },
    {
        "id": "0121",
        "pid": "0121",
        "name": "Distancia con Check Engine (MIL)",
        "short": "Dist. MIL",
        "unit": "km",
        "category": "electrical_levels",
        "min": 0,
        "max": 65535,
        "description": "Kilómetros recorridos con la luz de falla encendida.",
        "decoder": dec_dist,
        "min_bytes": 2,
    },
    {
        "id": "0131",
        "pid": "0131",
        "name": "Distancia desde Borrado DTCs",
        "short": "Dist. Borrado",
        "unit": "km",
        "category": "electrical_levels",
        "min": 0,
        "max": 65535,
        "description": "Kilómetros recorridos desde el último reseteo de fallas.",
        "decoder": dec_dist,
        "min_bytes": 2,
    },
    {
        "id": "014D",
        "pid": "014D",
        "name": "Tiempo Motor con MIL Encendido",
        "short": "Tiempo MIL",
        "unit": "min",
        "category": "electrical_levels",
        "min": 0,
        "max": 65535,
        "description": "Minutos acumulados con la luz Check Engine (MIL) activa (PID 014D).",
        "decoder": dec_runtime,
        "min_bytes": 2,
    },
    {
        "id": "014E",
        "pid": "014E",
        "name": "Tiempo desde Borrado DTCs",
        "short": "Tiempo Borrado",
        "unit": "min",
        "category": "electrical_levels",
        "min": 0,
        "max": 65535,
        "description": "Minutos de funcionamiento del motor desde el último borrado de fallas (PID 014E).",
        "decoder": dec_runtime,
        "min_bytes": 2,
    },

    # --- CATEGORÍA: MOTOR E INYECCIÓN ---
    {
        "id": "010C",
        "pid": "010C",
        "name": "Revoluciones del Motor",
        "short": "RPM",
        "unit": "RPM",
        "category": "fuel_engine",
        "min": 0,
        "max": 5000,
        "warn_high": 4200,
        "description": "Velocidad de giro del cigüeñal (ralentí normal ~750-950 RPM según temperatura).",
        "decoder": dec_rpm,
        "min_bytes": 2,
    },
    {
        "id": "010D",
        "pid": "010D",
        "name": "Velocidad del Vehículo",
        "short": "Velocidad",
        "unit": "km/h",
        "category": "fuel_engine",
        "min": 0,
        "max": 220,
        "description": "Velocidad de desplazamiento en ruta.",
        "decoder": dec_u8,
        "min_bytes": 1,
    },
    {
        "id": "0104",
        "pid": "0104",
        "name": "Carga Calculada del Motor",
        "short": "Carga Motor",
        "unit": "%",
        "category": "fuel_engine",
        "min": 0,
        "max": 100,
        "description": "Porcentaje de carga demandada al motor.",
        "decoder": dec_load,
        "min_bytes": 1,
    },
    {
        "id": "0149",
        "pid": "0149",
        "name": "Posición Pedal Acelerador (D)",
        "short": "Pedal",
        "unit": "%",
        "category": "fuel_engine",
        "min": 0,
        "max": 100,
        "description": "Posición de lectura del sensor de pedal.",
        "decoder": dec_throttle,
        "min_bytes": 1,
    },
    {
        "id": "0123",
        "pid": "0123",
        "name": "Presión Riel Combustible",
        "short": "Riel Diésel",
        "unit": "bar",
        "category": "fuel_engine",
        "min": 0,
        "max": 2200,
        "warn_low": 200,
        "description": "Presión de inyección Common Rail (~250-300 bar en ralentí, hasta 1800+ bar en carga).",
        "decoder": dec_rail_gauge,
        "min_bytes": 2,
    },
    {
        "id": "015E",
        "pid": "015E",
        "name": "Consumo Instantáneo Combustible",
        "short": "Caudal L/h",
        "unit": "L/h",
        "category": "fuel_engine",
        "min": 0,
        "max": 60,
        "description": "Tasa de consumo de combustible por hora.",
        "decoder": dec_fuel_rate,
        "min_bytes": 2,
    },
    {
        "id": "0161",
        "pid": "0161",
        "name": "Torque Demandado Conductor",
        "short": "Torque Dem.",
        "unit": "%",
        "category": "fuel_engine",
        "min": -125,
        "max": 130,
        "description": "Porcentaje de torque solicitado por el conductor (PID 0161).",
        "decoder": dec_torque_pct,
        "min_bytes": 1,
    },
    {
        "id": "0162",
        "pid": "0162",
        "name": "Torque Actual Motor",
        "short": "Torque %",
        "unit": "%",
        "category": "fuel_engine",
        "min": -50,
        "max": 120,
        "description": "Porcentaje de torque actual respecto al torque de referencia.",
        "decoder": dec_torque_pct,
        "min_bytes": 1,
    },
    {
        "id": "0163",
        "pid": "0163",
        "name": "Torque de Referencia Motor",
        "short": "Torque Ref",
        "unit": "Nm",
        "category": "fuel_engine",
        "min": 0,
        "max": 800,
        "description": "Torque nominal máximo del motor configurado en ECU.",
        "decoder": dec_ref_torque,
        "min_bytes": 2,
    },
    {
        "id": "016D_CMD",
        "pid": "016D",
        "name": "Presión Riel Comandada (016D)",
        "short": "Riel Cmd",
        "unit": "bar",
        "category": "fuel_engine",
        "min": 0,
        "max": 2500,
        "description": "Presión objetivo de riel de combustible (PID 016D bytes B-C).",
        "decoder": dec_rail_6d_cmd,
        "min_bytes": 3,
    },
    {
        "id": "016D_ACT",
        "pid": "016D",
        "name": "Presión Riel Real (016D)",
        "short": "Riel Real",
        "unit": "bar",
        "category": "fuel_engine",
        "min": 0,
        "max": 2500,
        "description": "Presión real medida en riel de combustible (PID 016D bytes D-E).",
        "decoder": dec_rail_6d_act,
        "min_bytes": 5,
    },

    # --- CATEGORÍA: DPF Y ESCAPE ---
    {
        "id": "017A",
        "pid": "017A",
        "name": "Presión Diferencial DPF",
        "short": "DPF Delta-P",
        "unit": "kPa",
        "category": "dpf_exhaust",
        "min": -10,
        "max": 100,
        "warn_high": 25,
        "crit_high": 45,
        "description": "Contrapresión diferencial a través del DPF en kPa (ralentí típico ~1-3 kPa, carga alta ~10-20 kPa; rango sensor 0-100 kPa).",
        "decoder": dec_dpf_deltap,
        "min_bytes": 3,
    },
    {
        "id": "017A_IN",
        "pid": "017A",
        "name": "Presión Entrada DPF",
        "short": "DPF Entrada",
        "unit": "kPa",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 655,
        "description": "Presión absoluta a la entrada del filtro DPF (PID 017A bytes D-E).",
        "decoder": dec_dpf_inlet_p,
        "min_bytes": 5,
    },
    {
        "id": "017A_OUT",
        "pid": "017A",
        "name": "Presión Salida DPF",
        "short": "DPF Salida",
        "unit": "kPa",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 655,
        "description": "Presión absoluta a la salida del filtro DPF (PID 017A bytes F-G).",
        "decoder": dec_dpf_outlet_p,
        "min_bytes": 7,
    },
    {
        "id": "017C_IN",
        "pid": "017C",
        "name": "Temp. Entrada DPF (EGT)",
        "short": "EGT Entrada",
        "unit": "°C",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 800,
        "warn_high": 680,
        "description": "Temperatura de gases antes de entrar al filtro de partículas.",
        "decoder": dec_dpf_temp_in,
        "min_bytes": 3,
    },
    {
        "id": "017C_OUT",
        "pid": "017C",
        "name": "Temp. Salida DPF (EGT)",
        "short": "EGT Salida",
        "unit": "°C",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 800,
        "warn_high": 680,
        "description": "Temperatura de gases al salir del DPF.",
        "decoder": dec_dpf_temp_out,
        "min_bytes": 5,
    },
    {
        "id": "018C",
        "pid": "018C",
        "name": "Sensor O2 Banda Ancha (λ1)",
        "short": "Lambda B1S1",
        "unit": "λ",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 8,
        "description": "Relación aire-combustible Lambda sensor 1 de banda ancha (PID 018C bytes J-K / 8192; 0xFFFF = saturado).",
        "decoder": dec_o2_8c_s1,
        "min_bytes": 11,
    },
    {
        "id": "018C_S2",
        "pid": "018C",
        "name": "Sensor O2 Banda Ancha (λ2)",
        "short": "Lambda B1S2",
        "unit": "λ",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 8,
        "description": "Relación aire-combustible Lambda sensor 2 de banda ancha (PID 018C bytes L-M / 8192; 0xFFFF = saturado).",
        "decoder": dec_o2_8c_s2,
        "min_bytes": 13,
    },
    {
        "id": "0178",
        "pid": "0178",
        "name": "Temp. Gases Escape B1S1",
        "short": "EGT B1S1",
        "unit": "°C",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 900,
        "warn_high": 750,
        "description": "Sensor 1 de temperatura de gases de escape Banco 1 (PID 0178 bytes B-C).",
        "decoder": dec_egt_78,
        "min_bytes": 3,
    },
    {
        "id": "0178_S2",
        "pid": "0178",
        "name": "Temp. Gases Escape B1S2",
        "short": "EGT B1S2",
        "unit": "°C",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 900,
        "warn_high": 750,
        "description": "Sensor 2 de temperatura de gases de escape Banco 1 (PID 0178 bytes D-E).",
        "decoder": dec_egt_78_s2,
        "min_bytes": 5,
    },
    {
        "id": "0178_S3",
        "pid": "0178",
        "name": "Temp. Gases Escape B1S3",
        "short": "EGT B1S3",
        "unit": "°C",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 900,
        "warn_high": 750,
        "description": "Sensor 3 de temperatura de gases de escape Banco 1 (PID 0178 bytes F-G).",
        "decoder": dec_egt_78_s3,
        "min_bytes": 7,
    },
    {
        "id": "018B",
        "pid": "018B",
        "name": "Estado Postratamiento y Regen DPF",
        "short": "Regen DPF",
        "unit": "",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 1,
        "description": "Estado de regeneración activa del DPF en post-tratamiento diésel (PID 018B Byte B).",
        "decoder": dec_dpf_aftertreatment_status,
        "min_bytes": 2,
    },
    {
        "id": "018B_TRIG",
        "pid": "018B",
        "name": "Disparador Regeneración DPF",
        "short": "Trigger DPF",
        "unit": "%",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 100,
        "warn_high": 85,
        "crit_high": 98,
        "description": "Carga/disparador normalizado para próxima regeneración DPF (PID 018B Byte C).",
        "decoder": dec_dpf_regen_trigger,
        "min_bytes": 3,
    },
    {
        "id": "018B_AVGT",
        "pid": "018B",
        "name": "Tiempo Medio Entre Regeneraciones",
        "short": "T. Medio Regen",
        "unit": "min",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 65535,
        "description": "Tiempo promedio entre regeneraciones activas del DPF (PID 018B bytes D-E).",
        "decoder": dec_dpf_regen_avgt,
        "min_bytes": 5,
    },
    {
        "id": "018B_AVGD",
        "pid": "018B",
        "name": "Distancia Media Entre Regeneraciones",
        "short": "Dist. Regen",
        "unit": "km",
        "category": "dpf_exhaust",
        "min": 0,
        "max": 65535,
        "description": "Distancia promedio entre regeneraciones activas del DPF (PID 018B bytes F-G).",
        "decoder": dec_dpf_regen_avgd,
        "min_bytes": 7,
    },
]

CATALOG_BY_ID = {item["id"]: item for item in SENSOR_CATALOG}

# PIDs SAE J1979 adicionales (universales + motores a gasolina/spark)
EXTRA_SAE_CATALOG = [
    {
        "id": "0103",
        "pid": "0103",
        "name": "Estado Sistema de Combustible",
        "short": "Sist. Comb.",
        "unit": "",
        "category": "fuel_engine",
        "min": 0,
        "max": 16,
        "description": "Estado del lazo de control de combustible SAE J1979 (PID 0103).",
        "decoder": dec_fuel_system_03,
        "min_bytes": 1,
    },
    {
        "id": "0130",
        "pid": "0130",
        "name": "Calentamientos desde Borrado DTCs",
        "short": "Ciclos Calent.",
        "unit": "",
        "category": "electrical_levels",
        "min": 0,
        "max": 255,
        "description": "Cantidad de ciclos de calentamiento completados desde el último borrado de DTCs (PID 0130).",
        "decoder": dec_u8,
        "min_bytes": 1,
    },
    {
        "id": "0151",
        "pid": "0151",
        "name": "Tipo de Combustible (SAE J1979)",
        "short": "Combustible Tipo",
        "unit": "",
        "category": "fuel_engine",
        "min": 0,
        "max": 23,
        "description": "Tipo de combustible reportado por la ECU según tabla SAE J1979 (PID 0151).",
        "decoder": dec_fuel_type_51,
        "min_bytes": 1,
    },
    {
        "id": "0106",
        "pid": "0106",
        "name": "Ajuste Combustible Corto Plazo B1 (STFT)",
        "short": "STFT B1",
        "unit": "%",
        "category": "fuel_engine",
        "min": -100,
        "max": 99.2,
        "warn_low": -15,
        "crit_low": -25,
        "warn_high": 15,
        "crit_high": 25,
        "description": "Corrección instantánea de mezcla banco 1 (PID 0106).",
        "decoder": dec_trim_pct,
        "min_bytes": 1,
    },
    {
        "id": "0107",
        "pid": "0107",
        "name": "Ajuste Combustible Largo Plazo B1 (LTFT)",
        "short": "LTFT B1",
        "unit": "%",
        "category": "fuel_engine",
        "min": -100,
        "max": 99.2,
        "warn_low": -12,
        "crit_low": -22,
        "warn_high": 12,
        "crit_high": 22,
        "description": "Corrección adaptativa aprendida banco 1 (PID 0107).",
        "decoder": dec_trim_pct,
        "min_bytes": 1,
    },
    {
        "id": "0108",
        "pid": "0108",
        "name": "Ajuste Combustible Corto Plazo B2 (STFT)",
        "short": "STFT B2",
        "unit": "%",
        "category": "fuel_engine",
        "min": -100,
        "max": 99.2,
        "warn_low": -15,
        "crit_low": -25,
        "warn_high": 15,
        "crit_high": 25,
        "description": "Corrección instantánea de mezcla banco 2 (PID 0108).",
        "decoder": dec_trim_pct,
        "min_bytes": 1,
    },
    {
        "id": "0109",
        "pid": "0109",
        "name": "Ajuste Combustible Largo Plazo B2 (LTFT)",
        "short": "LTFT B2",
        "unit": "%",
        "category": "fuel_engine",
        "min": -100,
        "max": 99.2,
        "warn_low": -12,
        "crit_low": -22,
        "warn_high": 12,
        "crit_high": 22,
        "description": "Corrección adaptativa aprendida banco 2 (PID 0109).",
        "decoder": dec_trim_pct,
        "min_bytes": 1,
    },
    {
        "id": "010E",
        "pid": "010E",
        "name": "Avance de Encendido",
        "short": "Avance Enc.",
        "unit": "°",
        "category": "fuel_engine",
        "min": -64,
        "max": 63.5,
        "description": "Avance de chispa respecto al PMS (PID 010E).",
        "decoder": dec_timing,
        "min_bytes": 1,
    },
    {
        "id": "0114",
        "pid": "0114",
        "name": "Voltaje Sonda O2 Banco 1 Sensor 1",
        "short": "O2 B1S1",
        "unit": "V",
        "category": "fuel_engine",
        "min": 0,
        "max": 1.275,
        "description": "Voltaje del sensor de oxígeno banda estrecha pre-catalizador B1S1 (PID 0114).",
        "decoder": dec_o2_narrow_v,
        "min_bytes": 1,
    },
    {
        "id": "0115",
        "pid": "0115",
        "name": "Voltaje Sonda O2 Banco 1 Sensor 2",
        "short": "O2 B1S2",
        "unit": "V",
        "category": "fuel_engine",
        "min": 0,
        "max": 1.275,
        "description": "Voltaje del sensor de oxígeno post-catalizador B1S2 (PID 0115).",
        "decoder": dec_o2_narrow_v,
        "min_bytes": 1,
    },
    {
        "id": "0124",
        "pid": "0124",
        "name": "Sonda O2 Banda Ancha B1S1 (Lambda)",
        "short": "Lambda B1S1",
        "unit": "λ",
        "category": "fuel_engine",
        "min": 0,
        "max": 2.0,
        "warn_low": 0.85,
        "warn_high": 1.15,
        "description": "Relación aire-combustible Lambda de sensor wideband B1S1 (PID 0124).",
        "decoder": dec_o2_wide_lambda,
        "min_bytes": 2,
    },
    {
        "id": "0134",
        "pid": "0134",
        "name": "Sonda O2 Banda Ancha B1S1-2 (Lambda)",
        "short": "Lambda B1S1-2",
        "unit": "λ",
        "category": "fuel_engine",
        "min": 0,
        "max": 2.0,
        "warn_low": 0.85,
        "warn_high": 1.15,
        "description": "Relación aire-combustible Lambda de sensor wideband corriente (PID 0134).",
        "decoder": dec_o2_wide_lambda,
        "min_bytes": 2,
    },
]

ALL_SAE_CATALOG = SENSOR_CATALOG + EXTRA_SAE_CATALOG
ALL_SAE_BY_ID = {item["id"]: item for item in ALL_SAE_CATALOG}

CATEGORIES = [
    {"id": "cooling", "name": "Refrigerante y Temperaturas", "icon": "🌡️"},
    {"id": "intake_boost", "name": "Admisión, Turbo y EGR", "icon": "🌀"},
    {"id": "electrical_levels", "name": "Niveles, Voltaje y Tiempos", "icon": "🔋"},
    {"id": "fuel_engine", "name": "Motor e Inyección", "icon": "⚙️"},
    {"id": "dpf_exhaust", "name": "DPF y Escape", "icon": "🛡️"},
]

DEFAULT_SUPPORTED_PIDS = [s["id"] for s in SENSOR_CATALOG]
# Alias legacy mantenido por compatibilidad hacia atrás
MUSSO_DEFAULT_SUPPORTED = DEFAULT_SUPPORTED_PIDS

def extract_data_bytes(raw_str, expected_mode, expected_pid_hex):
    """
    Limpia respuestas ELM327 de una o múltiples líneas ISO-TP (ej. '00C 0: 41 70 07 ... 1: 7C ...'
    o tramas ATH1) y devuelve la lista de bytes útiles inmediatamente después de [mode, pid].
    """
    if not raw_str or not isinstance(raw_str, str):
        return []
    m = expected_mode.upper()
    p = expected_pid_hex.upper()

    # Intentar primero parseo ISO-TP / ATH1 / ATH0 indexado para eliminar headers CAN, PCI (2N) y padding
    from protocol_frames import extract_response_payload

    data_bytes, _, parsed = extract_response_payload(raw_str, f"{m}{p}")
    if data_bytes:
        return data_bytes
    if parsed.get("frames") or parsed.get("negative_responses"):
        return []

    upper_raw = raw_str.upper()
    if any(err in upper_raw for err in ("NO DATA", "ERROR", "UNABLE", "STOPPED")):
        return []
    cleaned = upper_raw.replace("\r", " ").replace("\n", " ").replace(":", " ")
    tokens = cleaned.split()
    # Filtrar tokens hex de 2 caracteres (descartando índices de frame como '0', '1', '00C' etc.)
    hex_bytes = []
    for t in tokens:
        if len(t) == 2:
            try:
                int(t, 16)
                hex_bytes.append(t)
            except ValueError:
                pass
    # Buscar secuencia expected_mode + expected_pid_hex sin truncar bytes 0x41 en el payload
    for i in range(len(hex_bytes) - 1):
        if hex_bytes[i] == m and hex_bytes[i + 1] == p:
            return hex_bytes[i + 2:]
    return []
