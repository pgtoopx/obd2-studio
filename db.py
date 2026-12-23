"""
Capa de persistencia SQLite y motor de herencia de perfiles de vehículos para OBD2 Studio.
Usa exclusivamente la biblioteca estándar de Python (`sqlite3`, `json`, `os`, `threading`).
"""

import json
import os
import sqlite3
import tempfile
import threading
from contextlib import contextmanager
from datetime import datetime, timezone

from app_logger import normalize_level, normalize_log_data
from pid_catalog import CATEGORIES, DTC_DESCRIPTIONS, SENSOR_CATALOG
from protocol_engine import (
    BUS_PROTOCOLS,
    ISO14229_IDENT_DIDS,
    NRC_DESCRIPTIONS,
    _resolve_bus_protocol,
    classify_bus_status,
    normalize_and_validate_vin,
)
from seed_data import (
    DEFAULT_CUSTOM_VIEWS,
    FUEL_SYSTEM_STATUS_ENUM,
    FUEL_TYPE_ENUM,
    _CHECKLISTS_BY_PROFILE,
    _DEFAULT_DPF_CONFIG,
    _DEFAULT_WATCH_IDS_BY_PROFILE,
    _DIESEL_CUSTOM_VIEWS,
    _EXTRA_SAE_SIGNALS_SEED,
    _GASOLINE_CUSTOM_VIEWS,
    _SAE_DECLARATIVE_SPECS,
)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DB_PATH = os.environ.get("OBD_DB_PATH") or os.path.join(BASE_DIR, "data", "obd_studio.db")
DEFAULT_CATALOG_PATH = os.path.join(BASE_DIR, "docs", "profiles", "catalog.json")
CUSTOM_VIEWS_JSON_PATH = os.path.join(BASE_DIR, "custom_views.json")

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS vehicles (
    slug TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    make TEXT,
    model TEXT,
    year INTEGER,
    engine TEXT,
    fuel_type TEXT NOT NULL DEFAULT 'universal',
    vin_pattern TEXT,
    extends_slug TEXT REFERENCES vehicles(slug) ON DELETE SET NULL,
    default_protocol TEXT NOT NULL DEFAULT 'obd2_j1979',
    description TEXT,
    is_builtin INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vehicle_modules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_slug TEXT NOT NULL REFERENCES vehicles(slug) ON DELETE CASCADE,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    tx_id TEXT NOT NULL,
    rx_id TEXT NOT NULL,
    protocol TEXT NOT NULL DEFAULT 'obd2_j1979',
    bus_protocol TEXT NOT NULL DEFAULT 'ATSP6',
    session_cmd TEXT,
    keepalive_cmd TEXT,
    discovery_status TEXT NOT NULL DEFAULT 'verified',
    can_baud INTEGER DEFAULT 500,
    notes TEXT,
    UNIQUE(vehicle_slug, code)
);

CREATE TABLE IF NOT EXISTS signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_slug TEXT NOT NULL REFERENCES vehicles(slug) ON DELETE CASCADE,
    signal_key TEXT NOT NULL,
    module_code TEXT NOT NULL DEFAULT 'ECM',
    command TEXT NOT NULL,
    response_prefix TEXT,
    name TEXT NOT NULL,
    short_name TEXT NOT NULL,
    unit TEXT DEFAULT '',
    category TEXT NOT NULL DEFAULT 'general',
    min_val REAL DEFAULT 0,
    max_val REAL DEFAULT 100,
    warn_low REAL,
    crit_low REAL,
    warn_high REAL,
    crit_high REAL,
    description TEXT,
    bix INTEGER NOT NULL DEFAULT 0,
    bit_len INTEGER NOT NULL DEFAULT 8,
    endian TEXT NOT NULL DEFAULT 'big',
    signed INTEGER NOT NULL DEFAULT 0,
    mul REAL NOT NULL DEFAULT 1.0,
    div REAL NOT NULL DEFAULT 1.0,
    add_offset REAL NOT NULL DEFAULT 0.0,
    round_digits INTEGER,
    min_bytes INTEGER NOT NULL DEFAULT 1,
    enum_map TEXT,
    special_decoder TEXT,
    validation_status TEXT NOT NULL DEFAULT 'verified',
    access_mode TEXT NOT NULL DEFAULT 'read_only',
    source TEXT NOT NULL DEFAULT 'sae_j1979',
    UNIQUE(vehicle_slug, signal_key)
);

CREATE TABLE IF NOT EXISTS vehicle_functions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_slug TEXT NOT NULL REFERENCES vehicles(slug) ON DELETE CASCADE,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'diagnostics',
    module_code TEXT NOT NULL DEFAULT 'ECM',
    function_type TEXT NOT NULL DEFAULT 'preset',
    commands_json TEXT NOT NULL DEFAULT '[]',
    watch_ids_json TEXT NOT NULL DEFAULT '[]',
    safety_level TEXT NOT NULL DEFAULT 'read_only',
    validation_status TEXT NOT NULL DEFAULT 'verified',
    description TEXT,
    UNIQUE(vehicle_slug, code)
);

CREATE TABLE IF NOT EXISTS vehicle_configs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_slug TEXT NOT NULL REFERENCES vehicles(slug) ON DELETE CASCADE,
    config_key TEXT NOT NULL,
    config_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(vehicle_slug, config_key)
);

CREATE TABLE IF NOT EXISTS connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    transport TEXT NOT NULL,
    host TEXT,
    port INTEGER,
    baud_rate INTEGER,
    device_filter TEXT,
    vehicle_slug TEXT REFERENCES vehicles(slug) ON DELETE SET NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS diagnostic_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_slug TEXT REFERENCES vehicles(slug) ON DELETE SET NULL,
    connection_id INTEGER REFERENCES connections(id) ON DELETE SET NULL,
    mode TEXT NOT NULL,
    adapter_version TEXT,
    protocol TEXT,
    vin TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    started_at TEXT NOT NULL,
    ended_at TEXT,
    summary_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS raw_bus_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER REFERENCES diagnostic_sessions(id) ON DELETE CASCADE,
    ts REAL NOT NULL,
    iso_time TEXT NOT NULL,
    direction TEXT NOT NULL DEFAULT 'tx_rx',
    module_code TEXT,
    tx_id TEXT,
    rx_id TEXT,
    command TEXT NOT NULL,
    raw_response TEXT,
    parsed_json TEXT,
    status TEXT NOT NULL DEFAULT 'ok',
    bus_protocol TEXT,
    dialect TEXT NOT NULL DEFAULT 'elm'
);

CREATE TABLE IF NOT EXISTS telemetry_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES diagnostic_sessions(id) ON DELETE CASCADE,
    ts REAL NOT NULL,
    iso_time TEXT NOT NULL,
    signal_key TEXT NOT NULL,
    value_num REAL,
    value_text TEXT,
    unit TEXT,
    raw_hex TEXT
);

CREATE TABLE IF NOT EXISTS app_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER REFERENCES diagnostic_sessions(id) ON DELETE CASCADE,
    ts REAL NOT NULL,
    iso_time TEXT NOT NULL,
    level TEXT NOT NULL DEFAULT 'info',
    layer TEXT NOT NULL DEFAULT 'python',
    scope TEXT NOT NULL,
    event TEXT NOT NULL,
    message TEXT NOT NULL,
    duration_ms REAL,
    data_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_raw_bus_logs_session ON raw_bus_logs(session_id, id);
CREATE INDEX IF NOT EXISTS idx_telemetry_samples_session ON telemetry_samples(session_id, id);
CREATE INDEX IF NOT EXISTS idx_app_logs_session ON app_logs(session_id, id);
CREATE INDEX IF NOT EXISTS idx_signals_vehicle ON signals(vehicle_slug, signal_key);
"""


def _utc_now():
    return datetime.now(timezone.utc).isoformat()


def _row_to_dict(row):
    return dict(row) if row is not None else None


class StudioDB:
    """Gestor SQLite hilo-seguro para perfiles multi-vehículo, conexiones y sesiones de diagnóstico."""

    def __init__(self, db_path=None):
        self.db_path = db_path or os.environ.get("OBD_DB_PATH") or DEFAULT_DB_PATH
        self._lock = threading.RLock()
        self._local = threading.local()
        db_dir = os.path.dirname(os.path.abspath(self.db_path))
        if db_dir:
            os.makedirs(db_dir, exist_ok=True)
        self._init_schema()

    def _open_connection(self):
        conn = sqlite3.connect(self.db_path, timeout=10.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON;")
        conn.execute("PRAGMA busy_timeout = 5000;")
        return conn

    @contextmanager
    def connection_scope(self):
        """Reutiliza una única conexión SQLite en el hilo actual (reentrante)."""
        existing = getattr(self._local, "conn", None)
        if existing is not None:
            yield existing
            return
        conn = self._open_connection()
        self._local.conn = conn
        try:
            with conn:
                yield conn
        finally:
            self._local.conn = None
            conn.close()

    @contextmanager
    def _connect(self):
        scoped = getattr(self._local, "conn", None)
        if scoped is not None:
            yield scoped
            return
        conn = self._open_connection()
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_schema(self):
        with self._lock:
            with self._connect() as conn:
                conn.execute("PRAGMA journal_mode = WAL;")
                conn.executescript(_SCHEMA_SQL)
                cols = {
                    row["name"]
                    for row in conn.execute("PRAGMA table_info(vehicle_modules)").fetchall()
                }
                if "bus_protocol" not in cols:
                    conn.execute(
                        "ALTER TABLE vehicle_modules ADD COLUMN bus_protocol TEXT NOT NULL DEFAULT 'ATSP6'"
                    )
                v_cols = {
                    row["name"]
                    for row in conn.execute("PRAGMA table_info(vehicles)").fetchall()
                }
                if "vin_pattern" not in v_cols:
                    conn.execute(
                        "ALTER TABLE vehicles ADD COLUMN vin_pattern TEXT"
                    )
                s_cols = {
                    row["name"]
                    for row in conn.execute("PRAGMA table_info(diagnostic_sessions)").fetchall()
                }
                if "vin" not in s_cols:
                    conn.execute(
                        "ALTER TABLE diagnostic_sessions ADD COLUMN vin TEXT"
                    )
                r_cols = {
                    row["name"]
                    for row in conn.execute("PRAGMA table_info(raw_bus_logs)").fetchall()
                }
                if "bus_protocol" not in r_cols:
                    conn.execute(
                        "ALTER TABLE raw_bus_logs ADD COLUMN bus_protocol TEXT"
                    )
                if "dialect" not in r_cols:
                    conn.execute(
                        "ALTER TABLE raw_bus_logs ADD COLUMN dialect TEXT NOT NULL DEFAULT 'elm'"
                    )

    def seed_defaults(self, custom_views_path=None):
        """Siembra idempotente de perfiles base, señales SAE J1979, DIDs UDS y conexiones por defecto."""
        now = _utc_now()
        views_path = custom_views_path or CUSTOM_VIEWS_JSON_PATH

        with self._lock:
            with self._connect() as conn:
                # 1. Vehículos base con herencia: generic_obd2 -> generic_gasoline / generic_diesel -> ssangyong_musso_2022_d22dtr
                vehicles_seed = [
                    (
                        "generic_obd2",
                        "Genérico OBD-II (SAE J1979)",
                        "Genérico",
                        "OBD-II CAN",
                        None,
                        "Universal",
                        "universal",
                        None,
                        None,
                        "obd2_j1979",
                        "Perfil universal compatible con cualquier vehículo OBD-II CAN estándar (SAE J1979).",
                        1,
                        1,
                    ),
                    (
                        "generic_gasoline",
                        "Genérico Gasolina (OBD-II)",
                        "Genérico",
                        "Gasolina",
                        None,
                        "Gasolina",
                        "gasoline",
                        None,
                        "generic_obd2",
                        "obd2_j1979",
                        "Perfil base para motores a gasolina con presets de combustible, encendido y carga.",
                        1,
                        0,
                    ),
                    (
                        "generic_diesel",
                        "Genérico Diésel Common Rail (OBD-II)",
                        "Genérico",
                        "Diésel",
                        None,
                        "Diésel CRDi",
                        "diesel",
                        None,
                        "generic_obd2",
                        "obd2_j1979",
                        "Perfil base para motores diésel con presets de turbo/admisión, riel de combustible y postratamiento.",
                        1,
                        0,
                    ),
                    (
                        "ssangyong_musso_2022_d22dtr",
                        "SsangYong Musso 2022 (2.2 e-XDi D22DTR)",
                        "SsangYong",
                        "Musso",
                        2022,
                        "2.2 e-XDi D22DTR",
                        "diesel",
                        "KPA,KPT",
                        "generic_diesel",
                        "uds_iso14229",
                        "Perfil optimizado para SsangYong Musso 2.2 Diésel con ECU Delphi DCM6.2AP y módulos UDS.",
                        1,
                        0,
                    ),
                    (
                        "generic_kwp2000",
                        "Genérico KWP2000 / ISO 9141 (Legacy)",
                        "Genérico",
                        "KWP2000 / ISO 14230",
                        None,
                        "Legacy K-Line",
                        "universal",
                        None,
                        "generic_obd2",
                        "kwp2000_iso14230",
                        "Perfil compatible con vehículos legacy K-Line (ISO 14230-4 KWP2000 / ISO 9141-2).",
                        1,
                        0,
                    ),
                ]

                has_active = conn.execute(
                    "SELECT COUNT(*) AS cnt FROM vehicles WHERE is_active = 1"
                ).fetchone()["cnt"]

                for v in vehicles_seed:
                    is_active = v[12] if has_active == 0 else 0
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO vehicles
                        (slug, name, make, model, year, engine, fuel_type, vin_pattern, extends_slug,
                         default_protocol, description, is_builtin, is_active, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (*v[:12], is_active, now, now),
                    )
                conn.execute(
                    """
                    UPDATE vehicles
                    SET vin_pattern = ?
                    WHERE slug = 'ssangyong_musso_2022_d22dtr' AND (vin_pattern IS NULL OR vin_pattern = '')
                    """,
                    ("KPA,KPT",),
                )

                # 2. Módulos base
                modules_seed = [
                    (
                        "generic_obd2",
                        "ECM",
                        "Módulo de Control de Motor (OBD-II Funcional)",
                        "7DF",
                        "7E8",
                        "obd2_j1979",
                        "ATSP6",
                        None,
                        None,
                        "verified",
                        500,
                        "Direccionamiento funcional estándar SAE J1979 sobre CAN 11-bit 500 kbps.",
                    ),
                    (
                        "generic_kwp2000",
                        "ECM",
                        "ECU Motor KWP2000 (K-Line)",
                        "10",
                        "10",
                        "kwp2000_iso14230",
                        "ATSP5",
                        "1081",
                        None,
                        "verified",
                        10,
                        "Direccionamiento K-Line ISO 14230-4 Fast Init (ATSP5) en dirección física 0x10.",
                    ),
                    (
                        "ssangyong_musso_2022_d22dtr",
                        "ECM",
                        "Delphi DCM6.2AP",
                        "7E0",
                        "7E8",
                        "uds_iso14229",
                        "ATSP6",
                        "1003",
                        "3E80",
                        "verified",
                        500,
                        "ECU de motor Delphi DCM6.2AP en bus CAN principal.",
                    ),
                    (
                        "ssangyong_musso_2022_d22dtr",
                        "TCM",
                        "Módulo de Transmisión Automática (TCM)",
                        "7E1",
                        "7E9",
                        "uds_iso14229",
                        "ATSP6",
                        "1003",
                        "3E80",
                        "assumed",
                        500,
                        "Dirección candidata 7E1/7E9; validar presencia mediante descubrimiento de ECUs.",
                    ),
                ]
                for m in modules_seed:
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO vehicle_modules
                        (vehicle_slug, code, name, tx_id, rx_id, protocol, bus_protocol, session_cmd,
                         keepalive_cmd, discovery_status, can_baud, notes)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        m,
                    )

                # 3. 38 señales SAE J1979 en generic_obd2
                for s in SENSOR_CATALOG:
                    sid = s["id"]
                    pid = s["pid"]
                    spec = _SAE_DECLARATIVE_SPECS[sid]
                    resp_prefix = None if pid == "ATRV" else f"41{pid[2:]}"
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO signals
                        (vehicle_slug, signal_key, module_code, command, response_prefix,
                         name, short_name, unit, category, min_val, max_val,
                         warn_low, crit_low, warn_high, crit_high, description,
                         bix, bit_len, endian, signed, mul, div, add_offset,
                         round_digits, min_bytes, enum_map, special_decoder,
                         validation_status, access_mode, source)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                                ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            "generic_obd2",
                            sid,
                            "ECM",
                            pid,
                            resp_prefix,
                            s["name"],
                            s["short"],
                            s["unit"],
                            s["category"],
                            s.get("min", 0),
                            s.get("max", 100),
                            s.get("warn_low"),
                            s.get("crit_low"),
                            s.get("warn_high"),
                            s.get("crit_high"),
                            s.get("description", ""),
                            spec.get("bix", 0),
                            spec.get("bit_len", 8),
                            spec.get("endian", "big"),
                            1 if spec.get("signed") else 0,
                            spec.get("mul", 1.0),
                            spec.get("div", 1.0),
                            spec.get("add_offset", 0.0),
                            spec.get("round_digits"),
                            s.get("min_bytes", 0),
                            None,
                            spec.get("special_decoder"),
                            "verified",
                            "read_only",
                            "sae_j1979",
                        ),
                    )
                    # Keep built-in SAE J1979 definitions aligned when decoder specs are corrected
                    conn.execute(
                        """
                        UPDATE signals
                        SET name = ?, short_name = ?, unit = ?, category = ?,
                            min_val = ?, max_val = ?, warn_low = ?, crit_low = ?,
                            warn_high = ?, crit_high = ?, description = ?,
                            bix = ?, bit_len = ?, endian = ?, signed = ?,
                            mul = ?, div = ?, add_offset = ?, round_digits = ?,
                            min_bytes = ?, special_decoder = ?
                        WHERE vehicle_slug = 'generic_obd2' AND signal_key = ? AND source = 'sae_j1979'
                        """,
                        (
                            s["name"],
                            s["short"],
                            s["unit"],
                            s["category"],
                            s.get("min", 0),
                            s.get("max", 100),
                            s.get("warn_low"),
                            s.get("crit_low"),
                            s.get("warn_high"),
                            s.get("crit_high"),
                            s.get("description", ""),
                            spec.get("bix", 0),
                            spec.get("bit_len", 8),
                            spec.get("endian", "big"),
                            1 if spec.get("signed") else 0,
                            spec.get("mul", 1.0),
                            spec.get("div", 1.0),
                            spec.get("add_offset", 0.0),
                            spec.get("round_digits"),
                            s.get("min_bytes", 0),
                            spec.get("special_decoder"),
                            sid,
                        ),
                    )

                # 3b. Señales estándar SAE J1979 adicionales (generic_obd2 y generic_gasoline)
                for es in _EXTRA_SAE_SIGNALS_SEED:
                    enum_json = (
                        json.dumps(es["enum_map"], ensure_ascii=False)
                        if es.get("enum_map")
                        else None
                    )
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO signals
                        (vehicle_slug, signal_key, module_code, command, response_prefix,
                         name, short_name, unit, category, min_val, max_val,
                         warn_low, crit_low, warn_high, crit_high, description,
                         bix, bit_len, endian, signed, mul, div, add_offset,
                         round_digits, min_bytes, enum_map, special_decoder,
                         validation_status, access_mode, source)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                                ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            es["vehicle_slug"],
                            es["signal_key"],
                            "ECM",
                            es["command"],
                            es["response_prefix"],
                            es["name"],
                            es["short_name"],
                            es.get("unit", ""),
                            es.get("category", "general"),
                            es.get("min_val", 0),
                            es.get("max_val", 100),
                            es.get("warn_low"),
                            es.get("crit_low"),
                            es.get("warn_high"),
                            es.get("crit_high"),
                            es.get("description", ""),
                            es.get("bix", 0),
                            es.get("bit_len", 8),
                            es.get("endian", "big"),
                            1 if es.get("signed") else 0,
                            es.get("mul", 1.0),
                            es.get("div", 1.0),
                            es.get("add_offset", 0.0),
                            es.get("round_digits"),
                            es.get("min_bytes", 1),
                            enum_json,
                            es.get("special_decoder"),
                            "verified",
                            "read_only",
                            "sae_j1979",
                        ),
                    )
                    # Keep built-in SAE J1979 definitions aligned when decoder specs are corrected
                    conn.execute(
                        """
                        UPDATE signals
                        SET name = ?, short_name = ?, unit = ?, category = ?,
                            min_val = ?, max_val = ?, warn_low = ?, crit_low = ?,
                            warn_high = ?, crit_high = ?, description = ?,
                            bix = ?, bit_len = ?, endian = ?, signed = ?,
                            mul = ?, div = ?, add_offset = ?, round_digits = ?,
                            min_bytes = ?, special_decoder = ?
                        WHERE vehicle_slug = 'generic_obd2' AND signal_key = ? AND source = 'sae_j1979'
                        """,
                        (
                            s["name"],
                            s["short"],
                            s["unit"],
                            s["category"],
                            s.get("min", 0),
                            s.get("max", 100),
                            s.get("warn_low"),
                            s.get("crit_low"),
                            s.get("warn_high"),
                            s.get("crit_high"),
                            s.get("description", ""),
                            spec.get("bix", 0),
                            spec.get("bit_len", 8),
                            spec.get("endian", "big"),
                            1 if spec.get("signed") else 0,
                            spec.get("mul", 1.0),
                            spec.get("div", 1.0),
                            spec.get("add_offset", 0.0),
                            spec.get("round_digits"),
                            s.get("min_bytes", 0),
                            spec.get("special_decoder"),
                            sid,
                        ),
                    )

                # 4. DIDs estándar ISO 14229 en ssangyong_musso_2022_d22dtr (honestamente marcados unverified / read_only)
                musso_dids = [
                    ("22F190", "VIN (Vehículo)", "VIN", "Identificación de vehículo ISO 14229 DID F190"),
                    ("22F187", "Número de Parte OEM", "Parte OEM", "Número de parte fabricante ISO 14229 DID F187"),
                    ("22F188", "Número de Software ECU", "SW ECU", "Número de software de calibración ISO 14229 DID F188"),
                    ("22F194", "Software Proveedor (Delphi)", "SW Prov.", "Identificador de software de proveedor ISO 14229 DID F194"),
                    ("22F195", "Versión Software Proveedor", "Ver. SW", "Versión de software de proveedor ISO 14229 DID F195"),
                    ("22F18C", "Número de Serie ECU", "Serial ECU", "Número de serie de unidad de control ISO 14229 DID F18C"),
                ]
                for did_cmd, name, short_name, desc in musso_dids:
                    resp_pref = f"62{did_cmd[2:]}"
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO signals
                        (vehicle_slug, signal_key, module_code, command, response_prefix,
                         name, short_name, unit, category, min_val, max_val,
                         description, bix, bit_len, endian, signed, mul, div, add_offset,
                         round_digits, min_bytes, enum_map, special_decoder,
                         validation_status, access_mode, source)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            "ssangyong_musso_2022_d22dtr",
                            did_cmd,
                            "ECM",
                            did_cmd,
                            resp_pref,
                            name,
                            short_name,
                            "",
                            "identification",
                            0,
                            0,
                            desc,
                            0,
                            0,
                            "big",
                            0,
                            1.0,
                            1.0,
                            0.0,
                            None,
                            1,
                            None,
                            "ascii",
                            "unverified",
                            "read_only",
                            "iso14229_standard_did",
                        ),
                    )

                # 5. Funciones diagnósticas por nivel de herencia
                functions_seed = [
                    # generic_obd2
                    (
                        "generic_obd2",
                        "ecu_identification",
                        "Identificación ECU (Modo 09)",
                        "identification",
                        "ECM",
                        "identification",
                        ["0902", "0904", "0906", "0908", "090A"],
                        [],
                        "read_only",
                        "verified",
                        "Lee VIN, Calibración ID, CVN (0906), IPT (0908) y nombre de ECU usando SAE J1979 Modo 09.",
                    ),
                    (
                        "generic_obd2",
                        "im_readiness",
                        "Readiness I/M & Historial Post-Borrado",
                        "emissions",
                        "ECM",
                        "readiness",
                        ["0101", "0141", "0151", "0121", "0130", "0131", "014D", "014E"],
                        [],
                        "read_only",
                        "verified",
                        "Evalúa monitores de emisiones I/M (desde borrado y ciclo actual), tipo de combustible e historial post-borrado.",
                    ),
                    (
                        "generic_obd2",
                        "mode06_monitors",
                        "Resultados de Monitores (Modo 06)",
                        "diagnostics",
                        "ECM",
                        "mode06",
                        ["0600", "0601", "0602"],
                        [],
                        "read_only",
                        "verified",
                        "Consulta resultados detallados de pruebas de diagnóstico a bordo SAE J1979 Modo 06 (valores, límites y PASS/FAIL).",
                    ),
                    (
                        "generic_obd2",
                        "dtc_scan_all",
                        "Escaneo Completo de DTCs (03 / 07 / 0A)",
                        "dtc",
                        "ECM",
                        "dtc_read",
                        ["0101", "03", "07", "0A"],
                        [],
                        "read_only",
                        "verified",
                        "Consulta estado MIL, monitores y códigos confirmados, pendientes y permanentes.",
                    ),
                    (
                        "generic_obd2",
                        "dtc_clear_koeo",
                        "Borrar Códigos DTC (Modo 04 - KOEO)",
                        "dtc",
                        "ECM",
                        "dtc_clear",
                        ["04"],
                        [],
                        "koeo_required",
                        "verified",
                        "Limpia DTCs y Freeze Frame. Requiere contacto ON y motor APAGADO (0 RPM).",
                    ),
                    (
                        "generic_obd2",
                        "freeze_frame_inspect",
                        "Inspección Freeze Frame (Modo 02)",
                        "dtc",
                        "ECM",
                        "freeze_frame",
                        ["020200", "020C00", "020D00", "020500", "020400", "020B00", "020F00"],
                        [],
                        "read_only",
                        "verified",
                        "Captura condiciones del motor registradas al instante de generarse el último DTC.",
                    ),
                    (
                        "generic_obd2",
                        "live_powertrain",
                        "Telemetría Tren Motriz Base",
                        "live_presets",
                        "ECM",
                        "live_preset",
                        [],
                        ["010C", "010D", "0104", "0105", "010F", "0110", "010B", "0142", "ATRV"],
                        "read_only",
                        "verified",
                        "Monitoreo en vivo de variables esenciales de motor y carga eléctrica.",
                    ),
                    # generic_gasoline
                    (
                        "generic_gasoline",
                        "live_fuel_ignition",
                        "Combustible, Aire y Carga (Gasolina)",
                        "live_presets",
                        "ECM",
                        "live_preset",
                        [],
                        ["0103", "010C", "0104", "0105", "0106", "0107", "010E", "0114", "0124", "010B", "0110", "0111", "0149", "012F", "0142"],
                        "read_only",
                        "verified",
                        "Preset de telemetría en vivo orientado a motores a gasolina (trims, encendido, O2 y carga).",
                    ),
                    # generic_diesel
                    (
                        "generic_diesel",
                        "live_air_boost",
                        "Admisión, Turbo y EGR (Diésel)",
                        "live_presets",
                        "ECM",
                        "live_preset",
                        [],
                        ["010B", "0133", "0170_CMD", "0170_ACT", "0171", "0110", "012C", "012D", "0177", "010F"],
                        "read_only",
                        "verified",
                        "Supervisión de sobrealimentación objetivo vs real, geometría VGT, MAF y EGR.",
                    ),
                    (
                        "generic_diesel",
                        "live_fuel_rail",
                        "Inyección Common Rail y Torque",
                        "live_presets",
                        "ECM",
                        "live_preset",
                        [],
                        ["010C", "0123", "0149", "015E", "0162", "0163", "0104", "012F"],
                        "read_only",
                        "verified",
                        "Presión de riel diésel, caudal de combustible, demanda de pedal y torque.",
                    ),
                    (
                        "generic_diesel",
                        "live_aftertreatment",
                        "Postratamiento DPF y Gases de Escape",
                        "live_presets",
                        "ECM",
                        "live_preset",
                        [],
                        ["017A", "017C_IN", "017C_OUT", "018C", "0178", "016B", "0105"],
                        "read_only",
                        "verified",
                        "Monitoreo de presión diferencial DPF (kPa), EGT y sonda Lambda banda ancha.",
                    ),
                    # ssangyong_musso_2022_d22dtr
                    (
                        "ssangyong_musso_2022_d22dtr",
                        "musso_ecu_ident",
                        "Identificación UDS Delphi DCM6.2AP",
                        "identification",
                        "ECM",
                        "identification",
                        ["1003", "22F190", "22F187", "22F188", "22F194", "22F195", "22F18C"],
                        [],
                        "read_only",
                        "unverified",
                        "Consulta DIDs estándar ISO 14229 en sesión extendida 10 03 (pendiente validar soporte OEM).",
                    ),
                    (
                        "ssangyong_musso_2022_d22dtr",
                        "musso_uds_dtc_read",
                        "Lectura UDS DTCs (Servicio 19 02 AF)",
                        "dtc",
                        "ECM",
                        "dtc_read",
                        ["1902AF"],
                        [],
                        "read_only",
                        "unverified",
                        "Lectura de DTCs extendidos ISO 14229 con máscara de disponibilidad AF.",
                    ),
                    (
                        "ssangyong_musso_2022_d22dtr",
                        "musso_thermal_check",
                        "Control Térmico y Purgado Musso",
                        "live_presets",
                        "ECM",
                        "live_preset",
                        [],
                        ["0105", "0167", "015C", "016B", "011F", "010C", "0142", "ATRV"],
                        "read_only",
                        "verified",
                        "Monitoreo de refrigerante, aceite, enfriador EGR y voltaje tras mantenimiento.",
                    ),
                    (
                        "ssangyong_musso_2022_d22dtr",
                        "musso_air_boost_check",
                        "Chequeo Admisión, Turbo y EGR Musso",
                        "live_presets",
                        "ECM",
                        "live_preset",
                        [],
                        ["010B", "0133", "0170_CMD", "0170_ACT", "0171", "0110", "012C", "012D", "0177", "010F"],
                        "read_only",
                        "verified",
                        "Comparativa boost comandado vs real, actuador VGT, MAF y error EGR.",
                    ),
                    (
                        "ssangyong_musso_2022_d22dtr",
                        "musso_fuel_rail_check",
                        "Chequeo Common Rail D22DTR",
                        "live_presets",
                        "ECM",
                        "live_preset",
                        [],
                        ["010C", "0123", "0149", "015E", "0162", "0163", "0104"],
                        "read_only",
                        "verified",
                        "Supervisión de presión en riel común, caudal L/h y torque D22DTR.",
                    ),
                    (
                        "ssangyong_musso_2022_d22dtr",
                        "musso_aftertreatment_check",
                        "Chequeo Postratamiento DPF Musso",
                        "live_presets",
                        "ECM",
                        "live_preset",
                        [],
                        ["017A", "017C_IN", "017C_OUT", "018C", "0178", "0175"],
                        "read_only",
                        "verified",
                        "Presión diferencial DPF (kPa), EGT entrada/salida y sonda Lambda banda ancha.",
                    ),
                ]
                for f in functions_seed:
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO vehicle_functions
                        (vehicle_slug, code, name, category, module_code, function_type,
                         commands_json, watch_ids_json, safety_level, validation_status, description)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            f[0], f[1], f[2], f[3], f[4], f[5],
                            json.dumps(f[6], ensure_ascii=False),
                            json.dumps(f[7], ensure_ascii=False),
                            f[8], f[9], f[10],
                        ),
                    )

                # Actualizar funciones built-in ampliadas si ya existían en BD previa
                builtin_updates = [
                    (
                        "generic_obd2",
                        "ecu_identification",
                        json.dumps(["0902", "0904", "0906", "0908", "090A"], ensure_ascii=False),
                        json.dumps([], ensure_ascii=False),
                        "Lee VIN, Calibración ID, CVN (0906), IPT (0908) y nombre de ECU usando SAE J1979 Modo 09.",
                    ),
                    (
                        "generic_gasoline",
                        "live_fuel_ignition",
                        json.dumps([], ensure_ascii=False),
                        json.dumps(["0103", "010C", "0104", "0105", "0106", "0107", "010E", "0114", "0124", "010B", "0110", "0111", "0149", "012F", "0142"], ensure_ascii=False),
                        "Preset de telemetría en vivo orientado a motores a gasolina (trims, encendido, O2 y carga).",
                    ),
                ]
                for v_slug, fn_code, cmds_j, watch_j, desc in builtin_updates:
                    conn.execute(
                        """
                        UPDATE vehicle_functions
                        SET commands_json = ?, watch_ids_json = ?, description = ?
                        WHERE vehicle_slug = ? AND code = ?
                        """,
                        (cmds_j, watch_j, desc, v_slug, fn_code),
                    )

                # 6. Conexiones por defecto (agnósticas de vehículo para favorecer auto-detección)
                connections_seed = [
                    ("Wi-Fi ELM327 (192.168.0.10:35000)", "wifi_tcp", "192.168.0.10", 35000, None, None, None, 1, "{}"),
                    ("Demo / Replay", "demo", "demo", 0, None, None, None, 0, "{}"),
                    ("WebSerial USB", "webserial", None, None, 38400, None, None, 0, "{}"),
                    ("WebBluetooth BLE", "webbluetooth", None, None, None, "V-LINK", None, 0, "{}"),
                ]
                for c in connections_seed:
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO connections
                        (name, transport, host, port, baud_rate, device_filter,
                         vehicle_slug, is_default, config_json, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (*c, now),
                    )

                # 7. Configuraciones declarativas por familia + migración de custom_views.json
                views_payload = None
                if views_path and os.path.exists(views_path):
                    try:
                        with open(views_path, "r", encoding="utf-8") as fh:
                            loaded = json.load(fh)
                            if isinstance(loaded, list):
                                views_payload = loaded
                    except Exception:
                        views_payload = None

                if views_payload is None:
                    views_payload = _DIESEL_CUSTOM_VIEWS

                configs_seed = [
                    ("generic_obd2", "custom_views", DEFAULT_CUSTOM_VIEWS),
                    ("generic_obd2", "default_watch_ids", _DEFAULT_WATCH_IDS_BY_PROFILE["generic_obd2"]),
                    ("generic_obd2", "checklists", _CHECKLISTS_BY_PROFILE["generic_obd2"]),
                    ("generic_gasoline", "custom_views", _GASOLINE_CUSTOM_VIEWS),
                    ("generic_gasoline", "default_watch_ids", _DEFAULT_WATCH_IDS_BY_PROFILE["generic_gasoline"]),
                    ("generic_gasoline", "checklists", _CHECKLISTS_BY_PROFILE["generic_gasoline"]),
                    ("generic_diesel", "custom_views", _DIESEL_CUSTOM_VIEWS),
                    ("generic_diesel", "default_watch_ids", _DEFAULT_WATCH_IDS_BY_PROFILE["generic_diesel"]),
                    ("generic_diesel", "checklists", _CHECKLISTS_BY_PROFILE["generic_diesel"]),
                    ("generic_diesel", "dpf", _DEFAULT_DPF_CONFIG),
                    ("ssangyong_musso_2022_d22dtr", "custom_views", views_payload),
                    (
                        "ssangyong_musso_2022_d22dtr",
                        "dpf",
                        {
                            **_DEFAULT_DPF_CONFIG,
                            "temp_regen_active": 560,
                            "regen_temp_min_c": 560,
                            "temp_critical": 760,
                            "dp_idle_warn": 20,
                            "dp_load_warn": 45,
                        },
                    ),
                ]
                for cfg_slug, cfg_key, cfg_val in configs_seed:
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO vehicle_configs
                        (vehicle_slug, config_key, config_json, updated_at)
                        VALUES (?, ?, ?, ?)
                        """,
                        (
                            cfg_slug,
                            cfg_key,
                            json.dumps(cfg_val, ensure_ascii=False),
                            now,
                        ),
                    )
                # Migrate legacy seeded DPF configs that still point soot_sensor_id to 018C or use old mbar thresholds
                for row in conn.execute(
                    "SELECT vehicle_slug, config_json FROM vehicle_configs WHERE config_key = 'dpf'"
                ).fetchall():
                    try:
                        cfg_obj = json.loads(row["config_json"])
                    except (TypeError, ValueError):
                        continue
                    if not isinstance(cfg_obj, dict):
                        continue
                    changed = False
                    if row["vehicle_slug"] in ("generic_diesel", "ssangyong_musso_2022_d22dtr"):
                        if cfg_obj.get("soot_sensor_id") == "018C" and cfg_obj.get("soot_pid") in ("018C", None, ""):
                            cfg_obj["soot_sensor_id"] = ""
                            cfg_obj["soot_pid"] = ""
                            changed = True
                        if cfg_obj.get("dp_load_warn") in (75, 80, 90) and cfg_obj.get("dp_idle_warn") in (18, 20):
                            cfg_obj["dp_idle_warn"] = 20
                            cfg_obj["dp_load_warn"] = 45
                            changed = True
                    if changed:
                        conn.execute(
                            "UPDATE vehicle_configs SET config_json = ?, updated_at = ? WHERE vehicle_slug = ? AND config_key = 'dpf'",
                            (json.dumps(cfg_obj, ensure_ascii=False), now, row["vehicle_slug"]),
                        )

    def get_active_vehicle_slug(self):
        with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT slug FROM vehicles WHERE is_active = 1 LIMIT 1"
                ).fetchone()
                if row:
                    return row["slug"]
                first = conn.execute("SELECT slug FROM vehicles LIMIT 1").fetchone()
                return first["slug"] if first else "generic_obd2"

    def set_active_vehicle(self, slug):
        with self._lock:
            with self._connect() as conn:
                exists = conn.execute(
                    "SELECT slug FROM vehicles WHERE slug = ?", (slug,)
                ).fetchone()
                if not exists:
                    return False
                conn.execute("UPDATE vehicles SET is_active = 0")
                conn.execute(
                    "UPDATE vehicles SET is_active = 1, updated_at = ? WHERE slug = ?",
                    (_utc_now(), slug),
                )
                return True

    def list_vehicles(self):
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    "SELECT * FROM vehicles ORDER BY is_builtin DESC, slug ASC"
                ).fetchall()
                return [dict(r) for r in rows]

    def get_vehicle(self, slug):
        with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT * FROM vehicles WHERE slug = ?", (slug,)
                ).fetchone()
                return _row_to_dict(row)

    def resolve_vehicle_profile(self, slug):
        """
        Resuelve un perfil completo caminando la cadena `extends_slug` de raíz a hijo.
        Combina módulos, señales, funciones y configuraciones (el hijo sobrescribe al padre).
        """
        with self._lock:
            with self._connect() as conn:
                chain = []
                visited = set()
                curr_slug = slug
                while curr_slug:
                    if curr_slug in visited:
                        raise ValueError(f"Ciclo de herencia detectado en perfil '{curr_slug}'")
                    visited.add(curr_slug)
                    row = conn.execute(
                        "SELECT * FROM vehicles WHERE slug = ?", (curr_slug,)
                    ).fetchone()
                    if not row:
                        if not chain:
                            return None
                        break
                    chain.append(dict(row))
                    curr_slug = row["extends_slug"]

                chain.reverse()  # raíz -> ... -> hijo
                target = dict(chain[-1])

                modules_map = {}
                signals_map = {}
                functions_map = {}
                configs_map = {}

                for ancestor in chain:
                    a_slug = ancestor["slug"]

                    for m in conn.execute(
                        "SELECT * FROM vehicle_modules WHERE vehicle_slug = ? ORDER BY id ASC",
                        (a_slug,),
                    ).fetchall():
                        md = dict(m)
                        if not md.get("bus_protocol"):
                            md["bus_protocol"] = self._infer_bus_protocol(
                                md.get("protocol"), md.get("tx_id"), md.get("can_baud")
                            )
                        md["inherited_from"] = a_slug
                        modules_map[md["code"]] = md

                    for s in conn.execute(
                        "SELECT * FROM signals WHERE vehicle_slug = ? ORDER BY id ASC",
                        (a_slug,),
                    ).fetchall():
                        sd = dict(s)
                        sd["signed"] = bool(sd["signed"])
                        if sd.get("enum_map"):
                            try:
                                sd["enum_map"] = json.loads(sd["enum_map"])
                            except Exception:
                                pass
                        sd["inherited_from"] = a_slug
                        signals_map[sd["signal_key"]] = sd

                    for f in conn.execute(
                        "SELECT * FROM vehicle_functions WHERE vehicle_slug = ? ORDER BY id ASC",
                        (a_slug,),
                    ).fetchall():
                        fd = dict(f)
                        fd["commands"] = json.loads(fd.get("commands_json") or "[]")
                        fd["watch_ids"] = json.loads(fd.get("watch_ids_json") or "[]")
                        fd["inherited_from"] = a_slug
                        functions_map[fd["code"]] = fd

                    for c in conn.execute(
                        "SELECT * FROM vehicle_configs WHERE vehicle_slug = ? ORDER BY id ASC",
                        (a_slug,),
                    ).fetchall():
                        cd = dict(c)
                        try:
                            val = json.loads(cd["config_json"])
                        except Exception:
                            val = cd["config_json"]
                        configs_map[cd["config_key"]] = {
                            "config_key": cd["config_key"],
                            "value": val,
                            "updated_at": cd["updated_at"],
                            "inherited_from": a_slug,
                        }

                target["inheritance_chain"] = [a["slug"] for a in chain]
                target["modules"] = list(modules_map.values())
                target["signals"] = list(signals_map.values())
                target["functions"] = list(functions_map.values())
                target["configs"] = {k: v["value"] for k, v in configs_map.items()}
                target["configs_meta"] = list(configs_map.values())
                return target

    def create_vehicle(self, data):
        now = _utc_now()
        slug = str(data.get("slug", "")).strip()
        if not slug:
            raise ValueError("El campo 'slug' es obligatorio")
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO vehicles
                    (slug, name, make, model, year, engine, fuel_type, vin_pattern, extends_slug,
                     default_protocol, description, is_builtin, is_active, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        slug,
                        data.get("name") or slug,
                        data.get("make"),
                        data.get("model"),
                        data.get("year"),
                        data.get("engine"),
                        data.get("fuel_type", "universal"),
                        data.get("vin_pattern"),
                        data.get("extends_slug"),
                        data.get("default_protocol", "obd2_j1979"),
                        data.get("description", ""),
                        1 if data.get("is_builtin") else 0,
                        1 if data.get("is_active") else 0,
                        now,
                        now,
                    ),
                )
        return self.resolve_vehicle_profile(slug)

    def update_vehicle(self, slug, data):
        now = _utc_now()
        if "extends_slug" in data:
            ext = data["extends_slug"] or None
            if ext == slug:
                raise ValueError("Un perfil no puede heredarse a sí mismo")
            data = {**data, "extends_slug": ext}
        allowed = (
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
        )
        sets = []
        vals = []
        for field in allowed:
            if field in data:
                sets.append(f"{field} = ?")
                vals.append(data[field])

        with self._lock:
            if "extends_slug" in data and data["extends_slug"]:
                visited = {slug}
                curr = data["extends_slug"]
                with self._connect() as conn:
                    while curr:
                        if curr in visited:
                            raise ValueError(f"Ciclo de herencia detectado en perfil '{curr}'")
                        visited.add(curr)
                        row = conn.execute(
                            "SELECT extends_slug FROM vehicles WHERE slug = ?",
                            (curr,),
                        ).fetchone()
                        if not row:
                            raise ValueError(f"El perfil padre '{curr}' no existe")
                        curr = row["extends_slug"]

            if sets:
                sets.append("updated_at = ?")
                vals.append(now)
                vals.append(slug)
                with self._connect() as conn:
                    cur = conn.execute(
                        f"UPDATE vehicles SET {', '.join(sets)} WHERE slug = ?",
                        vals,
                    )
                    if cur.rowcount == 0:
                        return None
            elif not self.get_vehicle(slug):
                return None

            if isinstance(data.get("dpf"), dict):
                self.upsert_config(slug, "dpf", data["dpf"])
        return self.resolve_vehicle_profile(slug)

    def upsert_vehicle(self, data):
        slug = str((data or {}).get("slug", "")).strip()
        if not slug:
            raise ValueError("El campo 'slug' es obligatorio")
        with self._lock:
            if self.get_vehicle(slug):
                return self.update_vehicle(slug, data)
            return self.create_vehicle(data)

    def delete_vehicle(self, slug):
        with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT slug, is_builtin, is_active FROM vehicles WHERE slug = ?",
                    (slug,),
                ).fetchone()
                if not row:
                    return False, "Vehículo no encontrado"
                if slug == "generic_obd2":
                    return False, "No se puede eliminar el perfil raíz 'generic_obd2'"
                conn.execute("DELETE FROM vehicles WHERE slug = ?", (slug,))
                if row["is_active"]:
                    conn.execute(
                        "UPDATE vehicles SET is_active = 1 WHERE slug = 'generic_obd2'"
                    )
                return True, "Vehículo eliminado"

    def clone_vehicle(self, source_slug, new_slug, name=None, extends_slug=None, copy_items=False, vin_pattern=None):
        with self._lock:
            src = self.get_vehicle(source_slug)
            if not src:
                raise ValueError(f"Vehículo origen '{source_slug}' no encontrado")
            now = _utc_now()
            target_extends = extends_slug if extends_slug is not None else source_slug
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO vehicles
                    (slug, name, make, model, year, engine, fuel_type, vin_pattern, extends_slug,
                     default_protocol, description, is_builtin, is_active, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
                    """,
                    (
                        new_slug,
                        name or f"{src['name']} (Copia)",
                        src.get("make"),
                        src.get("model"),
                        src.get("year"),
                        src.get("engine"),
                        src.get("fuel_type", "universal"),
                        vin_pattern,
                        target_extends,
                        src.get("default_protocol", "obd2_j1979"),
                        src.get("description", ""),
                        now,
                        now,
                    ),
                )
                if copy_items:
                    for m in conn.execute(
                        "SELECT * FROM vehicle_modules WHERE vehicle_slug = ?", (source_slug,)
                    ).fetchall():
                        conn.execute(
                            """
                            INSERT INTO vehicle_modules
                            (vehicle_slug, code, name, tx_id, rx_id, protocol, bus_protocol, session_cmd,
                             keepalive_cmd, discovery_status, can_baud, notes)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                new_slug, m["code"], m["name"], m["tx_id"], m["rx_id"],
                                m["protocol"], m["bus_protocol"] or "ATSP6",
                                m["session_cmd"], m["keepalive_cmd"],
                                m["discovery_status"], m["can_baud"], m["notes"],
                            ),
                        )
                    for s in conn.execute(
                        "SELECT * FROM signals WHERE vehicle_slug = ?", (source_slug,)
                    ).fetchall():
                        conn.execute(
                            """
                            INSERT INTO signals
                            (vehicle_slug, signal_key, module_code, command, response_prefix,
                             name, short_name, unit, category, min_val, max_val,
                             warn_low, crit_low, warn_high, crit_high, description,
                             bix, bit_len, endian, signed, mul, div, add_offset,
                             round_digits, min_bytes, enum_map, special_decoder,
                             validation_status, access_mode, source)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                                    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                new_slug, s["signal_key"], s["module_code"], s["command"],
                                s["response_prefix"], s["name"], s["short_name"], s["unit"],
                                s["category"], s["min_val"], s["max_val"], s["warn_low"],
                                s["crit_low"], s["warn_high"], s["crit_high"], s["description"],
                                s["bix"], s["bit_len"], s["endian"], s["signed"], s["mul"],
                                s["div"], s["add_offset"], s["round_digits"], s["min_bytes"],
                                s["enum_map"], s["special_decoder"], s["validation_status"],
                                s["access_mode"], s["source"],
                            ),
                        )
            return self.resolve_vehicle_profile(new_slug)

    @staticmethod
    def _infer_bus_protocol(protocol, tx_id, can_baud=500):
        return _resolve_bus_protocol({"protocol": protocol, "tx_id": tx_id, "can_baud": can_baud})

    # --- Módulos ---
    def upsert_module(self, vehicle_slug, data):
        proto = data.get("protocol", "obd2_j1979")
        tx_id = str(data.get("tx_id", "7DF")).upper()
        can_baud = int(data.get("can_baud", 500))
        bus_proto = str(
            data.get("bus_protocol") or self._infer_bus_protocol(proto, tx_id, can_baud)
        ).strip().upper()
        if bus_proto not in BUS_PROTOCOLS:
            bus_proto = self._infer_bus_protocol(proto, tx_id, can_baud)

        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO vehicle_modules
                    (vehicle_slug, code, name, tx_id, rx_id, protocol, bus_protocol, session_cmd,
                     keepalive_cmd, discovery_status, can_baud, notes)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(vehicle_slug, code) DO UPDATE SET
                        name = excluded.name,
                        tx_id = excluded.tx_id,
                        rx_id = excluded.rx_id,
                        protocol = excluded.protocol,
                        bus_protocol = excluded.bus_protocol,
                        session_cmd = excluded.session_cmd,
                        keepalive_cmd = excluded.keepalive_cmd,
                        discovery_status = excluded.discovery_status,
                        can_baud = excluded.can_baud,
                        notes = excluded.notes
                    """,
                    (
                        vehicle_slug,
                        str(data["code"]).upper(),
                        data.get("name", data["code"]),
                        tx_id,
                        str(data.get("rx_id", "7E8")).upper(),
                        proto,
                        bus_proto,
                        data.get("session_cmd"),
                        data.get("keepalive_cmd"),
                        data.get("discovery_status", "assumed"),
                        can_baud,
                        data.get("notes"),
                    ),
                )
                row = conn.execute(
                    "SELECT * FROM vehicle_modules WHERE vehicle_slug = ? AND code = ?",
                    (vehicle_slug, str(data["code"]).upper()),
                ).fetchone()
                return dict(row)

    def update_module(self, vehicle_slug, code, data):
        target_code = str(code or "").strip().upper()
        if not target_code:
            return None
        with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT * FROM vehicle_modules WHERE vehicle_slug = ? AND code = ?",
                    (vehicle_slug, target_code),
                ).fetchone()
            base = dict(row) if row else None
            if base is None:
                profile = self.resolve_vehicle_profile(vehicle_slug)
                if not profile:
                    return None
                base = next(
                    (
                        dict(m)
                        for m in profile.get("modules", [])
                        if str(m.get("code", "")).upper() == target_code
                    ),
                    None,
                )
                if base is None:
                    return None
            merged = dict(base)
            merged.update(data or {})
            merged["code"] = target_code
            merged.pop("id", None)
            merged.pop("inherited_from", None)
            return self.upsert_module(vehicle_slug, merged)

    def delete_module(self, vehicle_slug, code):
        with self._lock:
            with self._connect() as conn:
                cur = conn.execute(
                    "DELETE FROM vehicle_modules WHERE vehicle_slug = ? AND code = ?",
                    (vehicle_slug, str(code).upper()),
                )
                return cur.rowcount > 0

    # --- Señales ---
    def upsert_signal(self, vehicle_slug, data):
        enum_map_val = data.get("enum_map")
        if isinstance(enum_map_val, dict):
            enum_map_val = json.dumps(enum_map_val, ensure_ascii=False)
        sig_key = str(data.get("signal_key") or data.get("id") or "").strip()
        if not sig_key:
            raise ValueError("El campo 'signal_key' es obligatorio")
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO signals
                    (vehicle_slug, signal_key, module_code, command, response_prefix,
                     name, short_name, unit, category, min_val, max_val,
                     warn_low, crit_low, warn_high, crit_high, description,
                     bix, bit_len, endian, signed, mul, div, add_offset,
                     round_digits, min_bytes, enum_map, special_decoder,
                     validation_status, access_mode, source)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(vehicle_slug, signal_key) DO UPDATE SET
                        module_code = excluded.module_code,
                        command = excluded.command,
                        response_prefix = excluded.response_prefix,
                        name = excluded.name,
                        short_name = excluded.short_name,
                        unit = excluded.unit,
                        category = excluded.category,
                        min_val = excluded.min_val,
                        max_val = excluded.max_val,
                        warn_low = excluded.warn_low,
                        crit_low = excluded.crit_low,
                        warn_high = excluded.warn_high,
                        crit_high = excluded.crit_high,
                        description = excluded.description,
                        bix = excluded.bix,
                        bit_len = excluded.bit_len,
                        endian = excluded.endian,
                        signed = excluded.signed,
                        mul = excluded.mul,
                        div = excluded.div,
                        add_offset = excluded.add_offset,
                        round_digits = excluded.round_digits,
                        min_bytes = excluded.min_bytes,
                        enum_map = excluded.enum_map,
                        special_decoder = excluded.special_decoder,
                        validation_status = excluded.validation_status,
                        access_mode = excluded.access_mode,
                        source = excluded.source
                    """,
                    (
                        vehicle_slug,
                        sig_key,
                        data.get("module_code", "ECM"),
                        data.get("command", sig_key),
                        data.get("response_prefix"),
                        data.get("name", sig_key),
                        data.get("short_name") or data.get("short") or sig_key,
                        data.get("unit", ""),
                        data.get("category", "general"),
                        data.get("min_val", data.get("min", 0)),
                        data.get("max_val", data.get("max", 100)),
                        data.get("warn_low"),
                        data.get("crit_low"),
                        data.get("warn_high"),
                        data.get("crit_high"),
                        data.get("description", ""),
                        int(data.get("bix", 0)),
                        int(data.get("bit_len", 8)),
                        data.get("endian", "big"),
                        1 if data.get("signed") else 0,
                        float(data.get("mul", 1.0)),
                        float(data.get("div", 1.0)),
                        float(data.get("add_offset", 0.0)),
                        data.get("round_digits"),
                        int(data.get("min_bytes", 1)),
                        enum_map_val,
                        data.get("special_decoder"),
                        data.get("validation_status", "unverified"),
                        data.get("access_mode", "read_only"),
                        data.get("source", "user"),
                    ),
                )
                row = conn.execute(
                    "SELECT * FROM signals WHERE vehicle_slug = ? AND signal_key = ?",
                    (vehicle_slug, sig_key),
                ).fetchone()
                return dict(row)

    def update_signal(self, vehicle_slug, signal_ref, data):
        with self._lock:
            with self._connect() as conn:
                if str(signal_ref).isdigit():
                    row = conn.execute(
                        "SELECT * FROM signals WHERE vehicle_slug = ? AND id = ?",
                        (vehicle_slug, int(signal_ref)),
                    ).fetchone()
                else:
                    row = conn.execute(
                        "SELECT * FROM signals WHERE vehicle_slug = ? AND signal_key = ?",
                        (vehicle_slug, str(signal_ref)),
                    ).fetchone()
            base = dict(row) if row else None
            if base is None:
                profile = self.resolve_vehicle_profile(vehicle_slug)
                if not profile:
                    return None
                ref_str = str(signal_ref)
                base = next(
                    (
                        dict(s)
                        for s in profile.get("signals", [])
                        if s.get("signal_key") == ref_str or (ref_str.isdigit() and str(s.get("id")) == ref_str)
                    ),
                    None,
                )
                if base is None:
                    return None
            merged = dict(base)
            merged.update(data or {})
            merged["signal_key"] = base["signal_key"]
            merged.pop("id", None)
            merged.pop("inherited_from", None)
            return self.upsert_signal(vehicle_slug, merged)

    def delete_signal(self, vehicle_slug, signal_ref):
        with self._lock:
            with self._connect() as conn:
                if str(signal_ref).isdigit():
                    cur = conn.execute(
                        "DELETE FROM signals WHERE vehicle_slug = ? AND id = ?",
                        (vehicle_slug, int(signal_ref)),
                    )
                else:
                    cur = conn.execute(
                        "DELETE FROM signals WHERE vehicle_slug = ? AND signal_key = ?",
                        (vehicle_slug, str(signal_ref)),
                    )
                return cur.rowcount > 0

    def record_captured_dids(self, vehicle_slug, module_code, hits):
        """
        Registra DIDs 22xxxx positivos descubiertos durante un barrido read-only con
        `validation_status='captured'`, `access_mode='read_only'` y `source='did_sweep'`.
        Nunca sobrescribe señales existentes con `validation_status='verified'`.
        """
        profile = self.resolve_vehicle_profile(vehicle_slug)
        if not profile:
            raise ValueError(f"Vehículo '{vehicle_slug}' no encontrado")

        mod_code = str(module_code or "ECM").strip().upper()
        resolved_by_key = {s["signal_key"]: s for s in profile.get("signals", [])}

        inserted = []
        updated = []
        skipped_verified = []
        saved_signals = []

        with self._lock:
            with self._connect() as conn:
                direct_rows = {
                    r["signal_key"]: dict(r)
                    for r in conn.execute(
                        "SELECT signal_key, module_code, validation_status FROM signals WHERE vehicle_slug = ?",
                        (vehicle_slug,),
                    ).fetchall()
                }

                for hit in hits or []:
                    if not isinstance(hit, dict):
                        continue
                    raw_did = str(hit.get("did") or "").strip().upper().replace("0X", "")
                    if not raw_did:
                        cmd_raw = str(hit.get("command") or "").strip().upper()
                        if cmd_raw.startswith("22") and len(cmd_raw) == 6:
                            raw_did = cmd_raw[2:]
                    if len(raw_did) != 4:
                        continue

                    cmd = f"22{raw_did}"
                    existing_cmd = direct_rows.get(cmd) or resolved_by_key.get(cmd)
                    if existing_cmd and str(existing_cmd.get("module_code") or "").upper() != mod_code:
                        sig_key = f"{mod_code}_{cmd}"
                    else:
                        sig_key = cmd

                    existing = direct_rows.get(sig_key) or resolved_by_key.get(sig_key)
                    if existing and existing.get("validation_status") == "verified":
                        skipped_verified.append(sig_key)
                        continue

                    ident_meta = ISO14229_IDENT_DIDS.get(raw_did)
                    ascii_prev = str(hit.get("ascii_preview") or "").strip()
                    payload_hex = str(hit.get("payload_hex") or "").strip()
                    try:
                        byte_len = max(
                            1,
                            int(hit.get("byte_length") or (len(payload_hex.split()) if payload_hex else 1)),
                        )
                    except (TypeError, ValueError):
                        byte_len = 1

                    is_ascii = bool(ident_meta and ident_meta.get("mode") == "ascii") or (
                        bool(ascii_prev) and len(ascii_prev) >= max(3, byte_len - 1) and ascii_prev.isprintable()
                    )
                    name = ident_meta["label"] if ident_meta else f"DID {raw_did} ({mod_code})"
                    short_name = raw_did
                    category = "identification" if raw_did.startswith("F1") else "general"
                    sample_txt = ascii_prev or payload_hex
                    desc = f"DID {raw_did} capturado en barrido read-only ({mod_code})."
                    if sample_txt:
                        desc += f" Muestra: {sample_txt}"

                    special_decoder = "ascii" if is_ascii else None
                    bit_len = 0 if is_ascii else min(32, byte_len * 8)
                    max_val = 0 if is_ascii else float((1 << min(16, bit_len)) - 1)
                    resp_pref = f"62{raw_did}"

                    was_direct = sig_key in direct_rows
                    conn.execute(
                        """
                        INSERT INTO signals
                        (vehicle_slug, signal_key, module_code, command, response_prefix,
                         name, short_name, unit, category, min_val, max_val,
                         description, bix, bit_len, endian, signed, mul, div, add_offset,
                         round_digits, min_bytes, enum_map, special_decoder,
                         validation_status, access_mode, source)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(vehicle_slug, signal_key) DO UPDATE SET
                            module_code = excluded.module_code,
                            command = excluded.command,
                            response_prefix = excluded.response_prefix,
                            name = excluded.name,
                            short_name = excluded.short_name,
                            category = excluded.category,
                            description = excluded.description,
                            bit_len = excluded.bit_len,
                            min_bytes = excluded.min_bytes,
                            special_decoder = excluded.special_decoder,
                            validation_status = 'captured',
                            access_mode = 'read_only',
                            source = 'did_sweep'
                        WHERE signals.validation_status != 'verified'
                        """,
                        (
                            vehicle_slug,
                            sig_key,
                            mod_code,
                            cmd,
                            resp_pref,
                            name,
                            short_name,
                            "",
                            category,
                            0,
                            max_val,
                            desc,
                            0,
                            bit_len,
                            "big",
                            0,
                            1.0,
                            1.0,
                            0.0,
                            None,
                            byte_len,
                            None,
                            special_decoder,
                            "captured",
                            "read_only",
                            "did_sweep",
                        ),
                    )
                    row = conn.execute(
                        "SELECT * FROM signals WHERE vehicle_slug = ? AND signal_key = ?",
                        (vehicle_slug, sig_key),
                    ).fetchone()
                    if row:
                        row_dict = dict(row)
                        saved_signals.append(row_dict)
                        direct_rows[sig_key] = row_dict
                        if was_direct:
                            updated.append(sig_key)
                        else:
                            inserted.append(sig_key)

        return {
            "ok": True,
            "vehicle_slug": vehicle_slug,
            "module_code": mod_code,
            "inserted": inserted,
            "updated": updated,
            "skipped_verified": skipped_verified,
            "saved_signals": saved_signals,
        }

    # --- Funciones ---
    def upsert_function(self, vehicle_slug, data):
        code = str(data.get("code", "")).strip()
        if not code:
            raise ValueError("El campo 'code' es obligatorio")
        cmds = data.get("commands", [])
        watch = data.get("watch_ids", [])
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO vehicle_functions
                    (vehicle_slug, code, name, category, module_code, function_type,
                     commands_json, watch_ids_json, safety_level, validation_status, description)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(vehicle_slug, code) DO UPDATE SET
                        name = excluded.name,
                        category = excluded.category,
                        module_code = excluded.module_code,
                        function_type = excluded.function_type,
                        commands_json = excluded.commands_json,
                        watch_ids_json = excluded.watch_ids_json,
                        safety_level = excluded.safety_level,
                        validation_status = excluded.validation_status,
                        description = excluded.description
                    """,
                    (
                        vehicle_slug,
                        code,
                        data.get("name", code),
                        data.get("category", "diagnostics"),
                        data.get("module_code", "ECM"),
                        data.get("function_type", "preset"),
                        json.dumps(cmds, ensure_ascii=False),
                        json.dumps(watch, ensure_ascii=False),
                        data.get("safety_level", "read_only"),
                        data.get("validation_status", "unverified"),
                        data.get("description", ""),
                    ),
                )
                row = conn.execute(
                    "SELECT * FROM vehicle_functions WHERE vehicle_slug = ? AND code = ?",
                    (vehicle_slug, code),
                ).fetchone()
                res = dict(row)
                res["commands"] = json.loads(res["commands_json"])
                res["watch_ids"] = json.loads(res["watch_ids_json"])
                return res

    def delete_function(self, vehicle_slug, code):
        target_code = str(code or "").strip()
        if not target_code:
            return False
        with self._lock:
            with self._connect() as conn:
                cur = conn.execute(
                    "DELETE FROM vehicle_functions WHERE vehicle_slug = ? AND code = ?",
                    (vehicle_slug, target_code),
                )
                return cur.rowcount > 0

    # --- Configuraciones ---
    def upsert_config(self, vehicle_slug, config_key, value):
        now = _utc_now()
        payload = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO vehicle_configs (vehicle_slug, config_key, config_json, updated_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(vehicle_slug, config_key) DO UPDATE SET
                        config_json = excluded.config_json,
                        updated_at = excluded.updated_at
                    """,
                    (vehicle_slug, config_key, payload, now),
                )
                return {"vehicle_slug": vehicle_slug, "config_key": config_key, "value": value, "updated_at": now}

    def delete_config(self, vehicle_slug, config_key):
        target_key = str(config_key or "").strip()
        if not target_key:
            return False
        with self._lock:
            with self._connect() as conn:
                cur = conn.execute(
                    "DELETE FROM vehicle_configs WHERE vehicle_slug = ? AND config_key = ?",
                    (vehicle_slug, target_key),
                )
                return cur.rowcount > 0

    # --- Conexiones ---
    def list_connections(self):
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    "SELECT * FROM connections ORDER BY is_default DESC, id ASC"
                ).fetchall()
                res = []
                for r in rows:
                    d = dict(r)
                    try:
                        d["config"] = json.loads(d.get("config_json") or "{}")
                    except Exception:
                        d["config"] = {}
                    res.append(d)
                return res

    def upsert_connection(self, data):
        now = _utc_now()
        name = str(data.get("name", "")).strip()
        if not name and not data.get("id"):
            raise ValueError("El campo 'name' es obligatorio")
        cfg = data.get("config", {})
        cfg_json = cfg if isinstance(cfg, str) else json.dumps(cfg, ensure_ascii=False)
        with self._lock:
            with self._connect() as conn:
                if data.get("id"):
                    conn_id = int(data["id"])
                    existing = conn.execute("SELECT * FROM connections WHERE id = ?", (conn_id,)).fetchone()
                    if not existing:
                        return None
                    existing_d = dict(existing)
                    eff_name = name or existing_d["name"]
                    if not eff_name:
                        raise ValueError("El campo 'name' es obligatorio")
                    eff_cfg_json = cfg_json if ("config" in data or "config_json" in data) else (existing_d.get("config_json") or "{}")
                    if data.get("is_default"):
                        conn.execute("UPDATE connections SET is_default = 0")
                    conn.execute(
                        """
                        UPDATE connections SET
                            name = ?, transport = ?, host = ?, port = ?, baud_rate = ?,
                            device_filter = ?, vehicle_slug = ?, is_default = ?, config_json = ?
                        WHERE id = ?
                        """,
                        (
                            eff_name,
                            data.get("transport", existing_d["transport"]),
                            data.get("host", existing_d["host"]),
                            data.get("port", existing_d["port"]),
                            data.get("baud_rate", existing_d["baud_rate"]),
                            data.get("device_filter", existing_d["device_filter"]),
                            data.get("vehicle_slug", existing_d["vehicle_slug"]),
                            1 if data.get("is_default", existing_d["is_default"]) else 0,
                            eff_cfg_json,
                            conn_id,
                        ),
                    )
                    row = conn.execute("SELECT * FROM connections WHERE id = ?", (conn_id,)).fetchone()
                else:
                    if data.get("is_default"):
                        conn.execute("UPDATE connections SET is_default = 0")
                    conn.execute(
                        """
                        INSERT INTO connections
                        (name, transport, host, port, baud_rate, device_filter,
                         vehicle_slug, is_default, config_json, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(name) DO UPDATE SET
                            transport = excluded.transport,
                            host = excluded.host,
                            port = excluded.port,
                            baud_rate = excluded.baud_rate,
                            device_filter = excluded.device_filter,
                            vehicle_slug = excluded.vehicle_slug,
                            is_default = excluded.is_default,
                            config_json = excluded.config_json
                        """,
                        (
                            name,
                            data.get("transport", "wifi_tcp"),
                            data.get("host"),
                            data.get("port"),
                            data.get("baud_rate"),
                            data.get("device_filter"),
                            data.get("vehicle_slug"),
                            1 if data.get("is_default") else 0,
                            cfg_json,
                            now,
                        ),
                    )
                    row = conn.execute("SELECT * FROM connections WHERE name = ?", (name,)).fetchone()
                if not row:
                    return None
                res = dict(row)
                try:
                    res["config"] = json.loads(res.get("config_json") or "{}")
                except Exception:
                    res["config"] = {}
                return res

    def delete_connection(self, conn_id):
        with self._lock:
            with self._connect() as conn:
                cur = conn.execute("DELETE FROM connections WHERE id = ?", (int(conn_id),))
                return cur.rowcount > 0

    # --- Sesiones, Raw Bus Logs y Telemetría ---
    def create_session(self, vehicle_slug, mode, adapter_version=None, protocol=None, connection_id=None, vin=None):
        now = _utc_now()
        with self._lock:
            with self._connect() as conn:
                cur = conn.execute(
                    """
                    INSERT INTO diagnostic_sessions
                    (vehicle_slug, connection_id, mode, adapter_version, protocol, vin, status, started_at)
                    VALUES (?, ?, ?, ?, ?, ?, 'active', ?)
                    """,
                    (vehicle_slug, connection_id, mode, adapter_version, protocol, vin, now),
                )
                return cur.lastrowid

    def update_session_vin(self, session_id, vin, vehicle_slug=None):
        if not session_id:
            return False
        with self._lock:
            with self._connect() as conn:
                if vehicle_slug:
                    cur = conn.execute(
                        "UPDATE diagnostic_sessions SET vin = ?, vehicle_slug = ? WHERE id = ?",
                        (vin, vehicle_slug, int(session_id)),
                    )
                else:
                    cur = conn.execute(
                        "UPDATE diagnostic_sessions SET vin = ? WHERE id = ?",
                        (vin, int(session_id)),
                    )
                return cur.rowcount > 0

    def close_session(self, session_id, status="closed", summary=None):
        if not session_id:
            return
        now = _utc_now()
        summary_json = json.dumps(summary or {}, ensure_ascii=False)
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    UPDATE diagnostic_sessions
                    SET status = ?, ended_at = ?, summary_json = ?
                    WHERE id = ?
                    """,
                    (status, now, summary_json, int(session_id)),
                )

    def update_session(self, session_id, data):
        if not session_id:
            return None
        sid = int(session_id)
        payload = data or {}
        with self._lock:
            with self._connect() as conn:
                existing = conn.execute(
                    "SELECT * FROM diagnostic_sessions WHERE id = ?",
                    (sid,),
                ).fetchone()
                if not existing:
                    return None
                existing_d = dict(existing)

                sets = []
                vals = []
                if "vehicle_slug" in payload:
                    v_slug = str(payload["vehicle_slug"]).strip() if payload["vehicle_slug"] else None
                    if v_slug:
                        v_exists = conn.execute("SELECT 1 FROM vehicles WHERE slug = ?", (v_slug,)).fetchone()
                        if not v_exists:
                            raise ValueError(f"Vehículo '{v_slug}' no encontrado")
                    sets.append("vehicle_slug = ?")
                    vals.append(v_slug)

                if "vin" in payload:
                    vin_val = str(payload["vin"]).strip() if payload["vin"] else None
                    sets.append("vin = ?")
                    vals.append(vin_val)

                if "status" in payload and payload["status"]:
                    sets.append("status = ?")
                    vals.append(str(payload["status"]).strip())

                has_summary_update = (
                    "summary" in payload
                    or "summary_json" in payload
                    or "label" in payload
                    or "notes" in payload
                )
                if has_summary_update:
                    try:
                        summary_obj = json.loads(existing_d.get("summary_json") or "{}")
                        if not isinstance(summary_obj, dict):
                            summary_obj = {}
                    except Exception:
                        summary_obj = {}

                    if isinstance(payload.get("summary_json"), str):
                        try:
                            parsed_sj = json.loads(payload["summary_json"])
                            if isinstance(parsed_sj, dict):
                                summary_obj.update(parsed_sj)
                        except Exception:
                            pass
                    if isinstance(payload.get("summary"), dict):
                        summary_obj.update(payload["summary"])
                    if "label" in payload:
                        if payload["label"] is None or str(payload["label"]).strip() == "":
                            summary_obj.pop("label", None)
                        else:
                            summary_obj["label"] = str(payload["label"]).strip()
                    if "notes" in payload:
                        if payload["notes"] is None or str(payload["notes"]).strip() == "":
                            summary_obj.pop("notes", None)
                        else:
                            summary_obj["notes"] = str(payload["notes"]).strip()

                    sets.append("summary_json = ?")
                    vals.append(json.dumps(summary_obj, ensure_ascii=False))

                if sets:
                    vals.append(sid)
                    conn.execute(
                        f"UPDATE diagnostic_sessions SET {', '.join(sets)} WHERE id = ?",
                        vals,
                    )
            return self.get_session(sid)

    def delete_session(self, session_id):
        if not session_id:
            return False
        sid = int(session_id)
        with self._lock:
            with self._connect() as conn:
                conn.execute("DELETE FROM raw_bus_logs WHERE session_id = ?", (sid,))
                conn.execute("DELETE FROM telemetry_samples WHERE session_id = ?", (sid,))
                cur = conn.execute("DELETE FROM diagnostic_sessions WHERE id = ?", (sid,))
                return cur.rowcount > 0

    def log_raw_bus(
        self,
        session_id,
        command,
        raw_response,
        module_code=None,
        tx_id=None,
        rx_id=None,
        parsed=None,
        status="ok",
        direction="tx_rx",
        bus_protocol=None,
        dialect="elm",
    ):
        now_ts = datetime.now(timezone.utc).timestamp()
        iso_time = _utc_now()
        parsed_json = json.dumps(parsed, ensure_ascii=False, default=str) if parsed is not None else None
        eff_dialect = str(dialect or "elm").strip() or "elm"
        eff_bp = str(bus_protocol).strip().upper() if bus_protocol else None
        with self._lock:
            with self._connect() as conn:
                cur = conn.execute(
                    """
                    INSERT INTO raw_bus_logs
                    (session_id, ts, iso_time, direction, module_code, tx_id, rx_id,
                     command, raw_response, parsed_json, status, bus_protocol, dialect)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        session_id,
                        now_ts,
                        iso_time,
                        direction,
                        module_code,
                        tx_id,
                        rx_id,
                        command,
                        raw_response,
                        parsed_json,
                        status,
                        eff_bp,
                        eff_dialect,
                    ),
                )
                return cur.lastrowid

    def log_raw_bus_batch(self, session_id, rows):
        """Inserta un lote de tramas crudas (monitor pasivo / SLCAN) en una sola transacción."""
        if not session_id or not rows:
            return 0
        now_ts = datetime.now(timezone.utc).timestamp()
        now_iso = _utc_now()
        payload_rows = []
        for r in rows:
            if not isinstance(r, dict):
                continue
            parsed = r.get("parsed")
            parsed_json = json.dumps(parsed, ensure_ascii=False, default=str) if parsed is not None else None
            eff_bp = str(r["bus_protocol"]).strip().upper() if r.get("bus_protocol") else None
            eff_dialect = str(r.get("dialect") or "elm").strip() or "elm"
            payload_rows.append((
                int(session_id),
                float(r.get("ts") if r.get("ts") is not None else now_ts),
                str(r.get("iso_time") or now_iso),
                str(r.get("direction") or "rx_passive"),
                r.get("module_code"),
                r.get("tx_id"),
                r.get("rx_id"),
                str(r.get("command") or "MONITOR"),
                str(r.get("raw_response") or ""),
                parsed_json,
                str(r.get("status") or "ok"),
                eff_bp,
                eff_dialect,
            ))
        if not payload_rows:
            return 0
        with self._lock:
            with self._connect() as conn:
                conn.executemany(
                    """
                    INSERT INTO raw_bus_logs
                    (session_id, ts, iso_time, direction, module_code, tx_id, rx_id,
                     command, raw_response, parsed_json, status, bus_protocol, dialect)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    payload_rows,
                )
        return len(payload_rows)

    def log_telemetry_batch(self, session_id, samples, replace=False):
        """Inserta un lote de muestras de telemetría en una sola transacción."""
        if not session_id or not samples:
            return 0
        now_ts = datetime.now(timezone.utc).timestamp()
        iso_time = _utc_now()
        rows = []
        for s in samples:
            if not isinstance(s, dict):
                continue
            sig_key = str(s.get("signal_key") or "").strip()
            if not sig_key:
                continue
            val = s.get("value")
            val_num = float(val) if isinstance(val, (int, float)) and not isinstance(val, bool) else None
            val_text = None if val_num is not None else (str(val) if val is not None else None)
            sample_iso = str(s.get("iso_time") or "").strip() or iso_time
            rows.append((
                session_id,
                s.get("ts", now_ts),
                sample_iso,
                sig_key,
                val_num,
                val_text,
                s.get("unit", ""),
                s.get("raw_hex", ""),
            ))
        if not rows:
            return 0
        with self._lock:
            with self._connect() as conn:
                if replace:
                    conn.execute("DELETE FROM telemetry_samples WHERE session_id = ?", (session_id,))
                conn.executemany(
                    """
                    INSERT INTO telemetry_samples
                    (session_id, ts, iso_time, signal_key, value_num, value_text, unit, raw_hex)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    rows,
                )
        return len(rows)

    @staticmethod
    def _normalize_app_log_row(session_id, entry, default_ts, default_iso):
        if not isinstance(entry, dict):
            return None
        ts_raw = entry.get("ts")
        ts_val = float(ts_raw) if isinstance(ts_raw, (int, float)) and not isinstance(ts_raw, bool) else default_ts
        iso_val = str(entry.get("iso_time") or "").strip() or default_iso
        level_val = normalize_level(entry.get("level"))
        layer_val = str(entry.get("layer") or "python").strip() or "python"
        scope_val = str(entry.get("scope") or "app").strip() or "app"
        event_val = str(entry.get("event") or "log").strip() or "log"
        msg_val = str(entry.get("message") or "")
        dur_raw = entry.get("duration_ms")
        dur_val = round(float(dur_raw), 3) if isinstance(dur_raw, (int, float)) and not isinstance(dur_raw, bool) else None

        data_json_val = None
        if entry.get("data") is not None:
            norm_data = normalize_log_data(entry.get("data"))
            data_json_val = json.dumps(norm_data, ensure_ascii=False, default=str) if norm_data is not None else None
        elif isinstance(entry.get("data_json"), str) and entry["data_json"].strip():
            data_json_val = entry["data_json"]

        return (
            session_id,
            ts_val,
            iso_val,
            level_val,
            layer_val,
            scope_val,
            event_val,
            msg_val,
            dur_val,
            data_json_val,
        )

    def log_app_event(
        self,
        session_id,
        level,
        scope,
        event,
        message,
        data=None,
        layer="python",
        duration_ms=None,
        ts=None,
        iso_time=None,
    ):
        now_ts = datetime.now(timezone.utc).timestamp()
        now_iso = _utc_now()
        row = self._normalize_app_log_row(
            session_id,
            {
                "ts": ts,
                "iso_time": iso_time,
                "level": level,
                "layer": layer,
                "scope": scope,
                "event": event,
                "message": message,
                "duration_ms": duration_ms,
                "data": data,
            },
            now_ts,
            now_iso,
        )
        with self._lock:
            with self._connect() as conn:
                cur = conn.execute(
                    """
                    INSERT INTO app_logs
                    (session_id, ts, iso_time, level, layer, scope, event, message, duration_ms, data_json)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    row,
                )
                return cur.lastrowid

    def log_app_events_batch(self, session_id, entries):
        """Inserta un lote de eventos de ejecución de la app en una sola transacción."""
        if not entries:
            return 0
        now_ts = datetime.now(timezone.utc).timestamp()
        now_iso = _utc_now()
        rows = []
        for entry in entries:
            row = self._normalize_app_log_row(session_id, entry, now_ts, now_iso)
            if row is not None:
                rows.append(row)
        if not rows:
            return 0
        with self._lock:
            with self._connect() as conn:
                conn.executemany(
                    """
                    INSERT INTO app_logs
                    (session_id, ts, iso_time, level, layer, scope, event, message, duration_ms, data_json)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    rows,
                )
        return len(rows)

    def get_session_app_logs(self, session_id, limit=1000, level=None, scope=None):
        sql = "SELECT * FROM app_logs WHERE session_id = ?"
        params = [int(session_id)]
        if level:
            sql += " AND level = ?"
            params.append(normalize_level(level))
        if scope:
            sql += " AND scope = ?"
            params.append(str(scope).strip())
        sql += " ORDER BY id ASC LIMIT ?"
        params.append(int(limit))
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(sql, params).fetchall()
                out = []
                for r in rows:
                    d = dict(r)
                    if d.get("data_json"):
                        try:
                            d["data"] = json.loads(d["data_json"])
                        except Exception:
                            d["data"] = None
                    else:
                        d["data"] = None
                    out.append(d)
                return out

    def list_app_logs(self, limit=500, level=None, scope=None, standalone_only=False):
        sql = "SELECT * FROM app_logs"
        clauses = []
        params = []
        if standalone_only:
            clauses.append("session_id IS NULL")
        if level:
            clauses.append("level = ?")
            params.append(normalize_level(level))
        if scope:
            clauses.append("scope = ?")
            params.append(str(scope).strip())
        if clauses:
            sql += " WHERE " + " AND ".join(clauses)
        sql += " ORDER BY id DESC LIMIT ?"
        params.append(int(limit))
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(sql, params).fetchall()
                out = []
                for r in reversed(rows):
                    d = dict(r)
                    if d.get("data_json"):
                        try:
                            d["data"] = json.loads(d["data_json"])
                        except Exception:
                            d["data"] = None
                    else:
                        d["data"] = None
                    out.append(d)
                return out

    def list_sessions(self, limit=50):
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    """
                    SELECT s.*,
                        (SELECT COUNT(*) FROM raw_bus_logs r WHERE r.session_id = s.id) AS raw_count,
                        (SELECT COUNT(*) FROM telemetry_samples t WHERE t.session_id = s.id) AS sample_count,
                        (SELECT COUNT(*) FROM app_logs a WHERE a.session_id = s.id) AS app_log_count
                    FROM diagnostic_sessions s
                    ORDER BY s.id DESC
                    LIMIT ?
                    """,
                    (int(limit),),
                ).fetchall()
                return [dict(r) for r in rows]

    def get_session(self, session_id):
        with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    """
                    SELECT s.*,
                        (SELECT COUNT(*) FROM raw_bus_logs r WHERE r.session_id = s.id) AS raw_count,
                        (SELECT COUNT(*) FROM telemetry_samples t WHERE t.session_id = s.id) AS sample_count,
                        (SELECT COUNT(*) FROM app_logs a WHERE a.session_id = s.id) AS app_log_count
                    FROM diagnostic_sessions s
                    WHERE s.id = ?
                    """,
                    (int(session_id),),
                ).fetchone()
                return _row_to_dict(row)

    def get_session_raw_logs(self, session_id, limit=500, offset=0):
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    """
                    SELECT * FROM raw_bus_logs
                    WHERE session_id = ?
                    ORDER BY id ASC
                    LIMIT ? OFFSET ?
                    """,
                    (int(session_id), int(limit), int(offset)),
                ).fetchall()
                out = []
                for r in rows:
                    d = dict(r)
                    if d.get("parsed_json"):
                        try:
                            d["parsed"] = json.loads(d["parsed_json"])
                        except Exception:
                            d["parsed"] = None
                    out.append(d)
                return out

    def get_session_samples(self, session_id, limit=5000, offset=0):
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    """
                    SELECT * FROM telemetry_samples
                    WHERE session_id = ?
                    ORDER BY id ASC
                    LIMIT ? OFFSET ?
                    """,
                    (int(session_id), int(limit), int(offset)),
                ).fetchall()
                return [dict(r) for r in rows]

    def import_jsonl_session(
        self,
        jsonl_text,
        filename=None,
        vehicle_slug=None,
        vin=None,
        session_id=None,
        finalize=True,
        app_logs=None,
        metadata=None,
        allow_duplicate=False,
    ):
        """Importa tramas desde texto JSONL (RawBusBuffer o raw_bus_logs) en una nueva sesión o anexa un lote a una existente."""
        if not isinstance(jsonl_text, str) or not jsonl_text.strip():
            raise ValueError("El contenido JSONL está vacío")

        raw_entries = []
        extracted_app_logs = list(app_logs) if isinstance(app_logs, list) else []
        trimmed = jsonl_text.strip()
        if trimmed.startswith("{"):
            try:
                single_obj = json.loads(trimmed)
                if isinstance(single_obj, dict):
                    if isinstance(single_obj.get("raw_logs"), list):
                        raw_entries = [x for x in single_obj["raw_logs"] if isinstance(x, dict)]
                    if isinstance(single_obj.get("app_logs"), list):
                        extracted_app_logs.extend(x for x in single_obj["app_logs"] if isinstance(x, dict))
                    if not vehicle_slug and isinstance(single_obj.get("session"), dict):
                        vehicle_slug = single_obj["session"].get("vehicle_slug")
                    if not vin and isinstance(single_obj.get("session"), dict):
                        vin = single_obj["session"].get("vin")
            except Exception:
                raw_entries = []

        if not raw_entries:
            for line in jsonl_text.splitlines():
                ln = line.strip()
                if not ln:
                    continue
                try:
                    obj = json.loads(ln)
                except Exception:
                    continue
                if isinstance(obj, dict):
                    raw_entries.append(obj)

        now_ts = datetime.now(timezone.utc).timestamp()
        now_iso = _utc_now()
        rows_to_insert = []
        for obj in raw_entries:
            cmd_raw = obj.get("command")
            if cmd_raw is None:
                cmd_raw = obj.get("cmd")
            if cmd_raw is None:
                cmd_raw = obj.get("request_cmd")
            cmd = str(cmd_raw or "").strip()
            if not cmd:
                continue

            raw_val = obj.get("raw_response")
            if raw_val is None:
                raw_val = obj.get("raw")
            raw_response = str(raw_val) if raw_val is not None else ""

            ts_raw = obj.get("ts")
            if isinstance(ts_raw, (int, float)) and not isinstance(ts_raw, bool):
                ts_val = float(ts_raw)
            else:
                ts_val = now_ts

            iso_val = str(obj.get("iso_time") or "").strip() or now_iso
            direction = str(obj.get("direction") or "tx_rx")
            module_code = obj.get("module_code")
            if module_code is not None:
                module_code = str(module_code).strip() or None
            tx_id = str(obj["tx_id"]).strip() if obj.get("tx_id") is not None else None
            rx_id = str(obj["rx_id"]).strip() if obj.get("rx_id") is not None else None

            if obj.get("status") is not None and str(obj["status"]).strip().lower() not in ("", "ok"):
                status_val = str(obj["status"])
            elif obj.get("nrc"):
                status_val = "nrc"
            elif obj.get("status") is not None and str(obj["status"]).strip().lower() == "ok":
                status_val = classify_bus_status(raw_response, has_nrc=bool(obj.get("nrc")))
            elif "ok" in obj and not obj.get("ok"):
                status_val = "error"
            else:
                status_val = classify_bus_status(raw_response, has_nrc=bool(obj.get("nrc")))

            parsed_json_val = None
            if isinstance(obj.get("parsed_json"), str):
                parsed_json_val = obj["parsed_json"]
            elif isinstance(obj.get("parsed"), (dict, list)):
                parsed_json_val = json.dumps(obj["parsed"], ensure_ascii=False, default=str)
            else:
                parsed_meta = {}
                if obj.get("nrc"):
                    nrc_val = obj["nrc"]
                    parsed_meta["negative_responses"] = [nrc_val] if isinstance(nrc_val, dict) else [{"nrc": str(nrc_val)}]
                if obj.get("latency_ms") is not None:
                    parsed_meta["latency_ms"] = obj["latency_ms"]
                if obj.get("assembled_hex"):
                    parsed_meta["assembled_hex"] = obj["assembled_hex"]
                if parsed_meta:
                    parsed_json_val = json.dumps(parsed_meta, ensure_ascii=False, default=str)

            bp_raw = obj.get("bus_protocol")
            bus_protocol_val = str(bp_raw).strip().upper() if bp_raw is not None and str(bp_raw).strip() else None
            dialect_val = str(obj.get("dialect") or "elm").strip() or "elm"

            rows_to_insert.append((
                ts_val,
                iso_val,
                direction,
                module_code,
                tx_id,
                rx_id,
                cmd,
                raw_response,
                parsed_json_val,
                status_val,
                bus_protocol_val,
                dialect_val,
            ))

        app_rows_to_insert = []
        for a_entry in extracted_app_logs:
            a_row = self._normalize_app_log_row(None, a_entry, now_ts, now_iso)
            if a_row is not None:
                app_rows_to_insert.append(a_row[1:])

        if not rows_to_insert and not app_rows_to_insert:
            raise ValueError("No se encontraron entradas JSONL válidas para importar")

        session_status = "closed" if finalize else "importing"
        meta = metadata if isinstance(metadata, dict) else {}
        validated_vin = normalize_and_validate_vin(vin)
        discarded_vin = str(vin).strip() if vin and not validated_vin else None

        with self._lock:
            with self._connect() as conn:
                if session_id is not None:
                    sid = int(session_id)
                    existing = conn.execute(
                        "SELECT id, ended_at, summary_json FROM diagnostic_sessions WHERE id = ?",
                        (sid,),
                    ).fetchone()
                    if not existing:
                        raise LookupError(f"Sesión #{sid} no encontrada")
                else:
                    rec_id = str(meta.get("recording_id") or "").strip()
                    if rec_id and not allow_duplicate:
                        dup = conn.execute(
                            """
                            SELECT id, status,
                              (SELECT COUNT(*) FROM raw_bus_logs r WHERE r.session_id = diagnostic_sessions.id) AS raw_cnt,
                              (SELECT COUNT(*) FROM app_logs a WHERE a.session_id = diagnostic_sessions.id) AS log_cnt
                            FROM diagnostic_sessions
                            WHERE mode = 'imported_jsonl'
                              AND json_extract(summary_json, '$.recording_id') = ?
                            ORDER BY id DESC LIMIT 1
                            """,
                            (rec_id,),
                        ).fetchone()
                        if dup:
                            return {
                                "ok": True,
                                "session_id": int(dup["id"]),
                                "imported_count": 0,
                                "total_imported_count": int(dup["raw_cnt"] or 0),
                                "app_log_count": int(dup["log_cnt"] or 0),
                                "status": dup["status"] or "closed",
                                "deduplicated": True,
                            }
                    summary = {"filename": filename, "imported_count": len(rows_to_insert)}
                    for key in ("recording_id", "origin", "capture_mode", "transport"):
                        val = meta.get(key)
                        if isinstance(val, str) and val.strip():
                            summary[key] = val.strip()
                    if discarded_vin:
                        summary["discarded_vin"] = discarded_vin
                    started_at = str(meta.get("started_at") or "").strip() or now_iso
                    ended_at = str(meta.get("ended_at") or "").strip() or now_iso
                    if str(meta.get("ended_at") or "").strip():
                        summary["ended_at_source"] = "client"
                    protocol_val = str(meta.get("protocol") or "").strip() or "JSONL"
                    adapter_val = str(meta.get("adapter_version") or "").strip() or (filename or "JSONL Import")
                    summary_json = json.dumps(summary, ensure_ascii=False)
                    resolved_slug = None
                    if vehicle_slug:
                        exists = conn.execute(
                            "SELECT 1 FROM vehicles WHERE slug = ?",
                            (vehicle_slug,),
                        ).fetchone()
                        if exists:
                            resolved_slug = vehicle_slug

                    cur = conn.execute(
                        """
                        INSERT INTO diagnostic_sessions
                        (vehicle_slug, connection_id, mode, adapter_version, protocol, vin, status, started_at, ended_at, summary_json)
                        VALUES (?, NULL, 'imported_jsonl', ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (resolved_slug, adapter_val, protocol_val, validated_vin, session_status, started_at, ended_at, summary_json),
                    )
                    sid = cur.lastrowid

                if rows_to_insert:
                    conn.executemany(
                        """
                        INSERT INTO raw_bus_logs
                        (session_id, ts, iso_time, direction, module_code, tx_id, rx_id,
                         command, raw_response, parsed_json, status, bus_protocol, dialect)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        [(sid, *r) for r in rows_to_insert],
                    )
                if app_rows_to_insert:
                    conn.executemany(
                        """
                        INSERT INTO app_logs
                        (session_id, ts, iso_time, level, layer, scope, event, message, duration_ms, data_json)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        [(sid, *r) for r in app_rows_to_insert],
                    )

                if session_id is not None:
                    total_row = conn.execute(
                        "SELECT COUNT(*) AS cnt FROM raw_bus_logs WHERE session_id = ?",
                        (sid,),
                    ).fetchone()
                    total_count = int(total_row["cnt"]) if total_row else len(rows_to_insert)

                    summary = {}
                    if existing["summary_json"]:
                        try:
                            parsed_summary = json.loads(existing["summary_json"])
                            if isinstance(parsed_summary, dict):
                                summary = parsed_summary
                        except Exception:
                            summary = {}
                    if filename and not summary.get("filename"):
                        summary["filename"] = filename
                    summary["imported_count"] = total_count
                    next_ended_at = (
                        existing["ended_at"]
                        if summary.get("ended_at_source") == "client" and existing["ended_at"]
                        else now_iso
                    )

                    conn.execute(
                        """
                        UPDATE diagnostic_sessions
                        SET status = ?, ended_at = ?, summary_json = ?
                        WHERE id = ?
                        """,
                        (session_status, next_ended_at, json.dumps(summary, ensure_ascii=False), sid),
                    )
                else:
                    total_count = len(rows_to_insert)

                return {
                    "ok": True,
                    "session_id": sid,
                    "imported_count": len(rows_to_insert),
                    "total_imported_count": total_count,
                    "app_log_count": len(app_rows_to_insert),
                    "status": session_status,
                }

    def export_catalog_json(self, output_path=None):
        """Exporta de forma atómica los perfiles resueltos, descripciones NRC y DTC a un archivo JSON para la PWA."""
        out_path = output_path or DEFAULT_CATALOG_PATH
        out_dir = os.path.dirname(os.path.abspath(out_path))
        if out_dir:
            os.makedirs(out_dir, exist_ok=True)

        with self._lock:
            with self.connection_scope():
                vehicles = self.list_vehicles()
                resolved_profiles = {}
                for v in vehicles:
                    resolved_profiles[v["slug"]] = self.resolve_vehicle_profile(v["slug"])
                active_slug = self.get_active_vehicle_slug()

            nrc_str_map = {f"{k:02X}": desc for k, desc in NRC_DESCRIPTIONS.items()}

            payload = {
                "version": 1,
                "generated_at": _utc_now(),
                "active_vehicle_slug": active_slug,
                "categories": CATEGORIES,
                "bus_protocols": BUS_PROTOCOLS,
                "dtc_descriptions": DTC_DESCRIPTIONS,
                "nrc_descriptions": nrc_str_map,
                "vehicles": resolved_profiles,
            }

            fd, tmp_path = tempfile.mkstemp(prefix=".catalog_", suffix=".tmp", dir=out_dir or ".")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    json.dump(payload, fh, ensure_ascii=False, indent=2)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp_path, out_path)
            except Exception:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
                raise
        return out_path


_default_db = None
_default_db_lock = threading.Lock()


def get_db(db_path=None):
    global _default_db
    if db_path is not None:
        return StudioDB(db_path=db_path)
    with _default_db_lock:
        if _default_db is None:
            _default_db = StudioDB()
            _default_db.seed_defaults()
        return _default_db


def seed_defaults(db_path=None):
    db = get_db(db_path)
    db.seed_defaults()
    return db


def resolve_vehicle_profile(slug, db_path=None):
    return get_db(db_path).resolve_vehicle_profile(slug)


def export_catalog_json(output_path=None, db_path=None):
    return get_db(db_path).export_catalog_json(output_path=output_path)
