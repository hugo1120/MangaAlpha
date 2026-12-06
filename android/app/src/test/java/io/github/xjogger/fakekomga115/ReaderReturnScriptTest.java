package io.github.xjogger.fakekomga115;

import android.content.Context;

import io.github.xjogger.fakekomga115.shell.ServerHttp;

import org.json.JSONObject;
import org.junit.Assume;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class ReaderReturnScriptTest {
    @Test
    public void mainActivitySkipsLegacyInjectionInLocalModeAndReaderPages() {
        assertFalse(MainActivity.shouldInjectLegacyReaderReturn(true, "http://127.0.0.1:8080/"));
        assertFalse(MainActivity.shouldInjectLegacyReaderReturn(false, "https://manga.example.com/reader/series/s1/book/b1"));
        assertTrue(MainActivity.shouldInjectLegacyReaderReturn(false, "https://manga.example.com/"));
        assertTrue(MainActivity.shouldInjectLegacyReaderReturn(false, "https://manga.example.com/series/s1"));
    }

    @Test
    public void scriptSilentlyYieldsToModernSpaAndPreservesLegacyFallback() throws Exception {
        Context app = RuntimeEnvironment.getApplication();
        String script = ServerHttp.readText(app.getAssets().open("reader-return.js"), 64 * 1024);
        assertTrue(script.contains("window.__mangaalphaOnReaderReturn"));

        Assume.assumeTrue("node runtime is required to execute reader-return.js", isNodeAvailable());

        JSONObject modernPreloaded = runScenario(script, "modern-preloaded");
        assertEquals(0, modernPreloaded.getInt("listenerCount"));
        assertEquals(0, modernPreloaded.getInt("fetchCount"));
        assertEquals("SPA_RENDERED", modernPreloaded.getString("homeContinueMarker"));
        assertEquals("第 1 / 10 页", modernPreloaded.getString("badgeText"));

        JSONObject modernLateLoaded = runScenario(script, "modern-late-loaded");
        assertEquals(1, modernLateLoaded.getInt("listenerCount"));
        assertEquals(0, modernLateLoaded.getInt("fetchCount"));
        assertEquals("SPA_RENDERED", modernLateLoaded.getString("homeContinueMarker"));
        assertEquals("第 1 / 10 页", modernLateLoaded.getString("badgeText"));

        JSONObject modernRootMarker = runScenario(script, "modern-root-marker");
        assertEquals(0, modernRootMarker.getInt("listenerCount"));
        assertEquals(0, modernRootMarker.getInt("fetchCount"));
        assertEquals("SPA_RENDERED", modernRootMarker.getString("homeContinueMarker"));

        JSONObject legacyServer = runScenario(script, "legacy-server");
        assertEquals(1, legacyServer.getInt("listenerCount"));
        assertEquals(1, legacyServer.getInt("fetchCount"));
        assertEquals("LEGACY_REPLACED", legacyServer.getString("homeContinueMarker"));
        assertEquals("第 7 / 10 页", legacyServer.getString("badgeText"));
    }

    private static boolean isNodeAvailable() {
        try {
            Process p = new ProcessBuilder("node", "--version").start();
            return p.waitFor(5, TimeUnit.SECONDS) && p.exitValue() == 0;
        } catch (IOException | InterruptedException ignored) {
            return false;
        }
    }

    private static JSONObject runScenario(String scriptSource, String mode) throws Exception {
        String harness = """
            const vm = require('vm');
            const scriptSource = fs_read_stdin();
            const mode = process.argv[1];

            function makeEl(tag) {
              return {
                tagName: tag.toUpperCase(),
                className: '',
                textContent: '',
                href: '',
                src: '',
                alt: '',
                title: '',
                loading: '',
                attrs: {},
                children: [],
                isConnected: true,
                style: {},
                setAttribute(k, v) { this.attrs[k] = String(v); },
                getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
                hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
                removeAttribute(k) { delete this.attrs[k]; },
                append(...items) { this.children.push(...items); },
                appendChild(item) { this.children.push(item); return item; },
                replaceChildren(...items) { this.children = items; this.marker = 'LEGACY_REPLACED'; },
                querySelector() { return null; },
                querySelectorAll() { return []; },
                closest() { return null; },
                matches() { return false; },
                cloneNode() { return makeEl(tag); },
                addEventListener() {},
                replaceWith() {},
              };
            }

            const badge = makeEl('span');
            badge.className = 'badge badge-accent';
            badge.textContent = '第 1 / 10 页';
            const row = makeEl('div');
            row.matches = (sel) => sel === '[data-book-row]';
            row.querySelector = (sel) => (sel === '.volume-meta .badge' ? badge : null);
            const bookLink = makeEl('a');
            bookLink.href = 'https://manga.example.com/reader/series/s1/book/b1?page=1';
            bookLink.closest = () => row;

            const homeContinue = makeEl('section');
            homeContinue.marker = 'SPA_RENDERED';
            const docRoot = makeEl('html');
            if (mode === 'modern-root-marker') {
              docRoot.setAttribute('data-reader-return-native', '1');
            }

            const listeners = [];
            let fetchCount = 0;
            const win = {
              addEventListener(type, fn) {
                if (type === 'mangaalpha:reader-return') listeners.push(fn);
              },
              dispatchEvent(ev) {
                for (const fn of listeners) fn(ev);
              },
            };
            if (mode === 'modern-preloaded') {
              win.__mangaalphaOnReaderReturn = () => {};
            }

            const sandbox = {
              window: win,
              location: { pathname: '/' },
              URL,
              Map,
              Array,
              Number,
              Math,
              encodeURIComponent,
              localStorage: { getItem: () => null },
              document: {
                documentElement: docRoot,
                createElement: makeEl,
                getElementById: (id) => (id === 'home-continue' ? homeContinue : null),
                querySelectorAll: (sel) => (sel === 'a[href^="/reader/series/"]' ? [bookLink] : []),
              },
              fetch: async () => {
                fetchCount++;
                return {
                  ok: true,
                  json: async () => ({
                    content: [{
                      primary: {
                        id: 'b1',
                        seriesId: 's1',
                        seriesTitle: 'Series One',
                        name: 'Vol 1',
                        readProgress: { page: 7 },
                        media: { pagesCount: 10 },
                      },
                    }],
                  }),
                };
              },
              PopStateEvent: function () {},
            };
            vm.runInNewContext(scriptSource, sandbox);
            if (mode === 'modern-late-loaded') {
              win.__mangaalphaOnReaderReturn = () => {};
            }
            win.dispatchEvent({
              detail: {
                userId: 'u1',
                progress: [{ bookId: 'b1', seriesId: 's1', page: 7, total: 10, completed: false }],
              },
            });
            setTimeout(() => {
              process.stdout.write(JSON.stringify({
                listenerCount: listeners.length,
                fetchCount,
                homeContinueMarker: homeContinue.marker,
                badgeText: badge.textContent,
              }));
            }, 30);

            function fs_read_stdin() {
              return require('fs').readFileSync(0, 'utf8');
            }
            """;

        ProcessBuilder pb = new ProcessBuilder("node", "-e", harness, mode);
        pb.redirectErrorStream(true);
        Process proc = pb.start();
        try (OutputStream os = proc.getOutputStream()) {
            os.write(scriptSource.getBytes(StandardCharsets.UTF_8));
        }
        String output;
        try (InputStream is = proc.getInputStream(); ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            int n;
            while ((n = is.read(buf)) != -1) baos.write(buf, 0, n);
            output = baos.toString(StandardCharsets.UTF_8).trim();
        }
        assertTrue("node exited cleanly: " + output, proc.waitFor(10, TimeUnit.SECONDS) && proc.exitValue() == 0);
        return new JSONObject(output);
    }
}
