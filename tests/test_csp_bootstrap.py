"""The strict script CSP must not depend on inline executable markup."""
from html.parser import HTMLParser
from pathlib import Path
import re

ROOT = Path(__file__).parents[1]


class _MarkupAudit(HTMLParser):
    def __init__(self):
        super().__init__()
        self.inline_scripts = []
        self.inline_handlers = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag.lower() == "script" and not attrs.get("src") \
                and attrs.get("type", "").lower() != "application/ld+json":
            self.inline_scripts.append(attrs)
        self.inline_handlers.extend(name for name in attrs if name.lower().startswith("on"))


def test_html_has_no_executable_inline_scripts_or_event_handlers():
    for page in ROOT.glob("*.html"):
        audit = _MarkupAudit()
        audit.feed(page.read_text(encoding="utf-8"))
        assert not audit.inline_scripts, page.name
        assert not audit.inline_handlers, (page.name, audit.inline_handlers)


def test_image_fallbacks_use_the_shared_capture_listener():
    for name in ("js/store.js", "js/app.js", "js/admin.js"):
        source = (ROOT / name).read_text(encoding="utf-8")
        assert 'onerror="fallbackImg(event)"' not in source, name
        assert r'onerror=\"fallbackImg(event)\"' not in source, name
    store = (ROOT / "js/store.js").read_text(encoding="utf-8")
    assert 'data-fallback-img' in store
    assert re.search(r'addEventListener\("error"[\s\S]*?\}, true\)', store)


def test_bootstrap_is_external_and_early_fetch_stays_non_deferred():
    for name in ("index.html", "shop.html", "deals.html"):
        html = (ROOT / name).read_text(encoding="utf-8")
        assert re.search(r'<script src="js/boot\.js[^"]*" data-early-catalog="1"></script>', html), name
        assert not re.search(r'<script defer src="js/boot\.js[^"]*" data-early-catalog="1"', html), name
    for name in ("checkout.html", "404.html"):
        html = (ROOT / name).read_text(encoding="utf-8")
        assert '<script defer src="js/boot.js' in html, name
    assert 'data-early-catalog="1"' in (ROOT / "js/boot.js").read_text(encoding="utf-8") or \
        'getAttribute("data-early-catalog")' in (ROOT / "js/boot.js").read_text(encoding="utf-8")
    assert './js/boot.js' in (ROOT / "sw.js").read_text(encoding="utf-8")
