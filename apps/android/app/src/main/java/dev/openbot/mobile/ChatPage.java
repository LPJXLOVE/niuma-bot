package dev.openbot.mobile;

import android.graphics.Typeface;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.HttpURLConnection;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicReference;

import static dev.openbot.mobile.MainActivity.*;
import static dev.openbot.mobile.OpenBotApi.object;
import static dev.openbot.mobile.OpenBotApi.segment;
import static dev.openbot.mobile.OpenBotApi.text;

final class ChatPage {
    private final MainActivity host;
    private final OpenBotApi api;
    private final String botId;
    private final ScrollView scroller;
    private final LinearLayout history;
    private final LinearLayout cards;
    private final TextView live;
    private final TextView optimistic;
    private final TextView status;
    private final EditText composer;
    private final Button send;
    private final Button stop;
    private final Map<String, JSONObject> approvals = new LinkedHashMap<>();
    private final Map<String, String> tools = new LinkedHashMap<>();
    private final Map<String, String> members = new LinkedHashMap<>();
    private final StringBuilder reply = new StringBuilder();
    private final Runnable renderStream = this::paintStream;
    private final Runnable refresh = this::load;
    private final Runnable reconnect = this::resume;
    private String id;
    private JSONObject run;
    private JSONArray followups = new JSONArray();
    private ArrayList<JSONObject> messages = new ArrayList<>();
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
        scroller = new ScrollView(host);
        scroller.setFillViewport(true);
        LinearLayout transcript = host.column();
        transcript.setPadding(host.dp(16), host.dp(10), host.dp(16), host.dp(12));
        scroller.addView(transcript);
        root.addView(scroller, new LinearLayout.LayoutParams(-1, 0, 1));

        history = host.column();
        transcript.addView(history);
        optimistic = bubble("", true);
        optimistic.setVisibility(View.GONE);
        transcript.addView(optimistic);
        live = bubble("", false);
        live.setVisibility(View.GONE);
        transcript.addView(live);
        cards = host.column();
        transcript.addView(cards);
        status = host.label(id == null ? "" : "正在载入消息…", 13, MUTED, false);
        transcript.addView(status);
        if (id == null) renderHistory();

        LinearLayout footer = host.row();
        footer.setBackgroundColor(WHITE);
        footer.setGravity(Gravity.BOTTOM);
        footer.setPadding(host.dp(12), host.dp(6), host.dp(12), host.dp(6));
        composer = host.field("发消息", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        composer.setMaxLines(5);
        composer.setBackground(host.round(PAPER, 16));
        footer.addView(composer, new LinearLayout.LayoutParams(0, -2, 1));
        stop = host.button("停止", false, this::stopRun);
        stop.setVisibility(View.GONE);
        footer.addView(stop);
        send = host.button("发送", true, this::send);
        footer.addView(send);
        root.addView(footer);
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
            ArrayList<JSONObject> result = new ArrayList<>();
            JSONArray list = detail.optJSONArray("messages");
            if (list != null) for (int i = 0; i < list.length(); i++) {
                JSONObject item = list.optJSONObject(i);
                if (item != null && !text(item, "role").equals("tool") && !messageText(item).isEmpty()) result.add(item);
            }
            messages = result;
            members.clear();
            JSONArray names = detail.optJSONArray("groupMembers");
            if (names != null) for (int i = 0; i < names.length(); i++) {
                JSONObject member = names.optJSONObject(i);
                if (member != null) members.put(text(member, "id"), text(member, "name"));
            }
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
                    approvals.put(approvalId, object("id", approvalId, "toolName", packet.opt("toolName"),
                            "input", packet.opt("input"), "reason", packet.opt("reason")));
                    renderCards();
                    paintStream();
                }
                return;
            case "approval-resolved":
                approvals.remove(text(packet, "approvalId"));
                renderCards();
                paintStream();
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
            JSONObject message = messages.get(i);
            boolean mine = text(message, "role").equals("user");
            String author = members.getOrDefault(text(message, "authorBotId"), "");
            if (!mine && !author.isEmpty()) history.addView(host.label(author, 12, MUTED, true));
            history.addView(bubble(messageText(message), mine));
        }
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
            if (part != null && text(part, "type").equals("text")) {
                if (joined.length() > 0) joined.append("\n\n");
                joined.append(text(part, "text"));
            }
        }
        return joined.toString();
    }

    private TextView bubble(String value, boolean mine) {
        TextView bubble = host.label(value, 16, INK, false);
        bubble.setTextIsSelectable(true);
        bubble.setPadding(host.dp(13), host.dp(10), host.dp(13), host.dp(10));
        bubble.setBackground(host.round(mine ? PALE_BLUE : WHITE, 15));
        LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(-2, -2);
        size.gravity = mine ? Gravity.END : Gravity.START;
        if (mine) size.leftMargin = host.dp(36);
        size.bottomMargin = host.dp(8);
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
            if (!value.isEmpty()) cards.addView(bubble("等待送达\n" + value, true));
        }
        for (JSONObject approval : approvals.values()) {
            LinearLayout card = host.column();
            card.setPadding(host.dp(12), host.dp(10), host.dp(12), host.dp(10));
            card.setBackground(host.round(WHITE, 15));
            card.addView(host.label("待确认 · " + text(approval, "toolName"), 16, INK, true));
            if (!text(approval, "reason").isEmpty()) {
                card.addView(host.label(text(approval, "reason"), 14, MUTED, false));
            }
            card.addView(host.button("查看操作并审批", false, () -> confirm(approval)));
            cards.addView(card);
        }
    }

    private void confirm(JSONObject approval) {
        String id = text(approval, "id");
        if (mutating || !approvals.containsKey(id)) return;
        Object input = approval.opt("input");
        String details = input == null || input == JSONObject.NULL ? "" : input.toString();
        android.app.AlertDialog dialog = new android.app.AlertDialog.Builder(host)
                .setTitle(text(approval, "toolName"))
                .setMessage(details.isEmpty() ? "确认是否允许这项操作。" : details)
                .setPositiveButton("允许一次", (unused, which) -> resolve(id, "approve"))
                .setNegativeButton("拒绝", (unused, which) -> resolve(id, "deny"))
                .setNeutralButton("取消", null).create();
        dialog.show();
        TextView message = dialog.findViewById(android.R.id.message);
        if (message != null) message.setTypeface(Typeface.MONOSPACE);
    }

    private void resolve(String id, String decision) {
        if (mutating || !approvals.containsKey(id)) return;
        busy(true);
        host.call(() -> api.post("approvals/" + segment(id), object("decision", decision)), unused -> {
            approvals.remove(id);
            busy(false);
            renderCards();
        }, error -> { busy(false); host.handle(error); });
    }

    private void send() {
        String value = composer.getText().toString().trim();
        if (value.isEmpty() || mutating) return;
        String conversation = id;
        JSONObject body = object("text", value, "conversationId", conversation,
                "botId", conversation == null ? botId : null);
        busy(true);
        host.showProblem("");
        optimistic.setText(value);
        optimistic.setVisibility(View.VISIBLE);
        composer.setText("");
        bottom();
        host.call(() -> api.post("chat", body), result -> {
            busy(false);
            optimistic.setVisibility(View.GONE);
            if (id == null) {
                id = text(result, "conversationId");
                if (id.isEmpty()) {
                    id = null;
                    host.showProblem("服务器没有返回对话编号。");
                    return;
                }
                resume();
            }
            scheduleRefresh(0);
        }, error -> {
            busy(false);
            optimistic.setVisibility(View.GONE);
            if (composer.length() == 0) composer.setText(value);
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
        send.setEnabled(!active);
        stop.setEnabled(!active);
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
}
