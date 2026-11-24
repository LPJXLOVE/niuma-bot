package dev.openbot.mobile;

import android.app.AlertDialog;
import android.app.Dialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.pdf.PdfRenderer;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.text.TextUtils;
import android.util.LruCache;
import android.view.GestureDetector;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.MediaController;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;
import android.widget.VideoView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

import static dev.openbot.mobile.MainActivity.*;
import static dev.openbot.mobile.OpenBotApi.segment;

final class MediaViewer {
    private static final int MAX_THUMB_BYTES = 16 * 1024 * 1024;
    private static final int MAX_MARKDOWN_BYTES = 2 * 1024 * 1024;

    private static final LruCache<String, Bitmap> THUMB_CACHE = new LruCache<String, Bitmap>(12 * 1024) {
        @Override protected int sizeOf(String key, Bitmap value) {
            return Math.max(1, value.getByteCount() / 1024);
        }
    };

    private MediaViewer() {}

    static void loadThumbnail(MainActivity host, OpenBotApi api, MediaItem item, ImageView view, int maxDimPx) {
        String key = api.origin + "|" + item.endpointPath(false) + "|" + maxDimPx;
        view.setTag(key);
        Bitmap cached = THUMB_CACHE.get(key);
        if (cached != null && !cached.isRecycled()) {
            view.setImageBitmap(cached);
            return;
        }
        view.setImageDrawable(null);
        host.call(() -> {
            byte[] data = api.downloadBytes(item.endpointPath(false), MAX_THUMB_BYTES);
            return decodeSampled(data, maxDimPx, maxDimPx);
        }, bitmap -> {
            if (bitmap != null) {
                THUMB_CACHE.put(key, bitmap);
                if (key.equals(view.getTag())) view.setImageBitmap(bitmap);
            }
        }, ignored -> {});
    }

    static Bitmap decodeSampled(byte[] data, int reqWidth, int reqHeight) {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(data, 0, data.length, bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;
        int sample = 1;
        while ((bounds.outWidth / sample) > reqWidth * 2 || (bounds.outHeight / sample) > reqHeight * 2) {
            sample *= 2;
        }
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = sample;
        return BitmapFactory.decodeByteArray(data, 0, data.length, opts);
    }

    static Bitmap decodeSampledFile(File file, int reqWidth, int reqHeight) {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(file.getAbsolutePath(), bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;
        int sample = 1;
        while ((bounds.outWidth / sample) > reqWidth * 2 || (bounds.outHeight / sample) > reqHeight * 2) {
            sample *= 2;
        }
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = sample;
        return BitmapFactory.decodeFile(file.getAbsolutePath(), opts);
    }

    static File cacheFileFor(Context context, OpenBotApi api, MediaItem item) {
        String url = api.url(item.endpointPath(false));
        String hash = stableHash(url);
        File dir = new File(LocalFileProvider.cacheRoot(context), hash);
        String safe = sanitizeFilename(item.name);
        return new File(dir, safe);
    }

    static void preview(MainActivity host, OpenBotApi api, MediaItem item) {
        if (item.kind == MediaItem.Kind.PAGE) {
            openPageDialog(host, api, item);
            return;
        }
        File target = cacheFileFor(host, api, item);
        if (target.isFile() && target.length() > 0) {
            openDownloaded(host, item, target);
            return;
        }

        LinearLayout box = host.column();
        box.setPadding(host.dp(20), host.dp(18), host.dp(20), host.dp(14));
        TextView progressLabel = host.label("正在加载 " + item.name + "…", 15, INK, false);
        box.addView(progressLabel);
        AlertDialog loading = new AlertDialog.Builder(host)
                .setTitle("加载交付物")
                .setView(box)
                .setCancelable(true)
                .setNegativeButton("取消", null)
                .create();
        final boolean[] cancelled = {false};
        loading.setOnCancelListener(unused -> cancelled[0] = true);
        loading.setOnDismissListener(unused -> cancelled[0] = true);
        loading.show();

        host.call(() -> {
            api.downloadToFile(item.endpointPath(false), target, (loaded, total) -> {
                host.main.post(() -> {
                    if (cancelled[0] || !loading.isShowing()) return;
                    if (total > 0) {
                        int pct = (int) Math.min(100, (loaded * 100L) / total);
                        progressLabel.setText("正在加载 " + item.name + " (" + pct + "%)…");
                    } else {
                        progressLabel.setText("正在加载 " + item.name + " (" + MediaItem.formatSize(loaded) + ")…");
                    }
                });
            });
            return target;
        }, file -> {
            boolean wasCancelled = cancelled[0];
            cancelled[0] = true;
            if (loading.isShowing()) loading.dismiss();
            if (!wasCancelled) openDownloaded(host, item, file);
        }, error -> {
            cancelled[0] = true;
            if (loading.isShowing()) loading.dismiss();
            host.handle(error);
        });
    }

    private static void openDownloaded(MainActivity host, MediaItem item, File file) {
        switch (item.kind) {
            case IMAGE:
                openImageDialog(host, item, file);
                break;
            case VIDEO:
                openVideoDialog(host, item, file);
                break;
            case AUDIO:
                openAudioDialog(host, item, file);
                break;
            case PDF:
                openPdfDialog(host, item, file);
                break;
            case MARKDOWN:
                openMarkdownDialog(host, item, file);
                break;
            default:
                openFileActionsDialog(host, item, file);
                break;
        }
    }

    private static Dialog fullScreenDialog(MainActivity host, int backgroundColor) {
        Dialog dialog = new Dialog(host, android.R.style.Theme_Black_NoTitleBar);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        if (dialog.getWindow() != null) {
            dialog.getWindow().setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
            dialog.getWindow().getDecorView().setBackgroundColor(backgroundColor);
        }
        return dialog;
    }

    private static LinearLayout dialogHeader(
            MainActivity host, String title, boolean dark, Runnable onSave, Runnable onShare, Runnable onClose
    ) {
        LinearLayout bar = host.row();
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(dark ? 0xff111622 : WHITE);
        bar.setPadding(host.dp(12), host.dp(10), host.dp(12), host.dp(10));

        TextView heading = host.label(title, 16, dark ? WHITE : INK, true);
        heading.setMaxLines(1);
        heading.setEllipsize(TextUtils.TruncateAt.END);
        bar.addView(heading, new LinearLayout.LayoutParams(0, -2, 1));

        if (onSave != null) {
            Button save = headerButton(host, "保存", dark, onSave);
            bar.addView(save);
        }
        if (onShare != null) {
            Button share = headerButton(host, "分享", dark, onShare);
            bar.addView(share);
        }
        Button close = headerButton(host, "关闭", dark, onClose);
        bar.addView(close);
        return bar;
    }

    private static Button headerButton(MainActivity host, String title, boolean dark, Runnable action) {
        Button btn = new Button(host);
        btn.setAllCaps(false);
        btn.setText(title);
        btn.setTextSize(13);
        btn.setTextColor(dark ? WHITE : BLUE);
        btn.setBackgroundColor(Color.TRANSPARENT);
        btn.setMinimumWidth(0);
        btn.setMinWidth(0);
        btn.setPadding(host.dp(10), host.dp(6), host.dp(10), host.dp(6));
        btn.setOnClickListener(v -> action.run());
        return btn;
    }

    private static void openImageDialog(MainActivity host, MediaItem item, File file) {
        Bitmap bitmap = decodeSampledFile(file, 2048, 2048);
        if (bitmap == null) {
            openFileActionsDialog(host, item, file);
            return;
        }
        Dialog dialog = fullScreenDialog(host, Color.BLACK);
        LinearLayout layout = host.column();
        layout.setBackgroundColor(Color.BLACK);
        layout.addView(dialogHeader(
                host, item.name, true,
                () -> host.saveFile(file, item.name, item.mimeType()),
                () -> shareFile(host, file, item.mimeType()),
                dialog::dismiss
        ));
        ZoomImageView imageView = new ZoomImageView(host);
        imageView.setImageBitmap(bitmap);
        layout.addView(imageView, new LinearLayout.LayoutParams(-1, 0, 1));
        dialog.setContentView(layout);
        dialog.show();
    }

    private static void openVideoDialog(MainActivity host, MediaItem item, File file) {
        Dialog dialog = fullScreenDialog(host, Color.BLACK);
        LinearLayout layout = host.column();
        layout.setBackgroundColor(Color.BLACK);
        layout.addView(dialogHeader(
                host, item.name, true,
                () -> host.saveFile(file, item.name, item.mimeType()),
                () -> shareFile(host, file, item.mimeType()),
                dialog::dismiss
        ));

        FrameLayout stage = new FrameLayout(host);
        stage.setBackgroundColor(Color.BLACK);
        VideoView videoView = new VideoView(host);
        FrameLayout.LayoutParams vp = new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER);
        stage.addView(videoView, vp);
        layout.addView(stage, new LinearLayout.LayoutParams(-1, 0, 1));

        MediaController controller = new MediaController(host);
        controller.setAnchorView(stage);
        videoView.setMediaController(controller);
        videoView.setVideoPath(file.getAbsolutePath());
        videoView.setOnPreparedListener(mp -> videoView.start());
        videoView.setOnErrorListener((mp, what, extra) -> {
            Toast.makeText(host, "内置播放器无法播放该视频，可尝试用其他应用打开。", Toast.LENGTH_LONG).show();
            openWithExternalApp(host, file, item.mimeType());
            dialog.dismiss();
            return true;
        });
        dialog.setOnDismissListener(unused -> videoView.stopPlayback());
        dialog.setContentView(layout);
        dialog.show();
    }

    private static void openAudioDialog(MainActivity host, MediaItem item, File file) {
        MediaPlayer player = new MediaPlayer();
        try {
            player.setDataSource(file.getAbsolutePath());
            player.prepare();
        } catch (IOException error) {
            player.release();
            openFileActionsDialog(host, item, file);
            return;
        }

        LinearLayout box = host.column();
        box.setPadding(host.dp(20), host.dp(16), host.dp(20), host.dp(12));
        box.addView(host.label(item.subtitle(), 13, MUTED, false));

        SeekBar seekBar = new SeekBar(host);
        int duration = Math.max(1, player.getDuration());
        seekBar.setMax(duration);
        LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(-1, -2);
        sp.topMargin = host.dp(14);
        box.addView(seekBar, sp);

        TextView timeLabel = host.label("0:00 / " + formatMs(duration), 13, MUTED, false);
        timeLabel.setPadding(0, host.dp(4), 0, host.dp(12));
        box.addView(timeLabel);

        final boolean[] tracking = {false};
        final boolean[] disposed = {false};
        Button toggle = host.button("播放", true, () -> {});
        box.addView(toggle);

        Runnable tick = new Runnable() {
            @Override public void run() {
                if (disposed[0]) return;
                if (player.isPlaying()) {
                    if (!tracking[0]) seekBar.setProgress(player.getCurrentPosition());
                    timeLabel.setText(formatMs(player.getCurrentPosition()) + " / " + formatMs(duration));
                    host.main.postDelayed(this, 250);
                } else {
                    toggle.setText("播放");
                }
            }
        };

        toggle.setOnClickListener(v -> {
            if (player.isPlaying()) {
                player.pause();
                toggle.setText("播放");
            } else {
                player.start();
                toggle.setText("暂停");
                host.main.post(tick);
            }
        });
        player.setOnCompletionListener(mp -> {
            toggle.setText("播放");
            seekBar.setProgress(duration);
            timeLabel.setText(formatMs(duration) + " / " + formatMs(duration));
        });
        seekBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                if (fromUser) timeLabel.setText(formatMs(progress) + " / " + formatMs(duration));
            }
            @Override public void onStartTrackingTouch(SeekBar bar) { tracking[0] = true; }
            @Override public void onStopTrackingTouch(SeekBar bar) {
                tracking[0] = false;
                player.seekTo(bar.getProgress());
            }
        });

        AlertDialog dialog = new AlertDialog.Builder(host)
                .setTitle(item.name)
                .setView(box)
                .setPositiveButton("保存", (d, w) -> host.saveFile(file, item.name, item.mimeType()))
                .setNeutralButton("分享", (d, w) -> shareFile(host, file, item.mimeType()))
                .setNegativeButton("关闭", null)
                .create();
        dialog.setOnDismissListener(unused -> {
            disposed[0] = true;
            host.main.removeCallbacks(tick);
            try { if (player.isPlaying()) player.stop(); } catch (Exception ignored) {}
            player.release();
        });
        dialog.show();
    }

    private static void openPdfDialog(MainActivity host, MediaItem item, File file) {
        ParcelFileDescriptor pfd;
        PdfRenderer renderer;
        try {
            pfd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
            renderer = new PdfRenderer(pfd);
        } catch (Exception error) {
            openFileActionsDialog(host, item, file);
            return;
        }

        Dialog dialog = fullScreenDialog(host, PAPER);
        LinearLayout layout = host.column();
        layout.setBackgroundColor(PAPER);
        layout.addView(dialogHeader(
                host, item.name, false,
                () -> host.saveFile(file, item.name, "application/pdf"),
                () -> shareFile(host, file, "application/pdf"),
                dialog::dismiss
        ));

        ScrollView scroll = new ScrollView(host);
        LinearLayout pages = host.column();
        pages.setPadding(host.dp(12), host.dp(12), host.dp(12), host.dp(24));
        scroll.addView(pages);
        layout.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));

        int total = renderer.getPageCount();
        int limit = Math.min(total, 30);
        int targetWidth = Math.max(host.getResources().getDisplayMetrics().widthPixels - host.dp(24), 720);
        List<Bitmap> rendered = new ArrayList<>();

        for (int i = 0; i < limit; i++) {
            PdfRenderer.Page page = renderer.openPage(i);
            int width = Math.min(targetWidth, 1600);
            int height = Math.max(1, Math.round(width * ((float) page.getHeight() / Math.max(1, page.getWidth()))));
            Bitmap bmp = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
            bmp.eraseColor(Color.WHITE);
            page.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
            page.close();
            rendered.add(bmp);

            ImageView iv = new ImageView(host);
            iv.setAdjustViewBounds(true);
            iv.setScaleType(ImageView.ScaleType.FIT_CENTER);
            iv.setImageBitmap(bmp);
            iv.setBackgroundColor(WHITE);
            LinearLayout.LayoutParams ip = new LinearLayout.LayoutParams(-1, -2);
            ip.bottomMargin = host.dp(6);
            pages.addView(iv, ip);

            TextView caption = host.label("第 " + (i + 1) + " / " + total + " 页", 12, MUTED, false);
            caption.setGravity(Gravity.CENTER_HORIZONTAL);
            caption.setPadding(0, 0, 0, host.dp(14));
            pages.addView(caption);
        }
        if (total > limit) {
            pages.addView(host.label("仅预览前 " + limit + " 页（共 " + total + " 页），可点击外部应用查看全部。", 13, MUTED, false));
            pages.addView(host.button("用其他应用打开完整 PDF", false, () -> openWithExternalApp(host, file, "application/pdf")));
        }

        dialog.setOnDismissListener(unused -> {
            try { renderer.close(); } catch (Exception ignored) {}
            try { pfd.close(); } catch (Exception ignored) {}
            for (Bitmap bmp : rendered) {
                if (!bmp.isRecycled()) bmp.recycle();
            }
        });
        dialog.setContentView(layout);
        dialog.show();
    }

    private static void openMarkdownDialog(MainActivity host, MediaItem item, File file) {
        String content;
        try {
            content = readUtf8Limited(file, MAX_MARKDOWN_BYTES);
        } catch (IOException error) {
            openFileActionsDialog(host, item, file);
            return;
        }
        Dialog dialog = fullScreenDialog(host, WHITE);
        LinearLayout layout = host.column();
        layout.setBackgroundColor(WHITE);
        layout.addView(dialogHeader(
                host, item.name, false,
                () -> host.saveFile(file, item.name, item.mimeType()),
                () -> shareFile(host, file, item.mimeType()),
                dialog::dismiss
        ));

        ScrollView scroll = new ScrollView(host);
        LinearLayout body = host.column();
        body.setPadding(host.dp(16), host.dp(12), host.dp(16), host.dp(24));
        Button copy = host.button("复制全文", false, () -> {
            ClipboardManager cm = host.getSystemService(ClipboardManager.class);
            if (cm != null) {
                cm.setPrimaryClip(ClipData.newPlainText(item.name, content));
                Toast.makeText(host, "已复制到剪贴板", Toast.LENGTH_SHORT).show();
            }
        });
        body.addView(copy);
        TextView textView = host.label(content, 15, INK, false);
        textView.setTextIsSelectable(true);
        textView.setLineSpacing(0, 1.35f);
        textView.setPadding(0, host.dp(12), 0, 0);
        body.addView(textView);
        scroll.addView(body);
        layout.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        dialog.setContentView(layout);
        dialog.show();
    }

    private static void openFileActionsDialog(MainActivity host, MediaItem item, File file) {
        LinearLayout box = host.column();
        box.setPadding(host.dp(20), host.dp(14), host.dp(20), host.dp(10));
        box.addView(host.label(item.name, 16, INK, true));
        String meta = item.kindLabel();
        String size = MediaItem.formatSize(file.length());
        if (!size.isEmpty()) meta += " · " + size;
        box.addView(host.label(meta, 13, MUTED, false));
        if (!item.summary.isEmpty()) {
            TextView note = host.label(item.summary, 14, INK, false);
            note.setPadding(0, host.dp(8), 0, 0);
            box.addView(note);
        }

        new AlertDialog.Builder(host)
                .setTitle("文件交付物")
                .setView(box)
                .setPositiveButton("用其他应用打开", (d, w) -> openWithExternalApp(host, file, item.mimeType()))
                .setNeutralButton("保存到手机", (d, w) -> host.saveFile(file, item.name, item.mimeType()))
                .setNegativeButton("分享", (d, w) -> shareFile(host, file, item.mimeType()))
                .show();
    }

    private static void openPageDialog(MainActivity host, OpenBotApi api, MediaItem item) {
        String target = api.url(item.endpointPath(false));
        Dialog dialog = fullScreenDialog(host, WHITE);
        LinearLayout layout = host.column();
        layout.setBackgroundColor(WHITE);
        layout.addView(dialogHeader(host, item.name, false, null, null, dialog::dismiss));

        WebView webView = new WebView(host);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        webView.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!"https".equalsIgnoreCase(uri.getScheme())) return true;
                return false;
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    Toast.makeText(host, "页面载入失败：" + error.getDescription(), Toast.LENGTH_SHORT).show();
                }
            }
        });
        layout.addView(webView, new LinearLayout.LayoutParams(-1, 0, 1));
        dialog.setOnDismissListener(unused -> {
            layout.removeView(webView);
            webView.stopLoading();
            webView.destroy();
        });
        dialog.setContentView(layout);
        dialog.show();

        host.call(api::cookieHeader, header -> {
            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            if (header != null && !header.isEmpty()) {
                for (String part : header.split(";")) {
                    String trimmed = part.trim();
                    if (!trimmed.isEmpty()) cm.setCookie(api.origin, trimmed + "; Path=/; Secure");
                }
                cm.flush();
            }
            webView.loadUrl(target);
        });
    }

    static void showConversationArtifacts(MainActivity host, OpenBotApi api, String conversationId) {
        Dialog dialog = fullScreenDialog(host, PAPER);
        LinearLayout layout = host.column();
        layout.setBackgroundColor(PAPER);
        layout.addView(dialogHeader(host, "对话交付物", false, null, null, dialog::dismiss));

        LinearLayout filters = host.row();
        filters.setPadding(host.dp(14), host.dp(8), host.dp(14), host.dp(4));
        ScrollView scroll = new ScrollView(host);
        LinearLayout list = host.column();
        list.setPadding(host.dp(14), host.dp(8), host.dp(14), host.dp(20));
        scroll.addView(list);
        layout.addView(filters);
        layout.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        list.addView(host.label("正在载入交付物…", 15, MUTED, false));

        final List<MediaItem> allItems = new ArrayList<>();
        final String[] currentFilter = {"全部"};

        Runnable render = new Runnable() {
            @Override public void run() {
                filters.removeAllViews();
                for (String tab : new String[] {"全部", "媒体", "文件", "页面"}) {
                    Button b = host.button(tab, tab.equals(currentFilter[0]), () -> {
                        currentFilter[0] = tab;
                        this.run();
                    });
                    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dpValue(host, 40), 1);
                    lp.rightMargin = host.dp(4);
                    filters.addView(b, lp);
                }
                list.removeAllViews();
                int shown = 0;
                for (MediaItem item : allItems) {
                    if (!matchesFilter(item, currentFilter[0])) continue;
                    shown++;
                    list.addView(buildDeliverableCard(host, api, item, () -> preview(host, api, item)));
                }
                if (shown == 0) {
                    list.addView(host.label("暂无交付物。", 15, MUTED, false));
                }
            }
        };

        dialog.setContentView(layout);
        dialog.show();

        host.call(() -> api.array("conversations/" + segment(conversationId) + "/artifacts"), array -> {
            allItems.clear();
            for (int i = 0; i < array.length(); i++) {
                JSONObject obj = array.optJSONObject(i);
                if (obj == null) continue;
                MediaItem parsed = MediaItem.fromArtifact(obj);
                if (parsed != null) allItems.add(parsed);
            }
            render.run();
        }, error -> {
            list.removeAllViews();
            list.addView(host.label("加载失败：" + error.getMessage(), 14, RED, false));
            host.handle(error);
        });
    }

    static LinearLayout buildDeliverableCard(MainActivity host, OpenBotApi api, MediaItem item, Runnable onClick) {
        LinearLayout card = host.row();
        card.setGravity(Gravity.CENTER_VERTICAL);
        card.setPadding(host.dp(10), host.dp(9), host.dp(12), host.dp(9));
        card.setBackground(host.round(WHITE, 14));
        card.setClickable(true);
        card.setFocusable(true);
        card.setOnClickListener(v -> onClick.run());

        if (item.kind == MediaItem.Kind.IMAGE) {
            ImageView thumb = new ImageView(host);
            thumb.setScaleType(ImageView.ScaleType.CENTER_CROP);
            thumb.setBackground(host.round(PALE_BLUE, 10));
            thumb.setClipToOutline(true);
            card.addView(thumb, new LinearLayout.LayoutParams(host.dp(44), host.dp(44)));
            loadThumbnail(host, api, item, thumb, host.dp(88));
        } else {
            TextView icon = host.label(item.iconGlyph(), 13, BLUE, true);
            icon.setGravity(Gravity.CENTER);
            icon.setBackground(host.round(PALE_BLUE, 10));
            card.addView(icon, new LinearLayout.LayoutParams(host.dp(42), host.dp(42)));
        }

        LinearLayout info = host.column();
        info.setPadding(host.dp(10), 0, host.dp(6), 0);
        TextView title = host.label(item.name, 14, INK, true);
        title.setMaxLines(1);
        title.setEllipsize(TextUtils.TruncateAt.END);
        info.addView(title);
        TextView sub = host.label(item.subtitle(), 12, MUTED, false);
        sub.setMaxLines(1);
        sub.setEllipsize(TextUtils.TruncateAt.END);
        info.addView(sub);
        card.addView(info, new LinearLayout.LayoutParams(0, -2, 1));

        card.addView(host.label(item.kind == MediaItem.Kind.VIDEO || item.kind == MediaItem.Kind.AUDIO ? "▶" : "›", 15, MUTED, true));

        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.bottomMargin = host.dp(6);
        card.setLayoutParams(lp);
        return card;
    }

    private static boolean matchesFilter(MediaItem item, String filter) {
        switch (filter) {
            case "媒体":
                return item.kind == MediaItem.Kind.IMAGE || item.kind == MediaItem.Kind.VIDEO || item.kind == MediaItem.Kind.AUDIO;
            case "文件":
                return item.kind == MediaItem.Kind.PDF || item.kind == MediaItem.Kind.MARKDOWN || item.kind == MediaItem.Kind.FILE;
            case "页面":
                return item.kind == MediaItem.Kind.PAGE;
            default:
                return true;
        }
    }

    private static int dpValue(MainActivity host, int value) {
        return host.dp(value);
    }

    static void shareFile(MainActivity host, File file, String mimeType) {
        try {
            Uri uri = LocalFileProvider.uriFor(host, file);
            Intent intent = new Intent(Intent.ACTION_SEND);
            intent.setType(mimeType == null || mimeType.isEmpty() ? "*/*" : mimeType);
            intent.putExtra(Intent.EXTRA_STREAM, uri);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            host.startActivity(Intent.createChooser(intent, "分享文件"));
        } catch (Exception error) {
            Toast.makeText(host, "无法分享该文件：" + error.getMessage(), Toast.LENGTH_SHORT).show();
        }
    }

    static void openWithExternalApp(MainActivity host, File file, String mimeType) {
        try {
            Uri uri = LocalFileProvider.uriFor(host, file);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, mimeType == null || mimeType.isEmpty() ? "*/*" : mimeType);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            host.startActivity(Intent.createChooser(intent, "选择打开方式"));
        } catch (Exception error) {
            Toast.makeText(host, "没有找到可打开此文件的应用，可先保存到手机。", Toast.LENGTH_SHORT).show();
        }
    }

    private static String readUtf8Limited(File file, int maxBytes) throws IOException {
        try (FileInputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int count;
            int total = 0;
            boolean truncated = false;
            while ((count = in.read(buf)) != -1) {
                if (total + count > maxBytes) {
                    out.write(buf, 0, maxBytes - total);
                    truncated = true;
                    break;
                }
                out.write(buf, 0, count);
                total += count;
            }
            String text = new String(out.toByteArray(), StandardCharsets.UTF_8);
            return truncated ? text + "\n\n…（内容较长已截断，请保存后查看完整文件）" : text;
        }
    }

    private static String formatMs(int ms) {
        int sec = Math.max(0, ms / 1000);
        return String.format(Locale.ROOT, "%d:%02d", sec / 60, sec % 60);
    }

    private static String stableHash(String input) {
        long hash = 0xcbf29ce484222325L;
        for (byte b : input.getBytes(StandardCharsets.UTF_8)) {
            hash ^= (b & 0xffL);
            hash *= 0x100000001b3L;
        }
        return Long.toHexString(hash);
    }

    private static String sanitizeFilename(String name) {
        if (name == null) return "file";
        String clean = name.replace('/', '_').replace('\\', '_').replace('\0', '_').trim();
        if (clean.isEmpty()) return "file";
        return clean.length() > 160 ? clean.substring(0, 160) : clean;
    }

    private static final class ZoomImageView extends ImageView {
        private final Matrix drawMatrix = new Matrix();
        private final ScaleGestureDetector scaleDetector;
        private final GestureDetector tapDetector;
        private float scale = 1f;
        private float baseScale = 1f;
        private float lastX;
        private float lastY;
        private boolean dragging;

        ZoomImageView(Context context) {
            super(context);
            setScaleType(ScaleType.MATRIX);
            scaleDetector = new ScaleGestureDetector(context, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
                @Override public boolean onScale(ScaleGestureDetector detector) {
                    float factor = detector.getScaleFactor();
                    float next = Math.max(1f, Math.min(4f, scale * factor));
                    float applied = next / scale;
                    scale = next;
                    drawMatrix.postScale(applied, applied, detector.getFocusX(), detector.getFocusY());
                    setImageMatrix(drawMatrix);
                    return true;
                }
            });
            tapDetector = new GestureDetector(context, new GestureDetector.SimpleOnGestureListener() {
                @Override public boolean onDoubleTap(MotionEvent e) {
                    if (scale > 1.1f) {
                        fitCenter();
                    } else {
                        scale = 2.4f;
                        drawMatrix.postScale(2.4f, 2.4f, e.getX(), e.getY());
                        setImageMatrix(drawMatrix);
                    }
                    return true;
                }
            });
        }

        @Override protected void onSizeChanged(int w, int h, int oldw, int oldh) {
            super.onSizeChanged(w, h, oldw, oldh);
            fitCenter();
        }

        @Override public void setImageBitmap(Bitmap bm) {
            super.setImageBitmap(bm);
            post(this::fitCenter);
        }

        private void fitCenter() {
            if (getDrawable() == null || getWidth() == 0 || getHeight() == 0) return;
            float dw = getDrawable().getIntrinsicWidth();
            float dh = getDrawable().getIntrinsicHeight();
            if (dw <= 0 || dh <= 0) return;
            baseScale = Math.min(getWidth() / dw, getHeight() / dh);
            scale = 1f;
            float dx = (getWidth() - dw * baseScale) * 0.5f;
            float dy = (getHeight() - dh * baseScale) * 0.5f;
            drawMatrix.reset();
            drawMatrix.postScale(baseScale, baseScale);
            drawMatrix.postTranslate(dx, dy);
            setImageMatrix(drawMatrix);
        }

        @Override public boolean onTouchEvent(MotionEvent event) {
            scaleDetector.onTouchEvent(event);
            tapDetector.onTouchEvent(event);
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    lastX = event.getX();
                    lastY = event.getY();
                    dragging = true;
                    break;
                case MotionEvent.ACTION_MOVE:
                    if (dragging && !scaleDetector.isInProgress() && scale > 1.02f) {
                        drawMatrix.postTranslate(event.getX() - lastX, event.getY() - lastY);
                        setImageMatrix(drawMatrix);
                        lastX = event.getX();
                        lastY = event.getY();
                    }
                    break;
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    dragging = false;
                    break;
            }
            return true;
        }
    }
}
