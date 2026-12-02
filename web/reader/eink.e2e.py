"""Run with a Go server binary embedding the static assets."""

import argparse
from pathlib import Path
import re
import runpy
import secrets
import tempfile
import time
from zipfile import ZipFile

from playwright.sync_api import expect, sync_playwright


helpers = runpy.run_path(str(Path(__file__).with_name("progress.e2e.py")))
temporary_server = helpers["temporary_server"]
png_page = helpers["png_page"]
DEVICES = "/admin/api/me/devices"


def json_request(context, origin, method, path, data=None):
    response = context.request.fetch(path, method=method, data=data, headers={"Origin": origin, "X-FK115-UI": "1"})
    assert response.ok, f"{method} {path} returned HTTP {response.status}"
    return response.json() if response.status != 204 else None


def prepare_library(context, origin, root, password):
    def api(method, path, data=None):
        return json_request(context, origin, method, path, data)

    api("POST", "/admin/api/auth/setup", {"username": "eink-reader", "password": password})
    for number in range(78):
        folder = root / f"Fixture {number:02}"
        folder.mkdir(parents=True)
        if number == 0:
            with ZipFile(folder / "Volume 01.cbz", "w") as archive:
                archive.writestr("001.png", png_page(1))
                archive.writestr("002.png", png_page(2))
        else:
            (folder / "Volume 01.cbz").write_bytes(b"directory-scan fixture")
    library = api("POST", "/api/agent/v1/libraries", {
        "name": "E-ink fixture library", "providerType": "local", "rootPath": str(root),
    })
    api("POST", f"/api/agent/v1/libraries/{library['id']}/scan")
    deadline = time.monotonic() + 15
    while api("GET", "/api/v1/series?size=1")["totalElements"] != 78:
        assert time.monotonic() < deadline, "scan did not finish"
        time.sleep(0.05)
    series = api("GET", "/api/v1/series?search=Fixture%2000")["content"][0]["id"]
    book = api("GET", f"/api/v1/series/{series}/books")["content"][0]
    assert book["media"]["pagesCount"] == 0, "browse populated the archive index"
    api("PATCH", f"/api/v1/books/{book['id']}/read-progress", {"page": 2, "completed": False})
    collection = api("POST", "/api/v1/collections", {"name": "Fixture collection", "seriesIds": [series]})
    readlist = api("POST", "/api/v1/readlists", {"name": "Fixture readlist", "bookIds": [book["id"]]})
    return library["id"], series, book["id"], collection["id"], readlist["id"]


def assert_layout(page, expect_tiles=True):
    expect(page.locator("#grid")).to_have_attribute("aria-busy", "false")
    if expect_tiles:
        expect(page.locator(".tile").first).to_be_visible()
    assert page.evaluate("""() => {
      const nodes = [...document.querySelectorAll('body, nav a, .tile, #pager button, #view-bar a')];
      const black = 'rgb(0, 0, 0)', white = 'rgb(255, 255, 255)';
      const grid = document.querySelector('#grid');
      const fits = (node) => node.scrollHeight <= node.clientHeight && node.scrollWidth <= node.clientWidth;
      const bounds = (selector) => document.querySelector(selector).getBoundingClientRect();
      const short = innerHeight <= 370;
      const nav = document.querySelector('nav[aria-label="主导航"]');
      const navBounds = nav.getBoundingClientRect();
      const tabs = [...nav.querySelectorAll('a')];
      const header = bounds('#view-bar');
      const leftHeader = document.querySelector('#home-views').hidden ? '#view-title' : '#home-views';
      return [document.documentElement, document.body, grid, nav, document.querySelector('#view-bar'),
        document.querySelector('#pager')].every(fits) &&
        navBounds.bottom === innerHeight && navBounds.top === bounds('#pager').bottom &&
        navBounds.height === (short ? 36 : 44) && getComputedStyle(nav).borderTopWidth === '1px' &&
        tabs.length === 5 && tabs.every((tab, index) => {
          const box = tab.getBoundingClientRect();
          return Math.abs(box.width - navBounds.width / 5) < 0.1 &&
            Math.abs(box.left - navBounds.left - index * navBounds.width / 5) < 0.1 &&
            box.top === navBounds.top + 1 && box.bottom === navBounds.bottom &&
            getComputedStyle(tab).whiteSpace === 'nowrap' && fits(tab);
        }) &&
        header.height === (short ? 36 : 40) &&
        [leftHeader, '#search', '#standard'].every((selector) => {
          const box = bounds(selector);
          return box.top >= header.top && box.bottom <= header.bottom &&
            box.left >= header.left && box.right <= header.right;
        }) &&
        bounds(leftHeader).right <= bounds('#search').left &&
        bounds('#search').right <= bounds('#standard').left &&
        nodes.every((node) => {
          const style = getComputedStyle(node);
          const inverted = node.hasAttribute('aria-current');
          return style.transitionDuration === '0s' && style.animationName === 'none' &&
            style.color === (inverted ? white : black) &&
            style.backgroundColor === (inverted ? black : white);
        }) &&
        [...document.querySelectorAll('.tile')].every((tile) => {
          const slot = tile.querySelector('.tile-cover');
          const frame = slot.getBoundingClientRect();
          const card = tile.getBoundingClientRect();
          const gridBox = grid.getBoundingClientRect();
          return getComputedStyle(tile).borderTopWidth === '0px' &&
            getComputedStyle(slot).borderTopWidth === '0px' &&
            frame.width === card.width - 8 && frame.height > 0 &&
            frame.bottom <= tile.querySelector('strong').getBoundingClientRect().top &&
            tile.lastElementChild.getBoundingClientRect().bottom <= card.bottom &&
            card.left >= gridBox.left && card.right <= gridBox.right &&
            card.top >= gridBox.top && card.bottom <= gridBox.bottom;
        });
    }"""), "shell layout exceeded the viewport or used unexpected computed styles"


def assert_grid_size(page, cols, rows):
    expect(page.locator(".tile")).to_have_count(cols * rows)
    assert page.locator(".tile").evaluate_all("""(tiles, cols) => tiles.every((tile, index) => {
      const box = tile.getBoundingClientRect();
      const firstInRow = tiles[index - index % cols].getBoundingClientRect();
      const firstInColumn = tiles[index % cols].getBoundingClientRect();
      return box.top === firstInRow.top && box.left === firstInColumn.left &&
        (index % cols === 0 || box.left > tiles[index - 1].getBoundingClientRect().right) &&
        (index < cols || box.top > tiles[index - cols].getBoundingClientRect().bottom);
    })""", cols)


def assert_focus_order(page, tile_count):
    for selector in (
        "#recent", "#continuing", "#search-input", "#search button", "#standard",
        *(f".tile:nth-child({i + 1})" for i in range(tile_count)),
        "#page-number", "#jump button", "#next",
        "#nav-home", "#nav-libraries", "#nav-collections", "#nav-readlists", "#nav-history",
    ):
        page.keyboard.press("Tab")
        expect(page.locator(selector)).to_be_focused()


def pagination(page):
    def on_page(number):
        expect(page.locator("#grid")).to_have_attribute("aria-busy", "false")
        expect(page.get_by_role("spinbutton", name="页码")).to_have_value(str(number))
        assert_layout(page)

    page.goto("/eink")
    on_page(1)
    first_page = page.locator(".tile").all_text_contents()
    assert len(first_page) > 1
    page.get_by_role("button", name="下一页").click()
    on_page(2)
    assert set(first_page).isdisjoint(page.locator(".tile").all_text_contents())
    page.get_by_role("button", name="上一页").click()
    on_page(1)
    page.keyboard.press("PageDown")
    on_page(2)
    page.keyboard.press("PageUp")
    on_page(1)
    page.evaluate("window.__fk115EinkKey('next')")
    on_page(2)
    page.evaluate("window.__fk115EinkKey('prev')")
    on_page(1)
    page.get_by_role("spinbutton", name="页码").fill("2")
    page.get_by_role("button", name="跳转").click()
    on_page(2)
    page.goto("/eink")
    on_page(1)
    return len(first_page)


def book_launch(page, series, book):
    page.goto(f"/eink/series/{series}")
    expect(page.locator("#series-meta")).to_contain_text("1 卷")
    link = page.get_by_role("link", name=re.compile("Volume 01.*第 2 页"))
    link.click()
    modal = page.get_by_role("dialog")
    expect(modal).to_contain_text("网页阅读器未做电纸书适配，推荐安装官方 Android 客户端")
    open_reader = modal.get_by_role("link", name="继续打开网页阅读器")
    expect(open_reader).to_have_attribute("href", f"/reader/book/{book}?page=2")
    modal.get_by_role("button", name="取消").click()
    expect(modal).to_be_hidden()
    page.evaluate("window.MangaAlphaAndroid = {}")
    reader_url = re.compile(rf"/reader/book/{re.escape(book)}\?page=2$")
    page.route(reader_url, lambda route: route.fulfill(body="Reader launch intercepted"))
    with page.expect_request(reader_url):
        link.click()
    expect(page).to_have_url(reader_url)
    expect(modal).to_have_count(0)
    page.unroute(reader_url)


def account_devices(page, context, origin):
    page.goto("/account")
    expect(page.get_by_role("heading", name="设备与电纸书模式")).to_be_visible()
    page.get_by_role("button", name="将本设备设为电纸书模式").click()
    expect(page.get_by_role("button", name="将本设备设为标准版")).to_be_visible()
    current = json_request(context, origin, "GET", "/admin/api/me")["currentDevice"]

    remote = json_request(context, origin, "POST", DEVICES + "/register", {"label": "Remote tablet"})
    context.add_cookies([{"name": "fk115_device_id", "value": current["deviceId"], "url": origin}])
    page.reload()
    row = page.locator(f'tr[data-device-id="{remote["deviceId"]}"]')
    toggle = row.get_by_role("checkbox", name="电纸书模式")
    toggle.check()
    expect(toggle).to_be_checked()
    expect(row).to_contain_text("已开启")
    row.get_by_role("textbox", name="设备名称").fill("Renamed tablet")
    row.get_by_role("button", name="保存").click()
    expect(row.get_by_role("textbox", name="设备名称")).to_have_value("Renamed tablet")
    devices = json_request(context, origin, "GET", DEVICES)
    assert any(device["label"] == "Renamed tablet" and device["isEink"] and not device["current"] for device in devices)
    row.get_by_role("button", name="删除").click()
    page.get_by_role("dialog").get_by_role("button", name="删除").click()
    expect(row).to_have_count(0)
    page.goto("/")
    expect(page).to_have_url(re.compile(r"/eink$"))
    page.get_by_role("link", name="标准版").click()
    expect(page).to_have_url(re.compile(r"/\?standard=1$"))
    page.goto("/")
    expect(page).to_have_url(re.compile(r"/\?standard=1$"))
    page.evaluate("sessionStorage.clear()")
    page.goto("/?standard=1")
    expect(page.locator("#app")).to_be_visible()
    page.goto("/")
    expect(page).to_have_url(re.compile(r"/eink$"))


def library_controls(page, library):
    page.goto("/eink/libraries?page=2&sort=lastModifiedDate,desc&merge=0")
    assert_layout(page)
    expect(page.locator(".tile").first).to_have_attribute("href", re.compile(r"^/eink/series/"))
    page.get_by_role("combobox", name="作品排序").select_option("bgmRank,asc")
    expect(page).to_have_url(re.compile(r"/eink/libraries\?sort=bgmRank%2Casc&merge=0$"))
    page.get_by_role("checkbox", name="合并同名").check()
    expect(page).to_have_url(re.compile(r"/eink/libraries\?sort=bgmRank%2Casc&merge=1$"))
    expect(page.get_by_role("checkbox", name="合并同名")).to_be_checked()
    page.get_by_role("link", name="E-ink fixture library").click()
    expect(page).to_have_url(re.compile(rf"/eink/libraries/{re.escape(library)}\?sort=bgmRank%2Casc&merge=1$"))
    page.get_by_role("searchbox", name="快速搜索").fill("Fixture 00")
    page.get_by_role("button", name="搜索").click()
    expect(page).to_have_url(re.compile(r"search=Fixture\+00&sort=bgmRank%2Casc&merge=1$"))
    expect(page.locator(".tile")).to_have_count(1)
    expect(page.locator(".tile-cover img")).to_be_visible()
    assert_layout(page)


def android_settings(context):
    page = context.new_page()
    try:
        page.add_init_script("window.MangaAlphaAndroid = { isApp: function () { return true; } };")
        page.set_viewport_size({"width": 360, "height": 800})
        page.route("**/__android/settings", lambda route: route.fulfill(body="Native settings intercepted"))
        page.goto("/eink")
        assert_layout(page)
        settings = page.get_by_role("link", name="模式设置")
        expect(settings).to_have_attribute("href", "/__android/settings")
        settings.click()
        expect(page).to_have_url(re.compile(r"/__android/settings$"))
    finally:
        page.close()


def cover_geometry(page):
    covers = re.compile(r"/api/v1/series/[^/]+/thumbnail\?")
    pngs = [png_page(1, width=116, height=400), png_page(2, width=496, height=200)]
    index = 0

    def cover(route):
        nonlocal index
        png = pngs[index % 2]
        index += 1
        route.fulfill(content_type="image/png", body=png)

    page.route(covers, cover)
    try:
        page.set_viewport_size({"width": 580, "height": 270})
        page.goto("/eink/libraries")
        expect(page.get_by_role("combobox", name="书库切换")).to_be_visible()
        assert_layout(page)
        assert_grid_size(page, 3, 1)
        page.wait_for_function("""() => {
          const imgs = [...document.querySelectorAll('.tile-cover img')];
          return imgs.length >= 2 && imgs.every((img) => !img.hidden);
        }""")
        geometry = page.locator(".tile-cover img").evaluate_all("""(imgs) => imgs.map((img) => {
          const frame = img.parentElement.getBoundingClientRect();
          const bounds = img.getBoundingClientRect();
          const style = getComputedStyle(img);
          const borders = ['Top', 'Right', 'Bottom', 'Left'].map((side) => parseFloat(style['border' + side + 'Width']));
          const contentWidth = bounds.width - borders[1] - borders[3];
          const contentHeight = bounds.height - borders[0] - borders[2];
          return {
            ratio: img.naturalWidth / img.naturalHeight,
            thinBorder: borders.every((width) => width === 1) && style.borderTopColor === 'rgb(0, 0, 0)' &&
              style.borderTopStyle === 'solid' && style.boxSizing === 'border-box',
            contained: contentWidth > 0 && contentHeight > 0 &&
              bounds.width <= frame.width && bounds.height <= frame.height,
            proportional: Math.abs(contentWidth - contentHeight * img.naturalWidth / img.naturalHeight) < 0.1,
            centered: Math.abs(bounds.x + bounds.width / 2 - frame.x - frame.width / 2) < 0.1 &&
              Math.abs(bounds.y + bounds.height / 2 - frame.y - frame.height / 2) < 0.1,
          };
        })""")
        assert {item["ratio"] for item in geometry} == {0.29, 2.48}, geometry
        assert all(all(value for key, value in item.items() if key != "ratio") for item in geometry), geometry
    finally:
        page.unroute(covers)


def run(browser, origin, root):
    password = secrets.token_urlsafe(24)
    context = browser.new_context(base_url=origin, viewport={"width": 1200, "height": 800})
    library, series, book, collection, readlist = prepare_library(context, origin, root / "comics", password)
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))

    desktop_capacity = pagination(page)
    assert_grid_size(page, 5, 3)
    page.set_viewport_size({"width": 768, "height": 1024})
    assert_grid_size(page, 4, 4)
    assert_layout(page)
    portrait_capacity = pagination(page)
    assert desktop_capacity != portrait_capacity
    for width, height, cols, rows in ((360, 800, 2, 3), (600, 800, 3, 3), (768, 1024, 4, 4), (580, 270, 3, 1)):
        page.set_viewport_size({"width": width, "height": height})
        page.goto("/eink")
        assert_layout(page)
        assert_grid_size(page, cols, rows)
        expect(page.locator('nav a[aria-current="page"]')).to_have_text("首页")
        assert_focus_order(page, cols * rows)
        assert_layout(page)
    page.set_viewport_size({"width": 768, "height": 1024})
    for route in (
        "/eink?view=continue", "/eink/libraries", f"/eink/libraries/{library}?search=Fixture%2000",
        "/eink/collections", f"/eink/collections/{collection}", "/eink/readlists",
        f"/eink/readlists/{readlist}", "/eink/history", f"/eink/series/{series}",
    ):
        page.goto(route)
        assert_layout(page)
        expect(page.locator(".tile-cover img").first).to_be_visible()
    library_controls(page, library)
    assert json_request(context, origin, "GET", f"/api/v1/books/{book}")["media"]["pagesCount"] == 0
    cover_geometry(page)
    book_launch(page, series, book)

    page.set_viewport_size({"width": 360, "height": 800})
    account_devices(page, context, origin)
    assert_layout(page)
    page.goto("/eink/libraries")
    expect(page.get_by_role("combobox", name="书库切换")).to_be_visible()
    assert_layout(page)
    android_settings(context)
    assert not errors, errors
    print(f"PASS e-ink desktop ({desktop_capacity} items), portrait ({portrait_capacity} items), resize, navigation, pager, and both book launch paths")
    print("PASS four compact/portrait viewports, equal bottom tabs, zero scrolling, and keyboard focus order")
    print("PASS library controls, cover proportions and centering, and cold archive pagesCount remains zero")
    print("PASS device registration, label editing, remote toggle, deletion, standard-mode override, and native settings link")
    context.close()

    with browser.new_context(base_url=origin) as guest:
        page = guest.new_page()
        page.goto("/eink/history")
        expect(page).to_have_url(re.compile(r"/login\?redirect="))
        page.get_by_label("用户名").fill("eink-reader")
        page.get_by_label("密码").fill(password)
        page.get_by_role("button", name="登录").click()
        expect(page).to_have_url(re.compile(r"/eink/history$"))
        assert_layout(page)
    print("PASS unauthenticated e-ink redirect and legacy login")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("server", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="eink-e2e-") as directory, sync_playwright() as playwright:
        root = Path(directory)
        with temporary_server(args.server.resolve(), root) as origin:
            browser = playwright.chromium.launch(args=["--no-proxy-server"])
            try:
                run(browser, origin, root)
            finally:
                browser.close()


if __name__ == "__main__":
    main()
