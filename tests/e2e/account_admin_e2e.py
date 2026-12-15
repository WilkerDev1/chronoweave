#!/usr/bin/env python3
"""ChronoWeave account manager & privacy-preserving admin E2E verification.

Zero dependencies (stdlib only, Python 3.8+). Run against a fresh server:

    python3 tests/e2e/account_admin_e2e.py --base-url http://127.0.0.1:4311

or against a server that already has accounts, signing in as an existing
administrator:

    python3 tests/e2e/account_admin_e2e.py --base-url http://10.0.0.88:4311 \\
        --admin-email admin@example.com --admin-password '...'

Covered lifecycle:

1. bootstrap — first account becomes administrator; a second account does not
   and gets 403 on every admin route.
2. self-service — profile, connected devices (web/desktop/Wear sessions),
   revoking a device, changing the password with "sign out other devices".
3. admin — aggregate counts without leaking content (hard privacy assertion
   on the raw JSON), registration toggle, disable/enable, password reset
   with a server-enforced forced change (403 password_change_required),
   wrong current password -> 422 invalid_password, last-admin lockout,
   cascading delete, self-delete.

The script creates `cw-admin-e2e-<hex>@example.com` accounts and deletes the
normal ones it creates. The bootstrap admin it registers on a fresh server
cannot be deleted by design (it is the last admin). The initial
`registration_open` value is restored at the end.

Exit code is 0 only when every check passes; WARN rows are advisory.
"""
from __future__ import annotations

import argparse
import http.client
import io
import json
import os
import struct
import sys
import time
import traceback
import uuid
import zlib
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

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
        w_chk = min(62, max([len("Check")] + [len(r["check"]) for r in self.rows]))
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
    def __init__(self, status: int, body: bytes, path: str) -> None:
        self.status = status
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
    def obj(self) -> dict:
        return self.json if isinstance(self.json, dict) else {}

    @property
    def text(self) -> str:
        return self.body.decode("utf-8", "replace") if self.body else ""

    @property
    def error_code(self):
        err = self.obj.get("error")
        return err.get("code") if isinstance(err, dict) else self.obj.get("code")

    def brief(self) -> str:
        return f"{self.status} {self.path} {self.text[:160]}"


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

    def request(self, method: str, path: str, *, token: str | None = None, json_body=None,
                body: bytes | None = None, headers: dict | None = None) -> Response:
        hdrs = {"Accept": "application/json", "User-Agent": "chronoweave-account-e2e/1"}
        if json_body is not None:
            body = json.dumps(json_body).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        if token:
            hdrs["Authorization"] = f"Bearer {token}"
        hdrs.update(headers or {})
        cls = http.client.HTTPSConnection if self.scheme == "https" else http.client.HTTPConnection
        conn = cls(self.host, self.port, timeout=self.timeout)
        try:
            t0 = time.monotonic()
            conn.request(method, self.prefix + "/api/v1" + path, body=body, headers=hdrs)
            resp = conn.getresponse()
            data = resp.read()
            if self.verbose:
                print(f"    -> {method} /api/v1{path} {resp.status} {len(data)}B "
                      f"{1000 * (time.monotonic() - t0):.0f}ms")
            return Response(resp.status, data, f"{method} {path}")
        finally:
            conn.close()


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def png_bytes() -> bytes:
    """A real 2x2 RGB PNG in ChronoWeave copper (#943B20)."""
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    row = b"\x00" + bytes([0x94, 0x3B, 0x20]) * 2
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(row * 2)) + chunk(b"IEND", b""))


def multipart(filename: str, ctype: str, data: bytes) -> tuple[bytes, str]:
    boundary = "----cw-acc-e2e-" + uuid.uuid4().hex
    out = io.BytesIO()
    out.write(f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
              f"Content-Type: {ctype}\r\n\r\n".encode())
    out.write(data + b"\r\n")
    out.write(f"--{boundary}--\r\n".encode())
    return out.getvalue(), f"multipart/form-data; boundary={boundary}"


def find_by(items, key: str, value):
    for it in items or []:
        if isinstance(it, dict) and it.get(key) == value:
            return it
    return None


class Account:
    """An account's credentials plus the sessions the scenario holds for it."""

    def __init__(self, label: str, email: str, password: str) -> None:
        self.label = label
        self.email = email
        self.password = password
        self.id: str | None = None
        self.token: str | None = None  # the "current" access token
        self.refresh: str | None = None
        self.user: dict = {}


# ---------------------------------------------------------------------------
# The scenario
# ---------------------------------------------------------------------------

SECRET_PROJECT = "Proyecto Privado Secreto XYZ"
SECRET_NOTE = "Nota confidencial 999"
SECRET_DESCRIPTION = "Descripcion reservada 4242"


class AccountAdminE2E:
    def __init__(self, client: Client, suite: Suite, admin_email: str | None, admin_password: str | None) -> None:
        self.c = client
        self.s = suite
        self.st = suite.state
        run = uuid.uuid4().hex[:10]
        self.run_id = run
        self.secret_file = f"adjunto-secreto-{run}.png"

        def pw() -> str:
            return "Cw-acc-" + uuid.uuid4().hex[:16] + "!"

        self.admin_given = bool(admin_email and admin_password)
        self.a = Account("A", admin_email or f"cw-admin-e2e-{run}-a@example.com", admin_password or pw())
        self.b = Account("B", f"cw-admin-e2e-{run}-b@example.com", pw())
        self.cc = Account("C", f"cw-admin-e2e-{run}-c@example.com", pw())
        self.initial_registration_open: bool | None = None

    # -- low-level helpers ---------------------------------------------------
    def ok(self, resp: Response, name: str, codes=(200, 201), hard: bool = True) -> Response:
        self.s.check(resp.status in codes, name, resp.brief(), hard=hard)
        return resp

    def login(self, acct: Account, password: str | None = None, device_name: str | None = None,
              device_kind: str | None = None) -> Response:
        body = {"email": acct.email, "password": password if password is not None else acct.password}
        if device_name:
            body["device_name"] = device_name
        if device_kind:
            body["device_kind"] = device_kind
        return self.c.request("POST", "/auth/login", json_body=body)

    def register(self, acct: Account, display_name: str) -> Response:
        return self.c.request("POST", "/auth/register", json_body={
            "email": acct.email, "password": acct.password, "display_name": display_name,
            "timezone": "Europe/Madrid", "device_name": f"E2E {acct.label} navegador", "device_kind": "web"})

    def adopt(self, acct: Account, resp: Response) -> None:
        o = resp.obj
        acct.token = o.get("access_token")
        acct.refresh = o.get("refresh_token")
        acct.user = o.get("user") or {}
        acct.id = acct.user.get("id") or acct.id

    def me(self, token: str | None) -> Response:
        return self.c.request("GET", "/auth/me", token=token)

    def providers(self) -> dict:
        r = self.c.request("GET", "/auth/providers")
        self.ok(r, "GET /auth/providers", (200,))
        return r.obj

    def admin_users(self) -> Response:
        return self.c.request("GET", "/admin/users", token=self.a.token)

    def admin_patch(self, user_id: str, body: dict, token: str | None = None) -> Response:
        return self.c.request("PATCH", f"/admin/users/{user_id}", token=token or self.a.token, json_body=body)

    def set_registration(self, open_: bool) -> Response:
        return self.c.request("PATCH", "/admin/config", token=self.a.token, json_body={"registration_open": open_})

    # -- 0. reachability -----------------------------------------------------
    def health(self) -> None:
        prov = self.providers()
        self.s.check(isinstance(prov.get("registration_open"), bool), "providers advertise registration_open",
                     json.dumps(prov)[:120], hard=True)
        self.initial_registration_open = prov["registration_open"]
        self.st["alive"] = True

    # -- 1. bootstrap & registration control ---------------------------------
    def bootstrap(self) -> None:
        a, b = self.a, self.b
        if self.admin_given:
            r = self.login(a, device_name="E2E admin", device_kind="desktop")
            self.ok(r, "admin login (--admin-email)", (200,))
            self.adopt(a, r)
            self.s.check(a.user.get("is_admin") is True, "given account is admin", str(a.user.get("is_admin")),
                         hard=True)
        else:
            r = self.register(a, "E2E Admin A")
            if r.status == 403:
                self.s.check(False, "register user A on a fresh server",
                             "registration closed — server is not empty; pass --admin-email/--admin-password",
                             hard=True)
            self.ok(r, "register user A", (201, 200))
            self.adopt(a, r)
            if a.user.get("is_admin") is not True:
                self.s.check(False, "first user is admin (fresh DB)",
                             "user A is not admin: the server already has accounts or CHRONOWEAVE_ADMIN_EMAIL "
                             "is set — rerun with --admin-email/--admin-password", hard=True)
            self.s.check(True, "first user is admin (fresh DB)")
        self.s.check(bool(a.token) and bool(a.id), "admin has token and id", hard=True)
        self.st["admin"] = True

        # Registration must be open for the normal accounts.
        if self.initial_registration_open is False:
            self.ok(self.set_registration(True), "temporarily open registration", (200,))

        r = self.register(b, "E2E Usuario B")
        self.ok(r, "register user B", (201, 200))
        self.adopt(b, r)
        self.s.check(b.user.get("is_admin") is False, "second user is NOT admin", str(b.user.get("is_admin")),
                     hard=True)
        self.s.check(b.user.get("must_change_password") is False, "new user has must_change_password=false")
        self.st["b"] = True

        for method, path, body in (("GET", "/admin/overview", None), ("GET", "/admin/users", None),
                                   ("PATCH", "/admin/config", {"registration_open": True}),
                                   ("PATCH", f"/admin/users/{a.id}", {"disabled": True}),
                                   ("POST", f"/admin/users/{a.id}/reset-password", {}),
                                   ("DELETE", f"/admin/users/{a.id}", None)):
            r = self.c.request(method, path, token=b.token, json_body=body)
            self.s.check(r.status == 403, f"non-admin {method} {path.replace(a.id, '{id}')} -> 403", r.brief())
        anon = self.c.request("GET", "/admin/overview")
        self.s.check(anon.status == 401, "anonymous GET /admin/overview -> 401", anon.brief())

    # -- 2. self-service profile, sessions, password -------------------------
    def self_service(self) -> None:
        b = self.b
        # Retire the registration session so exactly the three named devices remain.
        reg_token, reg_refresh = b.token, b.refresh
        lo = self.c.request("POST", "/auth/logout", json_body={"refresh_token": reg_refresh})
        self.s.check(lo.status in (200, 204), "logout registration session", lo.brief())
        self.s.warn(self.me(reg_token).status == 401, "logged-out access token rejected")

        r1 = self.login(b, device_name="E2E Firefox Linux", device_kind="web")
        self.ok(r1, "login #1 (web)", (200,))
        t1 = r1.obj.get("access_token")
        r2 = self.login(b, device_name="E2E Escritorio Tauri", device_kind="desktop")
        self.ok(r2, "login #2 (desktop)", (200,))
        t2 = r2.obj.get("access_token")
        b.token = t2  # session #2 is the "current" one from now on

        pc = self.c.request("POST", "/auth/wear-pair/create", token=t2, json_body={})
        self.ok(pc, "create Wear pairing code")
        code = pc.obj.get("code")
        self.s.check(isinstance(code, str) and len(code) == 6 and code.isdigit(), "six-digit pairing code",
                     repr(code), hard=True)
        ex = self.c.request("POST", "/auth/wear-pair/exchange",
                            json_body={"code": code, "device_name": "E2E Pixel Watch"})
        self.ok(ex, "exchange pairing code (Wear session)")
        wear_token = ex.obj.get("access_token")
        self.s.check(self.me(wear_token).status == 200, "Wear token works before revocation")

        # Profile
        new_name = f"E2E Usuario B Renombrado {self.run_id}"
        pr = self.c.request("PATCH", "/account/profile", token=t2, json_body={"display_name": new_name})
        self.ok(pr, "PATCH /account/profile", (200,))
        self.s.check(pr.obj.get("display_name") == new_name, "profile response has new name",
                     str(pr.obj.get("display_name")))
        me = self.me(t1).obj
        self.s.check(me.get("display_name") == new_name, "/auth/me (other session) shows new name",
                     str(me.get("display_name")))
        blank = self.c.request("PATCH", "/account/profile", token=t2, json_body={"display_name": "   "})
        self.s.warn(blank.status in (400, 422), "blank display name rejected", blank.brief())

        # Sessions
        ls = self.c.request("GET", "/account/sessions", token=t2)
        self.ok(ls, "GET /account/sessions", (200,))
        sessions = ls.obj.get("sessions") or []
        self.s.check(len(sessions) == 3, "exactly 3 active devices listed",
                     f"{len(sessions)}: " + ", ".join(f"{x.get('device_name')}/{x.get('device_kind')}"
                                                     for x in sessions))
        current = [x for x in sessions if x.get("is_current") is True]
        self.s.check(len(current) == 1, "exactly one is_current", str(len(current)))
        self.s.check(bool(current) and current[0].get("device_name") == "E2E Escritorio Tauri"
                     and current[0].get("device_kind") == "desktop", "is_current is the desktop session",
                     json.dumps(current[0]) if current else "")
        web = find_by(sessions, "device_name", "E2E Firefox Linux")
        self.s.check(bool(web) and web.get("device_kind") == "web", "web session labeled web",
                     json.dumps(web) if web else "missing")
        wear = find_by(sessions, "device_kind", "wear")
        self.s.check(bool(wear) and wear.get("device_name") == "E2E Pixel Watch", "Wear session labeled wear",
                     json.dumps(wear) if wear else "missing", hard=True)
        self.s.check(all(x.get("expires_at") and x.get("created_at") for x in sessions),
                     "sessions carry created_at/expires_at")

        # Revoke the Wear session
        rv = self.c.request("DELETE", f"/account/sessions/{wear['id']}", token=t2)
        self.s.check(rv.status == 204, "DELETE /account/sessions/{wear} -> 204", rv.brief())
        after = self.me(wear_token)
        self.s.check(after.status == 401, "revoked Wear access token -> 401 immediately", after.brief())
        snap = self.c.request("GET", "/wear/snapshot", token=wear_token)
        self.s.check(snap.status == 401, "revoked Wear token cannot read /wear/snapshot", snap.brief())
        ls2 = self.c.request("GET", "/account/sessions", token=t2).obj.get("sessions") or []
        self.s.check(len(ls2) == 2 and not find_by(ls2, "device_kind", "wear"), "Wear session gone from list",
                     str(len(ls2)))
        again = self.c.request("DELETE", f"/account/sessions/{wear['id']}", token=t2)
        self.s.warn(again.status in (204, 404), "revoking twice is idempotent or 404", again.brief())
        foreign = self.c.request("DELETE", f"/account/sessions/{web['id']}", token=self.a.token)
        self.s.check(foreign.status in (403, 404), "another user cannot revoke B's session", foreign.brief())
        self.s.check(self.me(t1).status == 200, "B's web session survives a foreign revoke attempt")

        # Password change
        bad = self.c.request("POST", "/account/password", token=t2, json_body={
            "current_password": "wrong-" + b.password, "new_password": "Cw-new-" + uuid.uuid4().hex[:12],
            "revoke_other_sessions": True})
        self.s.check(bad.status == 422, "wrong current_password -> 422 (never 401)", bad.brief())
        self.s.check(bad.error_code == "invalid_password", "wrong current_password code=invalid_password",
                     str(bad.error_code))
        err = bad.obj.get("error") or {}
        self.s.check(err.get("field") == "current_password", "wrong current_password field=current_password",
                     str(err.get("field")))
        self.s.check(self.me(t2).status == 200, "wrong current_password keeps the caller's session")
        self.s.check(self.me(t1).status == 200, "failed change does not revoke other sessions")
        weak = self.c.request("POST", "/account/password", token=t2, json_body={
            "current_password": b.password, "new_password": "123", "revoke_other_sessions": False})
        self.s.warn(weak.status in (400, 422), "too-short new password rejected", weak.brief())

        new_pw = "Cw-acc-" + uuid.uuid4().hex[:16] + "#"
        ch = self.c.request("POST", "/account/password", token=t2, json_body={
            "current_password": b.password, "new_password": new_pw, "revoke_other_sessions": True})
        self.ok(ch, "valid password change", (200,))
        self.s.check(ch.obj.get("revoked_sessions", 0) >= 1, "response counts revoked sessions",
                     str(ch.obj.get("revoked_sessions")))
        self.s.check((ch.obj.get("user") or {}).get("must_change_password") is False,
                     "must_change_password stays false")
        old_pw = b.password
        b.password = new_pw
        self.s.check(self.me(t1).status == 401, "other session's token invalidated immediately",
                     self.me(t1).brief())
        self.s.check(self.me(t2).status == 200, "current session survives password change")
        ls3 = self.c.request("GET", "/account/sessions", token=t2).obj.get("sessions") or []
        self.s.check(len(ls3) == 1 and ls3[0].get("is_current") is True, "only the current device remains",
                     str(len(ls3)))
        self.s.check(self.login(b, password=old_pw).status == 401, "old password no longer logs in")
        relog = self.login(b, device_name="E2E Firefox Linux", device_kind="web")
        self.ok(relog, "new password logs in", (200,))
        self.st["b_ready"] = True

    # -- 3a. content + privacy -----------------------------------------------
    def private_content(self) -> None:
        b = self.b
        pj = self.c.request("POST", "/projects", token=b.token, json_body={"name": SECRET_PROJECT})
        self.ok(pj, "B creates secret project")
        proj = pj.obj
        now = datetime.now(timezone.utc).replace(microsecond=0)
        en = self.c.request("POST", "/entries", token=b.token, json_body={
            "description": SECRET_DESCRIPTION, "notes": SECRET_NOTE, "project_id": proj.get("id"),
            "kind": "logged", "start_time": iso(now - timedelta(minutes=50)), "end_time": iso(now - timedelta(minutes=5))})
        self.ok(en, "B creates entry with secret note")
        entry = en.obj
        body, ctype = multipart(self.secret_file, "image/png", png_bytes())
        up = self.c.request("POST", f"/entries/{entry.get('id')}/attachments", token=b.token, body=body,
                            headers={"Content-Type": ctype})
        self.ok(up, "B uploads PNG attachment")
        self.st["b_content"] = True

    def admin_privacy(self) -> None:
        a, b = self.a, self.b
        ov = self.c.request("GET", "/admin/overview", token=a.token)
        self.ok(ov, "GET /admin/overview", (200,))
        o = ov.obj
        for key in ("registration_open", "total_users", "active_users", "disabled_users", "total_storage_bytes"):
            self.s.check(key in o, f"overview has {key}")
        self.s.check(o.get("total_users", 0) >= 2, "overview counts >= 2 users", str(o.get("total_users")))
        self.s.check(o.get("total_storage_bytes", 0) > 0, "overview total_storage_bytes > 0",
                     str(o.get("total_storage_bytes")))

        us = self.admin_users()
        self.ok(us, "GET /admin/users", (200,))
        users = us.obj.get("users") or []
        row = find_by(users, "id", b.id)
        self.s.check(bool(row), "user B listed", hard=True)
        self.s.check(row.get("email") == b.email and row.get("is_admin") is False, "B row has email, not admin")
        self.s.check(row.get("entry_count", 0) >= 1, "B entry_count >= 1", str(row.get("entry_count")))
        self.s.check(row.get("attachment_count", 0) >= 1, "B attachment_count >= 1",
                     str(row.get("attachment_count")))
        self.s.check(row.get("storage_bytes", 0) > 0, "B storage_bytes > 0", str(row.get("storage_bytes")))
        self.s.check(row.get("active_session_count", 0) >= 1, "B active_session_count >= 1",
                     str(row.get("active_session_count")))
        self.s.check(row.get("has_password") is True and row.get("disabled_at") is None,
                     "B has_password, not disabled")
        arow = find_by(users, "id", a.id)
        self.s.check(bool(arow) and arow.get("is_admin") is True, "admin A listed as admin")

        # HARD privacy assertion on the raw bodies (also JSON-escaped variants).
        secrets = [SECRET_PROJECT, SECRET_NOTE, SECRET_DESCRIPTION, self.secret_file]
        for label, resp in (("overview", ov), ("users", us)):
            raw = resp.text
            leaks = [x for x in secrets if x in raw or json.dumps(x)[1:-1] in raw]
            self.s.check(not leaks, f"PRIVACY: /admin/{label} leaks no content", ", ".join(leaks) or "clean")
            forbidden_keys = {"notes", "description", "project_name", "filename", "file_name", "entries",
                              "projects", "attachments", "tasks", "tags", "goals"}
            seen = set()

            def walk(x):
                if isinstance(x, dict):
                    for k, v in x.items():
                        if k in forbidden_keys:
                            seen.add(k)
                        walk(v)
                elif isinstance(x, list):
                    for v in x:
                        walk(v)
            walk(resp.json)
            self.s.check(not seen, f"PRIVACY: /admin/{label} has no content-bearing keys",
                         ", ".join(sorted(seen)) or "clean")

    # -- 3b. registration toggle --------------------------------------------
    def registration_toggle(self) -> None:
        cfg = self.set_registration(False)
        self.ok(cfg, "PATCH /admin/config registration_open=false", (200,))
        self.s.check(cfg.obj.get("registration_open") is False, "config echoes registration_open=false")
        self.s.check(self.providers().get("registration_open") is False, "/auth/providers advertises closed")
        ov = self.c.request("GET", "/admin/overview", token=self.a.token).obj
        self.s.check(ov.get("registration_open") is False, "overview reflects closed registration")
        probe = Account("X", f"cw-admin-e2e-{self.run_id}-x@example.com", "Cw-acc-" + uuid.uuid4().hex[:16])
        r = self.register(probe, "No debería existir")
        self.s.check(r.status == 403, "register while closed -> 403", r.brief())
        self.s.check(r.error_code == "registration_closed", "error code registration_closed", str(r.error_code))
        self.s.check(self.login(self.b).status == 200, "existing users still log in while closed")

        cfg = self.set_registration(True)
        self.ok(cfg, "re-open registration", (200,))
        self.s.check(self.providers().get("registration_open") is True, "/auth/providers advertises open again")

    # -- 3c. disable / enable -----------------------------------------------
    def disable_enable(self) -> None:
        b = self.b
        live = self.login(b)
        self.ok(live, "B fresh session before disable", (200,))
        tok = live.obj.get("access_token")
        refresh = live.obj.get("refresh_token")
        d = self.admin_patch(b.id, {"disabled": True})
        self.ok(d, "admin disables B", (200,))
        self.s.check(d.obj.get("disabled_at") is not None, "summary shows disabled_at")
        r = self.me(tok)
        self.s.check(r.status == 403, "B's existing access token -> 403", r.brief())
        self.s.check(r.error_code == "account_disabled", "error code account_disabled", str(r.error_code))
        r = self.login(b)
        self.s.check(r.status == 403, "B login while disabled -> 403", r.brief())
        r = self.c.request("POST", "/auth/refresh", json_body={"refresh_token": refresh})
        self.s.check(r.status == 403, "B refresh while disabled -> 403", r.brief())
        ov = self.c.request("GET", "/admin/overview", token=self.a.token).obj
        self.s.check(ov.get("disabled_users", 0) >= 1, "overview counts disabled user", str(ov.get("disabled_users")))

        e = self.admin_patch(b.id, {"disabled": False})
        self.ok(e, "admin re-enables B", (200,))
        self.s.check(e.obj.get("disabled_at") is None, "summary clears disabled_at")
        r = self.login(b)
        self.s.check(r.status == 200, "B login works again", r.brief())
        b.token = r.obj.get("access_token") or b.token

    # -- 3d. admin password reset -------------------------------------------
    def reset_password(self) -> None:
        b = self.b
        before = self.login(b)
        self.ok(before, "B session before reset", (200,))
        old_tok = before.obj.get("access_token")
        rp = self.c.request("POST", f"/admin/users/{b.id}/reset-password", token=self.a.token)
        self.ok(rp, "admin resets B's password (empty body)", (200,))
        temp = rp.obj.get("temporary_password")
        self.s.check(isinstance(temp, str) and len(temp) >= 12, "temporary_password returned",
                     f"len={len(temp) if isinstance(temp, str) else None}", hard=True)
        self.s.check(rp.obj.get("user_id") == b.id, "reset response names B")
        self.s.check(self.me(old_tok).status == 401, "reset signs B out everywhere")
        self.s.check(self.login(b).status == 401, "previous password no longer works")

        r = self.login(b, password=temp, device_name="E2E Reset", device_kind="web")
        self.ok(r, "temporary password logs B in", (200,))
        tok = r.obj.get("access_token")
        me = self.me(tok).obj
        self.s.check(me.get("must_change_password") is True, "/auth/me must_change_password=true",
                     str(me.get("must_change_password")))
        row = find_by(self.admin_users().obj.get("users"), "id", b.id) or {}
        self.s.check(row.get("must_change_password") is True, "admin list shows must_change_password")

        # Server-side enforcement: until the temporary password is changed,
        # data endpoints answer 403 password_change_required.
        blocked = [
            ("GET", "/catalog", None), ("GET", "/entries", None), ("GET", "/timers", None),
            ("GET", "/goals", None), ("GET", "/settings", None), ("GET", "/reports/analytics", None),
            ("GET", "/backup", None), ("POST", "/sync/pull", {}), ("GET", "/wear/snapshot", None),
            ("GET", "/events", None), ("POST", "/auth/wear-pair/create", {}),
            ("PATCH", "/account/profile", {"display_name": "x"}),
            ("POST", "/entries", {"description": "x"}),
        ]
        for method, path, body in blocked:
            resp = self.c.request(method, path, token=tok, json_body=body)
            self.s.check(resp.status == 403 and resp.error_code == "password_change_required",
                         f"pending password: {method} {path} -> 403 password_change_required", resp.brief())
        msg = (self.c.request("GET", "/catalog", token=tok).obj.get("error") or {}).get("message")
        self.s.check(msg == "Debes cambiar tu contraseña temporal antes de continuar.",
                     "password_change_required message (es)", str(msg))
        self.s.check(self.me(tok).status == 200, "pending password: GET /auth/me allowed")
        self.s.check(self.c.request("GET", "/account/sessions", token=tok).status == 200,
                     "pending password: GET /account/sessions allowed")
        rf = self.c.request("POST", "/auth/refresh", json_body={"refresh_token": r.obj.get("refresh_token")})
        self.s.check(rf.status == 200, "pending password: POST /auth/refresh allowed", rf.brief())
        if rf.status == 200:
            tok = rf.obj.get("access_token") or tok
            self.s.check(self.c.request("GET", "/catalog", token=tok).status == 403,
                         "refreshed token is still restricted")
        ro = self.c.request("POST", "/account/sessions/revoke-others", token=tok, json_body={})
        self.s.check(ro.status == 200, "pending password: revoke-others allowed", ro.brief())

        new_pw = "Cw-acc-" + uuid.uuid4().hex[:16] + "%"
        ch = self.c.request("POST", "/account/password", token=tok, json_body={
            "current_password": temp, "new_password": new_pw, "revoke_other_sessions": False})
        self.ok(ch, "B changes the temporary password", (200,))
        b.password = new_pw
        me = self.me(tok).obj
        self.s.check(me.get("must_change_password") is False, "/auth/me must_change_password=false",
                     str(me.get("must_change_password")))
        self.s.check(self.c.request("GET", "/catalog", token=tok).status == 200,
                     "after the change the same token reaches data endpoints")
        self.s.check(self.login(b).status == 200, "B logs in with the new password")
        b.token = tok

        own = self.c.request("POST", f"/admin/users/{self.a.id}/reset-password", token=self.a.token)
        self.s.check(own.status == 409, "admin cannot reset own password via admin route -> 409", own.brief())
        missing = self.c.request("POST", f"/admin/users/{uuid.uuid4()}/reset-password", token=self.a.token)
        self.s.check(missing.status == 404, "reset unknown user -> 404", missing.brief())

    # -- 3e. last-admin lockout ---------------------------------------------
    def lockout(self) -> None:
        a = self.a
        r = self.admin_patch(a.id, {"disabled": True})
        self.s.check(r.status == 409, "admin cannot disable self -> 409", r.brief())
        r = self.admin_patch(a.id, {"is_admin": False})
        self.s.check(r.status == 409, "admin cannot demote self -> 409", r.brief())
        r = self.c.request("DELETE", f"/admin/users/{a.id}", token=a.token)
        self.s.check(r.status == 409, "admin cannot delete self -> 409", r.brief())
        me = self.me(a.token)
        self.s.check(me.status == 200 and me.obj.get("is_admin") is True and me.obj.get("disabled_at") is None,
                     "admin still active admin after refused self-changes", me.brief())

        # Promote/demote another user round-trip (B is not the last admin once promoted).
        up = self.admin_patch(self.b.id, {"is_admin": True})
        self.ok(up, "promote B to admin", (200,))
        self.s.check(up.obj.get("is_admin") is True, "B is admin")
        ov = self.c.request("GET", "/admin/overview", token=self.b.token)
        self.s.check(ov.status == 200, "promoted B can read /admin/overview", ov.brief())
        down = self.admin_patch(self.b.id, {"is_admin": False})
        self.ok(down, "demote B", (200,))
        ov = self.c.request("GET", "/admin/overview", token=self.b.token)
        self.s.check(ov.status == 403, "demoted B loses admin access immediately", ov.brief())

    # -- 3f. cascading delete by admin --------------------------------------
    def admin_delete(self) -> None:
        b = self.b
        tok = b.token
        d = self.c.request("DELETE", f"/admin/users/{b.id}", token=self.a.token)
        self.s.check(d.status == 204, "DELETE /admin/users/{B} -> 204", d.brief(), hard=True)
        self.st["b_deleted"] = True
        r = self.login(b)
        self.s.check(r.status == 401, "deleted B cannot log in -> 401", r.brief())
        r = self.me(tok)
        self.s.check(r.status in (401, 404), "deleted B's token rejected", r.brief())
        users = self.admin_users().obj.get("users") or []
        self.s.check(find_by(users, "id", b.id) is None and find_by(users, "email", b.email) is None,
                     "B gone from /admin/users")
        again = self.c.request("DELETE", f"/admin/users/{b.id}", token=self.a.token)
        self.s.check(again.status == 404, "deleting B again -> 404", again.brief())
        raw = self.c.request("GET", "/admin/overview", token=self.a.token).text
        self.s.check(SECRET_PROJECT not in raw and SECRET_NOTE not in raw, "PRIVACY: overview still clean")

    # -- 3g. self-delete -----------------------------------------------------
    def self_delete(self) -> None:
        c = self.cc
        r = self.register(c, "E2E Usuario C")
        self.ok(r, "register user C", (201, 200))
        self.adopt(c, r)
        self.s.check(c.user.get("is_admin") is False, "C is not admin")

        wrong = self.c.request("DELETE", "/account", token=c.token,
                               json_body={"confirm_email": "otro-" + c.email, "current_password": c.password})
        self.s.check(wrong.status == 422, "wrong confirm_email -> 422", wrong.brief())
        badpw = self.c.request("DELETE", "/account", token=c.token,
                               json_body={"confirm_email": c.email, "current_password": "wrong-" + c.password})
        self.s.check(badpw.status == 422 and badpw.error_code == "invalid_password",
                     "matching email + wrong password -> 422 invalid_password", badpw.brief())
        self.s.check(self.me(c.token).status == 200, "C still exists after refused deletes")

        ok = self.c.request("DELETE", "/account", token=c.token,
                            json_body={"confirm_email": c.email.upper(), "current_password": c.password})
        self.s.check(ok.status == 204, "matching confirm_email (case-insensitive) + password -> 204", ok.brief())
        self.s.check(self.login(c).status == 401, "deleted C cannot log in -> 401")
        self.s.check(self.me(c.token).status in (401, 404), "deleted C's token rejected")
        users = self.admin_users().obj.get("users") or []
        self.s.check(find_by(users, "id", c.id) is None, "C gone from /admin/users")

    # -- cleanup -------------------------------------------------------------
    def cleanup(self) -> None:
        if self.st.get("b") and not self.st.get("b_deleted") and self.b.id:
            r = self.c.request("DELETE", f"/admin/users/{self.b.id}", token=self.a.token)
            self.s.warn(r.status in (204, 404), "cleanup: delete leftover user B", r.brief())
        want = self.initial_registration_open
        if want is not None:
            r = self.set_registration(want)
            self.s.warn(r.status == 200, f"restore registration_open={want}", r.brief())
        if not self.admin_given:
            self.s.record(PASS, "note", f"bootstrap admin {self.a.email} kept (last admin cannot be deleted)")

    # -------------------------------------------------------------------------
    def run(self) -> None:
        s = self.s
        s.run("0 reachability", self.health)
        s.run("1 bootstrap", self.bootstrap, needs=("alive",))
        s.run("2 self-service", self.self_service, needs=("b",))
        s.run("3a content", self.private_content, needs=("b_ready",))
        s.run("3a privacy", self.admin_privacy, needs=("admin", "b_content"))
        s.run("3b registration", self.registration_toggle, needs=("admin",))
        s.run("3c disable", self.disable_enable, needs=("admin", "b_ready"))
        s.run("3d reset", self.reset_password, needs=("admin", "b_ready"))
        s.run("3e lockout", self.lockout, needs=("admin", "b_ready"))
        s.run("3f admin delete", self.admin_delete, needs=("admin", "b"))
        s.run("3g self delete", self.self_delete, needs=("admin",))
        s.run("cleanup", self.cleanup, needs=("admin",))


def main() -> int:
    ap = argparse.ArgumentParser(description="ChronoWeave account manager & admin end-to-end verification")
    ap.add_argument("--base-url", default=os.environ.get("CW_BASE_URL", "http://127.0.0.1:4311"))
    ap.add_argument("--admin-email", default=os.environ.get("CW_ADMIN_EMAIL"),
                    help="existing administrator (for servers that already have accounts)")
    ap.add_argument("--admin-password", default=os.environ.get("CW_ADMIN_PASSWORD"))
    ap.add_argument("--timeout", type=float, default=20.0, help="per-request timeout in seconds")
    ap.add_argument("--json-report", default=None, help="also write results as JSON to this path")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args()
    if bool(args.admin_email) != bool(args.admin_password):
        ap.error("--admin-email and --admin-password go together")

    suite = Suite(args.verbose)
    client = Client(args.base_url, args.timeout, args.verbose)
    scenario = AccountAdminE2E(client, suite, args.admin_email, args.admin_password)
    mode = "existing admin" if scenario.admin_given else "fresh-server bootstrap"
    print(f"ChronoWeave account/admin e2e → {args.base_url}  ({mode}, run {scenario.run_id})", flush=True)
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
            json.dump({"base_url": args.base_url, "run": scenario.run_id, "rows": suite.rows,
                       "failed": suite.failed}, fh, indent=2, ensure_ascii=False)
    return 1 if suite.failed else 0


if __name__ == "__main__":
    sys.exit(main())
