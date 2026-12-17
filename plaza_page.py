"""
Plaza maps inside LocalLane: /plaza/<slug> (e.g. /plaza/mizner-park).

A shopping plaza on LocalLane's own walking map -- the same map, style, pins, pills, cards and
bookmark buttons as everywhere else in the app. It opens like a shared list (/l/<code>): every
store in the plaza pinned with its icon, the list card under the map, and the kind pills
(All / Food / Coffee / Drinks / Sights / Shops), with the map fitted to the plaza and its
boundary line drawn round it (the directory's outline for the plaza).

Which plazas exist, and their stores, come from the directory app (ai-app: plazas.py,
mizner_park_import.py) at <DIRECTORY_URL>/embed/plaza-places/<slug>. Kept for 5 minutes, so a
newly imported store shows up within a few minutes.
"""

import re
import time
from urllib.parse import quote

import requests
from flask import abort, Blueprint, render_template

from content import CATEGORIES
from walk_planner import PICK_KINDS, directory_url, group_of, pick_tag

plaza_bp = Blueprint("plaza", __name__)

_SLUG = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$")
CACHE_SECONDS = 300
_cache = {}          # slug -> (time fetched, data, or None for "no such plaza")


def _text(value, n):
    return " ".join(str(value or "").split())[:n]


def fetch_plaza(slug):
    """{plaza, places} from the directory, None if it has no such plaza. Raises if it can't be reached
    and nothing is cached."""
    hit = _cache.get(slug)
    if hit and time.time() - hit[0] < CACHE_SECONDS:
        return hit[1]
    base = directory_url()
    try:
        r = requests.get(base + "/embed/plaza-places/" + quote(slug), timeout=10)
        if r.status_code == 404:
            data = None
        elif r.status_code != 200:
            raise RuntimeError(f"directory said {r.status_code}")
        else:
            data = r.json()
    except Exception as exc:  # noqa: BLE001
        print(f"plaza: couldn't load {slug}: {exc}", flush=True)
        if hit:
            return hit[1]        # an older copy beats an error page
        raise
    _cache[slug] = (time.time(), data)
    return data


def plaza_list(data, base):
    """The plaza as a shared list for walk.html (the same shape as walk_planner.list_shared)."""
    info = data.get("plaza") or {}
    cards = []
    for p in data.get("places") or []:
        slug = str(p.get("slug") or "")
        try:
            lat, lng = float(p["lat"]), float(p["lng"])
        except (KeyError, TypeError, ValueError):
            continue
        if not slug:
            continue
        category = _text(p.get("category"), 40).lower()
        name = _text(p.get("name"), 80)
        rating = p.get("rating")
        cards.append({"slug": slug, "name": name, "category": category,
                      "kind": PICK_KINDS.get(group_of(category), "other"), "lat": round(lat, 6), "lng": round(lng, 6),
                      "tag": pick_tag({"category": category, "name": name}),
                      "why": _text(p.get("address"), 80),
                      "rating": rating if isinstance(rating, (int, float)) and rating > 0 else None,
                      "photo": (base + "/embed/listing-photo/" + quote(slug) + "?w=500") if base else ""})
    outline = []          # the plaza's boundary line: closed [lng, lat] rings, numbers only
    raw = info.get("outline")
    if isinstance(raw, list) and raw and isinstance(raw[0], list) and raw[0] and not isinstance(raw[0][0], list):
        raw = [raw]       # a single ring of [lng, lat] points (what the directory sends)
    for r in (raw if isinstance(raw, list) else [])[:5]:
        try:
            pts = [[round(float(x), 6), round(float(y), 6)] for x, y in r[:300]]
        except (TypeError, ValueError):
            continue
        if len(pts) >= 3 and all(abs(x) <= 180 and abs(y) <= 90 for x, y in pts):
            outline.append(pts)
    name = _text(info.get("name"), 80) or "Plaza"
    where = ", ".join(x for x in (_text(info.get("city"), 60), _text(info.get("state"), 20)) if x)
    names = [c["name"] for c in cards if c["name"]]
    summary = ", ".join(names[:3]) + (f" and {len(names) - 3} more" if len(names) > 3 else "")
    return {
        "code": "", "url": "/plaza/" + _text(info.get("slug"), 60), "title": name, "owner": "",
        "where": where, "places": cards, "outline": outline,
        "description": (_text(info.get("tagline"), 160) + ". " if info.get("tagline") else "")
                       + f"{len(cards)} place{'' if len(cards) == 1 else 's'} on the map"
                       + (f" in {where}" if where else "") + (f": {summary}." if summary else ".") + " On LocalLane.",
    }


@plaza_bp.get("/plaza/<slug>")
def plaza_page(slug):
    base = directory_url()
    if not base or not _SLUG.match(slug):
        abort(404)
    try:
        data = fetch_plaza(slug)
    except Exception:  # noqa: BLE001
        abort(503)
    if not data:
        abort(404)
    return render_template("walk.html", directory=base, categories=CATEGORIES, active_category=None,
                           shared=None, shared_list=plaza_list(data, base))
