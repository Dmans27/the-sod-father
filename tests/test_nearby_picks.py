"""The map's first page: "picks near you" (walk_planner.nearby_picks / GET /api/nearby-picks).
Real places from the directory only, within a two-mile walk, ranked for the person; the AI only chooses and explains."""
import json

from conftest import place


def spot(slug, group, dist=300, rating=4.4, count=120, **extra):
    cat = {"coffee": "cafe", "food": "restaurant", "bars": "bar", "sights": "museum", "hotels": "hotel",
           "shops": "store", "wine": "wine bar", "other": "office"}[group]
    return place(slug, slug.replace("-", " ").title(), category=cat, group=group, rating=rating, distance=dist,
                 ratingCount=count, **extra)


def area(directory):
    directory.food = [spot("cafe-a", "coffee"), spot("cafe-b", "coffee", dist=900), spot("cafe-c", "coffee", rating=4.8),
                      spot("cafe-d", "coffee", rating=4.7), spot("diner-a", "food"), spot("diner-b", "food", rating=4.7),
                      spot("bar-a", "bars"), spot("bar-b", "bars", rating=4.6), spot("museum-a", "sights"),
                      spot("hotel-a", "hotels", rating=4.9), spot("office-a", "other"), spot("far-cafe", "coffee", dist=2700),
                      spot("fave-diner", "food", rating=4.3, myRating=5, myTake="Our pick for schnitzel")]


def test_only_real_places_within_a_two_mile_walk(planner, directory):
    area(directory)
    assert planner.PICK_WALK_M == 3219
    d = planner.nearby_picks(48.2, 16.35, planner.PICK_WALK_M / 1.3, 12, use_ai=False)
    slugs = [p["slug"] for p in d["picks"] + d["more"]]
    assert "far-cafe" not in slugs                       # 2.7 km in a straight line is more than a two-mile walk
    assert "cafe-b" in slugs                             # 900 m: well inside
    assert "hotel-a" not in slugs and "office-a" not in slugs
    assert directory.asked[-1]["radius"] == str(round(3219 / 1.3))
    assert directory.asked[-1]["limit"] == "150"        # enough places to reach the edge of the two miles
    assert all(p["walk"] <= 40 for p in d["picks"])
    assert all(p["photo"].startswith("http://directory.test/embed/listing-photo/") for p in d["picks"])


def test_a_mix_not_all_cafes(planner, directory):
    area(directory)
    d = planner.nearby_picks(48.2, 16.35, 1240, 9, interests=["coffee"], use_ai=False)
    kinds = [p["kind"] for p in d["picks"]]
    assert kinds.count("coffee") <= 3 and len(set(kinds)) >= 3


def test_what_they_like_and_the_time_of_day(planner, directory):
    area(directory)
    morning = planner.nearby_picks(48.2, 16.35, 1240, 8, interests=["coffee"], use_ai=False)
    assert morning["picks"][0]["kind"] == "coffee"
    evening = planner.nearby_picks(48.2, 16.35, 1240, 20, interests=["bars"], use_ai=False)
    assert evening["picks"][0]["kind"] == "drinks"
    assert any(p["why"].startswith("Because you like") for p in evening["picks"])


def test_local_favourites_and_saved(planner, directory):
    area(directory)
    d = planner.nearby_picks(48.2, 16.35, 1240, 13, saved=["diner-a"], use_ai=False)
    fave = next(p for p in d["picks"] if p["slug"] == "fave-diner")
    assert fave["favourite"] and fave["why"] == "Our pick for schnitzel"
    assert next(p for p in d["picks"] + d["more"] if p["slug"] == "diner-a")["saved"]


def test_the_ai_only_chooses_from_the_list(planner, directory, monkeypatch):
    area(directory)
    reply = {"picks": [{"n": 2, "why": "Bright corner café for a morning flat white"}, {"n": 99, "why": "Made up"},
                       {"n": 2, "why": "twice"}, {"n": "x"}, {"n": 1, "why": "Close by and well loved"}]}
    sent = {}

    def fake_post(path, payload, timeout=45):
        sent.update(payload)
        return {"choices": [{"message": {"content": json.dumps(reply)}}]}
    monkeypatch.setattr(planner.ask_engine, "_post", fake_post, raising=False)
    monkeypatch.setattr(planner.ask_engine, "chat_model", lambda: "test-model", raising=False)
    d = planner.nearby_picks(48.2, 16.35, 1240, 9, about="About the walker: likes coffee.")
    assert [p["why"] for p in d["picks"]] == ["Bright corner café for a morning flat white", "Close by and well loved"]
    assert "likes coffee" in sent["messages"][1]["content"] and "Local time: 9:00" in sent["messages"][1]["content"]
    listed = {p["slug"] for p in d["picks"] + d["more"]}
    assert len(listed) == len(d["picks"]) + len(d["more"])   # no place twice


def test_no_ai_still_gives_picks(planner, directory, monkeypatch):
    area(directory)

    def broken(*a, **k):
        raise RuntimeError("AI is down")
    monkeypatch.setattr(planner.ask_engine, "_post", broken, raising=False)
    monkeypatch.setattr(planner.ask_engine, "chat_model", lambda: "m", raising=False)
    d = planner.nearby_picks(48.2, 16.35, 1240, 12)
    assert len(d["picks"]) == planner.PICK_COUNT and all(p["why"] for p in d["picks"])


def test_endpoint_checks_and_stays_calm_offline(site):
    c = site.test_client()
    assert c.get("/api/nearby-picks?lat=x&lng=1").status_code == 400
    r = c.get("/api/nearby-picks?lat=48.2&lng=16.35&hour=9")   # tests can't reach the directory
    assert r.status_code == 503 and r.get_json()["ok"] is False


def spread_area(directory):
    # the best-rated places are all 1.5-2.5 km away; a few good ones are a short walk from you
    far = [spot(f"far-{i}", g, dist=1600 + i * 80, rating=4.8) for i, g in enumerate(["coffee", "food", "bars", "sights", "food", "coffee", "bars", "sights"])]
    mid = [spot(f"mid-{i}", g, dist=900 + i * 60, rating=4.5) for i, g in enumerate(["food", "coffee", "bars", "sights"])]
    near = [spot(f"near-{i}", g, dist=150 + i * 60, rating=4.2) for i, g in enumerate(["coffee", "food", "bars", "sights"])]
    directory.food = far + mid + near


def test_picks_spread_from_you_outwards(planner, directory):
    spread_area(directory)
    d = planner.nearby_picks(48.2, 16.35, planner.PICK_WALK_M / 1.3, 13, use_ai=False)
    walks = [p["walk"] for p in d["picks"]]
    assert walks == sorted(walks)                                  # nearest first
    assert sum(1 for w in walks if w <= 10) >= 3                   # some within a 10-minute walk...
    assert any(10 < w <= 25 for w in walks) and any(w > 25 for w in walks)   # ...and further out too
    more = [p["walk"] for p in d["more"]]
    assert more == sorted(more)                                    # everything else, also from you outwards


def test_the_ai_keeps_some_near_ones(planner, directory, monkeypatch):
    spread_area(directory)
    # the AI only picks far places: two of its lowest make way for the best near ones
    def fake_post(path, payload, timeout=45):
        lines = payload["messages"][1]["content"].splitlines()
        far = [int(l.split(".")[0]) for l in lines if l[:1].isdigit() and "far-" in l.lower().replace(" ", "-")]
        return {"choices": [{"message": {"content": json.dumps({"picks": [{"n": n, "why": "Far but great"} for n in far[:8]]})}}]}
    monkeypatch.setattr(planner.ask_engine, "_post", fake_post, raising=False)
    monkeypatch.setattr(planner.ask_engine, "chat_model", lambda: "test-model", raising=False)
    d = planner.nearby_picks(48.2, 16.35, planner.PICK_WALK_M / 1.3, 13)
    near = [p for p in d["picks"] if p["walk"] <= 10]
    assert len(near) >= 2 and all(p["why"] and p["why"] != "Far but great" for p in near)
    assert d["picks"][0]["walk"] <= 10


def test_colours_by_cuisine_then_kind(planner):
    tag = lambda **p: planner.pick_tag(p)["key"]
    assert tag(group="food", category="austrian restaurant", name="Figlmüller") == "austrian"
    assert tag(group="food", category="restaurant", name="Pizzeria Riva") == "italian"        # by name when the category is plain
    assert tag(group="food", category="indian restaurant", name="Bella Bombay") == "indian"    # the category wins over the name
    assert tag(group="food", category="ramen restaurant", name="Mochi") == "asian"
    assert tag(group="food", category="hot dog stand", name="Bitzinger") == "street"
    assert tag(group="food", category="vegetarian restaurant", name="TIAN") == "veggie"
    assert tag(group="coffee", category="bakery", name="Aida") == "sweets"
    assert tag(group="food", category="restaurant", name="Zum Schwarzen Kameel") == "food"
    assert tag(group="coffee", category="cafe", name="Café Central") == "coffee"
    assert tag(group="bars", category="cocktail bar", name="Loos") == "drinks"
    assert tag(group="sights", category="museum", name="Albertina") == "sights"
    colours = {planner.pick_tag(dict(group=g, category=c))["color"] for g, c in
               [("food", "austrian restaurant"), ("food", "italian restaurant"), ("food", "indian restaurant"), ("food", "sushi"),
                ("food", "burger"), ("food", "vegan"), ("food", "bakery"), ("food", "restaurant"), ("coffee", "cafe"),
                ("bars", "bar"), ("sights", "museum"), ("shops", "store")]}
    assert len(colours) == 12                                                                 # every one its own colour


def test_cards_carry_their_colour(planner, directory):
    area(directory)
    d = planner.nearby_picks(48.2, 16.35, 1240, 13, use_ai=False)
    assert all(p["tag"]["color"].startswith("#") and len(p["tag"]["color"]) == 7 for p in d["picks"] + d["more"])


def test_colour_without_a_group(planner):
    """Saved places only have a category: the group comes from it, the same way the directory's map does it."""
    tag = lambda c, n="": planner.pick_tag({"category": c, "name": n})["key"]
    assert tag("coffee_shop") == "coffee" and tag("cocktail bar") == "drinks" and tag("museum") == "sights"
    assert tag("kebab shop") == "street" and tag("bakery") == "sweets" and tag("austrian restaurant") == "austrian"
    assert planner.group_of("hotel") == "hotels" and planner.group_of("") == "other"
