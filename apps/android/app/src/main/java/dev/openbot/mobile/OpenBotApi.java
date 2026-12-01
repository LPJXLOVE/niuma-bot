package dev.openbot.mobile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;

final class OpenBotApi {
    static final String ACCESS_COOKIE = "CF_Authorization";
    static final String SESSION_COOKIE = "ob_session";

    interface Cookies {
        String header() throws Exception;
        void save(String name, String value) throws Exception;
    }

    interface ProgressListener {
        void onProgress(long loaded, long total);
    }

    static final class Failure extends IOException {
        final int code;
        final boolean access;
        final boolean expired;

        Failure(int code, boolean access, boolean expired, String message) {
            super(message);
            this.code = code;
            this.access = access;
            this.expired = expired;
        }
    }

    final String origin;
    final Cookies cookies;

    OpenBotApi(String address, Cookies cookies) {
        this.origin = normalize(address);
        this.cookies = cookies;
    }

    static String normalize(String address) {
        String candidate = address.trim();
        try {
            URI uri = URI.create(candidate.contains("://") ? candidate : "https://" + candidate);
            String path = uri.getRawPath();
            if ("https".equalsIgnoreCase(uri.getScheme()) && uri.getHost() != null
                    && uri.getRawUserInfo() == null && uri.getRawQuery() == null
                    && uri.getRawFragment() == null && (path.isEmpty() || path.equals("/"))
                    && uri.getPort() <= 65535 && uri.getPort() != 0) {
                int port = uri.getPort();
                return "https://" + uri.getHost().toLowerCase(Locale.ROOT)
                        + (port == -1 || port == 443 ? "" : ":" + port);
            }
        } catch (IllegalArgumentException ignored) {
            // Treat invalid and unsupported addresses alike.
        }
        throw new IllegalArgumentException("请输入 Niuma Bot 服务器的 HTTPS 地址。");
    }

    String url(String path) {
        return origin + "/api/" + path;
    }

    String cookieHeader() throws Exception {
        return cookies.header();
    }

    JSONObject get(String path) throws Exception {
        Object response = request("GET", path, null);
        if (response instanceof JSONObject) return (JSONObject) response;
        throw invalidResponse();
    }

    JSONArray array(String path) throws Exception {
        Object response = request("GET", path, null);
        if (response instanceof JSONArray) return (JSONArray) response;
        throw invalidResponse();
    }

    JSONObject post(String path, JSONObject body) throws Exception {
        Object response = request("POST", path, body);
        if (response instanceof JSONObject) return (JSONObject) response;
        throw invalidResponse();
    }

    JSONObject patch(String path, JSONObject body) throws Exception {
        Object response = request("PATCH", path, body);
        if (response instanceof JSONObject) return (JSONObject) response;
        throw invalidResponse();
    }

    JSONObject delete(String path) throws Exception {
        Object response = request("DELETE", path, null);
        if (response instanceof JSONObject) return (JSONObject) response;
        throw invalidResponse();
    }

    JSONObject upload(String filename, String mediaType, InputStream data) throws Exception {
        String boundary = "OpenBot-" + UUID.randomUUID();
        String safeName = (filename == null || filename.isEmpty() ? "file" : filename)
                .replace('"', '_')
                .replace('\r', '_')
                .replace('\n', '_');
        String mime = (mediaType == null || mediaType.isEmpty()) ? "application/octet-stream" : mediaType;
        byte[] head = ("--" + boundary + "\r\n"
                + "Content-Disposition: form-data; name=\"file\"; filename=\"" + safeName + "\"\r\n"
                + "Content-Type: " + mime + "\r\n\r\n").getBytes(StandardCharsets.UTF_8);
        byte[] tail = ("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8);

        HttpURLConnection connection = connection("uploads", "application/json");
        connection.setReadTimeout(300_000);
        try {
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
            connection.setDoOutput(true);
            connection.setChunkedStreamingMode(16 * 1024);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(head);
                byte[] buffer = new byte[16 * 1024];
                int count;
                while ((count = data.read(buffer)) != -1) {
                    output.write(buffer, 0, count);
                }
                output.write(tail);
                output.flush();
            }
            check(connection, "application/json", false);
            Object response;
            try (InputStream input = connection.getInputStream()) {
                response = new JSONTokener(read(input)).nextValue();
            }
            if (response instanceof JSONArray && ((JSONArray) response).length() > 0) {
                JSONObject item = ((JSONArray) response).optJSONObject(0);
                if (item != null) return item;
            }
            throw invalidResponse();
        } finally {
            connection.disconnect();
        }
    }

    byte[] downloadBytes(String path, int maxBytes) throws Exception {
        HttpURLConnection connection = connection(path, "*/*");
        connection.setReadTimeout(60_000);
        try {
            check(connection, null, false);
            try (InputStream input = connection.getInputStream()) {
                ByteArrayOutputStream output = new ByteArrayOutputStream();
                byte[] buffer = new byte[8192];
                int count;
                int total = 0;
                while ((count = input.read(buffer)) != -1) {
                    total += count;
                    if (total > maxBytes) throw new IOException("文件过大，无法直接载入内存。");
                    output.write(buffer, 0, count);
                }
                return output.toByteArray();
            }
        } finally {
            connection.disconnect();
        }
    }

    void downloadToFile(String path, File destination, ProgressListener listener) throws Exception {
        File parent = destination.getParentFile();
        if (parent != null && !parent.exists()) parent.mkdirs();
        File part = new File(destination.getParentFile(), destination.getName() + ".part");
        HttpURLConnection connection = connection(path, "*/*");
        connection.setReadTimeout(300_000);
        try {
            check(connection, null, false);
            long total = connection.getContentLengthLong();
            long loaded = 0;
            try (InputStream input = connection.getInputStream();
                 OutputStream output = new FileOutputStream(part)) {
                byte[] buffer = new byte[16 * 1024];
                int count;
                long lastNotify = 0;
                while ((count = input.read(buffer)) != -1) {
                    if (Thread.currentThread().isInterrupted()) throw new IOException("下载已取消。");
                    output.write(buffer, 0, count);
                    loaded += count;
                    if (listener != null && (loaded - lastNotify >= 32 * 1024 || loaded == total)) {
                        lastNotify = loaded;
                        listener.onProgress(loaded, total);
                    }
                }
            }
            if (destination.exists()) destination.delete();
            if (!part.renameTo(destination)) {
                throw new IOException("无法保存缓存文件。");
            }
        } catch (Exception error) {
            part.delete();
            throw error;
        } finally {
            connection.disconnect();
        }
    }

    private Object request(String method, String path, JSONObject body) throws Exception {
        HttpURLConnection connection = connection(path, "application/json");
        try {
            if (!"GET".equals(method)) {
                connection.setRequestMethod(method);
            }
            if (body != null) {
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                connection.setRequestProperty("Content-Type", "application/json");
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream output = connection.getOutputStream()) { output.write(bytes); }
            }
            check(connection, "application/json", path.equals("auth/login"));
            Object response;
            try (InputStream input = connection.getInputStream()) {
                response = new JSONTokener(read(input)).nextValue();
            }
            if (path.equals("auth/login")) {
                for (Map.Entry<String, List<String>> header : connection.getHeaderFields().entrySet()) {
                    if (!"Set-Cookie".equalsIgnoreCase(header.getKey())) continue;
                    for (String value : header.getValue()) {
                        String session = cookie(value, SESSION_COOKIE);
                        if (session != null) cookies.save(SESSION_COOKIE, session);
                    }
                }
            }
            return response;
        } finally {
            connection.disconnect();
        }
    }

    void events(
            String conversationId, Consumer<HttpURLConnection> onConnection,
            Consumer<JSONObject> onEvent
    ) throws Exception {
        streamEvents("conversations/" + segment(conversationId) + "/events", onConnection, onEvent);
    }

    void teamEvents(
            Consumer<HttpURLConnection> onConnection,
            Consumer<JSONObject> onEvent
    ) throws Exception {
        streamEvents("events", onConnection, onEvent);
    }

    private void streamEvents(
            String path, Consumer<HttpURLConnection> onConnection,
            Consumer<JSONObject> onEvent
    ) throws Exception {
        HttpURLConnection connection = connection(path, "text/event-stream");
        try {
            onConnection.accept(connection);
            if (Thread.currentThread().isInterrupted()) return;
            check(connection, "text/event-stream", false);
            try (InputStream input = connection.getInputStream()) {
                readFrames(input, data -> {
                    JSONObject event;
                    try { event = new JSONObject(data); }
                    catch (JSONException ignored) { return; }
                    onEvent.accept(event);
                });
            }
        } finally {
            connection.disconnect();
        }
    }

    static void readFrames(InputStream input, Consumer<String> onData) throws IOException {
        BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8));
        String line;
        while (!Thread.currentThread().isInterrupted() && (line = reader.readLine()) != null) {
            // OpenBot writes each JSON event on a single SSE data line.
            if (line.startsWith("data:")) onData.accept(line.substring(5).trim());
        }
    }

    private HttpURLConnection connection(String path, String accept) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(url(path)).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        connection.setConnectTimeout(15_000);
        connection.setReadTimeout(accept.equals("text/event-stream") ? 40_000 : 35_000);
        connection.setRequestProperty("Accept", accept);
        String header = cookies.header();
        if (!header.isEmpty()) connection.setRequestProperty("Cookie", header);
        return connection;
    }

    private static void check(HttpURLConnection connection, String expected, boolean login) throws Exception {
        int code = connection.getResponseCode();
        String redirect = connection.getHeaderField("Location");
        if ((redirect != null && redirect.toLowerCase(Locale.ROOT).contains("/cdn-cgi/access/"))
                || "challenge".equalsIgnoreCase(connection.getHeaderField("Cf-Mitigated"))) {
            throw new Failure(code, true, false, "请完成 Cloudflare Access 验证。");
        }
        if (code == 401 && !login) {
            throw new Failure(code, false, true, "Niuma Bot 会话已过期，请重新登录。");
        }
        String contentType = connection.getContentType();
        String mime = contentType == null ? "" : contentType.split(";", 2)[0].trim();
        if (code < 200 || code >= 300) {
            String message = "服务器返回 HTTP " + code + "。";
            if (mime.equalsIgnoreCase("application/json")) {
                try (InputStream input = connection.getErrorStream()) {
                    if (input != null) message = new JSONObject(read(input)).optString("error", message);
                } catch (JSONException ignored) {}
            }
            throw new Failure(code, false, false, message);
        }
        if (expected != null && !mime.equalsIgnoreCase(expected)) throw invalidResponse();
    }

    private static IOException invalidResponse() {
        return new IOException("这个地址没有返回 Niuma Bot API 响应。");
    }

    static String cookie(String header, String name) {
        if (header == null) return null;
        for (String part : header.split(";")) {
            String candidate = part.trim();
            if (candidate.startsWith(name + "=")) {
                String value = candidate.substring(name.length() + 1);
                return value.matches("[A-Za-z0-9._~%+=/-]+") ? value : null;
            }
        }
        return null;
    }

    static JSONObject object(Object... fields) {
        JSONObject json = new JSONObject();
        try {
            for (int i = 0; i < fields.length; i += 2) json.put((String) fields[i], fields[i + 1]);
            return json;
        } catch (JSONException error) {
            throw new IllegalArgumentException(error);
        }
    }

    static String segment(String value) {
        try { return URLEncoder.encode(value, "UTF-8").replace("+", "%20"); }
        catch (java.io.UnsupportedEncodingException impossible) { throw new AssertionError(impossible); }
    }

    static String text(JSONObject object, String key) {
        return object.isNull(key) ? "" : object.optString(key);
    }

    private static String read(InputStream input) throws IOException {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] bytes = new byte[8192];
        int count;
        while ((count = input.read(bytes)) != -1) output.write(bytes, 0, count);
        return new String(output.toByteArray(), StandardCharsets.UTF_8);
    }
}
