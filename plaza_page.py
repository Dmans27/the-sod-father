"""
Plaza maps inside LocalLane: /plaza/<slug> (e.g. /plaza/mizner-park).

The directory app draws the plaza -- every store pinned, pills, store cards -- at
<DIRECTORY_URL>/embed/plaza/<slug> (ai-app: plaza_maps.py, plazas.py). This page shows it
full screen under LocalLane's own header, so it opens inside the app like any other page.
Which plazas exist is decided by the directory: an unknown one shows its "not found" page.
"""

import re

from flask import Blueprint, abort, render_template

from content import CATEGORIES
from walk_planner import directory_url

plaza_bp = Blueprint("plaza", __name__)

_SLUG = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$")


@plaza_bp.get("/plaza/<slug>")
def plaza_page(slug):
    base = directory_url()
    if not base or not _SLUG.match(slug):
        abort(404)
    name = " ".join(w.capitalize() for w in slug.split("-"))
    return render_template("plaza.html", map_src=f"{base}/embed/plaza/{slug}", plaza_name=name,
                           categories=CATEGORIES, active_category=None)
