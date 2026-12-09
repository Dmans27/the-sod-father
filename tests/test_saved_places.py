"""Saved places (readers.py): save and unsave, My places by city, the ranking, and that
nobody else can see or change your list."""
HOST = "ai-app-repo.onrender.com"   # the directory's map host (content.DEFAULT_MAP_HOSTS)


def pin(n, name, lat=48.2000, lng=16.3600, address="Margaretenstraße 1, 1040 Wien, Austria", slug=None):
    """A place the way the map sends it."""
    slug = slug or name.lower().replace(" ", "-")
    return {"key": f"{HOST}:L{n}", "name": name, "category": "coffee_shop", "address": address, "lat": lat, "lng": lng,
            "photo": f"https://{HOST}/embed/listing-photo/{slug}", "listing": f"https://{HOST}/listing/{slug}"}


def save(who, p, saved=True):
    return who.post("/api/places", {"place": p, "saved": saved})


def my_places(who, **args):
    q = "&".join(f"{k}={v}" for k, v in dict({"lat": 48.2082, "lng": 16.3738}, **args).items())
    return who.get("/api/my-places?" + q).body


def test_save_shows_in_my_places(person):
    anna = person("Anna")
    r = save(anna, pin(1, "Kaffee Alt Wien"))
    assert r.status_code == 200 and r.body["saved"] is True
    mine = my_places(anna)
    assert mine["signedIn"] and mine["city"] == "Vienna"
    assert [p["name"] for p in mine["places"]] == ["Kaffee Alt Wien"]
    assert mine["places"][0]["slug"] == "kaffee-alt-wien"
    assert "travelmode=walking" in mine["places"][0]["directions"]


def test_saving_twice_keeps_one(person):
    anna = person("Anna")
    save(anna, pin(1, "Café Sperl"))
    save(anna, pin(1, "Café Sperl"))
    assert len(my_places(anna)["places"]) == 1


def test_unsave(person):
    anna = person("Anna")
    save(anna, pin(1, "Café Sperl"))
    assert save(anna, pin(1, "Café Sperl"), saved=False).body["saved"] is False
    assert my_places(anna)["places"] == []


def test_toggle_without_saved_flag(person):
    anna = person("Anna")
    p = pin(1, "Café Sperl")
    assert anna.post("/api/places", {"place": p}).body["saved"] is True
    assert anna.post("/api/places", {"place": p}).body["saved"] is False


def test_places_from_other_maps_are_refused(person):
    anna = person("Anna")
    bad = dict(pin(1, "Fake"), key="evil.example.com:L1")
    assert save(anna, bad).status_code == 400
    links_elsewhere = dict(pin(2, "Sneaky"), photo="https://evil.example.com/x.jpg")
    save(anna, links_elsewhere)
    assert my_places(anna)["places"][0]["photo"] == ""      # a photo link off the map's host is dropped


def test_ranking_order_is_kept(person):
    anna = person("Anna")
    for n, name in enumerate(["A café", "B café", "C café"], 1):
        save(anna, pin(n, name))
    mine = my_places(anna)
    assert mine["ranked"] is True                             # 3 places: the ranking starts
    keys = [p["key"] for p in mine["places"]]
    new_order = [keys[2], keys[0], keys[1]]
    assert anna.post("/api/my-places/order", {"keys": new_order}).status_code == 200
    assert [p["key"] for p in my_places(anna)["places"]] == new_order


def test_ranking_ignores_places_that_arent_yours(person):
    anna, ben = person("Anna"), person("Ben")
    save(anna, pin(1, "Anna's café"))
    save(ben, pin(2, "Ben's café"))
    anna.post("/api/my-places/order", {"keys": [f"{HOST}:L2", f"{HOST}:L1"]})
    assert [p["name"] for p in my_places(anna)["places"]] == ["Anna's café"]


def test_places_grouped_by_city(person):
    anna = person("Anna")
    save(anna, pin(1, "Vienna café"))
    save(anna, pin(2, "Lisbon café", lat=38.7223, lng=-9.1393, address="Rua Augusta 1, 1100-053 Lisboa, Portugal"))
    mine = my_places(anna)
    assert {c["name"] for c in mine["cities"]} == {"Vienna", "Lisboa"}
    assert [p["name"] for p in mine["places"]] == ["Vienna café"]          # the city the map is over
    lisbon = my_places(anna, q="lisboa")
    assert [p["name"] for p in lisbon["places"]] == ["Lisbon café"]


def test_your_places_are_private(person):
    anna, ben = person("Anna"), person("Ben")
    save(anna, pin(1, "Secret spot"))
    assert my_places(ben)["places"] == []
    assert ben.get("/api/places").body["keys"] == []


def test_needs_sign_in_and_csrf(person, guest):
    anna = person("Anna")
    assert guest.post("/api/places", json={"place": pin(1, "X")}).status_code == 401
    assert anna.post("/api/places", {"place": pin(1, "X")}, csrf=False).status_code == 403
    assert guest.get("/api/my-places").get_json()["signedIn"] is False


def test_save_a_walk_stop(person, monkeypatch):
    """The bookmark on a walk's stop: the place's details come from the directory."""
    import community
    monkeypatch.setattr(community, "_directory_places", lambda slugs: {
        "figlmueller": {"id": 77, "name": "Figlmüller", "category": "restaurant", "address": "Wollzeile 5, 1010 Wien, Austria",
                        "lat": 48.2087, "lng": 16.3747}})
    anna = person("Anna")
    r = anna.post("/api/places/stop", {"slug": "figlmueller", "saved": True})
    assert r.status_code == 200 and r.body["saved"] is True
    assert [p["slug"] for p in my_places(anna)["places"]] == ["figlmueller"]


def test_walk_stop_when_directory_is_down(person):
    anna = person("Anna")
    r = anna.post("/api/places/stop", {"slug": "figlmueller", "saved": True})
    assert r.status_code == 502
    assert "try again" in r.body["error"].lower()


def test_saved_places_carry_their_pin_colour(person):
    """The Saved pill on the map's card: each saved place comes with the same colour as its pin."""
    anna = person("Anna")
    save(anna, pin(1, "Kaffee Alt Wien"))                                   # coffee_shop
    p = dict(pin(2, "Pizzeria Riva", lat=48.2010), category="restaurant")   # a plain restaurant, Italian by its name
    save(anna, p)
    tags = {x["name"]: x["tag"] for x in my_places(anna)["places"]}
    assert tags["Kaffee Alt Wien"]["key"] == "coffee"
    assert tags["Pizzeria Riva"]["key"] == "italian" and tags["Pizzeria Riva"]["color"].startswith("#")


# ── Sharing the Saved list (/l/<code>): pins and the list card, no route ──
def test_share_saved_list_opens_as_pins_and_a_list(person, guest):
    anna = person("Anna")
    save(anna, pin(1, "Kaffee Alt Wien"))
    save(anna, dict(pin(2, "Pizzeria Riva", lat=48.2010), category="restaurant"))
    r = anna.post("/api/list-share", {"title": "Anna’s saved places in Vienna", "slugs": ["pizzeria-riva", "kaffee-alt-wien"]})
    assert r.status_code == 200 and r.body["url"].startswith("/l/")
    page = guest.get(r.body["url"])                                    # anyone with the link, signed in or not
    html = page.get_data(as_text=True)
    assert page.status_code == 200 and "window.SHARED_LIST" in html and "window.SHARED_WALK" not in html
    assert "is-shared-list" in html and "Anna’s saved places in Vienna — LocalLane" in html
    assert "/og/list/" in html                                         # the link preview: pins, not a route
    import json, re
    data = json.loads(re.search(r"window\.SHARED_LIST = (\{.*?\});</script>", html, re.S).group(1))
    assert [p["name"] for p in data["places"]] == ["Pizzeria Riva", "Kaffee Alt Wien"]   # the card's order
    assert data["places"][0]["tag"]["key"] == "italian" and data["places"][1]["kind"] == "coffee"
    assert data["owner"] == "Anna"


def test_a_shared_list_only_carries_your_own_saved_places(person):
    anna, ben = person("Anna"), person("Ben")
    save(anna, pin(1, "Kaffee Alt Wien"))
    save(ben, pin(2, "Ben's Secret Bar"))
    # Anna can't put Ben's place (or anything else) in her link
    r = anna.post("/api/list-share", {"title": "Mine", "slugs": ["ben's-secret-bar", "bens-secret-bar", "kaffee-alt-wien", "nope"]})
    assert r.status_code == 200
    page = anna.client.get(r.body["url"]).get_data(as_text=True)
    assert "Kaffee Alt Wien" in page and "Secret Bar" not in page
    # nothing of hers: no link
    assert anna.post("/api/list-share", {"title": "x", "slugs": ["nope"]}).status_code == 400


def test_list_share_needs_sign_in_and_csrf(person, guest):
    anna = person("Anna")
    save(anna, pin(1, "Kaffee Alt Wien"))
    assert guest.post("/api/list-share", json={"slugs": ["kaffee-alt-wien"]}).status_code == 401
    assert anna.post("/api/list-share", {"slugs": ["kaffee-alt-wien"]}, csrf=False).status_code == 403
    assert anna.client.get("/l/0000000000").status_code == 404 and anna.client.get("/l/not-a-code").status_code == 404


def test_list_share_preview_picture(person):
    anna = person("Anna")
    save(anna, pin(1, "Kaffee Alt Wien"))
    save(anna, pin(2, "Café Sperl", lat=48.1990))
    url = anna.post("/api/list-share", {"title": "Coffee", "slugs": ["kaffee-alt-wien", "café-sperl", "cafe-sperl"]}).body["url"]
    png = anna.client.get("/og/list/" + url.rsplit("/", 1)[1] + ".png")
    assert png.status_code == 200 and png.mimetype == "image/png" and png.data[:8] == b"\x89PNG\r\n\x1a\n"
