"""
Puente OBD-II Wi-Fi (ELM327 TCP Socket) + Simulador Demo + Logger CSV.
Thread-safe para backend web en tiempo real.
"""

import csv
import ipaddress
import math
import os
import platform
import re
import shutil
import socket
import subprocess
import threading
import time
from collections import deque
from datetime import datetime, timezone

from app_logger import AppExecutionLogger
from db import get_db
from pid_catalog import (
    ALL_SAE_BY_ID,
    ALL_SAE_CATALOG,
    CATALOG_BY_ID,
    DEFAULT_SUPPORTED_PIDS,
    SENSOR_CATALOG,
    decode_dtc_pair,
    describe_dtc,
    extract_data_bytes,
    parse_bitmask_pids,
)
from protocol_engine import (
    BUS_PROTOCOLS,
    _decode_vin_from_frames,
    build_module_switch_cmds,
    decode_im_readiness,
    decode_mode06_results,
    decode_mode09_cvn,
    decode_mode09_ipt,
    decode_signal,
    decode_uds_dtcs,
    decode_uds_extended_data,
    decode_uds_snapshot,
    discover_ecus as engine_discover_ecus,
    extract_response_payload,
    match_vehicle_profile,
    parse_atrv_voltage,
    parse_elm_frames,
    read_ecu_ident_sheet as engine_read_ecu_ident_sheet,
    sweep_uds_dids as engine_sweep_uds_dids,
)
from protocol_frames import (
    SLCAN_BAUD_CMDS,
    encode_slcan_frame,
    format_bus_protocol_cmd,
    normalize_bus_protocol,
    parse_elm_monitor_line,
    parse_slcan_frame,
)
from uds_bidirectional import (
    UdsSessionManager,
    check_wican_status,
    evaluate_safety_interlocks,
    probe_uds_capabilities as engine_probe_uds_capabilities,
)

LOGS_DIR = os.environ.get("OBD_LOGS_DIR") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "logs")


def detect_adapter_capabilities(atz_text="", sti_text="", atdpn_text="", fallback_bp="ATSP6"):
    """Detecta capacidades reales del adaptador (ELM327 vs STN / vLinker) y protocolo activo."""
    atz_up = str(atz_text or "").upper()
    sti_up = str(sti_text or "").upper()
    sti_ok = bool(sti_up) and ("?" not in sti_up) and ("ERROR" not in sti_up)
    is_vlinker = ("VLINKER" in sti_up) or ("VLINKER" in atz_up)
    is_stn = sti_ok and (("STN" in sti_up) or is_vlinker)
    adapter_family = "vlinker" if is_vlinker else ("stn" if is_stn else "elm327")
    dialect = "stn" if (is_stn or is_vlinker) else "elm"

    atdpn_clean = re.sub(r"\s+", "", str(atdpn_text or "").replace("ATDPN", "").upper())
    proto_num = ""
    if atdpn_clean and atdpn_clean not in ("OK", "?", "ERROR", "NODATA"):
        proto_num = atdpn_clean[1:] if (atdpn_clean.startswith("A") and len(atdpn_clean) >= 2) else atdpn_clean

    resolved_bp = normalize_bus_protocol(fallback_bp) or "ATSP6"
    if proto_num:
        cand_atsp = f"ATSP{proto_num}"
        cand_stp = f"STP{proto_num}"
        if cand_atsp in BUS_PROTOCOLS:
            resolved_bp = cand_atsp
        elif cand_stp in BUS_PROTOCOLS:
            resolved_bp = cand_stp

    return {
        "bus_protocol": resolved_bp,
        "dialect": dialect,
        "capabilities": {
            "adapter_family": adapter_family,
            "sti": sti_text.strip() if sti_ok else None,
            "protocol_number": proto_num or None,
            "supports_stn": bool(is_stn or is_vlinker),
            "supports_ms_can": bool(is_stn or is_vlinker),
            "supports_sw_can": bool(is_stn and ("STN21" in sti_up or "STN22" in sti_up or is_vlinker)),
            "supports_j1850": bool(is_stn or is_vlinker or ("ELM327" in atz_up)),
        },
    }


def get_wifi_status():
    """Consulta estado actual de Wi-Fi en Windows (netsh) o Linux (nmcli/iwgetid)."""
    info = {
        "connected": False,
        "ssid": None,
        "signal": None,
        "ip": None,
        "vlink_visible": False,
        "networks": [],
        "os": platform.system(),
    }
    sys_name = platform.system().lower()

    if sys_name == "windows":
        try:
            out = subprocess.check_output(
                ["netsh", "wlan", "show", "interfaces"],
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=4,
            )
            for line in out.splitlines():
                if ":" not in line:
                    continue
                k, v = [p.strip() for p in line.split(":", 1)]
                k_low = k.lower()
                if k_low in ("estado", "state"):
                    info["connected"] = "conectado" in v.lower() or v.lower() == "connected"
                elif k_low == "ssid":
                    info["ssid"] = v
                elif "señal" in k_low or "signal" in k_low:
                    info["signal"] = v
        except Exception:
            pass

        try:
            out_net = subprocess.check_output(
                ["netsh", "wlan", "show", "networks"],
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=4,
            )
            for line in out_net.splitlines():
                if line.strip().startswith("SSID") and ":" in line:
                    ssid = line.split(":", 1)[1].strip()
                    if ssid:
                        info["networks"].append(ssid)
                        if ssid.upper() == "V-LINK":
                            info["vlink_visible"] = True
        except Exception:
            pass

    elif sys_name == "linux":
        if shutil.which("nmcli"):
            try:
                out = subprocess.check_output(
                    ["nmcli", "-t", "-f", "ACTIVE,SSID,SIGNAL", "dev", "wifi"],
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=5,
                )
                for line in out.splitlines():
                    parts = line.split(":")
                    if len(parts) >= 3:
                        active, ssid, signal = parts[0], parts[1], parts[2]
                        if ssid:
                            info["networks"].append(ssid)
                            if ssid.upper() == "V-LINK":
                                info["vlink_visible"] = True
                        if active in ("yes", "sí", "*"):
                            info["connected"] = True
                            info["ssid"] = ssid
                            info["signal"] = f"{signal}%"
            except Exception:
                pass
        elif shutil.which("iwgetid"):
            try:
                ssid = subprocess.check_output(["iwgetid", "-r"], text=True, timeout=3).strip()
                if ssid:
                    info["connected"] = True
                    info["ssid"] = ssid
            except Exception:
                pass

    return info


def connect_wifi_ssid(ssid="V-LINK"):
    """Conecta la interfaz Wi-Fi al SSID especificado en Windows o Linux."""
    ssid_str = str(ssid or "").strip()
    if (
        not ssid_str
        or len(ssid_str) > 64
        or ssid_str.startswith("-")
        or any(c in ssid_str for c in ("\r", "\n", "\0"))
    ):
        return False, "SSID inválido"
    sys_name = platform.system().lower()
    try:
        if sys_name == "windows":
            out = subprocess.check_output(
                ["netsh", "wlan", "connect", f"name={ssid_str}"],
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=6,
            )
            time.sleep(2.0)
            return True, out.strip()
        if sys_name == "linux":
            if not shutil.which("nmcli"):
                return False, "nmcli no está instalado. Conéctate manualmente a la red Wi-Fi V-LINK."
            out = subprocess.check_output(
                ["nmcli", "dev", "wifi", "connect", ssid_str],
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
            )
            return True, out.strip()
        return False, f"Conexión Wi-Fi automática no implementada en {platform.system()}."
    except subprocess.CalledProcessError as e:
        return False, e.output.strip() if e.output else str(e)
    except Exception as e:
        return False, str(e)


def is_mutating_command(cmd):
    """Returns True for OBD-II/UDS commands or raw Lawicel TX frames that can alter ECU or bus state."""
    raw = str(cmd or "").strip()
    if not raw:
        return False
    if raw[0] in ("t", "T", "r", "R") and len(raw) >= 4:
        return True
    compact = "".join(raw.split()).upper()
    if not compact or compact.startswith("AT"):
        return False
    if compact == "04" or compact.startswith("14"):
        return True
    if compact[:2] in ("11", "27", "28", "2E", "2F", "31"):
        return True
    if compact == "1002":
        return True
    return False


def _is_allowed_connect_ip(addr):
    ip = addr.ipv4_mapped if getattr(addr, "ipv4_mapped", None) is not None else addr
    return not ip.is_link_local and (ip.is_private or ip.is_loopback)


def validate_connect_target(host, port):
    """Validates adapter TCP host/port and blocks public/link-local IPs unless OBD_ALLOW_PUBLIC_TARGET=1."""
    host_str = str(host or "").strip()
    if not host_str or len(host_str) > 253:
        raise ValueError("Host/IP de adaptador inválido")
    if isinstance(port, bool):
        raise ValueError("port inválido: debe ser un entero")
    try:
        port_int = int(35000 if (port is None or port == "") else port)
    except (TypeError, ValueError) as exc:
        raise ValueError("port inválido: debe ser un entero") from exc
    if port_int < 1 or port_int > 65535:
        raise ValueError("port inválido: rango permitido 1..65535")
    if os.environ.get("OBD_ALLOW_PUBLIC_TARGET") == "1":
        return host_str, port_int
    low = host_str.lower().strip("[]")
    try:
        addr = ipaddress.ip_address(low)
    except ValueError:
        if low != "localhost" and not low.endswith(".local"):
            raise ValueError(
                f"Destino '{host_str}' no permitido: use IP privada/loopback o hostname .local"
            )
        try:
            infos = socket.getaddrinfo(low, port_int, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise ValueError(f"No se pudo resolver el host '{host_str}'") from exc
        if not infos:
            raise ValueError(f"No se pudo resolver el host '{host_str}'")
        for info in infos:
            raw_ip = info[4][0].split("%", 1)[0]
            try:
                resolved_ip = ipaddress.ip_address(raw_ip)
            except ValueError as exc:
                raise ValueError(f"IP resuelta inválida para '{host_str}'") from exc
            if not _is_allowed_connect_ip(resolved_ip):
                raise ValueError(
                    f"Host '{host_str}' resuelve a una IP no permitida ('{raw_ip}')"
                )
        return host_str, port_int
    if not _is_allowed_connect_ip(addr):
        raise ValueError(f"IP pública o link-local '{host_str}' no permitida para conexión directa")
    return host_str, port_int


class OBDBridge:
    def __init__(self, db=None, app_logger=None):
        self.lock = threading.RLock()
        self._bus_lock = threading.RLock()
        self._log_lock = threading.RLock()
        self.db = db or get_db()
        self.app_logger = app_logger or AppExecutionLogger(logs_dir=LOGS_DIR)
        if app_logger is None:
            self.app_logger.set_db_sink(self._persist_app_log_entry)
        self.mode = "disconnected"  # disconnected | live | demo | relay | replay
        self.ip = "192.168.0.10"
        self.port = 35000
        self.sock = None

        self.adapter_version = None
        self.protocol = None
        self.bus_protocol = None
        self.dialect = "elm"
        self.adapter_capabilities = {}
        self.battery_voltage = None
        self.last_error = None
        self.connected_at = None

        self.active_session_id = None
        self.active_module_code = "ECM"
        self.vehicle_slug = self.db.get_active_vehicle_slug()
        self._profile = None
        self._signal_defs = {}
        self._modules_by_code = {}

        # Estado de Replay SQLite (offline playback)
        self._replay_session_id = None
        self._replay_readonly = True
        self._replay_logs = []
        self._replay_samples = []
        self._replay_by_mod_cmd = {}
        self._replay_by_cmd = {}
        self._replay_cursors = {}
        self._replay_sample_streams = {}
        self._replay_sample_cursors = {}
        self._replay_tx = "7DF"
        self._replay_rx = ""

        # PIDs descubiertos y lista activa en observación (derivados del perfil activo)
        self.supported_ids = list(DEFAULT_SUPPORTED_PIDS)
        self.watch_ids = [
            "0105", "010C", "010D", "0104", "010B", "010F",
            "0110", "0111", "012F", "0142", "011F", "ATRV",
        ]

        # Últimas lecturas y buffer histórico (últimos 180 puntos por sensor)
        self.latest = {}
        self.history = {}
        self.last_poll_ms = 0
        self.poll_count = 0

        # Estado de grabación CSV
        self.logging = False
        self.log_path = None
        self._log_file = None
        self._log_writer = None

        # Estado interno de simulador ELM327 para modo demo
        self._demo_ath1 = True
        self._demo_tx = "7DF"
        self._demo_rx = ""
        self._demo_bus_protocol = "ATSP6"
        self._demo_cp = "18"
        self._demo_iia = ""
        self._demo_session = "01"
        self.demo_dtc_cleared = False

        # Hilo de polling continuo
        self._stop_event = threading.Event()
        self._thread = None
        self._demo_start = time.time()

        # Estado de transporte SLCAN y monitor pasivo de bus (ATMA / STM / SLCAN stream)
        self._slcan_tx = "7DF"
        self._slcan_rx = ""
        self._slcan_cp = "18"
        self._slcan_can_baud = 500
        self._slcan_listen_only = False
        self._monitor_lock = threading.RLock()
        self._monitor_lifecycle_lock = threading.RLock()
        self._monitor_stop_event = threading.Event()
        self._monitor_thread = None
        self._monitor_active = False
        self._disconnecting = False
        self._poller_paused = False
        self._monitor_mode = None
        self._monitor_frames = deque(maxlen=2000)
        self._monitor_total_count = 0
        self._monitor_filter_ids = set()
        self._monitor_hw_filtered = False
        self._monitor_started_at = None
        self._monitor_error = None
        self._monitor_db_pending = []
        self._monitor_last_flush = 0.0

        # Estado del motor UDS bidireccional (10 03 + 3E 80 + 2F/31/2E)
        self._uds_mgr = None
        self._uds_module_code = None
        self._uds_tx_id = None
        self._uds_rx_id = None

        self._reload_profile(self.vehicle_slug)
        self.supported_ids = self._default_supported_for_profile(self._profile)
        self.watch_ids = self._default_watch_for_profile(self._profile)

    def _default_supported_for_profile(self, profile=None):
        prof = profile or self._profile or {}
        obd_signals = [
            s["signal_key"]
            for s in prof.get("signals", [])
            if str(s.get("command") or "").upper().startswith("01")
            or str(s.get("command") or "").upper() == "ATRV"
        ]
        return obd_signals or list(DEFAULT_SUPPORTED_PIDS)

    def _default_watch_for_profile(self, profile=None):
        prof = profile or self._profile or {}
        cfg_watch = prof.get("configs", {}).get("default_watch_ids")
        if isinstance(cfg_watch, list):
            valid_cfg = [w for w in cfg_watch if w in self._signal_defs or w in ALL_SAE_BY_ID]
            if valid_cfg:
                return valid_cfg
        for fn in prof.get("functions", []):
            if fn.get("function_type") == "live_preset" and isinstance(fn.get("watch_ids"), list):
                valid_fn = [w for w in fn["watch_ids"] if w in self._signal_defs or w in ALL_SAE_BY_ID]
                if valid_fn:
                    return valid_fn
        base_core = [
            "0105", "010C", "010D", "0104", "010B", "010F",
            "0110", "0111", "012F", "0142", "011F", "ATRV",
        ]
        valid_core = [w for w in base_core if w in self._signal_defs or w in ALL_SAE_BY_ID]
        return valid_core or list(self.supported_ids[:12])

    def _resolve_initial_bus_protocol(self):
        prof = self._profile or {}
        ecm = self._modules_by_code.get("ECM") or {}
        proto = str(prof.get("default_protocol") or "").strip().lower()
        ecm_bp = str(ecm.get("bus_protocol") or "").strip().upper()
        slug = str(prof.get("slug") or "")
        if proto == "obd2_j1979" and (not slug or slug in ("generic_obd2", "generic_gasoline", "generic_diesel")):
            return "ATSP0"
        if ecm_bp in BUS_PROTOCOLS:
            return ecm_bp
        if proto == "kwp2000_iso14230":
            return "ATSP5"
        return "ATSP0"

    def _reload_profile(self, slug):
        profile = self.db.resolve_vehicle_profile(slug)
        if not profile:
            profile = self.db.resolve_vehicle_profile("generic_obd2")
        if not profile:
            return
        self.vehicle_slug = profile["slug"]
        self._profile = profile
        self._signal_defs = {s["signal_key"]: s for s in profile.get("signals", [])}
        self._modules_by_code = {m["code"]: m for m in profile.get("modules", [])}
        if self.active_module_code not in self._modules_by_code and self._modules_by_code:
            self.active_module_code = next(iter(self._modules_by_code))

    def set_vehicle(self, slug):
        """Cambia el perfil de vehículo activo y actualiza definiciones de señales/módulos."""
        with self.lock:
            profile = self.db.resolve_vehicle_profile(slug)
            if not profile:
                return False, f"Perfil '{slug}' no encontrado"
            self.db.set_active_vehicle(slug)
            self._reload_profile(slug)
            self.supported_ids = self._default_supported_for_profile(profile)
            self.watch_ids = self._default_watch_for_profile(profile)
            return True, f"Vehículo activo cambiado a {profile['name']}"

    def _raw_cmd(self, cmd, delay=0.05):
        if self._monitor_active:
            raise RuntimeError("Monitor pasivo activo; detenlo antes de enviar comandos al bus")
        sock = self.sock
        if not sock:
            raise RuntimeError("Socket OBD no conectado")
        try:
            sock.setblocking(False)
            while True:
                junk = sock.recv(1024)
                if not junk:
                    break
        except Exception:
            pass
        finally:
            try:
                sock.setblocking(True)
                sock.settimeout(2.5)
            except Exception:
                pass

        sock.sendall((cmd + "\r").encode("ascii"))
        time.sleep(delay)
        raw = b""
        deadline = time.time() + 2.5
        while time.time() < deadline:
            try:
                chunk = sock.recv(1024)
                if not chunk:
                    break
                raw += chunk
                if b">" in chunk:
                    break
            except socket.timeout:
                break
        res = raw.decode("ascii", errors="replace").strip().replace(">", "").strip()
        lines = [ln.strip() for ln in res.splitlines() if ln.strip()]
        return "\n".join(lines)

    def _slcan_send_line(self, line):
        sock = self.sock
        if not sock:
            raise RuntimeError("Socket SLCAN no conectado")
        sock.sendall((str(line).strip() + "\r").encode("ascii"))

    def _slcan_cmd_ack(self, line, timeout_s=0.4):
        """Send a Lawicel SLCAN command and await CR ACK or BEL (0x07) NACK."""
        sock = self.sock
        if not sock:
            return False, "Socket SLCAN no conectado", ""
        try:
            sock.setblocking(True)
            sock.settimeout(timeout_s)
        except Exception:
            pass
        self._slcan_send_line(line)
        buf = ""
        deadline = time.time() + timeout_s
        while time.time() < deadline:
            try:
                chunk = sock.recv(256)
                if not chunk:
                    return False, "Conexión cerrada por el adaptador", ""
                buf += chunk.decode("ascii", errors="replace")
                while True:
                    idx_r = buf.find("\r")
                    idx_bel = buf.find("\x07")
                    cands = [i for i in (idx_r, idx_bel) if i >= 0]
                    if not cands:
                        break
                    sep_idx = min(cands)
                    sep = buf[sep_idx]
                    payload = buf[:sep_idx].strip()
                    buf = buf[sep_idx + 1 :]
                    if sep == "\x07":
                        return False, "NACK", payload
                    # Ignore stray CAN frames arriving before ACK
                    if payload and parse_slcan_frame(payload):
                        continue
                    return True, "ACK", payload
            except socket.timeout:
                break
        return False, "TIMEOUT", buf.strip()

    def _slcan_read_until_idle(self, timeout_s=0.25, max_frames=32):
        sock = self.sock
        if not sock:
            return []
        try:
            sock.setblocking(True)
            sock.settimeout(timeout_s)
        except Exception:
            pass
        buf = ""
        frames = []
        deadline = time.time() + timeout_s
        while time.time() < deadline and len(frames) < max_frames:
            try:
                chunk = sock.recv(1024)
                if not chunk:
                    break
                buf += chunk.decode("ascii", errors="replace")
                while "\r" in buf or "\n" in buf:
                    idx_r = buf.find("\r")
                    idx_n = buf.find("\n")
                    sep = min([i for i in (idx_r, idx_n) if i >= 0])
                    ln = buf[:sep].strip()
                    buf = buf[sep + 1 :]
                    if not ln:
                        continue
                    parsed = parse_slcan_frame(ln)
                    if parsed:
                        frames.append(parsed)
                if frames:
                    break
            except socket.timeout:
                break
        return frames

    def _slcan_transact(self, cmd, delay=0.06, tx_id=None, rx_id=None):
        clean_cmd = str(cmd or "").strip()
        c_up = clean_cmd.upper()
        c_compact = "".join(c_up.split())

        if c_compact == "ATZ":
            self._slcan_tx = "7DF"
            self._slcan_rx = ""
            self._slcan_cp = "18"
            return self.adapter_version or "SLCAN Adapter", self._slcan_tx, self._slcan_rx or None
        if c_compact in ("ATE0", "ATL0", "ATH1", "ATH0", "ATAL", "ATCAF1") or c_compact.startswith(("ATST", "ATSW")):
            return "OK", self._slcan_tx, self._slcan_rx or None
        if c_compact in BUS_PROTOCOLS:
            return "OK", self._slcan_tx, self._slcan_rx or None
        if c_compact.startswith("ATCP"):
            self._slcan_cp = c_compact[4:] or "18"
            return "OK", self._slcan_tx, self._slcan_rx or None
        if c_compact.startswith("ATSH"):
            hdr = c_compact[4:] or "7DF"
            self._slcan_tx = f"{self._slcan_cp}{hdr}" if len(hdr) == 6 else hdr
            return "OK", self._slcan_tx, self._slcan_rx or None
        if c_compact == "ATAR":
            self._slcan_rx = ""
            return "OK", self._slcan_tx, None
        if c_compact.startswith("ATCRA"):
            self._slcan_rx = c_compact[5:]
            return "OK", self._slcan_tx, self._slcan_rx or None
        if c_compact == "ATDP":
            return self.protocol or f"SLCAN Raw CAN ({self._slcan_can_baud} kbps)", self._slcan_tx, self._slcan_rx or None
        if c_compact == "ATDPN":
            return "A6", self._slcan_tx, self._slcan_rx or None
        if c_compact == "STI":
            return "?", self._slcan_tx, self._slcan_rx or None
        if c_compact == "ATRV":
            return f"{self.battery_voltage or 12.6}V", self._slcan_tx, self._slcan_rx or None

        # Raw Lawicel command pass-through
        if clean_cmd and clean_cmd[0] in ("t", "T", "r", "R", "O", "L", "C", "S", "V", "v", "N", "Z", "F"):
            if self._slcan_listen_only and clean_cmd[0] in ("t", "T", "r", "R", "O"):
                return "LISTEN_ONLY", self._slcan_tx, self._slcan_rx or None
            if clean_cmd in ("L", "O"):
                ack_ok, ack_status, _ = self._slcan_cmd_ack(clean_cmd, timeout_s=0.45)
                if ack_ok:
                    self._slcan_listen_only = (clean_cmd == "L")
                    return "OK", self._slcan_tx, self._slcan_rx or None
                return ack_status, self._slcan_tx, self._slcan_rx or None
            self._slcan_send_line(clean_cmd)
            time.sleep(max(0.01, min(0.2, delay)))
            frames = self._slcan_read_until_idle(timeout_s=0.3)
            if not frames:
                return "OK", self._slcan_tx, self._slcan_rx or None
            lines = [f"{fr['can_id']} {fr['payload_hex']}".strip() for fr in frames]
            return "\n".join(lines), self._slcan_tx, frames[0]["can_id"]

        if self._slcan_listen_only:
            return "LISTEN_ONLY", self._slcan_tx, self._slcan_rx or None

        if not re.match(r"^[0-9A-F]{2,}$", c_compact) or (len(c_compact) % 2 != 0):
            return "?", self._slcan_tx, self._slcan_rx or None

        eff_tx = (tx_id or self._slcan_tx or "7DF").upper()
        req_bytes = [int(c_compact[i : i + 2], 16) for i in range(0, len(c_compact), 2)]
        if len(req_bytes) > 7:
            return "?", eff_tx, self._slcan_rx or None
        sf_payload = [len(req_bytes)] + req_bytes + [0] * (7 - len(req_bytes))
        self._slcan_send_line(encode_slcan_frame(eff_tx, sf_payload))
        time.sleep(max(0.005, min(0.15, delay)))

        matched_lines = []
        first_rx = self._slcan_rx or None
        fc_sent = False
        frames = self._slcan_read_until_idle(timeout_s=0.6, max_frames=32)
        for fr in frames:
            if not fr["data"]:
                continue
            cid = fr["can_id"]
            if self._slcan_rx and cid != self._slcan_rx.upper():
                continue
            if not first_rx:
                first_rx = cid
            pci = int(fr["data"][0], 16)
            pci_type = (pci & 0xF0) >> 4
            matched_lines.append(f"{cid} {fr['payload_hex']}".strip())
            if pci_type == 1 and not fc_sent:
                fc_sent = True
                fc_tx = eff_tx
                if eff_tx == "7DF" and len(cid) == 3 and cid.startswith("7E"):
                    fc_tx = f"{int(cid, 16) - 8:03X}"
                elif eff_tx == "18DB33F1" and len(cid) == 8 and cid.startswith("18DAF1"):
                    fc_tx = f"18DA{cid[6:8]}F1"
                self._slcan_send_line(encode_slcan_frame(fc_tx, [0x30, 0x00, 0x00, 0, 0, 0, 0, 0]))
                more = self._slcan_read_until_idle(timeout_s=0.4, max_frames=32)
                for mfr in more:
                    if mfr["can_id"] == cid and mfr["data"]:
                        matched_lines.append(f"{mfr['can_id']} {mfr['payload_hex']}".strip())
        return ("\n".join(matched_lines) if matched_lines else "NO DATA"), eff_tx, first_rx

    @staticmethod
    def _format_isotp_ath1(rx_id, payload_hex_bytes):
        """Formatea un payload hex en tramas CAN ISO-TP con encabezado ATH1."""
        n = len(payload_hex_bytes)
        if n <= 7:
            padded = payload_hex_bytes + ["00"] * (7 - n)
            return f"{rx_id} {n:02X} " + " ".join(padded[:7])
        lines = []
        len_hi = 0x10 | ((n >> 8) & 0x0F)
        len_lo = n & 0xFF
        first = payload_hex_bytes[:6]
        lines.append(f"{rx_id} {len_hi:02X} {len_lo:02X} " + " ".join(first))
        idx = 6
        seq = 1
        while idx < n:
            chunk = payload_hex_bytes[idx : idx + 7]
            if len(chunk) < 7:
                chunk = chunk + ["00"] * (7 - len(chunk))
            lines.append(f"{rx_id} 2{seq & 0x0F:X} " + " ".join(chunk))
            idx += 7
            seq += 1
        return "\n".join(lines)

    @staticmethod
    def _format_kwp_ath1(rx_id, payload_hex_bytes):
        """Formatea un payload hex como trama KWP2000 con encabezado ATH1 y checksum."""
        n = len(payload_hex_bytes)
        fmt = 0x80 | (n & 0x3F)
        src = int(str(rx_id or "10"), 16) & 0xFF
        frame = [fmt, 0xF1, src] + [int(b, 16) for b in payload_hex_bytes]
        cs = sum(frame) & 0xFF
        frame.append(cs)
        return " ".join(f"{b:02X}" for b in frame)

    def _simulate_elm_command(self, cmd):
        """Simula respuestas realistas ELM327 / ATH1 / UDS / 29-bit / KWP2000 según vehículo y módulo."""
        c = cmd.strip().upper()
        c_compact = c.replace(" ", "")

        if c_compact == "ATZ":
            self._demo_ath1 = False
            self._demo_tx = "7DF"
            self._demo_rx = ""
            self._demo_bus_protocol = "ATSP6"
            self._demo_cp = "18"
            self._demo_iia = ""
            self._demo_session = "01"
            return "ELM327 v2.1 (Simulador OBD2 Studio)"
        if c_compact in ("ATE0", "ATL0", "ATCAF1", "ATAL") or c_compact.startswith(("ATST", "ATSW")):
            return "OK"
        if c_compact in BUS_PROTOCOLS:
            self._demo_bus_protocol = c_compact
            return "OK"
        if c_compact == "ATDPN":
            bp = self._demo_bus_protocol or "ATSP6"
            num = bp[4:] if bp.startswith("ATSP") else bp[3:]
            return f"A{num or '6'}"
        if c_compact == "STI":
            return "?"
        if c_compact in ("ATFI", "ATSI"):
            return "BUS INIT: ...OK"
        if c_compact == "ATH1":
            self._demo_ath1 = True
            return "OK"
        if c_compact == "ATH0":
            self._demo_ath1 = False
            return "OK"
        if c_compact.startswith("ATIIA"):
            self._demo_iia = c_compact[5:] or "10"
            return "OK"
        if c_compact.startswith("ATCP"):
            self._demo_cp = c_compact[4:] or "18"
            return "OK"
        if c_compact.startswith("ATSH"):
            self._demo_tx = c_compact[4:] or "7DF"
            return "OK"
        if c_compact == "ATAR":
            self._demo_rx = ""
            return "OK"
        if c_compact.startswith("ATCRA"):
            self._demo_rx = c_compact[5:]
            return "OK"
        if c_compact == "ATRV":
            return f"{self.battery_voltage or 14.2}V"

        # Vehículo activo
        is_musso = "musso" in (self.vehicle_slug or "")
        fuel_type = (self._profile or {}).get("fuel_type", "universal")
        is_diesel = fuel_type == "diesel" or is_musso
        tx = self._demo_tx or "7DF"
        bp = self._demo_bus_protocol or "ATSP6"

        is_kwp = bp in ("ATSP3", "ATSP4", "ATSP5") or (len(tx) == 6 and tx.startswith("81"))
        is_29bit = (not is_kwp) and (bp in ("ATSP7", "ATSP9") or len(tx) == 6)

        if is_kwp:
            target = tx[2:4] if (len(tx) == 6 and tx.startswith("81")) else (self._demo_iia or tx)
            if target != "10":
                return "NO DATA"
            rx_id = "10"
        elif is_29bit:
            full_tx = f"{self._demo_cp}{tx}" if len(tx) == 6 else tx
            if full_tx in ("18DB33F1", "18DA10F1"):
                rx_id = "18DAF110"
            elif full_tx == "18DA18F1" and is_musso:
                rx_id = "18DAF118"
            else:
                return "NO DATA"
        else:
            if tx == "7E1":
                rx_id = "7E9"
            elif tx == "7D0":
                rx_id = "7D8"
            elif tx in ("7E0", "7DF"):
                rx_id = "7E8"
            else:
                return "NO DATA"
            if tx == "7E1" and not is_musso:
                return "NO DATA"

        if (not is_kwp) and self._demo_rx and self._demo_rx != rx_id:
            return "NO DATA"

        def wrap(payload_hex):
            if is_kwp:
                if self._demo_ath1:
                    return self._format_kwp_ath1(rx_id, payload_hex)
                return " ".join(payload_hex)
            if self._demo_ath1:
                return self._format_isotp_ath1(rx_id, payload_hex)
            if len(payload_hex) <= 7:
                return " ".join(payload_hex)
            lines = [f"{len(payload_hex):03X}"]
            for idx in range(0, len(payload_hex), 7):
                lines.append(f"{idx // 7}: " + " ".join(payload_hex[idx : idx + 7]))
            return "\n".join(lines)

        def ascii_hex(text):
            return [f"{ord(ch):02X}" for ch in text]

        # KWP2000 ReadECUIdentification (1A 80 / 1A 90) y StartDiagnosticSession (10 81)
        if is_kwp:
            if c_compact == "1A80":
                return wrap(["5A", "80"] + ascii_hex("KWP2000-ECM-01"))
            if c_compact == "1A90":
                return wrap(["5A", "90"] + ascii_hex("1HGCM82633A004352"))
            if c_compact in ("1081", "1001", "1003"):
                return wrap(["50", c_compact[2:]])

        # Servicio OBD-II 09 (VIN, CalID, CVN, IPT, ECU Name)
        if c_compact == "0902":
            vin = "KPA2022MUSSOD2201" if is_musso else "1HGCM82633A004352"
            return wrap(["49", "02", "01"] + ascii_hex(vin))
        if c_compact == "0904":
            cal = "DCM62AP-SY22-CAL" if is_musso else "GENERIC-CAL-01"
            return wrap(["49", "04", "01"] + ascii_hex(cal))
        if c_compact == "0906":
            cvn = ["A3", "4F", "91", "C2"] if is_musso else ["4B", "82", "19", "04"]
            return wrap(["49", "06", "01"] + cvn)
        if c_compact == "0908":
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
            ])
        if c_compact == "090A":
            ecu_name = "ECM-DelphiDCM62AP" if is_musso else "ECM-EngineControl"
            return wrap(["49", "0A", "01"] + ascii_hex(ecu_name))

        # UDS DiagnosticSessionControl (10 01 / 10 03)
        if c_compact in ("1001", "1003"):
            self._demo_session = c_compact[2:]
            return wrap(["50", c_compact[2:], "00", "32", "01", "F4"])

        # UDS TesterPresent (3E 00 / 3E 80)
        if c_compact in ("3E00", "3E80"):
            return wrap(["7E", "00"])

        # UDS ReadDataByIdentifier (22 XX XX)
        if c_compact.startswith("22") and len(c_compact) == 6:
            did = c_compact[2:]
            if rx_id in ("7E8", "18DAF110"):
                if did == "F186":
                    return wrap(["62", "F1", "86", getattr(self, "_demo_session", "01")])
                if did == "F18B":
                    return wrap(["62", "F1", "8B", "20", "22", "04", "18"])
                did_map = {
                    "F180": "BOOT-DCM62-100" if is_musso else "BOOT-GEN-01",
                    "F181": "APP-D22DTR-2204" if is_musso else "APP-GEN-01",
                    "F187": "DCM62AP-SY22" if (is_musso and rx_id == "7E8") else ("ECU-29BIT-01" if rx_id == "18DAF110" else "GEN-ECU-001"),
                    "F188": "SW-D22DTR-01" if is_musso else "SW-GEN-01",
                    "F189": "V2.4.18-R04" if is_musso else "V1.0.0",
                    "F18A": "DELPHI" if is_musso else "OEM-SUPPLIER",
                    "F18C": "SN202204881" if is_musso else "SN0000001",
                    "F190": "KPA2022MUSSOD2201" if is_musso else "1HGCM82633A004352",
                    "F191": "HW-DCM62AP-R2" if is_musso else "HW-GEN-01",
                    "F194": "DELPHI-DCM62" if is_musso else "OEM-STD",
                    "F195": "V2.4.18" if is_musso else "V1.0.0",
                    "F197": "Delphi DCM6.2AP" if (is_musso and rx_id == "7E8") else ("ECM 29-bit Demo" if rx_id == "18DAF110" else "Generic Engine ECM"),
                    "F19E": "ODX_DCM62AP_Q200" if is_musso else "ODX_GEN_ECM_01",
                }
                if did in did_map:
                    return wrap(["62", did[:2], did[2:]] + ascii_hex(did_map[did]))
                return wrap(["7F", "22", "31"])
            if rx_id in ("7E9", "18DAF118"):
                if did == "F186":
                    return wrap(["62", "F1", "86", getattr(self, "_demo_session", "01")])
                if did == "F187":
                    return wrap(["62", "F1", "87"] + ascii_hex("TCM-6AT-MUSSO"))
                if did == "F197":
                    return wrap(["62", "F1", "97"] + ascii_hex("6AT Transmission TCU"))
                if did == "F190":
                    return wrap(["62", "F1", "90"] + ascii_hex("KPA2022MUSSOD2201"))
                return wrap(["7F", "22", "31"])
            if rx_id == "7D8":
                abs_map = {
                    "F187": "ABS-ESP-MK100",
                    "F197": "ABS/ESP Controller",
                    "F190": "KPA2022MUSSOD2201" if is_musso else "1HGCM82633A004352",
                }
                if did in abs_map:
                    return wrap(["62", did[:2], did[2:]] + ascii_hex(abs_map[did]))
                return wrap(["7F", "22", "31"])

        # UDS ReadDTCInformation (19 02 AF / 19 04 / 19 06) & ClearDiagnosticInformation (14)
        if c_compact.startswith("1902"):
            if rx_id in ("7E8", "18DAF110") and not self.demo_dtc_cleared:
                return wrap(["59", "02", "AF", "02", "99", "00", "2F"])
            return wrap(["59", "02", "AF"])
        if c_compact.startswith("1904"):
            if rx_id in ("7E8", "18DAF110") and not self.demo_dtc_cleared:
                return wrap([
                    "59", "04", "02", "99", "00", "2F",
                    "01", "03",
                    "F4", "0C", "26", "48",
                    "F4", "0D", "52",
                    "F4", "05", "84",
                ])
            b1 = c_compact[4:6] if len(c_compact) >= 10 else "02"
            b2 = c_compact[6:8] if len(c_compact) >= 10 else "99"
            b3 = c_compact[8:10] if len(c_compact) >= 10 else "00"
            return wrap(["59", "04", b1, b2, b3, "00"])
        if c_compact.startswith("1906"):
            if rx_id in ("7E8", "18DAF110") and not self.demo_dtc_cleared:
                return wrap(["59", "06", "02", "99", "00", "2F", "01", "03", "0A", "01"])
            b1 = c_compact[4:6] if len(c_compact) >= 10 else "02"
            b2 = c_compact[6:8] if len(c_compact) >= 10 else "99"
            b3 = c_compact[8:10] if len(c_compact) >= 10 else "00"
            return wrap(["59", "06", b1, b2, b3, "00"])
        if c_compact.startswith("14"):
            self.demo_dtc_cleared = True
            return wrap(["54"])

        # OBD-II Modo 01 simulado
        if c_compact in ("0100", "0120", "0140", "0160", "0180"):
            return wrap(["41", c_compact[2:], "BE", "3F", "A8", "13"])
        if c_compact == "0101":
            byte_a = "00" if self.demo_dtc_cleared else "81"
            if is_diesel:
                return wrap(["41", "01", byte_a, "0F", "EB", "40" if self.demo_dtc_cleared else "00"])
            return wrap(["41", "01", byte_a, "07", "E5", "04" if self.demo_dtc_cleared else "00"])
        if c_compact == "0141":
            if is_diesel:
                return wrap(["41", "41", "00", "0F", "EB", "20"])
            return wrap(["41", "41", "00", "07", "E5", "04"])
        if c_compact == "0103":
            return wrap(["41", "03", "02", "00"])
        if c_compact == "0105":
            ect_val = min(88, int(round(self.latest.get("0105", {}).get("value", 85)))) + 40
            return wrap(["41", "05", f"{ect_val:02X}"])
        if c_compact == "0106":
            return wrap(["41", "06", "83"])
        if c_compact == "0107":
            return wrap(["41", "07", "7E"])
        if c_compact == "0108":
            return wrap(["41", "08", "82"])
        if c_compact == "0109":
            return wrap(["41", "09", "7F"])
        if c_compact == "010C":
            rpm = int(round(self.latest.get("010C", {}).get("value", 800))) * 4
            return wrap(["41", "0C", f"{(rpm >> 8) & 0xFF:02X}", f"{rpm & 0xFF:02X}"])
        if c_compact == "010D":
            spd = int(round(self.latest.get("010D", {}).get("value", 0)))
            return wrap(["41", "0D", f"{spd:02X}"])
        if c_compact == "010E":
            return wrap(["41", "0E", "9A"])
        if c_compact == "0114":
            return wrap(["41", "14", "8C", "80"])
        if c_compact == "0115":
            return wrap(["41", "15", "82", "FF"])
        if c_compact == "0121":
            return wrap(["41", "21", "00", "00"] if self.demo_dtc_cleared else ["41", "21", "00", "2A"])
        if c_compact == "0123":
            rail_bar = float(self.latest.get("0123", {}).get("value", 270.0))
            raw_rail = int(round(rail_bar * 10.0))
            return wrap(["41", "23", f"{(raw_rail >> 8) & 0xFF:02X}", f"{raw_rail & 0xFF:02X}"])
        if c_compact == "0124":
            return wrap(["41", "24", "80", "00", "80", "00"])
        if c_compact == "0130":
            return wrap(["41", "30", "03" if self.demo_dtc_cleared else "1E"])
        if c_compact == "0131":
            return wrap(["41", "31", "00", "0C"] if self.demo_dtc_cleared else ["41", "31", "01", "F4"])
        if c_compact == "0134":
            return wrap(["41", "34", "7F", "D0", "80", "00"])
        if c_compact == "0146":
            return wrap(["41", "46", "3D"])
        if c_compact == "014D":
            return wrap(["41", "4D", "00", "00"] if self.demo_dtc_cleared else ["41", "4D", "00", "55"])
        if c_compact == "014E":
            return wrap(["41", "4E", "00", "19"] if self.demo_dtc_cleared else ["41", "4E", "03", "E8"])
        if c_compact == "0151":
            return wrap(["41", "51", "04" if is_diesel else "01"])
        if c_compact == "0600":
            return wrap(["46", "00", "C0", "00", "00", "00"])
        if c_compact == "0601":
            if is_diesel:
                return wrap([
                    "46",
                    "01", "05", "10", "00", "28", "00", "00", "00", "78",
                    "B2", "01", "2C", "00", "50", "00", "00", "01", "90",
                ])
            return wrap([
                "46",
                "01", "05", "10", "00", "2D", "00", "00", "00", "78",
                "01", "07", "0B", "02", "BC", "00", "64", "03", "84",
            ])
        if c_compact == "0602":
            return wrap(["46", "02", "07", "0B", "02", "58", "00", "64", "03", "84"])
        if c_compact == "03":
            if self.demo_dtc_cleared:
                return wrap(["43", "00"])
            return wrap(["43", "01", "02", "99"])
        if c_compact in ("07", "0A"):
            return wrap([f"4{c_compact[1]}", "00"])
        if c_compact == "04":
            self.demo_dtc_cleared = True
            return wrap(["44"])

        return "NO DATA"

    def _persist_app_log_entry(self, entry, session_id=None):
        sid = session_id if session_id is not None else self.active_session_id
        if not sid or (self.mode == "replay" and self._replay_readonly):
            return
        self.db.log_app_event(
            session_id=sid,
            level=entry.get("level", "info"),
            scope=entry.get("scope", "app"),
            event=entry.get("event", "log"),
            message=entry.get("message", ""),
            data=entry.get("data"),
            layer=entry.get("layer", "python"),
            duration_ms=entry.get("duration_ms"),
            ts=entry.get("ts"),
            iso_time=entry.get("iso_time"),
        )

    def _is_connected(self):
        return self.mode in ("demo", "replay") or (self.mode != "disconnected" and self.sock is not None)

    def _load_replay_session(self, session_id):
        raw_logs = self.db.get_session_raw_logs(int(session_id), limit=10000)
        samples = self.db.get_session_samples(int(session_id), limit=50000)
        self._replay_logs = raw_logs
        self._replay_samples = samples
        self._replay_by_mod_cmd = {}
        self._replay_by_cmd = {}
        self._replay_cursors = {}
        self._replay_sample_streams = {}
        self._replay_sample_cursors = {}
        self._replay_tx = "7DF"
        self._replay_rx = ""

        for row in raw_logs:
            c_compact = "".join(str(row.get("command") or "").split()).upper()
            if not c_compact:
                continue
            mod = str(row.get("module_code") or "ECM").strip().upper()
            entry = {
                "raw_response": row.get("raw_response") or "",
                "tx_id": row.get("tx_id"),
                "rx_id": row.get("rx_id"),
                "module_code": mod,
            }
            self._replay_by_mod_cmd.setdefault((mod, c_compact), []).append(entry)
            self._replay_by_cmd.setdefault(c_compact, []).append(entry)

        for smp in samples:
            sk = smp.get("signal_key")
            if sk:
                self._replay_sample_streams.setdefault(sk, []).append(smp)

    def _replay_respond(self, cmd, module_code=None):
        c_compact = "".join(str(cmd or "").split()).upper()
        eff_mod = str(module_code or self.active_module_code or "ECM").strip().upper()

        if c_compact == "ATZ":
            self._replay_tx = "7DF"
            self._replay_rx = ""
        elif c_compact.startswith("ATSH"):
            self._replay_tx = c_compact[4:] or "7DF"
        elif c_compact == "ATAR":
            self._replay_rx = ""
        elif c_compact.startswith("ATCRA"):
            self._replay_rx = c_compact[5:]

        mod_key = (eff_mod, c_compact)
        if mod_key in self._replay_by_mod_cmd:
            entries = self._replay_by_mod_cmd[mod_key]
            cur_key = ("mod", eff_mod, c_compact)
            idx = self._replay_cursors.get(cur_key, 0)
            ent = entries[idx % len(entries)]
            self._replay_cursors[cur_key] = (idx + 1) % len(entries)
            return ent["raw_response"], ent.get("tx_id"), ent.get("rx_id")

        if c_compact in self._replay_by_cmd:
            entries = self._replay_by_cmd[c_compact]
            cur_key = ("cmd", c_compact)
            idx = self._replay_cursors.get(cur_key, 0)
            ent = entries[idx % len(entries)]
            self._replay_cursors[cur_key] = (idx + 1) % len(entries)
            return ent["raw_response"], ent.get("tx_id"), ent.get("rx_id")

        # Fallback a telemetry_samples si es un PID 01XX o ATRV sin traza directa en raw_bus_logs
        if c_compact == "ATRV":
            stream = self._replay_sample_streams.get("ATRV")
            if stream:
                idx = self._replay_sample_cursors.get("ATRV", 0)
                smp = stream[idx % len(stream)]
                self._replay_sample_cursors["ATRV"] = (idx + 1) % len(stream)
                v = smp.get("value_num")
                if v is not None:
                    return f"{v}V", None, None
            return f"{self.battery_voltage or 14.0}V", None, None

        if c_compact.startswith("01") and len(c_compact) == 4:
            stream = self._replay_sample_streams.get(c_compact)
            if stream:
                idx = self._replay_sample_cursors.get(c_compact, 0)
                smp = stream[idx % len(stream)]
                self._replay_sample_cursors[c_compact] = (idx + 1) % len(stream)
                raw_hex = str(smp.get("raw_hex") or "").strip().upper()
                tokens = [t for t in raw_hex.split() if len(t) == 2 and all(ch in "0123456789ABCDEF" for ch in t)]
                if tokens:
                    return f"41 {c_compact[2:]} {' '.join(tokens)}", "7DF", "7E8"

        if c_compact == "ATZ":
            return self.adapter_version or "ELM327 Replay", None, None
        if c_compact == "ATDP":
            return self.protocol or "AUTO, ISO 15765-4 (CAN 11/500)", None, None
        if c_compact in ("ATE0", "ATL0", "ATH1", "ATH0", "ATCAF1", "ATAL", "ATAR", "ATFI", "ATSI") or any(
            c_compact.startswith(p) for p in ("ATSP", "ATST", "ATSH", "ATCRA", "ATCP", "ATIIA", "ATSW")
        ):
            return "OK", self._replay_tx, self._replay_rx or None

        return "NO DATA", self._replay_tx, self._replay_rx or None

    def _transact_logged(self, cmd, delay=0.06, module_code=None, tx_id=None, rx_id=None, direction="tx_rx"):
        """Ejecuta comando en vivo, demo o replay y registra automáticamente en raw_bus_logs."""
        clean_cmd = cmd.strip()
        if self._monitor_active:
            raise RuntimeError("Monitor pasivo activo; detenlo antes de enviar comandos al bus")
        if self.mode == "demo":
            raw = self._simulate_elm_command(clean_cmd)
            eff_tx = tx_id or self._demo_tx
            eff_rx = rx_id or self._demo_rx or None
        elif self.mode == "replay":
            raw, rep_tx, rep_rx = self._replay_respond(clean_cmd, module_code=module_code)
            eff_tx = tx_id or rep_tx or self._replay_tx
            eff_rx = rx_id or rep_rx or self._replay_rx or None
        elif self.mode == "slcan" and self.sock:
            raw, sl_tx, sl_rx = self._slcan_transact(clean_cmd, delay=delay, tx_id=tx_id, rx_id=rx_id)
            eff_tx = tx_id or sl_tx
            eff_rx = rx_id or sl_rx
        elif self.sock:
            raw = self._raw_cmd(clean_cmd, delay=delay)
            eff_tx = tx_id
            eff_rx = rx_id
        else:
            raise RuntimeError("Adaptador no conectado")

        parsed = parse_elm_frames(raw)
        if not eff_rx and parsed["frames"]:
            first_rx = parsed["frames"][0].get("rx_id")
            if first_rx and first_rx != "DEFAULT":
                eff_rx = first_rx

        status = "ok"
        if parsed["negative_responses"]:
            status = "nrc"
            nrc0 = parsed["negative_responses"][0]
            nrc_code = nrc0.get("nrc", "??")
            self.app_logger.log_once(
                f"nrc:{clean_cmd}:{nrc_code}",
                level="debug",
                scope="bus",
                event="uds_nrc",
                message=f"{clean_cmd} -> NRC {nrc_code} ({nrc0.get('description', '')})",
                data={"cmd": clean_cmd, "module": module_code or self.active_module_code, "nrc": nrc0},
                cooldown_s=30.0,
            )
        elif parsed["errors"]:
            status = "error"
            self.app_logger.log_once(
                f"bus_err:{clean_cmd}:{parsed['errors'][0]}",
                level="warn",
                scope="bus",
                event="adapter_error",
                message=f"{clean_cmd}: {parsed['errors'][0]}",
                data={"cmd": clean_cmd, "module": module_code or self.active_module_code, "errors": parsed["errors"]},
                cooldown_s=15.0,
            )

        norm_cmd = normalize_bus_protocol(clean_cmd)
        if norm_cmd in BUS_PROTOCOLS and not parsed["errors"]:
            self.bus_protocol = norm_cmd

        if self.active_session_id and not (self.mode == "replay" and self._replay_readonly):
            try:
                self.db.log_raw_bus(
                    session_id=self.active_session_id,
                    command=clean_cmd,
                    raw_response=raw,
                    module_code=module_code or self.active_module_code,
                    tx_id=eff_tx,
                    rx_id=eff_rx,
                    parsed={
                        "frames": [
                            {
                                "rx_id": f["rx_id"],
                                "payload": f["payload"],
                                "is_negative": f["is_negative"],
                                "nrc": f["nrc"],
                            }
                            for f in parsed["frames"]
                        ],
                        "errors": parsed["errors"],
                    },
                    status=status,
                    direction=direction,
                    bus_protocol=self.bus_protocol,
                    dialect=self.dialect,
                )
            except Exception as exc:
                self.app_logger.log_once(
                    "db_log_raw_err",
                    level="error",
                    scope="bus",
                    event="db_log_raw_error",
                    message=f"Error persistiendo trama raw: {exc}",
                    data={"cmd": clean_cmd, "session_id": self.active_session_id},
                    cooldown_s=15.0,
                )
        return raw, parsed

    def connect(
        self,
        ip="192.168.0.10",
        port=35000,
        mode="live",
        vehicle_slug=None,
        connection_id=None,
        replay_session_id=None,
        replay_readonly=True,
        can_baud=500,
        listen_only=False,
    ):
        t0 = time.monotonic()
        self.disconnect()
        self.app_logger.info(
            "bridge",
            "connect_start",
            f"Iniciando conexión ({mode})",
            data={
                "mode": mode,
                "ip": ip,
                "port": port,
                "vehicle_slug": vehicle_slug,
                "replay_session_id": replay_session_id,
            },
        )
        with self._bus_lock, self.lock:
            if mode == "replay":
                if replay_session_id is None:
                    self.app_logger.warn("bridge", "connect_error", "Se requiere replay_session_id para mode='replay'", duration_ms=(time.monotonic() - t0) * 1000)
                    return False, "Se requiere replay_session_id para mode='replay'"
                try:
                    sid = int(replay_session_id)
                except (TypeError, ValueError):
                    self.app_logger.warn("bridge", "connect_error", "replay_session_id inválido", duration_ms=(time.monotonic() - t0) * 1000)
                    return False, "replay_session_id inválido"
                sess = self.db.get_session(sid)
                if not sess:
                    self.app_logger.warn("bridge", "connect_error", f"Sesión #{sid} no encontrada", duration_ms=(time.monotonic() - t0) * 1000)
                    return False, f"Sesión #{sid} no encontrada"

                target_slug = vehicle_slug or sess.get("vehicle_slug") or self.vehicle_slug
                if target_slug:
                    self.set_vehicle(target_slug)
                else:
                    self._reload_profile(self.vehicle_slug)

                self._load_replay_session(sid)
                self._replay_session_id = sid
                self._replay_readonly = bool(replay_readonly)
                self.mode = "replay"
                self.ip = ip
                self.port = int(port)
                self.last_error = None
                self.adapter_version = f"Session Replay #{sid} ({sess.get('mode', 'session')})"
                self.protocol = sess.get("protocol") or "SQLite Session Replay"
                self.battery_voltage = None
                atrv_stream = self._replay_sample_streams.get("ATRV")
                if atrv_stream and atrv_stream[0].get("value_num") is not None:
                    self.battery_voltage = float(atrv_stream[0]["value_num"])
                elif "ATRV" in self._replay_by_cmd:
                    try:
                        v_raw = self._replay_by_cmd["ATRV"][0]["raw_response"]
                        self.battery_voltage = float(str(v_raw).replace("V", "").strip())
                    except Exception as exc:
                        self.app_logger.warn("bridge", "replay_atrv_parse_error", f"Error parseando ATRV en replay: {exc}")

                recorded_pids = set(self._replay_sample_streams.keys())
                for cmd_key in self._replay_by_cmd.keys():
                    if cmd_key.startswith("01") and len(cmd_key) == 4:
                        recorded_pids.add(cmd_key)
                obd_sigs = [
                    s["signal_key"]
                    for s in (self._profile or {}).get("signals", [])
                    if s.get("command", "").startswith("01") or s.get("command") == "ATRV"
                ]
                merged_sup = list(dict.fromkeys(list(recorded_pids) + obd_sigs))
                self.supported_ids = merged_sup or list(DEFAULT_SUPPORTED_PIDS)
                self.connected_at = time.time()

                if not self._replay_readonly:
                    self.active_session_id = self.db.create_session(
                        vehicle_slug=self.vehicle_slug,
                        mode="replay",
                        adapter_version=self.adapter_version,
                        protocol=self.protocol,
                        connection_id=connection_id,
                        vin=sess.get("vin"),
                    )
                else:
                    self.active_session_id = None

                self._poll_once_replay(list(self.watch_ids))
                self._start_poller()
                self.app_logger.info(
                    "bridge",
                    "connect_ok",
                    f"Replay iniciado para sesión #{sid}",
                    duration_ms=(time.monotonic() - t0) * 1000,
                    data={
                        "mode": "replay",
                        "protocol": self.protocol,
                        "vehicle_slug": self.vehicle_slug,
                        "vin": sess.get("vin"),
                        "replay_session_id": sid,
                        "session_id": self.active_session_id,
                    },
                )
                return True, (
                    f"Replay iniciado para sesión #{sid} "
                    f"({len(self._replay_logs)} tramas, {len(self._replay_samples)} muestras)"
                )

            if vehicle_slug:
                self.set_vehicle(vehicle_slug)
            else:
                self._reload_profile(self.vehicle_slug)

            self.ip = ip
            self.port = int(port)
            self.last_error = None
            profile_name = self._profile["name"] if self._profile else self.vehicle_slug

            if mode == "demo":
                self.mode = "demo"
                self.adapter_version = f"ELM327 v2.1 (Simulador {profile_name})"
                self.protocol = "ISO 15765-4 CAN (11 bit, 500 kbaud)"
                self.bus_protocol = self._demo_bus_protocol or "ATSP6"
                self.dialect = "elm"
                self.adapter_capabilities = {
                    "adapter_family": "elm327_demo",
                    "sti": None,
                    "protocol_number": "6",
                    "supports_stn": False,
                    "supports_ms_can": False,
                    "supports_sw_can": False,
                    "supports_j1850": False,
                }
                self.battery_voltage = 14.2
                self._demo_ath1 = True
                self._demo_tx = "7DF"
                self._demo_rx = ""
                obd_sigs = [
                    s["signal_key"]
                    for s in (self._profile or {}).get("signals", [])
                    if s.get("command", "").startswith("01") or s.get("command") == "ATRV"
                ]
                self.supported_ids = obd_sigs or list(DEFAULT_SUPPORTED_PIDS)
                self.connected_at = time.time()
                self._demo_start = time.time()
                self.active_session_id = self.db.create_session(
                    vehicle_slug=self.vehicle_slug,
                    mode="demo",
                    adapter_version=self.adapter_version,
                    protocol=self.protocol,
                    connection_id=connection_id,
                )
                self._start_poller()
                self.app_logger.info(
                    "bridge",
                    "connect_ok",
                    f"Modo Simulación Demo iniciado con perfil {profile_name}",
                    duration_ms=(time.monotonic() - t0) * 1000,
                    data={
                        "mode": "demo",
                        "protocol": self.protocol,
                        "vehicle_slug": self.vehicle_slug,
                        "vin": None,
                        "session_id": self.active_session_id,
                    },
                )
                return True, f"Modo Simulación Demo iniciado con perfil {profile_name}"

            if mode == "slcan":
                try:
                    eff_baud = int(can_baud or 500)
                    baud_cmd = SLCAN_BAUD_CMDS.get(eff_baud, "S6")
                    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                    s.settimeout(3.5)
                    s.connect((self.ip, self.port))
                    self.sock = s
                    self._slcan_can_baud = eff_baud
                    self._slcan_tx = "7DF"
                    self._slcan_rx = ""
                    self._slcan_cp = "18"
                    self._slcan_listen_only = bool(listen_only)
                    open_cmd = "L" if self._slcan_listen_only else "O"

                    # Close any stale channel (NACK is acceptable if already closed)
                    self._slcan_cmd_ack("C", timeout_s=0.25)
                    ver_ok, _, fw_ver = self._slcan_cmd_ack("V", timeout_s=0.3)
                    fw_ver = fw_ver.strip() if ver_ok and fw_ver else ""

                    baud_ok, baud_status, _ = self._slcan_cmd_ack(baud_cmd, timeout_s=0.45)
                    if not baud_ok:
                        raise RuntimeError(
                            f"Handshake SLCAN fallido en {baud_cmd} ({eff_baud} kbps): {baud_status}"
                        )
                    open_ok, open_status, _ = self._slcan_cmd_ack(open_cmd, timeout_s=0.45)
                    if not open_ok:
                        raise RuntimeError(
                            f"Handshake SLCAN fallido en {open_cmd} ({'solo escucha' if self._slcan_listen_only else 'TX/RX'}): {open_status}"
                        )

                    self.adapter_version = f"SLCAN {fw_ver} ({eff_baud} kbps)" if fw_ver else f"SLCAN TCP ({eff_baud} kbps)"
                    self.protocol = (
                        f"SLCAN Pasivo {eff_baud} kbps (L)"
                        if self._slcan_listen_only
                        else f"SLCAN Raw CAN ({eff_baud} kbps)"
                    )
                    self.bus_protocol = "ATSP8" if eff_baud == 250 else ("ATSPB" if eff_baud == 125 else "ATSP6")
                    self.dialect = "slcan"
                    self.adapter_capabilities = {
                        "adapter_family": "slcan",
                        "sti": None,
                        "protocol_number": "6",
                        "supports_slcan": True,
                        "supports_stn": False,
                        "supports_ms_can": True,
                        "supports_sw_can": False,
                        "supports_j1850": False,
                        "can_baud": eff_baud,
                        "listen_only": self._slcan_listen_only,
                    }
                    self.mode = "slcan"
                    self.connected_at = time.time()
                    self.active_session_id = self.db.create_session(
                        vehicle_slug=self.vehicle_slug,
                        mode="slcan",
                        adapter_version=self.adapter_version,
                        protocol=self.protocol,
                        connection_id=connection_id,
                    )
                    self.app_logger.info(
                        "bridge",
                        "connect_ok",
                        f"Conectado por SLCAN ({self.ip}:{self.port} @ {eff_baud} kbps, {'listen-only' if self._slcan_listen_only else 'TX/RX'})",
                        duration_ms=(time.monotonic() - t0) * 1000,
                        data={
                            "mode": "slcan",
                            "ip": self.ip,
                            "port": self.port,
                            "can_baud": eff_baud,
                            "listen_only": self._slcan_listen_only,
                            "fw_version": fw_ver or None,
                            "session_id": self.active_session_id,
                        },
                    )
                    return True, f"Conectado por {'SLCAN Pasivo' if self._slcan_listen_only else 'SLCAN'} ({self.ip}:{self.port} @ {eff_baud} kbps)"
                except Exception as e:
                    if self.sock:
                        try:
                            self.sock.close()
                        except Exception:
                            pass
                    self.sock = None
                    self.mode = "disconnected"
                    self.last_error = str(e)
                    return False, f"Error conectando por SLCAN a {self.ip}:{self.port}: {e}"

            try:
                s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                s.settimeout(3.5)
                s.connect((self.ip, self.port))
                self.sock = s

                init_bp = self._resolve_initial_bus_protocol()
                init_bp_cmd = format_bus_protocol_cmd(init_bp)
                atz = self._raw_cmd("ATZ", delay=0.4)
                self._raw_cmd("ATE0", delay=0.1)
                self._raw_cmd("ATL0", delay=0.1)
                self._raw_cmd("ATH1", delay=0.1)
                self._raw_cmd(init_bp_cmd, delay=0.15)
                self._raw_cmd("ATST32", delay=0.1)  # Timeout adaptativo 200ms para respuestas rápidas

                atdp = self._raw_cmd("ATDP", delay=0.1).replace("ATDP", "").strip()
                atdpn = self._raw_cmd("ATDPN", delay=0.08)
                sti = self._raw_cmd("STI", delay=0.08)
                fp = detect_adapter_capabilities(
                    atz_text=atz,
                    sti_text=sti,
                    atdpn_text=atdpn,
                    fallback_bp=init_bp,
                )
                atdp_up = atdp.upper()
                if not atdp or atdp_up in ("OK", "?", "ERROR", "NO DATA"):
                    detected_proto = BUS_PROTOCOLS.get(fp["bus_protocol"], {}).get("name", "OBD-II Auto (ATSP0)")
                else:
                    detected_proto = atdp

                atrv = self._raw_cmd("ATRV", delay=0.15)
                self.battery_voltage = parse_atrv_voltage(atrv)
                if self.battery_voltage is None and atrv:
                    self.app_logger.warn("bridge", "atrv_parse_error", f"No se pudo parsear ATRV '{atrv}'")

                self.adapter_version = atz.replace("ATZ", "").strip() or "ELM327 Wi-Fi"
                self.protocol = detected_proto
                self.bus_protocol = fp["bus_protocol"]
                self.dialect = fp["dialect"]
                self.adapter_capabilities = fp["capabilities"]
                self.mode = mode if mode in ("live", "relay") else "live"
                self.connected_at = time.time()
                self.active_session_id = self.db.create_session(
                    vehicle_slug=self.vehicle_slug,
                    mode=self.mode,
                    adapter_version=self.adapter_version,
                    protocol=self.protocol,
                    connection_id=connection_id,
                )

                if self.mode == "live":
                    # Descubrir PIDs reales soportados por el vehículo y arrancar poller interno
                    self._discover_supported_pids()
                    if (
                        not self._last_0100_ok
                        and self.bus_protocol == "ATSP0"
                        and re.search(r"BUS INIT|UNABLE TO CONNECT|NO DATA", self._last_0100_raw or "", re.IGNORECASE)
                    ):
                        locked_proto = None
                        for proto in ("ATSP6", "ATSP7", "ATSP8", "ATSP9"):
                            sp_res = self._raw_cmd(proto, delay=0.12)
                            if re.search(r"\?|ERROR", sp_res or "", re.IGNORECASE):
                                continue
                            probe, _ = self._transact_logged("0100", delay=0.2)
                            if len(extract_data_bytes(probe, "41", "00")) >= 4:
                                locked_proto = proto
                                self.bus_protocol = proto
                                self.protocol = BUS_PROTOCOLS.get(proto, {}).get("name", proto)
                                self.app_logger.info(
                                    "bridge",
                                    "elm_protocol_fallback_locked",
                                    f"Protocolo CAN explícito bloqueado tras fallo ATSP0: {proto}",
                                    data={"protocol": proto, "response": str(probe or "")[:80]},
                                    session_id=self.active_session_id,
                                )
                                self._discover_supported_pids()
                                break
                        if not locked_proto:
                            self._raw_cmd("ATSP0", delay=0.1)
                            self.bus_protocol = "ATSP0"
                    self._start_poller()
                self.app_logger.info(
                    "bridge",
                    "connect_ok",
                    f"Conectado a {self.adapter_version} ({self.ip}:{self.port})",
                    duration_ms=(time.monotonic() - t0) * 1000,
                    data={
                        "mode": self.mode,
                        "protocol": self.protocol,
                        "adapter_version": self.adapter_version,
                        "vehicle_slug": self.vehicle_slug,
                        "vin": None,
                        "session_id": self.active_session_id,
                    },
                )
                return True, f"Conectado a {self.adapter_version} ({self.ip}:{self.port})"
            except Exception as e:
                if self.sock:
                    try:
                        self.sock.close()
                    except Exception as close_exc:
                        self.app_logger.debug("bridge", "socket_close_error", str(close_exc))
                self.sock = None
                self.mode = "disconnected"
                self.last_error = str(e)
                self.app_logger.error(
                    "bridge",
                    "connect_error",
                    f"Error conectando a {self.ip}:{self.port}: {e}",
                    duration_ms=(time.monotonic() - t0) * 1000,
                    data={"mode": mode, "ip": self.ip, "port": self.port, "error": str(e)},
                )
                return False, f"Error conectando a {self.ip}:{self.port}: {e}"

    def _discover_supported_pids(self):
        """Consulta 0100, 0120, 0140, 0160, 0180 para detectar todos los sensores del vehículo."""
        discovered_raw_pids = set()
        self._last_0100_ok = False
        self._last_0100_raw = ""
        bases = [("0100", 0x00), ("0120", 0x20), ("0140", 0x40), ("0160", 0x60), ("0180", 0x80)]
        for cmd_hex, base_num in bases:
            resp, _ = self._transact_logged(cmd_hex, delay=0.12)
            if cmd_hex == "0100":
                self._last_0100_raw = resp or ""
            data = extract_data_bytes(resp, "41", cmd_hex[2:])
            if len(data) >= 4:
                if cmd_hex == "0100":
                    self._last_0100_ok = True
                for p in parse_bitmask_pids(base_num, data):
                    discovered_raw_pids.add(p)
            else:
                break

        if discovered_raw_pids:
            matched = []
            seen = set()
            for sig in (self._profile or {}).get("signals", []):
                cmd = str(sig.get("command") or "").strip().upper()
                sid = sig.get("signal_key")
                if sid and (cmd == "ATRV" or cmd in discovered_raw_pids) and sid not in seen:
                    matched.append(sid)
                    seen.add(sid)
            for item in ALL_SAE_CATALOG:
                if (item["pid"] == "ATRV" or item["pid"] in discovered_raw_pids) and item["id"] not in seen:
                    matched.append(item["id"])
                    seen.add(item["id"])
            if matched:
                self.supported_ids = matched

    def disconnect(self):
        with self._monitor_lifecycle_lock:
            self._disconnecting = True
            self._poller_paused = False
            self.stop_bus_monitor()
        try:
            # Safety: always stop keepalive & clear UDS state; return active 0x2F controls if still connected
            uds_mgr = self._uds_mgr
            if uds_mgr is not None:
                try:
                    with self._bus_lock:
                        snap = uds_mgr.snapshot()
                        if (snap["session_active"] or snap["active_io_controls"]) and self._is_connected():
                            uds_mgr.close_session()
                        else:
                            uds_mgr.reset_local_state()
                except Exception:
                    try:
                        uds_mgr.reset_local_state()
                    except Exception:
                        pass
                self._uds_module_code = None
                self._uds_tx_id = None
                self._uds_rx_id = None
            with self._bus_lock:
                if self.mode == "slcan" and self.sock:
                    try:
                        self.sock.sendall(b"C\r")
                    except Exception:
                        pass
            self._stop_poller()
            self.stop_log()
            with self._bus_lock, self.lock:
                prev_mode = self.mode
                prev_sid = self.active_session_id
                prev_polls = self.poll_count
                if prev_mode != "disconnected" or prev_sid:
                    self.app_logger.info(
                        "bridge",
                        "disconnect",
                        f"Desconectando puente ({prev_mode})",
                        data={"mode": prev_mode, "poll_count": prev_polls, "session_id": prev_sid},
                        session_id=prev_sid,
                    )
                if self.sock:
                    try:
                        self.sock.close()
                    except Exception as exc:
                        self.app_logger.warn("bridge", "socket_close_error", f"Error cerrando socket: {exc}", session_id=prev_sid)
                    self.sock = None
                if self.active_session_id:
                    try:
                        self.db.close_session(
                            self.active_session_id,
                            status="closed",
                            summary={"poll_count": self.poll_count},
                        )
                    except Exception as exc:
                        self.app_logger.error("bridge", "close_session_error", f"Error cerrando sesión #{self.active_session_id}: {exc}", session_id=prev_sid)
                    self.active_session_id = None
                self._replay_session_id = None
                self._replay_readonly = True
                self._replay_logs = []
                self._replay_samples = []
                self._replay_by_mod_cmd = {}
                self._replay_by_cmd = {}
                self._replay_cursors = {}
                self._replay_sample_streams = {}
                self._replay_sample_cursors = {}
                self.mode = "disconnected"
                self.connected_at = None
                self.bus_protocol = None
                self.dialect = "elm"
                self._slcan_listen_only = False
                self.adapter_capabilities = {}
        finally:
            self._disconnecting = False

    def _start_poller(self):
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._poll_loop, daemon=True)
        self._thread.start()

    def _stop_poller(self):
        self._stop_event.set()
        with self.lock:
            sock = self.sock
            thread = self._thread
        if sock:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass
            try:
                sock.close()
            except Exception:
                pass
        if thread and thread.is_alive():
            thread.join(timeout=1.5)
        with self._bus_lock, self.lock:
            self.sock = None
            self._thread = None

    def set_watch_ids(self, ids):
        with self.lock:
            valid = [i for i in ids if i in CATALOG_BY_ID or i in self._signal_defs]
            if valid:
                self.watch_ids = valid

    def _record_value(self, sensor_id, val, raw_hex=""):
        ts = time.time()
        ts_str = datetime.fromtimestamp(ts).strftime("%H:%M:%S")
        entry = {
            "id": sensor_id,
            "value": val,
            "raw": raw_hex,
            "ts": ts,
            "time": ts_str,
        }
        self.latest[sensor_id] = entry
        if sensor_id not in self.history:
            self.history[sensor_id] = deque(maxlen=180)
        self.history[sensor_id].append({"t": ts_str, "v": val})

    def _decode_polled_signal(self, sid, cmd, raw, sig_def, cat_meta):
        """Decodifica una respuesta OBD/UDS dando precedencia a la definición del perfil."""
        c_up = "".join(str(cmd or "").split()).upper()
        if c_up == "ATRV":
            val = parse_atrv_voltage(raw)
            if val is not None:
                self.battery_voltage = val
                unit = (sig_def or cat_meta or {}).get("unit", "V")
                return val, unit, str(raw)
            self.app_logger.log_once(
                "decode_atrv_err",
                level="warn",
                scope="decoder",
                event="atrv_decode_error",
                message=f"ATRV inválido descartado '{raw}'",
                cooldown_s=30.0,
            )
            return None, "", ""

        expected_prefix = (sig_def or {}).get("response_prefix")
        if not expected_prefix:
            if c_up.startswith("01") and len(c_up) == 4:
                expected_prefix = f"41{c_up[2:]}"
            elif c_up.startswith("22") and len(c_up) == 6:
                expected_prefix = f"62{c_up[2:]}"

        data, _, _ = extract_response_payload(raw, expected_prefix)
        if not data and c_up.startswith("01") and len(c_up) == 4:
            data = extract_data_bytes(raw, "41", c_up[2:])
        if not data:
            return None, "", ""

        raw_hex = " ".join(data)
        val = None
        unit = ""
        try:
            if sig_def:
                val = decode_signal(sig_def, data, raw_text=raw)
                unit = sig_def.get("unit", "")
            elif cat_meta and len(data) >= cat_meta["min_bytes"] and cat_meta["decoder"]:
                val = cat_meta["decoder"](data)
                unit = cat_meta.get("unit", "")
        except Exception as exc:
            self.app_logger.log_once(
                f"decode_err:{sid}",
                level="warn",
                scope="decoder",
                event="signal_decode_error",
                message=f"Error decodificando {sid}: {exc}",
                data={"signal_id": sid, "cmd": cmd, "data": data},
                cooldown_s=30.0,
            )
            val = None
        return val, unit, raw_hex

    def _poll_once_live(self, target_ids):
        """Agrupa por módulo y comando físico, conmutando headers cuando hay múltiples ECUs."""
        module_groups = {}
        for sid in target_ids:
            sig_def = self._signal_defs.get(sid)
            cat_meta = CATALOG_BY_ID.get(sid)
            if not sig_def and not cat_meta:
                continue
            pid = str((sig_def or cat_meta).get("command") or (cat_meta or {}).get("pid") or sid).strip().upper()
            mod_code = str((sig_def or {}).get("module_code") or "ECM").strip().upper()
            pid_map = module_groups.setdefault(mod_code, {})
            pid_map.setdefault(pid, []).append((sid, sig_def, cat_meta))

        ordered_mods = sorted(module_groups.keys(), key=lambda m: (0 if m == "ECM" else 1, m))
        samples_batch = []
        switched_mod = None
        try:
            for mod_code in ordered_mods:
                pid_groups = module_groups[mod_code]
                mod_def = self._modules_by_code.get(mod_code)
                has_bus_cmds = any(p != "ATRV" for p in pid_groups.keys())
                tx_id = (mod_def or {}).get("tx_id") or (mod_def or {}).get("tx_header")
                rx_id = (mod_def or {}).get("rx_id") or (mod_def or {}).get("rx_header")

                if has_bus_cmds:
                    if mod_code != "ECM" and mod_def:
                        with self._bus_lock:
                            if self._stop_event.is_set() or not self.sock:
                                break
                            for sc in build_module_switch_cmds(mod_def, adapter_caps=self.adapter_capabilities):
                                self._transact_logged(
                                    sc, delay=0.03, module_code=mod_code, tx_id=tx_id, rx_id=rx_id
                                )
                        switched_mod = mod_def
                    elif mod_code == "ECM" and switched_mod is not None:
                        with self._bus_lock:
                            self._restore_functional_bus(switched_mod)
                        switched_mod = None

                for pid, items in pid_groups.items():
                    if self._stop_event.is_set():
                        break
                    with self._bus_lock:
                        if not self.sock:
                            break
                        raw, _ = self._transact_logged(
                            pid,
                            delay=0.06,
                            module_code=mod_code,
                            tx_id=tx_id if mod_code != "ECM" else None,
                            rx_id=rx_id if mod_code != "ECM" else None,
                        )

                    with self.lock:
                        has_raw = bool(str(raw or "").strip())
                        for sid, sig_def, cat_meta in items:
                            val, unit, raw_hex = self._decode_polled_signal(sid, pid, raw, sig_def, cat_meta)
                            if val is not None:
                                self._record_value(sid, val, raw_hex)
                                samples_batch.append({
                                    "signal_key": sid,
                                    "value": val,
                                    "unit": unit,
                                    "raw_hex": raw_hex,
                                })
                            elif has_raw:
                                self.latest.pop(sid, None)
        finally:
            if switched_mod is not None:
                with self._bus_lock:
                    if self.sock:
                        self._restore_functional_bus(switched_mod)

        if self.active_session_id and samples_batch:
            try:
                self.db.log_telemetry_batch(self.active_session_id, samples_batch)
            except Exception as exc:
                self.app_logger.log_once(
                    "live_db_batch_err",
                    level="error",
                    scope="poller",
                    event="db_persist_error",
                    message=f"Error guardando muestras live: {exc}",
                    data={"session_id": self.active_session_id, "count": len(samples_batch)},
                    cooldown_s=15.0,
                )

    def _poll_once_demo(self, target_ids):
        """Genera telemetría realista y registra muestras y trazas de bus en SQLite."""
        elapsed = time.time() - self._demo_start
        coolant = min(87.5, 42.0 + elapsed * 0.45) + math.sin(elapsed * 0.2) * 0.4
        wave = max(0.0, math.sin(elapsed * 0.35))
        is_rev = wave > 0.65
        rev_factor = ((wave - 0.65) / 0.35) if is_rev else 0.0

        rpm = round(780 + rev_factor * 1750 + math.sin(elapsed * 3) * 8)
        pedal = round(18.8 + rev_factor * 24.0, 1)
        baro = 100
        cmd_kpa = round(109.0 + rev_factor * 48.0, 1)
        act_kpa = round(102.0 + rev_factor * 42.0, 1)
        map_kpa = round(act_kpa)
        maf = round(8.5 + rev_factor * 36.0, 2)
        rail = round(265.0 + rev_factor * 490.0, 1)

        sim_values = {
            "0105": round(coolant, 1),
            "0167": round(coolant - 0.5, 1),
            "015C": round(min(84.0, 38.0 + elapsed * 0.35), 1),
            "016B": round(78.0 + rev_factor * 65.0, 1),
            "010F": round(27.0 + math.sin(elapsed * 0.1) * 1.2, 1),
            "0168": round(29.0 + rev_factor * 4.0, 1),
            "0177": round(31.0 + rev_factor * 9.0, 1),
            "0175": round(165.0 + rev_factor * 120.0, 1),
            "0146": 21,
            "010B": map_kpa,
            "0133": baro,
            "0170_CMD": cmd_kpa,
            "0170_ACT": act_kpa,
            "0171": round(72.0 - rev_factor * 35.0, 1),
            "0110": maf,
            "012C": round(35.0 * (1 - rev_factor), 1),
            "012D": round(math.sin(elapsed * 0.5) * 1.8, 1),
            "0111": round(84.0 + rev_factor * 15.0, 1),
            "014C": round(84.0 + rev_factor * 15.0, 1),
            "ATRV": 14.2,
            "0142": 14.15,
            "012F": 64.5,
            "011F": round(elapsed + 120),
            "0121": 0 if self.demo_dtc_cleared else 42,
            "0130": 3 if self.demo_dtc_cleared else 30,
            "0131": 12 if self.demo_dtc_cleared else 500,
            "014D": 0 if self.demo_dtc_cleared else 85,
            "014E": 25 if self.demo_dtc_cleared else 1000,
            "0103": "Closed loop (O2 sensor feedback)",
            "0151": "Diesel" if ((self._profile or {}).get("fuel_type") == "diesel" or "musso" in (self.vehicle_slug or "")) else "Gasoline",
            "0106": round(math.sin(elapsed * 0.7) * 2.5, 1),
            "0107": -1.6,
            "0108": round(math.sin(elapsed * 0.65) * 2.0, 1),
            "0109": -0.8,
            "010E": round(12.5 + rev_factor * 14.0, 1),
            "0114": round(0.45 + math.sin(elapsed * 2.5) * 0.35, 3),
            "0115": 0.65,
            "0124": round(1.0 + math.sin(elapsed * 0.5) * 0.015, 3),
            "0134": round(1.0 + math.cos(elapsed * 0.5) * 0.012, 3),
            "010C": rpm,
            "010D": 0,
            "0104": round(17.5 + rev_factor * 32.0, 1),
            "0149": pedal,
            "0123": rail,
            "015E": round(0.9 + rev_factor * 4.2, 2),
            "0162": round(12 + rev_factor * 35),
            "0163": 420,
            "017A": round(1.4 + rev_factor * 11.2, 2),
            "017C_IN": round(105.0 + rev_factor * 90.0, 1),
            "017C_OUT": round(92.0 + rev_factor * 72.0, 1),
            "018C": round(1.45 - rev_factor * 0.25, 3),
            "0178": round(140.0 + rev_factor * 110.0, 1),
        }

        samples_batch = []
        for sid in target_ids:
            if sid in sim_values:
                val = sim_values[sid]
                self._record_value(sid, val, "SIM")
                sig_meta = self._signal_defs.get(sid) or CATALOG_BY_ID.get(sid) or {}
                samples_batch.append({
                    "signal_key": sid,
                    "value": val,
                    "unit": sig_meta.get("unit", ""),
                    "raw_hex": "SIM",
                })

        if self.active_session_id and samples_batch:
            try:
                self.db.log_raw_bus(
                    session_id=self.active_session_id,
                    command="POLL_DEMO",
                    raw_response=f"7E8 04 41 0C {(rpm * 4 >> 8) & 0xFF:02X} {(rpm * 4) & 0xFF:02X} | ECT={round(coolant, 1)}",
                    module_code=self.active_module_code,
                    tx_id="7DF",
                    rx_id="7E8",
                    parsed={"count": len(samples_batch)},
                    status="ok",
                )
                self.db.log_telemetry_batch(self.active_session_id, samples_batch)
            except Exception as exc:
                self.app_logger.log_once(
                    "demo_db_batch_err",
                    level="error",
                    scope="poller",
                    event="db_persist_error",
                    message=f"Error guardando telemetría demo: {exc}",
                    data={"session_id": self.active_session_id, "count": len(samples_batch)},
                    cooldown_s=15.0,
                )

    def _poll_once_replay(self, target_ids):
        """Reproduce un ciclo de telemetría desde raw_bus_logs o telemetry_samples cacheados."""
        samples_batch = []
        for sid in target_ids:
            sig_def = self._signal_defs.get(sid)
            cat_meta = CATALOG_BY_ID.get(sid)
            cmd = (sig_def or cat_meta or {}).get("command") or (cat_meta or {}).get("pid") or sid
            c_compact = "".join(str(cmd).split()).upper()
            mod_code = str((sig_def or {}).get("module_code") or "ECM").strip().upper()

            val = None
            unit = (sig_def or cat_meta or {}).get("unit", "")
            raw_hex = ""

            has_raw_entry = (mod_code, c_compact) in self._replay_by_mod_cmd or c_compact in self._replay_by_cmd
            if has_raw_entry:
                raw, _ = self._transact_logged(cmd, delay=0.0, module_code=mod_code)
                if c_compact == "ATRV":
                    try:
                        val = round(float(str(raw).replace("V", "").strip()), 2)
                        self.battery_voltage = val
                        raw_hex = str(raw)
                    except Exception as exc:
                        self.app_logger.log_once(
                            "replay_atrv_err",
                            level="warn",
                            scope="decoder",
                            event="replay_atrv_error",
                            message=f"Error decodificando ATRV en replay: {exc}",
                            cooldown_s=30.0,
                        )
                        val = None
                else:
                    expected_prefix = (sig_def or {}).get("response_prefix") or (
                        f"41{c_compact[2:]}" if c_compact.startswith("01") else None
                    )
                    data, _, _ = extract_response_payload(raw, expected_prefix)
                    if not data and c_compact.startswith("01"):
                        data = extract_data_bytes(raw, "41", c_compact[2:])
                    if data:
                        raw_hex = " ".join(data)
                        try:
                            if sig_def:
                                val = decode_signal(sig_def, data, raw_text=raw)
                            elif cat_meta and len(data) >= cat_meta["min_bytes"] and cat_meta["decoder"]:
                                val = cat_meta["decoder"](data)
                        except Exception as exc:
                            self.app_logger.log_once(
                                f"replay_dec_err:{sid}",
                                level="warn",
                                scope="decoder",
                                event="replay_decode_error",
                                message=f"Error decodificando {sid} en replay: {exc}",
                                cooldown_s=30.0,
                            )
                            val = None

            if val is None and sid in self._replay_sample_streams:
                stream = self._replay_sample_streams[sid]
                idx = self._replay_sample_cursors.get(sid, 0)
                smp = stream[idx % len(stream)]
                self._replay_sample_cursors[sid] = (idx + 1) % len(stream)
                if smp.get("value_num") is not None:
                    val = smp["value_num"]
                elif smp.get("value_text") is not None:
                    val = smp["value_text"]
                raw_hex = smp.get("raw_hex") or ""
                if not unit:
                    unit = smp.get("unit") or ""
                if c_compact == "ATRV" and isinstance(val, (int, float)):
                    self.battery_voltage = float(val)

            if val is not None:
                self._record_value(sid, val, raw_hex)
                samples_batch.append({
                    "signal_key": sid,
                    "value": val,
                    "unit": unit,
                    "raw_hex": raw_hex,
                })

        if self.active_session_id and not self._replay_readonly and samples_batch:
            try:
                self.db.log_telemetry_batch(self.active_session_id, samples_batch)
            except Exception as exc:
                self.app_logger.log_once(
                    "replay_db_batch_err",
                    level="error",
                    scope="poller",
                    event="db_persist_error",
                    message=f"Error guardando telemetría replay: {exc}",
                    data={"session_id": self.active_session_id, "count": len(samples_batch)},
                    cooldown_s=15.0,
                )

    def _poll_loop(self):
        while not self._stop_event.is_set():
            t0 = time.time()
            try:
                with self.lock:
                    targets = list(self.watch_ids)
                    current_mode = self.mode

                if current_mode == "live":
                    with self._bus_lock:
                        self._poll_once_live(targets)
                elif current_mode == "demo":
                    with self._bus_lock, self.lock:
                        self._poll_once_demo(targets)
                elif current_mode == "replay":
                    with self._bus_lock, self.lock:
                        self._poll_once_replay(targets)
                else:
                    break

                with self.lock:
                    self.last_poll_ms = round((time.time() - t0) * 1000)
                    self.poll_count += 1
                    poll_ms = self.last_poll_ms
                    poll_cnt = self.poll_count
                    is_logging = self.logging

                if poll_ms > 1500:
                    self.app_logger.log_once(
                        "slow_poll_cycle",
                        level="warn",
                        scope="poller",
                        event="slow_poll_cycle",
                        message=f"Ciclo de polling lento ({poll_ms} ms)",
                        duration_ms=poll_ms,
                        data={"mode": current_mode, "poll_count": poll_cnt, "targets": len(targets)},
                        cooldown_s=30.0,
                    )
                elif poll_cnt % 100 == 0:
                    self.app_logger.debug(
                        "poller",
                        "poll_heartbeat",
                        f"Polling activo ({poll_cnt} ciclos)",
                        duration_ms=poll_ms,
                        data={"mode": current_mode, "poll_count": poll_cnt, "targets": len(targets)},
                    )

                if is_logging:
                    try:
                        self._write_log_row()
                    except Exception as log_exc:
                        self.app_logger.log_once(
                            "csv_write_err",
                            level="error",
                            scope="csv_log",
                            event="csv_write_error",
                            message=f"Error escribiendo fila CSV: {log_exc}",
                            cooldown_s=15.0,
                        )

            except Exception as e:
                is_fatal = "10054" in str(e) or "10053" in str(e) or "timed out" in str(e).lower()
                self.app_logger.log_once(
                    f"poll_err:{'fatal' if is_fatal else 'transient'}:{type(e).__name__}",
                    level="error",
                    scope="poller",
                    event="poll_error",
                    message=f"Error de lectura OBD: {e}",
                    data={"mode": self.mode, "poll_count": self.poll_count, "fatal_disconnect": is_fatal},
                    cooldown_s=10.0,
                )
                with self.lock:
                    self.last_error = f"Error de lectura OBD: {e}"
                    if is_fatal:
                        self.mode = "disconnected"
                        break
            time.sleep(0.12)

    def scan_all_sensors(self):
        """Realiza un barrido único de TODOS los sensores soportados."""
        with self._bus_lock, self.lock:
            if self.mode == "disconnected":
                return False, "No hay conexión activa"
            targets = list(self.supported_ids)
            if self.mode == "live":
                self._poll_once_live(targets)
            elif self.mode == "demo":
                self._poll_once_demo(targets)
            elif self.mode == "replay":
                self._poll_once_replay(targets)
            return True, self.get_telemetry_snapshot()

    def read_dtcs_and_freeze_frame(self):
        """Lee estado MIL, monitores de disponibilidad, DTCs (03, 07, 0A) y Freeze Frame (02)."""
        t0 = time.monotonic()
        with self._bus_lock:
            if self.mode == "disconnected":
                self.app_logger.warn("dtc", "read_dtcs_error", "Lectura de DTCs abortada: desconectado")
                return {"ok": False, "error": "Desconectado"}

            if self.mode == "demo":
                if getattr(self, "demo_dtc_cleared", False):
                    self.app_logger.info(
                        "dtc",
                        "read_dtcs",
                        "DTCs leídos en modo demo (memoria limpia)",
                        duration_ms=(time.monotonic() - t0) * 1000,
                        data={"mode": "demo", "mil_on": False, "dtc_count": 0},
                    )
                    return {
                        "ok": True,
                        "mil_on": False,
                        "dtc_count": 0,
                        "confirmed": [],
                        "pending": [],
                        "permanent": [],
                        "monitors": {
                            "misfire": "OK",
                            "fuel_system": "OK",
                            "components": "OK",
                            "egr_system": "OK",
                            "dpf_system": "OK",
                            "boost_control": "OK",
                        },
                        "freeze_frame": None,
                        "note": "Modo Demo: Códigos de falla borrados (Memoria limpia).",
                    }
                return {
                    "ok": True,
                    "mil_on": True,
                    "dtc_count": 1,
                    "confirmed": [
                        {
                            "code": "P0299",
                            "description": "Turbo / Supercargador - Presión de Sobrealimentación Baja (Underboost)",
                        }
                    ],
                    "pending": [],
                    "permanent": [],
                    "monitors": {
                        "misfire": "OK",
                        "fuel_system": "OK",
                        "components": "OK",
                        "egr_system": "OK",
                        "dpf_system": "OK",
                        "boost_control": "OK",
                    },
                    "freeze_frame": {
                        "dtc": "P0299",
                        "description": "Turbo / Supercargador - Presión de Sobrealimentación Baja (Underboost)",
                        "params": {
                            "RPM": "2450 RPM",
                            "Velocidad": "82 km/h",
                            "Refrigerante": "92 °C",
                            "Carga Motor": "84.3%",
                            "MAP Absoluta": "138 kPa",
                            "Aire Admisión": "41 °C",
                        },
                        "items": [
                            {"pid": "010C", "name": "Revoluciones del Motor", "short": "RPM", "value": 2450, "unit": "RPM", "formatted": "2450 RPM"},
                            {"pid": "010D", "name": "Velocidad del Vehículo", "short": "Velocidad", "value": 82, "unit": "km/h", "formatted": "82 km/h"},
                            {"pid": "0105", "name": "Temp. Refrigerante (ECT)", "short": "Refrigerante", "value": 92, "unit": "°C", "formatted": "92 °C"},
                            {"pid": "0104", "name": "Carga Calculada del Motor", "short": "Carga Motor", "value": 84.3, "unit": "%", "formatted": "84.3%"},
                            {"pid": "010B", "name": "Presión Múltiple (MAP)", "short": "MAP Absoluta", "value": 138, "unit": "kPa", "formatted": "138 kPa"},
                            {"pid": "010F", "name": "Temp. Aire Admisión (IAT)", "short": "Aire Admisión", "value": 41, "unit": "°C", "formatted": "41 °C"},
                        ],
                    },
                    "note": "Modo Demo: Falla simulada P0299 con Freeze Frame (Caja Negra) activa para diagnóstico comparativo.",
                }
                self.app_logger.info(
                    "dtc",
                    "read_dtcs",
                    "DTCs leídos en modo demo (P0299)",
                    duration_ms=(time.monotonic() - t0) * 1000,
                    data={"mode": "demo", "mil_on": True, "dtc_count": 1},
                )
                return {
                    "ok": True,
                    "mil_on": True,
                    "dtc_count": 1,
                    "confirmed": [
                        {
                            "code": "P0299",
                            "description": "Turbo / Supercargador - Presión de Sobrealimentación Baja (Underboost)",
                        }
                    ],
                    "pending": [],
                    "permanent": [],
                    "monitors": {
                        "misfire": "OK",
                        "fuel_system": "OK",
                        "components": "OK",
                        "egr_system": "OK",
                        "dpf_system": "OK",
                        "boost_control": "OK",
                    },
                    "freeze_frame": {
                        "dtc": "P0299",
                        "description": "Turbo / Supercargador - Presión de Sobrealimentación Baja (Underboost)",
                        "params": {
                            "RPM": "2450 RPM",
                            "Velocidad": "82 km/h",
                            "Refrigerante": "92 °C",
                            "Carga Motor": "84.3%",
                            "MAP Absoluta": "138 kPa",
                            "Aire Admisión": "41 °C",
                        },
                        "items": [
                            {"pid": "010C", "name": "Revoluciones del Motor", "short": "RPM", "value": 2450, "unit": "RPM", "formatted": "2450 RPM"},
                            {"pid": "010D", "name": "Velocidad del Vehículo", "short": "Velocidad", "value": 82, "unit": "km/h", "formatted": "82 km/h"},
                            {"pid": "0105", "name": "Temp. Refrigerante (ECT)", "short": "Refrigerante", "value": 92, "unit": "°C", "formatted": "92 °C"},
                            {"pid": "0104", "name": "Carga Calculada del Motor", "short": "Carga Motor", "value": 84.3, "unit": "%", "formatted": "84.3%"},
                            {"pid": "010B", "name": "Presión Múltiple (MAP)", "short": "MAP Absoluta", "value": 138, "unit": "kPa", "formatted": "138 kPa"},
                            {"pid": "010F", "name": "Temp. Aire Admisión (IAT)", "short": "Aire Admisión", "value": 41, "unit": "°C", "formatted": "41 °C"},
                        ],
                    },
                    "note": "Modo Demo: Falla simulada P0299 con Freeze Frame (Caja Negra) activa para diagnóstico comparativo.",
                }

            # Lectura real por socket (registrando en raw_bus_logs)
            raw_0101, _ = self._transact_logged("0101", delay=0.12)
            b_0101 = extract_data_bytes(raw_0101, "41", "01")
            mil_on = False
            dtc_count = 0
            monitors = {}
            if len(b_0101) >= 4:
                rd = decode_im_readiness(b_0101)
                if rd.get("ok"):
                    mil_on = bool(rd["mil_on"])
                    dtc_count = int(rd["dtc_count"])
                    sc_monitors = (rd.get("since_clear") or {}).get("monitors") or {}
                    monitors = {
                        k: ("OK" if m.get("status") == "ready" else "Pendiente")
                        for k, m in sc_monitors.items()
                        if m.get("supported")
                    }

            def parse_dtc_mode(cmd_hex, resp_mode_hex):
                raw, parsed = self._transact_logged(cmd_hex, delay=0.15)
                if not raw or "NO DATA" in raw:
                    return []
                codes = []
                for frame in parsed["frames"]:
                    if frame.get("is_negative"):
                        continue
                    payload = frame["payload"]
                    if resp_mode_hex in payload:
                        idx = payload.index(resp_mode_hex)
                        data = payload[idx + 1 :]
                        if len(data) % 2 != 0 and len(data) >= 1:
                            data = data[1:]
                        for i in range(0, len(data) - 1, 2):
                            c = decode_dtc_pair(data[i], data[i + 1])
                            if c:
                                codes.append({"code": c, "description": describe_dtc(c)})
                if not codes:
                    tokens = [t.upper() for t in raw.replace(":", " ").replace("\n", " ").split() if len(t) == 2]
                    if resp_mode_hex in tokens:
                        idx = tokens.index(resp_mode_hex)
                        payload = tokens[idx + 1 :]
                        if len(payload) % 2 != 0 and len(payload) >= 1:
                            payload = payload[1:]
                        for i in range(0, len(payload) - 1, 2):
                            c = decode_dtc_pair(payload[i], payload[i + 1])
                            if c:
                                codes.append({"code": c, "description": describe_dtc(c)})
                return codes

            confirmed = parse_dtc_mode("03", "43")
            pending = parse_dtc_mode("07", "47")
            permanent = parse_dtc_mode("0A", "4A")

            # Freeze Frame (Modo 02) dinámico según señales disponibles en el perfil/catálogo
            ff = None
            raw_ff_dtc, _ = self._transact_logged("020200", delay=0.12)
            ff_bytes = extract_data_bytes(raw_ff_dtc, "42", "02")
            if len(ff_bytes) >= 3:
                ff_code = decode_dtc_pair(ff_bytes[1], ff_bytes[2])
                if ff_code:
                    ff = {"dtc": ff_code, "description": describe_dtc(ff_code), "params": {}, "items": []}
                    ff_queries = self._build_freeze_frame_queries()
                    for q_cmd, q_pid, s_pid, name, short, unit, sig_def, cat_meta in ff_queries:
                        r, _ = self._transact_logged(q_cmd, delay=0.1)
                        db = extract_data_bytes(r, "42", q_pid)
                        if len(db) < 2:
                            continue
                        payload = db[1:]  # Quitar byte de número de frame (00)
                        val = None
                        try:
                            if sig_def:
                                val = decode_signal(sig_def, payload, raw_text=r)
                            elif cat_meta and len(payload) >= cat_meta.get("min_bytes", 1) and cat_meta.get("decoder"):
                                val = cat_meta["decoder"](payload)
                        except Exception as exc:
                            self.app_logger.log_once(
                                f"ff_decode_err:{q_pid}",
                                level="warn",
                                scope="dtc",
                                event="freeze_frame_decode_error",
                                message=f"Error decodificando freeze frame {q_pid}: {exc}",
                                cooldown_s=30.0,
                            )
                            val = None
                        if val is not None:
                            formatted = f"{val} {unit}".strip()
                            ff["params"][short] = formatted
                            ff["params"][name] = formatted
                            ff["items"].append({
                                "pid": s_pid,
                                "name": name,
                                "short": short,
                                "value": val,
                                "unit": unit,
                                "formatted": formatted,
                            })

            self.app_logger.info(
                "dtc",
                "read_dtcs",
                "Lectura de DTCs y Freeze Frame completada",
                duration_ms=(time.monotonic() - t0) * 1000,
                data={
                    "mode": self.mode,
                    "mil_on": mil_on,
                    "dtc_count": dtc_count,
                    "confirmed": len(confirmed),
                    "pending": len(pending),
                    "permanent": len(permanent),
                    "has_freeze_frame": ff is not None,
                },
            )
            return {
                "ok": True,
                "mil_on": mil_on,
                "dtc_count": dtc_count,
                "confirmed": confirmed,
                "pending": pending,
                "permanent": permanent,
                "monitors": monitors,
                "freeze_frame": ff,
            }

    def clear_dtcs(self, force=False):
        """Ejecuta borrado Modo 04 verificando regla KOEO (motor apagado, contacto ON)."""
        t0 = time.monotonic()
        with self._bus_lock:
            if self.mode == "disconnected":
                self.app_logger.warn("dtc", "clear_dtcs_error", "Borrado de DTCs abortado: sin conexión activa")
                return {"ok": False, "error": "No hay conexión activa"}
            if self.mode == "replay":
                self.app_logger.warn("dtc", "clear_dtcs_blocked", "Borrado de DTCs bloqueado en modo replay")
                return {"ok": False, "error": "Modo Replay (solo lectura): no se pueden borrar DTCs."}
            if self.mode == "demo":
                self.demo_dtc_cleared = True
                self._transact_logged("04", delay=0.05)
                self.app_logger.info(
                    "dtc",
                    "clear_dtcs",
                    "DTCs borrados en modo demo",
                    duration_ms=(time.monotonic() - t0) * 1000,
                    data={"mode": "demo", "force": force, "ok": True},
                )
                return {"ok": True, "message": "Modo Demo: Códigos limpiados correctamente."}

            # Verificar RPM actuales antes de borrar
            raw_rpm, _ = self._transact_logged("010C", delay=0.1)
            d_rpm = extract_data_bytes(raw_rpm, "41", "0C")
            rpm = round((int(d_rpm[0], 16) * 256 + int(d_rpm[1], 16)) / 4.0) if len(d_rpm) >= 2 else None
            if rpm is None and not force:
                self.app_logger.warn(
                    "dtc",
                    "clear_dtcs_koeo_warning",
                    "No se pudo verificar RPM antes de borrar DTCs",
                    duration_ms=(time.monotonic() - t0) * 1000,
                    data={"mode": self.mode, "force": force, "rpm": None},
                )
                return {
                    "ok": False,
                    "koeo_warning": True,
                    "rpm": None,
                    "error": "No se pudo verificar RPM (010C sin datos o inválido). Verifique contacto ON con motor APAGADO (0 RPM) antes de borrar fallas (KOEO).",
                }
            if rpm is not None and rpm > 0 and not force:
                self.app_logger.warn(
                    "dtc",
                    "clear_dtcs_koeo_warning",
                    f"Borrado bloqueado por motor en marcha ({rpm} RPM)",
                    duration_ms=(time.monotonic() - t0) * 1000,
                    data={"mode": self.mode, "force": force, "rpm": rpm},
                )
                return {
                    "ok": False,
                    "koeo_warning": True,
                    "rpm": rpm,
                    "error": f"El motor está en marcha ({rpm} RPM). Muchas ECUs exigen contacto ON con motor APAGADO (0 RPM) para aceptar el borrado (Modo 04).",
                }

            res, parsed = self._transact_logged("04", delay=0.5)
            frames = (parsed or {}).get("frames") or []
            has_positive_44 = any(
                (not f.get("is_negative")) and f.get("payload") and f["payload"][0] == "44"
                for f in frames
            )
            tokens = [t.upper() for t in re.split(r"[\s:]+", (res or "").strip()) if t]
            has_ok_ack = (not frames) and ("OK" in tokens)
            if has_positive_44 or has_ok_ack:
                self.app_logger.info(
                    "dtc",
                    "clear_dtcs",
                    "Memoria de fallas borrada correctamente",
                    duration_ms=(time.monotonic() - t0) * 1000,
                    data={"mode": self.mode, "force": force, "rpm": rpm, "ok": True},
                )
                return {"ok": True, "raw": res, "message": "Memoria de fallas borrada correctamente (Respuesta 44)."}
            self.app_logger.warn(
                "dtc",
                "clear_dtcs_failed",
                f"Fallo al borrar DTCs: respuesta '{res or 'sin respuesta'}'",
                duration_ms=(time.monotonic() - t0) * 1000,
                data={"mode": self.mode, "force": force, "rpm": rpm, "raw": res},
            )
            return {
                "ok": False,
                "raw": res,
                "error": f"La ECU respondió '{res or 'sin respuesta'}'. Verifica que la llave esté en contacto (ON) con motor apagado.",
            }

    def _build_freeze_frame_queries(self):
        """Selecciona dinámicamente PIDs Modo 02 relevantes para el perfil activo."""
        core_order = ["010C", "010D", "0105", "0104", "010B", "010F"]
        extra_order = ["0111", "0110", "0106", "0107", "010E", "0123", "0142"]
        supported_set = set(self.supported_ids or []) | set(self.watch_ids or [])
        candidates = list(core_order)
        for pid in extra_order:
            if pid in self._signal_defs or pid in supported_set:
                candidates.append(pid)

        queries = []
        seen_pids = set()
        for sid in candidates:
            sig_def = self._signal_defs.get(sid)
            cat_meta = ALL_SAE_BY_ID.get(sid)
            if not sig_def and not cat_meta:
                continue
            cmd = str((sig_def or {}).get("command") or (cat_meta or {}).get("pid") or sid).strip().upper()
            if not (cmd.startswith("01") and len(cmd) == 4):
                continue
            q_pid = cmd[2:]
            if q_pid in seen_pids or q_pid == "02":
                continue
            seen_pids.add(q_pid)
            name = (sig_def or cat_meta).get("name") or sid
            short = (sig_def or {}).get("short_name") or (cat_meta or {}).get("short") or sid
            unit = (sig_def or cat_meta).get("unit") or ""
            queries.append((f"02{q_pid}00", q_pid, sid, name, short, unit, sig_def, cat_meta))
            if len(queries) >= 12:
                break
        return queries

    def start_log(self):
        with self.lock:
            safe_slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", (self.vehicle_slug or "generic")).strip("_") or "generic"
            supported = list(self.supported_ids or [])
        with self._log_lock:
            if self.logging:
                return self.log_path
            os.makedirs(LOGS_DIR, exist_ok=True)
            fname = f"obd_log_{safe_slug}_{datetime.now().strftime('%Y%m%d_%H%M%S')}.csv"
            log_path = os.path.join(LOGS_DIR, fname)
            log_file = open(log_path, "w", newline="", encoding="utf-8")
            sup_set = set(supported)
            headers = []
            seen = set()
            for s in ALL_SAE_CATALOG:
                if s["id"] in sup_set and s["id"] not in seen:
                    headers.append(s["id"])
                    seen.add(s["id"])
            for sid in supported:
                if sid not in seen:
                    headers.append(sid)
                    seen.add(sid)
            self._log_headers = ["Timestamp"] + headers
            self._log_writer = csv.DictWriter(log_file, fieldnames=self._log_headers)
            self._log_writer.writeheader()
            log_file.flush()
            self._log_file = log_file
            with self.lock:
                self.log_path = log_path
                self.logging = True
            self.app_logger.info(
                "csv_log",
                "start_log",
                f"Grabación CSV iniciada ({fname})",
                data={"file": fname, "headers": len(headers)},
            )
            return log_path

    def _write_log_row(self):
        with self.lock:
            latest_snap = dict(self.latest)
        with self._log_lock:
            if not self.logging or not self._log_writer or not self._log_file:
                return
            row = {"Timestamp": datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]}
            for h in self._log_headers[1:]:
                entry = latest_snap.get(h)
                row[h] = entry["value"] if entry else ""
            self._log_writer.writerow(row)
            self._log_file.flush()

    def stop_log(self):
        with self._log_lock:
            with self.lock:
                was_logging = self.logging
                self.logging = False
            if self._log_file:
                try:
                    self._log_file.close()
                except Exception as exc:
                    self.app_logger.warn("csv_log", "stop_log_close_error", f"Error cerrando archivo CSV: {exc}")
                self._log_file = None
                self._log_writer = None
            if was_logging:
                self.app_logger.info(
                    "csv_log",
                    "stop_log",
                    "Grabación CSV detenida",
                    data={"file": os.path.basename(self.log_path) if self.log_path else None},
                )
            return self.log_path

    def _flush_monitor_db_pending(self):
        with self._monitor_lock:
            if not self._monitor_db_pending or not self.active_session_id:
                self._monitor_db_pending = []
                return 0
            batch = list(self._monitor_db_pending)
            self._monitor_db_pending = []
            self._monitor_last_flush = time.time()
        try:
            return self.db.log_raw_bus_batch(self.active_session_id, batch)
        except Exception as exc:
            self.app_logger.log_once(
                "monitor_db_batch_err",
                level="error",
                scope="monitor",
                event="db_persist_error",
                message=f"Error persistiendo lote de monitor pasivo: {exc}",
                cooldown_s=15.0,
            )
            return 0

    def _record_passive_frame(self, frame):
        can_id = frame["can_id"]
        with self._monitor_lock:
            if self._monitor_filter_ids and can_id not in self._monitor_filter_ids:
                return
            ts = time.time()
            iso = datetime.now(timezone.utc).isoformat()
            self._monitor_total_count += 1
            entry = {
                "seq": self._monitor_total_count,
                "ts": ts,
                "iso_time": iso,
                "can_id": can_id,
                "extended": bool(frame.get("extended")),
                "dlc": int(frame.get("dlc", len(frame.get("data") or []))),
                "data": list(frame.get("data") or []),
                "payload_hex": frame.get("payload_hex") or " ".join(frame.get("data") or []),
                "raw": frame.get("raw") or "",
                "bus_protocol": self.bus_protocol,
                "dialect": self.dialect,
            }
            self._monitor_frames.append(entry)
            if self.active_session_id and not (self.mode == "replay" and self._replay_readonly):
                self._monitor_db_pending.append({
                    "ts": ts,
                    "iso_time": iso,
                    "direction": "rx_passive",
                    "module_code": "CAN_MON",
                    "tx_id": None,
                    "rx_id": can_id,
                    "command": "MONITOR",
                    "raw_response": entry["raw"],
                    "parsed": {"can_id": can_id, "dlc": entry["dlc"], "data": entry["data"]},
                    "status": "error" if frame.get("error") else "ok",
                    "bus_protocol": self.bus_protocol,
                    "dialect": self.dialect,
                })
            should_flush = len(self._monitor_db_pending) >= 25 or (time.time() - self._monitor_last_flush) >= 0.25
        if should_flush:
            self._flush_monitor_db_pending()

    def _pause_poller_keep_socket(self):
        with self.lock:
            thread = self._thread
            was_running = bool(thread and thread.is_alive())
        self._stop_event.set()
        if thread and thread.is_alive():
            thread.join(timeout=2.5)
        with self.lock:
            self._thread = None
            if was_running:
                self._poller_paused = True

    def start_bus_monitor(self, filter_ids=None, use_stm=True, can_baud=None):
        """Inicia captura pasiva continua del bus CAN (`SLCAN`, `STM` en STN o `ATMA` en ELM327)."""
        with self._monitor_lifecycle_lock:
            if self._disconnecting or not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}
            self.stop_bus_monitor()
            self._pause_poller_keep_socket()

            norm_filters = {
                re.sub(r"\s+", "", str(fid or "").strip().upper())
                for fid in (filter_ids or [])
                if str(fid or "").strip()
            }
            with self._monitor_lock:
                self._monitor_frames.clear()
                self._monitor_total_count = 0
                self._monitor_db_pending = []
                self._monitor_last_flush = time.time()
                self._monitor_filter_ids = norm_filters
                self._monitor_hw_filtered = False
                self._monitor_error = None
                self._monitor_stop_event.clear()

            with self._bus_lock:
                if self._disconnecting or not self._is_connected():
                    return {"ok": False, "error": "Adaptador desconectado"}
                if self.mode == "slcan":
                    if not self.sock:
                        return {"ok": False, "error": "Socket SLCAN no conectado"}
                    if can_baud and int(can_baud) in SLCAN_BAUD_CMDS and int(can_baud) != self._slcan_can_baud:
                        eff_baud = int(can_baud)
                        self._slcan_send_line("C")
                        time.sleep(0.02)
                        self._slcan_send_line(SLCAN_BAUD_CMDS[eff_baud])
                        time.sleep(0.02)
                        self._slcan_send_line("L" if self._slcan_listen_only else "O")
                        self._slcan_can_baud = eff_baud
                    mon_mode = "slcan"
                elif self.mode == "demo":
                    mon_mode = "demo"
                elif self.mode in ("live", "relay") and self.sock:
                    is_stn = bool(self.adapter_capabilities.get("supports_stn"))
                    mon_mode = "stm" if (use_stm and is_stn) else "atma"
                    if is_stn:
                        self._raw_cmd("STFAC", delay=0.04)
                        if norm_filters:
                            for fid in sorted(norm_filters):
                                mask = "1FFFFFFF" if len(fid) == 8 else "7FF"
                                self._raw_cmd(f"STFAP {fid},{mask}", delay=0.04)
                            self._monitor_hw_filtered = True
                    elif len(norm_filters) == 1:
                        only_id = next(iter(norm_filters))
                        self._raw_cmd(f"ATCRA {only_id}", delay=0.04)
                        self._monitor_hw_filtered = True
                    try:
                        self.sock.sendall(f"{mon_mode.upper()}\r".encode("ascii"))
                    except Exception as exc:
                        return {"ok": False, "error": f"Error iniciando {mon_mode.upper()}: {exc}"}
                else:
                    return {"ok": False, "error": f"Monitor pasivo no soportado en modo {self.mode}"}

                with self._monitor_lock:
                    self._monitor_mode = mon_mode
                    self._monitor_active = True
                    self._monitor_started_at = time.time()
                    self._monitor_thread = threading.Thread(target=self._monitor_loop, daemon=True)
                    self._monitor_thread.start()

            return {
                "ok": True,
                "active": True,
                "mode": mon_mode,
                "dialect": self.dialect,
                "filter_ids": sorted(norm_filters),
            }

    def _monitor_loop(self):
        buf = ""
        demo_seq = 0
        try:
            while not self._monitor_stop_event.is_set() and not self._disconnecting and self.mode != "disconnected":
                if self._monitor_mode == "demo":
                    demo_seq += 1
                    sample_frames = (
                        ("0CF", ["80", f"{(demo_seq * 7) & 0xFF:02X}", "34", "00", "FF", "1A", "2B", "3C"]),
                        ("180", ["00", "01", f"{(100 + (demo_seq % 40)) & 0xFF:02X}", "00", "00", "00", "00", "00"]),
                        ("240", ["45", "12", "00", "00", "88", "00", "00", "00"]),
                    )
                    cid, data = sample_frames[demo_seq % len(sample_frames)]
                    self._record_passive_frame({
                        "can_id": cid,
                        "extended": False,
                        "dlc": len(data),
                        "data": data,
                        "payload_hex": " ".join(data),
                        "raw": f"{cid} {' '.join(data)}",
                    })
                    time.sleep(0.05)
                    continue

                sock = self.sock
                if not sock:
                    break
                try:
                    sock.setblocking(True)
                    sock.settimeout(0.15)
                    chunk = sock.recv(2048)
                    if not chunk:
                        with self._monitor_lock:
                            if not self._monitor_stop_event.is_set():
                                self._monitor_error = "Socket del monitor cerrado por el adaptador (EOF)"
                        break
                    buf += chunk.decode("ascii", errors="replace")
                    while "\r" in buf or "\n" in buf:
                        idx_r = buf.find("\r")
                        idx_n = buf.find("\n")
                        sep = min([i for i in (idx_r, idx_n) if i >= 0])
                        ln = buf[:sep].strip()
                        buf = buf[sep + 1 :]
                        if not ln:
                            continue
                        parsed = parse_slcan_frame(ln) if self._monitor_mode == "slcan" else parse_elm_monitor_line(ln)
                        if parsed:
                            self._record_passive_frame(parsed)
                    if (time.time() - self._monitor_last_flush) >= 0.25:
                        self._flush_monitor_db_pending()
                except socket.timeout:
                    if (time.time() - self._monitor_last_flush) >= 0.25:
                        self._flush_monitor_db_pending()
                    continue
                except Exception as exc:
                    with self._monitor_lock:
                        self._monitor_error = str(exc)
                    break
        finally:
            self._flush_monitor_db_pending()
            with self._monitor_lock:
                self._monitor_active = False

    def stop_bus_monitor(self):
        with self._monitor_lifecycle_lock:
            with self._monitor_lock:
                was_active = self._monitor_active
                mon_mode = self._monitor_mode
                hw_filtered = self._monitor_hw_filtered
                th = self._monitor_thread
                self._monitor_stop_event.set()
                self._monitor_active = False

            if was_active and mon_mode in ("atma", "stm") and self.sock:
                try:
                    self.sock.sendall(b"\r")
                    time.sleep(0.05)
                except Exception:
                    pass

            if th and th.is_alive():
                th.join(timeout=1.5)

            if was_active and mon_mode in ("atma", "stm") and self.sock and not self._disconnecting:
                with self._bus_lock:
                    try:
                        self._raw_cmd("", delay=0.05)
                        if hw_filtered:
                            if self.adapter_capabilities.get("supports_stn"):
                                self._raw_cmd("STFAC", delay=0.04)
                            else:
                                self._raw_cmd("ATAR", delay=0.04)
                    except Exception:
                        pass

            self._flush_monitor_db_pending()
            with self._monitor_lock:
                self._monitor_thread = None
                self._monitor_hw_filtered = False

            should_resume_poller = (
                self._poller_paused
                and not self._disconnecting
                and self.mode == "live"
                and self._is_connected()
                and self.sock is not None
                and self._thread is None
            )
            if should_resume_poller:
                self._poller_paused = False
                self._start_poller()

            return self.get_bus_monitor_status(limit=50)

    def get_bus_monitor_status(self, since=0, limit=200):
        with self._monitor_lock:
            since_i = max(0, int(since or 0))
            lim_i = max(1, min(2000, int(limit or 200)))
            frames = [f for f in self._monitor_frames if f["seq"] > since_i]
            if len(frames) > lim_i:
                frames = frames[-lim_i:]
            return {
                "ok": True,
                "active": self._monitor_active,
                "mode": self._monitor_mode,
                "dialect": self.dialect,
                "bus_protocol": self.bus_protocol,
                "total_count": self._monitor_total_count,
                "buffer_count": len(self._monitor_frames),
                "filter_ids": sorted(self._monitor_filter_ids),
                "error": self._monitor_error,
                "frames": frames,
            }

    def get_status(self):
        with self.lock:
            return {
                "mode": self.mode,
                "ip": self.ip,
                "port": self.port,
                "adapter_version": self.adapter_version,
                "protocol": self.protocol,
                "bus_protocol": self.bus_protocol,
                "dialect": self.dialect,
                "listen_only": self._slcan_listen_only if self.mode == "slcan" else False,
                "adapter_capabilities": dict(self.adapter_capabilities),
                "monitor_active": self._monitor_active,
                "monitor_count": self._monitor_total_count,
                "battery_voltage": self.battery_voltage,
                "last_error": self.last_error,
                "last_poll_ms": self.last_poll_ms,
                "poll_count": self.poll_count,
                "watch_ids": list(self.watch_ids),
                "logging": self.logging,
                "log_path": os.path.basename(self.log_path) if self.log_path else None,
                "vehicle_slug": self.vehicle_slug,
                "active_session_id": self.active_session_id,
                "active_module_code": self.active_module_code,
                "replay_session_id": self._replay_session_id,
                "replay_readonly": self._replay_readonly if self.mode == "replay" else None,
            }

    def get_telemetry_snapshot(self):
        with self.lock:
            return {
                "status": self.get_status(),
                "latest": dict(self.latest),
                "history": {k: list(v) for k, v in self.history.items() if k in self.watch_ids},
            }

    def send_raw(self, cmd, delay=0.08, confirm=False):
        with self._bus_lock:
            if self._monitor_active:
                return {"ok": False, "error": "Monitor pasivo activo; detenlo antes de enviar comandos al bus.", "raw": ""}
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado", "raw": ""}
            cmd_clean = str(cmd or "").strip()
            if self._slcan_listen_only and (cmd_clean == "O" or (cmd_clean and cmd_clean[0] in ("t", "T", "r", "R"))):
                if confirm is not True:
                    return {
                        "ok": False,
                        "blocked": True,
                        "error": "Canal en solo escucha (L): se requiere confirm=true para habilitar TX o transmitir.",
                        "raw": "LISTEN_ONLY",
                    }
            if is_mutating_command(cmd_clean) and confirm is not True:
                return {
                    "ok": False,
                    "blocked": True,
                    "error": f"Comando potencialmente destructivo/escritura '{cmd_clean}' requiere confirm=true.",
                    "raw": "",
                }
            try:
                res, parsed = self._transact_logged(cmd_clean, delay=delay)
                return {
                    "ok": True,
                    "cmd": cmd_clean,
                    "raw": res,
                    "parsed": {
                        "frames": [
                            {
                                "rx_id": f["rx_id"],
                                "payload": f["payload"],
                                "is_negative": f["is_negative"],
                                "nrc": f["nrc"],
                            }
                            for f in parsed["frames"]
                        ],
                        "errors": parsed["errors"],
                    },
                }
            except Exception as e:
                return {"ok": False, "error": str(e), "raw": ""}

    def read_raw(self):
        """Lee última trama o estado crudo disponible en modo demo o live."""
        with self._bus_lock:
            if self.mode == "disconnected":
                return {"ok": False, "error": "Adaptador no conectado", "raw": ""}
            if self.mode == "demo":
                raw, _ = self._transact_logged("010C", delay=0.01)
                return {"ok": True, "raw": raw}
            return self.send_raw("ATRV", delay=0.05)

    def send_batch(self, cmds, delay=0.06, watch_ids=None, module_code=None, confirm=False):
        t0 = time.monotonic()
        with self._bus_lock:
            if self._monitor_active:
                return {"ok": False, "error": "Monitor pasivo activo; detenlo antes de consultar comandos en lote.", "results": {}}
            if not self._is_connected():
                self.app_logger.warn("batch", "send_batch_error", "send_batch rechazado: adaptador no conectado")
                return {"ok": False, "error": "Adaptador no conectado", "results": {}}
            for c in cmds:
                c_chk = str(c or "").strip()
                if self._slcan_listen_only and (c_chk == "O" or (c_chk and c_chk[0] in ("t", "T", "r", "R"))):
                    if confirm is not True:
                        return {
                            "ok": False,
                            "blocked": True,
                            "error": "Canal en solo escucha (L): se requiere confirm=true para habilitar TX o transmitir.",
                            "results": {},
                        }
                if is_mutating_command(c_chk) and confirm is not True:
                    return {
                        "ok": False,
                        "blocked": True,
                        "error": f"Comando potencialmente destructivo/escritura '{c_chk}' requiere confirm=true.",
                        "results": {},
                    }
            results = {}
            samples_batch = []
            cur_mod = str(module_code or self.active_module_code or "ECM").strip().upper()
            cur_tx = None
            cur_rx = None
            target_set = set(watch_ids) if isinstance(watch_ids, list) and watch_ids else None

            # Índice comando -> [(sid, sig_def, cat_meta)]
            cmd_signals = {}
            all_ids = list(dict.fromkeys(list(self._signal_defs.keys()) + list(CATALOG_BY_ID.keys())))
            for sid in all_ids:
                if target_set is not None and sid not in target_set:
                    continue
                sig_def = self._signal_defs.get(sid)
                cat_meta = CATALOG_BY_ID.get(sid)
                c_key = "".join(str((sig_def or cat_meta or {}).get("command") or (cat_meta or {}).get("pid") or sid).split()).upper()
                s_mod = str((sig_def or {}).get("module_code") or "ECM").strip().upper()
                cmd_signals.setdefault((s_mod, c_key), []).append((sid, sig_def, cat_meta))

            try:
                for c in cmds:
                    c_clean = str(c or "").strip()
                    c_up = "".join(c_clean.split()).upper()
                    if c_up == "ATZ":
                        cur_mod, cur_tx, cur_rx = "ECM", "7DF", None
                    elif c_up.startswith("ATSH"):
                        cur_tx = c_up[4:] or "7DF"
                        if cur_tx == "7DF":
                            cur_mod = "ECM"
                    elif c_up == "ATAR":
                        cur_rx = None
                    elif c_up.startswith("ATCRA"):
                        cur_rx = c_up[5:] or None

                    res, _ = self._transact_logged(
                        c_clean,
                        delay=delay,
                        module_code=cur_mod,
                        tx_id=cur_tx,
                        rx_id=cur_rx,
                    )
                    results[c] = res

                    is_at_cfg = c_up.startswith("AT") and c_up != "ATRV"
                    if not is_at_cfg and self.active_session_id and not (self.mode == "replay" and self._replay_readonly):
                        matched = cmd_signals.get((cur_mod, c_up))
                        if matched is None and cur_mod == "ECM":
                            matched = [
                                item
                                for (m_k, cmd_k), items in cmd_signals.items()
                                if cmd_k == c_up
                                for item in items
                            ]
                        for sid, sig_def, cat_meta in matched or []:
                            val, unit, raw_hex = self._decode_polled_signal(sid, c_up, res, sig_def, cat_meta)
                            if val is not None:
                                self._record_value(sid, val, raw_hex)
                                samples_batch.append({
                                    "signal_key": sid,
                                    "value": val,
                                    "unit": unit,
                                    "raw_hex": raw_hex,
                                })

                if self.active_session_id and samples_batch and not (self.mode == "replay" and self._replay_readonly):
                    try:
                        self.db.log_telemetry_batch(self.active_session_id, samples_batch)
                    except Exception as exc:
                        self.app_logger.log_once(
                            "batch_db_err",
                            level="error",
                            scope="batch",
                            event="db_persist_error",
                            message=f"Error persistiendo lote de telemetría: {exc}",
                            data={"session_id": self.active_session_id, "count": len(samples_batch)},
                            cooldown_s=15.0,
                        )
                self.app_logger.info(
                    "batch",
                    "send_batch",
                    f"Lote de {len(cmds)} comandos completado",
                    duration_ms=(time.monotonic() - t0) * 1000,
                    data={"cmd_count": len(cmds), "module_code": cur_mod, "logged_samples": len(samples_batch), "ok": True},
                )
                return {"ok": True, "results": results, "logged_samples": len(samples_batch)}
            except Exception as e:
                self.app_logger.error(
                    "batch",
                    "send_batch_error",
                    f"Error ejecutando lote de comandos: {e}",
                    duration_ms=(time.monotonic() - t0) * 1000,
                    data={"cmd_count": len(cmds), "module_code": cur_mod, "error": str(e)},
                )
                return {"ok": False, "error": str(e), "results": results}

    def discover_ecus(self, scan_mode="powertrain_11bit", bus_protocol=None, timeout_ms=400):
        """Ejecuta descubrimiento seguro de módulos (solo lectura) y persiste nuevos módulos en SQLite."""
        t0 = time.monotonic()
        with self._bus_lock:
            if not self._is_connected():
                self.app_logger.warn("scanner", "discover_ecus_error", "Descubrimiento ECU rechazado: adaptador no conectado")
                return {"ok": False, "error": "Adaptador no conectado", "ecus": [], "raw_logs": []}

            def _transact(cmd, t_ms):
                raw, _ = self._transact_logged(cmd, delay=min(0.15, max(0.02, t_ms / 2000.0)))
                return raw

            res = engine_discover_ecus(
                _transact,
                scan_mode=scan_mode,
                bus_protocol=bus_protocol,
                timeout_ms=timeout_ms,
            )

            if self.mode == "demo":
                self._demo_bus_protocol = "ATSP6"
                self._demo_tx = "7DF"
                self._demo_rx = ""
                self._demo_cp = "18"
                self._demo_iia = ""

            persisted = []
            if res.get("ok") and res.get("ecus") and self.vehicle_slug:
                profile = self.db.resolve_vehicle_profile(self.vehicle_slug) or {}
                existing_mods = profile.get("modules", [])
                by_tx_rx = {(m["tx_id"], m["rx_id"]): m for m in existing_mods}
                by_code = {m["code"]: m for m in existing_mods}

                for ecu in res["ecus"]:
                    tx_id = ecu["tx_id"]
                    rx_id = ecu["rx_id"]
                    existing_pair = by_tx_rx.get((tx_id, rx_id))
                    if existing_pair and existing_pair.get("discovery_status") == "verified":
                        continue

                    code = ecu.get("suggested_code") or f"ECU_{tx_id}"
                    if existing_pair:
                        code = existing_pair["code"]
                    elif code in by_code and by_code[code].get("tx_id") != tx_id:
                        code = f"{code}_{tx_id}"

                    bp = normalize_bus_protocol(ecu.get("bus_protocol") or "ATSP6") or "ATSP6"
                    baud_val = (BUS_PROTOCOLS.get(bp) or {}).get("baud_kbps")
                    can_baud = round(baud_val) if baud_val is not None else 500
                    proto = ecu.get("protocol") or "uds_iso14229"
                    session_cmd = "1081" if proto == "kwp2000_iso14230" else ("1003" if proto == "uds_iso14229" else None)

                    saved = self.db.upsert_module(self.vehicle_slug, {
                        "code": code,
                        "name": (existing_pair or {}).get("name") or ecu.get("name") or f"Módulo {code}",
                        "tx_id": tx_id,
                        "rx_id": rx_id,
                        "protocol": proto,
                        "bus_protocol": bp,
                        "session_cmd": (existing_pair or {}).get("session_cmd") or session_cmd,
                        "keepalive_cmd": (existing_pair or {}).get("keepalive_cmd") or ("3E80" if proto == "uds_iso14229" else None),
                        "discovery_status": "discovered",
                        "can_baud": can_baud,
                        "notes": (existing_pair or {}).get("notes") or f"Descubierto automáticamente ({res.get('scan_mode')}).",
                    })
                    persisted.append(saved)
                    by_tx_rx[(tx_id, rx_id)] = saved
                    by_code[saved["code"]] = saved

                if persisted:
                    self._reload_profile(self.vehicle_slug)

            res["persisted_modules"] = persisted
            res["session_id"] = self.active_session_id
            self.app_logger.log(
                "info" if res.get("ok") else "warn",
                "scanner",
                "discover_ecus",
                f"Escaneo ECU ({scan_mode}) finalizado: {len(res.get('ecus') or [])} módulos",
                duration_ms=(time.monotonic() - t0) * 1000,
                data={
                    "scan_mode": scan_mode,
                    "ok": bool(res.get("ok")),
                    "ecu_count": len(res.get("ecus") or []),
                    "persisted_count": len(persisted),
                },
            )
            return res

    def exec_function(self, function_code=None, commands=None, module_code=None, vehicle_slug=None):
        """
        Ejecuta una función diagnóstica del catálogo del vehículo o una lista explícita de comandos,
        cambiando al módulo CAN correspondiente y decodificando respuestas UDS / OBD-II.
        """
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}

            slug = vehicle_slug or self.vehicle_slug
            profile = self.db.resolve_vehicle_profile(slug)
            if not profile:
                return {"ok": False, "error": f"Perfil '{slug}' no encontrado"}

            func_def = None
            if function_code:
                for f in profile.get("functions", []):
                    if f["code"] == function_code:
                        func_def = f
                        break
                if not func_def:
                    return {"ok": False, "error": f"Función '{function_code}' no encontrada en '{slug}'"}

            target_module_code = module_code or (func_def["module_code"] if func_def else self.active_module_code)
            mod_def = next((m for m in profile.get("modules", []) if m["code"] == target_module_code), None)

            # Si es preset en vivo, actualizar watch_ids y retornar
            if func_def and func_def.get("function_type") == "live_preset":
                watch = func_def.get("watch_ids") or []
                if watch:
                    self.set_watch_ids(watch)
                return {
                    "ok": True,
                    "function": func_def,
                    "watch_ids": list(self.watch_ids),
                    "results": [],
                }

            cmd_list = list(commands or (func_def.get("commands") if func_def else []) or [])
            if not cmd_list:
                return {"ok": False, "error": "No se especificaron comandos a ejecutar"}

            switch_cmds = build_module_switch_cmds(mod_def, adapter_caps=self.adapter_capabilities)
            tx_id = mod_def["tx_id"] if mod_def else None
            rx_id = mod_def["rx_id"] if mod_def else None

            switch_logs = []
            for sc in switch_cmds:
                raw_s, _ = self._transact_logged(
                    sc, delay=0.05, module_code=target_module_code, tx_id=tx_id, rx_id=rx_id
                )
                switch_logs.append({"cmd": sc, "raw": raw_s})

            signals_by_cmd = {}
            for sig in profile.get("signals", []):
                signals_by_cmd.setdefault(sig["command"].upper(), []).append(sig)

            results = []
            for cmd in cmd_list:
                c_up = str(cmd).strip().upper()
                raw, parsed = self._transact_logged(
                    c_up, delay=0.08, module_code=target_module_code, tx_id=tx_id, rx_id=rx_id
                )
                decoded_items = []
                # Intentar decodificar DTCs UDS 59 02, Readiness 41 01/41 41, Modo 06 y Modo 09 CVN/IPT
                for frame in parsed["frames"]:
                    if frame["is_negative"]:
                        continue
                    payload = frame["payload"]
                    if len(payload) >= 3 and payload[0] == "59" and payload[1] == "02":
                        decoded_items.append({
                            "type": "uds_dtcs",
                            "rx_id": frame["rx_id"],
                            "data": decode_uds_dtcs(payload),
                        })
                    elif len(payload) >= 6 and payload[0] == "59" and payload[1] == "04":
                        decoded_items.append({
                            "type": "uds_snapshot",
                            "rx_id": frame["rx_id"],
                            "data": decode_uds_snapshot(payload, signal_catalog=profile.get("signals", [])),
                        })
                    elif len(payload) >= 6 and payload[0] == "59" and payload[1] == "06":
                        decoded_items.append({
                            "type": "uds_extended_data",
                            "rx_id": frame["rx_id"],
                            "data": decode_uds_extended_data(payload),
                        })
                    elif payload and payload[0] == "54":
                        decoded_items.append({
                            "type": "uds_clear_dtcs",
                            "rx_id": frame["rx_id"],
                            "data": {"ok": True, "message": "Memoria UDS borrada (54)"},
                        })
                    elif len(payload) >= 6 and payload[0] == "41" and payload[1] in ("01", "41"):
                        decoded_items.append({
                            "type": "im_readiness",
                            "rx_id": frame["rx_id"],
                            "pid": f"01{payload[1]}",
                            "data": decode_im_readiness(payload[2:]),
                        })
                    elif len(payload) >= 2 and payload[0] == "46":
                        decoded_items.append({
                            "type": "mode06",
                            "rx_id": frame["rx_id"],
                            "data": decode_mode06_results(payload),
                        })
                    elif len(payload) >= 6 and payload[0] == "49" and payload[1] == "06":
                        decoded_items.append({
                            "type": "mode09_cvn",
                            "rx_id": frame["rx_id"],
                            "data": decode_mode09_cvn(payload),
                        })
                    elif len(payload) >= 5 and payload[0] == "49" and payload[1] == "08":
                        decoded_items.append({
                            "type": "mode09_ipt",
                            "rx_id": frame["rx_id"],
                            "data": decode_mode09_ipt(payload),
                        })

                # Intentar decodificar señales declarativas asociadas al comando
                for sig in signals_by_cmd.get(c_up, []):
                    pref = sig.get("response_prefix")
                    data_bytes, frame_or_nrc, _ = extract_response_payload(raw, pref)
                    if data_bytes:
                        val = decode_signal(sig, data_bytes, raw_text=raw)
                        if val is not None:
                            decoded_items.append({
                                "type": "signal",
                                "signal_key": sig["signal_key"],
                                "name": sig["name"],
                                "value": val,
                                "unit": sig.get("unit", ""),
                                "validation_status": sig.get("validation_status", "unverified"),
                            })

                results.append({
                    "cmd": c_up,
                    "raw": raw,
                    "frames": [
                        {
                            "rx_id": f["rx_id"],
                            "payload": f["payload"],
                            "is_negative": f["is_negative"],
                            "nrc": f["nrc"],
                        }
                        for f in parsed["frames"]
                    ],
                    "errors": parsed["errors"],
                    "decoded": decoded_items,
                })

            # Restaurar direccionamiento funcional por defecto para el poller OBD-II
            for rst in ("ATSH 7DF", "ATCRA"):
                self._transact_logged(rst, delay=0.03)

            return {
                "ok": True,
                "vehicle_slug": slug,
                "module": mod_def,
                "function": func_def,
                "switch_logs": switch_logs,
                "results": results,
                "session_id": self.active_session_id,
            }

    def read_readiness(self, include_mode06=True, include_mode09=True, vehicle_slug=None):
        """
        Ejecuta lectura SAE J1979 completa: Readiness I/M (0101 / 0141), Tipo de Combustible (0151),
        Historial post-borrado (0121, 0130, 0131, 014D, 014E), Modo 06 (0600/06xx) y Modo 09 (0906/0908),
        registrando todas las transacciones crudas en SQLite.
        """
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}

            slug = vehicle_slug or self.vehicle_slug
            profile = self.db.resolve_vehicle_profile(slug) or self._profile or {}
            sig_defs = {s["signal_key"]: s for s in profile.get("signals", [])}

            for rst in ("ATH1", "ATCAF1", "ATSH 7DF", "ATCRA"):
                self._transact_logged(rst, delay=0.04, module_code="ECM", tx_id="7DF")

            def query_pid(cmd, resp_prefix=None):
                raw, parsed = self._transact_logged(cmd, delay=0.1, module_code="ECM", tx_id="7DF")
                data_bytes, _, _ = extract_response_payload(raw, resp_prefix) if resp_prefix else ([], None, parsed)
                return raw, parsed, data_bytes

            _, _, b0101 = query_pid("0101", "4101")
            _, _, b0141 = query_pid("0141", "4141")
            readiness = decode_im_readiness(b0101, b0141 if b0141 else None)

            _, _, b0151 = query_pid("0151", "4151")
            fuel_type = None
            fuel_type_code = None
            if b0151:
                fuel_type_code = int(b0151[0], 16)
                sig_51 = sig_defs.get("0151") or {"bix": 0, "bit_len": 8, "min_bytes": 1}
                fuel_type = decode_signal(sig_51, b0151)

            history_cmds = (
                ("0121", "4121", "dist_mil_km"),
                ("0130", "4130", "warmups_since_clear"),
                ("0131", "4131", "dist_since_clear_km"),
                ("014D", "414D", "time_mil_min"),
                ("014E", "414E", "time_since_clear_min"),
            )
            post_clear_history = {}
            for cmd, pref, field_name in history_cmds:
                _, _, db_bytes = query_pid(cmd, pref)
                val = None
                if db_bytes:
                    s_def = sig_defs.get(cmd) or {"bix": 0, "bit_len": 16 if len(db_bytes) >= 2 else 8, "min_bytes": 1}
                    val = decode_signal(s_def, db_bytes)
                post_clear_history[cmd] = val
                post_clear_history[field_name] = val

            mode06_supported_mids = []
            mode06_results = []
            if include_mode06:
                _, p_0600, _ = query_pid("0600")
                for fr in p_0600["frames"]:
                    if not fr["is_negative"] and fr["payload"] and fr["payload"][0] == "46":
                        d06 = decode_mode06_results(fr["payload"])
                        mode06_supported_mids.extend(d06.get("supported_mids", []))

                mid_cmds = [f"06{m}" for m in mode06_supported_mids[:6]] if mode06_supported_mids else ["0601", "0602"]
                for mcmd in mid_cmds:
                    _, p_mid, _ = query_pid(mcmd)
                    for fr in p_mid["frames"]:
                        if not fr["is_negative"] and fr["payload"] and fr["payload"][0] == "46":
                            d_mid = decode_mode06_results(fr["payload"])
                            mode06_results.extend(d_mid.get("results", []))

            mode09_cvn = []
            mode09_ipt = []
            if include_mode09:
                _, p_0906, _ = query_pid("0906")
                for fr in p_0906["frames"]:
                    if not fr["is_negative"] and len(fr["payload"]) >= 6 and fr["payload"][:2] == ["49", "06"]:
                        d_cvn = decode_mode09_cvn(fr["payload"])
                        mode09_cvn.extend(d_cvn.get("cvns", []))

                _, p_0908, _ = query_pid("0908")
                for fr in p_0908["frames"]:
                    if not fr["is_negative"] and len(fr["payload"]) >= 5 and fr["payload"][:2] == ["49", "08"]:
                        d_ipt = decode_mode09_ipt(fr["payload"])
                        mode09_ipt = d_ipt.get("counters", [])
                        break

            return {
                "ok": True,
                "vehicle_slug": slug,
                "session_id": self.active_session_id,
                "readiness": readiness,
                "mil_on": readiness.get("mil_on", False),
                "dtc_count": readiness.get("dtc_count", 0),
                "ignition_type": readiness.get("ignition_type", "spark"),
                "fuel_type": fuel_type,
                "fuel_type_code": fuel_type_code,
                "post_clear_history": post_clear_history,
                "mode06": {
                    "supported_mids": mode06_supported_mids,
                    "results": mode06_results,
                },
                "mode09": {
                    "cvns": mode09_cvn,
                    "ipt_counters": mode09_ipt,
                },
            }

    def _resolve_target_module(self, module_code=None, vehicle_slug=None):
        slug = vehicle_slug or self.vehicle_slug
        profile = self.db.resolve_vehicle_profile(slug)
        if not profile:
            return slug, None, None, f"Perfil '{slug}' no encontrado"
        target_code = str(module_code or self.active_module_code or "ECM").strip().upper()
        mod_def = next((m for m in profile.get("modules", []) if m["code"] == target_code), None)
        if module_code and not mod_def:
            return slug, profile, None, f"Módulo '{target_code}' no encontrado en '{slug}'"
        return slug, profile, mod_def, None

    def _restore_functional_bus(self, mod_def=None):
        bp = normalize_bus_protocol((mod_def or {}).get("bus_protocol") or "")
        tx = str((mod_def or {}).get("tx_id") or "").upper()
        ecm = self._modules_by_code.get("ECM") or {}
        ecm_bp = normalize_bus_protocol(ecm.get("bus_protocol") or "") or self._resolve_initial_bus_protocol()
        ecm_tx = str(ecm.get("tx_id") or "").upper()
        is_ecm_29 = len(ecm_tx) == 8 or ecm_bp in ("ATSP7", "ATSP9", "ATSPA", "STP54", "STP64")
        is_ecm_j1850 = ecm_bp in ("ATSP1", "ATSP2")
        func_tx = "18DB33F1" if is_ecm_29 else (("616AF1" if ecm_bp == "ATSP1" else "686AF1") if is_ecm_j1850 else "7DF")
        needs_bp_restore = (
            (bool(bp) and bp != ecm_bp)
            or bp in ("ATSP1", "ATSP2", "ATSP3", "ATSP4", "ATSP5", "ATSP7", "ATSP8", "ATSP9", "ATSPA", "ATSPB", "ATSPC", "STP53", "STP54", "STP63", "STP64")
            or len(tx) == 8
        )
        if needs_bp_restore:
            restore_bp = ecm_bp if ecm_bp in BUS_PROTOCOLS else "ATSP0"
            cmds = (format_bus_protocol_cmd(restore_bp), f"ATSH {func_tx}", "ATAR")
        else:
            cmds = (f"ATSH {func_tx}", "ATAR")
        for rst in cmds:
            self._transact_logged(rst, delay=0.02)
        if self.mode == "demo":
            self._demo_bus_protocol = ecm_bp if ecm_bp in BUS_PROTOCOLS else "ATSP6"
            self._demo_tx = func_tx
            self._demo_rx = ""
            self._demo_cp = "18"
            self._demo_iia = ""
            self._demo_session = "01"

    def read_ecu_ident_sheet(self, module_code=None, did_list=None, session_cmd=None, vehicle_slug=None):
        """Lee la Ficha completa de Identificación ISO 14229 (F180..F19E) del módulo indicado."""
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}

            slug, _, mod_def, err = self._resolve_target_module(module_code, vehicle_slug)
            if err:
                return {"ok": False, "error": err}

            target_code = (mod_def or {}).get("code") or str(module_code or "ECM").upper()
            tx_id = (mod_def or {}).get("tx_id")
            rx_id = (mod_def or {}).get("rx_id")

            def _transact(cmd, t_ms=400):
                delay = 0.01 if self.mode in ("demo", "replay") else min(0.15, max(0.03, t_ms / 2500.0))
                raw, _ = self._transact_logged(
                    cmd, delay=delay, module_code=target_code, tx_id=tx_id, rx_id=rx_id
                )
                return raw

            try:
                res = engine_read_ecu_ident_sheet(
                    _transact,
                    mod_def,
                    did_list=did_list,
                    session_cmd=session_cmd,
                )
            finally:
                self._restore_functional_bus(mod_def)

            res["vehicle_slug"] = slug
            res["module"] = mod_def
            res["session_id"] = self.active_session_id
            return res

    def read_module_dtcs(self, module_code=None, include_details=True, vehicle_slug=None):
        """Lee DTCs UDS de un módulo (19 02 AF) y opcionalmente Snapshot (19 04) + Extended Data (19 06)."""
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}

            slug, profile, mod_def, err = self._resolve_target_module(module_code, vehicle_slug)
            if err:
                return {"ok": False, "error": err}

            target_code = (mod_def or {}).get("code") or str(module_code or "ECM").upper()
            tx_id = (mod_def or {}).get("tx_id")
            rx_id = (mod_def or {}).get("rx_id")
            proto = str((mod_def or {}).get("protocol") or "uds_iso14229").lower()
            signals = profile.get("signals", []) if profile else []

            switch_logs = []
            raw_logs = []
            try:
                for sc in build_module_switch_cmds(mod_def, adapter_caps=self.adapter_capabilities):
                    raw_s, _ = self._transact_logged(
                        sc, delay=0.04, module_code=target_code, tx_id=tx_id, rx_id=rx_id
                    )
                    switch_logs.append({"cmd": sc, "raw": raw_s})

                if proto in ("obd2_j1979", "kwp2000_iso14230"):
                    dtcs = []
                    for cmd, resp_mode in (("03", "43"), ("07", "47"), ("0A", "4A")):
                        raw, parsed = self._transact_logged(
                            cmd, delay=0.08, module_code=target_code, tx_id=tx_id, rx_id=rx_id
                        )
                        raw_logs.append({"cmd": cmd, "raw": raw})
                        for fr in parsed["frames"]:
                            if fr["is_negative"] or not fr["payload"] or fr["payload"][0] != resp_mode:
                                continue
                            p = fr["payload"][1:]
                            if len(p) % 2 != 0:
                                p = p[1:]
                            for i in range(0, len(p) - 1, 2):
                                code = decode_dtc_pair(p[i], p[i + 1])
                                if code:
                                    dtcs.append({
                                        "code": code,
                                        "full_code": code,
                                        "mode_cmd": cmd,
                                        "description": describe_dtc(code),
                                    })
                    return {
                        "ok": True,
                        "vehicle_slug": slug,
                        "module": mod_def,
                        "protocol": proto,
                        "availability_mask": None,
                        "dtcs": dtcs,
                        "switch_logs": switch_logs,
                        "raw_logs": raw_logs,
                        "session_id": self.active_session_id,
                    }

                raw_1902, parsed_1902 = self._transact_logged(
                    "1902AF", delay=0.1, module_code=target_code, tx_id=tx_id, rx_id=rx_id
                )
                raw_logs.append({"cmd": "1902AF", "raw": raw_1902})

                neg_1902 = next((f for f in parsed_1902["frames"] if f["is_negative"] and f["nrc"]), None)
                pos_1902 = next(
                    (f for f in parsed_1902["frames"] if not f["is_negative"] and len(f["payload"]) >= 3 and f["payload"][:2] == ["59", "02"]),
                    None,
                )
                if not pos_1902:
                    err_msg = (
                        f"NRC 0x{neg_1902['nrc']['nrc']}: {neg_1902['nrc']['description']}"
                        if neg_1902
                        else f"Sin respuesta 59 02 ({raw_1902 or 'NO DATA'})"
                    )
                    return {
                        "ok": False,
                        "vehicle_slug": slug,
                        "module": mod_def,
                        "protocol": proto,
                        "error": err_msg,
                        "nrc": neg_1902["nrc"] if neg_1902 else None,
                        "dtcs": [],
                        "switch_logs": switch_logs,
                        "raw_logs": raw_logs,
                        "session_id": self.active_session_id,
                    }

                decoded_dtcs = decode_uds_dtcs(pos_1902["payload"])
                dtcs = decoded_dtcs.get("dtcs", [])

                if include_details and dtcs:
                    for dtc in dtcs[:10]:
                        dtc_hex = dtc.get("dtc_bytes_hex")
                        if not dtc_hex:
                            continue
                        # 19 04 <DTC> FF (Snapshot)
                        cmd_snap = f"1904{dtc_hex}FF"
                        raw_snap, p_snap = self._transact_logged(
                            cmd_snap, delay=0.08, module_code=target_code, tx_id=tx_id, rx_id=rx_id
                        )
                        raw_logs.append({"cmd": cmd_snap, "raw": raw_snap})
                        pos_snap = next(
                            (f for f in p_snap["frames"] if not f["is_negative"] and len(f["payload"]) >= 6 and f["payload"][:2] == ["59", "04"]),
                            None,
                        )
                        neg_snap = next((f for f in p_snap["frames"] if f["is_negative"] and f["nrc"]), None)
                        if pos_snap:
                            dtc["snapshot"] = decode_uds_snapshot(pos_snap["payload"], signal_catalog=signals)
                        elif neg_snap:
                            dtc["snapshot"] = {"ok": False, "nrc": neg_snap["nrc"], "error": neg_snap["nrc"]["description"], "records": []}
                        else:
                            dtc["snapshot"] = {"ok": False, "error": raw_snap or "NO DATA", "records": []}

                        # 19 06 <DTC> FF (Extended Data)
                        cmd_ext = f"1906{dtc_hex}FF"
                        raw_ext, p_ext = self._transact_logged(
                            cmd_ext, delay=0.08, module_code=target_code, tx_id=tx_id, rx_id=rx_id
                        )
                        raw_logs.append({"cmd": cmd_ext, "raw": raw_ext})
                        pos_ext = next(
                            (f for f in p_ext["frames"] if not f["is_negative"] and len(f["payload"]) >= 6 and f["payload"][:2] == ["59", "06"]),
                            None,
                        )
                        neg_ext = next((f for f in p_ext["frames"] if f["is_negative"] and f["nrc"]), None)
                        if pos_ext:
                            dtc["extended_data"] = decode_uds_extended_data(pos_ext["payload"])
                        elif neg_ext:
                            dtc["extended_data"] = {"ok": False, "nrc": neg_ext["nrc"], "error": neg_ext["nrc"]["description"], "records": []}
                        else:
                            dtc["extended_data"] = {"ok": False, "error": raw_ext or "NO DATA", "records": []}

                return {
                    "ok": True,
                    "vehicle_slug": slug,
                    "module": mod_def,
                    "protocol": proto,
                    "availability_mask": decoded_dtcs.get("availability_mask"),
                    "dtcs": dtcs,
                    "switch_logs": switch_logs,
                    "raw_logs": raw_logs,
                    "session_id": self.active_session_id,
                }
            finally:
                self._restore_functional_bus(mod_def)

    def clear_module_dtcs(self, module_code=None, force=False, vehicle_slug=None):
        """Ejecuta borrado UDS `14 FF FF FF` en un módulo específico, aplicando guardia KOEO (010C RPM == 0)."""
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}
            if self.mode == "replay":
                return {"ok": False, "error": "Modo Replay (solo lectura): no se pueden borrar DTCs UDS."}

            slug, _, mod_def, err = self._resolve_target_module(module_code, vehicle_slug)
            if err:
                return {"ok": False, "error": err}

            target_code = (mod_def or {}).get("code") or str(module_code or "ECM").upper()
            tx_id = (mod_def or {}).get("tx_id")
            rx_id = (mod_def or {}).get("rx_id")

            # Verificar RPM (010C) antes de borrar salvo force=True
            for rst in ("ATSH 7DF", "ATAR"):
                self._transact_logged(rst, delay=0.02)
            raw_rpm, _ = self._transact_logged("010C", delay=0.08, module_code="ECM", tx_id="7DF")
            d_rpm = extract_data_bytes(raw_rpm, "41", "0C")
            rpm = round((int(d_rpm[0], 16) * 256 + int(d_rpm[1], 16)) / 4.0) if len(d_rpm) >= 2 else None
            if rpm is None and not force:
                return {
                    "ok": False,
                    "koeo_warning": True,
                    "rpm": None,
                    "vehicle_slug": slug,
                    "module": mod_def,
                    "module_code": target_code,
                    "error": (
                        f"No se pudo verificar RPM (010C sin datos o inválido). El borrado UDS (14 FF FF FF) en {target_code} "
                        "exige contacto ON con motor APAGADO (0 RPM, KOEO)."
                    ),
                }
            if rpm is not None and rpm > 0 and not force:
                return {
                    "ok": False,
                    "koeo_warning": True,
                    "rpm": rpm,
                    "vehicle_slug": slug,
                    "module": mod_def,
                    "module_code": target_code,
                    "error": (
                        f"El motor está en marcha ({rpm} RPM). El borrado UDS (14 FF FF FF) en {target_code} "
                        "exige contacto ON con motor APAGADO (0 RPM, KOEO)."
                    ),
                }

            switch_logs = []
            try:
                for sc in build_module_switch_cmds(mod_def, adapter_caps=self.adapter_capabilities):
                    raw_s, _ = self._transact_logged(
                        sc, delay=0.04, module_code=target_code, tx_id=tx_id, rx_id=rx_id
                    )
                    switch_logs.append({"cmd": sc, "raw": raw_s})

                raw_clr, parsed_clr = self._transact_logged(
                    "14FFFFFF", delay=0.25, module_code=target_code, tx_id=tx_id, rx_id=rx_id
                )
                pos_clr = next(
                    (f for f in parsed_clr["frames"] if not f["is_negative"] and f["payload"] and f["payload"][0] == "54"),
                    None,
                )
                neg_clr = next((f for f in parsed_clr["frames"] if f["is_negative"] and f["nrc"]), None)
                if pos_clr:
                    return {
                        "ok": True,
                        "vehicle_slug": slug,
                        "module": mod_def,
                        "module_code": target_code,
                        "rpm": rpm,
                        "raw": raw_clr,
                        "switch_logs": switch_logs,
                        "message": f"Memoria de fallas borrada en {target_code} (Respuesta 54).",
                        "session_id": self.active_session_id,
                    }
                if neg_clr:
                    nrc = neg_clr["nrc"]
                    return {
                        "ok": False,
                        "vehicle_slug": slug,
                        "module": mod_def,
                        "module_code": target_code,
                        "rpm": rpm,
                        "raw": raw_clr,
                        "nrc": nrc,
                        "switch_logs": switch_logs,
                        "error": f"NRC 0x{nrc['nrc']} en {target_code}: {nrc['description']}",
                        "session_id": self.active_session_id,
                    }
                return {
                    "ok": False,
                    "vehicle_slug": slug,
                    "module": mod_def,
                    "module_code": target_code,
                    "rpm": rpm,
                    "raw": raw_clr,
                    "switch_logs": switch_logs,
                    "error": f"El módulo {target_code} respondió '{raw_clr or 'sin respuesta'}' (se esperaba 54).",
                    "session_id": self.active_session_id,
                }
            finally:
                self._restore_functional_bus(mod_def)

    def sweep_dids(
        self,
        module_code=None,
        start_did="F180",
        end_did="F19F",
        delay_ms=40,
        max_count=256,
        session_cmd=None,
        save_to_catalog=False,
        vehicle_slug=None,
    ):
        """Ejecuta barrido controlado read-only `22 xxxx` y opcionalmente guarda hits en SQLite."""
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado", "hits": [], "nrc_responses": []}

            slug, _, mod_def, err = self._resolve_target_module(module_code, vehicle_slug)
            if err:
                return {"ok": False, "error": err, "hits": [], "nrc_responses": []}

            target_code = (mod_def or {}).get("code") or str(module_code or "ECM").upper()
            tx_id = (mod_def or {}).get("tx_id")
            rx_id = (mod_def or {}).get("rx_id")

            def _transact(cmd, t_ms=400):
                delay = 0.005 if self.mode in ("demo", "replay") else min(0.12, max(0.02, t_ms / 3000.0))
                raw, _ = self._transact_logged(
                    cmd, delay=delay, module_code=target_code, tx_id=tx_id, rx_id=rx_id
                )
                return raw

            try:
                res = engine_sweep_uds_dids(
                    _transact,
                    mod_def,
                    start_did=start_did,
                    end_did=end_did,
                    delay_ms=delay_ms,
                    max_count=max_count,
                    session_cmd=session_cmd,
                )
            finally:
                self._restore_functional_bus(mod_def)

            if res.get("ok") and save_to_catalog and res.get("hits"):
                saved = self.db.record_captured_dids(slug, target_code, res["hits"])
                res["saved_catalog"] = saved
                if slug == self.vehicle_slug:
                    self._reload_profile(slug)

            res["vehicle_slug"] = slug
            res["module"] = mod_def
            res["module_code"] = target_code
            res["session_id"] = self.active_session_id
            return res

    def auto_detect_vehicle(self, apply_profile=True):
        """
        Lee VIN (`0902` / `22F190`), Fuel Type (`0151`) y tipo de encendido (`0101`),
        resuelve el mejor perfil de vehículo y opcionalmente lo activa en SQLite.
        """
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}

            for rst in ("ATH1", "ATCAF1", "ATSH 7DF", "ATAR"):
                self._transact_logged(rst, delay=0.03, module_code="ECM", tx_id="7DF")

            vin = None
            _, parsed_0902 = self._transact_logged("0902", delay=0.1, module_code="ECM", tx_id="7DF")
            vin = _decode_vin_from_frames(parsed_0902)

            if not vin:
                self._transact_logged("ATSH 7E0", delay=0.03, module_code="ECM", tx_id="7E0")
                _, parsed_f190 = self._transact_logged("22F190", delay=0.1, module_code="ECM", tx_id="7E0")
                vin = _decode_vin_from_frames(parsed_f190)
                for rst in ("ATSH 7DF", "ATAR"):
                    self._transact_logged(rst, delay=0.03, module_code="ECM", tx_id="7DF")

            if not vin and self.mode == "replay" and self._replay_session_id:
                sess = self.db.get_session(self._replay_session_id)
                if sess and sess.get("vin"):
                    vin = sess["vin"]

            raw_51, _ = self._transact_logged("0151", delay=0.08, module_code="ECM", tx_id="7DF")
            b0151, _, _ = extract_response_payload(raw_51, "4151")
            fuel_type_code = int(b0151[0], 16) if b0151 else None

            raw_01, _ = self._transact_logged("0101", delay=0.08, module_code="ECM", tx_id="7DF")
            b0101, _, _ = extract_response_payload(raw_01, "4101")
            ignition_type = None
            if len(b0101) >= 4:
                rd = decode_im_readiness(b0101)
                if rd.get("ok"):
                    ignition_type = rd.get("ignition_type")

            profiles = self.db.list_vehicles()
            match = match_vehicle_profile(
                profiles,
                vin=vin,
                fuel_type_code=fuel_type_code,
                ignition_type=ignition_type,
                supported_pids=self.supported_ids,
            )
            matched_slug = match["slug"]

            if self.active_session_id and vin and not (self.mode == "replay" and self._replay_readonly):
                try:
                    self.db.update_session_vin(
                        self.active_session_id,
                        vin,
                        vehicle_slug=matched_slug if apply_profile else None,
                    )
                except Exception:
                    pass

            applied = False
            if apply_profile and matched_slug:
                ok_set, _ = self.set_vehicle(matched_slug)
                applied = bool(ok_set)

            return {
                "ok": True,
                "vin": vin,
                "fuel_type_code": fuel_type_code,
                "ignition_type": ignition_type,
                "matched_slug": matched_slug,
                "confidence": match["confidence"],
                "reason": match["reason"],
                "matched_pattern": match.get("matched_pattern"),
                "applied": applied,
                "vehicle": self._profile if applied else self.db.resolve_vehicle_profile(matched_slug),
                "session_id": self.active_session_id,
            }

    # --- Motor UDS Bidireccional Seguro (10 03 + 3E 80 + 2F / 31 / 2E) ---

    def _ensure_uds_manager(self):
        if self._uds_mgr is None:
            def _uds_tx(cmd, timeout_ms=700):
                delay = min(0.25, max(0.05, float(timeout_ms or 700) / 4000.0))
                direction = "tx_rx" if str(cmd).upper().startswith("22") else "tx_control"
                raw, _ = self._transact_logged(
                    cmd,
                    delay=delay,
                    module_code=self._uds_module_code or self.active_module_code,
                    tx_id=self._uds_tx_id,
                    rx_id=self._uds_rx_id,
                    direction=direction,
                )
                return raw

            self._uds_mgr = UdsSessionManager(_uds_tx, bus_lock=self._bus_lock)
        return self._uds_mgr

    def _uds_select_module(self, module_code=None, vehicle_slug=None):
        slug = vehicle_slug or self.vehicle_slug
        profile = self.db.resolve_vehicle_profile(slug) or self._profile or {}
        eff_code = module_code or self._uds_module_code or self.active_module_code
        mod_def = next((m for m in profile.get("modules", []) if m["code"] == eff_code), None)
        tx_id = mod_def["tx_id"] if mod_def else None
        rx_id = mod_def["rx_id"] if mod_def else None
        switch_cmds = build_module_switch_cmds(mod_def, adapter_caps=self.adapter_capabilities)
        for sc in switch_cmds:
            self._transact_logged(
                sc, delay=0.05, module_code=eff_code, tx_id=tx_id, rx_id=rx_id, direction="tx_rx"
            )
        self._uds_module_code = eff_code
        self._uds_tx_id = tx_id
        self._uds_rx_id = rx_id
        return eff_code, mod_def

    def _uds_telemetry_snapshot(self):
        """Build real-telemetry snapshot for safety interlocks (never treats invalid ATRV as battery_v)."""
        with self.lock:
            latest = dict(self.latest)
            raw_atrv = self.battery_voltage

        def _val(key):
            entry = latest.get(key)
            if isinstance(entry, dict):
                v = entry.get("value")
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    return float(v)
            return None

        battery_v = _val("0142")
        if battery_v is None:
            for nm_key in ("CAN_500_VOLTAGE", "CAN_506_VOLTAGE", "CAN_507_VOLTAGE"):
                v = _val(nm_key)
                if v is not None:
                    battery_v = v
                    break
        brake_raw = _val("CAN_200_BRAKE_SW")
        return {
            "rpm": _val("010C") if _val("010C") is not None else _val("CAN_308_ENGINE_RPM"),
            "speed_kmh": _val("010D") if _val("010D") is not None else _val("CAN_409_SPEED"),
            "battery_v": battery_v,
            "atrv_v": float(raw_atrv) if isinstance(raw_atrv, (int, float)) and not isinstance(raw_atrv, bool) else None,
            "brake_pressed": bool(brake_raw) if brake_raw is not None else None,
        }

    def get_uds_status(self):
        mgr = self._uds_mgr
        snap = mgr.snapshot() if mgr is not None else {
            "session_active": False,
            "session_type": "01",
            "keepalive_running": False,
            "active_io_controls": {},
            "did_backups": {},
        }
        return {
            "ok": True,
            "connected": self._is_connected(),
            "module_code": self._uds_module_code or self.active_module_code,
            "telemetry": self._uds_telemetry_snapshot(),
            **snap,
        }

    def uds_session_open(self, module_code=None, session_type="03", keepalive=True, vehicle_slug=None):
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}
            if self._monitor_active:
                return {"ok": False, "error": "Detén el monitor pasivo antes de abrir una sesión UDS"}
            eff_code, _ = self._uds_select_module(module_code=module_code, vehicle_slug=vehicle_slug)
            mgr = self._ensure_uds_manager()
            try:
                res = mgr.open_session(session_type=session_type, start_keepalive=bool(keepalive))
            except (ValueError, TypeError) as exc:
                return {"ok": False, "error": str(exc)}
            res["module_code"] = eff_code
            return res

    def uds_session_close(self):
        mgr = self._uds_mgr
        if mgr is None:
            return {"ok": True, "status": "default_session", "returned_controls": []}
        with self._bus_lock:
            if not self._is_connected():
                mgr.reset_local_state()
                self._uds_module_code = None
                self._uds_tx_id = None
                self._uds_rx_id = None
                return {"ok": True, "status": "disconnected", "returned_controls": []}
            res = mgr.close_session()
            self._uds_module_code = None
            self._uds_tx_id = None
            self._uds_rx_id = None
            return res

    def uds_return_all_controls(self):
        mgr = self._uds_mgr
        if mgr is None:
            return {"ok": True, "returned_controls": [], "session_closed": False}
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}
            res = mgr.close_session()
            return {"ok": bool(res.get("ok", True)), "returned_controls": res.get("returned_controls", []), "session_closed": True}

    def uds_io_control(self, did, control_param, option_bytes=None, module_code=None, preconditions=None, force=False, vehicle_slug=None):
        if preconditions is not None and not isinstance(preconditions, dict):
            return {"ok": False, "error": "'preconditions' must be an object"}
        is_release = str(control_param or "").strip().lower() in ("return_control", "00", "reset_to_default", "01")
        tel = self._uds_telemetry_snapshot()
        interlocks = evaluate_safety_interlocks(preconditions, tel)
        if not is_release and not interlocks["allowed"] and not force:
            return {"ok": False, "blocked": True, "interlocks": interlocks, "error": "Safety interlock blocked 0x2F IO control"}
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}
            if self._monitor_active:
                return {"ok": False, "error": "Detén el monitor pasivo antes de enviar controles UDS"}
            eff_code, _ = self._uds_select_module(module_code=module_code, vehicle_slug=vehicle_slug)
            mgr = self._ensure_uds_manager()
            try:
                res = mgr.io_control(did, control_param, option_bytes=option_bytes)
            except ValueError as exc:
                return {"ok": False, "error": str(exc)}
            res["module_code"] = eff_code
            res["interlocks"] = interlocks
            return res

    def uds_routine_control(self, routine_id, subfunction, option_bytes=None, module_code=None, preconditions=None, force=False, vehicle_slug=None):
        if preconditions is not None and not isinstance(preconditions, dict):
            return {"ok": False, "error": "'preconditions' must be an object"}
        is_readonly = str(subfunction or "").strip().lower() in ("results", "request_results", "03", "stop", "02")
        tel = self._uds_telemetry_snapshot()
        interlocks = evaluate_safety_interlocks(preconditions, tel)
        if not is_readonly and not interlocks["allowed"] and not force:
            return {"ok": False, "blocked": True, "interlocks": interlocks, "error": "Safety interlock blocked 0x31 routine control"}
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}
            if self._monitor_active:
                return {"ok": False, "error": "Detén el monitor pasivo antes de enviar controles UDS"}
            eff_code, _ = self._uds_select_module(module_code=module_code, vehicle_slug=vehicle_slug)
            mgr = self._ensure_uds_manager()
            try:
                res = mgr.routine_control(routine_id, subfunction, option_bytes=option_bytes)
            except ValueError as exc:
                return {"ok": False, "error": str(exc)}
            res["module_code"] = eff_code
            res["interlocks"] = interlocks
            return res

    def uds_write_did(self, did, data_bytes, module_code=None, preconditions=None, backup=True, force=False, vehicle_slug=None):
        if preconditions is not None and not isinstance(preconditions, dict):
            return {"ok": False, "error": "'preconditions' must be an object"}
        tel = self._uds_telemetry_snapshot()
        interlocks = evaluate_safety_interlocks(preconditions, tel)
        if not interlocks["allowed"] and not force:
            return {"ok": False, "blocked": True, "interlocks": interlocks, "error": "Safety interlock blocked 0x2E write DID"}
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}
            if self._monitor_active:
                return {"ok": False, "error": "Detén el monitor pasivo antes de escribir DIDs UDS"}
            eff_code, _ = self._uds_select_module(module_code=module_code, vehicle_slug=vehicle_slug)
            mgr = self._ensure_uds_manager()
            try:
                res = mgr.write_did(did, data_bytes, backup=bool(backup))
            except ValueError as exc:
                return {"ok": False, "error": str(exc)}
            res["module_code"] = eff_code
            res["interlocks"] = interlocks
            return res

    def uds_restore_did(self, did, module_code=None, vehicle_slug=None):
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}
            eff_code, _ = self._uds_select_module(module_code=module_code, vehicle_slug=vehicle_slug)
            mgr = self._ensure_uds_manager()
            try:
                res = mgr.restore_did(did)
            except ValueError as exc:
                return {"ok": False, "error": str(exc)}
            res["module_code"] = eff_code
            return res

    def uds_probe_capabilities(self, kind="routine", ids=None, module_code=None, timeout_ms=450, vehicle_slug=None):
        with self._bus_lock:
            if not self._is_connected():
                return {"ok": False, "error": "Adaptador no conectado"}
            if self._monitor_active:
                return {"ok": False, "error": "Detén el monitor pasivo antes de sondear capacidades UDS"}
            eff_code, _ = self._uds_select_module(module_code=module_code, vehicle_slug=vehicle_slug)
            def _probe_tx(cmd, timeout_ms=450):
                raw, _ = self._transact_logged(
                    cmd,
                    delay=min(0.2, max(0.04, float(timeout_ms) / 4000.0)),
                    module_code=eff_code,
                    tx_id=self._uds_tx_id,
                    rx_id=self._uds_rx_id,
                    direction="tx_rx",
                )
                return raw
            try:
                res = engine_probe_uds_capabilities(_probe_tx, kind=kind, ids=ids, timeout_ms=timeout_ms)
            except ValueError as exc:
                return {"ok": False, "error": str(exc)}
            res["module_code"] = eff_code
            return res

    @staticmethod
    def get_wican_status(base_url="http://192.168.80.1", timeout_s=1.5):
        return check_wican_status(base_url=base_url, timeout_s=timeout_s)
