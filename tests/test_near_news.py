"""/api/near-news: the walk page card's news, only for where the map is looking."""
import json

import pytest

BOCA = {"name": "Boca Raton", "label": "Boca Raton, Florida", "lat": 26.3587, "lng": -80.0831}
VIENNA = {"name": "Vienna", "label": "Vienna, Austria", "lat": 48.2082, "lng": 16.3738}
STORIES = [
    {"slug": "boca-brunch", "title": "Brunch in Boca Raton", "dek": "Where to eat", "category": "travel", "city": "Boca Raton",
     "featured": False, "cover_image": "", "read_minutes": 4, "blocks": []},
    {"slug": "vienna-coffee", "title": "Vienna's coffee houses", "dek": "", "category": "travel", "city": "Vienna",
     "featured": True, "cover_image": "", "read_minutes": 6, "blocks": []},
]


@pytest.fixture()
def news(monkeypatch):
    import city_feed
    import content
    import walk_feed
    walk_feed._news_cache.clear()
    where = {"city": BOCA}
    monkeypatch.setattr(city_feed, "city_at", lambda lat, lng: where["city"])
    monkeypatch.setattr(city_feed, "home_city", lambda: VIENNA)
    monkeypatch.setattr(content, "get_articles", lambda include_drafts=False: [dict(s) for s in STORIES])
    monkeypatch.setattr(walk_feed, "published_feed", lambda: [{"tag": "Trending", "title": "Old town loop", "link": "/walk?s=a,b",
                                                              "stops": [{"slug": "a", "name": "A"}, {"slug": "b", "name": "B"}]}])
    return where


def test_only_stories_for_the_city_the_map_is_on(site, news):
    d = site.test_client().get("/api/near-news?lat=26.35&lng=-80.08").get_json()
    assert d["ok"] and d["city"] == "Boca Raton"
    assert "Brunch in Boca Raton" in d["html"] and "Vienna" not in d["html"]
    assert "Old town loop" not in d["html"]                 # the weekly walks are for the home city only
    assert [a["slug"] for a in d["articles"]] == ["boca-brunch"]   # sent in full so it opens in the pop-up
    assert 'data-sheet' in d["html"]


def test_home_city_gets_the_weekly_walks_too(site, news):
    news["city"] = VIENNA
    d = site.test_client().get("/api/near-news?lat=48.2&lng=16.37").get_json()
    assert "Old town loop" in d["html"] and "Vienna&#39;s coffee houses" in d["html"]
    assert 'class="walkplan__slides is-multi"' in d["html"] and d["html"].count('role="tab"') == 2


def test_nothing_near_means_no_news(site, news):
    news["city"] = None
    d = site.test_client().get("/api/near-news?lat=10&lng=10").get_json()
    assert d["ok"] and d["html"] == "" and d["articles"] == []


def test_bad_places_are_refused(site, news):
    c = site.test_client()
    for q in ("", "lat=x&lng=1", "lat=95&lng=0", "lat=0&lng=200"):
        assert c.get("/api/near-news?" + q).status_code == 400


def test_the_walk_page_has_the_card_news_and_the_top_pills(site):
    html = site.test_client().get("/walk").get_data(as_text=True)
    assert 'id="lsheet-news"' in html and 'id="walkplan-nav"' in html
    assert html.count('data-nav-view=') == 4
    assert 'id="walkplan-slides"' not in html          # the old drawer's news is gone
    assert "article-sheet" in html                    # the article pop-up is always there for the card's stories
