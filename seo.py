"""
Findability: everything that helps search engines, link previews and feed
readers understand the site.

  /robots.txt     what crawlers may read, and where the sitemap is
  /sitemap.xml    every public page, with the date each story was published
  /feed.xml       RSS feed of the newest stories (readers, aggregators, IFTTT)
  /og/<name>.png  a branded 1200x630 picture used when a link is shared and
                  the story has no cover photo (so the preview is never blank)

It also gives every page (through a template variable) its canonical address
and, if you've set one up, the analytics snippet:

  GOATCOUNTER_CODE   e.g. "mansfield"  ->  https://mansfield.goatcounter.com
  PLAUSIBLE_DOMAIN   e.g. "mansfield.com"

Neither is needed; with neither set, no tracking code is added. Visits while
you are signed in to the admin are never counted.

SITE_URL (the same variable the newsletter uses) should be your real address,
e.g. https://mansfield.com once you have a domain; until then the address the
visitor used is taken, upgraded to https.
"""
import io
import os
from datetime import datetime, timezone
from email.utils import format_datetime
from functools import lru_cache
from xml.sax.saxutils import escape

from flask import Blueprint, Response, abort, request, session

from content import CATEGORIES, get_article, get_articles

seo_bp = Blueprint("seo", __name__)

SITE_NAME = "LocalLane"
TAGLINE = "City walks and local picks. Draw a shape on the map and walk the best of it."
FEED_LIMIT = 30


def site_base():
    """The site's public address with no trailing slash."""
    configured = os.environ.get("SITE_URL", "").strip().rstrip("/")
    if configured:
        return configured
    base = request.url_root.rstrip("/")
    # Render terminates https in front of the app, so Flask sees http.
    local = request.host.split(":")[0] in ("localhost", "127.0.0.1", "[::1]")
    if base.startswith("http://") and not local:
        base = "https://" + base[len("http://"):]
    return base


def absolute(path_or_url):
    if not path_or_url:
        return ""
    if path_or_url.startswith(("http://", "https://")):
        return path_or_url
    return site_base() + (path_or_url if path_or_url.startswith("/") else "/" + path_or_url)


def share_image(article):
    """Picture used for link previews: the cover photo, or a generated card."""
    if article.get("cover_image"):
        return absolute(article["cover_image"])
    return absolute(f"/og/{article['slug']}.png")


def _date(value):
    try:
        return datetime.strptime((value or "")[:10], "%Y-%m-%d").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def analytics_snippet():
    """HTML to put before </head>, or '' when no tracker is configured or the
    visitor is the admin."""
    if session.get("is_admin"):
        return ""
    gc = os.environ.get("GOATCOUNTER_CODE", "").strip()
    if gc.replace("-", "").isalnum() and gc:
        return (f'<script data-goatcounter="https://{gc}.goatcounter.com/count" '
                f'async src="//gc.zgo.at/count.js"></script>')
    pd = os.environ.get("PLAUSIBLE_DOMAIN", "").strip()
    if pd and all(c.isalnum() or c in ".-" for c in pd):
        return f'<script defer data-domain="{pd}" src="https://plausible.io/js/script.js"></script>'
    return ""


def register(app):
    @app.context_processor
    def inject_seo():
        return {
            "site_base": site_base,
            "absolute": absolute,
            "share_image": share_image,
            "site_tagline": TAGLINE,
            "analytics_html": analytics_snippet,
        }


# ── robots.txt ───────────────────────────────────────────────────────────

@seo_bp.get("/robots.txt")
def robots():
    lines = [
        "User-agent: *",
        "Allow: /",
        "Disallow: /admin/",
        "Disallow: /account/",
        "Disallow: /authors/",
        "Disallow: /api/",
        "Disallow: /newsletter/unsubscribe",
        "",
        f"Sitemap: {site_base()}/sitemap.xml",
        "",
    ]
    return Response("\n".join(lines), mimetype="text/plain")


# ── sitemap.xml ──────────────────────────────────────────────────────────

@seo_bp.get("/sitemap.xml")
def sitemap():
    base = site_base()
    articles = get_articles()
    urls = [(base + "/", articles[0].get("published_at") if articles else None),
            (base + "/newsletter", None),
            (base + "/privacy", None), (base + "/terms", None), (base + "/contact", None)]

    for key, cat in CATEGORIES.items():
        in_cat = [a for a in articles if a["category"] == key]
        if not in_cat:
            continue  # an empty category page is thin content; leave it out
        urls.append((f"{base}/category/{key}", in_cat[0].get("published_at")))
        for sub in (cat.get("subcategories") or {}):
            in_sub = [a for a in in_cat if a.get("subcategory") == sub]
            if in_sub:
                urls.append((f"{base}/category/{key}/{sub}", in_sub[0].get("published_at")))

    for a in articles:
        urls.append((f"{base}/article/{a['slug']}", a.get("published_at")))

    out = ['<?xml version="1.0" encoding="UTF-8"?>',
           '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    for loc, lastmod in urls:
        out.append("  <url><loc>%s</loc>%s</url>" % (
            escape(loc), f"<lastmod>{escape(lastmod[:10])}</lastmod>" if lastmod else ""))
    out.append("</urlset>")
    return Response("\n".join(out) + "\n", mimetype="application/xml")


# ── feed.xml (RSS 2.0) ───────────────────────────────────────────────────

@seo_bp.get("/feed.xml")
def feed():
    base = site_base()
    articles = get_articles()[:FEED_LIMIT]
    newest = _date(articles[0].get("published_at")) if articles else None
    out = ['<?xml version="1.0" encoding="UTF-8"?>',
           '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" '
           'xmlns:dc="http://purl.org/dc/elements/1.1/">',
           "<channel>",
           f"<title>{escape(SITE_NAME)}</title>",
           f"<link>{escape(base)}/</link>",
           f"<description>{escape(TAGLINE)}</description>",
           "<language>en</language>",
           f'<atom:link href="{escape(base)}/feed.xml" rel="self" type="application/rss+xml"/>']
    if newest:
        out.append(f"<lastBuildDate>{format_datetime(newest)}</lastBuildDate>")
    for a in articles:
        link = f"{base}/article/{a['slug']}"
        when = _date(a.get("published_at"))
        cat = CATEGORIES.get(a.get("category"), {}).get("label")
        out.append("<item>")
        out.append(f"<title>{escape(a.get('title', ''))}</title>")
        out.append(f"<link>{escape(link)}</link>")
        out.append(f'<guid isPermaLink="true">{escape(link)}</guid>')
        if when:
            out.append(f"<pubDate>{format_datetime(when)}</pubDate>")
        if a.get("author"):
            out.append(f"<dc:creator>{escape(a['author'])}</dc:creator>")
        if cat:
            out.append(f"<category>{escape(cat)}</category>")
        out.append(f"<description>{escape(a.get('dek', ''))}</description>")
        out.append("</item>")
    out.append("</channel></rss>")
    return Response("\n".join(out) + "\n", mimetype="application/rss+xml")


# ── generated share pictures ─────────────────────────────────────────────

_FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSerif-Bold.ttf",
    "/Library/Fonts/Georgia Bold.ttf",
]
_SANS_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/Library/Fonts/Arial Bold.ttf",
]


def _font(size, sans=False):
    from PIL import ImageFont
    for path in (_SANS_CANDIDATES if sans else _FONT_CANDIDATES):
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except OSError:
                pass
    return ImageFont.load_default(size=size)  # Pillow's built-in, always there


def _wrap(draw, text, font, width, max_lines):
    lines, line = [], ""
    for word in text.split():
        trial = (line + " " + word).strip()
        if draw.textlength(trial, font=font) <= width or not line:
            line = trial
        else:
            lines.append(line)
            line = word
    if line:
        lines.append(line)
    if len(lines) > max_lines:
        lines = lines[:max_lines]
        lines[-1] = lines[-1].rstrip(" .,;:") + "…"
    return lines


@lru_cache(maxsize=128)
def _card(title, kicker):
    from PIL import Image, ImageDraw
    w, h = 1200, 630
    img = Image.new("RGB", (w, h), "#ffffff")
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, w, 14], fill="#1b4332")
    d.rectangle([0, h - 14, w, h], fill="#1b4332")
    brand = _font(64)
    d.text((72, 56), "Local", font=brand, fill="#111111")
    d.text((72 + d.textlength("Local", font=brand), 56), "Lane", font=brand, fill="#5e9a4c")
    if kicker:
        d.text((72, 190), kicker.upper(), font=_font(28), fill="#2d6a4f")
    size = 78 if len(title) < 50 else 62
    font = _font(size)
    y = 240
    for line in _wrap(d, title, font, w - 144, 3):
        d.text((72, y), line, font=font, fill="#111111")
        y += int(size * 1.22)
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=True)
    return buf.getvalue()


# ── Walk share card: the walk's own little map, its name and stops (link previews for /w/<code> and the site) ──
PAPER, INK, FOREST, MATCHA, BAMBOO, KICKER = "#f6f3ec", "#1f2522", "#2f5e3a", "#9cc77f", "#c69255", "#8a6a3c"
_SAMPLE_ROUTE = [(0.16, 0.80), (0.48, 0.52), (0.78, 0.20)]   # the default card's example walk


def _map_panel(img, box, points, area=None, colors=None):
    """A light paper map with streets, a park and the river, the route and numbered stops (points 0..1 in the box).
    With colors (one per point): just a pin in each colour, no route and no numbers (a shared list)."""
    from PIL import Image, ImageDraw, ImageFilter
    x0, y0, x1, y1 = box
    w, h = x1 - x0, y1 - y0
    panel = Image.new("RGB", (w, h), "#efe9dd")
    d = ImageDraw.Draw(panel)
    # blocks between streets (a slightly skewed grid, like the city)
    for i, gx in enumerate(range(-40, w + 60, 92)):
        d.line([(gx, 0), (gx + 70, h)], fill="#ffffff", width=9 if i % 3 else 13)
    for j, gy in enumerate(range(-20, h + 40, 78)):
        d.line([(0, gy + 30), (w, gy - 18)], fill="#ffffff", width=9 if j % 3 else 13)
    d.polygon([(w * .58, h * .62), (w * .78, h * .60), (w * .80, h * .80), (w * .60, h * .83)], fill="#dde8cf")
    d.polygon([(w * .06, h * .18), (w * .22, h * .16), (w * .23, h * .30), (w * .07, h * .32)], fill="#dde8cf")
    d.line([(w * .95, -10), (w * .86, h * .35), (w * .90, h * .7), (w * 1.02, h + 10)], fill="#c9dde3", width=34, joint="curve")
    pad = 64
    pts = [(pad + px * (w - 2 * pad), pad + py * (h - 2 * pad)) for px, py in points]
    if area and len(area) > 3:   # the shape the walker drew, dashed
        ring = [(pad + px * (w - 2 * pad), pad + py * (h - 2 * pad)) for px, py in area] + [None]
        ring[-1] = ring[0]
        for k in range(len(ring) - 1):
            if k % 2 == 0:
                d.line([ring[k], ring[k + 1]], fill=FOREST, width=3)
    if len(pts) > 1 and not colors:
        glow = Image.new("L", (w, h), 0)   # a soft matcha glow under the route
        ImageDraw.Draw(glow).line(pts, fill=190, width=26, joint="curve")
        panel.paste(Image.new("RGB", (w, h), MATCHA), (0, 0), glow.filter(ImageFilter.GaussianBlur(7)))
        d = ImageDraw.Draw(panel)
        d.line(pts, fill="#ffffff", width=14, joint="curve")
        d.line(pts, fill=FOREST, width=8, joint="curve")
    if colors:
        for (px, py), c in list(zip(pts, colors))[:40]:
            d.ellipse([px - 17, py - 17, px + 17, py + 17], fill="#ffffff")
            d.ellipse([px - 13, py - 13, px + 13, py + 13], fill=c)
        pts = []
    num = _font(24, sans=True)
    for i, (px, py) in enumerate(pts[:9]):
        d.ellipse([px - 25, py - 25, px + 25, py + 25], fill="#ffffff")
        d.ellipse([px - 21, py - 21, px + 21, py + 21], fill=BAMBOO)
        label = str(i + 1)
        tw = d.textlength(label, font=num)
        d.text((px - tw / 2, py - 15), label, font=num, fill="#ffffff")
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, w - 1, h - 1], radius=30, fill=255)
    img.paste(panel, (x0, y0), mask)
    ImageDraw.Draw(img).rounded_rectangle([x0, y0, x1 - 1, y1 - 1], radius=30, outline="#c4e0ae", width=3)


def _normalise(coords):
    """[(lng, lat), ...] -> [(x, y)] in 0..1, north up, keeping the shape's proportions."""
    import math
    if not coords:
        return []
    lat0 = sum(c[1] for c in coords) / len(coords)
    k = math.cos(math.radians(lat0))
    xs = [c[0] * k for c in coords]
    ys = [-c[1] for c in coords]
    span = max(max(xs) - min(xs), max(ys) - min(ys)) or 1e-9
    cx, cy = (max(xs) + min(xs)) / 2, (max(ys) + min(ys)) / 2
    return [(0.5 + (x - cx) / span, 0.5 + (y - cy) / span) for x, y in zip(xs, ys)]


def walk_card(title, stops, kicker, coords=None, area=None, footer=""):
    """1200x630 PNG: brand, kicker, title and stop names on the left; the walk's map on the right."""
    from PIL import Image, ImageDraw
    w, h = 1200, 630
    img = Image.new("RGB", (w, h), PAPER)
    d = ImageDraw.Draw(img)
    brand = _font(46)
    d.text((64, 52), "Local", font=brand, fill=INK)
    d.text((64 + d.textlength("Local", font=brand), 52), "Lane", font=brand, fill="#5e9a4c")
    y = 136
    if kicker:
        d.text((66, y), kicker.upper(), font=_font(21, sans=True), fill=KICKER)
        y += 40
    size = 54 if len(title) < 34 else 44
    tfont = _font(size)
    for line in _wrap(d, title, tfont, 520, 3):
        d.text((64, y), line, font=tfont, fill=INK)
        y += int(size * 1.18)
    y += 14
    sfont, nfont = _font(24, sans=True), _font(17, sans=True)
    shown = stops[:4]
    for i, name in enumerate(shown):
        if y > h - 110:
            break
        d.ellipse([64, y + 2, 94, y + 32], fill=BAMBOO)
        n = str(i + 1)
        d.text((79 - d.textlength(n, font=nfont) / 2, y + 7), n, font=nfont, fill="#ffffff")
        line = _wrap(d, name, sfont, 470, 1)[0] if name else ""
        d.text((108, y + 3), line, font=sfont, fill=INK)
        y += 46
    if len(stops) > len(shown) and y <= h - 110:
        d.text((108, y + 2), f"+ {len(stops) - len(shown)} more", font=_font(21, sans=True), fill="#6e7570")
    if footer:
        d.text((66, h - 64), footer, font=_font(20, sans=True), fill=FOREST)
    pts = _normalise(coords) if coords and len(coords) >= 2 else list(_SAMPLE_ROUTE)
    ring = None
    if area and coords and len(coords) >= 2:
        both = _normalise(list(coords) + list(area))
        pts, ring = both[:len(coords)], both[len(coords):]
    _map_panel(img, (650, 40, 1160, 590), pts, ring)
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=True)
    return buf.getvalue()


def list_card(title, names, colors, kicker, coords=None, footer=""):
    """1200x630 PNG for a shared list: brand, kicker, title and the first places (each with its colour) on
    the left; the places as coloured pins on the right (no route)."""
    from PIL import Image, ImageDraw
    w, h = 1200, 630
    img = Image.new("RGB", (w, h), PAPER)
    d = ImageDraw.Draw(img)
    brand = _font(46)
    d.text((64, 52), "Local", font=brand, fill=INK)
    d.text((64 + d.textlength("Local", font=brand), 52), "Lane", font=brand, fill="#5e9a4c")
    y = 136
    if kicker:
        d.text((66, y), kicker.upper(), font=_font(21, sans=True), fill=KICKER)
        y += 40
    size = 54 if len(title) < 34 else 44
    tfont = _font(size)
    for line in _wrap(d, title, tfont, 520, 3):
        d.text((64, y), line, font=tfont, fill=INK)
        y += int(size * 1.18)
    y += 14
    sfont = _font(24, sans=True)
    shown = 0
    for name, c in zip(names[:5], colors[:5]):
        if y > h - 110:
            break
        d.ellipse([68, y + 7, 90, y + 29], fill=c)
        d.text((108, y + 3), _wrap(d, name, sfont, 470, 1)[0] if name else "", font=sfont, fill=INK)
        y += 46
        shown += 1
    if len(names) > shown and y <= h - 110:
        d.text((108, y + 2), f"+ {len(names) - shown} more", font=_font(21, sans=True), fill="#6e7570")
    if footer:
        d.text((66, h - 64), footer, font=_font(20, sans=True), fill=FOREST)
    pts = _normalise(coords) if coords else [(0.5, 0.5)]
    _map_panel(img, (650, 40, 1160, 590), pts, None, colors[:len(pts)] if coords else ["#2f5e3a"])
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=True)
    return buf.getvalue()


def _host():
    base = site_base()
    return base.split("://", 1)[-1]


@seo_bp.get("/og/<name>.png")
def og_image(name):
    if name == "default":   # the site's own preview: the example walk and what LocalLane does
        png = walk_card("Draw a shape on the map. Walk the best of it.",
                        ["Your favourite coffee", "A hidden courtyard", "Dinner with a view"],
                        "City walks and local picks", footer="Plan a walk at " + _host())
        resp = Response(png, mimetype="image/png")
        resp.headers["Cache-Control"] = "public, max-age=86400"
        return resp
    else:
        article = get_article(name)
        if not article:
            abort(404)
        title = article.get("title", "")
        kicker = CATEGORIES.get(article.get("category"), {}).get("label", "")
    resp = Response(_card(title, kicker), mimetype="image/png")
    resp.headers["Cache-Control"] = "public, max-age=86400"
    return resp
