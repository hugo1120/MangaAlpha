package io.github.xjogger.fakekomga115.shell;

import android.util.JsonReader;

import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.LinkedHashMap;
import java.util.Map;

/** Native requests share the WebView session and pin writes to the user shown in Settings. */
public final class ReaderPreferences {
    private static final String REGISTER_DEVICE = "/admin/api/me/devices/register";
    private static final String SETTINGS = "/api/v1/client-settings/user";
    private static final String LIST = SETTINGS + "/list";
    private static final String KEY = "android.reader.global";
    private static final Map<String, CachedPreference> sessionValues = new LinkedHashMap<>();

    private record CachedPreference(boolean value, boolean fallback) {}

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

    private static synchronized CachedPreference remembered(Session session) {
        return sessionValues.get(session.key);
    }

    private static synchronized void remember(Session session, boolean value, boolean fallback) {
        sessionValues.remove(session.key);
        sessionValues.put(session.key, new CachedPreference(value, fallback));
        if (sessionValues.size() > 32) sessionValues.remove(sessionValues.keySet().iterator().next());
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
        String id = new JSONObject(request(session, "GET", "/api/v1/users/me", null, null)).getString("id");
        if (id.isEmpty()) throw new IOException("请先登录");
        return id;
    }

    private static String request(Session session, String method, String path, String body, String userId) throws IOException {
        return request(session, method, path, body, userId, null);
    }

    private static String request(Session session, String method, String path, String body, String userId,
            String deviceId) throws IOException {
        if (session.origin == null) throw new IOException("服务器尚未连接");
        String address = session.origin.url + path;
        String cookie = session.cookie(path);
        if (cookie.isEmpty() || !session.current()) throw new IOException("登录会话已更改");
        HttpURLConnection conn = ServerHttp.open(session.origin, address);
        try {
            conn.setRequestMethod(method);
            conn.setRequestProperty("Cookie", cookie);
            conn.setRequestProperty("Accept", "application/json");
            if (deviceId != null) conn.setRequestProperty(ServerHttp.DEVICE_ID_HEADER, deviceId);
            if (userId != null) conn.setRequestProperty("X-FK115-User-Id", userId);
            if (body != null) {
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                conn.setRequestProperty("Origin", session.origin.url);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(bytes);
                }
            }
            int status = conn.getResponseCode();
            if (status == HttpURLConnection.HTTP_NO_CONTENT) return "";
            if (REGISTER_DEVICE.equals(path) && ((status >= 200 && status < 300) || status == 404)) return "";
            if (status != HttpURLConnection.HTTP_OK) throw new IOException("HTTP " + status);
            if (LIST.equals(path)) return readGlobal(conn.getInputStream());
            return ServerHttp.readText(conn.getInputStream(), 64 * 1024);
        } finally {
            conn.disconnect();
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
