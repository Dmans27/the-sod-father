"""Accounts (readers.py): sign up, sign in, sign out."""
import pytest


@pytest.fixture()
def browser(site):
    """A fresh browser with a CSRF token, like someone who just opened the sign-up page."""
    c = site.test_client()
    with c.session_transaction() as s:
        s["csrf"] = "csrf-form"
    return c


def signed_in_as(client):
    with client.session_transaction() as s:
        return s.get("reader_id")


def sign_up(c, email, name="New Walker", password="a good long password"):
    return c.post("/account/signup", data={"csrf": "csrf-form", "display_name": name, "email": email, "password": password})


def test_sign_up_signs_you_in(browser):
    r = sign_up(browser, "new.walker@example.test")
    assert r.status_code == 302 and "/welcome" in r.headers["Location"]
    assert signed_in_as(browser)
    assert browser.get("/api/my-routes").get_json()["signedIn"] is True


def test_sign_up_checks(browser, site):
    assert sign_up(browser, "not-an-email").status_code == 400
    assert sign_up(browser, "short.pw@example.test", password="short").status_code == 400
    assert sign_up(browser, "x@example.test", name="A").status_code == 400
    sign_up(browser, "taken@example.test")
    other = site.test_client()
    with other.session_transaction() as s:
        s["csrf"] = "csrf-form"
    r = sign_up(other, "TAKEN@example.test")                 # same email, any case
    assert r.status_code == 400 and b"already an account" in r.data


def test_sign_up_needs_the_form_token(site):
    c = site.test_client()
    r = c.post("/account/signup", data={"display_name": "X Y", "email": "x.y@example.test", "password": "a good long password"})
    assert r.status_code == 400 and not signed_in_as(c)


def test_sign_in_and_out(browser, site):
    sign_up(browser, "returning@example.test", password="my secret walk")
    c = site.test_client()
    with c.session_transaction() as s:
        s["csrf"] = "csrf-form"
    bad = c.post("/account/login", data={"csrf": "csrf-form", "email": "returning@example.test", "password": "wrong"})
    assert bad.status_code == 400 and not signed_in_as(c)
    good = c.post("/account/login", data={"csrf": "csrf-form", "email": "Returning@example.test", "password": "my secret walk"})
    assert good.status_code == 302 and signed_in_as(c)
    out = c.post("/account/logout", data={"csrf": "csrf-form", "next": "/walk"})
    assert out.headers["Location"].endswith("/walk") and not signed_in_as(c)


def test_passwords_are_not_stored_plainly(browser):
    import db
    sign_up(browser, "hashed@example.test", password="plain text never")
    row = db.query_one("SELECT password_hash FROM readers WHERE email = :e", e="hashed@example.test")
    assert row and "plain text never" not in row["password_hash"]


def test_redirects_stay_on_this_site(browser):
    r = browser.post("/account/signup", data={"csrf": "csrf-form", "display_name": "Red Irect", "email": "redirect@example.test",
                                               "password": "a good long password", "next": "https://evil.example.com"})
    assert "evil.example.com" not in r.headers["Location"]
