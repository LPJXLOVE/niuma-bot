package dev.openbot.mobile;

import android.graphics.Typeface;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.style.BackgroundColorSpan;
import android.text.style.ForegroundColorSpan;
import android.text.style.LeadingMarginSpan;
import android.text.style.QuoteSpan;
import android.text.style.RelativeSizeSpan;
import android.text.style.StyleSpan;
import android.text.style.TypefaceSpan;
import android.text.style.URLSpan;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class MarkdownRenderer {
    private static final Pattern INLINE = Pattern.compile(
            "`([^`\\n]+)`|\\*\\*([^*\\n]+)\\*\\*|\\*([^*\\n]+)\\*|\\[([^\\]\\n]+)\\]\\((https?://[^)\\s]+)\\)"
    );

    private MarkdownRenderer() {}

    static CharSequence render(String source) {
        if (source == null || source.isEmpty()) return "";
        SpannableStringBuilder out = new SpannableStringBuilder();
        String[] lines = source.split("\n", -1);
        boolean inCode = false;
        int codeStart = 0;

        for (int i = 0; i < lines.length; i++) {
            String line = lines[i];
            if (line.trim().startsWith("```")) {
                if (!inCode) {
                    inCode = true;
                    codeStart = out.length();
                } else {
                    inCode = false;
                    int end = out.length();
                    if (end > codeStart) {
                        out.setSpan(new TypefaceSpan("monospace"), codeStart, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                        out.setSpan(new BackgroundColorSpan(MainActivity.CODE_BG), codeStart, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                        out.setSpan(new RelativeSizeSpan(0.9f), codeStart, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    }
                }
                continue;
            }
            if (i > 0 && out.length() > 0) out.append('\n');

            if (inCode) {
                out.append(line);
                continue;
            }

            int lineStart = out.length();
            String trimmed = line.trim();
            if ("---".equals(trimmed) || "***".equals(trimmed) || "___".equals(trimmed)) {
                out.append("──────────");
                out.setSpan(new ForegroundColorSpan(MainActivity.MUTED), lineStart, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            } else if (trimmed.startsWith("### ")) {
                appendInline(out, trimmed.substring(4));
                applyHeading(out, lineStart, out.length(), 1.05f);
            } else if (trimmed.startsWith("## ")) {
                appendInline(out, trimmed.substring(3));
                applyHeading(out, lineStart, out.length(), 1.12f);
            } else if (trimmed.startsWith("# ")) {
                appendInline(out, trimmed.substring(2));
                applyHeading(out, lineStart, out.length(), 1.20f);
            } else if (trimmed.startsWith("> ")) {
                appendInline(out, trimmed.substring(2));
                int end = out.length();
                if (end > lineStart) {
                    out.setSpan(new QuoteSpan(MainActivity.BLUE), lineStart, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    out.setSpan(new ForegroundColorSpan(MainActivity.MUTED), lineStart, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    out.setSpan(new RelativeSizeSpan(0.95f), lineStart, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                }
            } else if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
                out.append("• ");
                out.setSpan(new ForegroundColorSpan(MainActivity.BLUE), lineStart, lineStart + 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                appendInline(out, trimmed.substring(2));
                out.setSpan(new LeadingMarginSpan.Standard(0, 32), lineStart, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            } else {
                appendInline(out, line);
            }
        }

        if (inCode && out.length() > codeStart) {
            out.setSpan(new TypefaceSpan("monospace"), codeStart, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            out.setSpan(new BackgroundColorSpan(MainActivity.CODE_BG), codeStart, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            out.setSpan(new RelativeSizeSpan(0.9f), codeStart, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        }
        return out;
    }

    private static void applyHeading(SpannableStringBuilder out, int start, int end, float scale) {
        if (end <= start) return;
        out.setSpan(new StyleSpan(Typeface.BOLD), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        out.setSpan(new RelativeSizeSpan(scale), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
    }

    private static void appendInline(SpannableStringBuilder out, String text) {
        Matcher m = INLINE.matcher(text);
        int cursor = 0;
        while (m.find()) {
            if (m.start() > cursor) out.append(text.substring(cursor, m.start()));
            int start = out.length();
            if (m.group(1) != null) {
                out.append(" ").append(m.group(1)).append(" ");
                out.setSpan(new TypefaceSpan("monospace"), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.setSpan(new BackgroundColorSpan(MainActivity.CODE_BG), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.setSpan(new ForegroundColorSpan(MainActivity.BLUE), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.setSpan(new RelativeSizeSpan(0.90f), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            } else if (m.group(2) != null) {
                out.append(m.group(2));
                out.setSpan(new StyleSpan(Typeface.BOLD), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            } else if (m.group(3) != null) {
                out.append(m.group(3));
                out.setSpan(new StyleSpan(Typeface.ITALIC), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            } else if (m.group(4) != null && m.group(5) != null) {
                out.append(m.group(4));
                out.setSpan(new URLSpan(m.group(5)), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            }
            cursor = m.end();
        }
        if (cursor < text.length()) out.append(text.substring(cursor));
    }
}
