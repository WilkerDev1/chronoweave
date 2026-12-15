#!/usr/bin/env python3
"""ChronoWeave importers and legacy data migration toolkit.

Converts time-tracking data from other trackers into ChronoWeave's normalized
backup JSON (``chronoweave-backup-v1``), ready to POST to
``/api/v1/backup/restore`` or to import from Settings.

Supported sources (``--from``):

* ``legacy-tracker``       Local Tracker ``/api/export`` (v1) and ``/api/backup`` (v2) JSON.
* ``toggl-csv``            Toggl Track "Detailed" CSV export.
* ``simple-time-tracker``  Razeeman's Simple Time Tracker ``.backup`` (tab separated).
* ``generic-csv``          Column-mapped CSV with ``solidtime`` / ``kimai`` / ``toggl`` presets.

Standard library only (Python 3.9+). Run ``--help`` for usage.
"""
from __future__ import annotations

import argparse
import base64
import binascii
import colorsys
import csv
import hashlib
import io
import json
import os
import re
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple, Union

try:
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
except ImportError:  # pragma: no cover - Python < 3.9
    sys.exit("chronoweave_import requires Python 3.9+ (zoneinfo).")

TOOL_NAME = "chronoweave_import"
TOOL_VERSION = "1.0.0"
BACKUP_FORMAT = "chronoweave-backup-v1"
BACKUP_VERSION = 1
RESTORE_PATH = "/api/v1/backup/restore"

# Mirrors crates/tracker-core limits so the restore never trips validation.
MAX_NAME_LEN = 200
MAX_DESCRIPTION_LEN = 10_000
MAX_NOTES_LEN = 100_000
MAX_TAGS_PER_ENTRY = 100
MAX_ICON_LEN = 32
MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
MAX_FILENAME_BYTES = 255

# ChronoWeave's eight project swatches (DESIGN.md, light theme). No violets.
PROJECT_SWATCHES: Tuple[Tuple[str, str], ...] = (
    ("copper", "#943B20"),
    ("forest", "#315F4B"),
    ("ocean", "#165879"),
    ("ochre", "#765000"),
    ("brick", "#972E3F"),
    ("teal", "#006462"),
    ("olive", "#535D1C"),
    ("slate", "#405869"),
)
SWATCH_HEXES = tuple(h for _, h in PROJECT_SWATCHES)

# Fixed namespace: ids derived from names/content are stable across runs and
# across sources, so re-importing the same data upserts instead of duplicating.
ID_NAMESPACE = uuid.UUID("6f0c2a52-6c0b-4d43-9a57-2f3c9b8e1d10")

UTC = timezone.utc
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


class ImporterError(Exception):
    """A fatal, user-facing import problem."""


class RowError(ValueError):
    """A single malformed input row (skipped unless --strict)."""


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_TEXT_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_WS_RE = re.compile(r"\s+")


def stable_id(*parts: str) -> str:
    return str(uuid.uuid5(ID_NAMESPACE, "\x1f".join(parts)))


def clean_name(raw: Any, limit: int = MAX_NAME_LEN) -> Optional[str]:
    """Trim, strip control characters, collapse whitespace, cap length."""
    if raw is None:
        return None
    text = _WS_RE.sub(" ", _CONTROL_RE.sub(" ", str(raw))).strip()
    if not text:
        return None
    return text[:limit].rstrip()


def clean_text(raw: Any) -> str:
    """Free text (descriptions/notes): keep newlines and tabs, drop other controls."""
    if raw is None:
        return ""
    return _TEXT_CONTROL_RE.sub("", str(raw).replace("\r\n", "\n").replace("\r", "\n")).strip()


def name_key(name: str) -> str:
    return unicodedata.normalize("NFKC", name).casefold()


def fmt_ts(dt: Optional[datetime]) -> Optional[str]:
    """RFC 3339 UTC with a trailing Z; milliseconds only when non-zero."""
    if dt is None:
        return None
    dt = dt.astimezone(UTC)
    base = dt.strftime("%Y-%m-%dT%H:%M:%S")
    ms = dt.microsecond // 1000
    return f"{base}.{ms:03d}Z" if ms else f"{base}Z"


_OFFSET_HH_RE = re.compile(r"([+-]\d{2})$")
_FRACTION_RE = re.compile(r"\.(\d+)")


def parse_iso(value: Any, tz: Optional[Any] = None) -> Optional[datetime]:
    """Parse ISO-8601 / Postgres timestamps. Naive values are localized to ``tz`` (UTC default)."""
    if value is None:
        return None
    if isinstance(value, datetime):
        dt = value
    else:
        s = str(value).strip()
        if not s:
            return None
        s = s.replace("Z", "+00:00").replace("z", "+00:00")
        if len(s) > 10:  # never touch a bare date's "-DD"
            s = _OFFSET_HH_RE.sub(r"\1:00", s)  # Postgres "+00" -> "+00:00"
        s = _FRACTION_RE.sub(lambda m: "." + (m.group(1) + "000000")[:6], s, count=1)
        try:
            dt = datetime.fromisoformat(s)
        except ValueError:
            return None
    if dt.tzinfo is None:
        return localize(dt, tz or UTC)
    return dt.astimezone(UTC)


def localize(naive: datetime, tz: Any) -> datetime:
    """Attach an IANA zone and convert to UTC.

    ``fold`` picks the first (0) or second (1) occurrence of an ambiguous
    fall-back time; spring-forward gap times resolve with the pre-transition
    offset (i.e. they shift forward), which is zoneinfo's documented behaviour.
    """
    return naive.replace(tzinfo=tz).astimezone(UTC)


def load_zone(name: str) -> Any:
    if name.upper() in ("UTC", "Z", "ETC/UTC"):
        return UTC
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ImporterError(f"Unknown time zone {name!r}. Use an IANA name such as Europe/Madrid.") from exc


def hex_to_rgb(color: str) -> Optional[Tuple[int, int, int]]:
    m = re.fullmatch(r"#?([0-9a-fA-F]{6})", (color or "").strip())
    if not m:
        return None
    v = int(m.group(1), 16)
    return (v >> 16) & 255, (v >> 8) & 255, v & 255


def swatch_for_name(name: str) -> str:
    """Deterministic swatch: the same project name always gets the same colour."""
    digest = hashlib.sha256(name_key(name).encode("utf-8")).digest()
    return SWATCH_HEXES[int.from_bytes(digest[:4], "big") % len(SWATCH_HEXES)]


def _hue_sat(rgb: Tuple[int, int, int]) -> Tuple[float, float, float]:
    h, l, s = colorsys.rgb_to_hls(*(c / 255 for c in rgb))
    return h * 360, s, l


def nearest_swatch(color: str, fallback_name: str = "") -> str:
    """Snap an arbitrary colour to the closest ChronoWeave swatch by hue.

    Greys go to slate; purple-family hues (excluded by DESIGN.md) land on
    their nearest warm/cool neighbour. Unparseable colours fall back to the
    deterministic name swatch.
    """
    rgb = hex_to_rgb(color)
    if rgb is None:
        return swatch_for_name(fallback_name or color or "")
    upper = "#%02X%02X%02X" % rgb
    if upper in SWATCH_HEXES:
        return upper
    hue, sat, _light = _hue_sat(rgb)
    if sat < 0.12:
        return "#405869"
    best, best_d = SWATCH_HEXES[0], 999.0
    for hexv in SWATCH_HEXES:
        if hexv == "#405869":  # slate is reserved for greys
            continue
        sh, _, _ = _hue_sat(hex_to_rgb(hexv))  # type: ignore[arg-type]
        d = min(abs(hue - sh), 360 - abs(hue - sh))
        if d < best_d:
            best, best_d = hexv, d
    return best


def android_color_to_hex(value: Any) -> Optional[str]:
    """Android ARGB int (often negative, signed 32-bit) -> #RRGGBB."""
    try:
        v = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    v &= 0xFFFFFFFF
    if v == 0:
        return None
    return "#%06X" % (v & 0xFFFFFF)


def safe_filename(raw: str) -> str:
    base = re.split(r"[\\/]", raw or "")[-1].strip()
    base = _CONTROL_RE.sub("", base)
    base = re.sub(r'["<>|*?:]', "_", base)
    if not base or set(base) == {"."}:
        base = "attachment"
    while len(base.encode("utf-8")) > MAX_FILENAME_BYTES:
        stem, dot, ext = base.rpartition(".")
        base = (stem[:-1] + dot + ext) if stem and len(ext) < 16 else base[:-1]
    return base


def pick(d: Dict[str, Any], *keys: str, default: Any = None) -> Any:
    for k in keys:
        if k in d and d[k] is not None:
            return d[k]
    return default


def camel_to_snake(name: str) -> str:
    return re.sub(r"(?<=[a-z0-9])([A-Z])", r"_\1", name).lower()


# ---------------------------------------------------------------------------
# Backup builder (shared by every importer)
# ---------------------------------------------------------------------------


class BackupBuilder:
    """Accumulates a normalized, de-duplicated ChronoWeave backup."""

    def __init__(self, importer: str, now: Optional[datetime] = None):
        self.importer = importer
        self.now = (now or datetime.now(UTC)).astimezone(UTC)
        self.files: List[str] = []
        self.clients: Dict[str, Dict[str, Any]] = {}
        self.projects: Dict[str, Dict[str, Any]] = {}
        self.tasks: Dict[str, Dict[str, Any]] = {}
        self.tags: Dict[str, Dict[str, Any]] = {}
        self.quick_activities: Dict[str, Dict[str, Any]] = {}
        self.entries: Dict[str, Dict[str, Any]] = {}
        self.attachments: Dict[str, Dict[str, Any]] = {}
        self.settings: Optional[Dict[str, Any]] = None
        self._client_names: Dict[str, str] = {}
        self._tag_names: Dict[str, str] = {}
        self._project_names: Dict[Tuple[Optional[str], str], str] = {}
        self._task_names: Dict[Tuple[str, str], str] = {}
        self._entry_content: Dict[Tuple[Any, ...], str] = {}
        self.warnings: List[str] = []
        self.rows_read = 0
        self.rows_skipped = 0
        self.duplicates_removed = 0

    # -- diagnostics -------------------------------------------------------
    def warn(self, message: str) -> None:
        self.warnings.append(message)

    def skip(self, where: str, reason: str) -> None:
        self.rows_skipped += 1
        self.warn(f"{where}: skipped - {reason}")

    def _stamp(self, value: Optional[datetime]) -> str:
        return fmt_ts(value or self.now)  # type: ignore[return-value]

    # -- catalog -----------------------------------------------------------
    def client(self, name: Any, *, id: Optional[str] = None, archived: bool = False,
               updated_at: Optional[datetime] = None) -> Optional[str]:
        clean = clean_name(name)
        if not clean:
            return None
        key = name_key(clean)
        if key in self._client_names:
            return self._client_names[key]
        cid = id or stable_id("client", key)
        self.clients[cid] = {
            "id": cid, "name": clean, "archived": bool(archived), "revision": 1,
            "updated_at": self._stamp(updated_at), "deleted_at": None,
        }
        self._client_names[key] = cid
        return cid

    def project(self, name: Any, client_id: Optional[str] = None, *, id: Optional[str] = None,
                color: Optional[str] = None, icon: Optional[str] = None, pinned: bool = False,
                archived: bool = False, updated_at: Optional[datetime] = None,
                keep_color: bool = False) -> Optional[str]:
        clean = clean_name(name)
        if not clean:
            return None
        key = (client_id, name_key(clean))
        if id is None and key in self._project_names:
            return self._project_names[key]
        pid = id or stable_id("project", client_id or "", key[1])
        if pid in self.projects:
            return pid
        if color and keep_color and hex_to_rgb(color):
            final_color = "#%02X%02X%02X" % hex_to_rgb(color)  # type: ignore[misc]
        elif color:
            final_color = nearest_swatch(color, clean)
        else:
            final_color = swatch_for_name(clean)
        icon_clean = clean_name(icon, MAX_ICON_LEN) if icon else None
        self.projects[pid] = {
            "id": pid, "client_id": client_id, "name": clean, "color": final_color,
            "icon": icon_clean if icon_clean and len(icon_clean) <= MAX_ICON_LEN else None,
            "pinned": bool(pinned), "archived": bool(archived), "revision": 1,
            "updated_at": self._stamp(updated_at), "deleted_at": None,
        }
        self._project_names.setdefault(key, pid)
        return pid

    def task(self, project_id: Optional[str], name: Any, *, id: Optional[str] = None,
             completed: bool = False, archived: bool = False,
             updated_at: Optional[datetime] = None) -> Optional[str]:
        clean = clean_name(name)
        if not clean or not project_id:
            return None
        key = (project_id, name_key(clean))
        if id is None and key in self._task_names:
            return self._task_names[key]
        tid = id or stable_id("task", project_id, key[1])
        if tid in self.tasks:
            return tid
        self.tasks[tid] = {
            "id": tid, "project_id": project_id, "name": clean, "completed": bool(completed),
            "archived": bool(archived), "revision": 1,
            "updated_at": self._stamp(updated_at), "deleted_at": None,
        }
        self._task_names.setdefault(key, tid)
        return tid

    def tag(self, name: Any, *, id: Optional[str] = None, archived: bool = False,
            color: Optional[str] = None, updated_at: Optional[datetime] = None) -> Optional[str]:
        clean = clean_name(name)
        if not clean:
            return None
        key = name_key(clean)
        if key in self._tag_names:
            return self._tag_names[key]
        tid = id or stable_id("tag", key)
        self.tags[tid] = {
            "id": tid, "name": clean,
            "color": nearest_swatch(color, clean) if color else None,
            "archived": bool(archived), "revision": 1,
            "updated_at": self._stamp(updated_at), "deleted_at": None,
        }
        self._tag_names[key] = tid
        return tid

    def quick_activity(self, name: Any, *, project_id: Optional[str], color: Optional[str],
                       icon: Optional[str] = None, sort_order: int = 0, pinned_to_wear: bool = True,
                       archived: bool = False, tag_ids: Sequence[str] = ()) -> Optional[str]:
        clean = clean_name(name)
        if not clean:
            return None
        qid = stable_id("quick_activity", name_key(clean), project_id or "")
        if qid in self.quick_activities:
            return qid
        icon_clean = clean_name(icon, MAX_ICON_LEN) if icon else None
        self.quick_activities[qid] = {
            "id": qid, "name": clean, "description": "", "project_id": project_id,
            "task_id": None, "tag_ids": list(dict.fromkeys(tag_ids)),
            "color": color or swatch_for_name(clean), "icon": icon_clean,
            "sort_order": int(sort_order), "pinned_to_wear": bool(pinned_to_wear and not archived),
            "archived": bool(archived), "revision": 1,
            "updated_at": self._stamp(None), "deleted_at": None,
        }
        return qid

    # -- entries -----------------------------------------------------------
    def add_entry(self, *, start: datetime, end: Optional[datetime], where: str,
                  description: Any = "", notes: Any = "", project_id: Optional[str] = None,
                  task_id: Optional[str] = None, tag_ids: Iterable[Optional[str]] = (),
                  quick_activity_id: Optional[str] = None, kind: str = "logged",
                  id: Optional[str] = None, revision: int = 1,
                  deleted_at: Optional[datetime] = None, created_at: Optional[datetime] = None,
                  updated_at: Optional[datetime] = None, dedupe_content: bool = True) -> Optional[str]:
        start = start.astimezone(UTC)
        end = end.astimezone(UTC) if end else None
        if end is not None and end <= start:
            self.skip(where, "end is not after start")
            return None
        if kind not in ("logged", "planned"):
            kind = "logged"
        if kind == "planned" and end is None:
            self.skip(where, "planned time requires an end")
            return None
        if task_id and not project_id:
            task_id = None
        desc = clean_text(description)
        if "\n" in desc:
            desc = _WS_RE.sub(" ", desc)
        if len(desc) > MAX_DESCRIPTION_LEN:
            self.warn(f"{where}: description truncated to {MAX_DESCRIPTION_LEN} characters")
            desc = desc[:MAX_DESCRIPTION_LEN]
        note = clean_text(notes)
        if len(note) > MAX_NOTES_LEN:
            self.warn(f"{where}: notes truncated to {MAX_NOTES_LEN} characters")
            note = note[:MAX_NOTES_LEN]
        tags = [t for t in dict.fromkeys(tag_ids) if t]
        if len(tags) > MAX_TAGS_PER_ENTRY:
            self.warn(f"{where}: kept the first {MAX_TAGS_PER_ENTRY} tags")
            tags = tags[:MAX_TAGS_PER_ENTRY]

        content_key = (fmt_ts(start), fmt_ts(end), project_id, task_id, desc, kind)
        if id is not None and id in self.entries:
            self.duplicates_removed += 1
            self.warn(f"{where}: duplicate entry id {id} ignored")
            return id
        if dedupe_content and content_key in self._entry_content:
            existing = self.entries[self._entry_content[content_key]]
            merged = list(dict.fromkeys(existing["tag_ids"] + tags))[:MAX_TAGS_PER_ENTRY]
            existing["tag_ids"] = merged
            if note and not existing["notes"]:
                existing["notes"] = note
            self.duplicates_removed += 1
            return existing["id"]

        eid = id or stable_id("entry", *(str(p) for p in content_key))
        state = "completed" if end is not None else "running"
        self.entries[eid] = {
            "id": eid,
            "description": desc,
            "notes": note,
            "project_id": project_id,
            "task_id": task_id,
            "tag_ids": tags,
            "quick_activity_id": quick_activity_id,
            "kind": kind,
            "state": state,
            "segments": [{"started_at": fmt_ts(start), "ended_at": fmt_ts(end)}],
            "start_time": fmt_ts(start),
            "end_time": fmt_ts(end),
            "revision": max(1, int(revision or 1)),
            "deleted_at": fmt_ts(deleted_at),
            "created_at": fmt_ts(created_at or end or start),
            "updated_at": fmt_ts(updated_at or created_at or end or start),
            "attachments": [],
            "_start": start,
            "_end": end,
        }
        self._entry_content.setdefault(content_key, eid)
        return eid

    def add_attachment(self, meta: Dict[str, Any], data: bytes, where: str) -> bool:
        entry = self.entries.get(meta["entry_id"])
        if entry is None:
            self.warn(f"{where}: attachment {meta['id']} skipped - its entry was not imported")
            return False
        if not data or len(data) > MAX_ATTACHMENT_BYTES:
            self.warn(f"{where}: attachment {meta['id']} skipped - size must be 1 B..25 MiB")
            return False
        if meta["id"] in self.attachments:
            self.duplicates_removed += 1
            return False
        digest = hashlib.sha256(data).hexdigest()
        if meta.get("sha256") and meta["sha256"].lower() != digest:
            self.warn(f"{where}: attachment {meta['id']} checksum mismatch - using the bytes' real SHA-256")
        if meta.get("size") not in (None, len(data)):
            self.warn(f"{where}: attachment {meta['id']} size mismatch - using the bytes' real size")
        clean_meta = {
            "id": meta["id"], "entry_id": meta["entry_id"], "name": safe_filename(meta.get("name") or ""),
            "mime_type": (meta.get("mime_type") or "application/octet-stream")[:255],
            "size": len(data), "sha256": digest,
            "created_at": fmt_ts(meta.get("created_at") or self.now),
            "deleted_at": fmt_ts(meta.get("deleted_at")),
        }
        self.attachments[meta["id"]] = dict(clean_meta, data_base64=base64.b64encode(data).decode("ascii"))
        if clean_meta["deleted_at"] is None:
            entry["attachments"].append(clean_meta)
        return True

    # -- output ------------------------------------------------------------
    def _enforce_single_running(self) -> None:
        running = [e for e in self.entries.values()
                   if e["state"] == "running" and e["kind"] == "logged" and not e["deleted_at"]]
        if len(running) <= 1:
            return
        running.sort(key=lambda e: e["_start"])
        for extra in running[:-1]:
            self.warn(f"entry {extra['id']}: dropped - only one timer may run; kept the latest")
            del self.entries[extra["id"]]
            self.rows_skipped += 1

    def stats(self) -> Dict[str, Any]:
        self._enforce_single_running()
        live = [e for e in self.entries.values() if not e["deleted_at"]]
        completed = [e for e in live if e["_end"] is not None and e["kind"] == "logged"]
        tracked = sum((e["_end"] - e["_start"]).total_seconds() for e in completed)
        starts = [e["_start"] for e in live]
        ends = [e["_end"] or e["_start"] for e in live]
        return {
            "importer": self.importer,
            "clients": len(self.clients),
            "projects": len(self.projects),
            "tasks": len(self.tasks),
            "tags": len(self.tags),
            "quick_activities": len(self.quick_activities),
            "time_entries": len(self.entries),
            "running_entries": sum(1 for e in live if e["state"] == "running"),
            "planned_entries": sum(1 for e in live if e["kind"] == "planned"),
            "deleted_entries": len(self.entries) - len(live),
            "attachments": len(self.attachments),
            "attachment_bytes": sum(a["size"] for a in self.attachments.values()),
            "rows_read": self.rows_read,
            "rows_skipped": self.rows_skipped,
            "duplicates_removed": self.duplicates_removed,
            "tracked_seconds": int(tracked),
            "tracked_hours": round(tracked / 3600, 2),
            "first_start": fmt_ts(min(starts)) if starts else None,
            "last_end": fmt_ts(max(ends)) if ends else None,
            "warnings": len(self.warnings),
        }

    def build(self) -> Dict[str, Any]:
        self._enforce_single_running()
        entries = sorted(self.entries.values(), key=lambda e: (e["_start"], e["id"]))
        out_entries = [{k: v for k, v in e.items() if not k.startswith("_")} for e in entries]
        for e in out_entries:
            e["attachments"] = sorted(e["attachments"], key=lambda a: (a["created_at"], a["id"]))
        by_name = lambda d: sorted(d.values(), key=lambda x: (name_key(x["name"]), x["id"]))  # noqa: E731
        backup: Dict[str, Any] = {
            "format": BACKUP_FORMAT,
            "version": BACKUP_VERSION,
            "exported_at": fmt_ts(self.now),
            "source": {
                "importer": self.importer,
                "tool": f"{TOOL_NAME}/{TOOL_VERSION}",
                "files": list(self.files),
            },
            "clients": by_name(self.clients),
            "projects": by_name(self.projects),
            "tasks": by_name(self.tasks),
            "tags": by_name(self.tags),
            "quick_activities": sorted(self.quick_activities.values(),
                                       key=lambda q: (q["sort_order"], name_key(q["name"]))),
            "time_entries": out_entries,
            "attachments": sorted(self.attachments.values(), key=lambda a: (a["created_at"], a["id"])),
        }
        if self.settings is not None:
            backup["settings"] = self.settings
        return backup


# ---------------------------------------------------------------------------
# 1. Legacy Local Tracker (Node/React prototype) JSON
# ---------------------------------------------------------------------------

LEGACY_FORMATS = ("local-tracker-backup-v1", "local-tracker-backup-v2")
# Legacy setting names whose snake_case form differs from ChronoWeave's
# `UserSettings` field names.
LEGACY_SETTINGS_RENAMES = {"days": "days_shown", "view": "default_view"}
LEGACY_SETTINGS_KEYS = (
    "workspaceName", "defaultPage", "timeFormat", "dateFormat", "durationFormat",
    "keyboardShortcuts", "plannedProjectColor", "longTimerHours", "timezone",
    "days", "zoom", "view", "weekStart",
)


def import_legacy(data: Dict[str, Any], builder: BackupBuilder, *, source: str = "legacy",
                  keep_colors: bool = False, skip_deleted: bool = False) -> None:
    if not isinstance(data, dict):
        raise ImporterError(f"{source}: expected a JSON object from /api/backup or /api/export")
    fmt = data.get("format")
    if fmt not in LEGACY_FORMATS:
        if not all(isinstance(data.get(k), list) for k in ("projects", "entries")):
            raise ImporterError(
                f"{source}: not a Local Tracker export (format={fmt!r}). "
                "Download it from /api/backup (preferred, includes files) or /api/export.")
        builder.warn(f"{source}: unknown format {fmt!r}; importing as a Local Tracker export")

    client_map: Dict[str, Optional[str]] = {}
    for i, c in enumerate(data.get("clients") or []):
        old = pick(c, "id")
        cid = builder.client(pick(c, "name"), id=old, archived=bool(pick(c, "archived", default=False)),
                             updated_at=parse_iso(pick(c, "updatedAt", "updated_at")))
        if cid is None:
            builder.skip(f"{source}:clients[{i}]", "client has no name")
        elif old and cid != old:
            builder.warn(f"{source}:clients[{i}]: merged duplicate client name {c.get('name')!r}")
        if old:
            client_map[old] = cid

    project_ids = set()
    for i, p in enumerate(data.get("projects") or []):
        old_client = pick(p, "clientId", "client_id")
        client_id = client_map.get(old_client) if old_client else None
        if old_client and client_id is None:
            builder.warn(f"{source}:projects[{i}]: unknown client {old_client}; project kept without client")
        pid = builder.project(pick(p, "name"), client_id, id=pick(p, "id"), color=pick(p, "color"),
                              pinned=bool(pick(p, "pinned", default=False)),
                              archived=bool(pick(p, "archived", default=False)),
                              updated_at=parse_iso(pick(p, "updatedAt", "updated_at")),
                              keep_color=keep_colors)
        if pid is None:
            builder.skip(f"{source}:projects[{i}]", "project has no name")
        else:
            project_ids.add(pid)

    task_projects: Dict[str, str] = {}
    for i, t in enumerate(data.get("tasks") or []):
        project_id = pick(t, "projectId", "project_id")
        if project_id not in project_ids:
            builder.skip(f"{source}:tasks[{i}]", f"unknown project {project_id}")
            continue
        tid = builder.task(project_id, pick(t, "name"), id=pick(t, "id"),
                           completed=bool(pick(t, "completed", default=False)),
                           archived=bool(pick(t, "archived", default=False)),
                           updated_at=parse_iso(pick(t, "updatedAt", "updated_at")))
        if tid is None:
            builder.skip(f"{source}:tasks[{i}]", "task has no name")
        else:
            task_projects[tid] = project_id

    tag_map: Dict[str, Optional[str]] = {}
    for i, t in enumerate(data.get("tags") or []):
        old = pick(t, "id")
        tid = builder.tag(pick(t, "name"), id=old, archived=bool(pick(t, "archived", default=False)),
                          updated_at=parse_iso(pick(t, "updatedAt", "updated_at")))
        if tid is None:
            builder.skip(f"{source}:tags[{i}]", "tag has no name")
        if old:
            tag_map[old] = tid

    entries = data.get("entries", data.get("timeEntries")) or []
    for i, e in enumerate(entries):
        builder.rows_read += 1
        where = f"{source}:entries[{i}]"
        if not isinstance(e, dict):
            builder.skip(where, "entry is not an object")
            continue
        deleted_at = parse_iso(pick(e, "deletedAt", "deleted_at"))
        if skip_deleted and deleted_at:
            continue
        start = parse_iso(pick(e, "startTime", "start_time"))
        if start is None:
            builder.skip(where, "missing or invalid startTime")
            continue
        raw_end = pick(e, "endTime", "end_time")
        end = parse_iso(raw_end)
        if raw_end and end is None:
            builder.skip(where, f"invalid endTime {raw_end!r}")
            continue
        project_id = pick(e, "projectId", "project_id")
        if project_id and project_id not in project_ids:
            builder.warn(f"{where}: unknown project {project_id}; entry kept without project")
            project_id = None
        task_id = pick(e, "taskId", "task_id")
        if task_id and task_projects.get(task_id) != project_id:
            builder.warn(f"{where}: task {task_id} does not belong to the entry's project; task dropped")
            task_id = None
        tag_ids = [tag_map.get(t, None) for t in (pick(e, "tagIds", "tag_ids", default=[]) or [])]
        builder.add_entry(
            id=pick(e, "id"), start=start, end=end, where=where,
            description=pick(e, "description", default=""), notes=pick(e, "notes", default=""),
            project_id=project_id, task_id=task_id, tag_ids=tag_ids,
            kind=pick(e, "kind", default="logged"), revision=pick(e, "revision", default=1),
            deleted_at=deleted_at,
            created_at=parse_iso(pick(e, "createdAt", "created_at")),
            updated_at=parse_iso(pick(e, "updatedAt", "updated_at")),
            dedupe_content=False,
        )
        # Billing ("billable") is intentionally dropped: ChronoWeave has no money fields.

    # Attachments: v2 ships bytes at top level; v1 only has metadata on entries.
    seen_meta = 0
    for e in entries:
        if isinstance(e, dict):
            seen_meta += len(e.get("attachments") or [])
    files = data.get("attachments") or []
    if not files and seen_meta:
        builder.warn(f"{source}: {seen_meta} attachment(s) listed without file bytes "
                     "(v1 /api/export). Re-export from /api/backup to migrate files.")
    for i, a in enumerate(files):
        where = f"{source}:attachments[{i}]"
        raw = pick(a, "dataBase64", "data_base64")
        if not raw:
            builder.warn(f"{where}: no dataBase64; attachment skipped")
            continue
        try:
            blob = base64.b64decode(raw, validate=True)
        except (binascii.Error, ValueError):
            builder.warn(f"{where}: invalid base64; attachment skipped")
            continue
        meta = {
            "id": pick(a, "id") or stable_id("attachment", hashlib.sha256(blob).hexdigest()),
            "entry_id": pick(a, "entryId", "entry_id"),
            "name": pick(a, "name", default="attachment"),
            "mime_type": pick(a, "mimeType", "mime_type"),
            "size": pick(a, "size"),
            "sha256": pick(a, "sha256"),
            "created_at": parse_iso(pick(a, "createdAt", "created_at")),
            "deleted_at": parse_iso(pick(a, "deletedAt", "deleted_at")),
        }
        if skip_deleted and meta["deleted_at"]:
            continue
        builder.add_attachment(meta, blob, where)

    raw_settings = data.get("settings")
    if isinstance(raw_settings, dict):
        builder.settings = {}
        for k in LEGACY_SETTINGS_KEYS:
            if k in raw_settings:
                key = camel_to_snake(k)
                builder.settings[LEGACY_SETTINGS_RENAMES.get(key, key)] = raw_settings[k]


# ---------------------------------------------------------------------------
# 2 + 4. CSV importers (Toggl Track, solidtime, Kimai, custom mapping)
# ---------------------------------------------------------------------------

CSV_FIELDS = ("description", "notes", "client", "project", "task", "tags",
              "date", "start", "end_date", "end", "duration")

CSV_PRESETS: Dict[str, Dict[str, Tuple[str, ...]]] = {
    # Toggl Track "Detailed" export:
    # User,Email,Client,Project,Task,Description,Billable,Start date,Start time,
    # End date,End time,Duration,Tags[,Amount (...)]
    "toggl": {
        "description": ("description",),
        "client": ("client",),
        "project": ("project",),
        "task": ("task",),
        "tags": ("tags",),
        "date": ("start date",),
        "start": ("start time",),
        "end_date": ("end date",),
        "end": ("end time",),
        "duration": ("duration",),
    },
    # solidtime time-entry export: Description,Task,Project,Client,Tags,Billable,Start,End,Duration,...
    "solidtime": {
        "description": ("description",),
        "client": ("client",),
        "project": ("project",),
        "task": ("task",),
        "tags": ("tags",),
        "start": ("start", "start time", "start_time", "started at"),
        "end": ("end", "end time", "end_time", "ended at"),
        "duration": ("duration (decimal)", "duration"),
    },
    # Kimai timesheet export: Date,From,To,Duration,...,Customer,Project,Activity,Description,...,Tags
    "kimai": {
        "description": ("description",),
        "client": ("customer",),
        "project": ("project",),
        "task": ("activity",),
        "tags": ("tags",),
        "date": ("date",),
        "start": ("from", "begin", "start"),
        "end": ("to", "end"),
        "duration": ("duration",),
    },
    "custom": {},
}

TOGGL_REQUIRED = ("start date", "start time")

_TIME_FORMATS = ("%H:%M:%S", "%H:%M", "%H:%M:%S.%f", "%I:%M:%S %p", "%I:%M %p", "%I:%M:%S%p", "%I:%M%p")
Moment = Union[datetime, time]


def parse_date(raw: str, date_format: Optional[str] = None, day_first: bool = False) -> date:
    s = (raw or "").strip()
    if not s:
        raise RowError("missing date")
    if date_format:
        try:
            return datetime.strptime(s, date_format).date()
        except ValueError as exc:
            raise RowError(f"date {s!r} does not match {date_format!r}") from exc
    m = re.fullmatch(r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})", s)
    if m:
        y, mo, d = map(int, m.groups())
    else:
        m = re.fullmatch(r"(\d{1,2})([./-])(\d{1,2})\2(\d{2}|\d{4})", s)
        if not m:
            raise RowError(f"unrecognised date {s!r}")
        a, sep, b, y = int(m.group(1)), m.group(2), int(m.group(3)), int(m.group(4))
        if y < 100:
            y += 2000
        if sep == "." or a > 12:
            d, mo = a, b
        elif b > 12:
            mo, d = a, b
        else:
            d, mo = (a, b) if day_first else (b, a)
    try:
        return date(y, mo, d)
    except ValueError as exc:
        raise RowError(f"invalid date {s!r}") from exc


def parse_clock(raw: str) -> time:
    s = re.sub(r"\s+", " ", (raw or "").strip()).upper()
    for fmt in _TIME_FORMATS:
        try:
            return datetime.strptime(s, fmt).time()
        except ValueError:
            continue
    raise RowError(f"unrecognised time {raw!r}")


def parse_moment(raw: str, date_format: Optional[str], day_first: bool) -> Optional[Moment]:
    """A full timestamp (aware or naive datetime) or a time-of-day."""
    s = (raw or "").strip()
    if not s:
        return None
    if re.match(r"^\d{4}-\d{2}-\d{2}[T ]\d", s):
        iso = s.replace("Z", "+00:00").replace("z", "+00:00")
        iso = _OFFSET_HH_RE.sub(r"\1:00", iso)
        iso = _FRACTION_RE.sub(lambda m: "." + (m.group(1) + "000000")[:6], iso, count=1)
        try:
            return datetime.fromisoformat(iso)
        except ValueError:
            pass
    parts = s.split(" ", 1) if " " in s else s.split("T", 1) if "T" in s else [s]
    if len(parts) == 2 and re.search(r"[-/.]", parts[0]):
        return datetime.combine(parse_date(parts[0], date_format, day_first), parse_clock(parts[1]))
    if re.search(r"\d[-/.]\d", s) and ":" not in s:
        raise RowError(f"{s!r} has a date but no time of day")
    return parse_clock(s)


def parse_duration(raw: str) -> Optional[timedelta]:
    s = (raw or "").strip()
    if not s:
        return None
    m = re.fullmatch(r"(-?)(\d+):(\d{1,2})(?::(\d{1,2}))?", s)
    if m:
        if m.group(1):
            raise RowError(f"negative duration {s!r}")
        h, mi, se = int(m.group(2)), int(m.group(3)), int(m.group(4) or 0)
        return timedelta(hours=h, minutes=mi, seconds=se)
    m = re.fullmatch(r"(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?\s*(?:(\d+)\s*s)?", s, re.I)
    if m and any(m.groups()):
        return timedelta(hours=int(m.group(1) or 0), minutes=int(m.group(2) or 0), seconds=int(m.group(3) or 0))
    try:
        hours = float(s.replace(",", "."))
    except ValueError:
        raise RowError(f"unrecognised duration {s!r}") from None
    if hours < 0:
        raise RowError(f"negative duration {s!r}")
    return timedelta(seconds=round(hours * 3600))


def resolve_end(start_utc: datetime, naive_end: datetime, tz: Any,
                duration: Optional[timedelta], explicit_date: bool) -> datetime:
    """Pick the end instant, handling midnight crossings and DST folds.

    Without an explicit end date, an end clock earlier than the start means the
    entry crossed midnight. An exported duration, when present, breaks ties
    (e.g. a 01:30 -> 01:15 entry across a fall-back transition).
    """
    candidates = []
    days = (0,) if explicit_date else (0, 1)
    for extra in days:
        for fold in (0, 1):
            candidates.append(localize((naive_end + timedelta(days=extra)).replace(fold=fold), tz))
    valid = sorted({c for c in candidates if c > start_utc})
    if not valid:
        return candidates[0]
    if duration is not None:
        best = min(valid, key=lambda c: (abs((c - start_utc) - duration), c))
        if abs((best - start_utc) - duration) <= timedelta(minutes=15):
            return best  # only trust the duration column when it actually agrees
    return valid[0]


def _header_index(headers: Sequence[str]) -> Dict[str, str]:
    return {re.sub(r"\s+", " ", (h or "").strip().lstrip("﻿")).casefold(): h for h in headers if h}


def resolve_columns(headers: Sequence[str], preset: str, overrides: Dict[str, str]) -> Dict[str, Optional[str]]:
    if preset not in CSV_PRESETS:
        raise ImporterError(f"Unknown preset {preset!r}. Choose one of: {', '.join(CSV_PRESETS)}")
    index = _header_index(headers)
    mapping: Dict[str, Optional[str]] = {}
    for field in CSV_FIELDS:
        mapping[field] = None
        if field in overrides:
            wanted = overrides[field].strip().casefold()
            if wanted not in index:
                raise ImporterError(f"--map {field}={overrides[field]!r}: no such column. Columns: {', '.join(headers)}")
            mapping[field] = index[wanted]
            continue
        for candidate in CSV_PRESETS[preset].get(field, ()):
            if candidate in index:
                mapping[field] = index[candidate]
                break
    if not mapping["start"]:
        raise ImporterError(
            f"Could not find a start column for preset {preset!r}. Columns: {', '.join(headers)}. "
            "Use --map start=<column> (and date=/end=/duration= as needed).")
    if not (mapping["end"] or mapping["duration"]):
        raise ImporterError("Need an end or duration column; use --map end=<column> or --map duration=<column>.")
    return mapping


def read_text(path: Path) -> str:
    raw = path.read_bytes()
    for enc in ("utf-8-sig", "cp1252", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")  # pragma: no cover


def sniff_dialect(text: str) -> Any:
    """Pick the delimiter from the header line; keep Excel quoting rules ("" escapes)."""
    first = text.lstrip("\ufeff").splitlines()[0] if text.strip() else ""
    counts = {d: first.count(d) for d in (",", ";", "\t")}
    delimiter = max(counts, key=lambda d: counts[d]) if any(counts.values()) else ","

    class Dialect(csv.excel):
        pass

    Dialect.delimiter = delimiter
    return Dialect


def split_tags(raw: str) -> List[str]:
    return [t for t in (clean_name(p) for p in re.split(r"[,;|]", raw or "")) if t]


def import_csv(text: str, builder: BackupBuilder, *, source: str, preset: str, tz: Any,
               overrides: Optional[Dict[str, str]] = None, date_format: Optional[str] = None,
               day_first: bool = False, strict: bool = False, require: Sequence[str] = ()) -> None:
    reader = csv.DictReader(io.StringIO(text, newline=""), dialect=sniff_dialect(text))
    headers = reader.fieldnames or []
    if not headers:
        raise ImporterError(f"{source}: empty CSV (no header row)")
    present = _header_index(headers)
    missing = [r for r in require if r not in present]
    if missing:
        raise ImporterError(f"{source}: missing required column(s) {', '.join(missing)}. "
                            f"Is this a Toggl Track Detailed CSV export? Columns: {', '.join(headers)}")
    cols = resolve_columns(headers, preset, overrides or {})

    def val(row: Dict[str, Any], field: str) -> str:
        col = cols.get(field)
        v = row.get(col) if col else None
        return v.strip() if isinstance(v, str) else ""

    for row in reader:
        where = f"{source}:{reader.line_num}"
        if not any((v or "").strip() for k, v in row.items() if isinstance(v, str)):
            continue  # blank line
        builder.rows_read += 1
        try:
            if None in row:
                raise RowError("more fields than the header")
            start, end = _row_times(row, val, tz, date_format, day_first)
        except RowError as exc:
            if strict:
                raise ImporterError(f"{where}: {exc}") from exc
            builder.skip(where, str(exc))
            continue
        client_id = builder.client(val(row, "client"))
        project_id = builder.project(val(row, "project"), client_id)
        description = val(row, "description")
        task_name = val(row, "task")
        task_id = builder.task(project_id, task_name) if task_name else None
        if task_name and not project_id:
            builder.warn(f"{where}: task {task_name!r} has no project; kept as the description")
            description = description or task_name
        tag_ids = [builder.tag(t) for t in split_tags(val(row, "tags"))]
        builder.add_entry(start=start, end=end, where=where, description=description,
                          notes=val(row, "notes"), project_id=project_id, task_id=task_id, tag_ids=tag_ids)


def _row_times(row: Dict[str, Any], val: Callable[[Dict[str, Any], str], str], tz: Any,
               date_format: Optional[str], day_first: bool) -> Tuple[datetime, datetime]:
    start_m = parse_moment(val(row, "start"), date_format, day_first)
    if start_m is None:
        raise RowError("missing start")
    start_date: Optional[date] = None
    if isinstance(start_m, time):
        start_date = parse_date(val(row, "date"), date_format, day_first)
        start_naive = datetime.combine(start_date, start_m)
        start_utc = localize(start_naive, tz)
    elif start_m.tzinfo is None:
        start_date = start_m.date()
        start_utc = localize(start_m, tz)
    else:
        start_utc = start_m.astimezone(UTC)
        start_date = start_utc.astimezone(tz).date()

    end_raw = val(row, "end")
    try:
        duration = parse_duration(val(row, "duration"))
    except RowError:
        if not end_raw:
            raise
        duration = None  # the end column is authoritative; ignore an odd duration
    if end_raw:
        end_m = parse_moment(end_raw, date_format, day_first)
        if isinstance(end_m, time):
            end_date_raw = val(row, "end_date")
            explicit = bool(end_date_raw)
            end_day = parse_date(end_date_raw, date_format, day_first) if explicit else start_date
            end_utc = resolve_end(start_utc, datetime.combine(end_day, end_m), tz, duration, explicit)  # type: ignore[arg-type]
        elif end_m is not None and end_m.tzinfo is None:
            end_utc = resolve_end(start_utc, end_m, tz, duration, True)
        else:
            end_utc = end_m.astimezone(UTC)  # type: ignore[union-attr]
    elif duration is not None:
        end_utc = start_utc + duration
    else:
        raise RowError("missing end and duration")
    if end_utc <= start_utc:
        raise RowError("end is not after start")
    return start_utc, end_utc


# ---------------------------------------------------------------------------
# 3. Simple Time Tracker (Razeeman, Android / Wear OS) .backup
# ---------------------------------------------------------------------------
# Tab-separated lines, first field is the row kind (unknown kinds are ignored):
#   recordType        id  name  icon  colorId  hidden(0/1)  goalTime  colorInt  ...
#   record            id  typeId  timeStarted(ms)  timeEnded(ms)  comment  ...
#   category          id  name  colorId  colorInt  ...
#   recordTypeCategory  recordTypeId  categoryId
#   recordTag         id  typeId  name  colorId  archived(0/1)  colorInt  ...
#   recordToRecordTag recordId  recordTagId


def _ms(raw: str) -> datetime:
    try:
        return EPOCH + timedelta(milliseconds=int(raw.strip()))
    except (ValueError, OverflowError, AttributeError) as exc:
        raise RowError(f"invalid epoch milliseconds {raw!r}") from exc


def import_simple_time_tracker(text: str, builder: BackupBuilder, *, source: str, strict: bool = False) -> None:
    rows: Dict[str, List[Tuple[int, List[str]]]] = {}
    for n, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        cols = line.rstrip("\r\n").split("\t")
        rows.setdefault(cols[0].strip(), []).append((n, cols))
    if "recordType" not in rows and "record" not in rows:
        raise ImporterError(f"{source}: not a Simple Time Tracker backup (no recordType/record rows)")

    def field(cols: List[str], i: int, default: str = "") -> str:
        return cols[i] if len(cols) > i else default

    def bad(n: int, reason: str) -> None:
        if strict:
            raise ImporterError(f"{source}:{n}: {reason}")
        builder.skip(f"{source}:{n}", reason)

    categories: Dict[str, str] = {}
    for n, cols in rows.get("category", []):
        name = clean_name(field(cols, 2))
        if not name:
            bad(n, "category without name")
            continue
        categories[field(cols, 1).strip()] = name
    type_category: Dict[str, str] = {}
    for _n, cols in rows.get("recordTypeCategory", []):
        type_category.setdefault(field(cols, 1).strip(), field(cols, 2).strip())

    types: Dict[str, Tuple[Optional[str], Optional[str]]] = {}
    for order, (n, cols) in enumerate(rows.get("recordType", [])):
        tid, name = field(cols, 1).strip(), field(cols, 2)
        if not tid or not clean_name(name):
            bad(n, "activity type without id or name")
            continue
        hidden = field(cols, 5).strip() == "1"
        cat_name = categories.get(type_category.get(tid, ""))
        client_id = builder.client(cat_name) if cat_name else None
        android_hex = android_color_to_hex(field(cols, 7))
        icon = field(cols, 3).strip() or None
        project_id = builder.project(name, client_id, color=android_hex, icon=icon, archived=hidden)
        color = builder.projects[project_id]["color"] if project_id else None
        qa_id = builder.quick_activity(name, project_id=project_id, color=color, icon=icon,
                                       sort_order=order, pinned_to_wear=not hidden, archived=hidden)
        types[tid] = (project_id, qa_id)

    tags: Dict[str, Optional[str]] = {}
    for n, cols in rows.get("recordTag", []):
        name = field(cols, 3)
        if not clean_name(name):
            bad(n, "tag without name")
            continue
        tags[field(cols, 1).strip()] = builder.tag(
            name, archived=field(cols, 5).strip() == "1", color=android_color_to_hex(field(cols, 6)))
    record_tags: Dict[str, List[Optional[str]]] = {}
    for _n, cols in rows.get("recordToRecordTag", []):
        record_tags.setdefault(field(cols, 1).strip(), []).append(tags.get(field(cols, 2).strip()))

    for n, cols in rows.get("record", []):
        builder.rows_read += 1
        where = f"{source}:{n}"
        try:
            start, end = _ms(field(cols, 3)), _ms(field(cols, 4))
        except RowError as exc:
            bad(n, str(exc))
            continue
        if end <= start:
            bad(n, "end is not after start")
            continue
        type_id = field(cols, 2).strip()
        project_id, qa_id = types.get(type_id, (None, None))
        if type_id not in types:
            builder.warn(f"{where}: unknown activity type {type_id}; entry kept without project")
        builder.add_entry(start=start, end=end, where=where, notes=field(cols, 5),
                          project_id=project_id, quick_activity_id=qa_id,
                          tag_ids=record_tags.get(field(cols, 1).strip(), []))


# ---------------------------------------------------------------------------
# Upload
# ---------------------------------------------------------------------------


def restore_url(base: str) -> str:
    parsed = urllib.parse.urlparse(base.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ImporterError(f"--push-url must be an http(s) URL, got {base!r}")
    path = parsed.path.rstrip("/")
    if not path.endswith(RESTORE_PATH):
        path += RESTORE_PATH
    return urllib.parse.urlunparse(parsed._replace(path=path, query="", fragment=""))


def push_backup(backup: Dict[str, Any], base_url: str, token: str, timeout: float = 120) -> Tuple[int, str]:
    if not token:
        raise ImporterError("--push-url needs --token (or CHRONOWEAVE_TOKEN) with a ChronoWeave JWT")
    url = restore_url(base_url)
    body = json.dumps(backup, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=body, method="POST", headers={
        "Content-Type": "application/json; charset=utf-8",
        "Accept": "application/json",
        "Authorization": f"Bearer {token}",
        "User-Agent": f"{TOOL_NAME}/{TOOL_VERSION}",
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 - user-supplied server
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        try:
            detail = exc.read().decode("utf-8", errors="replace")[:2000]
        finally:
            exc.close()
        raise ImporterError(f"Restore rejected by {url}: HTTP {exc.code} {exc.reason}\n{detail}".rstrip()) from exc
    except (urllib.error.URLError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise ImporterError(f"Could not reach {url}: {reason}") from exc


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

SOURCES = ("legacy-tracker", "toggl-csv", "simple-time-tracker", "generic-csv")


def run_import(source: str, paths: Sequence[Union[str, Path]], *, tz: str = "UTC", preset: str = "custom",
               overrides: Optional[Dict[str, str]] = None, date_format: Optional[str] = None,
               day_first: bool = False, strict: bool = False, keep_colors: bool = False,
               skip_deleted: bool = False, now: Optional[datetime] = None) -> BackupBuilder:
    if source not in SOURCES:
        raise ImporterError(f"Unknown source {source!r}")
    zone = load_zone(tz)
    builder = BackupBuilder(source, now=now)
    for raw_path in paths:
        path = Path(raw_path)
        if not path.is_file():
            raise ImporterError(f"{path}: file not found")
        builder.files.append(path.name)
        label = path.name
        if source == "legacy-tracker":
            try:
                data = json.loads(read_text(path))
            except json.JSONDecodeError as exc:
                raise ImporterError(f"{label}: invalid JSON ({exc})") from exc
            import_legacy(data, builder, source=label, keep_colors=keep_colors, skip_deleted=skip_deleted)
        elif source == "simple-time-tracker":
            import_simple_time_tracker(read_text(path), builder, source=label, strict=strict)
        elif source == "toggl-csv":
            import_csv(read_text(path), builder, source=label, preset="toggl", tz=zone, overrides=overrides,
                       date_format=date_format, day_first=day_first, strict=strict, require=TOGGL_REQUIRED)
        else:
            import_csv(read_text(path), builder, source=label, preset=preset, tz=zone, overrides=overrides,
                       date_format=date_format, day_first=day_first, strict=strict)
    return builder


def format_summary(stats: Dict[str, Any], warnings: Sequence[str], dry_run: bool, max_warnings: int = 20) -> str:
    lines = [f"ChronoWeave import summary ({stats['importer']}){' - DRY RUN, nothing written' if dry_run else ''}"]
    for key in ("clients", "projects", "tasks", "tags", "quick_activities", "time_entries",
                "running_entries", "planned_entries", "deleted_entries", "attachments"):
        lines.append(f"  {key.replace('_', ' '):<18} {stats[key]}")
    if stats["attachment_bytes"]:
        lines.append(f"  {'attachment bytes':<18} {stats['attachment_bytes']}")
    lines.append(f"  {'rows read':<18} {stats['rows_read']}")
    lines.append(f"  {'rows skipped':<18} {stats['rows_skipped']}")
    lines.append(f"  {'duplicates merged':<18} {stats['duplicates_removed']}")
    lines.append(f"  {'tracked hours':<18} {stats['tracked_hours']}")
    if stats["first_start"]:
        lines.append(f"  {'range (UTC)':<18} {stats['first_start']} -> {stats['last_end']}")
    if warnings:
        lines.append(f"  warnings ({len(warnings)}):")
        lines.extend(f"    - {w}" for w in warnings[:max_warnings])
        if len(warnings) > max_warnings:
            lines.append(f"    ... {len(warnings) - max_warnings} more (use --verbose to list all)")
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="chronoweave_import.py",
        description="Convert time-tracking exports into a ChronoWeave backup (chronoweave-backup-v1).",
        epilog="Examples:\n"
               "  %(prog)s --from legacy-tracker backup.json -o chronoweave.json\n"
               "  %(prog)s --from toggl-csv --tz Europe/Madrid 2024-*.csv --dry-run\n"
               "  %(prog)s --from simple-time-tracker stt.backup --push-url http://10.0.0.88:4311 --token $JWT\n"
               "  %(prog)s --from generic-csv --preset kimai --day-first kimai.csv -o out.json",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p.add_argument("inputs", nargs="+", metavar="FILE", help="export file(s); several files are merged and de-duplicated")
    p.add_argument("--from", dest="source", required=True, choices=SOURCES, help="source format")
    p.add_argument("--preset", default=None, choices=tuple(CSV_PRESETS), help="column preset for generic-csv")
    p.add_argument("--map", action="append", default=[], metavar="FIELD=COLUMN",
                   help=f"map a CSV column to a field ({', '.join(CSV_FIELDS)}); repeatable")
    p.add_argument("--tz", default="UTC", help="IANA zone for CSV times without an offset (default: UTC)")
    p.add_argument("--date-format", default=None, help="strptime format for CSV dates, e.g. %%d/%%m/%%Y")
    p.add_argument("--day-first", action="store_true", help="read ambiguous dates like 03/04/2024 as 3 April")
    p.add_argument("--keep-colors", action="store_true",
                   help="legacy-tracker: keep original project hex colours instead of snapping to swatches")
    p.add_argument("--skip-deleted", action="store_true", help="legacy-tracker: leave trashed entries/files out")
    p.add_argument("--strict", action="store_true", help="fail on the first malformed row instead of skipping it")
    p.add_argument("-o", "--output", default=None, help="write backup JSON here ('-' for stdout)")
    p.add_argument("--indent", type=int, default=2, help="JSON indent (0 for compact)")
    p.add_argument("--dry-run", action="store_true", help="parse and print summary stats only")
    p.add_argument("--push-url", default=None, help="ChronoWeave server base URL, e.g. http://10.0.0.88:4311")
    p.add_argument("--token", default=None, help="JWT for --push-url (or set CHRONOWEAVE_TOKEN)")
    p.add_argument("--timeout", type=float, default=120, help="upload timeout in seconds")
    p.add_argument("--verbose", action="store_true", help="list every warning")
    p.add_argument("--version", action="version", version=f"%(prog)s {TOOL_VERSION} ({BACKUP_FORMAT})")
    return p


def parse_maps(items: Sequence[str]) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for item in items:
        field, sep, column = item.partition("=")
        field = field.strip().lower().replace("-", "_")
        if not sep or not column.strip():
            raise ImporterError(f"--map expects FIELD=COLUMN, got {item!r}")
        if field not in CSV_FIELDS:
            raise ImporterError(f"--map: unknown field {field!r}; choose from {', '.join(CSV_FIELDS)}")
        out[field] = column.strip()
    return out


def main(argv: Optional[Sequence[str]] = None, stdout: Any = None, stderr: Any = None) -> int:
    stdout = stdout or sys.stdout
    stderr = stderr or sys.stderr
    args = build_parser().parse_args(argv)
    try:
        if args.preset and args.source != "generic-csv":
            raise ImporterError("--preset only applies to --from generic-csv")
        overrides = parse_maps(args.map)
        if args.source == "generic-csv" and not args.preset and not overrides:
            raise ImporterError("generic-csv needs --preset solidtime|kimai|toggl or --map FIELD=COLUMN mappings")
        token = args.token or os.environ.get("CHRONOWEAVE_TOKEN", "")
        if args.push_url:
            restore_url(args.push_url)  # validate before parsing large files
            if not token and not args.dry_run:
                raise ImporterError("--push-url needs --token (or CHRONOWEAVE_TOKEN)")
        builder = run_import(args.source, args.inputs, tz=args.tz, preset=args.preset or "custom",
                             overrides=overrides, date_format=args.date_format, day_first=args.day_first,
                             strict=args.strict, keep_colors=args.keep_colors, skip_deleted=args.skip_deleted)
        backup = builder.build()
        stats = builder.stats()
        warnings = builder.warnings
        print(format_summary(stats, warnings, args.dry_run, len(warnings) if args.verbose else 20), file=stderr)
        if not stats["time_entries"] and not stats["projects"]:
            raise ImporterError("Nothing to import: no valid entries or projects were found")
        if args.dry_run:
            return 0
        text = json.dumps(backup, ensure_ascii=False, indent=args.indent or None)
        if args.output and args.output != "-":
            Path(args.output).write_text(text + "\n", encoding="utf-8")
            print(f"Wrote {args.output}", file=stderr)
        elif not args.push_url or args.output == "-":
            stdout.write(text + "\n")
        if args.push_url:
            status, body = push_backup(backup, args.push_url, token, timeout=args.timeout)
            print(f"Uploaded to {restore_url(args.push_url)}: HTTP {status}", file=stderr)
            if body.strip():
                print(body.strip()[:2000], file=stderr)
        return 0
    except ImporterError as exc:
        print(f"error: {exc}", file=stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
