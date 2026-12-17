"""/plaza/<slug>: the directory's plaza map, full screen inside LocalLane."""


def test_plaza_page_shows_the_directory_map(site):
    r = site.test_client().get("/plaza/mizner-park")
    assert r.status_code == 200
    html = r.get_data(as_text=True)
    assert 'src="http://directory.test/embed/plaza/mizner-park"' in html
    assert "Mizner Park" in html


def test_odd_slugs_are_not_found(site):
    c = site.test_client()
    for bad in ("Mizner-Park", "-x", "a_b", "x" * 80):
        assert c.get("/plaza/" + bad).status_code == 404
