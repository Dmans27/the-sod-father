"""My routes (readers.py): build, rename, delete, and only ever your own."""

STOPS = [{"slug": "cafe-sperl", "name": "Café Sperl"}, {"slug": "naschmarkt", "name": "Naschmarkt"},
         {"slug": "figlmueller", "name": "Figlmüller"}]


def routes(who):
    return who.get("/api/my-routes").body["routes"]


def test_build_a_route(person):
    anna = person("Anna")
    r = anna.post("/api/my-routes", {"title": "Date night", "stops": STOPS})
    assert r.status_code == 200 and r.body["ok"]
    mine = routes(anna)
    assert [x["title"] for x in mine] == ["Date night"]
    assert [s["slug"] for s in mine[0]["stops"]] == ["cafe-sperl", "naschmarkt", "figlmueller"]   # your order


def test_needs_a_name_and_two_places(person):
    anna = person("Anna")
    assert anna.post("/api/my-routes", {"title": "", "stops": STOPS}).status_code == 400
    r = anna.post("/api/my-routes", {"title": "Just one", "stops": STOPS[:1]})
    assert r.status_code == 400 and "at least 2" in r.body["error"]


def test_bad_and_repeated_stops_are_dropped(person):
    anna = person("Anna")
    stops = STOPS[:2] + [{"slug": "cafe-sperl", "name": "again"}, {"slug": "../etc/passwd", "name": "nope"}, "junk"]
    r = anna.post("/api/my-routes", {"title": "Tidy", "stops": stops})
    assert [s["slug"] for s in r.body["route"]["stops"]] == ["cafe-sperl", "naschmarkt"]


def test_edit_a_route(person):
    anna = person("Anna")
    rid = anna.post("/api/my-routes", {"title": "Coffee loop", "stops": STOPS[:2]}).body["route"]["id"]
    r = anna.post("/api/my-routes", {"id": rid, "title": "Best coffee loop", "stops": list(reversed(STOPS))})
    assert r.status_code == 200
    mine = routes(anna)
    assert len(mine) == 1 and mine[0]["title"] == "Best coffee loop"
    assert mine[0]["stops"][0]["slug"] == "figlmueller"


def test_delete_a_route(person):
    anna = person("Anna")
    rid = anna.post("/api/my-routes", {"title": "Gone soon", "stops": STOPS}).body["route"]["id"]
    assert anna.delete(f"/api/my-routes/{rid}").status_code == 200
    assert routes(anna) == []


def test_someone_elses_route_is_off_limits(person):
    anna, ben = person("Anna"), person("Ben")
    rid = anna.post("/api/my-routes", {"title": "Anna's route", "stops": STOPS}).body["route"]["id"]
    assert routes(ben) == []
    assert ben.post("/api/my-routes", {"id": rid, "title": "Hijacked", "stops": STOPS}).status_code == 404
    ben.delete(f"/api/my-routes/{rid}")
    assert [x["title"] for x in routes(anna)] == ["Anna's route"]


def test_needs_sign_in_and_csrf(person, guest):
    assert guest.get("/api/my-routes").get_json() == {"signedIn": False, "routes": []}
    assert guest.post("/api/my-routes", json={"title": "x", "stops": STOPS}).status_code == 401
    anna = person("Anna")
    assert anna.post("/api/my-routes", {"title": "x", "stops": STOPS}, csrf=False).status_code == 403
