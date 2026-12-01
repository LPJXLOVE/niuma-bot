package dev.openbot.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

import static dev.openbot.mobile.OpenBotApi.object;
import static dev.openbot.mobile.OpenBotApi.segment;
import static dev.openbot.mobile.OpenBotApi.text;

public final class MainActivity extends Activity {
    private static final String DEFAULT_SERVER = "https://openbot.mylover.space";
    private static final int REQUEST_PICK_FILES = 1001;
    private static final int REQUEST_SAVE_FILE = 1002;
    private static final int REQUEST_SPEECH = 1003;
    private static final int REQUEST_CAMERA = 1004;
    static int PAPER = 0xfff6f6f7;
    static int WHITE = 0xffffffff;
    static int INK = 0xff17171a;
    static int MUTED = 0xff8a8a90;
    static int BLUE = 0xff12a594;
    static int PALE_BLUE = 0xffe3f6f3;
    static int RED = 0xffdc2626;
    static int WARN_BG = 0xfffff6e8;
    static int WARN_INK = 0xffb45309;
    static int OK_INK = 0xff12a594;
    static int CODE_BG = 0xfff4f4f5;
    private Uri pendingCameraUri;

    private final Deque<Runnable> back = new ArrayDeque<>();
    private final ExecutorService requests = Executors.newFixedThreadPool(3);
    final ExecutorService streams = Executors.newCachedThreadPool();
    final Handler main = new Handler(Looper.getMainLooper());
    private SessionVault vault;
    private LinearLayout root;
    private LinearLayout workspace;
    private TextView problem;
    private Button accessAction;
    private TextView pageHeading;
    private Button topAction;
    private File pendingSaveSource;
    private EditText address;
    private LinearLayout loginForm;
    private EditText email;
    private EditText password;
    private WebView accessView;
    private AlertDialog accessDialog;
    private String server;
    private JSONObject auth;
    OpenBotApi api;
    ChatPage chat;
    private int screen;
    private boolean connecting;
    boolean foreground;
    private String currentHomeTab;
    private Runnable homeRefreshAction;
    private java.util.concurrent.Future<?> teamStreamFuture;
    private final java.util.concurrent.atomic.AtomicReference<java.net.HttpURLConnection> teamStreamConn = new java.util.concurrent.atomic.AtomicReference<>();
    private final Runnable reconnectTeamStream = this::startTeamStream;
    private final Runnable debouncedHomeRefresh = () -> {
        if (foreground && hasWindowFocus() && chat == null && homeRefreshAction != null) {
            homeRefreshAction.run();
        }
    };
    private int teamStreamFailures;

    private void applyThemeColors() {
        boolean dark = (getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        if (dark) {
            PAPER = 0xff161618;
            WHITE = 0xff1f1f22;
            INK = 0xffededef;
            MUTED = 0xff8d8d94;
            BLUE = 0xff2ec4b0;
            PALE_BLUE = 0xff143a35;
            RED = 0xfff87171;
            WARN_BG = 0xff2f2414;
            WARN_INK = 0xfff0a443;
            OK_INK = 0xff2ec4b0;
            CODE_BG = 0xff232327;
        } else {
            PAPER = 0xfff6f6f7;
            WHITE = 0xffffffff;
            INK = 0xff17171a;
            MUTED = 0xff8a8a90;
            BLUE = 0xff12a594;
            PALE_BLUE = 0xffe3f6f3;
            RED = 0xffdc2626;
            WARN_BG = 0xfffff6e8;
            WARN_INK = 0xffb45309;
            OK_INK = 0xff12a594;
            CODE_BG = 0xfff4f4f5;
        }
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        applyThemeColors();
        vault = new SessionVault(this);
        server = getPreferences(MODE_PRIVATE).getString("server", DEFAULT_SERVER);
        boolean dark = (getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            WindowInsetsController bars = getWindow().getInsetsController();
            if (bars != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                bars.setSystemBarsAppearance(dark ? 0 : mask, mask);
            }
        } else {
            getWindow().setStatusBarColor(PAPER);
            getWindow().setNavigationBarColor(PAPER);
        }
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::navigateBack);
        }
        showSignIn(true);
    }

    @Override protected void onStart() {
        super.onStart();
        foreground = true;
        if (chat != null) chat.resume();
        startTeamStream();
    }

    @Override protected void onStop() {
        foreground = false;
        if (chat != null) chat.pause();
        stopTeamStream();
        super.onStop();
    }

    @Override protected void onDestroy() {
        screen++;
        if (chat != null) chat.pause();
        stopTeamStream();
        if (accessDialog != null) accessDialog.dismiss();
        requests.shutdownNow();
        streams.shutdownNow();
        super.onDestroy();
    }

    private void startTeamStream() {
        if (!foreground || api == null || auth == null || auth.optJSONObject("user") == null || teamStreamFuture != null) return;
        main.removeCallbacks(reconnectTeamStream);
        OpenBotApi client = api;
        teamStreamFuture = streams.submit(() -> {
            Exception failure = null;
            try {
                client.teamEvents(teamStreamConn::set, event -> main.post(() -> {
                    teamStreamFailures = 0;
                    if (chat == null && homeRefreshAction != null) {
                        main.removeCallbacks(debouncedHomeRefresh);
                        main.postDelayed(debouncedHomeRefresh, 1200);
                    }
                }));
            } catch (Exception error) {
                failure = error;
            } finally {
                teamStreamConn.set(null);
                Exception result = failure;
                main.post(() -> {
                    teamStreamFuture = null;
                    if (!foreground || api != client) return;
                    if (result instanceof OpenBotApi.Failure) {
                        OpenBotApi.Failure issue = (OpenBotApi.Failure) result;
                        if (issue.access || issue.expired) return;
                    }
                    main.postDelayed(reconnectTeamStream, 1_500L << Math.min(teamStreamFailures++, 4));
                });
            }
        });
    }

    private void stopTeamStream() {
        main.removeCallbacks(reconnectTeamStream);
        main.removeCallbacks(debouncedHomeRefresh);
        java.util.concurrent.Future<?> f = teamStreamFuture;
        teamStreamFuture = null;
        if (f != null) f.cancel(true);
        java.net.HttpURLConnection conn = teamStreamConn.getAndSet(null);
        if (conn != null) streams.submit(conn::disconnect);
    }

    @SuppressWarnings("deprecation")
    @Override public void onBackPressed() {
        if (!back.isEmpty()) navigateBack();
        else super.onBackPressed();
    }

    void navigateBack() {
        if (!back.isEmpty()) back.pop().run();
        else finishAfterTransition();
    }

    private void page(String title) {
        if (chat != null) chat.pause();
        chat = null;
        homeRefreshAction = null;
        main.removeCallbacks(debouncedHomeRefresh);
        screen++;
        root = column();
        root.setBackgroundColor(PAPER);
        if (Build.VERSION.SDK_INT >= 30) {
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets bars = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, ime.bottom));
                return insets;
            });
        }
        setContentView(root);
        if (title != null) {
            LinearLayout top = row();
            top.setGravity(Gravity.CENTER_VERTICAL);
            top.setPadding(dp(16), dp(5), dp(16), dp(5));
            if (!back.isEmpty()) {
                Button up = button("‹", false, this::navigateBack);
                up.setContentDescription("返回");
                top.addView(up, new LinearLayout.LayoutParams(dp(48), dp(48)));
            }
            TextView heading = label(title, 23, INK, true);
            heading.setMaxLines(1);
            heading.setEllipsize(android.text.TextUtils.TruncateAt.END);
            pageHeading = heading;
            top.addView(heading, new LinearLayout.LayoutParams(0, -2, 1));
            topAction = button("", false, () -> {});
            topAction.setVisibility(View.GONE);
            top.addView(topAction);
            root.addView(top);
        } else {
            pageHeading = null;
            topAction = null;
        }
        problem = label("", 14, RED, false);
        problem.setPadding(dp(18), dp(5), dp(18), dp(5));
        problem.setVisibility(View.GONE);
        root.addView(problem);
        accessAction = button("验证 Cloudflare Access", false, this::showAccess);
        accessAction.setVisibility(View.GONE);
        root.addView(accessAction);
    }

    private void showSignIn(boolean connectNow) {
        back.clear();
        page(null);
        LinearLayout content = scrollContent(root);
        TextView heading = label("Niuma Bot", 38, INK, true);
        heading.setPadding(0, dp(30), 0, dp(8));
        content.addView(heading);
        content.addView(label("连接你的 Niuma Bot 服务器", 16, MUTED, false));
        section(content, "服务器");
        address = field("服务器 HTTPS 地址", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        address.setText(server);
        content.addView(address);
        content.addView(button("连接服务器", false, () -> connect(address.getText().toString())));
        loginForm = column();
        content.addView(loginForm);
        if (connectNow) connect(server);
    }

    private void connect(String value) {
        if (connecting) return;
        final String origin;
        try { origin = OpenBotApi.normalize(value); }
        catch (IllegalArgumentException error) { showProblem(error.getMessage()); return; }
        server = origin;
        address.setText(origin);
        api = new OpenBotApi(origin, vault.forOrigin(origin));
        auth = null;
        loginForm.removeAllViews();
        accessAction.setVisibility(View.GONE);
        refreshAuth();
    }

    private void refreshAuth() {
        final OpenBotApi client = api;
        connecting = true;
        showProblem("正在连接…");
        call(() -> client.get("auth/state"), result -> {
            connecting = false;
            problem.setVisibility(View.GONE);
            accessAction.setVisibility(View.GONE);
            auth = result;
            getPreferences(MODE_PRIVATE).edit().putString("server", client.origin).apply();
            if (result.optJSONObject("user") != null) home("对话");
            else renderLogin(result.optBoolean("needsSetup"));
        }, error -> {
            connecting = false;
            handle(error);
        });
    }

    private void renderLogin(boolean needsSetup) {
        loginForm.removeAllViews();
        section(loginForm, "Niuma Bot 账号");
        if (needsSetup) {
            loginForm.addView(label("请先在网页版初始化 Niuma Bot。", 15, MUTED, false));
            return;
        }
        email = field("邮箱", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        password = field("密码", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        email.setAutofillHints(View.AUTOFILL_HINT_USERNAME);
        password.setAutofillHints(View.AUTOFILL_HINT_PASSWORD);
        loginForm.addView(email);
        loginForm.addView(password);
        loginForm.addView(button("登录", true, this::login));
    }

    private void login() {
        if (connecting) return;
        String username = email.getText().toString().trim();
        String secret = password.getText().toString();
        if (username.isEmpty() || secret.isEmpty()) {
            showProblem("请输入邮箱和密码。");
            return;
        }
        OpenBotApi client = api;
        connecting = true;
        call(() -> {
            client.post("auth/login", object("email", username, "password", secret));
            return client.get("auth/state");
        }, result -> {
            connecting = false;
            if (result.optJSONObject("user") == null) {
                showProblem("服务器没有建立登录会话。");
                return;
            }
            password.setText("");
            auth = result;
            hideKeyboard();
            home("对话");
        }, error -> {
            connecting = false;
            handle(error);
        });
    }

    private void showAccess() {
        if (api == null || accessDialog != null) return;
        OpenBotApi client = api;
        String target = client.url("auth/state");
        WebView browser = new WebView(this);
        accessView = browser;
        browser.getSettings().setJavaScriptEnabled(true);
        browser.getSettings().setDomStorageEnabled(true);
        browser.getSettings().setAllowFileAccess(false);
        browser.getSettings().setAllowContentAccess(false);
        browser.getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        android.net.Uri endpoint = android.net.Uri.parse(target);
        final boolean[] completed = {false};
        browser.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !"https".equalsIgnoreCase(request.getUrl().getScheme());
            }

            @Override public void onPageFinished(WebView view, String url) {
                android.net.Uri uri = android.net.Uri.parse(url);
                if (completed[0] || accessView != view || !"https".equalsIgnoreCase(uri.getScheme())
                        || !endpoint.getAuthority().equalsIgnoreCase(uri.getAuthority())
                        || !endpoint.getPath().equals(uri.getPath())) return;
                String header = CookieManager.getInstance().getCookie(target);
                String cookie = OpenBotApi.cookie(header, OpenBotApi.ACCESS_COOKIE);
                completed[0] = true;
                if (accessDialog != null) accessDialog.dismiss();
                call(() -> {
                    if (cookie != null) client.cookies.save(OpenBotApi.ACCESS_COOKIE, cookie);
                    return client.get("auth/state");
                }, result -> {
                    auth = result;
                    getPreferences(MODE_PRIVATE).edit().putString("server", client.origin).apply();
                    problem.setVisibility(View.GONE);
                    accessAction.setVisibility(View.GONE);
                    if (result.optJSONObject("user") == null) {
                        if (chat != null || loginForm == null) showSignIn(false);
                        renderLogin(result.optBoolean("needsSetup"));
                    } else if (chat != null) chat.resume();
                    else home("对话");
                });
            }

            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame() && accessView == view) {
                    showProblem("Access 页面无法载入：" + error.getDescription());
                }
            }
        });
        FrameLayout holder = new FrameLayout(this);
        holder.addView(browser, new FrameLayout.LayoutParams(-1, -1));
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("Cloudflare Access")
                .setView(holder).setNegativeButton("关闭", null).create();
        accessDialog = dialog;
        dialog.setOnDismissListener(unused -> {
            accessDialog = null;
            accessView = null;
            holder.removeView(browser);
            browser.stopLoading();
            browser.destroy();
        });
        dialog.show();
        if (dialog.getWindow() != null) dialog.getWindow().setLayout(-1, (int) (getResources().getDisplayMetrics().heightPixels * 0.84));
        browser.loadUrl(target);
    }

    private int inboxBadgeCount = 0;
    private TextView inboxBadgeView;

    private void updateInboxBadge() {
        if (inboxBadgeView == null) return;
        if (inboxBadgeCount > 0) {
            inboxBadgeView.setText(inboxBadgeCount > 99 ? "99+" : String.valueOf(inboxBadgeCount));
            inboxBadgeView.setVisibility(View.VISIBLE);
        } else {
            inboxBadgeView.setVisibility(View.GONE);
        }
    }

    private void home(String tab) {
        currentHomeTab = tab;
        back.clear();
        page(tab);
        loginForm = null;
        startTeamStream();
        workspace = column();
        root.addView(workspace, new LinearLayout.LayoutParams(-1, 0, 1));
        View divider = new View(this);
        divider.setBackgroundColor(CODE_BG);
        root.addView(divider, new LinearLayout.LayoutParams(-1, dp(1)));
        LinearLayout tabs = row();
        tabs.setBackgroundColor(WHITE);
        tabs.setPadding(dp(6), dp(6), dp(6), dp(8));
        inboxBadgeView = null;
        String[][] items = {
                {"对话", "💬"},
                {"待办", "🔔"},
                {"成果", "📁"},
                {"设置", "⚙️"}
        };
        for (String[] pair : items) {
            String item = pair[0];
            String icon = pair[1];
            boolean active = item.equals(tab);
            LinearLayout tabItem = column();
            tabItem.setGravity(Gravity.CENTER);
            tabItem.setPadding(dp(4), dp(6), dp(4), dp(6));
            if (active) tabItem.setBackground(round(PALE_BLUE, 12));
            tabItem.setClickable(true);
            tabItem.setFocusable(true);
            tabItem.setOnClickListener(v -> home(item));
            LinearLayout iconRow = row();
            iconRow.setGravity(Gravity.CENTER);
            TextView iconView = label(icon, 16, active ? BLUE : MUTED, false);
            iconRow.addView(iconView);
            if ("待办".equals(item)) {
                TextView badge = label("", 10, WHITE, true);
                badge.setBackground(round(RED, 9));
                badge.setPadding(dp(5), dp(1), dp(5), dp(1));
                LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(-2, -2);
                bp.leftMargin = dp(3);
                badge.setVisibility(View.GONE);
                iconRow.addView(badge, bp);
                inboxBadgeView = badge;
            }
            tabItem.addView(iconRow);
            TextView titleView = label(item, 12, active ? BLUE : MUTED, active);
            titleView.setPadding(0, dp(2), 0, 0);
            tabItem.addView(titleView);
            tabs.addView(tabItem, new LinearLayout.LayoutParams(0, -2, 1));
        }
        updateInboxBadge();
        root.addView(tabs);
        switch (tab) {
            case "待办":
            case "通知":
                notices();
                break;
            case "成果":
                results();
                break;
            case "设置": settings(); break;
            default: bots();
        }
    }

    private void bots() {
        OpenBotApi client = api;
        final LinearLayout content = scrollContent(workspace);
        content.addView(label("正在载入对话…", 15, MUTED, false));
        Runnable reload = () -> call(() -> new JSONArray[] {client.array("bots/overview"), client.array("groups")}, result -> {
            content.removeAllViews();
            setTopAction("更多", () -> showWorkspaceMenu(result[0]));
            section(content, "Bot");
            for (int i = 0; i < result[0].length(); i++) {
                JSONObject bot = result[0].optJSONObject(i);
                if (bot == null) continue;
                String botId = text(bot, "id");
                String avatar = text(bot, "avatar");
                String name = text(bot, "name");
                String status = bot.optBoolean("waiting") ? "待确认" : bot.optBoolean("busy") ? "运行中" : "";
                LinearLayout rowCard = botCard(content, botId, avatar, name, text(bot, "preview"), status, () -> {
                    back.push(() -> home("对话"));
                    openBotDirect(bot);
                });
                rowCard.setOnLongClickListener(v -> {
                    back.push(() -> home("对话"));
                    history(bot);
                    return true;
                });
            }
            if (result[0].length() == 0) content.addView(label("还没有 Bot。", 15, MUTED, false));
            if (result[1].length() == 0) return;
            section(content, "群聊");
            for (int i = 0; i < result[1].length(); i++) {
                JSONObject group = result[1].optJSONObject(i);
                if (group == null) continue;
                card(content, "群", text(group, "title"), text(group, "preview"),
                        group.optBoolean("busy") ? "运行中" : "", () -> {
                            back.push(() -> home("对话"));
                            showChat(text(group, "title"), text(group, "id"), null);
                        });
            }
        }, error -> retry(content, error, () -> home("对话")));
        homeRefreshAction = reload;
        reload.run();
    }

    private void showWorkspaceMenu(JSONArray botsList) {
        List<String> opts = new ArrayList<>();
        opts.add("全局搜索");
        opts.add("新建 Bot");
        if (botsList.length() >= 2) opts.add("新建群聊");
        String[] choices = opts.toArray(new String[0]);
        new AlertDialog.Builder(this)
                .setTitle("操作")
                .setItems(choices, (d, which) -> {
                    String picked = choices[which];
                    if ("全局搜索".equals(picked)) {
                        BotManager.showGlobalSearchDialog(this, api, (title, convId, botId) -> {
                            back.push(() -> home("对话"));
                            showChat(title, convId, botId);
                        });
                    } else if ("新建 Bot".equals(picked)) {
                        BotManager.showCreateBotMenu(this, api, () -> home("对话"));
                    } else if ("新建群聊".equals(picked)) {
                        showCreateGroupDialog(botsList);
                    }
                })
                .show();
    }

    private void history(JSONObject bot) {
        page(text(bot, "name"));
        LinearLayout content = scrollContent(root);
        String botId = text(bot, "id");
        String name = text(bot, "name");
        setTopAction("设置", () -> BotManager.showBotSettingsDialog(
                this,
                api,
                botId,
                newName -> {
                    try { bot.put("name", newName); } catch (Exception ignored) {}
                    setPageTitle(newName);
                },
                () -> home("对话")
        ));
        String recent = text(bot, "lastConversationId");
        if (!recent.isEmpty()) {
            content.addView(button("继续最近对话", true, () -> openBotChat(bot, name, recent)));
        }
        content.addView(button("新对话", recent.isEmpty(), () -> openBotChat(bot, name, null)));
        section(content, "历史对话");
        OpenBotApi client = api;
        call(() -> client.array("conversations?botId=" + segment(botId)), list -> {
            for (int i = 0; i < list.length(); i++) {
                JSONObject item = list.optJSONObject(i);
                if (item == null) continue;
                String convId = text(item, "id");
                String convTitle = text(item, "title");
                LinearLayout rowCard = card(content, "•", convTitle, "", item.optBoolean("active") ? "运行中" : "",
                        () -> openBotChat(bot, convTitle, convId));
                rowCard.setOnLongClickListener(v -> {
                    manageConversation(bot, convId, convTitle);
                    return true;
                });
            }
            if (list.length() == 0) content.addView(label("还没有历史对话。", 15, MUTED, false));
        }, error -> retry(content, error, () -> history(bot)));
    }

    private void manageConversation(JSONObject bot, String convId, String currentTitle) {
        String[] options = {"重命名对话", "删除对话"};
        new AlertDialog.Builder(this)
                .setTitle(currentTitle)
                .setItems(options, (dialog, which) -> {
                    if (which == 0) {
                        EditText input = field("对话标题", InputType.TYPE_CLASS_TEXT);
                        input.setText(currentTitle);
                        LinearLayout box = column();
                        box.setPadding(dp(18), dp(12), dp(18), dp(6));
                        box.addView(input);
                        new AlertDialog.Builder(this)
                                .setTitle("重命名对话")
                                .setView(box)
                                .setPositiveButton("保存", (d, w) -> {
                                    String next = input.getText().toString().trim();
                                    if (next.isEmpty()) return;
                                    OpenBotApi client = api;
                                    call(() -> client.patch("conversations/" + segment(convId), object("title", next)),
                                            unused -> history(bot));
                                })
                                .setNegativeButton("取消", null)
                                .show();
                    } else if (which == 1) {
                        new AlertDialog.Builder(this)
                                .setTitle("删除对话")
                                .setMessage("确定删除「" + currentTitle + "」？删除后无法恢复。")
                                .setPositiveButton("删除", (d, w) -> {
                                    OpenBotApi client = api;
                                    call(() -> client.delete("conversations/" + segment(convId)), unused -> history(bot));
                                })
                                .setNegativeButton("取消", null)
                                .show();
                    }
                })
                .show();
    }

    private void openBotDirect(JSONObject bot) {
        String name = text(bot, "name");
        String recent = text(bot, "lastConversationId");
        String botId = text(bot, "id");
        showChat(name, recent.isEmpty() ? null : recent, recent.isEmpty() ? botId : null);
        if (chat != null) {
            chat.setHistoryAction(() -> {
                back.push(() -> openBotDirect(bot));
                history(bot);
            });
        }
    }

    private void openBotChat(JSONObject bot, String title, String id) {
        back.push(() -> history(bot));
        showChat(title, id, id == null ? text(bot, "id") : null);
        if (chat != null) {
            chat.setHistoryAction(() -> {
                back.push(() -> openBotChat(bot, title, id));
                history(bot);
            });
        }
    }

    private void showChat(String title, String id, String botId) {
        page(title);
        chat = new ChatPage(this, api, root, id, botId);
        chat.resume();
    }

    private void notices() {
        LinearLayout content = scrollContent(workspace);
        content.addView(label("正在载入待办与通知…", 15, MUTED, false));
        OpenBotApi client = api;
        call(() -> new Object[] {client.get("inbox"), client.array("notifications")}, bundle -> {
            content.removeAllViews();
            JSONObject inbox = (JSONObject) bundle[0];
            JSONArray list = (JSONArray) bundle[1];

            JSONArray approvals = inbox.optJSONArray("approvals");
            JSONArray forms = inbox.optJSONArray("forms");
            JSONArray reviews = inbox.optJSONArray("reviews");
            int totalShown = 0;

            if (approvals != null && approvals.length() > 0) {
                section(content, "待审批（" + approvals.length() + "）");
                for (int i = 0; i < approvals.length(); i++) {
                    JSONObject item = approvals.optJSONObject(i);
                    if (item == null) continue;
                    totalShown++;
                    String approvalId = text(item, "id");
                    String convId = text(item, "conversationId");
                    String botName = text(item, "botName");
                    String convTitle = text(item, "conversationTitle");
                    String sub = botName.isEmpty() ? convTitle : convTitle.isEmpty() ? botName : botName + " · " + convTitle;
                    LinearLayout cardView = InteractiveCards.buildApprovalCard(this, item, sub, decision ->
                            call(() -> client.post("approvals/" + segment(approvalId), object("decision", decision)),
                                    unused -> home("待办")));
                    if (!convId.isEmpty()) {
                        cardView.addView(button("进入对话查看上下文", false, () -> {
                            back.push(() -> home("待办"));
                            showChat(convTitle.isEmpty() ? botName : convTitle, convId, null);
                        }));
                    }
                    content.addView(cardView);
                }
            }

            if (forms != null && forms.length() > 0) {
                section(content, "待填写问卷（" + forms.length() + "）");
                for (int i = 0; i < forms.length(); i++) {
                    JSONObject form = forms.optJSONObject(i);
                    if (form == null) continue;
                    totalShown++;
                    String convId = text(form, "conversationId");
                    String title = text(form, "title");
                    String botName = text(form, "botName");
                    String desc = text(form, "description");
                    String preview = botName.isEmpty() ? desc : desc.isEmpty() ? botName : botName + " · " + desc;
                    card(content, "问", title, preview, "去填写", () -> {
                        if (!convId.isEmpty()) {
                            back.push(() -> home("待办"));
                            showChat(text(form, "conversationTitle").isEmpty() ? title : text(form, "conversationTitle"), convId, null);
                        }
                    });
                }
            }

            if (reviews != null && reviews.length() > 0) {
                section(content, "待审阅交付（" + reviews.length() + "）");
                for (int i = 0; i < reviews.length(); i++) {
                    JSONObject review = reviews.optJSONObject(i);
                    if (review == null) continue;
                    totalShown++;
                    String convId = text(review, "conversationId");
                    String convTitle = text(review, "conversationTitle");
                    String title = text(review, "title");
                    Runnable openChat = convId.isEmpty() ? null : () -> {
                        back.push(() -> home("待办"));
                        showChat(convTitle.isEmpty() ? title : convTitle, convId, null);
                    };
                    content.addView(InteractiveCards.buildReviewCard(this, client, review, openChat, () -> home("待办")));
                }
            }

            JSONArray unreadIds = new JSONArray();
            for (int i = 0; i < list.length(); i++) {
                JSONObject item = list.optJSONObject(i);
                if (item != null && !item.optBoolean("read")) unreadIds.put(text(item, "id"));
            }
            inboxBadgeCount = (approvals == null ? 0 : approvals.length())
                    + (forms == null ? 0 : forms.length())
                    + (reviews == null ? 0 : reviews.length())
                    + unreadIds.length();
            updateInboxBadge();
            if (list.length() > 0) {
                section(content, "通知");
                if (unreadIds.length() > 0) {
                    setTopAction("全部已读", () ->
                            call(() -> client.post("notifications/read", object("ids", unreadIds)), unused -> home("待办")));
                } else {
                    setTopAction(null, null);
                }
                for (int i = 0; i < list.length(); i++) {
                    JSONObject item = list.optJSONObject(i);
                    if (item == null) continue;
                    totalShown++;
                    card(content, "○", text(item, "title"), text(item, "body"), item.optBoolean("read") ? "" : "未读", () -> {
                        String conversationId = text(item, "conversationId");
                        if (!item.optBoolean("read")) {
                            JSONObject body = object("ids", new JSONArray().put(text(item, "id")));
                            call(() -> client.post("notifications/read", body), unused -> {
                                if (conversationId.isEmpty()) home("待办");
                            });
                        }
                        if (!conversationId.isEmpty()) {
                            back.push(() -> home("待办"));
                            showChat(text(item, "title"), conversationId, null);
                        }
                    });
                }
            } else {
                setTopAction(null, null);
            }

            if (totalShown == 0) content.addView(label("暂无待办与通知。", 15, MUTED, false));
        }, error -> retry(content, error, () -> home("待办")));
    }

    private void showCreateGroupDialog(JSONArray botsList) {
        ScrollView scroll = new ScrollView(this);
        LinearLayout box = column();
        box.setPadding(dp(18), dp(12), dp(18), dp(8));
        scroll.addView(box);

        EditText titleInput = field("群聊名称（例如：内容选题小组）", InputType.TYPE_CLASS_TEXT);
        box.addView(titleInput);
        TextView hint = label("选择成员（2–6 个 Bot）：", 13, MUTED, true);
        hint.setPadding(0, dp(12), 0, dp(6));
        box.addView(hint);

        List<String> selectedIds = new ArrayList<>();
        for (int i = 0; i < botsList.length(); i++) {
            JSONObject bot = botsList.optJSONObject(i);
            if (bot == null) continue;
            String bid = text(bot, "id");
            String name = text(bot, "name");
            android.widget.CheckBox cb = new android.widget.CheckBox(this);
            cb.setText(name);
            cb.setTextColor(INK);
            cb.setOnCheckedChangeListener((buttonView, checked) -> {
                if (checked) {
                    if (selectedIds.size() >= 6) {
                        buttonView.setChecked(false);
                        Toast.makeText(this, "群聊最多选择 6 个 Bot", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    if (!selectedIds.contains(bid)) selectedIds.add(bid);
                } else {
                    selectedIds.remove(bid);
                }
            });
            box.addView(cb);
        }

        new AlertDialog.Builder(this)
                .setTitle("新建群聊")
                .setView(scroll)
                .setPositiveButton("创建", (d, w) -> {
                    String title = titleInput.getText().toString().trim();
                    if (title.isEmpty() || selectedIds.size() < 2) {
                        showProblem("请输入群聊名称并至少选择 2 个 Bot。");
                        return;
                    }
                    JSONArray botIds = new JSONArray();
                    for (String bid : selectedIds) botIds.put(bid);
                    OpenBotApi client = api;
                    call(() -> client.post("groups", object("title", title, "botIds", botIds)), unused -> home("对话"));
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void results() {
        setTopAction("刷新", () -> home("成果"));
        LinearLayout content = scrollContent(workspace);
        EditText search = field("搜索成果或 Bot", InputType.TYPE_CLASS_TEXT);
        content.addView(search);

        LinearLayout filterRow = row();
        filterRow.setPadding(0, dp(8), 0, dp(8));
        content.addView(filterRow);

        LinearLayout listBox = column();
        listBox.addView(label("正在载入成果…", 15, MUTED, false));
        content.addView(listBox);

        final List<JSONObject> rawArtifacts = new ArrayList<>();
        final String[] currentFilter = {"全部"};

        Runnable render = new Runnable() {
            @Override public void run() {
                filterRow.removeAllViews();
                for (String tab : new String[] {"全部", "媒体", "文件", "页面"}) {
                    Button b = button(tab, tab.equals(currentFilter[0]), () -> {
                        currentFilter[0] = tab;
                        this.run();
                    });
                    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(40), 1);
                    lp.rightMargin = dp(4);
                    filterRow.addView(b, lp);
                }
                listBox.removeAllViews();
                String q = search.getText().toString().trim().toLowerCase(java.util.Locale.ROOT);
                int shown = 0;
                for (JSONObject art : rawArtifacts) {
                    MediaItem item = MediaItem.fromArtifact(art);
                    if (item == null) continue;
                    boolean ok;
                    switch (currentFilter[0]) {
                        case "媒体":
                            ok = item.kind == MediaItem.Kind.IMAGE || item.kind == MediaItem.Kind.VIDEO || item.kind == MediaItem.Kind.AUDIO;
                            break;
                        case "文件":
                            ok = item.kind == MediaItem.Kind.PDF || item.kind == MediaItem.Kind.MARKDOWN || item.kind == MediaItem.Kind.FILE;
                            break;
                        case "页面":
                            ok = item.kind == MediaItem.Kind.PAGE;
                            break;
                        default:
                            ok = true;
                    }
                    if (!ok) continue;
                    JSONObject botObj = art.optJSONObject("bot");
                    String botName = botObj == null ? "" : text(botObj, "name");
                    if (!q.isEmpty()
                            && !item.name.toLowerCase(java.util.Locale.ROOT).contains(q)
                            && !botName.toLowerCase(java.util.Locale.ROOT).contains(q)
                            && !text(art, "path").toLowerCase(java.util.Locale.ROOT).contains(q)) {
                        continue;
                    }
                    shown++;
                    LinearLayout cardView = MediaViewer.buildDeliverableCard(MainActivity.this, api, item, () -> MediaViewer.preview(MainActivity.this, api, item));
                    String convId = text(art, "conversationId");
                    if (!convId.isEmpty()) {
                        cardView.setOnLongClickListener(v -> {
                            new AlertDialog.Builder(MainActivity.this)
                                    .setTitle(item.name)
                                    .setItems(new String[] {"预览", "查看来源对话"}, (d, which) -> {
                                        if (which == 0) MediaViewer.preview(MainActivity.this, api, item);
                                        else {
                                            back.push(() -> home("成果"));
                                            showChat(botName.isEmpty() ? item.name : botName, convId, null);
                                        }
                                    })
                                    .show();
                            return true;
                        });
                    }
                    listBox.addView(cardView);
                }
                if (shown == 0) listBox.addView(label("暂无匹配的成果。", 15, MUTED, false));
            }
        };

        search.addTextChangedListener(new android.text.TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(android.text.Editable s) { render.run(); }
        });

        OpenBotApi client = api;
        call(() -> client.array("artifacts?limit=150"), array -> {
            rawArtifacts.clear();
            for (int i = 0; i < array.length(); i++) {
                JSONObject obj = array.optJSONObject(i);
                if (obj != null) rawArtifacts.add(obj);
            }
            render.run();
        }, error -> retry(listBox, error, () -> home("成果")));
    }

    private void settings() {
        LinearLayout content = scrollContent(workspace);
        JSONObject user = auth.optJSONObject("user");
        section(content, "账号");
        content.addView(label(user == null ? "" : text(user, "email"), 17, INK, true));
        JSONArray teams = auth.optJSONArray("teams");
        JSONObject team = auth.optJSONObject("team");
        if (team != null) content.addView(label(text(team, "name"), 15, MUTED, false));
        if (teams != null && teams.length() > 1) {
            content.addView(button("切换团队", false, () -> chooseTeam(teams)));
        }
        section(content, "连接");
        content.addView(label(api.origin, 15, INK, false));
        content.addView(button("切换服务器", false, () -> showSignIn(false)));
        content.addView(button("退出登录", false, () -> {
            OpenBotApi client = api;
            call(() -> {
                client.post("auth/logout", object());
                client.cookies.save(OpenBotApi.SESSION_COOKIE, null);
                return client.get("auth/state");
            }, result -> {
                auth = result;
                showSignIn(false);
                renderLogin(result.optBoolean("needsSetup"));
            });
        }));
    }

    private void chooseTeam(JSONArray teams) {
        String[] choices = new String[teams.length()];
        for (int i = 0; i < choices.length; i++) choices[i] = text(teams.optJSONObject(i), "name");
        new AlertDialog.Builder(this).setTitle("切换团队").setItems(choices, (dialog, position) -> {
            String id = text(teams.optJSONObject(position), "id");
            OpenBotApi client = api;
            call(() -> {
                client.post("teams/switch", object("teamId", id));
                return client.get("auth/state");
            }, state -> {
                auth = state;
                home("对话");
            });
        }).show();
    }

    void setPageTitle(String title) {
        if (pageHeading != null && title != null && !title.isEmpty()) {
            pageHeading.setText(title);
        }
    }

    void setTopAction(String title, Runnable action) {
        if (topAction == null) return;
        if (title == null || title.isEmpty() || action == null) {
            topAction.setVisibility(View.GONE);
            return;
        }
        topAction.setText(title);
        topAction.setOnClickListener(v -> action.run());
        topAction.setVisibility(View.VISIBLE);
    }

    void pickAttachments(boolean mediaOnly) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        intent.setType("*/*");
        if (mediaOnly) {
            intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[] {"image/*", "video/*"});
        }
        try {
            startActivityForResult(intent, REQUEST_PICK_FILES);
        } catch (Exception error) {
            showProblem("无法打开文件选择器：" + error.getMessage());
        }
    }

    void saveFile(File source, String name, String mimeType) {
        if (source == null || !source.isFile()) {
            Toast.makeText(this, "文件尚未准备好。", Toast.LENGTH_SHORT).show();
            return;
        }
        pendingSaveSource = source;
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(mimeType == null || mimeType.isEmpty() ? "application/octet-stream" : mimeType);
        intent.putExtra(Intent.EXTRA_TITLE, name);
        try {
            startActivityForResult(intent, REQUEST_SAVE_FILE);
        } catch (Exception error) {
            pendingSaveSource = null;
            Toast.makeText(this, "无法打开保存窗口：" + error.getMessage(), Toast.LENGTH_SHORT).show();
        }
    }

    void capturePhoto() {
        try {
            File dir = new File(LocalFileProvider.cacheRoot(this), "camera");
            if (!dir.exists()) dir.mkdirs();
            File photo = new File(dir, "camera-" + System.currentTimeMillis() + ".jpg");
            if (!photo.exists()) photo.createNewFile();
            Uri uri = LocalFileProvider.uriFor(this, photo);
            pendingCameraUri = uri;
            Intent intent = new Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE);
            intent.putExtra(android.provider.MediaStore.EXTRA_OUTPUT, uri);
            intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(intent, REQUEST_CAMERA);
        } catch (Exception error) {
            pendingCameraUri = null;
            showProblem("无法打开相机：" + error.getMessage());
        }
    }

    void startVoiceInput() {
        Intent intent = new Intent(android.speech.RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                android.speech.RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(android.speech.RecognizerIntent.EXTRA_PROMPT, "请说出要发给 Bot 的内容");
        try {
            startActivityForResult(intent, REQUEST_SPEECH);
        } catch (Exception error) {
            showProblem("当前设备不支持系统语音输入。");
        }
    }

    @SuppressWarnings("deprecation")
    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (resultCode != RESULT_OK) {
            if (requestCode == REQUEST_SAVE_FILE) pendingSaveSource = null;
            if (requestCode == REQUEST_CAMERA) pendingCameraUri = null;
            return;
        }
        if (requestCode == REQUEST_CAMERA) {
            Uri captured = pendingCameraUri;
            pendingCameraUri = null;
            if (chat != null && captured != null) {
                List<Uri> uris = new ArrayList<>();
                uris.add(captured);
                chat.onFilesPicked(uris);
            }
            return;
        }
        if (data == null) {
            if (requestCode == REQUEST_SAVE_FILE) pendingSaveSource = null;
            return;
        }
        if (requestCode == REQUEST_SPEECH) {
            ArrayList<String> matches = data.getStringArrayListExtra(android.speech.RecognizerIntent.EXTRA_RESULTS);
            if (chat != null && matches != null && !matches.isEmpty()) {
                chat.appendDraft(matches.get(0));
            }
        } else if (requestCode == REQUEST_PICK_FILES) {
            List<Uri> uris = new ArrayList<>();
            ClipData clip = data.getClipData();
            if (clip != null) {
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri uri = clip.getItemAt(i).getUri();
                    if (uri != null) uris.add(uri);
                }
            } else if (data.getData() != null) {
                uris.add(data.getData());
            }
            if (chat != null && !uris.isEmpty()) chat.onFilesPicked(uris);
        } else if (requestCode == REQUEST_SAVE_FILE) {
            File source = pendingSaveSource;
            pendingSaveSource = null;
            Uri destination = data.getData();
            if (source == null || destination == null) return;
            requests.submit(() -> {
                try (InputStream in = new FileInputStream(source);
                     OutputStream out = getContentResolver().openOutputStream(destination)) {
                    if (out == null) throw new java.io.IOException("无法写入目标文件。");
                    byte[] buf = new byte[16 * 1024];
                    int count;
                    while ((count = in.read(buf)) != -1) out.write(buf, 0, count);
                    out.flush();
                    main.post(() -> Toast.makeText(this, "文件已保存", Toast.LENGTH_SHORT).show());
                } catch (Exception error) {
                    main.post(() -> Toast.makeText(this, "保存失败：" + error.getMessage(), Toast.LENGTH_LONG).show());
                }
            });
        }
    }

    <T> void call(Callable<T> operation, Consumer<T> success) { call(operation, success, this::handle); }

    <T> void call(Callable<T> operation, Consumer<T> success, Consumer<Exception> failure) {
        int revision = screen;
        requests.submit(() -> {
            try {
                T result = operation.call();
                main.post(() -> { if (revision == screen) success.accept(result); });
            } catch (Exception error) {
                main.post(() -> { if (revision == screen) failure.accept(error); });
            }
        });
    }

    void handle(Exception error) {
        if (error instanceof OpenBotApi.Failure) {
            OpenBotApi.Failure failure = (OpenBotApi.Failure) error;
            if (failure.access) accessAction.setVisibility(View.VISIBLE);
            if (failure.expired && api != null) {
                OpenBotApi client = api;
                showSignIn(false);
                call(() -> {
                    client.cookies.save(OpenBotApi.SESSION_COOKIE, null);
                    return client.get("auth/state");
                }, result -> {
                    auth = result;
                    renderLogin(result.optBoolean("needsSetup"));
                });
            }
        }
        showProblem(error instanceof java.net.SocketTimeoutException
                ? "服务器连接超时。"
                : error.getMessage() == null ? "连接失败，请重试。" : error.getMessage());
    }

    void showProblem(String message) {
        problem.setText(message);
        problem.setVisibility(message.isEmpty() ? View.GONE : View.VISIBLE);
    }

    private void retry(LinearLayout content, Exception error, Runnable action) {
        content.removeAllViews();
        handle(error);
        content.addView(button("重试", false, action));
    }

    void hideKeyboard() {
        View focus = getCurrentFocus();
        if (focus != null) {
            android.view.inputmethod.InputMethodManager manager = getSystemService(android.view.inputmethod.InputMethodManager.class);
            manager.hideSoftInputFromWindow(focus.getWindowToken(), 0);
        }
    }

    LinearLayout scrollContent(LinearLayout parent) {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        LinearLayout content = column();
        content.setPadding(dp(18), dp(12), dp(18), dp(18));
        scroll.addView(content);
        parent.addView(scroll, new LinearLayout.LayoutParams(-1, -1));
        return content;
    }

    LinearLayout column() {
        LinearLayout view = new LinearLayout(this);
        view.setOrientation(LinearLayout.VERTICAL);
        return view;
    }

    LinearLayout row() { return new LinearLayout(this); }
    int dp(int value) { return Math.round(getResources().getDisplayMetrics().density * value); }

    TextView label(String text, int size, int color, boolean bold) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setTextColor(color);
        if (bold) view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return view;
    }

    Button button(String title, boolean primary, Runnable action) {
        Button view = new Button(this);
        view.setAllCaps(false);
        view.setText(title);
        view.setTextColor(primary ? WHITE : BLUE);
        view.setBackgroundTintList(ColorStateList.valueOf(primary ? BLUE : PALE_BLUE));
        view.setOnClickListener(v -> action.run());
        return view;
    }

    EditText field(String hint, int type) {
        EditText view = new EditText(this);
        view.setTextColor(INK);
        view.setHintTextColor(MUTED);
        view.setTextSize(16);
        view.setHint(hint);
        view.setContentDescription(hint);
        view.setInputType(type);
        view.setPadding(dp(12), dp(10), dp(12), dp(10));
        view.setBackground(round(WHITE, 14));
        view.setMinHeight(dp(48));
        return view;
    }

    GradientDrawable round(int color, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(radius));
        return shape;
    }

    void section(LinearLayout content, String title) {
        TextView view = label(title, 14, MUTED, true);
        view.setPadding(0, dp(19), 0, dp(8));
        content.addView(view);
    }

    private LinearLayout botCard(LinearLayout parent, String botId, String avatar, String name, String preview, String status, Runnable action) {
        LinearLayout card = row();
        card.setGravity(Gravity.CENTER_VERTICAL);
        card.setPadding(dp(12), dp(13), dp(12), dp(13));
        card.setBackground(round(WHITE, 16));
        card.setClickable(true);
        card.setFocusable(true);
        android.util.TypedValue selectable = new android.util.TypedValue();
        if (getTheme().resolveAttribute(android.R.attr.selectableItemBackground, selectable, true)) {
            card.setForeground(getDrawable(selectable.resourceId));
        }
        card.setOnClickListener(view -> action.run());
        View emblem = NiumaAvatarView.create(this, botId, avatar, dp(40));
        card.addView(emblem, new LinearLayout.LayoutParams(dp(40), dp(40)));
        LinearLayout text = column();
        text.setPadding(dp(12), 0, dp(8), 0);
        text.addView(label(name, 17, INK, true));
        if (!preview.isEmpty()) {
            TextView line = label(preview, 14, MUTED, false);
            line.setMaxLines(2);
            line.setEllipsize(android.text.TextUtils.TruncateAt.END);
            text.addView(line);
        }
        card.addView(text, new LinearLayout.LayoutParams(0, -2, 1));
        if (!status.isEmpty()) card.addView(statusPill(status));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.bottomMargin = dp(7);
        parent.addView(card, params);
        return card;
    }

    private TextView statusPill(String status) {
        boolean isWarn = "待确认".equals(status) || "未读".equals(status);
        boolean isActive = "运行中".equals(status) || "去填写".equals(status);
        int fg = isWarn ? WARN_INK : isActive ? BLUE : MUTED;
        int bg = isWarn ? WARN_BG : isActive ? PALE_BLUE : CODE_BG;
        TextView pill = label(status, 11, fg, true);
        pill.setBackground(round(bg, 10));
        pill.setPadding(dp(8), dp(3), dp(8), dp(3));
        return pill;
    }

    private LinearLayout card(LinearLayout parent, String icon, String name, String preview, String status, Runnable action) {
        LinearLayout card = row();
        card.setGravity(Gravity.CENTER_VERTICAL);
        card.setPadding(dp(12), dp(13), dp(12), dp(13));
        card.setBackground(round(WHITE, 16));
        card.setClickable(true);
        card.setFocusable(true);
        android.util.TypedValue selectable = new android.util.TypedValue();
        if (getTheme().resolveAttribute(android.R.attr.selectableItemBackground, selectable, true)) {
            card.setForeground(getDrawable(selectable.resourceId));
        }
        card.setOnClickListener(view -> action.run());
        TextView emblem = label(icon, 17, BLUE, true);
        emblem.setGravity(Gravity.CENTER);
        emblem.setBackground(round(PALE_BLUE, 12));
        emblem.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        card.addView(emblem, new LinearLayout.LayoutParams(dp(38), dp(38)));
        LinearLayout text = column();
        text.setPadding(dp(12), 0, dp(8), 0);
        text.addView(label(name, 17, INK, true));
        if (!preview.isEmpty()) {
            TextView line = label(preview, 14, MUTED, false);
            line.setMaxLines(2);
            line.setEllipsize(android.text.TextUtils.TruncateAt.END);
            text.addView(line);
        }
        card.addView(text, new LinearLayout.LayoutParams(0, -2, 1));
        if (!status.isEmpty()) card.addView(statusPill(status));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.bottomMargin = dp(7);
        parent.addView(card, params);
        return card;
    }
}
