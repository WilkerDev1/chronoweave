#!/usr/bin/env python3
"""ChronoWeave end-to-end API verification against a live `tracker-server`.

Zero dependencies (stdlib only, Python 3.8+). Run:

    python3 tests/e2e/api_e2e.py --base-url http://127.0.0.1:4311
    python3 tests/e2e/api_e2e.py --base-url http://10.0.0.88:4311 --json-report out.json

Every run registers a fresh `e2e-<uuid>@example.com` account, so it is safe to
point at a shared instance. Exit code is 0 only when every FAIL-able check
passes; WARN rows are advisory and SKIP rows only appear after an upstream
failure (which already fails the run).

Where the server contract is still settling (route spellings, envelope
shapes), the client tries a short list of candidate routes and unwraps common
envelopes (`{"data": ...}`, `{"items": [...]}`) so the suite asserts behaviour,
not cosmetics. The candidate that answered is shown with `--verbose`.
"""
from __future__ import annotations

import argparse
import base64
import colorsys
import csv
import hashlib
import http.client
import io
import json
import os
import re
import struct
import sys
import time
import traceback
import uuid
import zlib
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode, urlsplit

# ---------------------------------------------------------------------------
# Result bookkeeping
# ---------------------------------------------------------------------------

PASS, FAIL, WARN, SKIP = "PASS", "FAIL", "WARN", "SKIP"


class Abort(Exception):
    """Stops the current section after a failed hard requirement."""


class Suite:
    def __init__(self, verbose: bool) -> None:
        self.rows: list[dict] = []
        self.verbose = verbose
        self.section = ""
        self.state: dict = {}

    def record(self, status: str, name: str, detail: str = "") -> None:
        self.rows.append({"section": self.section, "check": name, "status": status, "detail": detail})
        if self.verbose or status in (FAIL, WARN):
            print(f"  [{status}] {self.section} :: {name}" + (f" — {detail}" if detail else ""), flush=True)

    def check(self, cond: bool, name: str, detail: str = "", hard: bool = False) -> bool:
        self.record(PASS if cond else FAIL, name, detail)
        if hard and not cond:
            raise Abort(name)
        return bool(cond)

    def warn(self, cond: bool, name: str, detail: str = "") -> bool:
        self.record(PASS if cond else WARN, name, detail)
        return bool(cond)

    def run(self, title: str, fn, needs: tuple = ()) -> None:
        self.section = title
        missing = [k for k in needs if self.state.get(k) is None]
        if missing:
            self.record(SKIP, "section", f"prerequisite missing: {', '.join(missing)}")
            return
        if self.verbose:
            print(f"\n== {title}", flush=True)
        try:
            fn()
        except Abort:
            pass
        except Exception as exc:  # noqa: BLE001 - every crash is a failed check
            tb = traceback.extract_tb(exc.__traceback__)[-1]
            self.record(FAIL, "unexpected error", f"{type(exc).__name__}: {exc} (line {tb.lineno})")

    @property
    def failed(self) -> int:
        return sum(1 for r in self.rows if r["status"] in (FAIL, SKIP))

    def table(self) -> str:
        use_color = sys.stdout.isatty() and not os.environ.get("NO_COLOR")
        paint = {PASS: "32", FAIL: "31", WARN: "33", SKIP: "90"}
        w_sec = max([len("Section")] + [len(r["section"]) for r in self.rows])
        w_chk = min(58, max([len("Check")] + [len(r["check"]) for r in self.rows]))
        lines = [f"{'#':>3}  {'Section':<{w_sec}}  {'Check':<{w_chk}}  Result  Detail", "-" * (w_sec + w_chk + 40)]
        for i, r in enumerate(self.rows, 1):
            st = r["status"]
            st_txt = f"\033[{paint[st]}m{st:<6}\033[0m" if use_color else f"{st:<6}"
            detail = r["detail"].replace("\n", " ")
            detail = detail if len(detail) <= 90 else detail[:87] + "..."
            lines.append(f"{i:>3}  {r['section']:<{w_sec}}  {r['check'][:w_chk]:<{w_chk}}  {st_txt}  {detail}")
        counts = {s: sum(1 for r in self.rows if r["status"] == s) for s in (PASS, FAIL, WARN, SKIP)}
        lines.append("-" * (w_sec + w_chk + 40))
        lines.append(" · ".join(f"{k} {v}" for k, v in counts.items()))
        return "\n".join(lines)


# ---------------------------------------------------------------------------
# HTTP client
# ---------------------------------------------------------------------------


class Response:
    def __init__(self, status: int, headers: dict, body: bytes, path: str) -> None:
        self.status = status
        self.headers = headers
        self.body = body
        self.path = path
        self._json = None
        self._parsed = False

    @property
    def json(self):
        if not self._parsed:
            self._parsed = True
            try:
                self._json = json.loads(self.body.decode("utf-8")) if self.body else None
            except (ValueError, UnicodeDecodeError):
                self._json = None
        return self._json

    @property
    def data(self):
        return unwrap(self.json)

    def header(self, name: str) -> str:
        return self.headers.get(name.lower(), "")

    def brief(self) -> str:
        text = self.body[:160].decode("utf-8", "replace") if self.body else ""
        return f"{self.status} {self.path} {text}"


class Client:
    def __init__(self, base_url: str, timeout: float, verbose: bool) -> None:
        parts = urlsplit(base_url.rstrip("/"))
        if parts.scheme not in ("http", "https") or not parts.hostname:
            raise SystemExit(f"invalid --base-url {base_url!r}")
        self.scheme = parts.scheme
        self.host = parts.hostname
        self.port = parts.port or (443 if parts.scheme == "https" else 80)
        self.prefix = parts.path
        self.timeout = timeout
        self.verbose = verbose
        self.token: str | None = None

    def _conn(self) -> http.client.HTTPConnection:
        cls = http.client.HTTPSConnection if self.scheme == "https" else http.client.HTTPConnection
        return cls(self.host, self.port, timeout=self.timeout)

    def request(self, method: str, path: str, *, json_body=None, body: bytes | None = None,
                headers: dict | None = None, token: str | None = "default", query: dict | None = None) -> Response:
        hdrs = {"Accept": "application/json", "User-Agent": "chronoweave-e2e/1"}
        if json_body is not None:
            body = json.dumps(json_body).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        bearer = self.token if token == "default" else token
        if bearer:
            hdrs["Authorization"] = f"Bearer {bearer}"
        hdrs.update(headers or {})
        full = self.prefix + path + (("&" if "?" in path else "?") + urlencode(query) if query else "")
        conn = self._conn()
        try:
            t0 = time.monotonic()
            conn.request(method, full, body=body, headers=hdrs)
            resp = conn.getresponse()
            data = resp.read()
            out = Response(resp.status, {k.lower(): v for k, v in resp.getheaders()}, data, f"{method} {path}")
            if self.verbose:
                print(f"    -> {method} {full} {resp.status} {len(data)}B {1000 * (time.monotonic() - t0):.0f}ms")
            return out
        finally:
            conn.close()

    def first(self, candidates, **kw) -> Response:
        """Try (method, path[, json_body]) candidates; return the first one the server routes."""
        last = None
        for cand in candidates:
            method, path = cand[0], cand[1]
            extra = dict(kw)
            if len(cand) > 2:
                extra["json_body"] = cand[2]
            last = self.request(method, path, **extra)
            if last.status not in (404, 405) or (last.status == 404 and _is_json_error_for_entity(last)):
                return last
        return last


def _is_json_error_for_entity(resp: Response) -> bool:
    """A JSON 404 with an error body means the route exists but the entity does not."""
    j = resp.json
    return isinstance(j, dict) and any(k in j for k in ("error", "code", "message")) and "route" not in str(j).lower()


# ---------------------------------------------------------------------------
# Shape helpers (tolerant to common envelopes)
# ---------------------------------------------------------------------------


def unwrap(obj):
    if isinstance(obj, dict) and "data" in obj and set(obj) <= {"data", "meta", "ok", "status", "server_time"}:
        return obj["data"]
    return obj


def as_list(obj, *keys):
    obj = unwrap(obj)
    if isinstance(obj, list):
        return obj
    if isinstance(obj, dict):
        for k in keys + ("items", "results", "data"):
            if isinstance(obj.get(k), list):
                return obj[k]
    return []


def entity(obj, *keys):
    obj = unwrap(obj)
    if isinstance(obj, dict):
        if "id" in obj:
            return obj
        for k in keys:
            if isinstance(obj.get(k), dict):
                return obj[k]
    return obj if isinstance(obj, dict) else {}


def pick(d, *keys, default=None):
    if not isinstance(d, dict):
        return default
    for k in keys:
        if k in d and d[k] is not None:
            return d[k]
    return default


def deep_find(obj, key):
    """Yield every value stored under `key` anywhere in a JSON tree."""
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k == key:
                yield v
            yield from deep_find(v, key)
    elif isinstance(obj, list):
        for v in obj:
            yield from deep_find(v, key)


def contains_value(obj, needle: str) -> bool:
    if isinstance(obj, dict):
        return any(contains_value(v, needle) for v in obj.values())
    if isinstance(obj, list):
        return any(contains_value(v, needle) for v in obj)
    return isinstance(obj, str) and obj == needle


def find_by_id(items, ident):
    for it in items:
        if isinstance(it, dict) and it.get("id") == ident:
            return it
    return None


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_ts(value) -> datetime | None:
    if not isinstance(value, str):
        return None
    v = value.replace("Z", "+00:00")
    v = re.sub(r"(\.\d{6})\d+", r"\1", v)  # Python < 3.11 accepts at most microseconds
    try:
        return datetime.fromisoformat(v)
    except ValueError:
        return None


def segments_elapsed_ms(entry: dict) -> int:
    total = 0
    now = datetime.now(timezone.utc)
    for seg in entry.get("segments") or []:
        start = parse_ts(seg.get("started_at"))
        end = parse_ts(seg.get("ended_at")) or now
        if start:
            total += max(0, int((end - start).total_seconds() * 1000))
    return total


def hex_is_violet(color: str) -> bool:
    m = re.fullmatch(r"#?([0-9a-fA-F]{6})", (color or "").strip())
    if not m:
        return False
    r, g, b = (int(m.group(1)[i:i + 2], 16) / 255 for i in (0, 2, 4))
    h, l, s = colorsys.rgb_to_hls(r, g, b)
    return 255 <= h * 360 <= 335 and s >= 0.12 and 0.08 < l < 0.97


DESIGN_SWATCHES = {"#943B20", "#315F4B", "#165879", "#765000", "#972E3F", "#006462", "#535D1C", "#405869",
                   "#FFAF91", "#A5D3B7", "#92CDF1", "#F7C464", "#FFA8B0", "#7AD8CC", "#CAD882", "#B7CCDB"}


def jwt_claims(token: str) -> dict:
    try:
        payload = token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        return json.loads(base64.urlsafe_b64decode(payload))
    except Exception:  # noqa: BLE001
        return {}


def token_from(obj) -> tuple[str | None, str | None]:
    obj = unwrap(obj)
    if not isinstance(obj, dict):
        return None, None
    nested = obj.get("tokens") if isinstance(obj.get("tokens"), dict) else {}
    access = pick(obj, "access_token", "accessToken", "token", "jwt") or pick(nested, "access_token", "token")
    refresh = pick(obj, "refresh_token", "refreshToken") or pick(nested, "refresh_token")
    return access, refresh


def png_bytes() -> bytes:
    """A real 2x2 RGB PNG in ChronoWeave copper (#943B20)."""
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    row = b"\x00" + bytes([0x94, 0x3B, 0x20]) * 2
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(row * 2)) + chunk(b"IEND", b""))


def multipart(fields: dict, files: list[tuple[str, str, str, bytes]]) -> tuple[bytes, str]:
    boundary = "----cw-e2e-" + uuid.uuid4().hex
    out = io.BytesIO()
    for name, value in fields.items():
        out.write(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode())
    for field, filename, ctype, data in files:
        out.write(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"{filename}\"\r\n"
                  f"Content-Type: {ctype}\r\n\r\n".encode())
        out.write(data + b"\r\n")
    out.write(f"--{boundary}--\r\n".encode())
    return out.getvalue(), f"multipart/form-data; boundary={boundary}"


# ---------------------------------------------------------------------------
# The scenario
# ---------------------------------------------------------------------------


class E2E:
    def __init__(self, client: Client, suite: Suite, password: str) -> None:
        self.c = client
        self.s = suite
        self.st = suite.state
        self.password = password
        self.now = datetime.now(timezone.utc)
        self.email = f"e2e-{uuid.uuid4()}@example.com"

    # -- helpers -------------------------------------------------------------
    def ok(self, resp: Response, name: str, codes=(200, 201), hard: bool = True) -> Response:
        self.s.check(resp.status in codes, name, resp.brief() if resp.status not in codes else f"{resp.status} {resp.path}",
                     hard=hard)
        return resp

    def create(self, kind: str, paths: list[str], body: dict, label: str) -> dict:
        resp = self.c.first([("POST", p, body) for p in paths])
        self.ok(resp, f"create {label}")
        obj = entity(resp.json, kind)
        self.s.check(bool(obj.get("id")), f"{label} has id", str(obj.get("id")), hard=True)
        return obj

    def patch(self, path: str, body: dict, headers: dict | None = None) -> Response:
        resp = self.c.request("PATCH", path, json_body=body, headers=headers)
        if resp.status == 405:
            resp = self.c.request("PUT", path, json_body=body, headers=headers)
        return resp

    def get_entry(self, entry_id: str) -> Response:
        return self.c.request("GET", f"/api/v1/entries/{entry_id}")

    def range_query(self, path: str, extra: dict | None = None) -> Response:
        """Ranged GET; tries calendar dates first, then RFC 3339 instants."""
        start, end = self.now - timedelta(days=8), self.now + timedelta(days=1)
        tries = [
            {"from": start.date().isoformat(), "to": end.date().isoformat(), "tz": "UTC"},
            {"from": iso(start), "to": iso(end), "tz": "UTC"},
            {"start": iso(start), "end": iso(end), "timezone": "UTC"},
        ]
        resp = None
        for q in tries:
            q.update(extra or {})
            resp = self.c.request("GET", path, query=q)
            if resp.status not in (400, 422):
                return resp
        return resp

    # -- 1. health & providers ----------------------------------------------
    def health(self) -> None:
        r = self.c.request("GET", "/health", token=None)
        self.ok(r, "GET /health", (200,))
        self.st["alive"] = True
        status = pick(r.json if isinstance(r.json, dict) else {}, "status")
        self.s.warn(status in (None, "ok", "healthy", "up"), "health status field", repr(status))
        r = self.c.request("GET", "/api/v1/auth/providers", token=None)
        self.ok(r, "GET /api/v1/auth/providers", (200,))
        self.s.check(contains_value(r.json, "email") or bool(list(deep_find(r.json, "email"))),
                     "email/password provider advertised", r.body[:120].decode("utf-8", "replace"))
        self.s.check(b"client_secret" not in r.body.lower(), "providers response leaks no client secret")

    # -- 2. auth --------------------------------------------------------------
    def auth(self) -> None:
        body = {"email": self.email, "password": self.password, "display_name": "E2E Runner"}
        r = self.c.request("POST", "/api/v1/auth/register", json_body=body, token=None)
        self.ok(r, "register fresh user")
        access, refresh = token_from(r.json)
        if not access:  # some servers register without issuing a session
            r = self.c.request("POST", "/api/v1/auth/login", json_body={"email": self.email, "password": self.password},
                               token=None)
            access, refresh = token_from(r.json)
        dup = self.c.request("POST", "/api/v1/auth/register", json_body=body, token=None)
        self.s.check(dup.status in (400, 409, 422), "duplicate registration rejected", dup.brief())

        bad = self.c.request("POST", "/api/v1/auth/login", json_body={"email": self.email, "password": "wrong-" + self.password},
                             token=None)
        self.s.check(bad.status in (400, 401, 403), "wrong password rejected", bad.brief())
        r = self.c.request("POST", "/api/v1/auth/login",
                           json_body={"email": self.email.upper(), "password": self.password}, token=None)
        self.ok(r, "login (case-insensitive email)")
        access, refresh = token_from(r.json)
        self.s.check(bool(access) and access.count(".") == 2, "login returns JWT access token", hard=True)
        claims = jwt_claims(access)
        self.s.check(isinstance(claims.get("exp"), (int, float)) and claims["exp"] > time.time(),
                     "access token has future exp", str(claims.get("exp")))
        self.s.check(self.password not in json.dumps(claims), "JWT carries no password")
        self.s.check(bool(refresh), "login returns refresh token", hard=True)

        r = self.c.request("POST", "/api/v1/auth/refresh", json_body={"refresh_token": refresh}, token=None)
        self.ok(r, "refresh token exchange")
        new_access, new_refresh = token_from(r.json)
        self.s.check(bool(new_access), "refresh issues new access token", hard=True)
        if new_refresh and new_refresh != refresh:
            reuse = self.c.request("POST", "/api/v1/auth/refresh", json_body={"refresh_token": refresh}, token=None)
            self.s.warn(reuse.status in (400, 401, 403), "rotated refresh token cannot be replayed", reuse.brief())
        self.c.token = new_access
        self.st["refresh"] = new_refresh or refresh

        anon = self.c.request("GET", "/api/v1/auth/me", token=None)
        self.s.check(anon.status == 401, "GET /auth/me without token → 401", anon.brief())
        forged = self.c.request("GET", "/api/v1/auth/me", token=new_access[:-4] + "AAAA")
        self.s.check(forged.status == 401, "tampered JWT → 401", forged.brief())
        me = self.ok(self.c.request("GET", "/api/v1/auth/me"), "GET /auth/me")
        user = entity(me.json, "user")
        self.s.check(user.get("email") == self.email, "me.email matches", str(user.get("email")))
        self.s.check(not any(k in me.body.decode("utf-8", "replace").lower() for k in ("password_hash", "argon2")),
                     "me exposes no password hash")
        self.st["user_id"] = user.get("id")
        self.st["token"] = new_access

    # -- 3. catalog ------------------------------------------------------------
    def catalog(self) -> None:
        cl = self.create("client", ["/api/v1/clients"], {"name": "E2E Cliente Ñandú"}, "client")
        self.s.check(cl.get("name") == "E2E Cliente Ñandú", "client name keeps accents", cl.get("name", ""))

        proj = self.create("project", ["/api/v1/projects"],
                           {"name": "E2E Proyecto", "client_id": cl["id"], "color": "#165879", "icon": "code"}, "project")
        color = str(proj.get("color", ""))
        self.s.check(color.upper() == "#165879", "project keeps explicit ocean swatch", color)
        self.s.check(not hex_is_violet(color), "project color is not violet", color)
        self.s.check(proj.get("client_id") == cl["id"], "project linked to client")

        dflt = self.create("project", ["/api/v1/projects"], {"name": "E2E Default color"}, "project (server default color)")
        dcolor = str(dflt.get("color", ""))
        self.s.check(not hex_is_violet(dcolor), "server default project color is not violet/purple", dcolor)
        self.s.warn(dcolor.upper() in DESIGN_SWATCHES, "server default color is a DESIGN.md project swatch", dcolor)

        bad = self.c.request("POST", "/api/v1/projects", json_body={"name": "x", "color": "purple"})
        self.s.check(bad.status in (400, 422), "invalid color rejected", bad.brief())
        blank = self.c.request("POST", "/api/v1/projects", json_body={"name": "   "})
        self.s.check(blank.status in (400, 422), "blank project name rejected", blank.brief())

        task = self.create("task", ["/api/v1/tasks", f"/api/v1/projects/{proj['id']}/tasks"],
                           {"project_id": proj["id"], "name": "E2E Tarea"}, "task")
        self.s.check(task.get("project_id") == proj["id"], "task belongs to project")
        tag = self.create("tag", ["/api/v1/tags"], {"name": "e2e-foco", "color": "#315F4B"}, "tag")

        qa_body = {"name": "E2E Deep work", "description": "Wear quick start", "project_id": proj["id"],
                   "task_id": task["id"], "tag_ids": [tag["id"]], "color": "#165879", "icon": "🎯", "pinned_to_wear": True}
        qa = self.create("quick_activity", ["/api/v1/quick-activities", "/api/v1/quick_activities", "/api/v1/activities"],
                         qa_body, "quick activity")
        self.s.check(qa.get("pinned_to_wear") is True, "quick activity pinned_to_wear", str(qa.get("pinned_to_wear")))
        self.s.check(qa.get("tag_ids") == [tag["id"]], "quick activity keeps tag ids")

        rev = proj.get("revision")
        upd = self.patch(f"/api/v1/projects/{proj['id']}", {"name": "E2E Proyecto", "pinned": True, "revision": rev})
        self.ok(upd, "update project", (200,), hard=False)
        up = entity(upd.json, "project")
        if isinstance(rev, int) and isinstance(up.get("revision"), int):
            self.s.check(up["revision"] > rev, "project revision increments", f"{rev} → {up['revision']}")

        cat = self.c.first([("GET", "/api/v1/catalog"), ("GET", "/api/v1/projects")])
        self.ok(cat, "list catalog/projects", (200,), hard=False)
        self.s.check(contains_value(cat.json, proj["id"]), "catalog lists the new project")

        self.st.update(client=cl, project=proj, task=task, tag=tag, qa=qa)

    # -- 4. concurrent timers ----------------------------------------------------
    def _timer_action(self, entry_id: str, action: str) -> Response:
        return self.c.first([("POST", f"/api/v1/timers/{entry_id}/{action}", {}),
                             ("POST", f"/api/v1/entries/{entry_id}/{action}", {})])

    def timers(self) -> None:
        proj, task, tag = self.st["project"], self.st["task"], self.st["tag"]
        starts = [("POST", "/api/v1/timers"), ("POST", "/api/v1/timers/start")]
        a_body = {"description": "E2E Timer A", "project_id": proj["id"], "task_id": task["id"], "tag_ids": [tag["id"]]}
        b_body = {"description": "E2E Timer B", "project_id": proj["id"]}
        ra = self.c.first([s + (a_body,) for s in starts])
        self.ok(ra, "start timer A")
        rb = self.c.first([s + (b_body,) for s in starts])
        self.ok(rb, "start timer B")
        # Canonical start response: {"started": TimeEntry, "stopped": [TimeEntry]}.
        a, b = entity(ra.json, "started", "entry", "timer"), entity(rb.json, "started", "entry", "timer")
        self.s.check(isinstance(unwrap(ra.json).get("stopped"), list), "start reports stopped timers list")
        self.s.check(a.get("id") and b.get("id") and a["id"] != b["id"], "two distinct timers", hard=True)
        self.s.check(a.get("state") == "running" and b.get("state") == "running", "both start running",
                     f"A={a.get('state')} B={b.get('state')}")

        lst = self.ok(self.c.request("GET", "/api/v1/timers"), "GET /api/v1/timers", (200,))
        active = as_list(lst.json, "timers", "entries", "active")
        ids = {t.get("id") for t in active if isinstance(t, dict)}
        self.s.check({a["id"], b["id"]} <= ids, "both timers listed as active", f"{len(active)} active")

        time.sleep(1.2)
        pa = self._timer_action(a["id"], "pause")
        self.ok(pa, "pause timer A")
        self.s.check(entity(pa.json, "entry", "timer").get("state") == "paused", "A reports paused")
        active = as_list(self.c.request("GET", "/api/v1/timers").json, "timers", "entries", "active")
        sa, sb = find_by_id(active, a["id"]), find_by_id(active, b["id"])
        self.s.check(bool(sa) and sa.get("state") == "paused", "A listed as paused", str(sa and sa.get("state")))
        self.s.check(bool(sb) and sb.get("state") == "running", "B keeps running while A paused", str(sb and sb.get("state")))

        dup_pause = self._timer_action(a["id"], "pause")
        self.s.check(dup_pause.status in (400, 409, 422), "pausing a paused timer is rejected", dup_pause.brief())

        time.sleep(0.6)
        ru = self._timer_action(a["id"], "resume")
        self.ok(ru, "resume timer A")
        self.s.check(entity(ru.json, "entry", "timer").get("state") == "running", "A running again")
        time.sleep(1.1)

        stopped = {}
        for label, t in (("A", a), ("B", b)):
            r = self._timer_action(t["id"], "stop")
            self.ok(r, f"stop timer {label}")
            stopped[label] = entity(r.json, "entry", "timer")
        ea, eb = stopped["A"], stopped["B"]
        self.s.check(ea.get("state") == "completed" and eb.get("state") == "completed", "both completed")
        segs_a = ea.get("segments") or []
        self.s.check(len(segs_a) == 2, "A has 2 segments (pause gap excluded)", f"{len(segs_a)} segments")
        self.s.check(all(s.get("ended_at") for s in segs_a), "A segments all closed")
        self.s.check(ea.get("end_time") == (segs_a[-1].get("ended_at") if segs_a else None), "A end_time = last segment end")
        el_a, el_b = segments_elapsed_ms(ea), segments_elapsed_ms(eb)
        self.s.check(el_a > 0 and el_b > 0, "positive elapsed durations", f"A={el_a}ms B={el_b}ms")
        self.s.check(el_b > el_a, "B (never paused) elapsed > A", f"A={el_a}ms B={el_b}ms")
        span_a = ((parse_ts(ea.get("end_time")) or self.now) - (parse_ts(ea.get("start_time")) or self.now)).total_seconds() * 1000
        self.s.check(el_a < span_a, "A elapsed excludes paused gap", f"elapsed={el_a} span={span_a:.0f}")
        self.s.check(len(eb.get("segments") or []) == 1, "B has a single segment")

        left = as_list(self.c.request("GET", "/api/v1/timers").json, "timers", "entries", "active")
        self.s.check(not ({a["id"], b["id"]} & {t.get("id") for t in left if isinstance(t, dict)}),
                     "stopped timers leave the active list")
        again = self._timer_action(a["id"], "stop")
        self.s.check(again.status in (400, 409, 422), "stopping twice is rejected", again.brief())
        self.st["timer_a"] = ea

    # -- 5. manual + planned entries, conflicts, trash --------------------------
    def entries(self) -> None:
        proj, task, tag = self.st["project"], self.st["task"], self.st["tag"]
        start, end = self.now - timedelta(minutes=65), self.now - timedelta(minutes=5)
        body = {"description": "E2E manual block", "notes": "Notas de bitácora", "project_id": proj["id"],
                "task_id": task["id"], "tag_ids": [tag["id"]], "kind": "logged", "start_time": iso(start), "end_time": iso(end)}
        manual = self.create("entry", ["/api/v1/entries"], body, "manual logged entry")
        self.s.check(manual.get("state") == "completed" and manual.get("kind") == "logged", "manual entry is completed/logged")
        self.s.check(abs(segments_elapsed_ms(manual) - 3_600_000) < 1000, "manual entry spans 60 min",
                     f"{segments_elapsed_ms(manual)}ms")

        planned = self.create("entry", ["/api/v1/entries", "/api/v1/planned"],
                              dict(body, description="E2E planned block", kind="planned"), "planned entry")
        self.s.check(planned.get("kind") == "planned", "planned kind kept", str(planned.get("kind")))

        inverted = self.c.request("POST", "/api/v1/entries", json_body=dict(body, start_time=iso(end), end_time=iso(start)))
        self.s.check(inverted.status in (400, 422), "end before start rejected", inverted.brief())

        csv_entry = self.create("entry", ["/api/v1/entries"],
                                dict(body, description="=SUM(1,2)", notes="", start_time=iso(start - timedelta(minutes=30)),
                                     end_time=iso(start - timedelta(minutes=20)), tag_ids=[]), "formula-bait entry")

        got = self.ok(self.get_entry(manual["id"]), "GET entry by id", (200,))
        rev = entity(got.json, "entry").get("revision", manual.get("revision"))
        # Canonical optimistic concurrency: `expected_revision` in the PATCH body.
        upd = self.patch(f"/api/v1/entries/{manual['id']}",
                         {"description": "E2E manual block (edited)", "expected_revision": rev})
        self.ok(upd, "update entry with current revision", (200,))
        new_rev = entity(upd.json, "entry").get("revision")
        self.s.check(isinstance(new_rev, int) and isinstance(rev, int) and new_rev > rev, "revision increments",
                     f"{rev} → {new_rev}")
        stale = self.patch(f"/api/v1/entries/{manual['id']}", {"description": "stale write", "expected_revision": rev})
        self.s.check(stale.status == 409, "stale revision → 409 conflict", stale.brief())
        after = entity(self.get_entry(manual["id"]).json, "entry")
        self.s.check(after.get("description") == "E2E manual block (edited)", "conflicting write not applied",
                     str(after.get("description")))

        rng = self.range_query("/api/v1/entries")
        self.ok(rng, "list entries in range", (200,), hard=False)
        self.s.check(contains_value(rng.json, manual["id"]) and contains_value(rng.json, planned["id"]),
                     "range list contains logged + planned")

        # Soft delete → trash → restore (on a throwaway entry so later sections keep their data).
        doomed = self.create("entry", ["/api/v1/entries"],
                             dict(body, description="E2E doomed", start_time=iso(start - timedelta(hours=3)),
                                  end_time=iso(start - timedelta(hours=2))), "throwaway entry")
        d = self.c.request("DELETE", f"/api/v1/entries/{doomed['id']}")
        self.ok(d, "soft delete entry", (200, 202, 204))
        gone = self.get_entry(doomed["id"])
        self.s.check(gone.status in (404, 410) or bool(entity(gone.json, "entry").get("deleted_at")),
                     "deleted entry hidden or marked deleted", gone.brief())
        trash = self.ok(self.c.request("GET", "/api/v1/trash"), "GET /api/v1/trash", (200,))
        self.s.check(contains_value(trash.json, doomed["id"]), "trash lists deleted entry")
        rs = self.c.first([("POST", f"/api/v1/trash/{doomed['id']}/restore", {}),
                           ("POST", f"/api/v1/trash/entries/{doomed['id']}/restore", {}),
                           ("POST", f"/api/v1/entries/{doomed['id']}/restore", {}),
                           ("POST", "/api/v1/trash/restore", {"id": doomed["id"], "kind": "entry", "entity": "entry"})])
        self.ok(rs, "restore from trash", (200, 201, 204))
        back = self.get_entry(doomed["id"])
        self.s.check(back.status == 200 and not entity(back.json, "entry").get("deleted_at"), "restored entry is live",
                     back.brief())
        trash2 = self.c.request("GET", "/api/v1/trash")
        self.s.check(not contains_value(trash2.json, doomed["id"]), "restored entry left trash")

        self.st.update(manual=manual, planned=planned, csv_entry=csv_entry)

    # -- 6. Bitácora & attachments -----------------------------------------------
    def attachments(self) -> None:
        entry, proj = self.st["manual"], self.st["project"]
        files = [("cw-e2e.png", "image/png", png_bytes(), "image/png"),
                 ("bitácora.txt", "text/plain", "Bitácora e2e — nota de prueba\n".encode("utf-8"), "text/plain"),
                 ("evil.svg", "image/svg+xml", b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
                  "application/octet-stream")]
        saved = []
        for name, declared, data, expect_mime in files:
            body, ctype = multipart({}, [("file", name, declared, data)])
            r = self.c.request("POST", f"/api/v1/entries/{entry['id']}/attachments", body=body,
                               headers={"Content-Type": ctype})
            self.ok(r, f"upload {name}")
            meta = entity(r.json, "attachment")
            if isinstance(unwrap(r.json), list):
                meta = unwrap(r.json)[0]
            self.s.check(meta.get("sha256") == hashlib.sha256(data).hexdigest(), f"{name} sha256 matches",
                         str(meta.get("sha256"))[:16])
            mime = str(meta.get("mime_type", ""))
            self.s.check(mime.split(";")[0].strip() == expect_mime, f"{name} sniffed MIME = {expect_mime}", mime)
            self.s.check(meta.get("size") == len(data), f"{name} size recorded", str(meta.get("size")))
            saved.append((meta, data))

        png_meta, png = saved[0]
        content = self.c.request("GET", f"/api/v1/attachments/{png_meta['id']}/content")
        self.ok(content, "download PNG content", (200,))
        self.s.check(content.body == png, "downloaded bytes identical")
        self.s.check(content.header("x-content-type-options").lower() == "nosniff", "nosniff header on content",
                     content.header("x-content-type-options"))
        svg = self.c.request("GET", f"/api/v1/attachments/{saved[2][0]['id']}/content")
        self.s.check(svg.status != 200 or "image/svg" not in svg.header("content-type"), "active SVG never served inline",
                     svg.header("content-type"))

        listed = self.c.request("GET", f"/api/v1/entries/{entry['id']}/attachments")
        self.s.check(listed.status == 200 and contains_value(listed.json, png_meta["id"]), "entry lists attachments",
                     listed.brief())

        journal = self.ok(self.range_query(f"/api/v1/projects/{proj['id']}/journal"), "GET project journal", (200,))
        self.s.check(contains_value(journal.json, entry["id"]), "journal includes the entry")
        self.s.check(contains_value(journal.json, png_meta["id"]), "journal includes the PNG attachment")

        d = self.c.request("DELETE", f"/api/v1/attachments/{png_meta['id']}")
        self.ok(d, "soft delete attachment", (200, 202, 204))
        gone = self.c.request("GET", f"/api/v1/attachments/{png_meta['id']}/content")
        self.s.check(gone.status in (404, 410), "deleted attachment content hidden", gone.brief())
        j2 = self.range_query(f"/api/v1/projects/{proj['id']}/journal")
        self.s.check(not contains_value(j2.json, png_meta["id"]), "journal hides deleted attachment")
        rs = self.c.first([("POST", f"/api/v1/attachments/{png_meta['id']}/restore", {}),
                           ("POST", f"/api/v1/trash/{png_meta['id']}/restore", {}),
                           ("POST", "/api/v1/trash/restore", {"id": png_meta["id"], "kind": "attachment",
                                                              "entity": "attachment"})])
        self.ok(rs, "restore attachment", (200, 201, 204))
        back = self.c.request("GET", f"/api/v1/attachments/{png_meta['id']}/content")
        self.s.check(back.status == 200 and back.body == png, "restored attachment downloadable again", back.brief())

        empty, ctype = multipart({}, [("file", "empty.txt", "text/plain", b"")])
        r = self.c.request("POST", f"/api/v1/entries/{entry['id']}/attachments", body=empty, headers={"Content-Type": ctype})
        self.s.check(r.status in (400, 422), "empty upload rejected", r.brief())
        anon = self.c.request("GET", f"/api/v1/attachments/{png_meta['id']}/content", token=None)
        self.s.check(anon.status == 401, "attachment content requires auth", anon.brief())
        self.st["attachment"] = png_meta

    # -- 7. goals ------------------------------------------------------------------
    def goals(self) -> None:
        proj = self.st["project"]
        body = {"name": "E2E semanal", "target_seconds": 3600, "period": "weekly",
                "scope": {"type": "project", "id": proj["id"]}}
        goal = self.create("goal", ["/api/v1/goals"], body, "weekly project goal")
        self.s.check(goal.get("period") == "weekly", "goal period weekly")
        self.s.check(pick(goal.get("scope") or {}, "id") == proj["id"], "goal scoped to project")
        bad = self.c.request("POST", "/api/v1/goals", json_body=dict(body, target_seconds=0))
        self.s.check(bad.status in (400, 422), "zero target rejected", bad.brief())

        r = self.ok(self.c.first([("GET", "/api/v1/goals/progress"), ("GET", f"/api/v1/goals/{goal['id']}/progress")]),
                    "GET goals progress", (200,))
        items = as_list(r.json, "progress", "goals")
        prog = next((p for p in items if isinstance(p, dict) and goal["id"] in (p.get("goal_id"), p.get("id"))), None)
        if prog is None and isinstance(unwrap(r.json), dict) and unwrap(r.json).get("goal_id") == goal["id"]:
            prog = unwrap(r.json)
        self.s.check(prog is not None, "progress row for new goal", hard=True)
        prog = prog.get("progress", prog) if isinstance(prog.get("progress"), dict) else prog
        actual, target, ratio = prog.get("actual_seconds"), prog.get("target_seconds"), prog.get("progress_ratio")
        self.s.check(isinstance(actual, int) and actual > 0, "actual_seconds counts logged time", str(actual))
        self.s.check(actual is None or actual >= 3000 or self.now.weekday() == 0,
                     "actual_seconds includes the 60-min manual block", str(actual))
        self.s.check(target == 3600, "target_seconds echoed", str(target))
        if isinstance(ratio, (int, float)) and isinstance(actual, int):
            raw = actual / 3600
            self.s.check(abs(ratio - raw) < 0.02 or abs(ratio - min(1.0, raw)) < 0.02, "progress_ratio = actual/target",
                         f"{ratio:.3f} vs {raw:.3f}")
        else:
            self.s.check(False, "progress_ratio numeric", repr(ratio))
        pacing = prog.get("pacing_status")
        self.s.check(pacing in ("ahead", "on_track", "behind", "met"), "pacing_status valid", repr(pacing))
        if isinstance(actual, int) and actual >= 3600:
            self.s.check(pacing == "met", "met takes precedence at 100%", repr(pacing))
        self.s.check(isinstance(prog.get("current_streak"), int) and prog["current_streak"] >= 0, "current_streak int ≥ 0",
                     repr(prog.get("current_streak")))
        self.s.warn(isinstance(prog.get("best_streak"), int) and prog.get("best_streak", -1) >= prog.get("current_streak", 0),
                    "best_streak ≥ current_streak", repr(prog.get("best_streak")))
        self.s.check(bool(prog.get("period_start")) and bool(prog.get("period_end")), "period boundaries labelled")
        self.st["goal"] = goal

    # -- 8. reports ------------------------------------------------------------------
    def reports(self) -> None:
        proj, manual, planned = self.st["project"], self.st["manual"], self.st["planned"]
        r = self.ok(self.range_query("/api/v1/reports/analytics"), "GET reports/analytics", (200,))
        rep = unwrap(r.json) if isinstance(unwrap(r.json), dict) else {}
        deep = pick(rep, "deep_work_seconds")
        if deep is None:
            deep = next(iter(deep_find(rep, "deep_work_seconds")), None)
        self.s.check(isinstance(deep, (int, float)) and deep >= 1800, "deep_work_seconds counts the 60-min block", repr(deep))

        heat = rep.get("heatmap")
        if isinstance(heat, dict):
            heat = pick(heat, "cells", "grid", "values", "rows", default=heat)
        shape = "unknown"
        ok_heat = False
        if isinstance(heat, list) and len(heat) == 7 and all(isinstance(row, list) and len(row) == 24 for row in heat):
            ok_heat, shape = True, "7x24 grid"
        elif isinstance(heat, list) and len(heat) == 7 and all(isinstance(row, dict) for row in heat):
            hours = [pick(row, "hours", "values", "cells") for row in heat]
            ok_heat = all(isinstance(h, list) and len(h) == 24 for h in hours)
            shape = "7 rows of 24 hours"
        elif isinstance(heat, list) and len(heat) == 168:
            ok_heat, shape = True, "168 flat cells"
        elif isinstance(heat, list) and heat and isinstance(heat[0], dict):
            keys = {(pick(c, "weekday", "day", "dow"), pick(c, "hour")) for c in heat}
            ok_heat = all(0 <= (d or 0) <= 6 and 0 <= (h or 0) <= 23 for d, h in keys)
            shape = f"{len(heat)} sparse cells"
        self.s.check(ok_heat, "heatmap is weekday×hour (7×24)", shape)

        adh = pick(rep, "planned_adherence_ratio")
        if adh is None:
            adh = next(iter(deep_find(rep, "planned_adherence_ratio")), None)
        self.s.check(isinstance(adh, (int, float)) and 0 < adh <= 1.0001, "planned_adherence_ratio in (0,1]", repr(adh))
        self.s.warn(isinstance(adh, (int, float)) and adh >= 0.95, "matching plan/log blocks adhere ≈100%", repr(adh))
        breakdown = pick(rep, "projects", "by_project", "project_breakdown", "project_totals")
        self.s.check(contains_value(breakdown if breakdown is not None else rep, proj["id"]), "project breakdown includes project")
        self.s.check(not re.search(rb"(billable|hourly_rate|\brate\b|amount|currency)", r.body.lower()),
                     "report carries no billing/rate fields")

        csv_r = self.range_query("/api/v1/reports/export.csv")
        self.ok(csv_r, "download export.csv", (200,))
        self.s.check("csv" in csv_r.header("content-type").lower(), "CSV content-type", csv_r.header("content-type"))
        text = csv_r.body.decode("utf-8-sig", "replace")
        rows = list(csv.reader(io.StringIO(text)))
        self.s.check(len(rows) >= 2, "CSV has header + rows", f"{len(rows)} rows")
        cells = [c for row in rows for c in row if "SUM(1,2)" in c]
        self.s.check(bool(cells), "formula-bait row exported", str(len(cells)))
        self.s.check(bool(cells) and all(c.startswith("'=") for c in cells),
                     "'=SUM(1,2)' neutralised with leading quote", repr(cells[:1]))
        dangerous = [c for row in rows[1:] for c in row if c[:1] in ("=", "@", "\t", "\r")]
        self.s.check(not dangerous, "no CSV cell starts with = @ TAB CR", repr(dangerous[:2]))
        self.s.check(contains_value(rows, manual.get("id")) or any("E2E manual block" in c for row in rows for c in row),
                     "CSV includes logged entry")
        header = ",".join(rows[0]).lower() if rows else ""
        self.s.check(not re.search(r"rate|amount|billable|password|token", header), "CSV header has no billing/secret columns",
                     header[:80])
        self.s.warn(not any("E2E planned block" in c for row in rows for c in row) or "kind" in header,
                    "planned rows distinguishable in CSV")
        _ = planned

    # -- 9. delta sync -----------------------------------------------------------------
    def sync(self) -> None:
        # Canonical delta-sync contract (tracker_core::sync): pull {since_seq, limit} →
        # {changes[{seq, entity_type, entity_id, revision, deleted, payload, updated_at}], next_seq, has_more};
        # push {client_id, changes[{change_id, entity_type, entity_id, base_revision, deleted, payload, updated_at}]}
        # → {results[{status}], conflicts, server_seq}.
        r = self.ok(self.c.request("POST", "/api/v1/sync/pull", json_body={"since_seq": 0, "limit": 1000}),
                    "sync pull from 0", (200,))
        body = unwrap(r.json) if isinstance(unwrap(r.json), dict) else {}
        changes = as_list(body, "changes")
        seqs = [c.get("seq") for c in changes if isinstance(c, dict) and isinstance(c.get("seq"), int)]
        self.s.check(len(changes) > 0, "pull returns this user's changes", f"{len(changes)} changes")
        self.s.check(len(seqs) == len(changes), "every change carries seq")
        self.s.check(all(b > a for a, b in zip(seqs, seqs[1:])), "seq strictly monotonic")
        cursor = pick(body, "next_seq")
        self.s.check(isinstance(cursor, int) and (not seqs or cursor >= max(seqs)), "pull cursor (next_seq) ≥ max change seq",
                     f"cursor={cursor} max={max(seqs) if seqs else None}")
        self.s.check(contains_value(changes, self.st["project"]["id"]), "pull includes created project")
        settings_rec = next((c for c in changes if isinstance(c, dict) and c.get("entity_type") == "settings"), None)
        self.s.check(bool(settings_rec) and isinstance(settings_rec.get("payload"), dict)
                     and "workspace_name" in settings_rec["payload"] and "user_id" not in settings_rec["payload"],
                     "settings sync payload is bare UserSettings", json.dumps(settings_rec)[:120] if settings_rec else "")

        tag_id, now = str(uuid.uuid4()), iso(datetime.now(timezone.utc))
        record = {"id": tag_id, "name": "e2e-sync-push", "color": "#006462",
                  "archived": False, "revision": 1, "updated_at": now, "deleted_at": None}
        change_id = str(uuid.uuid4())
        change = {"change_id": change_id, "entity_type": "tag", "entity_id": tag_id, "base_revision": None,
                  "deleted": False, "payload": record, "updated_at": now}
        push_body = {"client_id": "e2e-" + str(uuid.uuid4()), "changes": [change]}
        push = self.c.request("POST", "/api/v1/sync/push", json_body=push_body)
        self.ok(push, "sync push client change", (200, 201))
        pb = unwrap(push.json) if isinstance(unwrap(push.json), dict) else {}
        results = as_list(pb, "results")
        conflicts = as_list(pb, "conflicts")
        self.s.check(len(results) == 1 and results[0].get("status") == "applied" and not conflicts,
                     "push applied without conflict", json.dumps(pb)[:120])
        replay = self.c.request("POST", "/api/v1/sync/push", json_body=push_body)
        rb = unwrap(replay.json) if isinstance(unwrap(replay.json), dict) else {}
        self.s.check(replay.status == 200 and as_list(rb, "results") == results,
                     "replayed change_id returns the original result", json.dumps(rb)[:120])

        nxt = self.c.request("POST", "/api/v1/sync/pull", json_body={"since_seq": cursor if isinstance(cursor, int) else 0})
        self.ok(nxt, "incremental pull", (200,))
        nb = unwrap(nxt.json) if isinstance(unwrap(nxt.json), dict) else {}
        new_changes = as_list(nb, "changes")
        self.s.check(contains_value(new_changes, tag_id), "pushed tag reflected on next pull")
        new_seqs = [c.get("seq") for c in new_changes if isinstance(c, dict)]
        self.s.check(all(isinstance(s, int) and s > (cursor or 0) for s in new_seqs), "incremental pull only returns seq > cursor")
        tags = self.c.first([("GET", "/api/v1/tags"), ("GET", "/api/v1/catalog")])
        self.s.check(contains_value(tags.json, tag_id), "pushed tag visible through REST")

    # -- 10. Wear OS ---------------------------------------------------------------------
    def wear(self) -> None:
        qa = self.st["qa"]
        r = self.c.request("POST", "/api/v1/auth/wear-pair/create", json_body={})
        self.ok(r, "create wear pairing code")
        pair = unwrap(r.json) if isinstance(unwrap(r.json), dict) else {}
        code = pick(pair, "code", "pairing_code")
        self.s.check(isinstance(code, str) and re.fullmatch(r"\d{6}", code) is not None,
                     "six-digit string code (leading zeros preserved)", repr(code), hard=True)
        self.s.check(bool(pick(pair, "expires_at", "expires_in")), "pairing code has expiry")

        wrong = "%06d" % ((int(code) + 1) % 1_000_000)
        bad = self.c.request("POST", "/api/v1/auth/wear-pair/exchange", json_body={"code": wrong, "device_name": "e2e"}, token=None)
        self.s.check(bad.status in (400, 401, 403, 404, 410), "wrong code rejected", bad.brief())
        ex = self.c.request("POST", "/api/v1/auth/wear-pair/exchange",
                            json_body={"code": code, "device_name": "E2E Pixel Watch"}, token=None)
        self.ok(ex, "exchange code for watch JWT")
        watch, _ = token_from(ex.json)
        self.s.check(bool(watch) and watch.count(".") == 2, "watch JWT issued", hard=True)
        replay = self.c.request("POST", "/api/v1/auth/wear-pair/exchange", json_body={"code": code, "device_name": "x"}, token=None)
        self.s.check(replay.status in (400, 401, 403, 404, 410), "pairing code is single-use", replay.brief())
        self.s.check(code not in json.dumps(jwt_claims(watch)), "watch JWT does not embed the code")

        snap = self.c.request("GET", "/api/v1/wear/snapshot", token=watch)
        self.ok(snap, "GET wear snapshot (watch JWT)", (200,))
        self.s.check(len(snap.body) < 8192, "snapshot payload < 8 KB", f"{len(snap.body)} bytes")
        self.s.check(contains_value(snap.json, qa["id"]), "snapshot lists pinned quick activity")
        self.s.check(not re.search(rb"(email|password|refresh_token)", snap.body.lower()), "snapshot carries no account secrets")
        anon = self.c.request("GET", "/api/v1/wear/snapshot", token=None)
        self.s.check(anon.status == 401, "snapshot requires auth", anon.brief())
        scoped = self.c.request("GET", "/api/v1/backup", token=watch)
        self.s.warn(scoped.status in (401, 403), "watch JWT cannot pull a full backup", scoped.brief())

        def act(action: str, **extra) -> Response:
            return self.c.request("POST", "/api/v1/wear/action", token=watch, json_body=dict({"action": action}, **extra))

        snap_body = unwrap(snap.json) if isinstance(unwrap(snap.json), dict) else {}
        self.s.check(snap_body.get("v") == 1 and isinstance(snap_body.get("server_time_ms"), int)
                     and isinstance(snap_body.get("today_total_ms"), int)
                     and isinstance(snap_body.get("goals_summary"), list)
                     and isinstance(snap_body.get("acked_action_ids"), list)
                     and "daily_goal_target_ms" in snap_body,
                     "snapshot carries the canonical v1 fields", ",".join(sorted(snap_body)))

        action_id = str(uuid.uuid4())
        st = act("start", quick_activity_id=qa["id"], client_action_id=action_id)
        self.ok(st, "wear action start")
        st_body = unwrap(st.json) if isinstance(unwrap(st.json), dict) else {}
        timers = as_list(st_body, "active_timers")
        mine = next((t for t in timers if isinstance(t, dict) and t.get("client_ref") == action_id), {})
        self.s.check(bool(mine) and mine.get("entry_id") == mine.get("id") and mine.get("name") == mine.get("title")
                     and isinstance(mine.get("elapsed_ms"), int) and mine.get("quick_activity_id") == qa["id"],
                     "wear timer has canonical fields", json.dumps(mine)[:160])
        self.s.check(action_id in (st_body.get("acked_action_ids") or []), "start acknowledged in acked_action_ids")
        replay_hdr = self.c.request("POST", "/api/v1/wear/action", token=watch,
                                    json_body={"action": "start", "quick_activity_id": qa["id"]},
                                    headers={"Idempotency-Key": action_id})
        rt = as_list(unwrap(replay_hdr.json) if isinstance(unwrap(replay_hdr.json), dict) else {}, "active_timers")
        self.s.check(replay_hdr.status == 200 and len(rt) == len(timers),
                     "replayed Idempotency-Key returns 200 without a duplicate timer", replay_hdr.brief())
        entry_id = None
        for key in ("entry_id", "timer_id"):
            entry_id = entry_id or next(iter(deep_find(st.json, key)), None)
        if not entry_id:
            e = entity(st.json, "entry", "timer")
            entry_id = e.get("id") if e.get("quick_activity_id") == qa["id"] or "state" in e else None
        if not entry_id:
            snap2 = self.c.request("GET", "/api/v1/wear/snapshot", token=watch).json
            for t in as_list(snap2, "timers", "active", "entries"):
                if isinstance(t, dict) and t.get("quick_activity_id") == qa["id"]:
                    entry_id = t.get("id") or t.get("entry_id")
        self.s.check(bool(entry_id), "start yields a timer id", hard=True)

        e = entity(self.get_entry(entry_id).json, "entry")
        self.s.check(e.get("state") == "running" and e.get("project_id") == qa["project_id"],
                     "watch start applies quick activity fields", f"state={e.get('state')}")
        time.sleep(1.1)
        for action, expect in (("pause", "paused"), ("resume", "running")):
            r = act(action, entry_id=entry_id)
            self.ok(r, f"wear action {action}", (200, 201, 202))
            state = entity(self.get_entry(entry_id).json, "entry").get("state")
            self.s.check(state == expect, f"entry {expect} after {action}", str(state))

        before = segments_elapsed_ms(entity(self.get_entry(entry_id).json, "entry"))
        adj = act("adjust", entry_client_ref=action_id, adjust_delta_secs=-1)
        self.ok(adj, "wear action adjust (by entry_client_ref)", (200,))
        after = entity(self.get_entry(entry_id).json, "entry")
        self.s.check(after.get("state") in ("running", "paused"), "adjust keeps timer active", str(after.get("state")))
        self.s.check(segments_elapsed_ms(after) >= 0 and before >= 0, "adjust leaves non-negative elapsed")
        zero = act("adjust", entry_id=entry_id, adjust_delta_secs=0)
        self.s.check(zero.status == 422, "zero adjust rejected", zero.brief())
        huge = act("adjust", entry_id=entry_id, adjust_delta_secs=86_401)
        self.s.check(huge.status == 422, "adjust beyond ±1 day rejected", huge.brief())

        time.sleep(0.5)
        r = act("stop", entry_id=entry_id)
        self.ok(r, "wear action stop", (200, 201, 202))
        final = entity(self.get_entry(entry_id).json, "entry")
        self.s.check(final.get("state") == "completed", "entry completed after watch stop", str(final.get("state")))
        self.s.check(segments_elapsed_ms(final) > 0, "watch timer has positive elapsed", f"{segments_elapsed_ms(final)}ms")
        self.s.check(len(final.get("segments") or []) >= 2, "pause/resume produced segments",
                     f"{len(final.get('segments') or [])}")
        bogus = act("explode", entry_id=entry_id)
        self.s.check(bogus.status in (400, 422), "unknown wear action rejected", bogus.brief())
        self.st["wear_entry"] = entry_id

    # -- 11. backup ------------------------------------------------------------------------
    def backup(self) -> None:
        r = self.ok(self.c.request("GET", "/api/v1/backup"), "GET /api/v1/backup", (200,))
        self.s.check(r.json is not None, "backup is JSON", r.header("content-type"))
        for key, label in (("project", "project"), ("manual", "manual entry"), ("goal", "goal"), ("qa", "quick activity")):
            obj = self.st.get(key)
            if obj:
                self.s.check(contains_value(r.json, obj["id"]), f"backup contains {label}")
        if self.st.get("attachment"):
            self.s.check(contains_value(r.json, self.st["attachment"]["id"]), "backup contains attachment metadata")
        low = r.body.lower()
        self.s.check(b"password_hash" not in low and self.password.encode().lower() not in low and b"$argon2" not in low,
                     "backup holds no credentials")
        self.s.check(not self.st.get("refresh") or self.st["refresh"].encode() not in r.body, "backup holds no refresh token")
        other = self.c.request("GET", "/api/v1/backup", token=None)
        self.s.check(other.status == 401, "backup requires auth", other.brief())

    # -------------------------------------------------------------------------
    def run(self) -> None:
        s = self.s
        s.run("1 health", self.health)
        s.run("2 auth", self.auth, needs=("alive",))
        s.run("3 catalog", self.catalog, needs=("token",))
        s.run("4 timers", self.timers, needs=("project", "task", "tag"))
        s.run("5 entries", self.entries, needs=("project", "task", "tag"))
        s.run("6 bitácora", self.attachments, needs=("manual",))
        s.run("7 goals", self.goals, needs=("manual",))
        s.run("8 reports", self.reports, needs=("manual", "planned", "csv_entry"))
        s.run("9 sync", self.sync, needs=("project",))
        s.run("10 wear", self.wear, needs=("qa",))
        s.run("11 backup", self.backup, needs=("token",))


def main() -> int:
    ap = argparse.ArgumentParser(description="ChronoWeave tracker-server end-to-end verification")
    ap.add_argument("--base-url", default=os.environ.get("CW_BASE_URL", "http://127.0.0.1:4311"))
    ap.add_argument("--timeout", type=float, default=20.0, help="per-request timeout in seconds")
    ap.add_argument("--password", default=None, help="password for the throwaway account (random by default)")
    ap.add_argument("--json-report", default=None, help="also write results as JSON to this path")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args()

    password = args.password or ("Cw-e2e-" + uuid.uuid4().hex[:16] + "!")
    suite = Suite(args.verbose)
    client = Client(args.base_url, args.timeout, args.verbose)
    scenario = E2E(client, suite, password)
    print(f"ChronoWeave API e2e → {args.base_url}  (user {scenario.email})", flush=True)
    t0 = time.monotonic()
    try:
        scenario.run()
    except (ConnectionError, OSError) as exc:
        suite.section = "connect"
        suite.record(FAIL, "server reachable", f"{type(exc).__name__}: {exc}")
    print()
    print(suite.table())
    print(f"\n{len(suite.rows)} checks in {time.monotonic() - t0:.1f}s → {'FAILED' if suite.failed else 'ALL PASS'}")
    if args.json_report:
        with open(args.json_report, "w", encoding="utf-8") as fh:
            json.dump({"base_url": args.base_url, "email": scenario.email, "rows": suite.rows,
                       "failed": suite.failed}, fh, indent=2, ensure_ascii=False)
    return 1 if suite.failed else 0


if __name__ == "__main__":
    sys.exit(main())
