"""Test setup for the walk planner (walk_planner.py).

The planner talks to the directory app over HTTP and to OpenAI. Here both are fakes:
a small in-memory "directory" answers /embed/places-near, /embed/google-places and
/embed/places-import, and the AI's reading of the request is given by each test.
No database, no keys, no network.

Run from the the-sod-father folder:   python -m pytest
"""
import importlib
import os
import sys
import types
from urllib.parse import parse_qs, urlsplit

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault("WALK_PLAN_KEY", "test-walk-key")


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
