package io.github.xjogger.fakekomga115.shell;

import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/** WebView only reports the initial subresource URL, so follow safe-method redirects here. */
public final class OriginWebRequests {
    public interface Navigation {
        void redirect(Uri from, Uri to);
        void failed(Uri url, String code);
    }

    private final ServerOrigin origin;
    private final boolean local;
    private final String userAgent;
    private final String deviceId;
    private final Navigation navigation;
    private volatile boolean closed;

    public OriginWebRequests(ServerOrigin origin, boolean local, String userAgent, String deviceId, Navigation navigation) {
        this.origin = origin;
        this.local = local;
        this.userAgent = userAgent;
        this.deviceId = deviceId;
        this.navigation = navigation;
    }

    public void close() {
        closed = true;
    }

    public WebResourceResponse intercept(WebResourceRequest request) {
        Uri uri = request.getUrl();
        if (closed) return empty(403, "Forbidden");
        if (!ServerOrigin.isHttp(uri)) {
            String scheme = uri.getScheme();
            return "data".equals(scheme) || "blob".equals(scheme) ? null : empty(403, "Forbidden");
        }
        if (!origin.contains(uri)) return empty(403, "Forbidden");

        String method = request.getMethod();
        // WebView owns request bodies. The document policy restricts subsequent fetch/form destinations.
        if (!"GET".equals(method) && !"HEAD".equals(method)) return null;

        String address = uri.toString();
        for (int hop = 0; hop <= 5 && !closed; hop++) {
            HttpURLConnection conn = null;
            try {
                conn = ServerHttp.open(origin, address);
                conn.setRequestMethod(method);
                if (!request.isForMainFrame()) conn.setReadTimeout(90_000); // Includes streaming page-load events.
                conn.setRequestProperty("User-Agent", userAgent);
                conn.setRequestProperty("Accept-Encoding", "identity");
                for (Map.Entry<String, String> header : request.getRequestHeaders().entrySet()) {
                    if (forward(header.getKey())) conn.setRequestProperty(header.getKey(), header.getValue());
                }
                conn.setRequestProperty(ServerHttp.DEVICE_ID_HEADER, deviceId);
                String cookies = ServerHttp.cookies(address, local);
                if (!cookies.isEmpty()) conn.setRequestProperty("Cookie", cookies);
                int status = conn.getResponseCode();
                if (closed) break;
                ServerHttp.acceptCookies(address, local, conn.getHeaderFields());
                if (status >= 300 && status < 400) {
                    String location = conn.getHeaderField("Location");
                    if (location == null) throw new IOException("Redirect has no location");
                    Uri target = Uri.parse(URI.create(address).resolve(location).toString());
                    if (request.isForMainFrame()) {
                        navigation.redirect(uri, target);
                        return empty(204, "No Content");
                    }
                    if (!origin.contains(target)) return empty(403, "Forbidden");
                    address = target.toString();
                    continue;
                }
                if (status >= 400 && request.isForMainFrame()) navigation.failed(uri, "HTTP_" + status);
                WebResourceResponse response = response(conn, status, method);
                conn = null; // The response stream owns the connection.
                return response;
            } catch (Exception ignored) {
                break;
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
        if (!closed && request.isForMainFrame()) navigation.failed(uri, "NETWORK");
        return empty(502, "Bad Gateway");
    }

    private WebResourceResponse response(HttpURLConnection conn, int status, String method) throws IOException {
        String type = conn.getContentType();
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
        for (Map.Entry<String, List<String>> entry : conn.getHeaderFields().entrySet()) {
            String name = entry.getKey();
            if (name != null && !"Set-Cookie".equalsIgnoreCase(name)
                    && !"Transfer-Encoding".equalsIgnoreCase(name)) {
                headers.put(name, String.join(", ", entry.getValue()));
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
        String reason = conn.getResponseMessage();
        InputStream body = null;
        if (!"HEAD".equals(method) && status != 204) {
            body = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
        }
        if (body == null) body = new ByteArrayInputStream(new byte[0]);
        return new WebResourceResponse(mime, encoding, status,
                reason == null || reason.isEmpty() ? "HTTP " + status : reason, headers,
                new FilterInputStream(body) {
                    @Override public void close() throws IOException {
                        try { super.close(); } finally { conn.disconnect(); }
                    }
                });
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
}
