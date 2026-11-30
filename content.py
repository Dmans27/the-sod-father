"""
Content loading for the golf media site.

Articles used to live as plain dicts in a hardcoded Python list (articles.py).
Now that stories get added through the admin portal (admin.py), each article
is its own JSON file under content/articles/ -- that's what makes "saving a
story" a simple file write (committed to GitHub by github_content.py) instead
of an edit to source code. This module just reads those files back out.

Categories are still a small, fixed, hand-curated set, so they stay as a
plain dict here rather than becoming their own content type.
"""
import base64
import json
import os
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

from textlinks import plain_text

CONTENT_DIR = Path(__file__).parent / "content" / "articles"

# Each category can have subcategories: {key: "Label"}, shown in this order.
# To add a subcategory later, add one line to that category's "subcategories"
# (the key becomes part of the web address: /category/golf/equipment). To
# add a whole new category, copy a category line and give it its own
# "subcategories". The story editor and the category pages read this list,
# so nothing else needs to change.
CATEGORIES = {
    "it": {
        "label": "IT", "emoji": "\U0001F4BB", "color": "#1D6FA5",
        "subcategories": {
            "networking": "Networking",
            "security": "Security",
            "home-lab": "Home Lab",
            "troubleshooting": "Troubleshooting",
            "data-ai": "Data & AI",
            "careers": "Careers & Certs",
        },
    },
    "cooking": {
        "label": "Cooking", "emoji": "\U0001F373", "color": "#C2571A",
        "subcategories": {
            "recipes": "Recipes",
            "techniques": "Techniques",
            "gear": "Kitchen Gear",
            "meal-prep": "Meal Prep",
        },
    },
    "travel": {
        "label": "Travel", "emoji": "✈️", "color": "#0F766E",
        "subcategories": {
            "destinations": "Destinations",
            "planning": "Planning",
            "travel-tech": "Travel Tech",
            "food-travel": "Food & Travel",
        },
    },
    "golf": {
        "label": "Golf", "emoji": "⛳", "color": "#2D6A4F",
        "subcategories": {
            "equipment": "Equipment",
            "instruction": "Instruction",
            "courses": "Course Guides",
            "tour": "Tour News",
        },
    },
    "lifestyle": {
        "label": "Lifestyle", "emoji": "\U0001F33F", "color": "#5C6B73",
        "subcategories": {},
    },
}

# Stories written under the old golf-only categories are treated as Golf
# stories (with the old category as their subcategory) when they are read,
# so nothing has to be edited by hand, and a story published straight to
# GitHub with an old category can't break the site. Saving a story from the
# admin portal writes the new category and subcategory.
LEGACY_CATEGORIES = {
    "equipment": ("golf", "equipment"),
    "instruction": ("golf", "instruction"),
    "courses": ("golf", "courses"),
    "tour": ("golf", "tour"),
}

# Block types the story builder (templates/admin/story_form.html) can add,
# in the order offered as "+ ..." buttons. Each key here must have matching
# render logic in templates/article.html, templates/base.html's renderSheet,
# and the block-type <template> markup in story_form.html.
BLOCK_TYPES = {
    "paragraph": "Paragraph",
    "photo": "Photo",
    "quote": "Quote",
    "subheading": "Subheading",
    "list": "List",
    "tip": "Pro tip box",
    "takeaways": "Key takeaways",
    "table": "Table",
    "divider": "Divider",
    "gallery": "Gallery",
    "video": "Video (YouTube / Vimeo link)",
    "map": "Interactive map",
    "place": "Place card (business / hotel)",
    "places": "Place cards (swipe row)",
    "link": "Link card",
    "compare": "Before / after slider",
    "embed": "Custom embed / code",
}


# ── Interactive maps from the ai-app ─────────────────────────────────────
# A "map" block shows one of the maps built in the ai-app (a list, or a
# whole profile) as a map-only page inside the story. Only addresses on the
# hosts listed here can ever end up in an iframe -- same idea as the video
# block only allowing YouTube/Vimeo. Set MAP_EMBED_HOSTS in Render (comma
# separated, e.g. "ai-app-repo.onrender.com,maps.mansfield.com") if the
# ai-app's address changes or gets a custom domain.
DEFAULT_MAP_HOSTS = "ai-app-repo.onrender.com"
LOCAL_HOSTNAMES = ("localhost", "127.0.0.1")


def map_embed_hosts():
    raw = os.environ.get("MAP_EMBED_HOSTS", "").strip() or DEFAULT_MAP_HOSTS
    return [h.strip().lower() for h in raw.split(",") if h.strip()]


def is_map_embed_url(url):
    """True only for https://<allowed host>/embed/... (http is accepted
    only for localhost, so the maps can be tried out on a laptop). Checked
    both when a story is saved and again whenever it is displayed."""
    try:
        parsed = urlparse(url or "")
    except ValueError:
        return False
    netloc = (parsed.netloc or "").lower()
    if not netloc or "@" in netloc or netloc not in map_embed_hosts():
        return False
    if not parsed.path.startswith("/embed/"):
        return False
    if parsed.scheme == "https":
        return True
    return parsed.scheme == "http" and (parsed.hostname or "") in LOCAL_HOSTNAMES


MAP_STYLE_NAMES = ("light", "dark", "streets")


def story_map_src(url):
    """A directory map address as a LocalLane story shows it: with look=locallane,
    so the map has the app's Matcha Paper look (light paper map, forest and bamboo,
    light place cards). Added when the story is shown, so old stories get it too.
    Only /embed/ maps; a map the writer set to dark stays dark (the directory
    ignores the look for style=dark)."""
    try:
        parsed = urlparse(url or "")
    except ValueError:
        return url
    if not parsed.path.startswith("/embed/"):
        return url
    query = parse_qsl(parsed.query, keep_blank_values=True)
    if any(key == "look" for key, _ in query):
        return url
    query.append(("look", "locallane"))
    return urlunparse(parsed._replace(query=urlencode(query)))


def map_links(block):
    """The two addresses a story's map hands out, both showing the map in the
    same style (light / dark / streets) the story shows it in:

      "open"   the "Open the full map" link
      "share"  what the share button sends

    The directory's map page falls back to the plain light style when the
    address has no ?style=..., and stories saved before this only kept the
    style on the iframe address. So the style is added here, when the story is
    shown, which fixes old stories as well as new ones. The pop-up sheet does
    the same in JavaScript (templates/base.html, mapLinks)."""
    if not isinstance(block, dict):
        return {"open": "", "share": ""}
    embed = block.get("embed_url") or ""
    open_url = block.get("open_url") or embed
    try:
        parsed = urlparse(open_url)
        if parsed.path.startswith("/embed/"):
            query = parse_qsl(parsed.query, keep_blank_values=True)
            if not any(key == "style" for key, _ in query):
                style = block.get("style") or dict(parse_qsl(urlparse(embed).query)).get("style")
                if style in MAP_STYLE_NAMES:
                    query.append(("style", style))
                    open_url = urlunparse(parsed._replace(query=urlencode(query)))
    except ValueError:
        pass
    # Share the styled map itself (the same page the story shows), falling back to the open link.
    return {"open": story_map_src(open_url), "share": story_map_src(embed or open_url)}


def place_embed_url(block, site_origin):
    """The address of the iframe for a "place" block (one business or hotel as a
    card) or a "places" block (several in a swipe row), or None if it isn't one
    from an allowed map host.

    It is built here at display time, not saved with the story, because a
    video the writer uploaded lives on this site and its full address (which
    the card needs) depends on where the site is being shown from. Everything
    goes back through is_map_embed_url, same as the map block."""
    if not isinstance(block, dict):
        return None
    kind = block.get("type")

    def origin_of(url):
        try:
            p = urlparse(url or "")
        except ValueError:
            return ""
        return f"{p.scheme}://{p.netloc}" if p.scheme and p.netloc else ""

    def slug_of(item):
        slug = (item.get("slug") or "").strip()
        if not slug:
            path = urlparse(item.get("embed_url") or "").path   # blocks saved by the first version
            slug = path.rsplit("/", 1)[-1] if path.startswith("/embed/card/") else ""
        return slug

    def video_url(path):
        path = (path or "").strip()
        if not path:
            return ""
        return path if path.startswith(("http://", "https://")) else (site_origin or "") + path

    base = (block.get("base") or origin_of(block.get("embed_url"))).rstrip("/")
    if not base:
        return None

    if kind == "place":
        slug = slug_of(block)
        if not slug:
            return None
        style = block.get("style") if block.get("style") in ("photo", "wide", "full", "strip") else "photo"
        params = [("style", style)]
        if block.get("book_url"):
            params += [("b", block["book_url"]), ("l", block.get("book_label") or "")]
        if video_url(block.get("video")):
            params.append(("v", video_url(block.get("video"))))
        url = f"{base}/embed/card/{slug}?{urlencode(params)}"
    elif kind == "places":
        items = []
        for item in block.get("items") or []:
            slug = slug_of(item)
            if not slug:
                continue
            entry = {"s": slug}
            if item.get("book_url"):
                entry["b"] = item["book_url"]
                if item.get("book_label"):
                    entry["l"] = item["book_label"]
            if video_url(item.get("video")):
                entry["v"] = video_url(item.get("video"))
            items.append(entry)
        if not items:
            return None
        packed = base64.urlsafe_b64encode(
            json.dumps(items[:8], separators=(",", ":"), ensure_ascii=False).encode("utf-8")).decode("ascii").rstrip("=")
        url = f"{base}/embed/stack?d={packed}"
    else:
        return None
    return url if is_map_embed_url(url) else None


def _blocks_from_legacy(article):
    """Stories written before the block-builder existed store their body as
    a plain list of paragraph strings, plus -- for the old "gallery" and
    "listicle" story types -- a separate photos/items list. This turns any
    of those shapes into the same blocks list new stories use, so
    article.html, the inline preview sheet, and the admin edit form only
    ever have to deal with one format.

    Nothing on disk is rewritten by this -- it runs again on every read --
    until the story is next saved through the builder, at which point it's
    written back out as real blocks and this stops being needed for it."""
    template = article.get("template", "standard")
    blocks = []

    for paragraph in article.get("body") or []:
        blocks.append({"type": "paragraph", "text": paragraph})

    if template == "gallery":
        for photo in article.get("photos") or []:
            blocks.append({
                "type": "photo",
                "image": photo.get("image"),
                "caption": photo.get("caption", ""),
            })
    elif template == "listicle":
        for item in article.get("items") or []:
            if item.get("heading"):
                blocks.append({"type": "subheading", "text": item["heading"]})
            if item.get("image"):
                blocks.append({"type": "photo", "image": item["image"], "caption": ""})
            for paragraph in item.get("body") or []:
                blocks.append({"type": "paragraph", "text": paragraph})

    return blocks


def _with_blocks(article):
    """Ensures an article dict has a `blocks` list, synthesizing one from
    legacy fields the first time an older story is read."""
    if article is None:
        return None
    article = dict(article)
    legacy = LEGACY_CATEGORIES.get(article.get("category"))
    if legacy:
        article["category"] = legacy[0]
        if not article.get("subcategory"):
            article["subcategory"] = legacy[1]
    # `pill` is the short label shown on cards ("Golf · Equipment"). It is
    # worked out here when a story is read and is never saved to the story's file.
    cat = CATEGORIES.get(article.get("category")) or {}
    subs = cat.get("subcategories") or {}
    sub = article.get("subcategory") or ""
    if sub not in subs:
        sub = ""
    article["subcategory"] = sub
    article["status"] = "draft" if article.get("status") == "draft" else "published"
    label = cat.get("label", "")
    article["pill"] = f"{label} · {subs[sub]}" if sub else label
    if "blocks" not in article:
        article = dict(article)
        article["blocks"] = _blocks_from_legacy(article)
    return article


def words_in_blocks(blocks):
    """Words a reader actually reads, for the read-time estimate. Counts
    prose plus list items, tip text and takeaways; tables, captions and
    media don't add reading time."""
    words = 0
    for block in blocks:
        kind = block.get("type")
        if kind in ("paragraph", "quote", "subheading", "tip"):
            words += len(plain_text(block.get("text") or "").split())
        elif kind in ("list", "takeaways"):
            for item in block.get("items") or []:
                words += len(plain_text(item).split())
    return words


def estimate_read_minutes(blocks):
    return max(1, round(words_in_blocks(blocks) / 200))


def is_draft(article):
    """Drafts are stories saved from the admin editor with "Save draft". They
    live in the same content/articles folder but are kept off the public site."""
    return (article or {}).get("status") == "draft"


def get_articles(include_drafts=False):
    """Every published article, newest first (drafts too when asked -- only the
    admin portal does that). Reads from disk on every call (not
    cached) -- there are only a few dozen of these at most, and reading
    fresh means a story saved through /admin shows up immediately without
    needing the dev server restarted, and in production each save is its
    own deploy anyway, which starts a fresh process."""
    articles = []
    if not CONTENT_DIR.exists():
        return articles
    for path in CONTENT_DIR.glob("*.json"):
        with open(path, encoding="utf-8") as f:
            article = _with_blocks(json.load(f))
        if is_draft(article) and not include_drafts:
            continue
        articles.append(article)
    articles.sort(key=lambda a: a.get("published_at", ""), reverse=True)
    return articles


def get_article(slug, include_drafts=False):
    path = CONTENT_DIR / f"{slug}.json"
    if not path.exists():
        return None
    with open(path, encoding="utf-8") as f:
        article = _with_blocks(json.load(f))
    if is_draft(article) and not include_drafts:
        return None
    return article


def get_related(article, limit=3):
    others = [a for a in get_articles() if a["slug"] != article["slug"]]
    same_category = [a for a in others if a["category"] == article["category"]]
    different_category = [a for a in others if a["category"] != article["category"]]
    return (same_category + different_category)[:limit]


MAX_FEATURED = 3


def get_featured(articles):
    """The homepage's hero stories -- picked by hand in the admin portal
    (the "Feature this story" checkbox) rather than any ranking. `articles`
    is expected already sorted newest-first (get_articles() does that), so
    if more than MAX_FEATURED are checked, the newest ones win and older
    checked boxes simply stop having an effect rather than erroring."""
    featured = [a for a in articles if a.get("featured")]
    return featured[:MAX_FEATURED]
