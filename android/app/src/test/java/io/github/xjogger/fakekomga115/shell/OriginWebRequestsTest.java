package io.github.xjogger.fakekomga115.shell;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Looper;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.zip.GZIPOutputStream;

import okhttp3.Cache;
import okhttp3.OkHttpClient;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class OriginWebRequestsTest {
    @Rule public TemporaryFolder tempFolder = new TemporaryFolder();

    private LocalTestHttpServer server;
    private ServerOrigin origin;
    private Cache cache;
    private OkHttpClient client;
    private SharedPreferences ownerPrefs;
    private final List<LocalTestHttpServer.Request> seenRequests = new CopyOnWriteArrayList<>();

    @Before
    public void setUp() throws Exception {
        Context app = RuntimeEnvironment.getApplication();
        ownerPrefs = app.getSharedPreferences("test_origin_http_cache_state", Context.MODE_PRIVATE);
        ownerPrefs.edit().clear().commit();
        clearCookies();

        server = new LocalTestHttpServer(null);
        origin = ServerOrigin.parse(server.url());
        cache = new Cache(tempFolder.newFolder("http-cache"), 8L * 1024L * 1024L);
        client = ServerHttp.client().newBuilder().cache(cache).build();
    }

    @After
    public void tearDown() throws Exception {
        clearCookies();
        if (server != null) server.close();
        if (cache != null) cache.close();
    }

    private void handleWith(LocalTestHttpServer.Handler handler) {
        server.setHandler(req -> {
            seenRequests.add(req);
            return handler.handle(req);
        });
    }

    @Test
    public void gzippedImmutableStaticAssetCachesOnDiskAndStripsInternalHeaders() throws Exception {
        byte[] jsBytes = "console.log('mangaalpha-ui');".getBytes(StandardCharsets.UTF_8);
        byte[] gzBytes = gzip(jsBytes);
        AtomicInteger hits = new AtomicInteger();
        handleWith(req -> {
            hits.incrementAndGet();
            return new LocalTestHttpServer.Response(200, "OK")
                    .setHeader("Content-Type", "application/javascript; charset=utf-8")
                    .setHeader("Cache-Control", "public, max-age=31536000, immutable")
                    .setHeader("Content-Encoding", "gzip")
                    .body(gzBytes);
        });

        OriginWebRequests requests = newRequests(false);
        WebResourceResponse first = requests.intercept(getRequest(origin.url + "/ui/app.js?v=123", false));
        assertEquals(200, first.getStatusCode());
        assertEquals("application/javascript", first.getMimeType());
        assertEquals("utf-8", first.getEncoding());
        assertEquals("console.log('mangaalpha-ui');", readAll(first));
        assertNull(headerIgnoreCase(first.getResponseHeaders(), "Content-Encoding"));
        assertNoSyntheticOrUnsafeHeaders(first.getResponseHeaders());
        assertEquals(List.of("gzip"), seenRequests.get(0).headerValues("Accept-Encoding"));

        WebResourceResponse second = requests.intercept(getRequest(origin.url + "/ui/app.js?v=123", false));
        assertEquals(200, second.getStatusCode());
        assertEquals("console.log('mangaalpha-ui');", readAll(second));
        assertNull(headerIgnoreCase(second.getResponseHeaders(), "Content-Encoding"));
        assertNoSyntheticOrUnsafeHeaders(second.getResponseHeaders());
        assertEquals(1, hits.get());
    }

    @Test
    public void conditional304RevalidationReturns200WithFullCachedBody() throws Exception {
        byte[] jsBytes = "window.appReady = true;".getBytes(StandardCharsets.UTF_8);
        byte[] gzBytes = gzip(jsBytes);
        AtomicInteger hits = new AtomicInteger();
        handleWith(req -> {
            int n = hits.incrementAndGet();
            if (n == 1) {
                return new LocalTestHttpServer.Response(200, "OK")
                        .setHeader("Content-Type", "application/javascript; charset=utf-8")
                        .setHeader("Cache-Control", "no-cache")
                        .setHeader("ETag", "\"app-v1\"")
                        .setHeader("Content-Encoding", "gzip")
                        .body(gzBytes);
            }
            assertEquals("\"app-v1\"", req.header("If-None-Match"));
            return new LocalTestHttpServer.Response(304, "Not Modified")
                    .setHeader("ETag", "\"app-v1\"")
                    .setHeader("Cache-Control", "no-cache");
        });

        OriginWebRequests requests = newRequests(false);
        WebResourceResponse first = requests.intercept(getRequest(origin.url + "/ui/app.js", false));
        assertEquals(200, first.getStatusCode());
        assertEquals("window.appReady = true;", readAll(first));

        Map<String, String> webViewStaleConditionalHeaders = Map.of(
                "If-None-Match", "\"stale-from-webview\"",
                "Accept-Encoding", "br"
        );
        WebResourceResponse second = requests.intercept(
                getRequest(origin.url + "/ui/app.js", false, webViewStaleConditionalHeaders));
        assertEquals(200, second.getStatusCode());
        assertEquals("window.appReady = true;", readAll(second));
        assertNull(headerIgnoreCase(second.getResponseHeaders(), "Content-Encoding"));
        assertEquals(2, hits.get());
    }

    @Test
    public void nonAllowlistedHtmlAndApiAlwaysBypassCacheAndInjectCspOnHtml() throws Exception {
        AtomicInteger hits = new AtomicInteger();
        handleWith(req -> {
            int n = hits.incrementAndGet();
            if ("/".equals(req.path)) {
                return new LocalTestHttpServer.Response(200, "OK")
                        .setHeader("Cache-Control", "public, max-age=300")
                        .setHeader("Content-Type", "text/html; charset=UTF-8")
                        .body("<html><body>hit-" + n + "</body></html>");
            }
            return new LocalTestHttpServer.Response(200, "OK")
                    .setHeader("Cache-Control", "public, max-age=300")
                    .setHeader("Content-Type", "application/json")
                    .body("{\"hit\":" + n + "}");
        });

        OriginWebRequests requests = newRequests(false);
        WebResourceResponse html1 = requests.intercept(getRequest(origin.url + "/", true));
        WebResourceResponse html2 = requests.intercept(getRequest(origin.url + "/", true));
        assertEquals("<html><body>hit-1</body></html>", readAll(html1));
        assertEquals("<html><body>hit-2</body></html>", readAll(html2));
        String csp = headerIgnoreCase(html1.getResponseHeaders(), "Content-Security-Policy");
        assertNotNull(csp);
        assertTrue(csp.contains("default-src " + origin.url));

        WebResourceResponse api1 = requests.intercept(getRequest(origin.url + "/api/v1/bookshelf/series", false));
        WebResourceResponse api2 = requests.intercept(getRequest(origin.url + "/api/v1/bookshelf/series", false));
        assertEquals("{\"hit\":3}", readAll(api1));
        assertEquals("{\"hit\":4}", readAll(api2));
        assertEquals(4, hits.get());
        assertFalse(cache.urls().hasNext());
    }

    @Test
    public void cacheableAllowlistMatchesExpectedPathsAndRejectsUnsafeOrNonGetRequests() {
        assertTrue(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/ui/app.js?v=1")));
        assertTrue(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/eink/assets/eink.js")));
        assertTrue(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/reader/assets/index.js")));
        assertTrue(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/reader/locales/zh.json")));
        assertTrue(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/reader/mangaalpha-icon.png")));
        assertTrue(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/reader/mangaalpha-icon-dark.png")));
        assertTrue(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/favicon.ico")));
        assertTrue(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/api/v1/series/s1/thumbnail?u=u1&v=1")));
        assertTrue(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/api/v1/books/b1/thumbnail?u=u1&v=1")));
        assertTrue(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/api/v1/collections/c1/thumbnail?u=u1&v=1")));
        assertTrue(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/api/v1/readlists/r1/thumbnail?u=u1&v=1")));
        assertTrue(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/api/v1/books/b1/pages/2/thumbnail?u=u1&v=1")));

        assertFalse(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/")));
        assertFalse(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/eink")));
        assertFalse(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/login")));
        assertFalse(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/setup")));
        assertFalse(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/reader/series/s1/book/b1")));
        assertFalse(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/api/v1/sse/v1/events")));
        assertFalse(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/api/v1/books/b1/pages/1")));
        assertFalse(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/api/v1/series/s1/thumbnail")));
        assertFalse(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/api/v1/series/s1/thumbnail?u=u1")));
        assertFalse(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/api/v1/series/s1/thumbnail?u=&v=1")));
        assertFalse(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/api/v1/series/a%2Fb/thumbnail?u=u1&v=1")));
        assertFalse(OriginWebRequests.isCacheablePath(Uri.parse(origin.url + "/ui/../api/v1/users/me")));
        assertFalse(OriginWebRequests.isCacheableRequest(
                Uri.parse(origin.url + "/ui/app.js?v=1"), "HEAD", false, false));
        assertFalse(OriginWebRequests.isCacheableRequest(
                Uri.parse(origin.url + "/ui/app.js?v=1"), "GET", false, true));
        assertFalse(OriginWebRequests.isCacheableRequest(
                Uri.parse(origin.url + "/ui/app.js?v=1"), "GET", true, false));
    }

    @Test
    public void versionedThumbnailCacheRespectsVaryCookieUnversionedBypassAndShowNsfwRevalidation() throws Exception {
        AtomicInteger hits = new AtomicInteger();
        handleWith(req -> {
            int n = hits.incrementAndGet();
            if (req.target.contains("show_nsfw=1")) {
                if (n > 1 && "\"nsfw-etag\"".equals(req.header("If-None-Match"))) {
                    return new LocalTestHttpServer.Response(304, "Not Modified")
                            .setHeader("ETag", "\"nsfw-etag\"")
                            .setHeader("Cache-Control", "private, no-cache");
                }
                return new LocalTestHttpServer.Response(200, "OK")
                        .setHeader("Content-Type", "image/jpeg")
                        .setHeader("Cache-Control", "private, no-cache")
                        .setHeader("ETag", "\"nsfw-etag\"")
                        .body("nsfw-thumb");
            }
            return new LocalTestHttpServer.Response(200, "OK")
                    .setHeader("Content-Type", "image/jpeg")
                    .setHeader("Cache-Control", "private, max-age=300, must-revalidate")
                    .setHeader("Vary", "Cookie, Authorization, X-Auth-Token, X-API-Key, X-FK115-User-Id")
                    .setHeader("ETag", "\"thumb-" + n + "\"")
                    .body("thumb-" + n);
        });

        setCookie("fk115_session=alice; Path=/");
        setCookie("variant=one; Path=/");
        OriginWebRequests requests = newRequests(false);

        String versionedUrl = origin.url + "/api/v1/series/s1/thumbnail?u=u1&v=1";
        assertEquals("thumb-1", readAll(requests.intercept(getRequest(versionedUrl, false))));
        assertEquals("thumb-1", readAll(requests.intercept(getRequest(versionedUrl, false))));
        assertEquals(1, hits.get());

        // Different Cookie misses cache via Vary: Cookie even when session owner is unchanged.
        setCookie("variant=two; Path=/");
        assertEquals("thumb-2", readAll(requests.intercept(getRequest(versionedUrl, false))));
        assertEquals(2, hits.get());

        // Unversioned thumbnail ALWAYS bypasses cache even if server returns max-age=300.
        String unversionedUrl = origin.url + "/api/v1/series/s1/thumbnail";
        assertEquals("thumb-3", readAll(requests.intercept(getRequest(unversionedUrl, false))));
        assertEquals("thumb-4", readAll(requests.intercept(getRequest(unversionedUrl, false))));
        assertEquals(4, hits.get());

        // showNSFW private, no-cache ALWAYS revalidates on network.
        String nsfwUrl = origin.url + "/api/v1/series/s2/thumbnail?u=u1&v=1&show_nsfw=1";
        assertEquals("nsfw-thumb", readAll(requests.intercept(getRequest(nsfwUrl, false))));
        assertEquals("nsfw-thumb", readAll(requests.intercept(getRequest(nsfwUrl, false))));
        assertEquals(6, hits.get());
    }

    @Test
    public void cacheEvictsOnLogoutAccountSwitchAndServerSwitchWhilePreservingStaticAcrossLogin() throws Exception {
        AtomicInteger staticHits = new AtomicInteger();
        AtomicInteger thumbHits = new AtomicInteger();
        handleWith(req -> {
            if ("/logout".equals(req.path)) {
                return new LocalTestHttpServer.Response(200, "OK")
                        .setHeader("Content-Type", "text/html")
                        .setHeader("Set-Cookie", "fk115_session=; Path=/; Max-Age=0")
                        .body("<html>logged out</html>");
            }
            if (req.path.startsWith("/ui/")) {
                int n = staticHits.incrementAndGet();
                return new LocalTestHttpServer.Response(200, "OK")
                        .setHeader("Content-Type", "application/javascript")
                        .setHeader("Cache-Control", "public, max-age=31536000, immutable")
                        .body("static-" + n);
            }
            int n = thumbHits.incrementAndGet();
            return new LocalTestHttpServer.Response(200, "OK")
                    .setHeader("Content-Type", "image/jpeg")
                    .setHeader("Cache-Control", "private, max-age=300, must-revalidate")
                    .setHeader("Vary", "Cookie")
                    .body("thumb-" + n);
        });

        OriginWebRequests requests = newRequests(false);
        String staticUrl = origin.url + "/ui/app.js?v=123";
        String thumbUrl = origin.url + "/api/v1/series/s1/thumbnail?u=u1&v=1";

        // 1. "" -> OwnerA keeps public static cache.
        assertEquals("static-1", readAll(requests.intercept(getRequest(staticUrl, false))));
        setCookie("fk115_session=user-a; Path=/");
        assertEquals("static-1", readAll(requests.intercept(getRequest(staticUrl, false))));
        assertEquals(1, staticHits.get());

        // 2. OwnerA -> OwnerA keeps full cache.
        assertEquals("thumb-1", readAll(requests.intercept(getRequest(thumbUrl, false))));
        assertEquals("thumb-1", readAll(requests.intercept(getRequest(thumbUrl, false))));
        assertEquals(1, thumbHits.get());

        // 3. OwnerA -> "" (logout via Set-Cookie) evicts cache immediately.
        readAll(requests.intercept(getRequest(origin.url + "/logout", true)));
        assertFalse(cache.urls().hasNext());
        setCookie("fk115_session=user-a; Path=/");
        assertEquals("thumb-2", readAll(requests.intercept(getRequest(thumbUrl, false))));
        assertEquals(2, thumbHits.get());

        // 4. OwnerA -> OwnerB (account switch) evicts cache immediately.
        setCookie("fk115_session=user-b; Path=/");
        assertEquals("thumb-3", readAll(requests.intercept(getRequest(thumbUrl, false))));
        assertEquals(3, thumbHits.get());
        setCookie("fk115_session=user-a; Path=/");
        assertEquals("thumb-4", readAll(requests.intercept(getRequest(thumbUrl, false))));
        assertEquals(4, thumbHits.get());

        // 5. Server switch (origin1 -> origin2) evicts OwnerA's cache immediately.
        ServerOrigin otherOrigin = ServerOrigin.parse("http://127.0.0.1:" + (server.port() + 1));
        OriginWebRequests switched = new OriginWebRequests(otherOrigin, false, "UA", "dev-1",
                noopNav(), client, cache, ownerPrefs);
        switched.syncCacheOwner();
        assertFalse(cache.urls().hasNext());
    }

    @Test
    public void cachedResponsesNeverReplaySetCookieWhileNetworkResponsesFilterMobileGuard() throws Exception {
        AtomicInteger hits = new AtomicInteger();
        handleWith(req -> {
            int n = hits.incrementAndGet();
            return new LocalTestHttpServer.Response(200, "OK")
                    .setHeader("Content-Type", "application/javascript")
                    .setHeader("Cache-Control", "public, max-age=300")
                    .addHeader("Set-Cookie", "pref=from-server-" + n + "; Path=/")
                    .addHeader("Set-Cookie", ServerHttp.GUARD + "=blocked-in-remote; Path=/")
                    .body("js-" + n);
        });

        OriginWebRequests remote = newRequests(false);
        String url = origin.url + "/ui/app.js?v=cookie";
        WebResourceResponse first = remote.intercept(getRequest(url, false));
        assertEquals("js-1", readAll(first));
        assertNull(headerIgnoreCase(first.getResponseHeaders(), "Set-Cookie"));
        String afterFirst = CookieManager.getInstance().getCookie(origin.url + "/");
        assertNotNull(afterFirst);
        assertTrue(afterFirst.contains("pref=from-server-1"));
        assertFalse(afterFirst.contains(ServerHttp.GUARD));

        // Mutate cookie locally; 2nd hit comes from cache and MUST NOT replay old Set-Cookie.
        setCookie("pref=updated-locally; Path=/");
        WebResourceResponse second = remote.intercept(getRequest(url, false));
        assertEquals("js-1", readAll(second));
        assertEquals(1, hits.get());
        String afterCached = CookieManager.getInstance().getCookie(origin.url + "/");
        assertTrue(afterCached.contains("pref=updated-locally"));
        assertFalse(afterCached.contains("pref=from-server-1"));
    }

    @Test
    public void closeCancelsOnlyTaggedCallsOnThisInstance() throws Exception {
        CountDownLatch inFlight = new CountDownLatch(2);
        CountDownLatch release = new CountDownLatch(1);
        handleWith(req -> {
            inFlight.countDown();
            release.await(5, TimeUnit.SECONDS);
            return new LocalTestHttpServer.Response(200, "OK").body("ok");
        });

        OriginWebRequests target = newRequests(false);
        OriginWebRequests sibling = newRequests(false);
        AtomicReference<WebResourceResponse> targetResp = new AtomicReference<>();
        AtomicReference<WebResourceResponse> siblingResp = new AtomicReference<>();
        Thread t1 = new Thread(() -> targetResp.set(target.intercept(getRequest(origin.url + "/api/v1/a", false))));
        Thread t2 = new Thread(() -> siblingResp.set(sibling.intercept(getRequest(origin.url + "/api/v1/b", false))));
        t1.start();
        t2.start();
        assertTrue(inFlight.await(5, TimeUnit.SECONDS));

        target.close();
        t1.join(5000);
        assertEquals(502, targetResp.get().getStatusCode());

        release.countDown();
        t2.join(5000);
        assertEquals(200, siblingResp.get().getStatusCode());
        assertEquals("ok", readAll(siblingResp.get()));
    }

    @Test
    public void rangeHeadAndLocalRequestsAlwaysBypassCacheWhileLocalAllowsMobileGuard() throws Exception {
        AtomicInteger hits = new AtomicInteger();
        handleWith(req -> {
            int n = hits.incrementAndGet();
            return new LocalTestHttpServer.Response(200, "OK")
                    .setHeader("Content-Type", "application/javascript")
                    .setHeader("Cache-Control", "public, max-age=31536000, immutable")
                    .addHeader("Set-Cookie", ServerHttp.GUARD + "=local-guard; Path=/")
                    .body("payload-" + n);
        });

        OriginWebRequests remote = newRequests(false);
        String staticUrl = origin.url + "/ui/app.js?v=1";
        Map<String, String> rangeHeaders = Map.of("Range", "bytes=0-3");
        assertEquals("payload-1", readAll(remote.intercept(getRequest(staticUrl, false, rangeHeaders))));
        assertEquals("payload-2", readAll(remote.intercept(getRequest(staticUrl, false, rangeHeaders))));
        assertEquals(0, remote.intercept(headRequest(staticUrl)).getData().read(new byte[16]) > 0 ? 1 : 0);
        assertEquals(3, hits.get());
        assertFalse(cache.urls().hasNext());

        OriginWebRequests local = newRequests(true);
        assertEquals("payload-4", readAll(local.intercept(getRequest(staticUrl, false))));
        assertEquals("payload-5", readAll(local.intercept(getRequest(staticUrl, false))));
        assertEquals(5, hits.get());
        assertFalse(cache.urls().hasNext());
        String localCookies = CookieManager.getInstance().getCookie(origin.url + "/");
        assertNotNull(localCookies);
        assertTrue(localCookies.contains(ServerHttp.GUARD + "=local-guard"));
    }

    @Test
    public void redirectsHandleMainFrameSameOriginAndCrossOriginRejection() throws Exception {
        AtomicInteger targetHits = new AtomicInteger();
        AtomicReference<Uri> mainRedirectTo = new AtomicReference<>();
        handleWith(req -> {
            if ("/go-home".equals(req.path)) {
                return new LocalTestHttpServer.Response(302, "Found")
                        .setHeader("Location", "/eink");
            }
            if ("/api/v1/series/s1/thumbnail".equals(req.path)) {
                return new LocalTestHttpServer.Response(302, "Found")
                        .setHeader("Location", "/api/v1/books/b1/thumbnail");
            }
            if ("/api/v1/books/b1/thumbnail".equals(req.path)) {
                int n = targetHits.incrementAndGet();
                return new LocalTestHttpServer.Response(200, "OK")
                        .setHeader("Content-Type", "image/jpeg")
                        .setHeader("Cache-Control", "private, max-age=300")
                        .body("redirected-" + n);
            }
            if ("/evil".equals(req.path)) {
                return new LocalTestHttpServer.Response(302, "Found")
                        .setHeader("Location", "https://evil.example.com/steal");
            }
            return new LocalTestHttpServer.Response(404, "Not Found");
        });

        OriginWebRequests requests = new OriginWebRequests(origin, false, "UA", "dev-1",
                new OriginWebRequests.Navigation() {
                    @Override public void redirect(Uri from, Uri to) { mainRedirectTo.set(to); }
                    @Override public void failed(Uri url, String code) {}
                }, client, cache, ownerPrefs);

        WebResourceResponse mainResp = requests.intercept(getRequest(origin.url + "/go-home", true));
        assertEquals(204, mainResp.getStatusCode());
        assertEquals(Uri.parse(origin.url + "/eink"), mainRedirectTo.get());

        // Redirect from versioned URL to unversioned URL must NOT cache unversioned target.
        String versioned = origin.url + "/api/v1/series/s1/thumbnail?u=u1&v=1";
        assertEquals("redirected-1", readAll(requests.intercept(getRequest(versioned, false))));
        assertEquals("redirected-2", readAll(requests.intercept(getRequest(versioned, false))));
        assertEquals(2, targetHits.get());

        WebResourceResponse crossOrigin = requests.intercept(getRequest(origin.url + "/evil", false));
        assertEquals(403, crossOrigin.getStatusCode());
    }

    @Test
    public void productionConstructorUsesSharedCacheDirAndSyncRemoteCacheOwnerEvictsOnServerSwitch() throws Exception {
        Context app = RuntimeEnvironment.getApplication();
        app.getSharedPreferences("origin_http_cache_state", Context.MODE_PRIVATE).edit().clear().commit();
        AtomicInteger hits = new AtomicInteger();
        handleWith(req -> {
            int n = hits.incrementAndGet();
            return new LocalTestHttpServer.Response(200, "OK")
                    .setHeader("Content-Type", "image/jpeg")
                    .setHeader("Cache-Control", "private, max-age=300, must-revalidate")
                    .setHeader("Vary", "Cookie")
                    .body("prod-thumb-" + n);
        });

        setCookie("fk115_session=prod-user; Path=/");
        OriginWebRequests first = new OriginWebRequests(app, origin, false, "UA", "dev-1", noopNav());
        OriginWebRequests second = new OriginWebRequests(app, origin, false, "UA", "dev-1", noopNav());

        String thumbUrl = origin.url + "/api/v1/books/b1/pages/1/thumbnail?u=u1&v=1";
        assertEquals("prod-thumb-1", readAll(first.intercept(getRequest(thumbUrl, false))));
        assertEquals("prod-thumb-1", readAll(second.intercept(getRequest(thumbUrl, false))));
        assertEquals(1, hits.get());
        assertTrue(new File(app.getCacheDir(), "origin-web-http-cache").isDirectory());

        ServerOrigin otherOrigin = ServerOrigin.parse("http://127.0.0.1:" + (server.port() + 1));
        OriginWebRequests.syncRemoteCacheOwner(app, otherOrigin, false);
        assertEquals("prod-thumb-2", readAll(second.intercept(getRequest(thumbUrl, false))));
        assertEquals(2, hits.get());
    }

    private static WebResourceRequest headRequest(String url) {
        return new WebResourceRequest() {
            @Override public Uri getUrl() { return Uri.parse(url); }
            @Override public boolean isForMainFrame() { return false; }
            @Override public boolean isRedirect() { return false; }
            @Override public boolean hasGesture() { return false; }
            @Override public String getMethod() { return "HEAD"; }
            @Override public Map<String, String> getRequestHeaders() { return Collections.emptyMap(); }
        };
    }

    private OriginWebRequests newRequests(boolean local) {
        return new OriginWebRequests(origin, local, "MangaAlpha-Test/1", "dev-1",
                noopNav(), client, cache, ownerPrefs);
    }

    private static OriginWebRequests.Navigation noopNav() {
        return new OriginWebRequests.Navigation() {
            @Override public void redirect(Uri from, Uri to) {}
            @Override public void failed(Uri url, String code) {}
        };
    }

    private void setCookie(String cookie) {
        CookieManager.getInstance().setCookie(origin.url, cookie);
        shadowOf(Looper.getMainLooper()).idle();
    }

    private static void clearCookies() {
        CookieManager.getInstance().removeAllCookies(null);
        shadowOf(Looper.getMainLooper()).idle();
    }

    private static WebResourceRequest getRequest(String url, boolean mainFrame) {
        return getRequest(url, mainFrame, Collections.emptyMap());
    }

    private static WebResourceRequest getRequest(String url, boolean mainFrame, Map<String, String> headers) {
        return new WebResourceRequest() {
            @Override public Uri getUrl() { return Uri.parse(url); }
            @Override public boolean isForMainFrame() { return mainFrame; }
            @Override public boolean isRedirect() { return false; }
            @Override public boolean hasGesture() { return false; }
            @Override public String getMethod() { return "GET"; }
            @Override public Map<String, String> getRequestHeaders() { return headers; }
        };
    }

    private static String readAll(WebResourceResponse response) throws IOException {
        try (InputStream in = response.getData(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            return out.toString(StandardCharsets.UTF_8);
        }
    }

    private static byte[] gzip(byte[] raw) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (GZIPOutputStream gzip = new GZIPOutputStream(out)) {
            gzip.write(raw);
        }
        return out.toByteArray();
    }

    private static String headerIgnoreCase(Map<String, String> headers, String target) {
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            if (target.equalsIgnoreCase(entry.getKey())) return entry.getValue();
        }
        return null;
    }

    private static void assertNoSyntheticOrUnsafeHeaders(Map<String, String> headers) {
        assertNull(headerIgnoreCase(headers, "Set-Cookie"));
        assertNull(headerIgnoreCase(headers, "Transfer-Encoding"));
        assertNull(headerIgnoreCase(headers, "OkHttp-Sent-Millis"));
        assertNull(headerIgnoreCase(headers, "OkHttp-Received-Millis"));
        assertNull(headerIgnoreCase(headers, "OkHttp-Selected-Protocol"));
        assertNull(headerIgnoreCase(headers, "OkHttp-Response-Source"));
    }
}
