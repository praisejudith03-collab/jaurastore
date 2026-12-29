"""Owner directive: short brown welcome hero on the homepage.

The hero keeps the shop's own welcome words and buttons; the real Best
Sellers move upwards inside it as a photo wall (tapping a photo opens
that product), a clear "Best sellers · See all" tag opens the Best
Sellers page (price + Add to Cart on every card), the space above the
hero is plain, the separate Best Sellers section below is gone, and
How to Order plays the reference's animated five-step entrance.
Reduced-motion shoppers get none of the motion.
"""
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as fh:
        return fh.read()


def test_hero_keeps_the_shops_welcome_words_and_buttons():
    html = _read("index.html")
    assert 'class="home-hero-static home-hero-brown"' in html
    assert 'data-i18n="home.readyKicker"' in html and "Welcome · Ready to shop?" in html
    assert 'data-i18n="home.kicker"' in html and "Welcome to Jaura Store." in html
    assert 'data-i18n="home.heroLine"' in html
    assert "Experience effortless elegance and curated essentials" in html
    assert 'href="shop.html" data-i18n="home.shopNow">Shop now</a>' in html
    assert 'href="deals.html" data-i18n="nav.deals">Deals</a>' in html


def test_no_separate_best_sellers_section_below_the_hero():
    html = _read("index.html")
    assert "data-best-stack" not in html
    assert "home-promo" not in html
    assert "data-bstack-prev" not in html and "data-bstack-next" not in html
    assert "data-best-sellers-label" not in html
    app = _read("js", "app.js")
    assert "function renderBestStack" not in app


def test_plain_space_between_running_banner_and_hero_no_line_or_symbol():
    html = _read("index.html")
    # the reference's .split divider must NOT be copied onto the homepage:
    # the gap between the running banner and the hero is plain space.
    assert 'class="split"' not in html
    hero = html.index('class="home-hero-static home-hero-brown"')
    # nothing but whitespace/comments sits between header mount and hero
    between = html[html.index('<div id="site-header">'):hero]
    assert "split" not in between and "✦" not in between and "<hr" not in between
    css = _read("css", "atelier.css")
    assert "margin-top: 18px" in css  # the plain gap itself, on the hero


def test_hero_wall_moves_real_best_sellers_upwards_without_repeats():
    app = _read("js", "app.js")
    assert "function bestSellerSource" in app
    assert 'prod.badge === "bestseller"' in app and "prod.bestSeller === true" in app
    wall = app[app.index("function heroWallProducts"):]
    wall = wall[:wall.index("function renderBestSellersPage")]
    # tapping a picture opens that product's own page
    assert 'class="hero-wall-item" href="${url}"' in wall
    assert "JA.productUrl" in wall
    # no repeated picture: placeholders skipped, image URLs de-duped
    assert "_placeholder" in wall and "seenImgs" in wall
    # movement only when one unique set fills the visible wall
    assert "heroTooFew" in wall and "offsetHeight" in wall and "is-moving" in wall
    # duplicate loop set is hidden from keyboard/AT shoppers
    assert 'setAttribute("aria-hidden", "true")' in wall
    assert 'setAttribute("tabindex", "-1")' in wall
    css = _read("css", "atelier.css")
    assert "border-radius: 34px" in css           # short brown hero card
    assert "radial-gradient(120% 90% at 20% 0, #b9603f, #5c2814" in css
    assert "transform: rotate(-7deg)" in css      # the reference wall tilt
    assert "@keyframes ja-hero-up" in css and "translateY(-50%)" in css
    assert "grid-template-columns: 1fr 1fr" in css


def test_see_all_tag_opens_the_best_sellers_page():
    html = _read("index.html")
    assert 'class="hero-brown__tag" href="bestsellers.html"' in html
    assert 'data-i18n="home.seeAllBestSellers"' in html
    i18n = _read("js", "i18n.js")
    assert '"home.seeAllBestSellers": "Best sellers · See all →"' in i18n
    assert '"home.seeAllBestSellers": "Meilleures ventes · Tout voir →"' in i18n


def test_best_sellers_page_shows_all_with_price_and_add_to_cart():
    page = _read("bestsellers.html")
    assert '<body data-page="bestsellers">' in page
    assert 'data-best-grid' in page and 'data-best-count' in page
    assert 'data-i18n="home.bestSellers">Best Sellers</h1>' in page
    app = _read("js", "app.js")
    assert "function renderBestSellersPage" in app
    assert 'page === "bestsellers"' in app
    block = app[app.index("function renderBestSellersPage"):]
    block = block[:block.index("function observeHowSteps")]
    # shop cards carry the shopper-currency price and the bound Add button
    assert "JA.cardHTML(prod)" in block
    store = _read("js", "store.js")
    card = store[store.index("function cardHTML("):]
    card = card[:card.index("function startCardPlay")]
    assert "priceHTML(p)" in card and 'data-add="${p.id}"' in card
    # page is reachable clean and listed for search engines
    app_py = _read("app.py")
    assert '@app.route("/bestsellers")' in app_py and 'static_for("bestsellers.html")' in app_py
    assert '("/bestsellers.html", "0.8", "weekly")' in app_py


def test_how_to_order_keeps_its_words_with_the_animated_five_steps():
    html = _read("index.html")
    for key in ("home.step1", "home.step2", "home.step3", "home.step4", "home.step5"):
        assert f'data-i18n="{key}"' in html
    assert 'data-i18n="home.howKicker">How to Order</div>' in html
    app = _read("js", "app.js")
    assert "function observeHowSteps" in app and "how-wait" in app
    css = _read("css", "atelier.css")
    assert ".how-row.how-wait:not(.in) > div" in css
    assert "scaleY(0)" in css and "scaleY(1)" in css       # the drawing line
    assert "transition-delay: 1.2s" in css                  # fifth step stagger
    assert "border-radius: 50%" in css                      # circled step numbers


def test_reduced_motion_turns_the_new_motion_off():
    app = _read("js", "app.js")
    wall = app[app.index("function renderHeroWall"):]
    wall = wall[:wall.index("function renderBestSellersPage")]
    assert 'matchMedia("(prefers-reduced-motion: reduce)")' in wall
    css = _read("css", "atelier.css")
    block = css[css.rindex("@media (prefers-reduced-motion: reduce)"):]
    assert ".hero-wall-track { animation: none !important; }" in block
    assert ".how-row > div" in block and "opacity: 1 !important" in block


def test_everything_else_on_the_homepage_is_untouched():
    html = _read("index.html")
    # header/banner mount, Just in, Categories, most-viewed and footer stay
    for marker in ('id="site-header"', 'data-new', 'data-home-cats',
                   'data-most-viewed', 'id="site-footer"'):
        assert marker in html, marker
    # the shop scripts that power currency, cart, WhatsApp and checkout stay
    for script in ("products-data.js", "i18n.js", "store.js", "app.js"):
        assert script in html, script
