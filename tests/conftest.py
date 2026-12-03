"""Test setup for the-sod-father.

Two kinds of tests share this file:
  * the walk planner (test_walk_planner.py): the directory app and OpenAI are fakes;
  * the site itself (test_saved_places.py, test_my_routes.py, test_friends.py, test_group_maps.py,
    test_accounts.py): the real app with a throwaway SQLite database made fresh for each run.

Nothing here can reach your real data: DATABASE_URL is always replaced by a temporary file
(even if your Terminal has the Render one set), every outside web request fails at once,
and phone notifications are switched off.

Run from the the-sod-father folder:   python -m pytest
"""
import importlib
import itertools
import os
import sys
import tempfile
import types
from urllib.parse import parse_qs, urlsplit

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

# Forced (not setdefault): these must never be the real values while tests run.
_DB_FILE = os.path.join(tempfile.mkdtemp(prefix="sodfather-tests-"), "test.db")
os.environ["DATABASE_URL"] = "sqlite:///" + _DB_FILE
os.environ["WALK_PLAN_KEY"] = "test-walk-key"
os.environ["DIRECTORY_URL"] = "http://directory.test"
os.environ["REQUIRE_VERIFIED_EMAIL"] = "0"
os.environ["SECRET_KEY"] = "test-secret-key"
for _name in ("APNS_KEY", "APNS_KEY_ID", "APNS_TEAM_ID", "RESEND_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN", "RENDER"):
    os.environ.pop(_name, None)


def _stub_modules():
    """walk_planner imports the site's database, accounts and AI modules; the planning code
    tested here doesn't use them, so light stand-ins keep the tests free of a database."""
    stubs = {name: types.ModuleType(name) for name in ("db", "ask", "ask_engine", "content", "readers", "footprints")}
    stubs["content"].CATEGORIES = {}
    stubs["content"].map_embed_hosts = lambda *a, **k: []
    stubs["readers"]._csrf_ok = lambda *a, **k: True
    stubs["readers"].current_reader = lambda *a, **k: None
    stubs["footprints"].attach = lambda places: None
    return stubs


def place(slug, name, category="restaurant", group="food", rating=4.5, lat=48.2, lng=16.35, **extra):
    return dict({"slug": slug, "name": name, "category": category, "group": group, "lat": lat, "lng": lng,
                 "rating": rating, "ratingCount": 100, "address": "Wien", "about": "", "distance": 100}, **extra)


def gplace(pid, name, category="kebab shop", group="food", rating=4.6):
    return {"placeId": pid, "name": name, "category": category, "group": group, "lat": 48.2005, "lng": 16.3505,
            "rating": rating, "ratingCount": 80, "address": "Wien", "slug": ""}


class FakeResponse:
    def __init__(self, status, body):
        self.status_code, self._body = status, body

    def json(self):
        return self._body


class FakeDirectory:
    """The directory app as the planner sees it. Set .dish_places / .food / .bars / .google per test.
    .asked records every places-near query; .google_asked every Google search."""

    DISHES = {"doner": {"key": "doner", "label": "doner", "query": "doner kebab", "groups": ["food"]},
              "ramen": {"key": "ramen", "label": "ramen", "query": "ramen", "groups": ["food"]},
              "wine": {"key": "wine", "label": "wine", "query": "wine bar", "groups": ["wine", "bars"]}}

    def __init__(self):
        self.dish_places = {}      # dish key -> places that serve it
        self.food = []             # any restaurants
        self.bars = []             # any bars
        self.google = {}           # words in the Google query -> Google places
        self.asked, self.google_asked, self.imported = [], [], []

    def _dish(self, q):
        return next((d for k, d in self.DISHES.items() if k in (q or "").lower()), None)

    def get(self, url, headers=None, timeout=None):
        u = urlsplit(url)
        qs = {k: v[0] for k, v in parse_qs(u.query).items()}
        if u.path == "/embed/places-near":
            self.asked.append(qs)
            groups = [g for g in qs.get("groups", "").split(",") if g]
            dish = self._dish(qs.get("q"))
            if dish:   # like the real directory: the dish's places, plus other kinds asked for
                out = list(self.dish_places.get(dish["key"], []))
                if "bars" in groups and "bars" not in dish["groups"]:
                    out += self.bars
            else:
                out = (self.food if (not groups or "food" in groups) else []) + (self.bars if "bars" in groups else [])
                words = [w for w in (qs.get("q") or "").lower().split() if len(w) > 2]
                if words:   # other words: only places that mention them
                    out = [p for p in out if any(w in (p["name"] + " " + p["category"]).lower() for w in words)]
            return FakeResponse(200, {"places": out, "center": [16.35, 48.2], "dish": dish})
        if u.path == "/embed/google-places":
            self.google_asked.append(qs)
            q = (qs.get("q") or "").lower()
            out = next((v for k, v in self.google.items() if k in q), [])
            return FakeResponse(200, {"places": [dict(p) for p in out], "available": True})
        return FakeResponse(404, {})

    def post(self, url, json=None, headers=None, timeout=None):
        if urlsplit(url).path == "/embed/places-import":
            ids = (json or {}).get("placeIds") or []
            self.imported += ids
            return FakeResponse(200, {"places": {pid: {"slug": "g-" + pid.lower(), "name": pid} for pid in ids}})
        return FakeResponse(404, {})


@pytest.fixture()
def directory():
    return FakeDirectory()


@pytest.fixture()
def planner(directory, monkeypatch):
    """walk_planner with the fake directory. planner.reads(...) sets what the AI made of the request."""
    for name, stub in _stub_modules().items():      # put back as they were after each test
        monkeypatch.setitem(sys.modules, name, stub)
    sys.modules.pop("walk_planner", None)
    wp = importlib.import_module("walk_planner")
    monkeypatch.setattr(wp, "directory_url", lambda: "http://directory.test")
    monkeypatch.setattr(wp, "requests", types.SimpleNamespace(get=directory.get, post=directory.post,
                                                              RequestException=Exception))
    monkeypatch.setattr(wp, "why_lines", lambda query, stops, settings, start: ("", ["" for _ in stops]))

    def reads(keywords=(), count=3, groups=("food",), min_rating=0, radius=1500):
        settings = {"action": "plan", "reply": "", "title": "Test walk", "near_me": True, "map_view": False, "place": "",
                    "city": "", "groups": list(groups), "keywords": list(keywords), "min_rating": min_rating,
                    "count": count, "radius_m": radius, "keep": [], "drop": []}
        monkeypatch.setattr(wp, "understand", lambda *a, **k: dict(settings))
    wp.reads = reads
    yield wp
    sys.modules.pop("walk_planner", None)


@pytest.fixture()
def plan(planner):
    """plan("what they typed") -> the planner's reply, walking from Vienna's 4th district."""
    return lambda query: planner.plan_walk(query, 48.2, 16.35, None)


# ── The site itself: the real app on a throwaway database ─────────────────

@pytest.fixture(scope="session")
def site():
    """The real Flask app (app.py)."""
    import db
    assert str(db._database_url()).startswith("sqlite:///") and _DB_FILE in db._database_url(), \
        "tests must only ever use the temporary SQLite database"
    import app as app_module
    app_module.app.config.update(TESTING=True)
    return app_module.app


@pytest.fixture(autouse=True)
def no_outside_calls(monkeypatch):
    """Any web request to an outside service fails at once (the code then takes its offline path),
    and phone notifications are recorded instead of sent."""
    import requests

    def offline(*a, **k):
        raise requests.ConnectionError("tests don't call outside services")
    for name in ("get", "post", "put", "delete", "request"):
        monkeypatch.setattr(requests, name, offline)
    sent = []
    if "push" in sys.modules or os.path.exists(os.path.join(ROOT, "push.py")):
        import push
        monkeypatch.setattr(push, "notify", lambda reader_id, title, body, url="/walk", key=None: sent.append((reader_id, title)))
    return sent


_ids = itertools.count(1)


class Person:
    """A signed-in reader with their own browser session: .get/.post/.delete send JSON with their CSRF token."""

    def __init__(self, site, name):
        import db
        from werkzeug.security import generate_password_hash
        n = next(_ids)
        self.name = name
        self.email = f"{name.lower().replace(' ', '.')}.{n}@example.test"
        self.id = db.new_id()
        db.execute("INSERT INTO readers (id, email, display_name, password_hash, created_at) VALUES (:i, :e, :n, :p, :t)",
                   i=self.id, e=self.email, n=name, p=generate_password_hash("correct horse battery"), t=db.now_iso())
        self.client = site.test_client()
        self.csrf = f"csrf-{n}"
        with self.client.session_transaction() as s:
            s["reader_id"], s["csrf"] = self.id, self.csrf
        import friends
        self.handle = friends.ensure_handle(self.id, name)

    def _send(self, method, url, body=None, csrf=True):
        headers = {"X-CSRF-Token": self.csrf} if csrf else {}
        r = getattr(self.client, method)(url, json=body, headers=headers)
        r.body = r.get_json(silent=True) or {}
        return r

    def get(self, url):
        return self._send("get", url)

    def post(self, url, body=None, csrf=True):
        return self._send("post", url, body or {}, csrf)

    def delete(self, url, csrf=True):
        return self._send("delete", url, None, csrf)


@pytest.fixture()
def person(site):
    """person("Anna") -> a new signed-in reader (fresh email and handle every time)."""
    return lambda name="Walker": Person(site, name)


@pytest.fixture()
def guest(site):
    """Someone who isn't signed in."""
    return site.test_client()


@pytest.fixture()
def friends_with():
    """friends_with(a, b): a asks, b accepts."""
    def make(a, b):
        assert a.post("/api/friends/request", {"handle": b.handle}).body["state"] == "sent"
        assert b.post("/api/friends/respond", {"handle": a.handle, "accept": True}).body["state"] == "friends"
    return make
