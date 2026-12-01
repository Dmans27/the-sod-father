"""
Peanut-free reports from walkers, approved by the owner.

  POST /api/peanut-reports              {slug, name, note, staffKnew, ateOn}  -> {ok, status: "pending"}
  GET  /admin/peanut-reports            the review list (pending first, then the latest decisions)
  POST /admin/peanut-reports/<id>       action=approve|reject

A walker who ate peanut-free somewhere says so (what they ate, whether staff knew about the
allergy, when). Nothing shows publicly until the owner approves it. Each approval or rejection
re-counts the place's approved reports and tells the directory (POST /embed/peanut-walkers, walk
key), which then shows the peanut-free badge with "N walkers ate peanut-free here (latest Nov 2026)"
next to the curator's own check. Walkers are never named publicly.

One report per walker per place (a new one replaces theirs and waits for review again). Verified
email only, PEANUT_REPORTS_PER_DAY a day (default 10), and the note goes through the comment filter.
"""
import os
import re
from datetime import datetime, timezone

import requests
from flask import Blueprint, abort, flash, jsonify, redirect, render_template, request, url_for

import ask as ask_limits
import db
import moderation
from admin import owner_required
from readers import _csrf_ok, _text, csrf_token, current_reader, reader_required_json

peanut_bp = Blueprint("peanut_reports", __name__)

_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,200}$")
MIN_NOTE, MAX_NOTE = 10, 280
_ready = False


def _int_env(name, default):
    try:
        return int(os.environ.get(name) or default)
    except ValueError:
        return default


def _tables():
    global _ready
    if _ready:
        return
    db.execute("""
        CREATE TABLE IF NOT EXISTS peanut_reports (
            id          TEXT PRIMARY KEY,
            slug        TEXT NOT NULL,
            name        TEXT NOT NULL,
            reader_id   TEXT NOT NULL,
            note        TEXT NOT NULL,
            staff_knew  INTEGER NOT NULL DEFAULT 0,
            ate_on      TEXT NOT NULL,
            status      TEXT NOT NULL DEFAULT 'pending',
            created_at  TEXT NOT NULL,
            reviewed_at TEXT,
            UNIQUE (slug, reader_id)
        )""")
    _ready = True


def pending_count():
    try:
        _tables()
        row = db.query_one("SELECT COUNT(*) AS n FROM peanut_reports WHERE status = 'pending'")
        return int((row or {}).get("n") or 0)
    except Exception:  # noqa: BLE001
        return 0


@peanut_bp.post("/api/peanut-reports")
@reader_required_json
def api_report():
    reader = current_reader()
    try:
        from onboarding import verify_block
        blocked = verify_block(reader, "share a peanut-free report")
        if blocked:
            return blocked
    except ImportError:
        pass
    data = request.get_json(silent=True) or {}
    slug = str(data.get("slug") or "").strip()
    if not _SLUG_RE.match(slug):
        return jsonify(error="That place can't take reports."), 400
    note = " ".join(str(data.get("note") or "").split())[:MAX_NOTE]
    if len(note) < MIN_NOTE:
        return jsonify(error="Say what you ate, so others know what's safe to order."), 400
    if moderation.check_comment_text(note):
        return jsonify(error="Please reword that note (no links or rude words)."), 400
    ate_on = str(data.get("ateOn") or "").strip()[:10]
    try:
        when = datetime.strptime(ate_on, "%Y-%m-%d").date()
        if when > datetime.now(timezone.utc).date() or (datetime.now(timezone.utc).date() - when).days > 730:
            raise ValueError
    except ValueError:
        return jsonify(error="Pick the day you ate there (within the last two years)."), 400
    key = "peanut:r:" + reader["id"]
    try:
        if ask_limits._used(key) >= _int_env("PEANUT_REPORTS_PER_DAY", 10):
            return jsonify(error="You've shared a lot of reports today. Try again tomorrow."), 429
        ask_limits._count(key)
    except Exception as exc:  # noqa: BLE001
        print("peanut: usage counter unavailable:", exc)
    _tables()
    name = _text(data.get("name"), 120) or slug
    now = db.now_iso()
    done = db.execute("UPDATE peanut_reports SET name = :n, note = :note, staff_knew = :s, ate_on = :d, status = 'pending', "
                      "created_at = :t, reviewed_at = NULL WHERE slug = :slug AND reader_id = :r",
                      n=name, note=note, s=1 if data.get("staffKnew") else 0, d=ate_on, t=now, slug=slug, r=reader["id"])
    if not done:
        db.execute("INSERT INTO peanut_reports (id, slug, name, reader_id, note, staff_knew, ate_on, status, created_at) "
                   "VALUES (:id, :slug, :n, :r, :note, :s, :d, 'pending', :t)",
                   id=db.new_id(), slug=slug, n=name, r=reader["id"], note=note,
                   s=1 if data.get("staffKnew") else 0, d=ate_on, t=now)
    if done:
        _sync(slug)   # their earlier approved report no longer counts until this one is reviewed
    return jsonify(ok=True, status="pending")


def _sync(slug):
    """Tell the directory how many approved reports this place has, the latest date and note. Never raises."""
    import walk_planner as wp
    row = db.query_one("SELECT COUNT(*) AS n, MAX(ate_on) AS last FROM peanut_reports WHERE slug = :s AND status = 'approved'", s=slug)
    latest = db.query_one("SELECT note, staff_knew FROM peanut_reports WHERE slug = :s AND status = 'approved' "
                          "ORDER BY ate_on DESC, reviewed_at DESC LIMIT 1", s=slug)
    base, key = wp.directory_url(), (os.environ.get("WALK_PLAN_KEY") or "").strip()
    if not base or not key:
        return False
    try:
        r = requests.post(base + "/embed/peanut-walkers", headers={"X-Walk-Key": key}, timeout=10, json={
            "slug": slug, "count": int((row or {}).get("n") or 0), "last": (row or {}).get("last") or "",
            "note": (latest or {}).get("note") or "", "staffKnew": bool((latest or {}).get("staff_knew"))})
        return r.status_code < 300
    except requests.RequestException as exc:
        print("peanut: directory sync failed:", exc)
        return False


@peanut_bp.get("/admin/peanut-reports")
@owner_required
def admin_list():
    _tables()
    rows = db.query(
        "SELECT p.id, p.slug, p.name, p.note, p.staff_knew, p.ate_on, p.status, p.created_at, p.reviewed_at, "
        "r.display_name AS who FROM peanut_reports p LEFT JOIN readers r ON r.id = p.reader_id "
        "ORDER BY CASE WHEN p.status = 'pending' THEN 0 ELSE 1 END, COALESCE(p.reviewed_at, p.created_at) DESC LIMIT 200")
    import walk_planner as wp
    return render_template("admin/peanut_reports.html", rows=rows, csrf=csrf_token(), directory=wp.directory_url(),
                           pending=sum(1 for r in rows if r["status"] == "pending"))


@peanut_bp.post("/admin/peanut-reports/<report_id>")
@owner_required
def admin_decide(report_id):
    if not _csrf_ok():
        abort(400)
    action = request.form.get("action")
    if action not in ("approve", "reject"):
        abort(400)
    _tables()
    row = db.query_one("SELECT slug, name FROM peanut_reports WHERE id = :id", id=report_id)
    if not row:
        abort(404)
    db.execute("UPDATE peanut_reports SET status = :s, reviewed_at = :t WHERE id = :id",
               s="approved" if action == "approve" else "rejected", t=db.now_iso(), id=report_id)
    if _sync(row["slug"]):
        flash(f"{'Approved' if action == 'approve' else 'Rejected'}: {row['name']}.", "success")
    else:
        flash(f"Saved, but the directory couldn't be updated just now. Approve or reject again later to retry.", "warning")
    return redirect(url_for("peanut_reports.admin_list"))
