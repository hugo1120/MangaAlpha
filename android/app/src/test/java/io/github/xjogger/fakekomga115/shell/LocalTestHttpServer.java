package io.github.xjogger.fakekomga115.shell;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.AbstractMap;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Minimal pure-JDK HTTP/1.1 server for offline Robolectric unit tests (keep-alive, gzip, 304, Set-Cookie). */
public final class LocalTestHttpServer implements Closeable {
    public interface Handler {
        Response handle(Request request) throws Exception;
    }

    public static final class Request {
        public final String method;
        public final String target;
        public final String path;
        public final Map<String, List<String>> headers;
        public final byte[] body;

        Request(String method, String target, Map<String, List<String>> headers, byte[] body) {
            this.method = method;
            this.target = target;
            int q = target.indexOf('?');
            this.path = q >= 0 ? target.substring(0, q) : target;
            this.headers = headers;
            this.body = body;
        }

        public String header(String name) {
            List<String> values = headerValues(name);
            return values.isEmpty() ? null : values.get(0);
        }

        public List<String> headerValues(String name) {
            List<String> values = headers.get(name.toLowerCase(Locale.ROOT));
            return values == null ? Collections.emptyList() : values;
        }
    }

    public static final class Response {
        public final int status;
        public final String reason;
        public final List<Map.Entry<String, String>> headers = new ArrayList<>();
        public byte[] body = new byte[0];
        public boolean keepAlive = true;

        public Response(int status, String reason) {
            this.status = status;
            this.reason = reason;
        }

        public Response setHeader(String name, String value) {
            headers.removeIf(e -> name.equalsIgnoreCase(e.getKey()));
            headers.add(new AbstractMap.SimpleImmutableEntry<>(name, value));
            return this;
        }

        public Response addHeader(String name, String value) {
            headers.add(new AbstractMap.SimpleImmutableEntry<>(name, value));
            return this;
        }

        public Response body(byte[] bytes) {
            this.body = bytes == null ? new byte[0] : bytes;
            return this;
        }

        public Response body(String utf8) {
            return body(utf8 == null ? new byte[0] : utf8.getBytes(StandardCharsets.UTF_8));
        }

        boolean hasHeader(String name) {
            for (Map.Entry<String, String> entry : headers) {
                if (name.equalsIgnoreCase(entry.getKey())) return true;
            }
            return false;
        }
    }

    private final ServerSocket serverSocket;
    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Set<Socket> sockets = ConcurrentHashMap.newKeySet();
    private volatile Handler handler;
    private volatile boolean closed;

    public LocalTestHttpServer(Handler handler) throws IOException {
        this.handler = handler;
        this.serverSocket = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
        Thread acceptThread = new Thread(this::acceptLoop, "local-test-http-accept");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    public void setHandler(Handler handler) {
        this.handler = handler;
    }

    public int port() {
        return serverSocket.getLocalPort();
    }

    public String url() {
        return "http://127.0.0.1:" + port();
    }

    private void acceptLoop() {
        while (!closed) {
            try {
                Socket socket = serverSocket.accept();
                if (closed) {
                    socket.close();
                    break;
                }
                sockets.add(socket);
                executor.execute(() -> serveConnection(socket));
            } catch (IOException ignored) {
                if (closed) break;
            }
        }
    }

    private void serveConnection(Socket socket) {
        try (Socket s = socket) {
            BufferedInputStream in = new BufferedInputStream(s.getInputStream());
            OutputStream out = s.getOutputStream();
            while (!closed && !s.isClosed()) {
                Request req = readRequest(in);
                if (req == null) break;
                Response resp;
                try {
                    Handler current = handler;
                    resp = current == null ? new Response(404, "Not Found") : current.handle(req);
                } catch (Exception e) {
                    resp = new Response(500, "Internal Server Error").body(e.getMessage());
                }
                boolean closeConn = !resp.keepAlive || "close".equalsIgnoreCase(req.header("Connection"));
                writeResponse(out, req, resp, closeConn);
                if (closeConn) break;
            }
        } catch (IOException ignored) {
        } finally {
            sockets.remove(socket);
        }
    }

    private static Request readRequest(InputStream in) throws IOException {
        String requestLine = readLine(in);
        if (requestLine == null) return null;
        while (requestLine.isEmpty()) {
            requestLine = readLine(in);
            if (requestLine == null) return null;
        }
        String[] parts = requestLine.split(" ");
        if (parts.length < 2) throw new IOException("Bad request line: " + requestLine);
        String method = parts[0].trim();
        String target = parts[1].trim();

        Map<String, List<String>> headers = new LinkedHashMap<>();
        int contentLength = 0;
        String line;
        while ((line = readLine(in)) != null && !line.isEmpty()) {
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            String name = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
            String value = line.substring(colon + 1).trim();
            headers.computeIfAbsent(name, k -> new ArrayList<>()).add(value);
            if ("content-length".equals(name)) {
                contentLength = Integer.parseInt(value);
            }
        }
        if (line == null) throw new EOFException("Unexpected EOF in headers");
        byte[] body = new byte[contentLength];
        int offset = 0;
        while (offset < contentLength) {
            int read = in.read(body, offset, contentLength - offset);
            if (read < 0) throw new EOFException("Unexpected EOF in body");
            offset += read;
        }
        return new Request(method, target, headers, body);
    }

    private static void writeResponse(OutputStream out, Request req, Response resp, boolean closeConn)
            throws IOException {
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(resp.status).append(' ').append(resp.reason).append("\r\n");
        for (Map.Entry<String, String> entry : resp.headers) {
            sb.append(entry.getKey()).append(": ").append(entry.getValue()).append("\r\n");
        }
        boolean hasBody = !"HEAD".equalsIgnoreCase(req.method) && resp.status != 204 && resp.status != 304;
        if (hasBody && !resp.hasHeader("Content-Length")) {
            sb.append("Content-Length: ").append(resp.body.length).append("\r\n");
        }
        if (!resp.hasHeader("Connection")) {
            sb.append("Connection: ").append(closeConn ? "close" : "keep-alive").append("\r\n");
        }
        sb.append("\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
        if (hasBody && resp.body.length > 0) {
            out.write(resp.body);
        }
        out.flush();
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int b;
        boolean sawAny = false;
        while ((b = in.read()) != -1) {
            sawAny = true;
            if (b == '\n') break;
            if (b != '\r') buf.write(b);
        }
        if (!sawAny && b == -1) return null;
        return buf.toString(StandardCharsets.US_ASCII);
    }

    @Override
    public void close() {
        closed = true;
        try { serverSocket.close(); } catch (IOException ignored) {}
        for (Socket s : sockets) {
            try { s.close(); } catch (IOException ignored) {}
        }
        executor.shutdownNow();
    }
}
