"""Google Maps / Apple Maps: bring a list in, take a list out.

Neither Google nor Apple lets another app read or write someone's saved lists,
so this works with what people can actually do:

Import (POST /api/my-places/import) -- into My places:
  * a Google Takeout list file (takeout.google.com -> "Saved" -> one CSV per list,
    columns Title, Note, URL, ...), or
  * Google Maps / Apple Maps place links pasted one per line (short links like
    maps.app.goo.gl/... and maps.apple/p/... are followed to see where they point;
    nothing else is ever fetched).
  Each place is matched to a directory listing near where it is (no Google call),
  else found on Google through the directory (/embed/google-places) and added as a
  listing (/embed/places-import), then saved like a map pin's "+ Save".
  A Takeout file has names but no positions, so the reader says which city the
  list is for (default: the city My places is showing). Google lookups count
  against MAPS_IMPORT_LIMIT_READER a day (default 150).

Export (GET /api/maps-export?kind=places|route) -- out of LocalLane:
  * format=kml: a file Google My Maps imports in one go (it then shows in the
    Google Maps app under Saved -> Maps);
  * JSON: each place with a Google Maps and an Apple Maps link, for saving them
    one by one (Save in Google Maps, Add to Guide in Apple Maps).
"""
import csv
import io
import re
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from difflib import SequenceMatcher
from urllib.parse import parse_qs, quote, unquote_plus, urlencode, urlparse
from xml.sax.saxutils import escape

import os
import requests
from flask import Blueprint, Response, jsonify, request

import ask as ask_limits
import readers
import walk_planner as wp

maps_bp = Blueprint("maps_transfer", __name__)

MAX_IMPORT = 100              # places per import
MAX_CSV_BYTES = 300_000
MAX_LINKS_CHARS = 30_000
_SHORT_HOSTS = {"maps.app.goo.gl", "goo.gl", "maps.apple", "maps.apple.com"}
_GOOGLE_HOST = re.compile(r"^(www\.|maps\.)?google\.[a-z.]{2,8}$")
_APPLE_HOST = re.compile(r"^(maps\.apple\.com|maps\.apple)$")
_URL = re.compile(r"https?://[^\s<>\"']+")
_NUM = r"-?\d{1,3}(?:\.\d+)?"


def _int_env(name, default):
    try:
        return int(os.environ.get(name) or default)
    except ValueError:
        return default


# ── Reading what was brought in ─────────────────────────────────────────

def parse_takeout_csv(text):
    """[{name, url, note}] from a Google Takeout list file. Copes with the list
    description Google puts on the first line, and with older/newer headers."""
    lines = (text or "").lstrip("﻿").splitlines()
    start = next((i for i, line in enumerate(lines) if re.match(r"^\s*\"?title\"?\s*,", line, re.I)), None)
    if start is None:
        return []
    rows = csv.DictReader(io.StringIO("\n".join(lines[start:])))
    out = []
    for row in rows:
        row = {str(k or "").strip().lower(): (v or "").strip() for k, v in row.items() if k}
        name = row.get("title") or ""
        url = row.get("url") or row.get("item_content_url") or ""
        if name or url:
            out.append({"name": name[:120], "url": url[:2000], "note": (row.get("note") or row.get("comment") or "")[:280]})
        if len(out) >= MAX_IMPORT:
            break
    return out


def parse_links(text):
    """[{name, url}] from pasted text: every Google / Apple Maps link in it."""
    out = []
    for m in _URL.finditer((text or "")[:MAX_LINKS_CHARS]):
        url = m.group(0).rstrip(").,;")
        host = (urlparse(url).hostname or "").lower()
        if _GOOGLE_HOST.match(host) or _APPLE_HOST.match(host) or host in _SHORT_HOSTS:
            out.append({"name": "", "url": url[:2000], "note": ""})
        if len(out) >= MAX_IMPORT:
            break
    return out


def _expand(url):
    """Follow a short link (maps.app.goo.gl, maps.apple/p/...) to where it points, without
    fetching anything but the short-link host itself. Returns the long URL, or the input."""
    for _ in range(4):
        parts = urlparse(url)
        host = (parts.hostname or "").lower()
        if parts.scheme not in ("http", "https") or host not in _SHORT_HOSTS:
            return url
        if host == "goo.gl" and not parts.path.startswith("/maps"):
            return url
        if host == "maps.apple.com" and not parts.path.startswith("/p/"):
            return url
        try:
            r = requests.get(url, allow_redirects=False, timeout=6, headers={"User-Agent": "LocalLane/1.0"})
        except requests.RequestException:
            return url
        nxt = r.headers.get("Location") or ""
        if r.status_code not in (301, 302, 303, 307, 308) or not nxt.startswith("http"):
            return url
        url = nxt
    return url


def _latlng(text):
    m = re.match(rf"^\s*({_NUM})\s*,\s*({_NUM})\s*$", unquote_plus(text or ""))
    if not m:
        return None
    lat, lng = float(m.group(1)), float(m.group(2))
    return (lat, lng) if -90 <= lat <= 90 and -180 <= lng <= 180 and (lat or lng) else None


def place_from_url(url, name=""):
    """{name, lat, lng} as far as a Google or Apple Maps link tells (any may be missing)."""
    url = _expand(url) if url else ""
    parts = urlparse(url)
    host = (parts.hostname or "").lower()
    q = {k: v[0] for k, v in parse_qs(parts.query).items() if v}
    found = {"name": name or "", "lat": None, "lng": None}

    def set_ll(ll):
        if ll and found["lat"] is None:
            found["lat"], found["lng"] = ll

    if _GOOGLE_HOST.match(host):
        path = parts.path
        m = re.search(rf"!3d({_NUM})!4d({_NUM})", url)            # the place's own position
        if m:
            set_ll(_latlng(m.group(1) + "," + m.group(2)))
        m = re.match(r"^/maps/place/([^/@]+)", path)
        if m:
            label = unquote_plus(m.group(1)).strip()
            if _latlng(label):
                set_ll(_latlng(label))
            elif not found["name"]:
                found["name"] = label
        m = re.match(r"^/maps/search/([^/@]+)", path)
        if m:
            label = unquote_plus(m.group(1)).strip()
            if _latlng(label):
                set_ll(_latlng(label))
            elif not found["name"]:
                found["name"] = label
        for key in ("query", "q", "destination"):
            if key in q:
                if _latlng(q[key]):
                    set_ll(_latlng(q[key]))
                elif not found["name"]:
                    found["name"] = q[key].strip()
        m = re.search(rf"/@({_NUM}),({_NUM}),", path)              # where the map was looking
        if m:
            set_ll(_latlng(m.group(1) + "," + m.group(2)))
    elif _APPLE_HOST.match(host):
        for key in ("coordinate", "ll", "sll", "center"):
            if key in q:
                set_ll(_latlng(q[key]))
        if not found["name"]:
            found["name"] = (q.get("name") or q.get("q") or q.get("query") or "").strip()
    found["name"] = " ".join(found["name"].split())[:120]
    return found


# ── Matching to the directory (and Google) ──────────────────────────────

def _norm(text):
    text = unicodedata.normalize("NFKD", (text or "").replace("ß", "ss")).encode("ascii", "ignore").decode().lower()
    return " ".join(re.sub(r"[^a-z0-9]+", " ", text).split())


def _same(a, b):
    a, b = _norm(a), _norm(b)
    if not a or not b:
        return 0.0
    if a == b or (len(a) >= 5 and a in b) or (len(b) >= 5 and b in a):
        return 1.0
    return SequenceMatcher(None, a, b).ratio()


def _directory_match(name, lat, lng, radius):
    """A directory listing with this name near (lat, lng), as {slug}, or None. Never raises."""
    base, key = wp.directory_url(), (os.environ.get("WALK_PLAN_KEY") or "").strip()
    if not base or not key or lat is None:
        return None
    try:
        r = requests.get(base + "/embed/places-near?" + urlencode({"lat": lat, "lng": lng, "radius": int(radius),
                                                                   "q": name, "limit": 8}),
                         headers={"X-Walk-Key": key}, timeout=10)
        places = (r.json() or {}).get("places") or [] if r.status_code < 300 else []
    except (requests.RequestException, ValueError):
        return None
    best = max(places, key=lambda p: _same(name, p.get("name")), default=None)
    return {"slug": best["slug"]} if best and _same(name, best.get("name")) >= 0.85 else None


def _is_pin(item):
    """A dropped pin or a bare position, not a place: skipped quietly."""
    name = item.get("name") or ""
    return not name or bool(_latlng(name)) or _norm(name) in ("dropped pin", "pin", "marked location", "my location")


def _resolve(item, bias, reader_id):
    """One imported place -> {slug} or {placeId} or None."""
    name, lat, lng = item["name"], item["lat"], item["lng"]
    if _is_pin(item):
        return None
    exact = lat is not None
    clat, clng = (lat, lng) if exact else (bias or (None, None))
    hit = _directory_match(name, clat, clng, 300 if exact else 30000)
    if hit:
        return hit
    gkey = "mimport:r:" + reader_id
    try:
        if ask_limits._used(gkey) >= _int_env("MAPS_IMPORT_LIMIT_READER", 150):
            return {"limit": True}
        ask_limits._count(gkey)
    except Exception as exc:  # noqa: BLE001
        print("maps import: usage counter unavailable:", exc)
    places, _ok = wp.google_places(name, clat, clng, 400 if exact else 40000, 3)
    best = max(places, key=lambda p: _same(name, p.get("name")), default=None)
    if not best or _same(name, best.get("name")) < 0.6:
        return None
    return {"slug": best["slug"]} if best.get("slug") else {"placeId": best["placeId"]}


def import_places(reader_id, items, bias):
    """Save these places to the reader's My places. Returns a summary for the page."""
    with ThreadPoolExecutor(max_workers=6) as pool:
        located = list(pool.map(lambda it: dict(it, **place_from_url(it.get("url"), it.get("name"))), items))
        got = list(pool.map(lambda it: _resolve(it, bias, reader_id), located))
    over = any(g and g.get("limit") for g in got)
    ids = [g["placeId"] for g in got if g and g.get("placeId")]
    made = {}
    for i in range(0, len(ids), 15):
        made.update(wp.import_google(ids[i:i + 15]))
    slugs = []
    for g in got:
        slug = (g or {}).get("slug") or (made.get((g or {}).get("placeId") or "") or {}).get("slug")
        slugs.append(slug or "")
    found = {}
    wanted = [s for s in dict.fromkeys(slugs) if s]
    from community import _directory_places
    for i in range(0, len(wanted), 25):
        try:
            found.update(_directory_places(wanted[i:i + 25]))
        except Exception as exc:  # noqa: BLE001 -- the directory is down: those count as not found
            print("maps import: directory lookup failed:", exc)
    host = readers.map_embed_hosts()[0]
    scheme = "http" if host.split(":")[0] in ("localhost", "127.0.0.1") else "https"
    before = set(readers.saved_place_keys(reader_id))
    added, already, missing, seen = [], 0, [], set()
    for it, slug in zip(located, slugs):
        p = found.get(slug) if slug else None
        if not p or p.get("id") in (None, ""):
            if not _is_pin(it):
                missing.append(it["name"])
            continue
        key = f"{host}:L{p['id']}"
        if key in seen:
            continue
        seen.add(key)
        if key in before:
            already += 1
            continue
        place = readers.clean_place({
            "key": key, "name": p.get("name"), "category": p.get("category"), "address": p.get("address"),
            "lat": p.get("lat"), "lng": p.get("lng"),
            "photo": f"{scheme}://{host}/embed/listing-photo/{slug}", "listing": f"{scheme}://{host}/listing/{slug}",
        })
        if not place:
            missing.append(it["name"])
            continue
        _saved, error = readers._save_place(reader_id, place, "", True)
        if error:
            return {"added": added, "already": already, "missing": missing, "full": True, "over": over}
        added.append(place["name"])
    return {"added": added, "already": already, "missing": missing, "full": False, "over": over}


@maps_bp.post("/api/my-places/import")
@readers.reader_required_json
def api_import():
    """{csv, links, city, lat, lng} -> {added: [names], already, missing: [names]}."""
    reader = readers.current_reader()
    data = request.get_json(silent=True) or {}
    csv_text, links = str(data.get("csv") or ""), str(data.get("links") or "")
    if len(csv_text) > MAX_CSV_BYTES:
        return jsonify(error="That file is too big. Split the list into smaller lists and try again."), 400
    items = parse_takeout_csv(csv_text) if csv_text.strip() else []
    if csv_text.strip() and not items:
        return jsonify(error="That doesn't look like a Google Maps list file. Pick one of the .csv files from your Takeout download."), 400
    items += parse_links(links)[:MAX_IMPORT - len(items)]
    if not items:
        return jsonify(error="Add a list file, or paste some Google Maps or Apple Maps links."), 400
    bias = None
    city = " ".join(str(data.get("city") or "").split())[:60]
    if city:
        try:
            import city_feed
            hits = city_feed.find_cities(city)
            if hits:
                bias = (float(hits[0]["lat"]), float(hits[0]["lng"]))
        except Exception as exc:  # noqa: BLE001
            print("maps import: city lookup failed:", exc)
    if not bias:
        try:
            lat, lng = float(data.get("lat")), float(data.get("lng"))
            if -90 <= lat <= 90 and -180 <= lng <= 180:
                bias = (lat, lng)
        except (TypeError, ValueError):
            pass
    result = import_places(reader["id"], items[:MAX_IMPORT], bias)
    return jsonify(ok=True, total=len(items), **result)


# ── Taking a list out ────────────────────────────────────────────────────

def _links(p):
    label = p["name"] + (", " + p["address"] if p.get("address") else "")
    return {
        "google": "https://www.google.com/maps/search/?" + urlencode({"api": 1, "query": label}),
        "apple": "https://maps.apple.com/?" + urlencode({"q": label, "sll": f"{p['lat']},{p['lng']}"}),
    }


def _kml(title, places):
    marks = []
    for p in places:
        desc = " · ".join(x for x in (p.get("category"), p.get("address")) if x)
        marks.append(
            "<Placemark><name>{}</name><description>{}</description>"
            "<Point><coordinates>{},{},0</coordinates></Point></Placemark>".format(
                escape(p["name"]), escape(desc), p["lng"], p["lat"]))
    return ('<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document>'
            "<name>{}</name><description>From LocalLane</description>{}</Document></kml>\n").format(escape(title), "".join(marks))


@maps_bp.get("/api/maps-export")
def api_export():
    """?kind=places&city=&lat=&lng= (My places in one city) or ?kind=route&id= (one of My routes).
    JSON with Google / Apple Maps links per place, or ?format=kml for Google My Maps."""
    reader = readers.current_reader()
    if not reader:
        return jsonify(error="sign_in"), 401
    kind = request.args.get("kind", "places")
    places, title = [], "LocalLane"
    if kind == "route":
        readers._my_routes_table()
        row = readers.db.query_one("SELECT title, stops_json FROM my_routes WHERE id = :id AND reader_id = :r",
                                   id=str(request.args.get("id") or ""), r=reader["id"])
        if not row:
            return jsonify(error="That route no longer exists."), 404
        import json
        stops = json.loads(row["stops_json"])
        try:
            from community import _directory_places
            found = _directory_places([s["slug"] for s in stops])
        except Exception:  # noqa: BLE001
            return jsonify(error="Couldn't look up the places right now. Try again in a minute."), 502
        for s in stops:
            p = found.get(s["slug"])
            if p and p.get("lat") is not None:
                places.append({"name": p.get("name") or s["name"], "category": str(p.get("category") or "").replace("_", " "),
                               "address": p.get("address") or "", "lat": float(p["lat"]), "lng": float(p["lng"])})
        title = row["title"]
    else:
        try:
            lat, lng = float(request.args.get("lat")), float(request.args.get("lng"))
        except (TypeError, ValueError):
            lat, lng = 48.2082, 16.3738
        city = (request.args.get("city") or "").strip()[:60] or None
        mine, shown, _cities, _missing = readers.my_places(reader["id"], lat, lng, city)
        places = [{"name": p["name"], "category": (p.get("category") or "").replace("_", " "), "address": p.get("address") or "",
                   "lat": p["lat"], "lng": p["lng"]} for p in mine if p.get("lat") is not None]
        title = "My " + (shown or "places") + " (LocalLane)"
    if request.args.get("format") == "kml":
        safe = re.sub(r"[^A-Za-z0-9 _-]+", "", title).strip() or "LocalLane"
        return Response(_kml(title, places), mimetype="application/vnd.google-earth.kml+xml",
                        headers={"Content-Disposition": f'attachment; filename="{safe}.kml"',
                                 "Cache-Control": "no-store"})
    return jsonify(ok=True, title=title, places=[dict(p, **_links(p)) for p in places])
