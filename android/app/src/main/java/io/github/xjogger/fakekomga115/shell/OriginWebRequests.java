package io.github.xjogger.fakekomga115.shell;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.util.Base64;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import okhttp3.Cache;
import okhttp3.CacheControl;
import okhttp3.Call;
import okhttp3.Dispatcher;
import okhttp3.Headers;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/** WebView only reports the initial subresource URL, so follow safe-method redirects here. */
public final class OriginWebRequests {
    public interface Navigation {
        void redirect(Uri from, Uri to);
        void failed(Uri url, String code);
    }

    interface CacheOwnerStore {
        String get();
        void set(String owner);
    }

    private static final String CACHE_DIR_NAME = "origin-web-http-cache";
    private static final long CACHE_MAX_BYTES = 48L * 1024L * 1024L;
    private static final String OWNER_PREFS_NAME = "origin_http_cache_state";
    private static final String OWNER_PREFS_KEY = "owner";
    private static final CacheControl BYPASS_CACHE = new CacheControl.Builder().noCache().noStore().build();

    private static final Object CACHE_LOCK = new Object();
    private static File sharedCacheDir;
    private static Cache sharedCache;
    private static OkHttpClient sharedClient;

    private final ServerOrigin origin;
    private final boolean local;
    private final String userAgent;
    private final String deviceId;
    private final Navigation navigation;
    private final OkHttpClient client;
    private final OkHttpClient subresourceClient;
    private final Cache cache;
    private final CacheOwnerStore ownerStore;
    private final Object ownerLock;
    private volatile boolean closed;

    public OriginWebRequests(Context context, ServerOrigin origin, boolean local,
            String userAgent, String deviceId, Navigation navigation) {
        this.origin = origin;
        this.local = local;
        this.userAgent = userAgent;
        this.deviceId = deviceId;
        this.navigation = navigation;
        Context appContext = appContext(context);
        synchronized (CACHE_LOCK) {
            this.client = ensureSharedClientLocked(appContext);
            this.cache = sharedCache;
        }
        this.subresourceClient = this.client.newBuilder().readTimeout(90, TimeUnit.SECONDS).build();
        this.ownerStore = sharedOwnerStore(appContext);
        this.ownerLock = CACHE_LOCK;
    }

    OriginWebRequests(ServerOrigin origin, boolean local, String userAgent, String deviceId,
            Navigation navigation, OkHttpClient client, Cache cache, CacheOwnerStore ownerStore) {
        this.origin = origin;
        this.local = local;
        this.userAgent = userAgent;
        this.deviceId = deviceId;
        this.navigation = navigation;
        this.client = client;
        this.subresourceClient = client.newBuilder().readTimeout(90, TimeUnit.SECONDS).build();
        this.cache = cache != null ? cache : client.cache();
        this.ownerStore = ownerStore != null ? ownerStore : new MemoryOwnerStore();
        this.ownerLock = new Object();
    }

    OriginWebRequests(ServerOrigin origin, boolean local, String userAgent, String deviceId,
            Navigation navigation, OkHttpClient client, Cache cache, SharedPreferences ownerPrefs) {
        this(origin, local, userAgent, deviceId, navigation, client, cache,
                ownerPrefs != null ? new SharedPrefsOwnerStore(ownerPrefs) : new MemoryOwnerStore());
    }

    public void close() {
        closed = true;
        Dispatcher dispatcher = client.dispatcher();
        cancelTaggedCalls(dispatcher.queuedCalls());
        cancelTaggedCalls(dispatcher.runningCalls());
    }

    private void cancelTaggedCalls(List<Call> calls) {
        for (Call call : calls) {
            if (call.request().tag(OriginWebRequests.class) == this) {
                call.cancel();
            }
        }
    }

    /** Synchronize persisted cache owner and evict cached remote data on logout/account/server changes. */
    public static void syncRemoteCacheOwner(Context context, ServerOrigin origin, boolean local) {
        if (context == null) return;
        Context appContext = appContext(context);
        CacheOwnerStore store = sharedOwnerStore(appContext);
        String nextOwner;
        try {
            nextOwner = computeOwner(origin, local);
        } catch (UnsatisfiedLinkError | RuntimeException ignored) {
            return;
        }
        synchronized (CACHE_LOCK) {
            String prevOwner = store.get();
            if (prevOwner.equals(nextOwner)) return;
            if (!prevOwner.isEmpty()) {
                if (sharedCache == null) {
                    ensureSharedClientLocked(appContext);
                }
                if (sharedCache != null) {
                    try {
                        sharedCache.evictAll();
                    } catch (IOException ignored) {}
                }
            }
            store.set(nextOwner);
        }
    }

    void syncCacheOwner() {
        if (local) return;
        synchronized (ownerLock) {
            String nextOwner = computeOwner(origin, false);
            String prevOwner = ownerStore.get();
            if (prevOwner.equals(nextOwner)) return;
            if (!prevOwner.isEmpty() && cache != null) {
                try {
                    cache.evictAll();
                } catch (IOException ignored) {}
            }
            ownerStore.set(nextOwner);
        }
    }

    public WebResourceResponse intercept(WebResourceRequest request) {
        Uri uri = request.getUrl();
        if (closed) return empty(403, "Forbidden");
        if (uri == null) return empty(403, "Forbidden");
        if (!ServerOrigin.isHttp(uri)) {
            String scheme = uri.getScheme();
            return "data".equals(scheme) || "blob".equals(scheme) ? null : empty(403, "Forbidden");
        }
        if (!origin.contains(uri)) return empty(403, "Forbidden");

        String method = request.getMethod();
        // WebView owns request bodies. The document policy restricts subsequent fetch/form destinations.
        if (!"GET".equals(method) && !"HEAD".equals(method)) return null;

        Map<String, String> requestHeaders = request.getRequestHeaders();
        boolean hasRange = false;
        if (requestHeaders != null) {
            for (String key : requestHeaders.keySet()) {
                if ("range".equalsIgnoreCase(key)) {
                    hasRange = true;
                    break;
                }
            }
        }

        String address = uri.toString();
        OkHttpClient callClient = request.isForMainFrame() ? client : subresourceClient;
        for (int hop = 0; hop <= 5 && !closed; hop++) {
            Response response = null;
            try {
                if (!local) syncCacheOwner();
                Uri currentUri = Uri.parse(address);
                boolean cacheable = isCacheableRequest(currentUri, method, local, hasRange);
                Request.Builder reqBuilder = new Request.Builder().url(address);
                if ("HEAD".equals(method)) {
                    reqBuilder.head();
                } else {
                    reqBuilder.get();
                }
                if (userAgent != null && !userAgent.isEmpty()) {
                    reqBuilder.header("User-Agent", userAgent);
                }
                if (requestHeaders != null) {
                    for (Map.Entry<String, String> header : requestHeaders.entrySet()) {
                        String key = header.getKey();
                        String value = header.getValue();
                        if (key != null && value != null && forward(key)) {
                            reqBuilder.header(key, value);
                        }
                    }
                }
                if (deviceId != null) {
                    reqBuilder.header(ServerHttp.DEVICE_ID_HEADER, deviceId);
                }
                String cookies = ServerHttp.cookies(address, local);
                if (!cookies.isEmpty()) {
                    reqBuilder.header("Cookie", cookies);
                }
                if (!cacheable) {
                    reqBuilder.cacheControl(BYPASS_CACHE);
                }
                reqBuilder.tag(OriginWebRequests.class, this);

                response = callClient.newCall(reqBuilder.build()).execute();
                if (closed) break;

                Response networkResponse = response.networkResponse();
                if (networkResponse != null) {
                    Map<String, List<String>> netHeaders = networkResponse.headers().toMultimap();
                    ServerHttp.acceptCookies(address, local, netHeaders);
                    if (!local && hasSetCookie(netHeaders)) {
                        syncCacheOwner();
                    }
                }

                int status = response.code();
                if (status >= 300 && status < 400) {
                    String location = response.header("Location");
                    if (location == null) throw new IOException("Redirect has no location");
                    Uri target = Uri.parse(URI.create(address).resolve(location).toString());
                    if (request.isForMainFrame()) {
                        navigation.redirect(uri, target);
                        return empty(204, "No Content");
                    }
                    if (!origin.contains(target)) return empty(403, "Forbidden");
                    address = target.toString();
                    response.close();
                    response = null;
                    continue;
                }
                if (status >= 400 && request.isForMainFrame()) navigation.failed(uri, "HTTP_" + status);
                WebResourceResponse webResponse = toWebResourceResponse(response, status, method);
                response = null; // The response stream owns the OkHttp Response.
                return webResponse;
            } catch (Exception ignored) {
                break;
            } finally {
                if (response != null) response.close();
            }
        }
        if (!closed && request.isForMainFrame()) navigation.failed(uri, "NETWORK");
        return empty(502, "Bad Gateway");
    }

    private WebResourceResponse toWebResourceResponse(Response response, int status, String method) {
        String type = response.header("Content-Type");
        if (type == null) type = "application/octet-stream";
        String[] parts = type.split(";");
        String mime = parts[0].trim();
        String encoding = null;
        for (int i = 1; i < parts.length; i++) {
            String part = parts[i].trim();
            if (part.toLowerCase(Locale.ROOT).startsWith("charset=")) {
                encoding = part.substring(8).replace("\"", "");
            }
        }
        Map<String, String> headers = new LinkedHashMap<>();
        Map<String, String> canonicalNames = new LinkedHashMap<>();
        Headers rawHeaders = response.headers();
        for (int i = 0, size = rawHeaders.size(); i < size; i++) {
            String name = rawHeaders.name(i);
            if (name == null || isExcludedResponseHeader(name)) continue;
            String lower = name.toLowerCase(Locale.ROOT);
            String value = rawHeaders.value(i);
            String key = canonicalNames.get(lower);
            if (key == null) {
                canonicalNames.put(lower, name);
                headers.put(name, value);
            } else {
                headers.put(key, headers.get(key) + ", " + value);
            }
        }
        if ("text/html".equalsIgnoreCase(mime)) {
            String source = origin.url;
            String policy = "default-src " + source
                    + "; script-src " + source + " 'unsafe-inline' 'unsafe-eval'"
                    + "; style-src " + source + " 'unsafe-inline'"
                    + "; img-src " + source + " data: blob:; font-src " + source + " data:"
                    + "; media-src " + source + " blob:; worker-src " + source + " blob:"
                    + "; connect-src " + source + "; frame-src " + source
                    + "; form-action " + source + "; base-uri " + source + "; object-src 'none'";
            String existing = null;
            for (String key : headers.keySet()) {
                if (key.equalsIgnoreCase("Content-Security-Policy")) {
                    existing = key;
                    break;
                }
            }
            if (existing != null) policy = headers.remove(existing) + ", " + policy;
            headers.put("Content-Security-Policy", policy);
        }
        String reason = response.message();
        String finalReason = (reason == null || reason.isEmpty()) ? "HTTP " + status : reason;
        ResponseBody bodyObj = response.body();
        if ("HEAD".equals(method) || status == 204 || bodyObj == null) {
            response.close();
            return new WebResourceResponse(mime, encoding, status, finalReason, headers,
                    new ByteArrayInputStream(new byte[0]));
        }
        InputStream body = bodyObj.byteStream();
        return new WebResourceResponse(mime, encoding, status, finalReason, headers,
                new FilterInputStream(body) {
                    @Override public void close() throws IOException {
                        try {
                            super.close();
                        } finally {
                            response.close();
                        }
                    }
                });
    }

    static boolean isCacheableRequest(Uri uri, String method, boolean local, boolean hasRange) {
        return !local && "GET".equals(method) && !hasRange && isCacheablePath(uri);
    }

    static boolean isCacheablePath(Uri uri) {
        if (uri == null) return false;
        String encodedPath = uri.getEncodedPath();
        if (encodedPath == null || encodedPath.isEmpty()) return false;
        List<String> segments = uri.getPathSegments();
        if (segments == null || segments.isEmpty()) return false;
        for (String seg : segments) {
            if (seg == null || seg.isEmpty() || ".".equals(seg) || "..".equals(seg)
                    || seg.indexOf('/') >= 0 || seg.indexOf('\\') >= 0) {
                return false;
            }
        }
        String first = segments.get(0);
        int n = segments.size();
        if ("ui".equals(first) && n >= 2 && !encodedPath.endsWith("/")) {
            return true;
        }
        if ("eink".equals(first) && n >= 3 && "assets".equals(segments.get(1)) && !encodedPath.endsWith("/")) {
            return true;
        }
        if ("reader".equals(first)) {
            if (n >= 3 && ("assets".equals(segments.get(1)) || "locales".equals(segments.get(1)))
                    && !encodedPath.endsWith("/")) {
                return true;
            }
            return n == 2 && !encodedPath.endsWith("/")
                    && ("mangaalpha-icon.png".equals(segments.get(1))
                    || "mangaalpha-icon-dark.png".equals(segments.get(1)));
        }
        if (n == 1 && "favicon.ico".equals(first) && !encodedPath.endsWith("/")) {
            return true;
        }
        if (!encodedPath.endsWith("/") && "api".equals(first) && n >= 5 && "v1".equals(segments.get(1))) {
            boolean isThumbnailPath = false;
            if (n == 5 && "thumbnail".equals(segments.get(4))) {
                String resource = segments.get(2);
                isThumbnailPath = "series".equals(resource)
                        || "books".equals(resource)
                        || "collections".equals(resource)
                        || "readlists".equals(resource);
            } else if (n == 7 && "books".equals(segments.get(2))
                    && "pages".equals(segments.get(4))
                    && "thumbnail".equals(segments.get(6))) {
                isThumbnailPath = true;
            }
            if (isThumbnailPath) {
                String u = uri.getQueryParameter("u");
                String v = uri.getQueryParameter("v");
                return u != null && !u.isEmpty() && v != null && !v.isEmpty();
            }
        }
        return false;
    }

    static String computeOwner(ServerOrigin origin, boolean local) {
        if (local || origin == null) return "";
        String cookies = ServerHttp.cookies(origin.url + "/", false);
        if (cookies.isEmpty()) return "";
        StringBuilder identity = new StringBuilder();
        for (String item : cookies.split(";")) {
            String cookie = item.trim();
            if (cookie.startsWith("fk115_session=") || cookie.startsWith("KOMGA-SESSION=")) {
                int eq = cookie.indexOf('=');
                if (eq >= 0 && eq + 1 < cookie.length()) {
                    identity.append(cookie).append(';');
                }
            }
        }
        if (identity.length() == 0) return "";
        return origin.url + "|" + sha256Base64(identity.toString());
    }

    private static String sha256Base64(String text) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
            return Base64.encodeToString(hash, Base64.NO_WRAP);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private static boolean hasSetCookie(Map<String, List<String>> headers) {
        for (String name : headers.keySet()) {
            if ("set-cookie".equalsIgnoreCase(name)) return true;
        }
        return false;
    }

    private static boolean isExcludedResponseHeader(String name) {
        switch (name.toLowerCase(Locale.ROOT)) {
            case "set-cookie":
            case "transfer-encoding":
            case "okhttp-sent-millis":
            case "okhttp-received-millis":
            case "okhttp-selected-protocol":
            case "okhttp-response-source":
                return true;
            default:
                return false;
        }
    }

    private static boolean forward(String name) {
        switch (name.toLowerCase(Locale.ROOT)) {
            case "host":
            case "connection":
            case "cookie":
            case "accept-encoding":
            case "if-none-match":
            case "if-modified-since":
            case "proxy-authorization":
            case "content-length":
                return false;
            default:
                return true;
        }
    }

    private static WebResourceResponse empty(int status, String reason) {
        return new WebResourceResponse("text/plain", "UTF-8", status, reason,
                java.util.Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }

    private static Context appContext(Context context) {
        Context app = context.getApplicationContext();
        return app != null ? app : context;
    }

    private static CacheOwnerStore sharedOwnerStore(Context appContext) {
        return new SharedPrefsOwnerStore(appContext.getSharedPreferences(OWNER_PREFS_NAME, Context.MODE_PRIVATE));
    }

    private static OkHttpClient ensureSharedClientLocked(Context appContext) {
        File dir = new File(appContext.getCacheDir(), CACHE_DIR_NAME);
        File canonicalDir = canonicalFile(dir);
        if (sharedCache != null && sharedCacheDir != null && sharedCacheDir.equals(canonicalDir)) {
            return sharedClient;
        }
        if (sharedCache != null) {
            try {
                sharedCache.close();
            } catch (IOException ignored) {}
            sharedCache = null;
            sharedCacheDir = null;
            sharedClient = null;
        }
        if (!dir.exists()) {
            dir.mkdirs();
        }
        Cache cache = new Cache(dir, CACHE_MAX_BYTES);
        sharedCacheDir = canonicalDir;
        sharedCache = cache;
        sharedClient = ServerHttp.client().newBuilder().cache(cache).build();
        return sharedClient;
    }

    private static File canonicalFile(File file) {
        try {
            return file.getCanonicalFile();
        } catch (IOException ignored) {
            return file.getAbsoluteFile();
        }
    }

    private static final class SharedPrefsOwnerStore implements CacheOwnerStore {
        private final SharedPreferences prefs;

        SharedPrefsOwnerStore(SharedPreferences prefs) {
            this.prefs = prefs;
        }

        @Override public String get() {
            return prefs.getString(OWNER_PREFS_KEY, "");
        }

        @Override public void set(String owner) {
            prefs.edit().putString(OWNER_PREFS_KEY, owner).commit();
        }
    }

    private static final class MemoryOwnerStore implements CacheOwnerStore {
        private String owner = "";

        @Override public String get() {
            return owner;
        }

        @Override public void set(String owner) {
            this.owner = owner;
        }
    }
}
