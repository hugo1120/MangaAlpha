package io.github.xjogger.fakekomga115.shell;

import android.net.Uri;

import java.net.URI;
import java.util.Locale;

/** Canonical HTTP origin, including the effective port. */
public final class ServerOrigin {
    public final String url;

    private ServerOrigin(String url) {
        this.url = url;
    }

    public static ServerOrigin parse(String address) {
        try {
            URI uri = new URI(address.trim());
            String origin = canonical(uri);
            String path = uri.getRawPath();
            if (origin != null && (path == null || path.matches("/*"))
                    && uri.getRawQuery() == null && uri.getRawFragment() == null) {
                return new ServerOrigin(origin);
            }
        } catch (Exception ignored) {}
        throw new IllegalArgumentException("请输入完整的 HTTP 或 HTTPS 服务器地址，可包含端口。");
    }

    public boolean contains(Uri uri) {
        return uri != null && contains(uri.toString());
    }

    public boolean contains(String address) {
        if (address == null) return false;
        try {
            return url.equals(canonical(new URI(address)));
        } catch (Exception ignored) {
            return false;
        }
    }

    public static boolean isHttp(Uri uri) {
        return uri != null && ("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme()));
    }

    private static String canonical(URI uri) {
        String scheme = uri.getScheme();
        String host = uri.getHost();
        String authority = uri.getRawAuthority();
        int port = uri.getPort();
        if (scheme == null || host == null || authority == null || uri.getRawUserInfo() != null
                || authority.endsWith(":") || host.contains("%") || port == 0 || port > 65535) return null;
        scheme = scheme.toLowerCase(Locale.ROOT);
        int defaultPort;
        if ("http".equals(scheme)) defaultPort = 80;
        else if ("https".equals(scheme)) defaultPort = 443;
        else return null;
        return scheme + "://" + host.toLowerCase(Locale.ROOT)
                + (port == -1 || port == defaultPort ? "" : ":" + port);
    }
}
