"""walk_planner.plan_walk: a named dish is never traded for "any food", and the replies stay honest."""
from conftest import gplace, place

DONER = [place("mo-doner", "Mo's Döner", "kebab shop"), place("kebap-haus", "Kebap Haus"),
         place("anatolia", "Anatolia", "turkish restaurant"), place("bistro", "Bistro Blue")]
FOOD = [place("pasta-place", "Pasta Place", "italian restaurant", rating=4.9),
        place("burger-joint", "Burger Joint", rating=4.7), place("sushi", "Sushi Go", rating=4.8)]
BARS = [place("bar-one", "Bar One", "cocktail bar", "bars")]


def names(reply):
    return [s["name"] for s in reply.get("stops", [])]


def test_doner_walk_from_the_directory(plan, planner, directory):
    directory.dish_places["doner"], directory.food = DONER, FOOD
    planner.reads(keywords=["doner"], count=3)
    reply = plan("I'm hungry, I want a doner")
    assert len(names(reply)) == 3
    assert set(names(reply)) <= {p["name"] for p in DONER}
    assert directory.google_asked == []                     # enough in the directory: no Google


def test_too_few_doner_places_never_becomes_any_food(plan, planner, directory):
    directory.dish_places["doner"], directory.food = DONER[:2], FOOD
    directory.google["doner"] = [gplace("gidA", "Dürüm Corner"), gplace("gidB", "Ali Kebap")]
    planner.reads(keywords=["doner"], count=4)
    reply = plan("4 doner places")
    assert all("doner" in a.get("q", "") for a in directory.asked)   # every directory search kept the dish
    assert not set(names(reply)) & {p["name"] for p in FOOD}          # no pasta, burgers or sushi
    assert {"Dürüm Corner", "Ali Kebap"} <= set(names(reply))         # Google filled the gap
    assert "doner" in directory.google_asked[0]["q"]


def test_nowhere_for_the_dish_says_so(plan, planner, directory):
    directory.food = FOOD
    planner.reads(keywords=["ramen"], count=3)
    reply = plan("ramen")
    assert "clarify" in reply
    assert "ramen" in reply["clarify"]


def test_short_walk_note_names_the_dish(plan, planner, directory):
    directory.dish_places["doner"] = DONER[:2]
    planner.reads(keywords=["doner"], count=4)
    reply = plan("4 doner places")
    assert len(names(reply)) == 2
    assert "doner" in reply["note"]


def test_ordinary_words_still_ease(plan, planner, directory):
    directory.food = FOOD
    planner.reads(keywords=["cozy"], count=3)
    reply = plan("cozy food")
    assert len(names(reply)) == 3
    assert any("q" not in a for a in directory.asked)       # "cozy" was let go to find enough places


def test_doner_and_a_bar(plan, planner, directory):
    directory.dish_places["doner"], directory.bars = DONER, BARS
    planner.reads(keywords=["doner"], count=2, groups=("food", "bars"))
    reply = plan("a doner and a cocktail")
    assert "Bar One" in names(reply)
    assert set(names(reply)) - {"Bar One"} <= {p["name"] for p in DONER}


def test_wine_walk_doesnt_ask_google_for_any_bar(plan, planner, directory):
    directory.dish_places["wine"] = [place("vino", "Vinothek Zum Glas", "wine bar", "bars")]
    directory.google["wine"] = [gplace("gidW", "Weinbar Rudi", "wine bar", "bars")]
    planner.reads(keywords=["wine"], count=3, groups=("wine", "bars"))
    plan("a wine walk")
    assert directory.google_asked, "too few wine places: Google should have been asked"
    assert all("wine" in g["q"] for g in directory.google_asked)   # no plain "bars" search
