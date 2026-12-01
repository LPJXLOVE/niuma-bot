package dev.openbot.mobile;

import android.app.AlertDialog;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Typeface;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.text.Editable;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicReference;

import static dev.openbot.mobile.MainActivity.*;
import static dev.openbot.mobile.OpenBotApi.object;
import static dev.openbot.mobile.OpenBotApi.segment;
import static dev.openbot.mobile.OpenBotApi.text;

final class ChatPage {
    private static final int MAX_ATTACHMENTS = 10;
    private static final long MAX_FILE_BYTES = 100L * 1024L * 1024L;

    private final MainActivity host;
    private final OpenBotApi api;
    private final String botId;
    private final ScrollView scroller;
    private final LinearLayout history;
    private final LinearLayout optimisticBox;
    private final LinearLayout cards;
    private final TextView live;
    private final TextView status;
    private final HorizontalScrollView mentionScroll;
    private final LinearLayout mentionStrip;
    private final HorizontalScrollView attachmentScroll;
    private final LinearLayout attachmentStrip;
    private final EditText composer;
    private final Button attach;
    private final Button send;
    private final Button stop;
    private final Map<String, JSONObject> approvals = new LinkedHashMap<>();
    private final Map<String, String> tools = new LinkedHashMap<>();
    private final Map<String, String> members = new LinkedHashMap<>();
    private final List<PendingUpload> pendingUploads = new ArrayList<>();
    private final StringBuilder reply = new StringBuilder();
    private final Runnable renderStream = this::paintStream;
    private final Runnable refresh = this::load;
    private final Runnable reconnect = this::resume;
    private String id;
    private String titleText = "";
    private String conversationBotId;
    private JSONObject run;
    private JSONArray followups = new JSONArray();
    private JSONArray userForms = new JSONArray();
    private JSONArray secretRequests = new JSONArray();
    private ArrayList<MediaItem.DisplayMessage> messages = new ArrayList<>();
    private Stream stream;
    private int failures;
    private int loadRevision;
    private int historyLimit = 50;
    private boolean receivedSnapshot;
    private boolean renderQueued;
    private boolean mutating;
    private String pendingRunError = "";

    ChatPage(MainActivity host, OpenBotApi api, LinearLayout root, String id, String botId) {
        this.host = host;
        this.api = api;
        this.id = id;
        this.botId = botId;
        this.conversationBotId = botId;
        updateArtifactsAction();

        scroller = new ScrollView(host);
        scroller.setFillViewport(true);
        LinearLayout transcript = host.column();
        transcript.setPadding(host.dp(16), host.dp(10), host.dp(16), host.dp(12));
        scroller.addView(transcript);
        root.addView(scroller, new LinearLayout.LayoutParams(-1, 0, 1));

        history = host.column();
        transcript.addView(history);
        optimisticBox = host.column();
        optimisticBox.setVisibility(View.GONE);
        transcript.addView(optimisticBox);
        live = bubble("", false);
        live.setVisibility(View.GONE);
        transcript.addView(live);
        cards = host.column();
        transcript.addView(cards);
        status = host.label(id == null ? "" : "正在载入消息…", 13, MUTED, false);
        transcript.addView(status);
        if (id == null) renderHistory();

        LinearLayout composerArea = host.column();
        composerArea.setBackgroundColor(WHITE);

        mentionScroll = new HorizontalScrollView(host);
        mentionScroll.setHorizontalScrollBarEnabled(false);
        mentionScroll.setVisibility(View.GONE);
        mentionStrip = host.row();
        mentionStrip.setPadding(host.dp(12), host.dp(6), host.dp(12), host.dp(2));
        mentionScroll.addView(mentionStrip);
        composerArea.addView(mentionScroll);

        attachmentScroll = new HorizontalScrollView(host);
        attachmentScroll.setHorizontalScrollBarEnabled(false);
        attachmentScroll.setVisibility(View.GONE);
        attachmentStrip = host.row();
        attachmentStrip.setPadding(host.dp(12), host.dp(8), host.dp(12), host.dp(4));
        attachmentScroll.addView(attachmentStrip);
        composerArea.addView(attachmentScroll);

        LinearLayout footer = host.row();
        footer.setGravity(Gravity.BOTTOM);
        footer.setPadding(host.dp(8), host.dp(6), host.dp(10), host.dp(6));

        attach = host.button("+", false, this::showAttachMenu);
        attach.setContentDescription("添加附件");
        LinearLayout.LayoutParams attachParams = new LinearLayout.LayoutParams(host.dp(44), host.dp(44));
        attachParams.rightMargin = host.dp(6);
        footer.addView(attach, attachParams);

        composer = host.field("发消息", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        composer.setMaxLines(5);
        composer.setBackground(host.round(PAPER, 16));
        composer.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                updateComposerButtons();
                updateMentionSuggestions();
            }
        });
        footer.addView(composer, new LinearLayout.LayoutParams(0, -2, 1));

        Button voice = host.button("语", false, host::startVoiceInput);
        voice.setContentDescription("语音输入");
        LinearLayout.LayoutParams voiceParams = new LinearLayout.LayoutParams(host.dp(44), host.dp(44));
        voiceParams.leftMargin = host.dp(4);
        footer.addView(voice, voiceParams);

        stop = host.button("停止", false, this::stopRun);
        stop.setVisibility(View.GONE);
        footer.addView(stop);
        send = host.button("发送", true, this::send);
        footer.addView(send);
        composerArea.addView(footer);
        root.addView(composerArea);
        updateComposerButtons();
    }

    private Runnable onOpenHistory;

    void setHistoryAction(Runnable action) {
        this.onOpenHistory = action;
        updateArtifactsAction();
    }

    private void updateArtifactsAction() {
        if ((id != null && !id.isEmpty()) || onOpenHistory != null) {
            host.setTopAction("更多", this::showConversationMenu);
        } else {
            host.setTopAction(null, null);
        }
    }

    private void showConversationMenu() {
        boolean hasConv = id != null && !id.isEmpty();
        if (!hasConv && onOpenHistory == null) return;
        String conversationId = id;
        boolean canRegen = hasConv && members.isEmpty() && run == null && !messages.isEmpty();
        List<String> list = new ArrayList<>();
        if (onOpenHistory != null) list.add("历史对话 / 切换话题");
        if (hasConv) {
            if (!members.isEmpty()) list.add("群看板");
            list.add("对话交付物");
            if (canRegen) list.add("重新生成回复");
            list.add("重命名对话");
            list.add("删除对话");
        }
        String[] options = list.toArray(new String[0]);
        new AlertDialog.Builder(host)
                .setTitle("对话操作")
                .setItems(options, (dialog, which) -> {
                    String choice = options[which];
                    if ("历史对话 / 切换话题".equals(choice)) {
                        if (onOpenHistory != null) onOpenHistory.run();
                    } else if ("群看板".equals(choice)) {
                        BotManager.showGroupBoardDialog(host, api, conversationId);
                    } else if ("对话交付物".equals(choice)) {
                        MediaViewer.showConversationArtifacts(host, api, conversationId);
                    } else if ("重新生成回复".equals(choice)) {
                        busy(true);
                        host.call(() -> api.post("conversations/" + segment(conversationId) + "/regenerate", object()), unused -> {
                            busy(false);
                            scheduleRefresh(100);
                        }, error -> { busy(false); host.handle(error); });
                    } else if ("重命名对话".equals(choice)) {
                        EditText input = host.field("对话标题", InputType.TYPE_CLASS_TEXT);
                        input.setText(titleText);
                        LinearLayout box = host.column();
                        box.setPadding(host.dp(18), host.dp(12), host.dp(18), host.dp(6));
                        box.addView(input);
                        new AlertDialog.Builder(host)
                                .setTitle("重命名对话")
                                .setView(box)
                                .setPositiveButton("保存", (d, w) -> {
                                    String next = input.getText().toString().trim();
                                    if (next.isEmpty()) return;
                                    host.call(() -> api.patch("conversations/" + segment(conversationId), object("title", next)), unused -> {
                                        titleText = next;
                                        host.setPageTitle(next);
                                    });
                                })
                                .setNegativeButton("取消", null)
                                .show();
                    } else if ("删除对话".equals(choice)) {
                        new AlertDialog.Builder(host)
                                .setTitle("删除对话")
                                .setMessage("确定删除这个对话？删除后无法恢复。")
                                .setPositiveButton("删除", (d, w) ->
                                        host.call(() -> api.delete("conversations/" + segment(conversationId)), unused -> host.navigateBack()))
                                .setNegativeButton("取消", null)
                                .show();
                    }
                })
                .show();
    }

    private void updateMentionSuggestions() {
        mentionStrip.removeAllViews();
        if (members.isEmpty()) {
            mentionScroll.setVisibility(View.GONE);
            return;
        }
        String textValue = composer.getText().toString();
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("(?:^|\\s)@([^\\s@]*)$").matcher(textValue);
        if (!m.find()) {
            mentionScroll.setVisibility(View.GONE);
            return;
        }
        String query = m.group(1) == null ? "" : m.group(1).toLowerCase(java.util.Locale.ROOT);
        int shown = 0;
        for (String name : members.values()) {
            if (!query.isEmpty() && !name.toLowerCase(java.util.Locale.ROOT).contains(query)) continue;
            shown++;
            Button chip = host.button("@" + name, false, () -> {
                String current = composer.getText().toString();
                String replaced = current.replaceFirst("@[^\\s@]*$", "@" + java.util.regex.Matcher.quoteReplacement(name) + " ");
                composer.setText(replaced);
                composer.setSelection(replaced.length());
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, host.dp(36));
            lp.rightMargin = host.dp(6);
            mentionStrip.addView(chip, lp);
        }
        mentionScroll.setVisibility(shown > 0 ? View.VISIBLE : View.GONE);
    }

    private void showAttachMenu() {
        if (pendingUploads.size() >= MAX_ATTACHMENTS) {
            host.showProblem("单条消息最多附加 " + MAX_ATTACHMENTS + " 个文件。");
            return;
        }
        String[] options = {"拍照", "照片与视频", "选取文件"};
        new AlertDialog.Builder(host)
                .setTitle("添加附件")
                .setItems(options, (dialog, which) -> {
                    if (which == 0) host.capturePhoto();
                    else host.pickAttachments(which == 1);
                })
                .show();
    }

    void appendDraft(String spoken) {
        if (spoken == null || spoken.trim().isEmpty()) return;
        String cur = composer.getText().toString();
        String sep = cur.isEmpty() || cur.endsWith(" ") || cur.endsWith("\n") ? "" : " ";
        String next = cur + sep + spoken.trim();
        composer.setText(next);
        composer.setSelection(next.length());
    }

    void onFilesPicked(List<Uri> uris) {
        host.showProblem("");
        int remaining = Math.max(0, MAX_ATTACHMENTS - pendingUploads.size());
        int count = Math.min(remaining, uris.size());
        for (int i = 0; i < count; i++) {
            Uri uri = uris.get(i);
            FileMeta meta = queryMeta(uri);
            if (meta.size > MAX_FILE_BYTES) {
                host.showProblem("文件「" + meta.name + "」超过 100 MB 限制。");
                continue;
            }
            PendingUpload item = new PendingUpload(uri, meta.name, meta.mimeType, meta.size);
            pendingUploads.add(item);
            if (meta.mimeType.startsWith("image/")) {
                loadLocalThumb(item);
            }
            startUpload(item);
        }
        renderPendingAttachments();
        updateComposerButtons();
    }

    private void loadLocalThumb(PendingUpload item) {
        host.call(() -> {
            try (InputStream in = host.getContentResolver().openInputStream(item.uri)) {
                if (in == null) return null;
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                int total = 0;
                while ((n = in.read(buf)) != -1 && total < 12 * 1024 * 1024) {
                    out.write(buf, 0, n);
                    total += n;
                }
                return MediaViewer.decodeSampled(out.toByteArray(), host.dp(120), host.dp(120));
            }
        }, bmp -> {
            item.thumbnail = bmp;
            renderPendingAttachments();
        }, ignored -> {});
    }

    private void startUpload(PendingUpload item) {
        item.status = PendingUpload.Status.UPLOADING;
        item.error = "";
        renderPendingAttachments();
        updateComposerButtons();
        host.call(() -> {
            try (InputStream in = host.getContentResolver().openInputStream(item.uri)) {
                if (in == null) throw new java.io.IOException("无法读取所选文件。");
                return api.upload(item.name, item.mediaType, in);
            }
        }, uploaded -> {
            item.uploaded = uploaded;
            item.status = PendingUpload.Status.READY;
            renderPendingAttachments();
            updateComposerButtons();
        }, error -> {
            item.status = PendingUpload.Status.FAILED;
            item.error = error.getMessage() == null ? "上传失败" : error.getMessage();
            renderPendingAttachments();
            updateComposerButtons();
            host.handle(error);
        });
    }

    private void renderPendingAttachments() {
        attachmentStrip.removeAllViews();
        attachmentScroll.setVisibility(pendingUploads.isEmpty() ? View.GONE : View.VISIBLE);
        for (PendingUpload item : pendingUploads) {
            LinearLayout chip = host.row();
            chip.setGravity(Gravity.CENTER_VERTICAL);
            chip.setPadding(host.dp(8), host.dp(6), host.dp(6), host.dp(6));
            chip.setBackground(host.round(PAPER, 12));

            if (item.thumbnail != null) {
                ImageView thumb = new ImageView(host);
                thumb.setScaleType(ImageView.ScaleType.CENTER_CROP);
                thumb.setImageBitmap(item.thumbnail);
                thumb.setBackground(host.round(WHITE, 8));
                thumb.setClipToOutline(true);
                chip.addView(thumb, new LinearLayout.LayoutParams(host.dp(40), host.dp(40)));
            } else {
                TextView badge = host.label(MediaItem.classify(item.name, item.mediaType) == MediaItem.Kind.VIDEO ? "▶" : "文", 13, BLUE, true);
                badge.setGravity(Gravity.CENTER);
                badge.setBackground(host.round(PALE_BLUE, 8));
                chip.addView(badge, new LinearLayout.LayoutParams(host.dp(34), host.dp(34)));
            }

            LinearLayout info = host.column();
            info.setPadding(host.dp(8), 0, host.dp(6), 0);
            TextView nameView = host.label(item.name, 13, INK, true);
            nameView.setMaxLines(1);
            nameView.setEllipsize(TextUtils.TruncateAt.END);
            nameView.setMaxWidth(host.dp(140));
            info.addView(nameView);

            String stateText;
            int stateColor = MUTED;
            if (item.status == PendingUpload.Status.UPLOADING) {
                stateText = "上传中…";
            } else if (item.status == PendingUpload.Status.FAILED) {
                stateText = "失败 · 点此重试";
                stateColor = RED;
                info.setOnClickListener(v -> startUpload(item));
            } else {
                String sz = MediaItem.formatSize(item.size);
                stateText = sz.isEmpty() ? "已就绪" : sz;
            }
            info.addView(host.label(stateText, 11, stateColor, false));
            chip.addView(info);

            TextView remove = host.label("×", 17, MUTED, true);
            remove.setGravity(Gravity.CENTER);
            remove.setPadding(host.dp(6), host.dp(4), host.dp(6), host.dp(4));
            remove.setContentDescription("移除附件");
            remove.setOnClickListener(v -> {
                pendingUploads.remove(item);
                renderPendingAttachments();
                updateComposerButtons();
            });
            chip.addView(remove);

            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, -2);
            lp.rightMargin = host.dp(8);
            attachmentStrip.addView(chip, lp);
        }
    }

    private FileMeta queryMeta(Uri uri) {
        String name = "file";
        long size = 0;
        try (Cursor cursor = host.getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameIndex >= 0 && !cursor.isNull(nameIndex)) name = cursor.getString(nameIndex);
                int sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) size = cursor.getLong(sizeIndex);
            }
        } catch (Exception ignored) {}
        String mime = host.getContentResolver().getType(uri);
        if (mime == null || mime.isEmpty()) mime = MediaItem.mimeTypeForName(name);
        return new FileMeta(name, mime, size);
    }

    private boolean hasUploadingAttachments() {
        for (PendingUpload item : pendingUploads) {
            if (item.status == PendingUpload.Status.UPLOADING) return true;
        }
        return false;
    }

    private List<PendingUpload> readyUploads() {
        List<PendingUpload> ready = new ArrayList<>();
        for (PendingUpload item : pendingUploads) {
            if (item.status == PendingUpload.Status.READY && item.uploaded != null) ready.add(item);
        }
        return ready;
    }

    private void updateComposerButtons() {
        boolean hasText = !composer.getText().toString().trim().isEmpty();
        boolean hasReady = !readyUploads().isEmpty();
        boolean canSendNow = !mutating && !hasUploadingAttachments() && (hasText || hasReady);
        send.setEnabled(canSendNow);
        attach.setEnabled(!mutating && pendingUploads.size() < MAX_ATTACHMENTS);
        stop.setEnabled(!mutating);
    }

    void resume() {
        if (!host.foreground || host.chat != this || id == null || stream != null) return;
        host.main.removeCallbacks(reconnect);
        scheduleRefresh(0);
        Stream current = new Stream();
        stream = current;
        String conversationId = id;
        current.future = host.streams.submit(() -> {
            Exception failure = null;
            try {
                api.events(conversationId, current.connection::set,
                        event -> host.main.post(() -> { if (stream == current) event(event); }));
            } catch (Exception error) {
                failure = error;
            } finally {
                current.connection.set(null);
                Exception result = failure;
                host.main.post(() -> {
                    if (stream != current) return;
                    stream = null;
                    if (result instanceof OpenBotApi.Failure) {
                        OpenBotApi.Failure issue = (OpenBotApi.Failure) result;
                        if (issue.access || issue.expired || issue.code == 404) {
                            host.handle(issue);
                            return;
                        }
                    }
                    status.setText("正在重新连接实时消息…");
                    host.main.postDelayed(reconnect, 1_000L << Math.min(failures++, 4));
                });
            }
        });
    }

    void pause() {
        host.main.removeCallbacks(reconnect);
        host.main.removeCallbacks(refresh);
        host.main.removeCallbacks(renderStream);
        renderQueued = false;
        if (stream == null) return;
        Stream current = stream;
        stream = null;
        current.future.cancel(true);
        HttpURLConnection connection = current.connection.getAndSet(null);
        if (connection != null) host.streams.submit(connection::disconnect);
    }

    private void scheduleRefresh(long delay) {
        host.main.removeCallbacks(refresh);
        host.main.postDelayed(refresh, delay);
    }

    private void load() {
        if (id == null) return;
        int revision = ++loadRevision;
        host.call(() -> api.get("conversations/" + segment(id)), detail -> {
            if (loadRevision != revision) return;
            boolean stick = messages.isEmpty() || atBottom();
            String detailTitle = text(detail, "title");
            if (!detailTitle.isEmpty()) {
                titleText = detailTitle;
                host.setPageTitle(detailTitle);
            }
            String detailBotId = text(detail, "botId");
            if (!detailBotId.isEmpty()) conversationBotId = detailBotId;
            members.clear();
            JSONArray names = detail.optJSONArray("groupMembers");
            if (names != null) for (int i = 0; i < names.length(); i++) {
                JSONObject member = names.optJSONObject(i);
                if (member != null) members.put(text(member, "id"), text(member, "name"));
            }
            JSONArray serverTurns = detail.optJSONArray("displayTurns");
            messages = serverTurns != null
                    ? MediaItem.fromServerTurns(serverTurns)
                    : MediaItem.extractDisplayMessages(detail.optJSONArray("messages"), conversationBotId, members);
            userForms = defaultList(detail.optJSONArray("userForms"));
            secretRequests = defaultList(detail.optJSONArray("secretRequests"));
            if (!receivedSnapshot) {
                run = detail.optJSONObject("activeRun");
                replaceApprovals(detail.optJSONArray("pendingApprovals"));
                followups = defaultList(detail.optJSONArray("followups"));
            } else if (run == null && detail.optJSONObject("activeRun") == null) {
                reply.setLength(0);
                tools.clear();
            }
            renderHistory();
            renderCards();
            paintStream();
            if (stick) bottom();
        });
    }

    private void event(JSONObject packet) {
        String type = text(packet, "type");
        String runId = text(packet, "runId");
        boolean active = run != null && text(run, "id").equals(runId);
        switch (type) {
            case "run-snapshot":
                failures = 0;
                receivedSnapshot = true;
                run = packet.optJSONObject("activeRun");
                reply.setLength(0);
                tools.clear();
                replaceApprovals(packet.optJSONArray("pendingApprovals"));
                followups = defaultList(packet.optJSONArray("followups"));
                JSONArray replay = packet.optJSONArray("events");
                if (replay != null) for (int i = 0; i < replay.length(); i++) {
                    JSONObject progress = replay.optJSONObject(i);
                    if (progress != null) progress(progress);
                }
                renderCards();
                paintStream();
                scheduleRefresh(100);
                return;
            case "run-start":
            case "run-queued":
                if (!active) {
                    reply.setLength(0);
                    tools.clear();
                    approvals.clear();
                    pendingRunError = "";
                }
                run = object("id", runId, "status", type.equals("run-start") ? "running" : "queued",
                        "reason", packet.opt("reason"));
                renderCards();
                paintStream();
                scheduleRefresh(100);
                return;
            case "run-end":
                if (active) {
                    run = null;
                    approvals.clear();
                    if (text(packet, "status").equals("failed")) {
                        pendingRunError = text(packet, "error");
                        if (pendingRunError.isEmpty()) pendingRunError = "运行失败。";
                    }
                    renderCards();
                    paintStream();
                }
                scheduleRefresh(100);
                return;
            case "conversation-updated":
                scheduleRefresh(100);
                return;
            case "followups":
                followups = defaultList(packet.optJSONArray("items"));
                renderCards();
                return;
            case "approval-request":
                if (active) {
                    String approvalId = text(packet, "approvalId");
                    approvals.put(approvalId, object(
                            "id", approvalId,
                            "toolName", packet.opt("toolName"),
                            "input", packet.opt("input"),
                            "reason", packet.opt("reason"),
                            "proposedRule", packet.opt("proposedRule"),
                            "proposedReplaces", packet.opt("proposedReplaces")
                    ));
                    renderCards();
                    paintStream();
                }
                scheduleRefresh(100);
                return;
            case "approval-resolved":
                approvals.remove(text(packet, "approvalId"));
                renderCards();
                paintStream();
                scheduleRefresh(100);
                return;
            case "user-form-request":
            case "user-form-resolved":
            case "secret-request":
            case "secret-request-resolved":
                scheduleRefresh(100);
                return;
            default:
                if (active && progress(packet) && !renderQueued) {
                    renderQueued = true;
                    host.main.postDelayed(renderStream, 75);
                }
        }
    }

    private boolean progress(JSONObject packet) {
        String toolId = text(packet, "toolCallId");
        switch (text(packet, "type")) {
            case "text-delta":
                reply.append(text(packet, "text"));
                return true;
            case "tool-call":
                tools.putIfAbsent(toolId, text(packet, "toolName"));
                return true;
            case "tool-result":
                tools.remove(toolId);
                return true;
            default:
                return false;
        }
    }

    private void paintStream() {
        renderQueued = false;
        host.main.removeCallbacks(renderStream);
        boolean stick = atBottom();
        live.setText(reply);
        live.setVisibility(reply.length() == 0 ? View.GONE : View.VISIBLE);
        String state = pendingRunError;
        if (run != null) {
            String action = text(run, "status");
            if (!approvals.isEmpty() || action.equals("waiting_approval")) state = "等待确认";
            else if (action.equals("queued")) state = text(run, "reason").isEmpty() ? "正在排队" : text(run, "reason");
            else if (!tools.isEmpty()) {
                String latest = "";
                for (String name : tools.values()) latest = name;
                state = "正在运行 " + latest;
            } else state = "Bot 正在工作";
        }
        status.setText(state);
        stop.setVisibility(run == null ? View.GONE : View.VISIBLE);
        if (stick) bottom();
    }

    private void renderHistory() {
        history.removeAllViews();
        if (id == null) {
            TextView empty = host.label("开始新对话", 22, MUTED, true);
            empty.setGravity(Gravity.CENTER);
            empty.setPadding(0, host.dp(45), 0, 0);
            history.addView(empty);
        }
        int start = Math.max(messages.size() - historyLimit, 0);
        if (start > 0) history.addView(host.button("显示更早的消息", false, () -> {
            int oldHeight = history.getHeight();
            historyLimit += 50;
            renderHistory();
            scroller.post(() -> scroller.scrollBy(0, history.getHeight() - oldHeight));
        }));
        for (int i = start; i < messages.size(); i++) {
            MediaItem.DisplayMessage msg = messages.get(i);
            if (!msg.mine && !msg.author.isEmpty()) history.addView(host.label(msg.author, 12, MUTED, true));
            if (!msg.mine && !msg.toolSteps.isEmpty()) history.addView(buildToolStepsView(msg.toolSteps));
            if (!msg.text.isEmpty()) history.addView(bubble(msg.text, msg.mine));
            if (!msg.items.isEmpty()) renderDeliverables(history, msg.items, msg.mine);
        }
    }

    private View buildToolStepsView(List<MediaItem.ToolStep> steps) {
        int failedCount = 0;
        for (MediaItem.ToolStep s : steps) if (s.failed) failedCount++;
        String headerText = failedCount > 0
                ? "▸ 执行过程（" + steps.size() + " 步 · " + failedCount + " 步失败）"
                : "▸ 执行过程（" + steps.size() + " 步）";

        LinearLayout box = host.column();
        box.setPadding(host.dp(10), host.dp(6), host.dp(10), host.dp(6));
        box.setBackground(host.round(WHITE, 12));

        TextView toggle = host.label(headerText, 12, MUTED, true);
        box.addView(toggle);

        LinearLayout details = host.column();
        details.setVisibility(View.GONE);
        details.setPadding(0, host.dp(6), 0, 0);
        for (MediaItem.ToolStep s : steps) {
            String prefix = s.failed ? "✕ " : "✓ ";
            details.addView(host.label(prefix + s.label, 12, s.failed ? RED : INK, false));
            if (!s.summary.isEmpty()) {
                TextView sum = host.label(s.summary, 11, MUTED, false);
                sum.setTypeface(Typeface.MONOSPACE);
                sum.setMaxLines(2);
                sum.setEllipsize(TextUtils.TruncateAt.END);
                sum.setPadding(host.dp(14), 0, 0, host.dp(4));
                details.addView(sum);
            }
        }
        box.addView(details);

        toggle.setOnClickListener(v -> {
            boolean open = details.getVisibility() == View.VISIBLE;
            details.setVisibility(open ? View.GONE : View.VISIBLE);
            toggle.setText((open ? "▸ " : "▾ ") + headerText.substring(2));
        });

        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.bottomMargin = host.dp(6);
        box.setLayoutParams(lp);
        return box;
    }

    private void renderDeliverables(LinearLayout parent, List<MediaItem> items, boolean alignRight) {
        List<MediaItem> images = new ArrayList<>();
        List<MediaItem> others = new ArrayList<>();
        for (MediaItem item : items) {
            if (item.kind == MediaItem.Kind.IMAGE) images.add(item);
            else others.add(item);
        }

        LinearLayout container = host.column();
        LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(-1, -2);
        cp.bottomMargin = host.dp(8);
        if (alignRight) {
            cp.leftMargin = host.dp(44);
            container.setGravity(Gravity.END);
        } else {
            cp.rightMargin = host.dp(20);
        }

        if (images.size() == 1) {
            container.addView(buildImageTile(images.get(0), host.dp(240), host.dp(180), alignRight));
        } else if (images.size() > 1) {
            LinearLayout row = null;
            for (int i = 0; i < images.size(); i++) {
                if (i % 2 == 0) {
                    row = host.row();
                    row.setGravity(alignRight ? Gravity.END : Gravity.START);
                    LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(-2, -2);
                    rp.bottomMargin = host.dp(6);
                    container.addView(row, rp);
                }
                View tile = buildImageTile(images.get(i), host.dp(128), host.dp(116), false);
                LinearLayout.LayoutParams tp = new LinearLayout.LayoutParams(host.dp(128), host.dp(116));
                if (i % 2 == 0) tp.rightMargin = host.dp(6);
                row.addView(tile, tp);
            }
        }

        for (MediaItem item : others) {
            container.addView(MediaViewer.buildDeliverableCard(host, api, item, () -> MediaViewer.preview(host, api, item)));
        }

        parent.addView(container, cp);
    }

    private View buildImageTile(MediaItem item, int widthPx, int heightPx, boolean alignRight) {
        FrameLayout frame = new FrameLayout(host);
        frame.setBackground(host.round(WHITE, 14));
        frame.setClipToOutline(true);
        ImageView imageView = new ImageView(host);
        imageView.setScaleType(ImageView.ScaleType.CENTER_CROP);
        imageView.setContentDescription("预览图片 " + item.name);
        frame.addView(imageView, new FrameLayout.LayoutParams(-1, -1));
        frame.setOnClickListener(v -> MediaViewer.preview(host, api, item));
        MediaViewer.loadThumbnail(host, api, item, imageView, Math.max(widthPx, heightPx));

        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(widthPx, heightPx);
        lp.gravity = alignRight ? Gravity.END : Gravity.START;
        lp.bottomMargin = host.dp(6);
        frame.setLayoutParams(lp);
        return frame;
    }

    private TextView bubble(String value, boolean mine) {
        TextView bubble = host.label("", 15, INK, false);
        bubble.setLineSpacing(host.dp(4), 1.0f);
        if (mine) {
            bubble.setText(value);
        } else {
            bubble.setText(MarkdownRenderer.render(value));
            bubble.setMovementMethod(android.text.method.LinkMovementMethod.getInstance());
            bubble.setLinkTextColor(BLUE);
        }
        bubble.setTextIsSelectable(true);
        bubble.setPadding(host.dp(14), host.dp(10), host.dp(14), host.dp(10));
        bubble.setBackground(host.round(mine ? PALE_BLUE : WHITE, 16));
        LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(-2, -2);
        size.gravity = mine ? Gravity.END : Gravity.START;
        if (mine) size.leftMargin = host.dp(44);
        size.bottomMargin = host.dp(10);
        bubble.setLayoutParams(size);
        return bubble;
    }

    private void replaceApprovals(JSONArray list) {
        approvals.clear();
        list = defaultList(list);
        for (int i = 0; i < list.length(); i++) {
            JSONObject item = list.optJSONObject(i);
            if (item != null) approvals.put(text(item, "id"), item);
        }
    }

    private void renderCards() {
        cards.removeAllViews();
        for (int i = 0; i < followups.length(); i++) {
            JSONObject followup = followups.optJSONObject(i);
            if (followup == null || text(followup, "status").equals("delivered")) continue;
            String value = text(followup, "text");
            String fStatus = text(followup, "status");
            String fid = text(followup, "id");
            List<MediaItem> atts = MediaItem.followupAttachments(followup);
            if (!value.isEmpty() || !atts.isEmpty()) {
                String label = "sending".equals(fStatus) ? "正在送达" : "等待送达";
                cards.addView(bubble(value.isEmpty() ? label : label + "\n" + value, true));
                if (!atts.isEmpty()) renderDeliverables(cards, atts, true);
                if ("queued".equals(fStatus) && id != null && !fid.isEmpty()) {
                    Button recall = host.button("撤回", false, () -> cancelFollowup(fid));
                    LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(-2, -2);
                    rp.gravity = Gravity.END;
                    rp.bottomMargin = host.dp(6);
                    cards.addView(recall, rp);
                }
            }
        }
        for (int i = 0; i < userForms.length(); i++) {
            JSONObject form = userForms.optJSONObject(i);
            if (form == null) continue;
            cards.addView(InteractiveCards.buildUserFormCard(host, api, form, this::sendFallbackText, () -> scheduleRefresh(0)));
        }
        for (int i = 0; i < secretRequests.length(); i++) {
            JSONObject req = secretRequests.optJSONObject(i);
            if (req == null) continue;
            cards.addView(InteractiveCards.buildSecretRequestCard(host, api, req, () -> scheduleRefresh(0)));
        }
        for (JSONObject approval : approvals.values()) {
            String approvalId = text(approval, "id");
            cards.addView(InteractiveCards.buildApprovalCard(host, approval, null, decision -> resolve(approvalId, decision)));
        }
    }

    private void cancelFollowup(String fid) {
        if (id == null || mutating) return;
        String convId = id;
        host.call(() -> api.delete("conversations/" + segment(convId) + "/followups/" + segment(fid)), unused -> scheduleRefresh(0));
    }

    private void sendFallbackText(String textValue) {
        if (id == null || textValue == null || textValue.trim().isEmpty()) return;
        String convId = id;
        host.call(() -> api.post("chat", object("conversationId", convId, "text", textValue.trim())), unused -> scheduleRefresh(0));
    }

    private void resolve(String id, String decision) {
        if (mutating || !approvals.containsKey(id)) return;
        busy(true);
        host.call(() -> api.post("approvals/" + segment(id), object("decision", decision)), unused -> {
            approvals.remove(id);
            busy(false);
            renderCards();
            scheduleRefresh(100);
        }, error -> { busy(false); host.handle(error); });
    }

    private void send() {
        String value = composer.getText().toString().trim();
        List<PendingUpload> ready = readyUploads();
        if ((value.isEmpty() && ready.isEmpty()) || mutating || hasUploadingAttachments()) return;

        String conversation = id;
        JSONArray attachmentsJson = new JSONArray();
        List<MediaItem> optimisticItems = new ArrayList<>();
        for (PendingUpload item : ready) {
            attachmentsJson.put(item.uploaded);
            optimisticItems.add(MediaItem.fromUpload(
                    text(item.uploaded, "id"),
                    text(item.uploaded, "name"),
                    text(item.uploaded, "mediaType"),
                    item.uploaded.optLong("size", item.size)
            ));
        }

        List<PendingUpload> savedPending = new ArrayList<>(pendingUploads);
        JSONObject body = object(
                "text", value,
                "conversationId", conversation,
                "botId", conversation == null ? botId : null,
                "attachments", attachmentsJson
        );

        busy(true);
        host.showProblem("");
        optimisticBox.removeAllViews();
        optimisticBox.setAlpha(0.65f);
        if (!value.isEmpty()) optimisticBox.addView(bubble(value, true));
        if (!optimisticItems.isEmpty()) renderDeliverables(optimisticBox, optimisticItems, true);
        optimisticBox.setVisibility(View.VISIBLE);
        composer.setText("");
        pendingUploads.clear();
        renderPendingAttachments();
        bottom();

        host.call(() -> api.post("chat", body), result -> {
            busy(false);
            optimisticBox.setVisibility(View.GONE);
            optimisticBox.removeAllViews();
            if (id == null) {
                id = text(result, "conversationId");
                if (id.isEmpty()) {
                    id = null;
                    host.showProblem("服务器没有返回对话编号。");
                    return;
                }
                updateArtifactsAction();
                resume();
            }
            scheduleRefresh(0);
        }, error -> {
            busy(false);
            optimisticBox.setVisibility(View.GONE);
            optimisticBox.removeAllViews();
            if (composer.length() == 0) composer.setText(value);
            if (pendingUploads.isEmpty()) {
                pendingUploads.addAll(savedPending);
                renderPendingAttachments();
            }
            updateComposerButtons();
            host.handle(error);
        });
    }

    private void stopRun() {
        if (run == null || mutating) return;
        String running = text(run, "id");
        busy(true);
        host.call(() -> api.post("runs/" + segment(running) + "/cancel", object()), unused -> {
            busy(false);
            scheduleRefresh(100);
        }, error -> { busy(false); host.handle(error); });
    }

    private void busy(boolean active) {
        mutating = active;
        updateComposerButtons();
    }

    private boolean atBottom() {
        return !scroller.canScrollVertically(1) ||
                scroller.getChildAt(0).getHeight() - scroller.getHeight() - scroller.getScrollY() < host.dp(65);
    }

    private void bottom() {
        scroller.post(() -> scroller.scrollTo(0, scroller.getChildAt(0).getHeight()));
    }

    private static JSONArray defaultList(JSONArray input) {
        return input == null ? new JSONArray() : input;
    }

    private static final class Stream {
        Future<?> future;
        final AtomicReference<HttpURLConnection> connection = new AtomicReference<>();
    }

    private static final class FileMeta {
        final String name;
        final String mimeType;
        final long size;
        FileMeta(String name, String mimeType, long size) {
            this.name = name;
            this.mimeType = mimeType;
            this.size = size;
        }
    }

    private static final class PendingUpload {
        enum Status { UPLOADING, READY, FAILED }
        final String key = UUID.randomUUID().toString();
        final Uri uri;
        final String name;
        final String mediaType;
        final long size;
        Bitmap thumbnail;
        Status status = Status.UPLOADING;
        JSONObject uploaded;
        String error = "";

        PendingUpload(Uri uri, String name, String mediaType, long size) {
            this.uri = uri;
            this.name = name;
            this.mediaType = mediaType;
            this.size = size;
        }
    }
}
