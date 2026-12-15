"""Unit tests for chronoweave_import (stdlib unittest, no network beyond localhost)."""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import tempfile
import threading
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import chronoweave_import as cw

NOW = datetime(2026, 12, 15, 12, 0, tzinfo=timezone.utc)
SWATCHES = set(cw.SWATCH_HEXES)


def u(n: int) -> str:
    return str(uuid.UUID(int=n))


class TempDirCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def write(self, name: str, content, encoding: str = "utf-8") -> Path:
        path = self.dir / name
        if isinstance(content, bytes):
            path.write_bytes(content)
        else:
            path.write_text(content, encoding=encoding, newline="")
        return path

    def run_import(self, source, paths, **kw):
        builder = cw.run_import(source, [str(p) for p in paths], now=NOW, **kw)
        return builder.build(), builder


def is_violet(hex_color: str) -> bool:
    import colorsys

    r, g, b = (int(hex_color[i:i + 2], 16) / 255 for i in (1, 3, 5))
    h, _l, s = colorsys.rgb_to_hls(r, g, b)
    return s > 0.12 and 255 <= h * 360 <= 330


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


class HelperTests(unittest.TestCase):
    def test_fmt_ts_is_utc_z_with_optional_millis(self):
        self.assertEqual(cw.fmt_ts(datetime(2024, 1, 1, 9, tzinfo=timezone.utc)), "2024-01-01T09:00:00Z")
        tz = timezone(timedelta(hours=-4))
        self.assertEqual(cw.fmt_ts(datetime(2024, 1, 1, 9, 0, 0, 123456, tzinfo=tz)), "2024-01-01T13:00:00.123Z")

    def test_parse_iso_handles_postgres_and_z_forms(self):
        a = cw.parse_iso("2024-10-13 14:22:01.123456+00")
        b = cw.parse_iso("2024-10-13T14:22:01.123456Z")
        self.assertEqual(a, b)
        self.assertEqual(cw.parse_iso("2024-10-13T10:00:00-04:00"), datetime(2024, 10, 13, 14, tzinfo=timezone.utc))
        self.assertIsNone(cw.parse_iso("not a date"))
        self.assertIsNone(cw.parse_iso(""))

    def test_swatch_for_name_is_deterministic_and_case_insensitive(self):
        self.assertEqual(cw.swatch_for_name("Website"), cw.swatch_for_name("  website "[2:9]))
        self.assertEqual(cw.swatch_for_name("Website"), cw.swatch_for_name("WEBSITE"))
        colours = {cw.swatch_for_name(f"project {i}") for i in range(200)}
        self.assertEqual(colours, SWATCHES, "200 names should spread across all 8 swatches")

    def test_nearest_swatch_never_returns_violet(self):
        for src in ("#C482BD", "#8A2BE2", "#9400D3", "#FF00FF", "#6A5ACD", "#00FF00", "#123456", "#777777"):
            out = cw.nearest_swatch(src)
            self.assertIn(out, SWATCHES)
            self.assertFalse(is_violet(out))
        self.assertEqual(cw.nearest_swatch("#777777"), "#405869")  # greys -> slate
        self.assertEqual(cw.nearest_swatch("#315f4b"), "#315F4B")  # exact swatch kept
        self.assertIn(cw.nearest_swatch("garbage", "Name"), SWATCHES)

    def test_android_color_int(self):
        self.assertEqual(cw.android_color_to_hex("-16738680"), "#009688")  # 0xFF009688
        self.assertEqual(cw.android_color_to_hex(str(0xFFE91E63)), "#E91E63")
        self.assertIsNone(cw.android_color_to_hex("x"))

    def test_clean_name_and_filename(self):
        self.assertEqual(cw.clean_name("  a\tb\x00c  "), "a b c")
        self.assertIsNone(cw.clean_name("   "))
        self.assertEqual(len(cw.clean_name("x" * 500)), cw.MAX_NAME_LEN)
        self.assertEqual(cw.safe_filename("C:\\fakepath\\re:port?.pdf"), "re_port_.pdf")
        self.assertEqual(cw.safe_filename(".."), "attachment")

    def test_parse_date_variants(self):
        d = cw.parse_date
        self.assertEqual(d("2024-03-04"), datetime(2024, 3, 4).date())
        self.assertEqual(d("03/04/2024"), datetime(2024, 3, 4).date())
        self.assertEqual(d("03/04/2024", day_first=True), datetime(2024, 4, 3).date())
        self.assertEqual(d("25/04/2024"), datetime(2024, 4, 25).date())
        self.assertEqual(d("04.03.2024"), datetime(2024, 3, 4).date())
        self.assertEqual(d("2024|03|04", "%Y|%m|%d"), datetime(2024, 3, 4).date())
        for bad in ("", "2024-13-40", "yesterday"):
            with self.assertRaises(cw.RowError):
                d(bad)

    def test_parse_duration_variants(self):
        p = cw.parse_duration
        self.assertEqual(p("01:30:00"), timedelta(minutes=90))
        self.assertEqual(p("25:00:00"), timedelta(hours=25))
        self.assertEqual(p("1:30"), timedelta(minutes=90))
        self.assertEqual(p("1.5"), timedelta(minutes=90))
        self.assertEqual(p("1,25"), timedelta(minutes=75))
        self.assertEqual(p("2h 15m"), timedelta(minutes=135))
        self.assertIsNone(p(""))
        with self.assertRaises(cw.RowError):
            p("soon")

    def test_restore_url(self):
        self.assertEqual(cw.restore_url("http://10.0.0.88:4311"), "http://10.0.0.88:4311/api/v1/backup/restore")
        self.assertEqual(cw.restore_url("http://h:1/"), "http://h:1/api/v1/backup/restore")
        self.assertEqual(cw.restore_url("https://h/api/v1/backup/restore"), "https://h/api/v1/backup/restore")
        with self.assertRaises(cw.ImporterError):
            cw.restore_url("ftp://h")


# ---------------------------------------------------------------------------
# 1. Legacy Local Tracker
# ---------------------------------------------------------------------------

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24


def legacy_backup(**over):
    data = {
        "format": "local-tracker-backup-v2",
        "exportedAt": "2026-10-13T10:00:00.000Z",
        "clients": [
            {"id": u(1), "name": "Acme", "archived": False,
             "createdAt": "2024-10-13 14:22:01.123456+00", "updatedAt": "2024-10-13 14:22:01.123456+00"},
            {"id": u(2), "name": "acme ", "archived": False},  # duplicate name, different case
        ],
        "projects": [
            {"id": u(10), "clientId": u(1), "name": "Website", "color": "#C482BD", "pinned": True,
             "archived": False, "billable": True, "updatedAt": "2024-10-13 14:22:01+00"},
            {"id": u(11), "clientId": u(2), "name": "Internal", "color": "#315F4B", "pinned": False,
             "archived": True, "billable": False},
        ],
        "tasks": [
            {"id": u(20), "projectId": u(10), "name": "Design", "completed": False, "archived": False},
            {"id": u(21), "projectId": u(99), "name": "Orphan", "completed": False, "archived": False},
        ],
        "tags": [{"id": u(30), "name": "focus", "archived": False},
                 {"id": u(31), "name": "deep", "archived": True}],
        "entries": [
            {"id": u(100), "description": "Hero section", "notes": "## Notes\nKeep *markdown*\n",
             "projectId": u(10), "taskId": u(20), "tagIds": [u(30), u(31)], "kind": "logged",
             "billable": True, "startTime": "2024-10-14T09:00:00.000Z", "endTime": "2024-10-14T10:30:00.000Z",
             "revision": 3, "deletedAt": None, "createdAt": "2024-10-14T09:00:00.000Z",
             "updatedAt": "2024-10-14T10:31:00.000Z",
             "attachments": [{"id": u(200), "entryId": u(100), "name": "shot.png"}]},
            {"id": u(101), "description": "Timer still running", "notes": "", "projectId": u(11),
             "taskId": None, "tagIds": [], "kind": "logged", "billable": False,
             "startTime": "2024-10-15T08:00:00.000Z", "endTime": None, "revision": 1, "deletedAt": None,
             "createdAt": "2024-10-15T08:00:00.000Z", "updatedAt": "2024-10-15T08:00:00.000Z"},
            {"id": u(102), "description": "Plan", "notes": "", "projectId": None, "taskId": None,
             "tagIds": [], "kind": "planned", "billable": False,
             "startTime": "2024-10-16T23:00:00.000Z", "endTime": "2024-10-17T01:00:00.000Z",
             "revision": 1, "deletedAt": None, "createdAt": "2024-10-14T09:00:00.000Z",
             "updatedAt": "2024-10-14T09:00:00.000Z"},
            {"id": u(103), "description": "Trashed", "notes": "", "projectId": u(10), "taskId": None,
             "tagIds": [], "kind": "logged", "billable": False,
             "startTime": "2024-10-13T09:00:00.000Z", "endTime": "2024-10-13T09:30:00.000Z",
             "revision": 2, "deletedAt": "2024-10-13T12:00:00.000Z",
             "createdAt": "2024-10-13T09:00:00.000Z", "updatedAt": "2024-10-13T12:00:00.000Z"},
            {"id": u(104), "description": "Broken", "startTime": "garbage", "endTime": None},
            {"id": u(105), "description": "Wrong task", "projectId": u(11), "taskId": u(20),
             "tagIds": [u(404)], "startTime": "2024-10-12T09:00:00Z", "endTime": "2024-10-12T09:15:00Z"},
        ],
        "attachments": [
            {"id": u(200), "entryId": u(100), "name": "shot.png", "mimeType": "image/png", "size": len(PNG),
             "sha256": hashlib.sha256(PNG).hexdigest(), "createdAt": "2024-10-14T10:00:00.000Z",
             "deletedAt": None, "dataBase64": base64.b64encode(PNG).decode()},
            {"id": u(201), "entryId": u(100), "name": "old.txt", "mimeType": "text/plain", "size": 5,
             "sha256": "0" * 64, "createdAt": "2024-10-14T10:05:00.000Z",
             "deletedAt": "2024-10-14T11:00:00.000Z", "dataBase64": base64.b64encode(b"hello").decode()},
            {"id": u(202), "entryId": u(999), "name": "lost.txt", "mimeType": "text/plain", "size": 2,
             "sha256": "", "createdAt": "2024-10-14T10:05:00.000Z", "deletedAt": None,
             "dataBase64": base64.b64encode(b"hi").decode()},
            {"id": u(203), "entryId": u(100), "name": "bad.bin", "dataBase64": "!!!not base64!!!"},
        ],
        "settings": {"workspaceName": "Mine", "timezone": "America/Santo_Domingo", "weekStart": 1,
                     "timeFormat": "24h", "longTimerHours": 8, "days": 7, "view": "calendar"},
    }
    data.update(over)
    return data


class LegacyImporterTests(TempDirCase):
    def load(self, data=None, **kw):
        path = self.write("backup.json", json.dumps(data or legacy_backup()))
        return self.run_import("legacy-tracker", [path], **kw)

    def entry(self, backup, eid):
        return next(e for e in backup["time_entries"] if e["id"] == eid)

    def test_envelope_and_catalog(self):
        backup, b = self.load()
        self.assertEqual(backup["format"], "chronoweave-backup-v1")
        self.assertEqual(backup["exported_at"], "2026-12-15T12:00:00Z")
        self.assertEqual(backup["source"]["importer"], "legacy-tracker")
        self.assertEqual([c["name"] for c in backup["clients"]], ["Acme"], "case-insensitive client dedup")
        projects = {p["id"]: p for p in backup["projects"]}
        self.assertEqual(set(projects), {u(10), u(11)})
        self.assertEqual(projects[u(11)]["client_id"], u(1), "duplicate client remapped to the survivor")
        self.assertTrue(projects[u(10)]["pinned"])
        self.assertTrue(projects[u(11)]["archived"])
        self.assertEqual([t["id"] for t in backup["tasks"]], [u(20)], "orphan task skipped")
        self.assertEqual({t["name"] for t in backup["tags"]}, {"focus", "deep"})
        self.assertEqual(backup["settings"]["week_start"], 1)
        self.assertEqual(backup["settings"]["time_format"], "24h")
        self.assertEqual(backup["settings"]["workspace_name"], "Mine")
        # Legacy names map onto ChronoWeave's UserSettings fields.
        self.assertEqual(backup["settings"]["days_shown"], 7)
        self.assertEqual(backup["settings"]["default_view"], "calendar")
        self.assertNotIn("days", backup["settings"])
        self.assertNotIn("view", backup["settings"])
        self.assertEqual(backup["version"], cw.BACKUP_VERSION)

    def test_billing_fields_are_stripped_everywhere(self):
        backup, _ = self.load()
        self.assertNotIn("billable", json.dumps(backup))
        self.assertNotIn("amount", json.dumps(backup).lower())

    def test_entries_become_segments_with_state(self):
        backup, _ = self.load()
        done = self.entry(backup, u(100))
        self.assertEqual(done["state"], "completed")
        self.assertEqual(done["segments"], [{"started_at": "2024-10-14T09:00:00Z", "ended_at": "2024-10-14T10:30:00Z"}])
        self.assertEqual(done["start_time"], "2024-10-14T09:00:00Z")
        self.assertEqual(done["end_time"], "2024-10-14T10:30:00Z")
        self.assertEqual(done["revision"], 3)
        self.assertEqual(done["notes"], "## Notes\nKeep *markdown*", "notes preserved incl. newlines")
        self.assertEqual(done["task_id"], u(20))
        self.assertEqual(done["tag_ids"], [u(30), u(31)])
        running = self.entry(backup, u(101))
        self.assertEqual(running["state"], "running")
        self.assertEqual(running["segments"], [{"started_at": "2024-10-15T08:00:00Z", "ended_at": None}])
        self.assertIsNone(running["end_time"])
        planned = self.entry(backup, u(102))
        self.assertEqual((planned["kind"], planned["state"]), ("planned", "completed"))
        trashed = self.entry(backup, u(103))
        self.assertEqual(trashed["deleted_at"], "2024-10-13T12:00:00Z")

    def test_malformed_and_inconsistent_entries(self):
        backup, b = self.load()
        ids = {e["id"] for e in backup["time_entries"]}
        self.assertNotIn(u(104), ids)
        wrong = self.entry(backup, u(105))
        self.assertIsNone(wrong["task_id"], "task from another project dropped")
        self.assertEqual(wrong["tag_ids"], [], "unknown tag dropped")
        self.assertTrue(any("startTime" in w for w in b.warnings))
        self.assertGreaterEqual(b.rows_skipped, 1)

    def test_attachments_base64_preserved(self):
        backup, b = self.load()
        files = {a["id"]: a for a in backup["attachments"]}
        self.assertEqual(set(files), {u(200), u(201)}, "orphan + invalid base64 skipped")
        self.assertEqual(base64.b64decode(files[u(200)]["data_base64"]), PNG)
        self.assertEqual(files[u(200)]["sha256"], hashlib.sha256(PNG).hexdigest())
        self.assertEqual(files[u(201)]["sha256"], hashlib.sha256(b"hello").hexdigest(), "checksum repaired")
        self.assertEqual(files[u(201)]["deleted_at"], "2024-10-14T11:00:00Z")
        entry_meta = self.entry(backup, u(100))["attachments"]
        self.assertEqual([a["id"] for a in entry_meta], [u(200)], "trashed file not listed on the entry")
        self.assertNotIn("data_base64", entry_meta[0])
        self.assertEqual(entry_meta[0]["mime_type"], "image/png")
        self.assertTrue(any("checksum mismatch" in w for w in b.warnings))
        self.assertTrue(any("invalid base64" in w for w in b.warnings))

    def test_skip_deleted(self):
        backup, _ = self.load(skip_deleted=True)
        self.assertNotIn(u(103), {e["id"] for e in backup["time_entries"]})
        self.assertEqual({a["id"] for a in backup["attachments"]}, {u(200)})

    def test_colors_snap_to_swatches_unless_kept(self):
        backup, _ = self.load()
        colours = {p["id"]: p["color"] for p in backup["projects"]}
        self.assertIn(colours[u(10)], SWATCHES)
        self.assertFalse(is_violet(colours[u(10)]), "legacy violet default must not survive")
        self.assertEqual(colours[u(11)], "#315F4B")
        kept, _ = self.load(keep_colors=True)
        self.assertEqual({p["id"]: p["color"] for p in kept["projects"]}[u(10)], "#C482BD")

    def test_v1_export_warns_about_missing_file_bytes(self):
        data = legacy_backup(format="local-tracker-backup-v1")
        del data["attachments"]
        backup, b = self.load(data)
        self.assertEqual(backup["attachments"], [])
        self.assertTrue(any("/api/backup" in w for w in b.warnings))

    def test_only_one_running_timer_survives(self):
        data = legacy_backup()
        data["entries"].append({"id": u(106), "description": "older run", "startTime": "2024-10-01T08:00:00Z",
                                "endTime": None})
        backup, b = self.load(data)
        running = [e["id"] for e in backup["time_entries"] if e["state"] == "running"]
        self.assertEqual(running, [u(101)])
        self.assertTrue(any("only one timer" in w for w in b.warnings))

    def test_duplicate_entry_ids_deduplicated(self):
        data = legacy_backup()
        data["entries"].append(dict(data["entries"][0]))
        backup, b = self.load(data)
        self.assertEqual(sum(1 for e in backup["time_entries"] if e["id"] == u(100)), 1)
        self.assertEqual(b.duplicates_removed, 1)

    def test_rejects_non_legacy_json(self):
        path = self.write("x.json", json.dumps({"hello": "world"}))
        with self.assertRaises(cw.ImporterError):
            cw.run_import("legacy-tracker", [path])
        bad = self.write("bad.json", "{not json")
        with self.assertRaises(cw.ImporterError):
            cw.run_import("legacy-tracker", [bad])


# ---------------------------------------------------------------------------
# 2. Toggl Track CSV
# ---------------------------------------------------------------------------

TOGGL_HEADER = ("User,Email,Client,Project,Task,Description,Billable,Start date,Start time,"
                "End date,End time,Duration,Tags,Amount (USD)\r\n")


def toggl(*rows: str) -> str:
    return TOGGL_HEADER + "".join(r + "\r\n" for r in rows)


class TogglImporterTests(TempDirCase):
    def test_basic_rows_catalog_and_timezone(self):
        csv_text = "\ufeff" + toggl(
            'Ana,a@x.io,Acme,Website,Design,"Hero, take 2",Yes,2024-01-15,09:00:00,2024-01-15,10:30:00,01:30:00,"focus, client-call",150.00',
            'Ana,a@x.io,,Admin,,Email triage,No,2024-07-15,09:00:00,2024-07-15,09:20:00,00:20:00,,0',
        )
        backup, b = self.run_import("toggl-csv", [self.write("toggl.csv", csv_text)], tz="Europe/Madrid")
        e1, e2 = backup["time_entries"]
        self.assertEqual(e1["start_time"], "2024-01-15T08:00:00Z", "CET = UTC+1 in winter")
        self.assertEqual(e2["start_time"], "2024-07-15T07:00:00Z", "CEST = UTC+2 in summer")
        self.assertEqual(e1["description"], "Hero, take 2")
        self.assertEqual(e1["state"], "completed")
        self.assertEqual(len(e1["segments"]), 1)
        projects = {p["name"]: p for p in backup["projects"]}
        self.assertEqual(projects["Website"]["client_id"], backup["clients"][0]["id"])
        self.assertIsNone(projects["Admin"]["client_id"])
        self.assertEqual(backup["tasks"][0]["name"], "Design")
        self.assertEqual(e1["task_id"], backup["tasks"][0]["id"])
        self.assertEqual(sorted(t["name"] for t in backup["tags"]), ["client-call", "focus"])
        self.assertEqual(len(e1["tag_ids"]), 2)
        self.assertNotIn("billable", json.dumps(backup))
        self.assertEqual(b.rows_read, 2)
        self.assertEqual(b.stats()["tracked_hours"], round(110 / 60, 2))

    def test_colors_are_deterministic_non_violet_swatches(self):
        rows = [f"U,e,,Project {i},,x{i},No,2024-01-0{1 + i % 9},09:00:00,2024-01-0{1 + i % 9},10:00:00,01:00:00,,"
                for i in range(12)]
        path = self.write("t.csv", toggl(*rows))
        first, _ = self.run_import("toggl-csv", [path])
        second, _ = self.run_import("toggl-csv", [path])
        colours = {p["name"]: p["color"] for p in first["projects"]}
        self.assertTrue(set(colours.values()) <= SWATCHES)
        self.assertFalse(any(is_violet(c) for c in colours.values()))
        self.assertEqual(colours, {p["name"]: p["color"] for p in second["projects"]})
        self.assertEqual(colours["Project 3"], cw.swatch_for_name("project 3"))
        self.assertEqual(first, second, "identical input -> byte-identical backup (stable ids)")

    def test_midnight_crossing_with_end_date(self):
        path = self.write("t.csv", toggl(
            "U,e,,Night,,Deploy,No,2024-03-01,23:30:00,2024-03-02,01:15:00,01:45:00,,"))
        backup, _ = self.run_import("toggl-csv", [path], tz="America/New_York")
        e = backup["time_entries"][0]
        self.assertEqual(e["start_time"], "2024-03-02T04:30:00Z")
        self.assertEqual(e["end_time"], "2024-03-02T06:15:00Z")

    def test_midnight_crossing_without_end_date_rolls_over(self):
        path = self.write("t.csv", toggl("U,e,,Night,,Deploy,No,2024-03-01,23:30:00,,00:10:00,,,"))
        backup, _ = self.run_import("toggl-csv", [path])
        e = backup["time_entries"][0]
        self.assertEqual((e["start_time"], e["end_time"]), ("2024-03-01T23:30:00Z", "2024-03-02T00:10:00Z"))

    def test_dst_fall_back_uses_duration_to_disambiguate(self):
        # 2024-11-03 01:30 EDT -> 01:15 EST is 45 minutes of real time.
        path = self.write("t.csv", toggl("U,e,,P,,Late,No,2024-11-03,01:30:00,2024-11-03,01:15:00,00:45:00,,"))
        backup, b = self.run_import("toggl-csv", [path], tz="America/New_York")
        e = backup["time_entries"][0]
        self.assertEqual((e["start_time"], e["end_time"]), ("2024-11-03T05:30:00Z", "2024-11-03T06:15:00Z"))

    def test_dst_spring_forward_gap(self):
        # 02:00-03:00 does not exist on 2024-03-10 in New York; 01:30 -> 03:30 lasts 1 h.
        path = self.write("t.csv", toggl("U,e,,P,,Gap,No,2024-03-10,01:30:00,2024-03-10,03:30:00,01:00:00,,"))
        backup, _ = self.run_import("toggl-csv", [path], tz="America/New_York")
        e = backup["time_entries"][0]
        self.assertEqual((e["start_time"], e["end_time"]), ("2024-03-10T06:30:00Z", "2024-03-10T07:30:00Z"))

    def test_malformed_rows_are_skipped_with_warnings(self):
        path = self.write("t.csv", toggl(
            "U,e,,P,,good,No,2024-01-15,09:00:00,2024-01-15,10:00:00,01:00:00,,",
            "U,e,,P,,bad date,No,2024-13-45,09:00:00,2024-13-45,10:00:00,01:00:00,,",
            "U,e,,P,,backwards,No,2024-01-15,11:00:00,2024-01-15,10:00:00,,,",
            "U,e,,P,,no start,No,2024-01-15,,2024-01-15,10:00:00,01:00:00,,",
            "U,e,,P,,too,many,No,2024-01-15,09:00:00,2024-01-15,10:00:00,01:00:00,,,,extra",
            "U,e,,P,,bad clock,No,2024-01-15,9h,2024-01-15,10:00:00,,,",
            "",
        ))
        backup, b = self.run_import("toggl-csv", [path])
        self.assertEqual([e["description"] for e in backup["time_entries"]], ["good"])
        self.assertEqual(b.rows_skipped, 5)
        self.assertEqual(len([w for w in b.warnings if "skipped" in w]), 5)
        self.assertTrue(any("t.csv:3" in w and "invalid date" in w for w in b.warnings), b.warnings)

    def test_strict_mode_fails_fast(self):
        path = self.write("t.csv", toggl("U,e,,P,,bad,No,nope,09:00:00,nope,10:00:00,,,"))
        with self.assertRaises(cw.ImporterError):
            cw.run_import("toggl-csv", [path], strict=True)

    def test_deduplication_within_and_across_files(self):
        row = "U,e,,P,,Same,No,2024-01-15,09:00:00,2024-01-15,10:00:00,01:00:00,a,"
        row_b = "U,e,,P,,Same,No,2024-01-15,09:00:00,2024-01-15,10:00:00,01:00:00,b,"
        one = self.write("jan.csv", toggl(row, row))
        two = self.write("jan-again.csv", toggl(row_b, "U,e,,P,,Other,No,2024-01-16,09:00:00,2024-01-16,10:00:00,,,"))
        backup, b = self.run_import("toggl-csv", [one, two])
        self.assertEqual(len(backup["time_entries"]), 2)
        self.assertEqual(b.duplicates_removed, 2)
        merged = backup["time_entries"][0]
        self.assertEqual(len(merged["tag_ids"]), 2, "tags from duplicate rows are merged")
        self.assertEqual(backup["source"]["files"], ["jan.csv", "jan-again.csv"])

    def test_missing_required_columns(self):
        path = self.write("t.csv", "Project,Description,Duration\r\nP,x,01:00:00\r\n")
        with self.assertRaises(cw.ImporterError) as ctx:
            cw.run_import("toggl-csv", [path])
        self.assertIn("start date", str(ctx.exception))

    def test_12h_clock_semicolons_and_cp1252(self):
        text = ("User;Email;Client;Project;Task;Description;Billable;Start date;Start time;End date;End time;"
                "Duration;Tags\r\nU;e;Café;Bücher;;Lectura;No;01/15/2024;09:00 PM;01/15/2024;10:15 PM;01:15:00;\r\n")
        path = self.write("t.csv", text.encode("cp1252"))
        backup, _ = self.run_import("toggl-csv", [path])
        e = backup["time_entries"][0]
        self.assertEqual((e["start_time"], e["end_time"]), ("2024-01-15T21:00:00Z", "2024-01-15T22:15:00Z"))
        self.assertEqual(backup["clients"][0]["name"], "Café")
        self.assertEqual(backup["projects"][0]["name"], "Bücher")

    def test_task_without_project_becomes_description(self):
        path = self.write("t.csv", toggl("U,e,,,Loose task,,No,2024-01-15,09:00:00,2024-01-15,10:00:00,,,"))
        backup, b = self.run_import("toggl-csv", [path])
        self.assertEqual(backup["tasks"], [])
        self.assertEqual(backup["time_entries"][0]["description"], "Loose task")


# ---------------------------------------------------------------------------
# 3. Simple Time Tracker .backup
# ---------------------------------------------------------------------------


def ms(dt: datetime) -> str:
    return str(int(dt.replace(tzinfo=timezone.utc).timestamp() * 1000))


STT_BACKUP = "\n".join([
    "app simple time tracker",
    "recordType\t1\tWork\tic_work\t3\t0\t0\t-16738680\t0",
    "recordType\t2\tReading\t📚\t5\t0\t0\t-5317\t0",
    "recordType\t3\tOld hobby\tic_star\t1\t1\t0\t-6543440\t0",  # hidden, violet colour
    "recordType\t4\t\tic_blank\t1\t0\t0\t0\t0",  # malformed: no name
    "category\t1\tJob\t2\t-16738680",
    "recordTypeCategory\t1\t1",
    "recordTag\t1\t0\tdeep\t3\t0\t-16738680",
    "recordTag\t2\t1\tmeeting\t3\t1\t0",
    "record\t10\t1\t" + ms(datetime(2024, 5, 1, 9)) + "\t" + ms(datetime(2024, 5, 1, 12)) + "\tsprint planning",
    "record\t11\t2\t" + ms(datetime(2024, 5, 1, 23, 30)) + "\t" + ms(datetime(2024, 5, 2, 0, 45)) + "\t",
    "record\t12\t1\t" + ms(datetime(2024, 5, 2, 10)) + "\t" + ms(datetime(2024, 5, 2, 9)) + "\tbackwards",
    "record\t13\t1\tnot-a-number\t" + ms(datetime(2024, 5, 2, 9)) + "\tbroken",
    "record\t14\t77\t" + ms(datetime(2024, 5, 3, 9)) + "\t" + ms(datetime(2024, 5, 3, 10)) + "\torphan",
    "record\t15\t3\t" + ms(datetime(2023, 1, 1, 9)) + "\t" + ms(datetime(2023, 1, 1, 10)) + "\told",
    "recordToRecordTag\t10\t1",
    "recordToRecordTag\t10\t2",
    "recordToRecordTag\t10\t99",
    "activityFilter\t1\tsomething\tunknown",
    "",
])


class SimpleTimeTrackerTests(TempDirCase):
    def load(self, text=STT_BACKUP):
        return self.run_import("simple-time-tracker", [self.write("stt.backup", text)])

    def test_types_become_projects_and_wear_quick_activities(self):
        backup, b = self.load()
        projects = {p["name"]: p for p in backup["projects"]}
        self.assertEqual(set(projects), {"Work", "Reading", "Old hobby"})
        self.assertEqual(projects["Work"]["client_id"], backup["clients"][0]["id"])
        self.assertEqual(backup["clients"][0]["name"], "Job")
        self.assertEqual(projects["Work"]["icon"], "ic_work")
        self.assertEqual(projects["Reading"]["icon"], "📚")
        self.assertTrue(projects["Old hobby"]["archived"])
        for p in projects.values():
            self.assertIn(p["color"], SWATCHES)
            self.assertFalse(is_violet(p["color"]))
        self.assertEqual(projects["Work"]["color"], "#006462", "teal #009688 snaps to teal swatch")
        qas = {q["name"]: q for q in backup["quick_activities"]}
        self.assertTrue(qas["Work"]["pinned_to_wear"])
        self.assertTrue(qas["Reading"]["pinned_to_wear"])
        self.assertFalse(qas["Old hobby"]["pinned_to_wear"])
        self.assertTrue(qas["Old hobby"]["archived"])
        self.assertEqual(qas["Work"]["project_id"], projects["Work"]["id"])
        self.assertEqual(qas["Work"]["color"], projects["Work"]["color"])
        self.assertEqual([q["sort_order"] for q in backup["quick_activities"]], [0, 1, 2])

    def test_records_tags_and_midnight_crossing(self):
        backup, b = self.load()
        entries = {e["notes"]: e for e in backup["time_entries"]}
        work = entries["sprint planning"]
        self.assertEqual((work["start_time"], work["end_time"]), ("2024-05-01T09:00:00Z", "2024-05-01T12:00:00Z"))
        self.assertEqual(work["quick_activity_id"], next(q["id"] for q in backup["quick_activities"] if q["name"] == "Work"))
        self.assertEqual(sorted(t["name"] for t in backup["tags"]), ["deep", "meeting"])
        self.assertEqual(len(work["tag_ids"]), 2, "unknown tag link ignored")
        night = entries[""]
        self.assertEqual((night["start_time"], night["end_time"]), ("2024-05-01T23:30:00Z", "2024-05-02T00:45:00Z"))
        self.assertIsNone(entries["orphan"]["project_id"])
        self.assertNotIn("backwards", entries)
        self.assertNotIn("broken", entries)
        self.assertEqual(b.rows_skipped, 3)  # no-name type + backwards + broken
        self.assertEqual(b.rows_read, 6)

    def test_not_a_backup(self):
        with self.assertRaises(cw.ImporterError):
            self.load("hello\tworld\n")

    def test_reimport_is_stable(self):
        first, _ = self.load()
        second, _ = self.load()
        self.assertEqual(first, second)


# ---------------------------------------------------------------------------
# 4. Generic CSV (solidtime, Kimai, custom mapping)
# ---------------------------------------------------------------------------


class GenericCsvTests(TempDirCase):
    def test_solidtime_preset_with_offsets_and_naive_times(self):
        text = ("Description,Task,Project,Client,Tags,Billable,Start,End,Duration (decimal),User\n"
                "Refactor,API,Platform,Acme,\"backend, review\",Yes,2024-06-01T08:00:00Z,2024-06-01T09:30:00Z,1.50,me\n"
                "Write docs,,Platform,Acme,,No,2024-06-02 10:00:00,2024-06-02 11:00:00,1.00,me\n"
                "Bad,,Platform,Acme,,No,2024-06-02 12:00:00,2024-06-02 11:00:00,,me\n")
        backup, b = self.run_import("generic-csv", [self.write("solid.csv", text)], preset="solidtime",
                                    tz="Europe/Berlin")
        e1, e2 = backup["time_entries"]
        self.assertEqual((e1["start_time"], e1["end_time"]), ("2024-06-01T08:00:00Z", "2024-06-01T09:30:00Z"))
        self.assertEqual((e2["start_time"], e2["end_time"]), ("2024-06-02T08:00:00Z", "2024-06-02T09:00:00Z"))
        self.assertEqual(len(e1["tag_ids"]), 2)
        self.assertEqual(b.rows_skipped, 1)

    def test_kimai_preset_day_first_and_overnight(self):
        text = ("Date;From;To;Duration;Rate;User;Customer;Project;Activity;Description;Exported;Tags\n"
                "03.04.2024;22:00;01:30;3:30;0;me;Globex;Ops;On-call;Pager duty;0;night,urgent\n"
                "04/04/2024;09:00;10:00;5400;0;me;Globex;Ops;Meeting;Standup;0;\n")
        backup, b = self.run_import("generic-csv", [self.write("kimai.csv", text)], preset="kimai",
                                    day_first=True)
        night, standup = backup["time_entries"]
        self.assertEqual((night["start_time"], night["end_time"]), ("2024-04-03T22:00:00Z", "2024-04-04T01:30:00Z"))
        self.assertEqual((standup["start_time"], standup["end_time"]), ("2024-04-04T09:00:00Z", "2024-04-04T10:00:00Z"),
                         "a nonsensical duration never pushes an entry past midnight")
        self.assertEqual(backup["clients"][0]["name"], "Globex")
        self.assertEqual(sorted(t["name"] for t in backup["tasks"]), ["Meeting", "On-call"])

    def test_custom_mapping_with_duration_only(self):
        text = "When,Hours,What,Bucket\n2024-02-01 09:00,1.25,Focus block,Deep work\n"
        backup, _ = self.run_import("generic-csv", [self.write("c.csv", text)], preset="custom",
                                    overrides={"start": "When", "duration": "hours", "description": "What",
                                               "project": "Bucket"})
        e = backup["time_entries"][0]
        self.assertEqual((e["start_time"], e["end_time"]), ("2024-02-01T09:00:00Z", "2024-02-01T10:15:00Z"))
        self.assertEqual(backup["projects"][0]["name"], "Deep work")

    def test_mapping_errors(self):
        path = self.write("c.csv", "A,B\n1,2\n")
        with self.assertRaises(cw.ImporterError):
            cw.run_import("generic-csv", [path], preset="solidtime")
        with self.assertRaises(cw.ImporterError):
            cw.run_import("generic-csv", [path], preset="custom", overrides={"start": "Nope"})
        with self.assertRaises(cw.ImporterError):
            cw.run_import("generic-csv", [path], preset="custom", overrides={"start": "A"})
        with self.assertRaises(cw.ImporterError):
            cw.parse_maps(["bogus=A"])

    def test_toggl_preset_via_generic(self):
        path = self.write("t.csv", toggl("U,e,,P,,x,No,2024-01-15,09:00:00,2024-01-15,10:00:00,01:00:00,,"))
        backup, _ = self.run_import("generic-csv", [path], preset="toggl")
        self.assertEqual(len(backup["time_entries"]), 1)


# ---------------------------------------------------------------------------
# CLI, dry-run and upload
# ---------------------------------------------------------------------------


class _RestoreHandler(BaseHTTPRequestHandler):
    received: list = []
    status = 200

    def do_POST(self):  # noqa: N802
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        type(self).received.append({"path": self.path, "headers": dict(self.headers), "body": body})
        self.send_response(type(self).status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"restored": true}' if type(self).status == 200 else b'{"error": "bad token"}')

    def log_message(self, *args):
        pass


class CliTests(TempDirCase):
    def setUp(self):
        super().setUp()
        self.csv = self.write("t.csv", toggl(
            "U,e,Acme,Web,,Build,No,2024-01-15,09:00:00,2024-01-15,10:00:00,01:00:00,x,"))

    def cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        code = cw.main(list(argv), stdout=out, stderr=err)
        return code, out.getvalue(), err.getvalue()

    def test_dry_run_prints_stats_and_writes_nothing(self):
        target = self.dir / "out.json"
        code, out, err = self.cli("--from", "toggl-csv", str(self.csv), "--dry-run", "-o", str(target))
        self.assertEqual(code, 0)
        self.assertEqual(out, "")
        self.assertFalse(target.exists())
        self.assertIn("DRY RUN", err)
        self.assertIn("time entries", err)
        self.assertIn("tracked hours      1.0", err)

    def test_writes_output_file_and_stdout(self):
        target = self.dir / "out.json"
        code, _, err = self.cli("--from", "toggl-csv", str(self.csv), "-o", str(target))
        self.assertEqual(code, 0, err)
        data = json.loads(target.read_text())
        self.assertEqual(data["format"], cw.BACKUP_FORMAT)
        code, out, _ = self.cli("--from", "toggl-csv", str(self.csv), "--indent", "0")
        self.assertEqual(json.loads(out)["time_entries"][0]["description"], "Build")

    def test_usage_errors_return_1(self):
        code, _, err = self.cli("--from", "generic-csv", str(self.csv))
        self.assertEqual(code, 1)
        self.assertIn("--preset", err)
        code, _, err = self.cli("--from", "toggl-csv", str(self.dir / "missing.csv"))
        self.assertEqual(code, 1)
        code, _, err = self.cli("--from", "toggl-csv", str(self.csv), "--tz", "Mars/Olympus")
        self.assertEqual(code, 1)
        self.assertIn("time zone", err)
        code, _, err = self.cli("--from", "toggl-csv", str(self.csv), "--push-url", "http://127.0.0.1:9")
        self.assertEqual(code, 1)
        self.assertIn("--token", err)

    def _server(self, status=200):
        _RestoreHandler.received = []
        _RestoreHandler.status = status
        server = ThreadingHTTPServer(("127.0.0.1", 0), _RestoreHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_address[1]}"

    def test_push_uploads_backup_with_bearer_token(self):
        base = self._server()
        code, out, err = self.cli("--from", "toggl-csv", str(self.csv), "--push-url", base, "--token", "jwt.abc.def")
        self.assertEqual(code, 0, err)
        self.assertEqual(out, "", "push without -o does not dump JSON to stdout")
        (req,) = _RestoreHandler.received
        self.assertEqual(req["path"], "/api/v1/backup/restore")
        self.assertEqual(req["headers"]["Authorization"], "Bearer jwt.abc.def")
        self.assertTrue(req["headers"]["Content-Type"].startswith("application/json"))
        body = json.loads(req["body"])
        self.assertEqual(body["format"], cw.BACKUP_FORMAT)
        self.assertEqual(len(body["time_entries"]), 1)
        self.assertIn("HTTP 200", err)

    def test_push_token_from_environment(self):
        base = self._server()
        os.environ["CHRONOWEAVE_TOKEN"] = "env-token"
        self.addCleanup(os.environ.pop, "CHRONOWEAVE_TOKEN", None)
        code, _, err = self.cli("--from", "toggl-csv", str(self.csv), "--push-url", base)
        self.assertEqual(code, 0, err)
        self.assertEqual(_RestoreHandler.received[0]["headers"]["Authorization"], "Bearer env-token")

    def test_push_rejected_reports_error(self):
        base = self._server(status=401)
        code, _, err = self.cli("--from", "toggl-csv", str(self.csv), "--push-url", base, "--token", "bad")
        self.assertEqual(code, 1)
        self.assertIn("HTTP 401", err)
        self.assertIn("bad token", err)

    def test_dry_run_with_push_url_never_uploads(self):
        base = self._server()
        code, _, err = self.cli("--from", "toggl-csv", str(self.csv), "--push-url", base, "--dry-run")
        self.assertEqual(code, 0, err)
        self.assertEqual(_RestoreHandler.received, [])

    def test_nothing_to_import_is_an_error(self):
        empty = self.write("e.csv", TOGGL_HEADER)
        code, _, err = self.cli("--from", "toggl-csv", str(empty))
        self.assertEqual(code, 1)
        self.assertIn("Nothing to import", err)


if __name__ == "__main__":
    unittest.main()
