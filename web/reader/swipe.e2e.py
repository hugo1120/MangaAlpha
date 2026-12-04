"""Exercise mobile touch swipe paging, bottom progress bar direction, and guards in headless Chromium."""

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

TOTAL_PAGES = 6


def build_swipe_fixtures(comic_dir):
    normal_pages = [png_page(i, width=320, height=560) for i in range(1, TOTAL_PAGES + 1)]
    volumes_dir = comic_dir / "SwipeVolumes"
    volumes_dir.mkdir(parents=True)
    for volume in (1, 2):
        with ZipFile(volumes_dir / f"Volume {volume:02}.cbz", "w") as archive:
            for idx, data in enumerate(normal_pages, 1):
                archive.writestr(f"{idx:03}.png", data)

    wide_dir = comic_dir / "WidePage"
    wide_dir.mkdir(parents=True)
    with ZipFile(wide_dir / "Volume 01.cbz", "w") as archive:
        for idx in range(1, TOTAL_PAGES + 1):
            archive.writestr(f"{idx:03}.png", png_page(idx, width=1200, height=500))


def setup_fixture(context, origin, comic_dir):
    headers = {"Origin": origin, "X-FK115-UI": "1"}

    def call(method, path, data=None):
        resp = context.request.fetch(path, method=method, data=data, headers=headers)
        assert resp.ok, f"{method} {path} returned HTTP {resp.status}"
        return resp.json() if resp.status != 204 else None

    call("POST", "/admin/api/auth/setup", {
        "username": "swipe-test",
        "password": secrets.token_urlsafe(24),
    })
    build_swipe_fixtures(comic_dir)
    library = call("POST", "/api/agent/v1/libraries", {
        "name": "Swipe test library",
        "providerType": "local",
        "rootPath": str(comic_dir),
    })
    call("POST", f"/api/agent/v1/libraries/{library['id']}/scan")
    deadline = time.monotonic() + 15
    while True:
        items = call("GET", "/api/agent/v1/series")["items"]
        if len(items) == 2:
            break
        assert time.monotonic() < deadline, "scan did not finish in time"
        time.sleep(0.05)

    series = {item["folderName"]: item["id"] for item in items}

    def books(name):
        return call(
            "GET",
            f"/api/v1/series/{series[name]}/books?unpaged=true&sort=metadata.numberSort,asc",
        )["content"]

    return call, series, books


def cdp_swipe(cdp, start_x, start_y, end_x, end_y, steps=6, step_delay_ms=12):
    cdp.send("Input.dispatchTouchEvent", {
        "type": "touchStart",
        "touchPoints": [{"x": start_x, "y": start_y, "id": 1}],
    })
    for step in range(1, steps + 1):
        ratio = step / steps
        x = round(start_x + (end_x - start_x) * ratio)
        y = round(start_y + (end_y - start_y) * ratio)
        cdp.send("Input.dispatchTouchEvent", {
            "type": "touchMove",
            "touchPoints": [{"x": x, "y": y, "id": 1}],
        })
        time.sleep(step_delay_ms / 1000.0)
    cdp.send("Input.dispatchTouchEvent", {
        "type": "touchEnd",
        "touchPoints": [],
    })


def expect_indicator(page, current_label, rtl, total=TOTAL_PAGES):
    indicator = f"{total}/{current_label}" if rtl else f"{current_label}/{total}"
    expect(page.get_by_text(indicator, exact=True).last).to_be_visible()


def measure_progress_bar(page, current_num, total_num):
    return page.evaluate(
        """({ currentNum, totalNum }) => {
            const pNodes = [...document.querySelectorAll('p')];
            const currentEl = pNodes.find((el) =>
                el.childElementCount === 0 &&
                el.textContent.trim() === String(currentNum) &&
                el.parentElement &&
                [...el.parentElement.children].some((sib) =>
                    sib !== el && sib.tagName === 'P' && sib.textContent.trim() === String(totalNum)
                ),
            );
            if (!currentEl || !currentEl.parentElement) {
                return { error: `missing progress bar labels ${currentNum}/${totalNum}` };
            }
            const rootEl = currentEl.parentElement;
            const totalEl = [...rootEl.children].find(
                (sib) => sib !== currentEl && sib.tagName === 'P' && sib.textContent.trim() === String(totalNum),
            );
            const barRect = rootEl.getBoundingClientRect();
            const curRect = currentEl.getBoundingClientRect();
            const totRect = totalEl.getBoundingClientRect();
            const trackEl = currentEl.nextElementSibling;
            const trackRect = trackEl.getBoundingClientRect();
            const thumbEl = [...trackEl.querySelectorAll('div')].find((el) => {
                const cs = getComputedStyle(el);
                return cs.cursor === 'grab' || cs.cursor === 'grabbing';
            });
            const thumbRect = thumbEl ? thumbEl.getBoundingClientRect() : null;
            return {
                barRect: { x: barRect.x, y: barRect.y, width: barRect.width, height: barRect.height },
                currentX: curRect.x,
                totalX: totRect.x,
                currentY: curRect.y,
                totalY: totRect.y,
                trackRect: { x: trackRect.x, y: trackRect.y, width: trackRect.width, height: trackRect.height },
                thumbX: thumbRect ? thumbRect.x + thumbRect.width / 2 : null,
            };
        }""",
        {"currentNum": current_num, "totalNum": total_num},
    )


def assert_bottom_horizontal_bar(metrics, rtl):
    assert "error" not in metrics, metrics
    bar = metrics["barRect"]
    track = metrics["trackRect"]
    assert bar["width"] > bar["height"], f"expected horizontal bottom bar, got {bar}"
    assert bar["y"] > 500, f"expected bar near bottom of 844px viewport, got {bar}"
    assert track["width"] > track["height"], f"expected horizontal track, got {track}"
    assert abs(metrics["currentY"] - metrics["totalY"]) < 10, metrics
    if rtl:
        assert metrics["currentX"] > metrics["totalX"], f"RTL should place current page on right: {metrics}"
    else:
        assert metrics["currentX"] < metrics["totalX"], f"LTR should place current page on left: {metrics}"


def run_mobile_tests(browser, origin, storage_state, call, series, books):
    context = browser.new_context(
        base_url=origin,
        storage_state=storage_state,
        viewport={"width": 390, "height": 844},
        has_touch=True,
        is_mobile=True,
    )
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    cdp = context.new_cdp_session(page)

    try:
        vol1, vol2 = books("SwipeVolumes")
        entry_url = f"/reader/series/{series['SwipeVolumes']}/book/{vol1['id']}"

        # 1. Fresh defaults: single-page RTL + BOTTOM horizontal progress bar
        page.goto(entry_url)
        expect(page.get_by_role("img", name="Page #1", exact=True)).to_be_visible()
        expect_indicator(page, 1, rtl=True)

        # Open overlay by tapping center to inspect default progress bar
        page.touchscreen.tap(195, 422)
        expect(page.get_by_text("Volume 01.cbz").first).to_be_visible()
        page.wait_for_timeout(300)
        bar_rtl_p1 = measure_progress_bar(page, 1, TOTAL_PAGES)
        assert_bottom_horizontal_bar(bar_rtl_p1, rtl=True)

        # Close overlay
        page.touchscreen.tap(195, 422)
        expect(page.get_by_text("Volume 01.cbz").first).not_to_be_visible()

        # RTL: swipe left-to-right (dx = +120) -> page advances strictly 1 -> 2 (no double flip)
        cdp_swipe(cdp, 80, 422, 200, 422)
        expect(page.get_by_role("img", name="Page #2", exact=True)).to_be_visible()
        expect_indicator(page, 2, rtl=True)
        page.wait_for_timeout(150)
        expect_indicator(page, 2, rtl=True)

        # Synthetic trailing click after a short swipe must be eaten (no 2 -> 4 or 2 -> 1 bounce)
        page.evaluate("""() => {
            const target = document.querySelector('img[alt="Page #2"]')?.closest('.MuiStack-root')
                || document.elementFromPoint(195, 422);
            const makeTouch = (x, y) => new Touch({
                identifier: 99, target, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y,
            });
            target.dispatchEvent(new TouchEvent('touchstart', {
                bubbles: true, cancelable: true, touches: [makeTouch(100, 422)], changedTouches: [makeTouch(100, 422)],
            }));
            target.dispatchEvent(new TouchEvent('touchend', {
                bubbles: true, cancelable: true, touches: [], changedTouches: [makeTouch(180, 422)],
            }));
            const clickTarget = document.elementFromPoint(350, 422);
            clickTarget.dispatchEvent(new MouseEvent('click', {
                bubbles: true, cancelable: true, clientX: 350, clientY: 422,
            }));
        }""")
        expect_indicator(page, 3, rtl=True)
        page.wait_for_timeout(150)
        expect_indicator(page, 3, rtl=True)

        # Verify RTL progress bar thumb moved from right toward left as page increased 1 -> 3
        page.touchscreen.tap(195, 422)
        expect(page.get_by_text("Volume 01.cbz").first).to_be_visible()
        page.wait_for_timeout(300)
        bar_rtl_p3 = measure_progress_bar(page, 3, TOTAL_PAGES)
        assert_bottom_horizontal_bar(bar_rtl_p3, rtl=True)
        assert bar_rtl_p3["thumbX"] < bar_rtl_p1["thumbX"], (bar_rtl_p1, bar_rtl_p3)
        page.touchscreen.tap(195, 422)

        # RTL: swipe right-to-left (dx = -120) -> page goes back 3 -> 2 -> 1
        cdp_swipe(cdp, 280, 422, 160, 422)
        expect_indicator(page, 2, rtl=True)
        cdp_swipe(cdp, 280, 422, 160, 422)
        expect_indicator(page, 1, rtl=True)

        # 2. Transition page and volume switching in RTL
        for expected_page in range(2, TOTAL_PAGES + 1):
            cdp_swipe(cdp, 80, 422, 200, 422)
            expect_indicator(page, expected_page, rtl=True)
        # Swipe past last page -> enters Volume 1 -> Volume 2 transition page
        cdp_swipe(cdp, 80, 422, 200, 422)
        expect(page.get_by_text("Volume 02.cbz").first).to_be_visible()
        # Reverse swipe returns to last page of Volume 1
        cdp_swipe(cdp, 280, 422, 160, 422)
        expect(page.get_by_role("img", name=f"Page #{TOTAL_PAGES}", exact=True)).to_be_visible()
        # Forward twice -> enters transition page, then switches to Volume 2
        cdp_swipe(cdp, 80, 422, 200, 422)
        expect(page.get_by_text("Volume 02.cbz").first).to_be_visible()
        cdp_swipe(cdp, 80, 422, 200, 422)
        expect(page).to_have_url(re.compile(r"/chapter/2$"))
        expect(page.get_by_role("img", name="Page #1", exact=True)).to_be_visible()
        expect_indicator(page, 1, rtl=True)

        # 3. Switch to LTR mode via server settings and reload Volume 1 at page 1
        call("PATCH", f"/api/v1/books/{vol1['id']}/read-progress", {"page": 1, "completed": False})
        call("PATCH", "/api/v1/client-settings/user", {
            "webui.reader.globalMeta": {"changes": {"webUI_readingDirection": "0"}},
        })
        page.goto(entry_url)
        expect(page.get_by_role("img", name="Page #1", exact=True)).to_be_visible()
        expect_indicator(page, 1, rtl=False)

        page.touchscreen.tap(195, 422)
        expect(page.get_by_text("Volume 01.cbz").first).to_be_visible()
        page.wait_for_timeout(300)
        bar_ltr_p1 = measure_progress_bar(page, 1, TOTAL_PAGES)
        assert_bottom_horizontal_bar(bar_ltr_p1, rtl=False)
        page.touchscreen.tap(195, 422)

        # LTR: right-to-left (dx = -120) -> 1 -> 2 -> 3
        cdp_swipe(cdp, 280, 422, 160, 422)
        expect_indicator(page, 2, rtl=False)
        cdp_swipe(cdp, 280, 422, 160, 422)
        expect_indicator(page, 3, rtl=False)

        # Verify LTR progress bar thumb moved from left toward right (1 -> 3)
        page.touchscreen.tap(195, 422)
        expect(page.get_by_text("Volume 01.cbz").first).to_be_visible()
        page.wait_for_timeout(300)
        bar_ltr_p3 = measure_progress_bar(page, 3, TOTAL_PAGES)
        assert_bottom_horizontal_bar(bar_ltr_p3, rtl=False)
        assert bar_ltr_p3["thumbX"] > bar_ltr_p1["thumbX"], (bar_ltr_p1, bar_ltr_p3)
        page.touchscreen.tap(195, 422)

        # LTR: left-to-right (dx = +120) -> 3 -> 2 -> 1
        cdp_swipe(cdp, 80, 422, 200, 422)
        expect_indicator(page, 2, rtl=False)
        cdp_swipe(cdp, 80, 422, 200, 422)
        expect_indicator(page, 1, rtl=False)

        # 4. Guards: zoomed visualViewport.scale > 1.01 does not turn pages
        page.evaluate("""() => {
            Object.defineProperty(window, 'visualViewport', {
                configurable: true,
                value: { scale: 1.5, width: 390, height: 844, offsetLeft: 0, offsetTop: 0 },
            });
        }""")
        cdp_swipe(cdp, 280, 422, 160, 422)
        page.wait_for_timeout(150)
        expect_indicator(page, 1, rtl=False)

        # Horizontal overflow (ORIGINAL scale mode with 1200px wide image) does not turn pages
        wide_book, = books("WidePage")
        call("PATCH", "/api/v1/client-settings/user", {
            "webui.reader.globalMeta": {"changes": {"webUI_pageScaleMode": "3"}},
        })
        page.goto(f"/reader/series/{series['WidePage']}/book/{wide_book['id']}")
        expect(page.get_by_role("img", name="Page #1", exact=True)).to_be_visible()
        expect_indicator(page, 1, rtl=False)
        overflow = page.evaluate("""() => {
            const img = document.querySelector('img[alt="Page #1"]');
            let el = img;
            while (el && getComputedStyle(el).overflow !== 'auto') el = el.parentElement;
            return el ? el.scrollWidth - el.clientWidth : 0;
        }""")
        assert overflow > 1, f"expected horizontal overflow for 1200px ORIGINAL page, got {overflow}"
        cdp_swipe(cdp, 280, 422, 160, 422)
        page.wait_for_timeout(150)
        expect_indicator(page, 1, rtl=False)

        # 5. Saved explicit progressBarPosition override (RIGHT) still works on mobile portrait
        call("PATCH", "/api/v1/client-settings/user", {
            "webui.reader.globalMeta": {
                "changes": {
                    "webUI_pageScaleMode": "0",
                    "webUI_progressBarPosition": "3",
                },
            },
        })
        page.goto(entry_url)
        expect(page.get_by_role("img", name="Page #1", exact=True)).to_be_visible()
        page.touchscreen.tap(195, 422)
        expect(page.get_by_text("Volume 01.cbz").first).to_be_visible()
        page.wait_for_timeout(300)
        right_metrics = measure_progress_bar(page, 1, TOTAL_PAGES)
        assert "error" not in right_metrics, right_metrics
        assert right_metrics["barRect"]["height"] > right_metrics["barRect"]["width"], right_metrics

        assert not errors, errors
    finally:
        context.close()


def run_double_page_and_webtoon_tests(browser, origin, storage_state, call, series, books):
    context = browser.new_context(
        base_url=origin,
        storage_state=storage_state,
        viewport={"width": 1024, "height": 768},
        has_touch=True,
        is_mobile=True,
    )
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    cdp = context.new_cdp_session(page)

    try:
        vol1, _ = books("SwipeVolumes")
        call("PATCH", f"/api/v1/books/{vol1['id']}/read-progress", {"page": 1, "completed": False})
        call("PATCH", "/api/v1/client-settings/user", {
            "webui.reader.globalMeta": {
                "changes": {
                    "webUI_readingDirection": "1",
                    "webUI_readingMode": "1",
                    "webUI_pageScaleMode": "2",
                    "webUI_progressBarPosition": "1",
                },
            },
        })
        page.goto(f"/reader/series/{series['SwipeVolumes']}/book/{vol1['id']}")
        expect(page.get_by_role("img", name="Page #1", exact=True)).to_be_visible()
        expect(page.get_by_role("img", name="Page #2", exact=True)).to_be_visible()
        expect(page.get_by_text(f"{TOTAL_PAGES}/2-1", exact=True).last).to_be_visible()

        # RTL double page: swipe left-to-right (dx = +140) moves whole spread 2-1 -> 4-3 (never splits a spread)
        cdp_swipe(cdp, 250, 380, 390, 380)
        expect(page.get_by_role("img", name="Page #3", exact=True)).to_be_visible()
        expect(page.get_by_role("img", name="Page #4", exact=True)).to_be_visible()
        expect(page.get_by_text(f"{TOTAL_PAGES}/4-3", exact=True).last).to_be_visible()

        # Next spread: 4-3 -> 6-5
        cdp_swipe(cdp, 250, 380, 390, 380)
        expect(page.get_by_role("img", name="Page #5", exact=True)).to_be_visible()
        expect(page.get_by_role("img", name="Page #6", exact=True)).to_be_visible()
        expect(page.get_by_text(f"{TOTAL_PAGES}/6-5", exact=True).last).to_be_visible()

        # Reverse swipe returns whole spread 6-5 -> 4-3
        cdp_swipe(cdp, 650, 380, 510, 380)
        expect(page.get_by_text(f"{TOTAL_PAGES}/4-3", exact=True).last).to_be_visible()

        # WEBTOON mode: horizontal swipe must NOT flip pages
        call("PATCH", f"/api/v1/books/{vol1['id']}/read-progress", {"page": 1, "completed": False})
        call("PATCH", "/api/v1/client-settings/user", {
            "webui.reader.globalMeta": {"changes": {"webUI_readingMode": "4"}},
        })
        page.goto(f"/reader/series/{series['SwipeVolumes']}/book/{vol1['id']}")
        expect(page.get_by_role("img", name="Page #1", exact=True)).to_be_visible()
        before = page.get_by_text(re.compile(rf"^{TOTAL_PAGES}/\d+$")).last.text_content()
        cdp_swipe(cdp, 250, 380, 420, 380)
        page.wait_for_timeout(150)
        after = page.get_by_text(re.compile(rf"^{TOTAL_PAGES}/\d+$")).last.text_content()
        assert before == after, (before, after)

        assert not errors, errors
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("server", type=Path, help="Go server binary embedding the freshly built reader")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="reader-swipe-e2e-") as directory, sync_playwright() as playwright:
        root = Path(directory)
        with temporary_server(args.server.resolve(), root) as origin:
            browser = playwright.chromium.launch(args=["--no-proxy-server"])
            setup_ctx = browser.new_context(base_url=origin, viewport={"width": 390, "height": 844})
            call, series, books = setup_fixture(setup_ctx, origin, root / "comic")
            storage_state = setup_ctx.storage_state()

            run_mobile_tests(browser, origin, storage_state, call, series, books)
            print("PASS mobile default bottom bar, RTL/LTR swipe, click guard, volume transition, zoom/overflow guards, and override")
            run_double_page_and_webtoon_tests(browser, origin, storage_state, call, series, books)
            print("PASS double-page spread swipe and webtoon no-op guard")
            setup_ctx.close()
            browser.close()


if __name__ == "__main__":
    main()
