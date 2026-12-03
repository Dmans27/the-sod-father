"""Group maps (group_maps.py): friends planning an outing together, and who can see or change what."""


def start(owner, title="Saturday with the crew", members=(), stops=()):
    r = owner.post("/api/group-maps", {"title": title, "members": list(members), "stops": list(stops)})
    assert r.status_code == 200, r.body
    return r.body


def stop(slug, name=None):
    return {"slug": slug, "name": name or slug.replace("-", " ").title(), "category": "restaurant"}


def test_start_a_map_with_a_friend(person, friends_with):
    anna, ben = person("Anna"), person("Ben")
    friends_with(anna, ben)
    m = start(anna, members=[ben.handle], stops=[stop("cafe-sperl")])["map"]
    assert m["owner"] is True and m["rev"] == 1
    assert {p["handle"] for p in m["members"]} == {anna.handle, ben.handle}
    assert [s["slug"] for s in m["stops"]] == ["cafe-sperl"]
    bens = ben.get("/api/group-maps").body["maps"]
    assert [x["title"] for x in bens] == ["Saturday with the crew"] and bens[0]["owner"] is False


def test_only_friends_can_be_added(person):
    anna, stranger = person("Anna"), person("Stranger")
    body = start(anna, members=[stranger.handle])
    assert "only add your friends" in body["warning"]
    assert stranger.get("/api/group-maps").body["maps"] == []


def test_everyone_on_it_can_change_stops(person, friends_with):
    anna, ben = person("Anna"), person("Ben")
    friends_with(anna, ben)
    mid = start(anna, members=[ben.handle])["map"]["id"]
    ben.post(f"/api/group-maps/{mid}/stops", stop("naschmarkt"))
    anna.post(f"/api/group-maps/{mid}/stops", stop("figlmueller"))
    m = anna.get(f"/api/group-maps/{mid}").body["map"]
    assert [(s["slug"], s["by"]) for s in m["stops"]] == [("naschmarkt", "Ben"), ("figlmueller", "you")]
    m = ben.post(f"/api/group-maps/{mid}/order", {"slugs": ["figlmueller", "naschmarkt"]}).body["map"]
    assert [s["slug"] for s in m["stops"]] == ["figlmueller", "naschmarkt"]
    m = anna.delete(f"/api/group-maps/{mid}/stops/naschmarkt").body["map"]
    assert [s["slug"] for s in m["stops"]] == ["figlmueller"]


def test_rev_counts_changes(person):
    anna = person("Anna")
    m = start(anna)["map"]
    anna.post(f"/api/group-maps/{m['id']}/stops", stop("cafe-sperl"))
    assert anna.get(f"/api/group-maps/{m['id']}?rev={m['rev']}").body.get("same") is None   # changed since
    now = anna.get(f"/api/group-maps/{m['id']}").body["map"]["rev"]
    assert now == m["rev"] + 1
    assert anna.get(f"/api/group-maps/{m['id']}?rev={now}").body == {"same": True, "rev": now}


def test_outsiders_cant_see_or_change_it(person):
    anna, eve = person("Anna"), person("Eve")
    mid = start(anna, stops=[stop("cafe-sperl")])["map"]["id"]
    assert eve.get(f"/api/group-maps/{mid}").status_code == 404
    assert eve.post(f"/api/group-maps/{mid}/stops", stop("evil")).status_code == 404
    assert eve.delete(f"/api/group-maps/{mid}").status_code == 404
    assert [s["slug"] for s in anna.get(f"/api/group-maps/{mid}").body["map"]["stops"]] == ["cafe-sperl"]


def test_only_the_owner_deletes_but_anyone_can_leave(person, friends_with):
    anna, ben = person("Anna"), person("Ben")
    friends_with(anna, ben)
    mid = start(anna, members=[ben.handle])["map"]["id"]
    assert ben.delete(f"/api/group-maps/{mid}").status_code == 403
    assert ben.delete(f"/api/group-maps/{mid}/members/{ben.handle}").body["left"] is True
    assert ben.get("/api/group-maps").body["maps"] == []
    assert anna.delete(f"/api/group-maps/{mid}").body["deleted"] is True
    assert anna.get("/api/group-maps").body["maps"] == []


def test_owner_leaving_hands_it_on(person, friends_with):
    anna, ben = person("Anna"), person("Ben")
    friends_with(anna, ben)
    mid = start(anna, members=[ben.handle])["map"]["id"]
    anna.delete(f"/api/group-maps/{mid}/members/{anna.handle}")
    m = ben.get(f"/api/group-maps/{mid}").body["map"]
    assert m["owner"] is True and [p["handle"] for p in m["members"]] == [ben.handle]


def test_needs_a_name_sign_in_and_csrf(person, guest):
    anna = person("Anna")
    assert anna.post("/api/group-maps", {"title": ""}).status_code == 400
    assert anna.post("/api/group-maps", {"title": "x"}, csrf=False).status_code == 403
    assert guest.post("/api/group-maps", json={"title": "x"}).status_code == 401
    assert guest.get("/api/group-maps").get_json() == {"signedIn": False, "maps": []}
