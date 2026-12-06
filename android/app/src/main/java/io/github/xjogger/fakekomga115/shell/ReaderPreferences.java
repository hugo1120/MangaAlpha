package io.github.xjogger.fakekomga115.shell;

import android.util.JsonReader;

import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.LinkedHashMap;
import java.util.Map;

import okhttp3.CacheControl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;

/** Native requests share the WebView session and pin writes to the user shown in Settings. */
public final class ReaderPreferences {
    private static final String REGISTER_DEVICE = "/admin/api/me/devices/register";
    private static final String SETTINGS = "/api/v1/client-settings/user";
    private static final String LIST = SETTINGS + "/list";
    private static final String KEY = "android.reader.global";
    private static final int MAX_CACHED_SESSIONS = 32;
    private static final MediaType JSON_MEDIA_TYPE = MediaType.get("application/json");
    private static final Map<String, CachedPreference> sessionValues = new LinkedHashMap<>(32, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, CachedPreference> eldest) {
            return size() > MAX_CACHED_SESSIONS;
        }
    };
    private static final Map<String, CachedIdentity> sessionIdentities = new LinkedHashMap<>(32, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, CachedIdentity> eldest) {
            return size() > MAX_CACHED_SESSIONS;
        }
    };
    private static volatile OkHttpClient testClient;

    private record CachedPreference(boolean value, boolean fallback) {}

    public static final class CachedIdentity {
        public final String userId;
        public final boolean isAdmin;
        public final boolean rolesKnown;

        CachedIdentity(String userId, boolean isAdmin, boolean rolesKnown) {
            this.userId = userId;
            this.isAdmin = isAdmin;
            this.rolesKnown = rolesKnown;
        }
    }

    public static final class Session {
        public final ServerOrigin origin;
        public final boolean local;
        public final String key;

        public Session(ServerOrigin origin, boolean local) {
            this.origin = origin;
            this.local = local;
            String sessions = cookie(SETTINGS);
            StringBuilder identity = new StringBuilder();
            for (String item : sessions.split(";")) {
                String cookie = item.trim();
                if (cookie.startsWith("fk115_session=") || cookie.startsWith("KOMGA-SESSION=")) {
                    identity.append(cookie).append(';');
                }
            }
            String server = local ? "local" : origin == null ? "" : origin.url;
            this.key = server + "|" + digest(identity.toString());
        }

        public String cookie(String path) {
            return origin == null ? "" : ServerHttp.cookies(origin.url + path, local);
        }

        public boolean current() {
            return key.equals(new Session(origin, local).key);
        }
    }

    public static final class State {
        public final boolean useWebReader;
        public final boolean synced;
        public final String userId;

        State(boolean useWebReader, boolean synced, String userId) {
            this.useWebReader = useWebReader;
            this.synced = synced;
            this.userId = userId;
        }
    }

    private ReaderPreferences() {}

    static void setHttpClientForTest(OkHttpClient client) {
        testClient = client;
    }

    static void resetCachesForTest() {
        synchronized (sessionValues) {
            sessionValues.clear();
        }
        synchronized (sessionIdentities) {
            sessionIdentities.clear();
        }
    }

    private static OkHttpClient httpClient() {
        OkHttpClient override = testClient;
        return override != null ? override : ServerHttp.client();
    }

    public static State load(Session session) {
        String userId = null;
        try {
            userId = userId(session);
            String global = request(session, "GET", LIST, null, userId);
            CachedPreference cached = remembered(session);
            if (cached != null && cached.fallback()) return new State(cached.value(), false, userId);
            if (global != null) {
                JSONObject settings = new JSONObject(global);
                if (settings.has("useWebReader")) {
                    boolean value = settings.getBoolean("useWebReader");
                    remember(session, value, false);
                    return new State(value, true, userId);
                }
            }
            remember(session, false, false);
            return new State(false, true, userId);
        } catch (Exception ignored) {
            return new State(useWebReader(session), false, userId);
        }
    }

    public static State save(Session session, String userId, boolean value) {
        if (!session.current()) return null;
        try {
            if (userId == null) userId = userId(session);
            JSONObject changes = new JSONObject().put("useWebReader", value);
            JSONObject patch = new JSONObject().put(KEY, new JSONObject()
                    .put("allowUnauthenticated", false).put("changes", changes));
            request(session, "PATCH", SETTINGS, patch.toString(), userId);
            remember(session, value, false);
            return new State(value, true, userId);
        } catch (Exception ignored) {
            if (!session.current()) return null;
            remember(session, value, true);
            return new State(value, false, userId);
        }
    }

    public static boolean useWebReader(Session session) {
        CachedPreference cached = remembered(session);
        return cached != null && cached.value();
    }

    public static void noteWebReader(Session session, boolean value, boolean fallback) {
        if (session.current()) remember(session, value, fallback);
    }

    public static String cachedUserId(Session session) {
        CachedIdentity identity = cachedIdentity(session);
        return identity != null ? identity.userId : null;
    }

    public static CachedIdentity cachedIdentity(Session session) {
        if (session == null || !session.current()) return null;
        synchronized (sessionIdentities) {
            return sessionIdentities.get(session.key);
        }
    }

    public static void noteIdentity(Session session, String userId, boolean isAdmin, boolean rolesKnown) {
        if (session == null || userId == null || userId.isEmpty() || !session.current()) return;
        synchronized (sessionIdentities) {
            sessionIdentities.put(session.key, new CachedIdentity(userId, isAdmin, rolesKnown));
        }
    }

    private static CachedPreference remembered(Session session) {
        synchronized (sessionValues) {
            return sessionValues.get(session.key);
        }
    }

    private static void remember(Session session, boolean value, boolean fallback) {
        synchronized (sessionValues) {
            sessionValues.put(session.key, new CachedPreference(value, fallback));
        }
    }

    public static boolean registerDevice(Session session, String deviceId, String label, boolean einkMode) {
        try {
            String userId = userId(session);
            JSONObject body = new JSONObject().put("deviceId", deviceId)
                    .put("label", label).put("isEink", einkMode);
            request(session, "POST", REGISTER_DEVICE, body.toString(), userId, deviceId);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static String userId(Session session) throws Exception {
        if (session.origin == null) throw new IOException("服务器尚未连接");
        String cookie = session.cookie("/api/v1/users/me");
        if (cookie.isEmpty() || !session.current()) throw new IOException("登录会话已更改");
        CachedIdentity cached;
        synchronized (sessionIdentities) {
            cached = sessionIdentities.get(session.key);
        }
        if (cached != null && !cached.userId.isEmpty()) return cached.userId;
        JSONObject me = new JSONObject(request(session, "GET", "/api/v1/users/me", null, null));
        String id = me.getString("id");
        if (id.isEmpty()) throw new IOException("请先登录");
        org.json.JSONArray roles = me.optJSONArray("roles");
        boolean rolesKnown = roles != null;
        boolean admin = false;
        if (roles != null) {
            for (int i = 0; i < roles.length(); i++) {
                String role = roles.optString(i);
                if ("ADMIN".equalsIgnoreCase(role) || "ROLE_ADMIN".equalsIgnoreCase(role)) {
                    admin = true;
                    break;
                }
            }
        }
        if (session.current()) {
            synchronized (sessionIdentities) {
                sessionIdentities.put(session.key, new CachedIdentity(id, admin, rolesKnown));
            }
        }
        return id;
    }

    private static void evictUserId(String sessionKey) {
        synchronized (sessionIdentities) {
            sessionIdentities.remove(sessionKey);
        }
    }

    private static String request(Session session, String method, String path, String body, String userId) throws IOException {
        return request(session, method, path, body, userId, null);
    }

    private static String request(Session session, String method, String path, String body, String userId,
            String deviceId) throws IOException {
        if (session.origin == null) throw new IOException("服务器尚未连接");
        String address = session.origin.url + path;
        if (!session.origin.contains(address)) throw new IOException("服务器地址与当前连接不一致");
        String cookie = session.cookie(path);
        if (cookie.isEmpty() || !session.current()) throw new IOException("登录会话已更改");
        Request.Builder builder = new Request.Builder()
                .url(address)
                .cacheControl(CacheControl.FORCE_NETWORK)
                .header("Cookie", cookie)
                .header("Accept", "application/json");
        if (deviceId != null) builder.header(ServerHttp.DEVICE_ID_HEADER, deviceId);
        if (userId != null) builder.header("X-FK115-User-Id", userId);
        RequestBody requestBody = null;
        if (body != null) {
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            builder.header("Origin", session.origin.url);
            requestBody = RequestBody.create(bytes, JSON_MEDIA_TYPE);
        }
        builder.method(method, requestBody);
        try (Response response = httpClient().newCall(builder.build()).execute()) {
            int status = response.code();
            if (status == 401 || status == 403) {
                evictUserId(session.key);
            }
            if (status == HttpURLConnection.HTTP_NO_CONTENT) return "";
            if (REGISTER_DEVICE.equals(path) && ((status >= 200 && status < 300) || status == 404)) return "";
            if (status != HttpURLConnection.HTTP_OK) throw new IOException("HTTP " + status);
            ResponseBody responseBody = response.body();
            if (responseBody == null) throw new IOException("服务器响应为空");
            if (LIST.equals(path)) return readGlobal(responseBody.byteStream());
            return ServerHttp.readText(responseBody.byteStream(), 64 * 1024);
        }
    }

    private static String readGlobal(InputStream source) throws IOException {
        try (JsonReader reader = new JsonReader(new InputStreamReader(source, StandardCharsets.UTF_8))) {
            reader.beginObject();
            while (reader.hasNext()) {
                if (!KEY.equals(reader.nextName())) {
                    reader.skipValue();
                    continue;
                }
                reader.beginObject();
                while (reader.hasNext()) {
                    if ("value".equals(reader.nextName())) return reader.nextString();
                    reader.skipValue();
                }
                return null;
            }
            return null;
        }
    }

    private static String digest(String text) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
            return android.util.Base64.encodeToString(hash, android.util.Base64.NO_WRAP);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
