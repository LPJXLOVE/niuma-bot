package dev.openbot.mobile;

import android.app.AlertDialog;
import android.graphics.Typeface;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

import static dev.openbot.mobile.MainActivity.*;
import static dev.openbot.mobile.OpenBotApi.object;
import static dev.openbot.mobile.OpenBotApi.segment;
import static dev.openbot.mobile.OpenBotApi.text;

final class InteractiveCards {
    private static final Map<String, String> TOOL_LABELS = new HashMap<>();
    static {
        TOOL_LABELS.put("bash", "执行命令");
        TOOL_LABELS.put("cloud_bash", "在云电脑执行命令");
        TOOL_LABELS.put("Bash", "执行命令");
        TOOL_LABELS.put("run_command", "执行命令");
        TOOL_LABELS.put("read_file", "读取文件");
        TOOL_LABELS.put("Read", "读取文件");
        TOOL_LABELS.put("write_file", "写入文件");
        TOOL_LABELS.put("Write", "写入文件");
        TOOL_LABELS.put("edit_file", "编辑文件");
        TOOL_LABELS.put("edit_files", "修改文件");
        TOOL_LABELS.put("Edit", "编辑文件");
        TOOL_LABELS.put("send_email", "发邮件");
        TOOL_LABELS.put("browser_navigate", "打开网页");
        TOOL_LABELS.put("WebFetch", "读取网页");
        TOOL_LABELS.put("web_fetch", "读取网页");
        TOOL_LABELS.put("browser_click", "点击网页元素");
        TOOL_LABELS.put("browser_type", "在网页输入");
        TOOL_LABELS.put("browser_fill_secret", "填入凭据");
        TOOL_LABELS.put("request_task_permissions", "批准任务范围");
        TOOL_LABELS.put("request_network_access", "访问网站");
        TOOL_LABELS.put("request_human_takeover", "请你接管");
        TOOL_LABELS.put("request_review", "提交审阅");
        TOOL_LABELS.put("deliver_files", "交付文件");
        TOOL_LABELS.put("publish_page", "发布网页");
        TOOL_LABELS.put("canvas_write", "发布 Canvas");
        TOOL_LABELS.put("generate_image", "生成图片");
        TOOL_LABELS.put("delegate_task", "委派任务");
        TOOL_LABELS.put("transfer_task", "转交任务");
        TOOL_LABELS.put("create_bot", "创建 Bot");
    }

    private InteractiveCards() {}

    static String toolLabel(String name) {
        if (name == null) return "";
        String known = TOOL_LABELS.get(name);
        if (known != null) return known;
        if (name.startsWith("mcp__")) {
            String[] parts = name.split("__");
            StringBuilder sb = new StringBuilder();
            for (int i = 1; i < parts.length; i++) {
                if (sb.length() > 0) sb.append(" · ");
                sb.append(parts[i]);
            }
            return sb.toString();
        }
        return name;
    }

    static String approvalSummary(String toolName, Object rawInput) {
        if (!(rawInput instanceof JSONObject)) return "";
        JSONObject input = (JSONObject) rawInput;
        switch (toolName) {
            case "bash":
            case "cloud_bash":
            case "Bash":
            case "run_command":
                String cmd = text(input, "command");
                return cmd.isEmpty() ? text(input, "CommandLine") : cmd;
            case "browser_navigate":
            case "WebFetch":
            case "web_fetch":
                return text(input, "url");
            case "write_file":
            case "Write":
            case "edit_file":
            case "Edit":
            case "read_file":
            case "Read":
                String p = text(input, "path");
                return p.isEmpty() ? text(input, "file_path") : p;
            case "send_email":
                String to = text(input, "to");
                String subj = text(input, "subject");
                if (!to.isEmpty() || !subj.isEmpty()) {
                    return (to.isEmpty() ? "" : "收件人：" + to + "\n") + (subj.isEmpty() ? "" : "主题：" + subj);
                }
                return "";
            case "request_task_permissions":
                StringBuilder sb = new StringBuilder();
                String purpose = text(input, "purpose");
                if (!purpose.isEmpty()) sb.append(purpose);
                JSONArray perms = input.optJSONArray("permissions");
                if (perms != null) {
                    for (int i = 0; i < perms.length(); i++) {
                        JSONObject item = perms.optJSONObject(i);
                        if (item == null) continue;
                        if (sb.length() > 0) sb.append('\n');
                        sb.append("• ").append(text(item, "kind"));
                        String where = text(item, "where");
                        if (!where.isEmpty()) sb.append(" · ").append(where);
                    }
                }
                return sb.toString();
            default:
                String desc = text(input, "description");
                if (!desc.isEmpty()) return desc;
                String path = text(input, "path");
                if (!path.isEmpty()) return path;
                return text(input, "url");
        }
    }

    static LinearLayout buildApprovalCard(
            MainActivity host, JSONObject approval, String subtitle, Consumer<String> onDecide
    ) {
        String toolName = text(approval, "toolName");
        String displayLabel = text(approval, "toolLabel");
        if (displayLabel.isEmpty()) displayLabel = toolLabel(toolName);
        String reason = text(approval, "reason");
        String proposedRule = text(approval, "proposedRule");
        String summary = text(approval, "summary");
        if (summary.isEmpty()) summary = approvalSummary(toolName, approval.opt("input"));
        boolean allowsAlways = !"request_task_permissions".equals(toolName);
        String alwaysLabel = proposedRule.isEmpty() ? "始终允许" : "以后都允许";

        LinearLayout card = host.column();
        card.setPadding(host.dp(13), host.dp(11), host.dp(13), host.dp(11));
        card.setBackground(host.round(WARN_BG, 15));
        card.addView(host.label("待确认 · " + displayLabel, 16, INK, true));
        if (subtitle != null && !subtitle.isEmpty()) {
            card.addView(host.label(subtitle, 12, MUTED, false));
        }
        if (!reason.isEmpty()) {
            TextView reasonView = host.label(reason, 13, WARN_INK, false);
            reasonView.setPadding(0, host.dp(4), 0, 0);
            card.addView(reasonView);
        }
        if (!summary.isEmpty()) {
            TextView sumView = host.label(summary, 13, INK, false);
            sumView.setTypeface(Typeface.MONOSPACE);
            sumView.setPadding(host.dp(10), host.dp(7), host.dp(10), host.dp(7));
            sumView.setBackground(host.round(WHITE, 10));
            LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(-1, -2);
            sp.topMargin = host.dp(6);
            card.addView(sumView, sp);
        }
        if (!proposedRule.isEmpty()) {
            TextView ruleView = host.label("点「" + alwaysLabel + "」将保存规则：" + proposedRule, 12, MUTED, false);
            ruleView.setPadding(0, host.dp(6), 0, 0);
            card.addView(ruleView);
        }

        LinearLayout actions = host.row();
        actions.setPadding(0, host.dp(8), 0, 0);
        Button deny = host.button("拒绝", false, () -> onDecide.accept("deny"));
        actions.addView(deny);
        if (allowsAlways) {
            Button always = host.button(alwaysLabel, false, () -> confirmApproval(host, approval, "always", alwaysLabel, onDecide));
            LinearLayout.LayoutParams ap = new LinearLayout.LayoutParams(-2, -2);
            ap.leftMargin = host.dp(6);
            actions.addView(always, ap);
        }
        Button approve = host.button("允许一次", true, () -> confirmApproval(host, approval, "approve", "允许一次", onDecide));
        LinearLayout.LayoutParams okp = new LinearLayout.LayoutParams(-2, -2);
        okp.leftMargin = host.dp(6);
        actions.addView(approve, okp);
        card.addView(actions);

        LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(-1, -2);
        cp.bottomMargin = host.dp(8);
        card.setLayoutParams(cp);
        return card;
    }

    private static void confirmApproval(
            MainActivity host, JSONObject approval, String decision, String label, Consumer<String> onDecide
    ) {
        Object input = approval.opt("input");
        String details = input == null || input == JSONObject.NULL ? "" : input.toString();
        AlertDialog dialog = new AlertDialog.Builder(host)
                .setTitle(label + " · " + toolLabel(text(approval, "toolName")))
                .setMessage(details.isEmpty() ? "确认执行这项操作？" : details)
                .setPositiveButton(label, (unused, which) -> onDecide.accept(decision))
                .setNegativeButton("取消", null)
                .create();
        dialog.show();
        TextView message = dialog.findViewById(android.R.id.message);
        if (message != null) message.setTypeface(Typeface.MONOSPACE);
    }

    static LinearLayout buildUserFormCard(
            MainActivity host, OpenBotApi api, JSONObject form,
            Consumer<String> onFallbackSend, Runnable onUpdated
    ) {
        String title = text(form, "title");
        String desc = text(form, "description");
        String status = text(form, "status");
        boolean pending = "pending".equals(status);

        LinearLayout card = host.column();
        card.setPadding(host.dp(13), host.dp(11), host.dp(13), host.dp(11));
        card.setBackground(host.round(WHITE, 15));

        String badge = pending ? "待填写" : "approved".equals(status) ? "已提交" : "denied".equals(status) ? "已跳过" : "已过期";
        int badgeColor = pending ? BLUE : "approved".equals(status) ? OK_INK : MUTED;
        LinearLayout head = host.row();
        head.setGravity(Gravity.CENTER_VERTICAL);
        head.addView(host.label(title, 16, INK, true), new LinearLayout.LayoutParams(0, -2, 1));
        head.addView(host.label(badge, 12, badgeColor, true));
        card.addView(head);

        if (!desc.isEmpty()) {
            TextView d = host.label(desc, 13, MUTED, false);
            d.setPadding(0, host.dp(4), 0, 0);
            card.addView(d);
        }

        if (pending) {
            LinearLayout actions = host.row();
            actions.setPadding(0, host.dp(8), 0, 0);
            actions.addView(host.button("填写问卷", true, () -> openUserFormDialog(host, api, form, onFallbackSend, onUpdated)));
            Button skip = host.button("跳过", false, () -> {
                String formId = text(form, "id");
                host.call(() -> api.post("user-forms/" + segment(formId) + "/dismiss", object()), unused -> onUpdated.run());
            });
            LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(-2, -2);
            sp.leftMargin = host.dp(8);
            actions.addView(skip, sp);
            card.addView(actions);
        } else {
            JSONObject values = form.optJSONObject("values");
            JSONArray fields = form.optJSONArray("fields");
            if (values != null && fields != null) {
                StringBuilder summary = new StringBuilder();
                for (int i = 0; i < fields.length(); i++) {
                    JSONObject f = fields.optJSONObject(i);
                    if (f == null) continue;
                    String display = formatFieldValue(f, values.opt(text(f, "id")));
                    if (!display.isEmpty()) {
                        if (summary.length() > 0) summary.append('\n');
                        summary.append(text(f, "label")).append("：").append(display);
                    }
                }
                if (summary.length() > 0) {
                    TextView sv = host.label(summary.toString(), 13, INK, false);
                    sv.setPadding(host.dp(10), host.dp(8), host.dp(10), host.dp(8));
                    sv.setBackground(host.round(PAPER, 10));
                    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
                    lp.topMargin = host.dp(6);
                    card.addView(sv, lp);
                }
            }
        }

        LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(-1, -2);
        cp.bottomMargin = host.dp(8);
        card.setLayoutParams(cp);
        return card;
    }

    private static void openUserFormDialog(
            MainActivity host, OpenBotApi api, JSONObject form,
            Consumer<String> onFallbackSend, Runnable onUpdated
    ) {
        JSONArray fields = form.optJSONArray("fields");
        if (fields == null) fields = new JSONArray();
        Map<String, Object> values = new HashMap<>();

        ScrollView scroll = new ScrollView(host);
        LinearLayout body = host.column();
        body.setPadding(host.dp(18), host.dp(10), host.dp(18), host.dp(14));
        scroll.addView(body);

        String desc = text(form, "description");
        if (!desc.isEmpty()) {
            TextView d = host.label(desc, 13, MUTED, false);
            d.setPadding(0, 0, 0, host.dp(10));
            body.addView(d);
        }

        List<Runnable> collectors = new ArrayList<>();
        for (int i = 0; i < fields.length(); i++) {
            JSONObject field = fields.optJSONObject(i);
            if (field == null) continue;
            String fid = text(field, "id");
            String label = text(field, "label");
            String type = text(field, "type");
            boolean required = field.optBoolean("required");
            String hint = text(field, "hint");

            TextView titleView = host.label(label + (required ? " *" : "") + ("multiselect".equals(type) ? "（可多选）" : ""), 14, INK, true);
            titleView.setPadding(0, host.dp(10), 0, host.dp(4));
            body.addView(titleView);
            if (!hint.isEmpty()) body.addView(host.label(hint, 12, MUTED, false));

            if ("checkbox".equals(type)) {
                CheckBox cb = new CheckBox(host);
                cb.setText(label);
                cb.setTextColor(INK);
                cb.setChecked(field.optBoolean("defaultValue", false));
                body.addView(cb);
                collectors.add(() -> values.put(fid, cb.isChecked()));
            } else if ("select".equals(type)) {
                JSONArray opts = field.optJSONArray("options");
                boolean allowOther = field.optBoolean("allowOther");
                String def = text(field, "defaultValue");
                final String[] selected = {def};
                List<RadioButton> radios = new ArrayList<>();
                EditText otherEdit = host.field("写下你的想法", InputType.TYPE_CLASS_TEXT);
                otherEdit.setVisibility(View.GONE);

                if (opts != null) {
                    for (int j = 0; j < opts.length(); j++) {
                        JSONObject o = opts.optJSONObject(j);
                        if (o == null) continue;
                        String val = text(o, "value");
                        String optLabel = text(o, "label");
                        String optDesc = text(o, "description");
                        RadioButton rb = new RadioButton(host);
                        rb.setText(optDesc.isEmpty() ? optLabel : optLabel + "\n" + optDesc);
                        rb.setTextColor(INK);
                        rb.setChecked(val.equals(def));
                        rb.setOnClickListener(v -> {
                            for (RadioButton r : radios) r.setChecked(r == rb);
                            selected[0] = val;
                            otherEdit.setVisibility(View.GONE);
                        });
                        radios.add(rb);
                        body.addView(rb);
                    }
                }
                if (allowOther) {
                    RadioButton otherRb = new RadioButton(host);
                    otherRb.setText("其他");
                    otherRb.setTextColor(INK);
                    otherRb.setOnClickListener(v -> {
                        for (RadioButton r : radios) r.setChecked(r == otherRb);
                        selected[0] = "__other__";
                        otherEdit.setVisibility(View.VISIBLE);
                    });
                    radios.add(otherRb);
                    body.addView(otherRb);
                    body.addView(otherEdit);
                }
                collectors.add(() -> {
                    String chosen = "__other__".equals(selected[0]) ? otherEdit.getText().toString().trim() : selected[0];
                    if (chosen != null && !chosen.isEmpty()) values.put(fid, chosen);
                });
            } else if ("multiselect".equals(type)) {
                JSONArray opts = field.optJSONArray("options");
                boolean allowOther = field.optBoolean("allowOther");
                Set<String> picked = new LinkedHashSet<>();
                if (opts != null) {
                    for (int j = 0; j < opts.length(); j++) {
                        JSONObject o = opts.optJSONObject(j);
                        if (o == null) continue;
                        String val = text(o, "value");
                        String optLabel = text(o, "label");
                        String optDesc = text(o, "description");
                        CheckBox cb = new CheckBox(host);
                        cb.setText(optDesc.isEmpty() ? optLabel : optLabel + "\n" + optDesc);
                        cb.setTextColor(INK);
                        cb.setOnCheckedChangeListener((buttonView, isChecked) -> {
                            if (isChecked) picked.add(val);
                            else picked.remove(val);
                        });
                        body.addView(cb);
                    }
                }
                EditText otherEdit = host.field("其他内容（可选）", InputType.TYPE_CLASS_TEXT);
                if (allowOther) body.addView(otherEdit);
                collectors.add(() -> {
                    JSONArray arr = new JSONArray();
                    for (String item : picked) arr.put(item);
                    if (allowOther) {
                        String extra = otherEdit.getText().toString().trim();
                        if (!extra.isEmpty()) arr.put(extra);
                    }
                    values.put(fid, arr);
                });
            } else {
                int inputType = "textarea".equals(type)
                        ? InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                        : InputType.TYPE_CLASS_TEXT;
                EditText edit = host.field("请输入", inputType);
                if ("textarea".equals(type)) edit.setMinLines(3);
                String def = text(field, "defaultValue");
                if (!def.isEmpty()) edit.setText(def);
                body.addView(edit);
                collectors.add(() -> values.put(fid, edit.getText().toString()));
            }
        }

        final JSONArray finalFields = fields;
        new AlertDialog.Builder(host)
                .setTitle(text(form, "title"))
                .setView(scroll)
                .setPositiveButton("提交", (d, w) -> {
                    for (Runnable c : collectors) c.run();
                    JSONObject payloadValues = new JSONObject();
                    try {
                        for (Map.Entry<String, Object> entry : values.entrySet()) {
                            payloadValues.put(entry.getKey(), entry.getValue());
                        }
                    } catch (Exception ignored) {}
                    String formId = text(form, "id");
                    host.call(
                            () -> api.post("user-forms/" + segment(formId) + "/submit", object("values", payloadValues)),
                            unused -> onUpdated.run(),
                            error -> {
                                if (error instanceof OpenBotApi.Failure && ((OpenBotApi.Failure) error).code == 409 && onFallbackSend != null) {
                                    String fallback = buildFallbackMessage(text(form, "title"), finalFields, payloadValues);
                                    onFallbackSend.accept(fallback);
                                } else {
                                    host.handle(error);
                                }
                            }
                    );
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private static String buildFallbackMessage(String title, JSONArray fields, JSONObject values) {
        StringBuilder lines = new StringBuilder();
        for (int i = 0; i < fields.length(); i++) {
            JSONObject f = fields.optJSONObject(i);
            if (f == null) continue;
            String v = formatFieldValue(f, values.opt(text(f, "id")));
            if (!v.isEmpty()) {
                if (lines.length() > 0) lines.append('\n');
                lines.append("- ").append(text(f, "label")).append("：").append(v);
            }
        }
        return lines.length() == 0
                ? "关于刚才的表单「" + title + "」，请按你的推荐默认方案继续。"
                : "补充刚才表单「" + title + "」的信息，请继续：\n" + lines;
    }

    private static String formatFieldValue(JSONObject field, Object val) {
        if (val == null || val == JSONObject.NULL) return "";
        if (val instanceof Boolean) return ((Boolean) val) ? "已勾选" : "未勾选";
        Map<String, String> labels = new HashMap<>();
        JSONArray opts = field.optJSONArray("options");
        if (opts != null) {
            for (int i = 0; i < opts.length(); i++) {
                JSONObject o = opts.optJSONObject(i);
                if (o != null) labels.put(text(o, "value"), text(o, "label"));
            }
        }
        if (val instanceof JSONArray) {
            JSONArray arr = (JSONArray) val;
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < arr.length(); i++) {
                String item = arr.optString(i, "");
                if (item.isEmpty()) continue;
                if (sb.length() > 0) sb.append("、");
                sb.append(labels.getOrDefault(item, item));
            }
            return sb.toString();
        }
        String s = String.valueOf(val);
        return labels.getOrDefault(s, s);
    }

    static LinearLayout buildSecretRequestCard(
            MainActivity host, OpenBotApi api, JSONObject req, Runnable onUpdated
    ) {
        String title = text(req, "title");
        String name = text(req, "name");
        String kind = text(req, "kind");
        String reason = text(req, "reason");
        String status = text(req, "status");
        boolean pending = "pending".equals(status);
        String kindLabel = "login".equals(kind) ? "网站登录凭据" : "note".equals(kind) ? "敏感信息" : "API 密钥 / 令牌";

        LinearLayout card = host.column();
        card.setPadding(host.dp(13), host.dp(11), host.dp(13), host.dp(11));
        card.setBackground(host.round(WHITE, 15));
        card.addView(host.label("凭据请求 · " + title, 16, INK, true));
        card.addView(host.label(name + " · " + kindLabel, 12, MUTED, false));
        if (!reason.isEmpty()) {
            TextView rv = host.label(reason, 13, MUTED, false);
            rv.setPadding(0, host.dp(4), 0, 0);
            card.addView(rv);
        }

        if ("approved".equals(status)) {
            String savedAs = text(req, "savedAs");
            TextView ok = host.label("已安全保存到团队保险箱（" + (savedAs.isEmpty() ? name : savedAs) + "），明文未进入对话历史。", 12, OK_INK, false);
            ok.setPadding(0, host.dp(6), 0, 0);
            card.addView(ok);
        } else if ("denied".equals(status)) {
            card.addView(host.label("已拒绝提供该凭据。", 12, MUTED, false));
        } else if ("expired".equals(status)) {
            card.addView(host.label("该凭据请求已过期。", 12, MUTED, false));
        } else if (pending) {
            LinearLayout actions = host.row();
            actions.setPadding(0, host.dp(8), 0, 0);
            actions.addView(host.button("安全填入凭据", true, () -> openSecretDialog(host, api, req, onUpdated)));
            Button deny = host.button("拒绝", false, () -> {
                String reqId = text(req, "id");
                host.call(() -> api.post("secret-requests/" + segment(reqId) + "/deny", object()), unused -> onUpdated.run());
            });
            LinearLayout.LayoutParams dp = new LinearLayout.LayoutParams(-2, -2);
            dp.leftMargin = host.dp(8);
            actions.addView(deny, dp);
            card.addView(actions);
        }

        LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(-1, -2);
        cp.bottomMargin = host.dp(8);
        card.setLayoutParams(cp);
        return card;
    }

    private static void openSecretDialog(MainActivity host, OpenBotApi api, JSONObject req, Runnable onUpdated) {
        String kind = text(req, "kind");
        boolean isLogin = "login".equals(kind);

        LinearLayout box = host.column();
        box.setPadding(host.dp(18), host.dp(12), host.dp(18), host.dp(8));
        box.addView(host.label("明文加密入库，不会进入对话上下文。也可直接填 1Password 引用（op://...）。", 12, MUTED, false));

        EditText userField = host.field("用户名 / 邮箱（可选）", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        if (isLogin) {
            LinearLayout.LayoutParams up = new LinearLayout.LayoutParams(-1, -2);
            up.topMargin = host.dp(10);
            box.addView(userField, up);
        }

        EditText secretField = host.field(
                isLogin ? "密码（或 op://...）" : "API Key / 令牌内容（或 op://...）",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD
        );
        LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(-1, -2);
        sp.topMargin = host.dp(10);
        box.addView(secretField, sp);

        CheckBox showPlain = new CheckBox(host);
        showPlain.setText("明文显示（填入 op:// 引用时可勾选）");
        showPlain.setTextColor(MUTED);
        showPlain.setOnCheckedChangeListener((btn, checked) -> {
            secretField.setInputType(checked
                    ? InputType.TYPE_CLASS_TEXT
                    : InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
            secretField.setSelection(secretField.length());
        });
        box.addView(showPlain);

        new AlertDialog.Builder(host)
                .setTitle(text(req, "title"))
                .setView(box)
                .setPositiveButton("安全保存并继续", (d, w) -> {
                    String secret = secretField.getText().toString().trim();
                    if (secret.isEmpty()) {
                        host.showProblem("请输入凭据内容。");
                        return;
                    }
                    JSONObject body;
                    if (isLogin) {
                        String u = userField.getText().toString().trim();
                        body = u.isEmpty() ? object("password", secret) : object("username", u, "password", secret);
                    } else {
                        body = object("value", secret);
                    }
                    String reqId = text(req, "id");
                    host.call(() -> api.post("secret-requests/" + segment(reqId) + "/submit", body), unused -> onUpdated.run());
                })
                .setNegativeButton("取消", null)
                .show();
    }

    static LinearLayout buildReviewCard(
            MainActivity host, OpenBotApi api, JSONObject review, Runnable onOpenChat, Runnable onUpdated
    ) {
        String id = text(review, "id");
        String title = text(review, "title");
        String summary = text(review, "summary");
        String botName = text(review, "botName");

        LinearLayout card = host.column();
        card.setPadding(host.dp(13), host.dp(11), host.dp(13), host.dp(11));
        card.setBackground(host.round(WHITE, 15));
        card.addView(host.label(title, 16, INK, true));
        if (!botName.isEmpty()) card.addView(host.label(botName, 12, MUTED, false));
        if (!summary.isEmpty()) {
            TextView sv = host.label(summary, 13, MUTED, false);
            sv.setMaxLines(4);
            sv.setPadding(0, host.dp(4), 0, 0);
            card.addView(sv);
        }

        LinearLayout actions = host.row();
        actions.setPadding(0, host.dp(8), 0, 0);
        actions.addView(host.button("通过", true, () ->
                host.call(() -> api.post("reviews/" + segment(id), object("decision", "approve", "feedback", "")), unused -> onUpdated.run())));

        Button changes = host.button("需要修改", false, () -> {
            EditText input = host.field("写下需要修改的地方", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
            input.setMinLines(3);
            LinearLayout box = host.column();
            box.setPadding(host.dp(18), host.dp(12), host.dp(18), host.dp(6));
            box.addView(input);
            new AlertDialog.Builder(host)
                    .setTitle("退回修改 · " + title)
                    .setView(box)
                    .setPositiveButton("提交", (d, w) -> {
                        String fb = input.getText().toString().trim();
                        if (fb.isEmpty()) return;
                        host.call(() -> api.post("reviews/" + segment(id), object("decision", "changes", "feedback", fb)), unused -> onUpdated.run());
                    })
                    .setNegativeButton("取消", null)
                    .show();
        });
        LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(-2, -2);
        cp.leftMargin = host.dp(6);
        actions.addView(changes, cp);

        if (onOpenChat != null) {
            Button open = host.button("对话", false, onOpenChat);
            LinearLayout.LayoutParams op = new LinearLayout.LayoutParams(-2, -2);
            op.leftMargin = host.dp(6);
            actions.addView(open, op);
        }
        card.addView(actions);

        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.bottomMargin = host.dp(8);
        card.setLayoutParams(lp);
        return card;
    }
}
