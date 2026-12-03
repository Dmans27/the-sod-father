"""Friends (friends.py): requests, accepting, declining, removing, blocking, search and handles."""


def overview(who):
    return who.get("/api/friends").body


def handles(people):
    return [p["handle"] for p in people]


def test_request_then_accept(person, no_outside_calls):
    anna, ben = person("Anna"), person("Ben")
    assert anna.post("/api/friends/request", {"handle": ben.handle}).body["state"] == "sent"
    assert handles(overview(anna)["outgoing"]) == [ben.handle]
    assert handles(overview(ben)["incoming"]) == [anna.handle]
    assert ben.post("/api/friends/respond", {"handle": anna.handle, "accept": True}).body["state"] == "friends"
    assert handles(overview(anna)["friends"]) == [ben.handle]
    assert handles(overview(ben)["friends"]) == [anna.handle]
    assert overview(ben)["incoming"] == []
    assert [who for who, _ in no_outside_calls] == [ben.id, anna.id]   # Ben told of the request, Anna of the yes


def test_friend_list_shows_names_and_initials(person, friends_with):
    anna, ben = person("Anna"), person("Ben Walker")
    friends_with(anna, ben)
    friend = overview(anna)["friends"][0]
    assert friend == {"handle": ben.handle, "name": "Ben Walker", "initial": "B", "state": "friends"}
    assert "email" not in str(overview(anna))                 # never anyone's email


def test_decline(person):
    anna, ben = person("Anna"), person("Ben")
    anna.post("/api/friends/request", {"handle": ben.handle})
    assert ben.post("/api/friends/respond", {"handle": anna.handle, "accept": False}).body["state"] == "none"
    assert overview(anna)["outgoing"] == [] and overview(anna)["friends"] == []


def test_asking_back_accepts(person):
    anna, ben = person("Anna"), person("Ben")
    anna.post("/api/friends/request", {"handle": ben.handle})
    assert ben.post("/api/friends/request", {"handle": anna.handle}).body["state"] == "friends"


def test_remove_a_friend(person, friends_with):
    anna, ben = person("Anna"), person("Ben")
    friends_with(anna, ben)
    anna.post("/api/friends/remove", {"handle": ben.handle})
    assert overview(anna)["friends"] == [] and overview(ben)["friends"] == []


def test_cant_friend_yourself_or_nobody(person):
    anna = person("Anna")
    assert anna.post("/api/friends/request", {"handle": anna.handle}).status_code == 404
    assert anna.post("/api/friends/request", {"handle": "no_such_person"}).status_code == 404


def test_block_unfriends_and_hides(person, friends_with):
    anna, ben = person("Anna"), person("Ben Blocked")
    friends_with(anna, ben)
    assert anna.post("/api/friends/block", {"handle": ben.handle}).body["state"] == "blocked"
    assert overview(anna)["friends"] == [] and overview(ben)["friends"] == []
    assert ben.post("/api/friends/request", {"handle": anna.handle}).status_code == 404     # can't ask again
    assert ben.handle not in handles(anna.get("/api/friends/search?q=blocked").body["people"])
    assert anna.handle not in handles(ben.get("/api/friends/search?q=anna").body["people"])


def test_search_by_name_and_handle(person):
    anna, ben = person("Anna"), person("Bernadette Quill")
    by_name = anna.get("/api/friends/search?q=quill").body["people"]
    assert ben.handle in handles(by_name)
    by_handle = anna.get("/api/friends/search?q=@" + ben.handle).body["people"]
    assert handles(by_handle)[0] == ben.handle
    assert anna.get("/api/friends/search?q=b").body["people"] == []        # too short to search


def test_change_handle(person):
    anna, ben = person("Anna"), person("Ben")
    assert anna.post("/api/friends/handle", {"handle": "anna_walks"}).body["handle"] == "anna_walks"
    assert ben.post("/api/friends/handle", {"handle": "anna_walks"}).status_code == 409        # taken
    assert ben.post("/api/friends/handle", {"handle": "admin"}).status_code == 400            # reserved
    assert ben.post("/api/friends/handle", {"handle": "x"}).status_code == 400                # too short
    assert ben.get("/api/friends/handle-check?h=anna_walks").body["ok"] is False


def test_needs_sign_in_and_csrf(person, guest):
    assert guest.get("/api/friends").status_code == 401
    anna, ben = person("Anna"), person("Ben")
    assert anna.post("/api/friends/request", {"handle": ben.handle}, csrf=False).status_code == 403
