"""/plaza/<slug>: a shopping plaza on LocalLane's own walking map, shown like a shared list."""
import json
import re

import pytest
import requests

STORES = [
    {"slug": "luxe-coffee", "name": "Luxe Coffee", "category": "Coffee shop", "lat": 26.353, "lng": -80.085,
     "address": "301 Plaza Real", "rating": 4.6},
    {"slug": "shoe-gallery", "name": "Shoe Gallery", "category": "Shoe shop", "lat": 26.354, "lng": -80.0852,
     "address": "310 Plaza Real", "rating": None},
    {"slug": "trattoria", "name": "Trattoria <b>Uno</b>", "category": "Italian restaurant", "lat": 26.3545, "lng": -80.0851,
     "address": "320 Plaza Real", "rating": 4.4},
]


class Resp:
    def __init__(self, status, body):
        self.status_code, self._body = status, body

    def json(self):
        return self._body


@pytest.fixture()
def directory(monkeypatch):
    import plaza_page
    plaza_page._cache.clear()
    asked = []

    def get(url, timeout=None, headers=None):
        asked.append(url)
        if url.endswith("/embed/plaza-places/mizner-park"):
            return Resp(200, {"plaza": {"slug": "mizner-park", "name": "Mizner Park", "city": "Boca Raton", "state": "FL",
                                        "tagline": "Shops along Plaza Real",
                                        "outline": [[-80.0864, 26.3524], [-80.0838, 26.3524], [-80.0838, 26.3572],
                                                    [-80.0864, 26.3572], [-80.0864, 26.3524]]}, "places": STORES})
        return Resp(404, {"error": "not_found"})
    monkeypatch.setattr(requests, "get", get)
    return asked


def shared_list(html):
    m = re.search(r"window\.SHARED_LIST = (.*?);</script>", html, re.S)
    return json.loads(m.group(1))


def test_the_plaza_opens_on_the_walk_map_with_every_store(site, directory):
    r = site.test_client().get("/plaza/mizner-park")
    assert r.status_code == 200
    html = r.get_data(as_text=True)
    assert 'id="walkplan"' in html and "is-shared-list" in html          # the app's own walking map
    data = shared_list(html)
    assert data["title"] == "Mizner Park" and data["where"] == "Boca Raton, FL"
    assert [p["slug"] for p in data["places"]] == ["luxe-coffee", "shoe-gallery", "trattoria"]
    kinds = {p["slug"]: p["kind"] for p in data["places"]}
    assert kinds == {"luxe-coffee": "coffee", "shoe-gallery": "shops", "trattoria": "food"}
    assert data["places"][0]["photo"] == "http://directory.test/embed/listing-photo/luxe-coffee?w=500"
    assert data["places"][0]["rating"] == 4.6 and data["places"][1]["rating"] is None
    assert "<b>Uno" not in html                                          # place names never become markup
    assert 'og:url" content="' in html and "/plaza/mizner-park" in html
    assert "/og/list/.png" not in html
    assert data["outline"] == [[[-80.0864, 26.3524], [-80.0838, 26.3524], [-80.0838, 26.3572],
                                [-80.0864, 26.3572], [-80.0864, 26.3524]]]       # the boundary line, for the map


def test_the_directory_is_asked_once_in_a_while(site, directory):
    c = site.test_client()
    c.get("/plaza/mizner-park")
    c.get("/plaza/mizner-park")
    assert len(directory) == 1


def test_unknown_plazas_and_odd_slugs_are_not_found(site, directory):
    c = site.test_client()
    assert c.get("/plaza/nowhere").status_code == 404
    for bad in ("Mizner-Park", "-x", "a_b", "x" * 80):
        assert c.get("/plaza/" + bad).status_code == 404


def test_directory_down(site, monkeypatch):
    import plaza_page
    plaza_page._cache.clear()

    def down(*a, **k):
        raise requests.ConnectionError("down")
    monkeypatch.setattr(requests, "get", down)
    assert site.test_client().get("/plaza/mizner-park").status_code == 503
