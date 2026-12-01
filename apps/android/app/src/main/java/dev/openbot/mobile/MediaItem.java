package dev.openbot.mobile;

import android.webkit.MimeTypeMap;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static dev.openbot.mobile.OpenBotApi.segment;
import static dev.openbot.mobile.OpenBotApi.text;

final class MediaItem {
    enum Kind { IMAGE, VIDEO, AUDIO, PDF, MARKDOWN, PAGE, FILE }
    enum Source { UPLOAD, BOT_MEDIA, ARTIFACT_PAGE }

    final String id;
    final String name;
    final Kind kind;
    final String mediaType;
    final long size;
    final String summary;
    final Source source;
    final String primaryRef;
    final String secondaryRef;
    final int version;

    MediaItem(
            String id, String name, Kind kind, String mediaType, long size, String summary,
            Source source, String primaryRef, String secondaryRef, int version
    ) {
        this.id = id;
        this.name = name;
        this.kind = kind;
        this.mediaType = mediaType == null ? "" : mediaType;
        this.size = size;
        this.summary = summary == null ? "" : summary;
        this.source = source;
        this.primaryRef = primaryRef;
        this.secondaryRef = secondaryRef;
        this.version = version;
    }

    static MediaItem fromUpload(String id, String name, String mediaType, long size) {
        return new MediaItem(
                "upload:" + id + ":" + name,
                name,
                classify(name, mediaType),
                mediaType,
                size,
                "",
                Source.UPLOAD,
                id,
                name,
                0
        );
    }

    static MediaItem fromBotMedia(String botId, String path, String title, String mediaType, long size, String summary) {
        String display = (title == null || title.isEmpty()) ? basename(path) : title;
        return new MediaItem(
                "media:" + botId + ":" + path,
                display,
                classify(path, mediaType),
                mediaType,
                size,
                summary,
                Source.BOT_MEDIA,
                botId,
                path,
                0
        );
    }

    static MediaItem fromPage(String id, String title, int version) {
        String display = (title == null || title.trim().isEmpty()) ? "网页成果" : title.trim();
        return new MediaItem(
                "page:" + id,
                display,
                Kind.PAGE,
                "text/html",
                0,
                "",
                Source.ARTIFACT_PAGE,
                id,
                "",
                version
        );
    }

    static MediaItem fromArtifact(JSONObject artifact) {
        String id = text(artifact, "id");
        String kind = text(artifact, "kind");
        String title = text(artifact, "title");
        if ("page".equals(kind)) {
            return fromPage(id, title, artifact.optInt("version", 0));
        }
        String botId = text(artifact, "botId");
        String path = text(artifact, "path");
        if (botId.isEmpty() || path.isEmpty()) return null;
        return fromBotMedia(
                botId,
                path,
                title,
                text(artifact, "mediaType"),
                artifact.optLong("size", 0),
                text(artifact, "description")
        );
    }

    String endpointPath(boolean download) {
        switch (source) {
            case UPLOAD:
                return "uploads/" + segment(primaryRef) + "/" + segment(secondaryRef) + (download ? "?download=1" : "");
            case BOT_MEDIA:
                return "bots/" + segment(primaryRef) + "/media?path=" + segment(secondaryRef) + (download ? "&download=1" : "");
            case ARTIFACT_PAGE:
            default:
                return "artifacts/" + segment(primaryRef) + "/view";
        }
    }

    String mimeType() {
        if (!mediaType.isEmpty()) return mediaType;
        return mimeTypeForName(name);
    }

    String iconGlyph() {
        switch (kind) {
            case IMAGE: return "图";
            case VIDEO: return "▶";
            case AUDIO: return "♪";
            case PDF: return "PDF";
            case MARKDOWN: return "MD";
            case PAGE: return "页";
            default: return "文";
        }
    }

    String kindLabel() {
        switch (kind) {
            case IMAGE: return "图片";
            case VIDEO: return "视频";
            case AUDIO: return "音频";
            case PDF: return "PDF";
            case MARKDOWN: return "Markdown";
            case PAGE: return version > 0 ? "网页 v" + version : "网页成果";
            default: return "文件";
        }
    }

    String subtitle() {
        StringBuilder out = new StringBuilder(kindLabel());
        String sz = formatSize(size);
        if (!sz.isEmpty()) out.append(" · ").append(sz);
        if (!summary.isEmpty()) out.append(" · ").append(summary);
        return out.toString();
    }

    static Kind classify(String name, String mediaType) {
        if (mediaType != null && mediaType.contains("/")) {
            String lower = mediaType.toLowerCase(Locale.ROOT);
            int slash = lower.indexOf('/');
            String major = lower.substring(0, slash);
            String sub = lower.substring(slash + 1);
            if ("image".equals(major)) return Kind.IMAGE;
            if ("video".equals(major)) return Kind.VIDEO;
            if ("audio".equals(major)) return Kind.AUDIO;
            if (sub.startsWith("pdf")) return Kind.PDF;
            if ("text".equals(major) && (sub.startsWith("markdown") || sub.startsWith("x-markdown"))) return Kind.MARKDOWN;
        }
        String ext = extensionOf(name);
        switch (ext) {
            case "png": case "jpg": case "jpeg": case "gif": case "webp": case "svg": case "avif": case "heic": case "heif":
                return Kind.IMAGE;
            case "mp4": case "webm": case "mov": case "m4v":
                return Kind.VIDEO;
            case "mp3": case "wav": case "m4a": case "ogg": case "flac": case "aac": case "opus": case "weba":
                return Kind.AUDIO;
            case "pdf":
                return Kind.PDF;
            case "md": case "markdown":
                return Kind.MARKDOWN;
            default:
                return Kind.FILE;
        }
    }

    static String mimeTypeForName(String name) {
        String ext = extensionOf(name);
        if (ext.isEmpty()) return "application/octet-stream";
        switch (ext) {
            case "md": case "markdown": return "text/markdown";
            case "pdf": return "application/pdf";
            case "png": return "image/png";
            case "jpg": case "jpeg": return "image/jpeg";
            case "gif": return "image/gif";
            case "webp": return "image/webp";
            case "svg": return "image/svg+xml";
            case "mp4": case "m4v": return "video/mp4";
            case "webm": return "video/webm";
            case "mov": return "video/quicktime";
            case "mp3": return "audio/mpeg";
            case "wav": return "audio/wav";
            case "m4a": return "audio/mp4";
            case "ogg": return "audio/ogg";
            case "zip": return "application/zip";
            case "json": return "application/json";
            case "txt": return "text/plain";
            case "html": case "htm": return "text/html";
            default:
                String detected = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                return detected == null ? "application/octet-stream" : detected;
        }
    }

    static String extensionOf(String name) {
        if (name == null) return "";
        String clean = name;
        int q = clean.indexOf('?');
        if (q >= 0) clean = clean.substring(0, q);
        int h = clean.indexOf('#');
        if (h >= 0) clean = clean.substring(0, h);
        int dot = clean.lastIndexOf('.');
        int slash = clean.lastIndexOf('/');
        if (dot <= slash || dot >= clean.length() - 1) return "";
        return clean.substring(dot + 1).toLowerCase(Locale.ROOT);
    }

    static String basename(String path) {
        if (path == null) return "file";
        String clean = path;
        int q = clean.indexOf('?');
        if (q >= 0) clean = clean.substring(0, q);
        int h = clean.indexOf('#');
        if (h >= 0) clean = clean.substring(0, h);
        int slash = clean.lastIndexOf('/');
        String base = slash >= 0 ? clean.substring(slash + 1) : clean;
        try {
            return URLDecoder.decode(base, StandardCharsets.UTF_8.name());
        } catch (Exception ignored) {
            return base;
        }
    }

    static String formatSize(long bytes) {
        if (bytes <= 0) return "";
        if (bytes < 1024) return bytes + " B";
        double kb = bytes / 1024.0;
        if (kb < 1024) return String.format(Locale.ROOT, "%.1f KB", kb);
        return String.format(Locale.ROOT, "%.1f MB", kb / 1024.0);
    }

    // ---------- Message & Deliverable Extraction ----------

    static final class ToolStep {
        final String label;
        final String summary;
        final boolean failed;

        ToolStep(String label, String summary, boolean failed) {
            this.label = label;
            this.summary = summary == null ? "" : summary;
            this.failed = failed;
        }
    }

    static final class DisplayMessage {
        final String id;
        final boolean mine;
        final String author;
        final String text;
        final List<MediaItem> items;
        final List<ToolStep> toolSteps;

        DisplayMessage(String id, boolean mine, String author, String text, List<MediaItem> items, List<ToolStep> toolSteps) {
            this.id = id;
            this.mine = mine;
            this.author = author;
            this.text = text;
            this.items = items;
            this.toolSteps = toolSteps;
        }
    }

    private static final class UnwrappedResult {
        final Object value;
        final boolean isError;
        UnwrappedResult(Object value, boolean isError) {
            this.value = value;
            this.isError = isError;
        }
    }

    private static final String MEDIA_EXT = "png|jpe?g|gif|webp|svg|avif|mp4|webm|mov|m4v|mp3|wav|m4a|ogg|flac|aac|opus|weba|pdf|zip";
    private static final Pattern PLACEHOLDER = Pattern.compile("YYYY|MM-DD|\\bDD\\b|<[^>]*>|\\{[^}]*\\}|\\$\\{?\\w+|\\*|\\bxxx+\\b|\\.\\.\\.", Pattern.CASE_INSENSITIVE);
    private static final Pattern MD_LINK = Pattern.compile("!?\\[[^\\]]*\\]\\(([^)\\s]+)\\)");
    private static final Pattern INLINE_MEDIA = Pattern.compile(
            "`([^`\\n]+?\\.(?:" + MEDIA_EXT + "|md|markdown))`|((?:~|\\.{0,2})?/[^\\s`'\"()<>（）【】，。；、]+?\\.(?:" + MEDIA_EXT + "))(?=[\\s`'\"()<>（）【】，。；、:：]|$)",
            Pattern.CASE_INSENSITIVE
    );

    static ArrayList<DisplayMessage> fromServerTurns(JSONArray turns) {
        ArrayList<DisplayMessage> out = new ArrayList<>();
        if (turns == null) return out;
        for (int i = 0; i < turns.length(); i++) {
            JSONObject t = turns.optJSONObject(i);
            if (t == null) continue;
            List<MediaItem> items = new ArrayList<>();
            JSONArray deliverables = t.optJSONArray("deliverables");
            if (deliverables != null) {
                for (int j = 0; j < deliverables.length(); j++) {
                    JSONObject d = deliverables.optJSONObject(j);
                    if (d == null) continue;
                    String srcType = text(d, "sourceType");
                    String name = text(d, "name");
                    if ("upload".equals(srcType)) {
                        String uid = text(d, "uploadId");
                        if (!uid.isEmpty()) items.add(fromUpload(uid, name, text(d, "mediaType"), d.optLong("size", 0)));
                    } else if ("botMedia".equals(srcType)) {
                        String bid = text(d, "botId");
                        String path = text(d, "path");
                        if (!bid.isEmpty() && !path.isEmpty()) {
                            items.add(fromBotMedia(bid, path, name, text(d, "mediaType"), d.optLong("size", 0), text(d, "summary")));
                        }
                    } else if ("artifactPage".equals(srcType)) {
                        String pid = text(d, "pageId");
                        if (!pid.isEmpty()) items.add(fromPage(pid, name, d.optInt("version", 0)));
                    }
                }
            }
            List<ToolStep> steps = new ArrayList<>();
            JSONArray rawSteps = t.optJSONArray("toolSteps");
            if (rawSteps != null) {
                for (int j = 0; j < rawSteps.length(); j++) {
                    JSONObject s = rawSteps.optJSONObject(j);
                    if (s == null) continue;
                    steps.add(new ToolStep(text(s, "label"), text(s, "summary"), s.optBoolean("failed")));
                }
            }
            out.add(new DisplayMessage(text(t, "id"), t.optBoolean("mine"), text(t, "author"), text(t, "text"), items, steps));
        }
        return out;
    }

    static ArrayList<DisplayMessage> extractDisplayMessages(JSONArray rawList, String defaultBotId, Map<String, String> members) {
        ArrayList<DisplayMessage> result = new ArrayList<>();
        if (rawList == null) return result;

        Map<String, UnwrappedResult> toolResults = new HashMap<>();
        List<JSONObject> visible = new ArrayList<>();
        for (int i = 0; i < rawList.length(); i++) {
            JSONObject msg = rawList.optJSONObject(i);
            if (msg == null) continue;
            if ("tool".equals(text(msg, "role"))) {
                String runId = text(msg, "runId");
                JSONArray parts = contentParts(msg);
                if (parts != null) {
                    for (int j = 0; j < parts.length(); j++) {
                        JSONObject p = parts.optJSONObject(j);
                        if (p != null && "tool-result".equals(text(p, "type"))) {
                            String callId = text(p, "toolCallId");
                            toolResults.put(runId + ":" + callId, unwrapOutput(p.opt("output")));
                        }
                    }
                }
            } else {
                visible.add(msg);
            }
        }

        List<JSONObject> assistantGroup = new ArrayList<>();
        for (JSONObject msg : visible) {
            if ("assistant".equals(text(msg, "role"))) {
                if (!assistantGroup.isEmpty()) {
                    JSONObject prev = assistantGroup.get(assistantGroup.size() - 1);
                    String prevBot = text(prev, "authorBotId");
                    String curBot = text(msg, "authorBotId");
                    String prevRun = text(prev, "runId");
                    String curRun = text(msg, "runId");
                    if (!prevBot.equals(curBot) || (!prevRun.isEmpty() && !curRun.isEmpty() && !prevRun.equals(curRun))) {
                        flushAssistant(assistantGroup, toolResults, defaultBotId, members, result);
                        assistantGroup.clear();
                    }
                }
                assistantGroup.add(msg);
            } else {
                if (!assistantGroup.isEmpty()) {
                    flushAssistant(assistantGroup, toolResults, defaultBotId, members, result);
                    assistantGroup.clear();
                }
                boolean mine = "user".equals(text(msg, "role"));
                String bodyText = messageText(msg);
                List<MediaItem> atts = userAttachments(msg);
                if (!bodyText.isEmpty() || !atts.isEmpty()) {
                    result.add(new DisplayMessage(text(msg, "id"), mine, mine ? "你" : "", bodyText, atts, new ArrayList<>()));
                }
            }
        }
        if (!assistantGroup.isEmpty()) {
            flushAssistant(assistantGroup, toolResults, defaultBotId, members, result);
        }
        return result;
    }

    private static void flushAssistant(
            List<JSONObject> group,
            Map<String, UnwrappedResult> toolResults,
            String defaultBotId,
            Map<String, String> members,
            List<DisplayMessage> out
    ) {
        JSONObject first = group.get(0);
        String authorBotId = text(first, "authorBotId");
        String ownerBotId = authorBotId.isEmpty() ? (defaultBotId == null ? "" : defaultBotId) : authorBotId;
        String author = authorBotId.isEmpty() ? "" : members.getOrDefault(authorBotId, "");

        StringBuilder joined = new StringBuilder();
        for (JSONObject msg : group) {
            String part = messageText(msg).trim();
            if (!part.isEmpty()) {
                if (joined.length() > 0) joined.append("\n\n");
                joined.append(part);
            }
        }
        String combined = joined.toString();

        List<MediaItem> deliverables = new ArrayList<>();
        List<ToolStep> toolSteps = new ArrayList<>();
        Set<String> seenIds = new HashSet<>();
        Set<String> deliveredNames = new HashSet<>();

        for (JSONObject msg : group) {
            String runId = text(msg, "runId");
            String msgBot = text(msg, "authorBotId");
            String fallbackBot = msgBot.isEmpty() ? ownerBotId : msgBot;
            JSONArray parts = contentParts(msg);
            if (parts == null) continue;
            for (int i = 0; i < parts.length(); i++) {
                JSONObject p = parts.optJSONObject(i);
                if (p == null || !"tool-call".equals(text(p, "type"))) continue;
                String callId = text(p, "toolCallId");
                String toolName = text(p, "toolName");
                UnwrappedResult res = toolResults.get(runId + ":" + callId);
                boolean failed = res != null && isToolFailure(parseStructured(res.value), res.isError);
                toolSteps.add(new ToolStep(
                        InteractiveCards.toolLabel(toolName),
                        InteractiveCards.approvalSummary(toolName, p.opt("input")),
                        failed
                ));
                if (res != null) {
                    extractToolDeliverables(toolName, res, fallbackBot, deliverables, seenIds, deliveredNames);
                }
            }
        }

        if (!ownerBotId.isEmpty() && !combined.isEmpty()) {
            for (String path : findMediaPaths(combined)) {
                String base = basename(path).toLowerCase(Locale.ROOT);
                if (deliveredNames.contains(base)) continue;
                addUnique(fromBotMedia(ownerBotId, path, "", "", 0, ""), deliverables, seenIds, deliveredNames);
            }
        }

        if (!combined.isEmpty() || !deliverables.isEmpty() || !toolSteps.isEmpty()) {
            JSONObject last = group.get(group.size() - 1);
            out.add(new DisplayMessage(text(last, "id"), false, author, combined, deliverables, toolSteps));
        }
    }

    private static void extractToolDeliverables(
            String toolName, UnwrappedResult res, String fallbackBotId,
            List<MediaItem> out, Set<String> seenIds, Set<String> deliveredNames
    ) {
        JSONObject parsed = parseStructured(res.value);
        if ("deliver_files".equals(toolName) || "cloud_task".equals(toolName)) {
            if (parsed == null) return;
            JSONArray files = parsed.optJSONArray("files");
            if (files == null) return;
            for (int i = 0; i < files.length(); i++) {
                JSONObject f = files.optJSONObject(i);
                if (f == null) continue;
                String path = text(f, "path");
                String botId = text(f, "botId");
                if (botId.isEmpty()) botId = fallbackBotId;
                if (path.isEmpty() || botId.isEmpty()) continue;
                JSONObject meta = f.optJSONObject("meta");
                String summary = meta == null ? "" : text(meta, "summary");
                addUnique(fromBotMedia(botId, path, text(f, "title"), "", f.optLong("size", 0), summary), out, seenIds, deliveredNames);
            }
            return;
        }
        if (isToolFailure(parsed, res.isError)) return;

        if ("generate_image".equals(toolName) || toolName.toLowerCase(Locale.ROOT).contains("screenshot")) {
            if (parsed != null && !fallbackBotId.isEmpty()) {
                String path = text(parsed, "path");
                if (!path.isEmpty()) {
                    addUnique(fromBotMedia(fallbackBotId, path, "", "", parsed.optLong("size", 0), ""), out, seenIds, deliveredNames);
                }
            }
            return;
        }

        if ("publish_page".equals(toolName) || "canvas_write".equals(toolName) || "canvas_edit".equals(toolName)) {
            if (parsed != null) {
                String pageId = text(parsed, "pageId");
                if (!pageId.isEmpty()) {
                    addUnique(fromPage(pageId, text(parsed, "title"), parsed.optInt("version", 0)), out, seenIds, deliveredNames);
                }
            }
        }
    }

    private static void addUnique(MediaItem item, List<MediaItem> out, Set<String> seenIds, Set<String> deliveredNames) {
        if (seenIds.add(item.id)) {
            out.add(item);
            deliveredNames.add(item.name.toLowerCase(Locale.ROOT));
        }
    }

    private static JSONArray contentParts(JSONObject msg) {
        Object payload = msg.opt("content");
        if (payload instanceof JSONObject) payload = ((JSONObject) payload).opt("content");
        return payload instanceof JSONArray ? (JSONArray) payload : null;
    }

    static String messageText(JSONObject item) {
        Object payload = item.opt("content");
        if (payload instanceof JSONObject) payload = ((JSONObject) payload).opt("content");
        if (payload instanceof String) return (String) payload;
        if (!(payload instanceof JSONArray)) return "";
        JSONArray parts = (JSONArray) payload;
        StringBuilder joined = new StringBuilder();
        for (int i = 0; i < parts.length(); i++) {
            JSONObject part = parts.optJSONObject(i);
            if (part != null && "text".equals(text(part, "type"))) {
                String t = text(part, "text");
                if (!t.trim().isEmpty()) {
                    if (joined.length() > 0) joined.append("\n\n");
                    joined.append(t);
                }
            }
        }
        return joined.toString();
    }

    static List<MediaItem> userAttachments(JSONObject item) {
        List<MediaItem> out = new ArrayList<>();
        JSONArray parts = contentParts(item);
        if (parts == null) return out;
        for (int i = 0; i < parts.length(); i++) {
            JSONObject part = parts.optJSONObject(i);
            if (part == null) continue;
            String type = text(part, "type");
            String ref = "image".equals(type) ? text(part, "image") : "file".equals(type) ? text(part, "data") : "";
            if (!ref.startsWith("openbot-upload://")) continue;
            String rest = ref.substring("openbot-upload://".length());
            int slash = rest.indexOf('/');
            if (slash <= 0 || slash >= rest.length() - 1) continue;
            String id = rest.substring(0, slash);
            String rawName = rest.substring(slash + 1);
            String name;
            try { name = URLDecoder.decode(rawName, StandardCharsets.UTF_8.name()); }
            catch (Exception ignored) { name = rawName; }
            out.add(fromUpload(id, name, text(part, "mediaType"), 0));
        }
        return out;
    }

    static List<MediaItem> followupAttachments(JSONObject followup) {
        List<MediaItem> out = new ArrayList<>();
        JSONArray list = followup.optJSONArray("attachments");
        if (list == null) return out;
        for (int i = 0; i < list.length(); i++) {
            JSONObject a = list.optJSONObject(i);
            if (a == null) continue;
            String id = text(a, "id");
            String name = text(a, "name");
            if (!id.isEmpty() && !name.isEmpty()) {
                out.add(fromUpload(id, name, text(a, "mediaType"), a.optLong("size", 0)));
            }
        }
        return out;
    }

    private static UnwrappedResult unwrapOutput(Object raw) {
        if (raw instanceof JSONObject) {
            JSONObject obj = (JSONObject) raw;
            if (obj.has("type")) {
                String type = text(obj, "type");
                boolean isError = "error-text".equals(type) || "error-json".equals(type);
                if ("content".equals(type)) {
                    JSONArray arr = obj.optJSONArray("value");
                    StringBuilder sb = new StringBuilder();
                    if (arr != null) for (int i = 0; i < arr.length(); i++) {
                        JSONObject p = arr.optJSONObject(i);
                        if (p != null && "text".equals(text(p, "type"))) {
                            if (sb.length() > 0) sb.append('\n');
                            sb.append(text(p, "text"));
                        }
                    }
                    return new UnwrappedResult(sb.toString(), isError);
                }
                return new UnwrappedResult(obj.opt("value"), isError);
            }
        }
        return new UnwrappedResult(raw, false);
    }

    private static JSONObject parseStructured(Object value) {
        if (value instanceof JSONObject) return (JSONObject) value;
        if (value instanceof String) {
            String cleaned = stripTimestampPrefix((String) value).trim();
            if (cleaned.startsWith("{")) {
                try { return new JSONObject(cleaned); } catch (JSONException ignored) {}
            }
        }
        return null;
    }

    private static String stripTimestampPrefix(String s) {
        String[] lines = s.split("\n", -1);
        int start = 0;
        while (start < lines.length && (lines[start].startsWith("Created At:") || lines[start].startsWith("Completed At:"))) {
            start++;
        }
        if (start == 0) return s;
        StringBuilder sb = new StringBuilder();
        for (int i = start; i < lines.length; i++) {
            if (i > start) sb.append('\n');
            sb.append(lines[i]);
        }
        return sb.toString();
    }

    private static boolean isToolFailure(JSONObject parsed, boolean isError) {
        if (isError) return true;
        if (parsed == null) return false;
        if (parsed.optBoolean("denied") || parsed.optBoolean("timedOut")) return true;
        if (parsed.has("exitCode") && parsed.optInt("exitCode", 0) != 0) return true;
        return !text(parsed, "error").isEmpty();
    }

    static List<String> findMediaPaths(String body) {
        LinkedHashSet<String> out = new LinkedHashSet<>();
        Matcher md = MD_LINK.matcher(body);
        while (md.find()) {
            String raw = md.group(1);
            if (raw == null) continue;
            if (raw.startsWith("<") && raw.endsWith(">") && raw.length() > 2) raw = raw.substring(1, raw.length() - 1);
            if (classify(raw, null) != Kind.FILE || raw.toLowerCase(Locale.ROOT).endsWith(".zip")) {
                acceptMediaPath(raw, out);
            }
        }
        Matcher inline = INLINE_MEDIA.matcher(body);
        while (inline.find()) {
            String candidate = inline.group(1) != null ? inline.group(1) : inline.group(2);
            if (candidate != null) acceptMediaPath(candidate, out);
        }
        return new ArrayList<>(out);
    }

    private static void acceptMediaPath(String raw, Set<String> out) {
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return;
        String lower = trimmed.toLowerCase(Locale.ROOT);
        if (lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("mailto:")
                || lower.startsWith("data:") || lower.startsWith("#")) return;
        if (PLACEHOLDER.matcher(trimmed).find()) return;
        out.add(trimmed);
    }
}
