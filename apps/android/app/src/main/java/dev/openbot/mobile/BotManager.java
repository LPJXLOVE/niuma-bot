package dev.openbot.mobile;

import android.app.AlertDialog;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.View;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;

import static dev.openbot.mobile.MainActivity.*;
import static dev.openbot.mobile.OpenBotApi.object;
import static dev.openbot.mobile.OpenBotApi.segment;
import static dev.openbot.mobile.OpenBotApi.text;

final class BotManager {
    interface ChatOpener {
        void open(String title, String conversationId, String botId);
    }

    private static final String[] APPROVAL_VALUES = {"ask", "smart", "auto"};
    private static final String[] APPROVAL_LABELS = {"每次询问", "智能审批（推荐）", "自动允许"};

    private BotManager() {}

    static void showCreateBotMenu(MainActivity host, OpenBotApi api, Runnable onCreated) {
        String[] modes = {"自定义创建 Bot", "从内置模板一键创建"};
        new AlertDialog.Builder(host)
                .setTitle("新建 Bot")
                .setItems(modes, (dialog, which) -> {
                    if (which == 0) showCustomBotDialog(host, api, onCreated);
                    else showTemplatePicker(host, api, onCreated);
                })
                .show();
    }

    private static void showTemplatePicker(MainActivity host, OpenBotApi api, Runnable onCreated) {
        host.call(() -> new JSONArray[] {api.array("templates"), safeProviders(api)}, data -> {
            JSONArray templates = data[0];
            JSONArray providers = data[1];
            if (templates.length() == 0) {
                host.showProblem("暂无可用的内置模板。");
                return;
            }
            String[] names = new String[templates.length()];
            for (int i = 0; i < templates.length(); i++) {
                JSONObject t = templates.optJSONObject(i);
                String n = t == null ? "" : text(t, "name");
                String s = t == null ? "" : text(t, "summary");
                names[i] = s.isEmpty() ? n : n + "\n" + s;
            }
            String defaultProviderId = null;
            String defaultModelId = null;
            if (providers.length() > 0) {
                JSONObject p = providers.optJSONObject(0);
                if (p != null) {
                    defaultProviderId = text(p, "id");
                    JSONArray models = p.optJSONArray("models");
                    if (models != null && models.length() > 0) defaultModelId = models.optString(0, "");
                }
            }
            final String provId = defaultProviderId;
            final String modId = defaultModelId;
            new AlertDialog.Builder(host)
                    .setTitle("选择模板")
                    .setItems(names, (d, idx) -> {
                        JSONObject tpl = templates.optJSONObject(idx);
                        if (tpl == null) return;
                        String tplId = text(tpl, "id");
                        JSONObject body = object("templateId", tplId);
                        try {
                            if (provId != null && !provId.isEmpty()) body.put("providerId", provId);
                            if (modId != null && !modId.isEmpty()) body.put("modelId", modId);
                        } catch (Exception ignored) {}
                        host.call(() -> api.post("bots/import", body), unused -> onCreated.run());
                    })
                    .setNegativeButton("取消", null)
                    .show();
        });
    }

    private static void showCustomBotDialog(MainActivity host, OpenBotApi api, Runnable onCreated) {
        host.call(() -> safeProviders(api), providers -> {
            ScrollView scroll = new ScrollView(host);
            LinearLayout box = host.column();
            box.setPadding(host.dp(18), host.dp(12), host.dp(18), host.dp(8));
            scroll.addView(box);

            EditText nameInput = host.field("Bot 名称（例如：写作助手）", InputType.TYPE_CLASS_TEXT);
            box.addView(nameInput);

            EditText roleInput = host.field("角色与职责描述（可选）", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
            roleInput.setMinLines(3);
            LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(-1, -2);
            rp.topMargin = host.dp(10);
            box.addView(roleInput, rp);

            ProviderPicker picker = buildProviderPicker(host, box, providers, "", "");

            TextView approvalTitle = host.label("执行审批", 13, MUTED, true);
            approvalTitle.setPadding(0, host.dp(12), 0, host.dp(4));
            box.addView(approvalTitle);
            Spinner approvalSpinner = new Spinner(host);
            approvalSpinner.setAdapter(new ArrayAdapter<>(host, android.R.layout.simple_spinner_dropdown_item, APPROVAL_LABELS));
            approvalSpinner.setSelection(1);
            box.addView(approvalSpinner);

            new AlertDialog.Builder(host)
                    .setTitle("自定义创建 Bot")
                    .setView(scroll)
                    .setPositiveButton("创建", (d, w) -> {
                        String name = nameInput.getText().toString().trim();
                        if (name.isEmpty()) {
                            host.showProblem("请输入 Bot 名称。");
                            return;
                        }
                        JSONObject body = object(
                                "name", name,
                                "role", roleInput.getText().toString().trim(),
                                "engine", "model",
                                "approvalMode", APPROVAL_VALUES[approvalSpinner.getSelectedItemPosition()]
                        );
                        try {
                            if (!picker.selectedProviderId().isEmpty()) body.put("providerId", picker.selectedProviderId());
                            if (!picker.selectedModelId().isEmpty()) body.put("modelId", picker.selectedModelId());
                        } catch (Exception ignored) {}
                        host.call(() -> api.post("bots", body), unused -> onCreated.run());
                    })
                    .setNegativeButton("取消", null)
                    .show();
        });
    }

    static void showBotSettingsDialog(
            MainActivity host, OpenBotApi api, String botId, Consumer<String> onSaved, Runnable onDeleted
    ) {
        host.call(() -> new Object[] {api.get("bots/" + segment(botId)), safeProviders(api)}, data -> {
            JSONObject bot = (JSONObject) data[0];
            JSONArray providers = (JSONArray) data[1];
            String engine = text(bot, "engine");
            boolean isPrimary = bot.optBoolean("isPrimary");

            ScrollView scroll = new ScrollView(host);
            LinearLayout box = host.column();
            box.setPadding(host.dp(18), host.dp(12), host.dp(18), host.dp(8));
            scroll.addView(box);

            EditText nameInput = host.field("名称", InputType.TYPE_CLASS_TEXT);
            nameInput.setText(text(bot, "name"));
            box.addView(nameInput);

            EditText roleInput = host.field("角色与提示词", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
            roleInput.setMinLines(3);
            roleInput.setText(text(bot, "role"));
            LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(-1, -2);
            rp.topMargin = host.dp(10);
            box.addView(roleInput, rp);

            ProviderPicker picker = null;
            if (engine.isEmpty() || "model".equals(engine)) {
                picker = buildProviderPicker(host, box, providers, text(bot, "providerId"), text(bot, "modelId"));
            } else {
                TextView eng = host.label("当前运行引擎：" + engine, 13, MUTED, false);
                eng.setPadding(0, host.dp(10), 0, 0);
                box.addView(eng);
            }

            TextView approvalTitle = host.label("执行审批", 13, MUTED, true);
            approvalTitle.setPadding(0, host.dp(12), 0, host.dp(4));
            box.addView(approvalTitle);
            Spinner approvalSpinner = new Spinner(host);
            approvalSpinner.setAdapter(new ArrayAdapter<>(host, android.R.layout.simple_spinner_dropdown_item, APPROVAL_LABELS));
            String currentApproval = text(bot, "approvalMode");
            int sel = 1;
            for (int i = 0; i < APPROVAL_VALUES.length; i++) {
                if (APPROVAL_VALUES[i].equals(currentApproval)) sel = i;
            }
            approvalSpinner.setSelection(sel);
            box.addView(approvalSpinner);

            LinearLayout extraRow = host.row();
            extraRow.setPadding(0, host.dp(14), 0, 0);
            extraRow.addView(host.button("定时任务", false, () -> showRoutinesDialog(host, api, botId)));
            android.widget.Button memBtn = host.button("记忆管理", false, () -> showMemoriesDialog(host, api, botId));
            LinearLayout.LayoutParams mp = new LinearLayout.LayoutParams(-2, -2);
            mp.leftMargin = host.dp(8);
            extraRow.addView(memBtn, mp);
            box.addView(extraRow);

            final ProviderPicker finalPicker = picker;
            AlertDialog.Builder builder = new AlertDialog.Builder(host)
                    .setTitle("Bot 设置")
                    .setView(scroll)
                    .setPositiveButton("保存", (d, w) -> {
                        String nextName = nameInput.getText().toString().trim();
                        if (nextName.isEmpty()) return;
                        JSONObject body = object(
                                "name", nextName,
                                "role", roleInput.getText().toString().trim(),
                                "approvalMode", APPROVAL_VALUES[approvalSpinner.getSelectedItemPosition()]
                        );
                        if (finalPicker != null) {
                            try {
                                String pid = finalPicker.selectedProviderId();
                                String mid = finalPicker.selectedModelId();
                                body.put("providerId", pid.isEmpty() ? JSONObject.NULL : pid);
                                body.put("modelId", mid.isEmpty() ? JSONObject.NULL : mid);
                            } catch (Exception ignored) {}
                        }
                        host.call(() -> api.patch("bots/" + segment(botId), body), unused -> onSaved.accept(nextName));
                    })
                    .setNegativeButton("关闭", null);

            if (!isPrimary) {
                builder.setNeutralButton("删除 Bot", (d, w) ->
                        new AlertDialog.Builder(host)
                                .setTitle("删除 Bot")
                                .setMessage("确定删除「" + text(bot, "name") + "」？相关历史对话也会一并移除，且无法恢复。")
                                .setPositiveButton("删除", (d2, w2) ->
                                        host.call(() -> api.delete("bots/" + segment(botId)), unused -> onDeleted.run()))
                                .setNegativeButton("取消", null)
                                .show());
            }
            builder.show();
        });
    }

    static void showRoutinesDialog(MainActivity host, OpenBotApi api, String botId) {
        host.call(() -> api.array("bots/" + segment(botId) + "/routines"), routines -> {
            ScrollView scroll = new ScrollView(host);
            LinearLayout box = host.column();
            box.setPadding(host.dp(18), host.dp(12), host.dp(18), host.dp(12));
            scroll.addView(box);

            if (routines.length() == 0) {
                box.addView(host.label("暂无定时任务。", 14, MUTED, false));
            } else {
                for (int i = 0; i < routines.length(); i++) {
                    JSONObject rt = routines.optJSONObject(i);
                    if (rt == null) continue;
                    String rid = text(rt, "id");
                    String name = text(rt, "name");
                    String cron = text(rt, "cron");

                    LinearLayout card = host.column();
                    card.setPadding(host.dp(12), host.dp(10), host.dp(12), host.dp(10));
                    card.setBackground(host.round(PAPER, 12));

                    LinearLayout top = host.row();
                    top.setGravity(android.view.Gravity.CENTER_VERTICAL);
                    LinearLayout info = host.column();
                    info.addView(host.label(name, 15, INK, true));
                    if (!cron.isEmpty()) info.addView(host.label(cron, 12, MUTED, false));
                    top.addView(info, new LinearLayout.LayoutParams(0, -2, 1));

                    Switch toggle = new Switch(host);
                    toggle.setChecked(rt.optBoolean("enabled"));
                    toggle.setOnCheckedChangeListener((btn, enabled) ->
                            host.call(() -> api.patch("routines/" + segment(rid), object("enabled", enabled)), unused -> {}));
                    top.addView(toggle);
                    card.addView(top);

                    card.addView(host.button("立即运行一次", false, () ->
                            host.call(() -> api.post("routines/" + segment(rid) + "/run", object()),
                                    unused -> Toast.makeText(host, "已触发「" + name + "」", Toast.LENGTH_SHORT).show())));

                    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
                    lp.bottomMargin = host.dp(8);
                    box.addView(card, lp);
                }
            }

            new AlertDialog.Builder(host)
                    .setTitle("定时任务")
                    .setView(scroll)
                    .setNegativeButton("关闭", null)
                    .show();
        });
    }

    static void showMemoriesDialog(MainActivity host, OpenBotApi api, String botId) {
        host.call(() -> api.array("bots/" + segment(botId) + "/memories"), memories -> {
            ScrollView scroll = new ScrollView(host);
            LinearLayout box = host.column();
            box.setPadding(host.dp(18), host.dp(12), host.dp(18), host.dp(12));
            scroll.addView(box);

            EditText addField = host.field("新增一条记忆…", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
            box.addView(addField);
            AlertDialog[] holder = {null};
            box.addView(host.button("添加记忆", true, () -> {
                String content = addField.getText().toString().trim();
                if (content.isEmpty()) return;
                host.call(() -> api.post("bots/" + segment(botId) + "/memories", object("content", content)), unused -> {
                    if (holder[0] != null) holder[0].dismiss();
                    showMemoriesDialog(host, api, botId);
                });
            }));

            if (memories.length() == 0) {
                TextView empty = host.label("还没有记录记忆。", 14, MUTED, false);
                empty.setPadding(0, host.dp(12), 0, 0);
                box.addView(empty);
            } else {
                int limit = Math.min(memories.length(), 30);
                for (int i = 0; i < limit; i++) {
                    JSONObject mem = memories.optJSONObject(i);
                    if (mem == null) continue;
                    String mid = text(mem, "id");
                    String title = text(mem, "title");
                    String content = text(mem, "content");

                    LinearLayout card = host.column();
                    card.setPadding(host.dp(12), host.dp(9), host.dp(12), host.dp(9));
                    card.setBackground(host.round(PAPER, 12));
                    if (!title.isEmpty()) card.addView(host.label(title, 13, INK, true));
                    TextView body = host.label(content, 13, MUTED, false);
                    body.setMaxLines(4);
                    card.addView(body);
                    card.addView(host.button("删除", false, () ->
                            host.call(() -> api.delete("memories/" + segment(mid)), unused -> {
                                if (holder[0] != null) holder[0].dismiss();
                                showMemoriesDialog(host, api, botId);
                            })));
                    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
                    lp.topMargin = host.dp(8);
                    box.addView(card, lp);
                }
            }

            holder[0] = new AlertDialog.Builder(host)
                    .setTitle("记忆管理（" + memories.length() + "）")
                    .setView(scroll)
                    .setNegativeButton("关闭", null)
                    .create();
            holder[0].show();
        });
    }

    static void showGroupBoardDialog(MainActivity host, OpenBotApi api, String groupId) {
        host.call(() -> api.get("groups/" + segment(groupId) + "/board"), state -> {
            JSONObject board = state.optJSONObject("board");
            ScrollView scroll = new ScrollView(host);
            LinearLayout box = host.column();
            box.setPadding(host.dp(18), host.dp(12), host.dp(18), host.dp(12));
            scroll.addView(box);

            if (board == null) {
                box.addView(host.label("暂无看板内容。", 14, MUTED, false));
            } else {
                String goal = text(board, "goal");
                if (!goal.isEmpty()) {
                    host.section(box, "本期目标");
                    box.addView(host.label(goal, 15, INK, false));
                }
                JSONArray tasks = board.optJSONArray("tasks");
                host.section(box, "任务看板（" + (tasks == null ? 0 : tasks.length()) + "）");
                if (tasks == null || tasks.length() == 0) {
                    box.addView(host.label("还没有任务卡片。", 14, MUTED, false));
                } else {
                    for (int i = 0; i < tasks.length(); i++) {
                        JSONObject t = tasks.optJSONObject(i);
                        if (t == null) continue;
                        String st = text(t, "status");
                        String stLabel = "doing".equals(st) ? "进行中" : "done".equals(st) ? "已完成" : "blocked".equals(st) ? "受阻" : "待办";
                        LinearLayout card = host.column();
                        card.setPadding(host.dp(12), host.dp(9), host.dp(12), host.dp(9));
                        card.setBackground(host.round(PAPER, 12));
                        card.addView(host.label("[" + stLabel + "] " + text(t, "title"), 14, INK, true));
                        String owner = text(t, "owner");
                        if (!owner.isEmpty()) card.addView(host.label("负责人：" + owner, 12, MUTED, false));
                        String res = text(t, "result");
                        if (!res.isEmpty()) {
                            TextView rv = host.label(res, 12, MUTED, false);
                            rv.setMaxLines(3);
                            card.addView(rv);
                        }
                        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
                        lp.bottomMargin = host.dp(6);
                        box.addView(card, lp);
                    }
                }
                String notes = text(board, "notes");
                if (!notes.isEmpty()) {
                    host.section(box, "协作备注");
                    box.addView(host.label(notes, 13, MUTED, false));
                }
            }

            new AlertDialog.Builder(host)
                    .setTitle("群看板")
                    .setView(scroll)
                    .setNegativeButton("关闭", null)
                    .show();
        });
    }

    static void showGlobalSearchDialog(MainActivity host, OpenBotApi api, ChatOpener opener) {
        LinearLayout container = host.column();
        container.setPadding(host.dp(16), host.dp(10), host.dp(16), host.dp(10));

        EditText searchInput = host.field("输入关键词（至少 2 个字）", InputType.TYPE_CLASS_TEXT);
        container.addView(searchInput);

        ScrollView scroll = new ScrollView(host);
        LinearLayout resultsBox = host.column();
        resultsBox.setPadding(0, host.dp(10), 0, host.dp(10));
        resultsBox.addView(host.label("可搜索历史话题、消息内容和成果。", 13, MUTED, false));
        scroll.addView(resultsBox);
        container.addView(scroll, new LinearLayout.LayoutParams(-1, host.dp(380)));

        AlertDialog dialog = new AlertDialog.Builder(host)
                .setTitle("全局搜索")
                .setView(container)
                .setNegativeButton("关闭", null)
                .create();

        final int[] seq = {0};
        final Runnable[] pending = {null};
        searchInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                if (pending[0] != null) host.main.removeCallbacks(pending[0]);
                String q = s.toString().trim();
                int token = ++seq[0];
                if (q.length() < 2) {
                    resultsBox.removeAllViews();
                    resultsBox.addView(host.label("请输入至少 2 个字开始搜索。", 13, MUTED, false));
                    return;
                }
                pending[0] = () -> {
                    resultsBox.removeAllViews();
                    resultsBox.addView(host.label("正在搜索…", 13, MUTED, false));
                    host.call(() -> api.get("search?q=" + segment(q)), res -> {
                        if (seq[0] != token) return;
                        resultsBox.removeAllViews();
                        int count = 0;

                        JSONArray topics = res.optJSONArray("topics");
                        if (topics != null && topics.length() > 0) {
                            host.section(resultsBox, "相关话题");
                            for (int i = 0; i < topics.length(); i++) {
                                JSONObject t = topics.optJSONObject(i);
                                if (t == null) continue;
                                count++;
                                String title = text(t, "title");
                                String convId = text(t, "id");
                                String botId = text(t, "botId");
                                resultsBox.addView(searchRow(host, title, text(t, "botName"), () -> {
                                    dialog.dismiss();
                                    opener.open(title, convId, botId);
                                }));
                            }
                        }

                        JSONArray msgs = res.optJSONArray("messages");
                        if (msgs != null && msgs.length() > 0) {
                            host.section(resultsBox, "消息内容");
                            for (int i = 0; i < msgs.length(); i++) {
                                JSONObject m = msgs.optJSONObject(i);
                                if (m == null) continue;
                                count++;
                                String title = text(m, "title");
                                String convId = text(m, "conversationId");
                                String botId = text(m, "botId");
                                resultsBox.addView(searchRow(host, title, text(m, "snippet"), () -> {
                                    dialog.dismiss();
                                    opener.open(title, convId, botId);
                                }));
                            }
                        }

                        JSONArray arts = res.optJSONArray("artifacts");
                        if (arts != null && arts.length() > 0) {
                            host.section(resultsBox, "相关成果");
                            for (int i = 0; i < arts.length(); i++) {
                                JSONObject a = arts.optJSONObject(i);
                                if (a == null) continue;
                                MediaItem item = MediaItem.fromArtifact(a);
                                if (item == null) continue;
                                count++;
                                resultsBox.addView(MediaViewer.buildDeliverableCard(host, api, item, () -> {
                                    dialog.dismiss();
                                    MediaViewer.preview(host, api, item);
                                }));
                            }
                        }

                        if (count == 0) {
                            resultsBox.addView(host.label("没有找到相关结果。", 14, MUTED, false));
                        }
                    });
                };
                host.main.postDelayed(pending[0], 260);
            }
        });

        dialog.show();
    }

    private static View searchRow(MainActivity host, String title, String subtitle, Runnable onClick) {
        LinearLayout row = host.column();
        row.setPadding(host.dp(12), host.dp(9), host.dp(12), host.dp(9));
        row.setBackground(host.round(PAPER, 12));
        row.addView(host.label(title, 15, INK, true));
        if (subtitle != null && !subtitle.isEmpty()) {
            TextView sub = host.label(subtitle, 12, MUTED, false);
            sub.setMaxLines(2);
            row.addView(sub);
        }
        row.setOnClickListener(v -> onClick.run());
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.bottomMargin = host.dp(6);
        row.setLayoutParams(lp);
        return row;
    }

    private static JSONArray safeProviders(OpenBotApi api) {
        try { return api.array("providers"); }
        catch (Exception ignored) { return new JSONArray(); }
    }

    private static final class ProviderPicker {
        final List<String> providerIds;
        final List<List<String>> modelsByProvider;
        final Spinner providerSpinner;
        final Spinner modelSpinner;

        ProviderPicker(List<String> providerIds, List<List<String>> modelsByProvider, Spinner providerSpinner, Spinner modelSpinner) {
            this.providerIds = providerIds;
            this.modelsByProvider = modelsByProvider;
            this.providerSpinner = providerSpinner;
            this.modelSpinner = modelSpinner;
        }

        String selectedProviderId() {
            int idx = providerSpinner.getSelectedItemPosition();
            return idx >= 0 && idx < providerIds.size() ? providerIds.get(idx) : "";
        }

        String selectedModelId() {
            int pIdx = providerSpinner.getSelectedItemPosition();
            if (pIdx < 0 || pIdx >= modelsByProvider.size()) return "";
            List<String> models = modelsByProvider.get(pIdx);
            int mIdx = modelSpinner.getSelectedItemPosition();
            return mIdx >= 0 && mIdx < models.size() ? models.get(mIdx) : "";
        }
    }

    private static ProviderPicker buildProviderPicker(
            MainActivity host, LinearLayout box, JSONArray providers, String initialProviderId, String initialModelId
    ) {
        List<String> ids = new ArrayList<>();
        List<String> names = new ArrayList<>();
        List<List<String>> modelsList = new ArrayList<>();
        ids.add("");
        names.add("暂不指定");
        modelsList.add(new ArrayList<>());

        for (int i = 0; i < providers.length(); i++) {
            JSONObject p = providers.optJSONObject(i);
            if (p == null) continue;
            ids.add(text(p, "id"));
            names.add(text(p, "name"));
            List<String> mods = new ArrayList<>();
            JSONArray arr = p.optJSONArray("models");
            if (arr != null) for (int j = 0; j < arr.length(); j++) {
                String m = arr.optString(j, "");
                if (!m.isEmpty()) mods.add(m);
            }
            modelsList.add(mods);
        }

        TextView label = host.label("模型服务商与模型", 13, MUTED, true);
        label.setPadding(0, host.dp(12), 0, host.dp(4));
        box.addView(label);

        Spinner providerSpinner = new Spinner(host);
        providerSpinner.setAdapter(new ArrayAdapter<>(host, android.R.layout.simple_spinner_dropdown_item, names));
        box.addView(providerSpinner);

        Spinner modelSpinner = new Spinner(host);
        box.addView(modelSpinner);

        int initialProvIdx = 0;
        if (initialProviderId != null && !initialProviderId.isEmpty()) {
            int found = ids.indexOf(initialProviderId);
            if (found >= 0) initialProvIdx = found;
        } else if (ids.size() > 1) {
            initialProvIdx = 1;
        }

        final String[] wantedModel = {initialModelId == null ? "" : initialModelId};
        providerSpinner.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(AdapterView<?> parent, View view, int pos, long id) {
                List<String> mods = pos >= 0 && pos < modelsList.size() ? modelsList.get(pos) : new ArrayList<>();
                modelSpinner.setVisibility(mods.isEmpty() ? View.GONE : View.VISIBLE);
                modelSpinner.setAdapter(new ArrayAdapter<>(host, android.R.layout.simple_spinner_dropdown_item, mods));
                if (!wantedModel[0].isEmpty()) {
                    int mIdx = mods.indexOf(wantedModel[0]);
                    if (mIdx >= 0) modelSpinner.setSelection(mIdx);
                    wantedModel[0] = "";
                }
            }
            @Override public void onNothingSelected(AdapterView<?> parent) {}
        });
        providerSpinner.setSelection(initialProvIdx);
        return new ProviderPicker(ids, modelsList, providerSpinner, modelSpinner);
    }
}
