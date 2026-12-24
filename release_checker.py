"""Local APK metadata discovery and GitHub Release version cache."""

import json
import os
import re
import threading
import time
from urllib.request import Request, urlopen

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "docs")
APP_META_PATH = os.path.join(STATIC_DIR, "app-meta.json")
APK_RELEASE_CACHE_TTL = 300.0
DEFAULT_APP_META = {
    "versionCode": 1,
    "versionName": "1.0.0",
    "commit": "local",
    "builtAt": "",
    "apkFilename": "obd2-studio-debug.apk",
    "releaseRepo": "pgtoopx/obd2-studio",
    "releaseTag": "latest",
}

_remote_release_cache = {"fetched_at": 0.0, "data": None, "key": None}
_remote_release_lock = threading.Lock()


def load_local_app_meta(app_meta_path=None):
    meta = dict(DEFAULT_APP_META)
    path = app_meta_path or APP_META_PATH
    if os.path.isfile(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                meta.update(loaded)
        except Exception:
            pass
    return meta


def get_local_apk_candidates():
    return [
        os.path.join(STATIC_DIR, "downloads", "obd2-studio-debug.apk"),
        os.path.join(BASE_DIR, "mobile", "dist", "obd2-studio-debug.apk"),
    ]


def find_local_apk_path(candidates_fn=None):
    fn = candidates_fn or get_local_apk_candidates
    for candidate in fn():
        if os.path.isfile(candidate):
            return candidate
    return None


def _parse_release_body_metadata(body_text):
    parsed = {}
    if not isinstance(body_text, str):
        return parsed
    patterns = {
        "versionCode": r"(?im)^\s*versionCode\s*:\s*(\d+)\s*$",
        "versionName": r"(?im)^\s*versionName\s*:\s*([^\r\n]+?)\s*$",
        "commit": r"(?im)^\s*commit\s*:\s*([^\r\n]+?)\s*$",
        "builtAt": r"(?im)^\s*builtAt\s*:\s*([^\r\n]+?)\s*$",
        "sizeBytes": r"(?im)^\s*sizeBytes\s*:\s*(\d+)\s*$",
    }
    for key, pattern in patterns.items():
        m = re.search(pattern, body_text)
        if not m:
            continue
        val = m.group(1).strip()
        if key in ("versionCode", "sizeBytes"):
            parsed[key] = int(val)
        else:
            parsed[key] = val
    return parsed


def fetch_remote_release_meta(local_meta=None, opener=None, force_refresh=False):
    if os.environ.get("OBD_DISABLE_REMOTE_VERSION_CHECK") == "1":
        return None
    meta = local_meta or load_local_app_meta()
    repo = meta.get("releaseRepo") or "pgtoopx/obd2-studio"
    tag = meta.get("releaseTag") or "latest"
    apk_filename = meta.get("apkFilename") or "obd2-studio-debug.apk"
    cache_key = f"{repo}:{tag}"
    now = time.monotonic()

    if not force_refresh:
        with _remote_release_lock:
            if (
                _remote_release_cache["data"] is not None
                and _remote_release_cache["key"] == cache_key
                and (now - _remote_release_cache["fetched_at"]) < APK_RELEASE_CACHE_TTL
            ):
                return dict(_remote_release_cache["data"])

    api_url = f"https://api.github.com/repos/{repo}/releases/tags/{tag}"
    req = Request(
        api_url,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": "obd2-studio-server",
        },
    )
    open_fn = opener or urlopen
    try:
        with open_fn(req, timeout=2.5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None

    assets = payload.get("assets") or []
    apk_asset = next(
        (a for a in assets if a.get("name") == apk_filename),
        None,
    ) or next(
        (a for a in assets if str(a.get("name", "")).lower().endswith(".apk")),
        None,
    )
    body_meta = _parse_release_body_metadata(payload.get("body") or "")
    remote = {
        "versionCode": body_meta.get("versionCode"),
        "versionName": body_meta.get("versionName"),
        "commit": body_meta.get("commit"),
        "builtAt": body_meta.get("builtAt") or payload.get("published_at") or "",
        "sizeBytes": body_meta.get("sizeBytes") or (apk_asset.get("size") if apk_asset else None),
        "apkFilename": (apk_asset.get("name") if apk_asset else None) or apk_filename,
        "apkUrl": (
            (apk_asset.get("browser_download_url") if apk_asset else None)
            or f"https://github.com/{repo}/releases/latest/download/{apk_filename}"
        ),
        "releaseUrl": payload.get("html_url") or f"https://github.com/{repo}/releases/tag/{tag}",
        "tagName": payload.get("tag_name") or tag,
        "source": "github",
    }

    with _remote_release_lock:
        _remote_release_cache["fetched_at"] = now
        _remote_release_cache["key"] = cache_key
        _remote_release_cache["data"] = dict(remote)

    return remote
