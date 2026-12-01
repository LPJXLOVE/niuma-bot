package dev.openbot.mobile;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Shader;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.TextView;

import java.util.LinkedHashMap;
import java.util.Map;

final class NiumaAvatarView extends View {
    enum Species { OX, HORSE }
    enum HornStyle { CLASSIC, WIDE, STUBBY, PERKY }
    enum ManeStyle { TUFT, WAVE, CREST }

    static final class Spec {
        final String key;
        final Species species;
        final int color;
        final int light;
        final int visor;
        final int eye;
        final HornStyle horns;
        final ManeStyle mane;

        Spec(String key, Species species, int color, int light, int visor, int eye, HornStyle horns, ManeStyle mane) {
            this.key = key;
            this.species = species;
            this.color = color;
            this.light = light;
            this.visor = visor;
            this.eye = eye;
            this.horns = horns;
            this.mane = mane;
        }
    }

    static final Map<String, Spec> SPECS = new LinkedHashMap<>();
    static {
        add(new Spec("bot-teal", Species.OX, 0xff149e8d, 0xff3cd4be, 0xff0c2420, 0xff86fae0, HornStyle.CLASSIC, ManeStyle.TUFT));
        add(new Spec("bot-blue", Species.OX, 0xff2e74c8, 0xff5ea4f5, 0xff0e1d33, 0xffa3dcff, HornStyle.WIDE, ManeStyle.TUFT));
        add(new Spec("bot-orange", Species.OX, 0xffcf642b, 0xfff49257, 0xff2b160a, 0xffffd9ad, HornStyle.STUBBY, ManeStyle.TUFT));
        add(new Spec("bot-purple", Species.OX, 0xff7c56bd, 0xffa884e8, 0xff1c1230, 0xffe0c4ff, HornStyle.PERKY, ManeStyle.TUFT));
        add(new Spec("bot-pink", Species.OX, 0xffc44f85, 0xffec7eb0, 0xff2b101e, 0xffffc2df, HornStyle.PERKY, ManeStyle.TUFT));
        add(new Spec("bot-yellow", Species.OX, 0xffb5811c, 0xffe5b344, 0xff291e08, 0xffffec9e, HornStyle.STUBBY, ManeStyle.TUFT));
        add(new Spec("bot-red", Species.OX, 0xffc44949, 0xffed7474, 0xff2b1010, 0xffffc2c2, HornStyle.WIDE, ManeStyle.TUFT));
        add(new Spec("bot-gray", Species.OX, 0xff546475, 0xff7f91a4, 0xff151b22, 0xffd2e2f2, HornStyle.CLASSIC, ManeStyle.TUFT));
        add(new Spec("horse-teal", Species.HORSE, 0xff149e8d, 0xff3cd4be, 0xff0c2420, 0xff86fae0, HornStyle.CLASSIC, ManeStyle.TUFT));
        add(new Spec("horse-amber", Species.HORSE, 0xffc87228, 0xfff0a050, 0xff2b180a, 0xffffe0b2, HornStyle.CLASSIC, ManeStyle.WAVE));
        add(new Spec("horse-blue", Species.HORSE, 0xff2e74c8, 0xff5ea4f5, 0xff0e1d33, 0xffa3dcff, HornStyle.CLASSIC, ManeStyle.CREST));
        add(new Spec("horse-purple", Species.HORSE, 0xff7c56bd, 0xffa884e8, 0xff1c1230, 0xffe0c4ff, HornStyle.CLASSIC, ManeStyle.TUFT));
        add(new Spec("horse-pink", Species.HORSE, 0xffc44f85, 0xffec7eb0, 0xff2b101e, 0xffffc2df, HornStyle.CLASSIC, ManeStyle.WAVE));
        add(new Spec("horse-gray", Species.HORSE, 0xff546475, 0xff7f91a4, 0xff151b22, 0xffd2e2f2, HornStyle.CLASSIC, ManeStyle.CREST));
    }

    private static final int[] EMOJI_PALETTE = {
            0xff12a594, 0xff3b82f6, 0xff8b5cf6, 0xffec4899, 0xfff97316, 0xffeab308, 0xffef4444, 0xff06b6d4, 0xff64748b
    };

    private static void add(Spec s) { SPECS.put(s.key, s); }

    private final Spec spec;
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint strokePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path path = new Path();
    private final RectF rect = new RectF();

    private NiumaAvatarView(Context context, Spec spec) {
        super(context);
        this.spec = spec;
        strokePaint.setStyle(Paint.Style.STROKE);
        strokePaint.setColor(Color.argb(41, 255, 255, 255));
    }

    static View create(MainActivity host, String botId, String avatar, int sizePx) {
        Spec builtin = null;
        if (avatar != null && avatar.startsWith("img:")) {
            builtin = SPECS.get(avatar.substring(4));
        }
        if (builtin != null) {
            FrameLayout holder = new FrameLayout(host);
            int bg = Color.argb(36, Color.red(builtin.color), Color.green(builtin.color), Color.blue(builtin.color));
            holder.setBackground(host.round(bg, 999));
            holder.setClipToOutline(true);
            holder.addView(new NiumaAvatarView(host, builtin), new FrameLayout.LayoutParams(-1, -1));
            holder.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            return holder;
        }
        int seed = hash(botId == null ? "" : botId);
        int tint = EMOJI_PALETTE[seed % EMOJI_PALETTE.length];
        int bg = Color.argb(46, Color.red(tint), Color.green(tint), Color.blue(tint));
        String glyph = (avatar != null && !avatar.trim().isEmpty() && !avatar.startsWith("img:")) ? avatar.trim() : "🤖";
        TextView view = host.label(glyph, Math.max(14, Math.round(sizePx / host.getResources().getDisplayMetrics().density * 0.52f)), MainActivity.INK, false);
        view.setGravity(Gravity.CENTER);
        view.setBackground(host.round(bg, 999));
        view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        return view;
    }

    private static int hash(String s) {
        int h = 0;
        for (int i = 0; i < s.length(); i++) h = h * 31 + s.charAt(i);
        return Math.abs(h);
    }

    @Override protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        float s = Math.min(getWidth(), getHeight()) / 64f;
        float ox = (getWidth() - 64f * s) * 0.5f;
        float oy = (getHeight() - 64f * s) * 0.5f;

        paint.setShader(new LinearGradient(ox, oy + 8f * s, ox, oy + 56f * s, spec.light, spec.color, Shader.TileMode.CLAMP));
        paint.setStyle(Paint.Style.FILL);

        if (spec.species == Species.OX) {
            drawOxHorns(canvas, s, ox, oy);
            // Side ears
            path.reset();
            path.moveTo(ox + 13 * s, oy + 31.5f * s);
            path.cubicTo(ox + 10 * s, oy + 32 * s, ox + 8.8f * s, oy + 34 * s, ox + 8.8f * s, oy + 36.5f * s);
            path.cubicTo(ox + 8.8f * s, oy + 39 * s, ox + 10 * s, oy + 41 * s, ox + 13 * s, oy + 41.5f * s);
            path.close();
            canvas.drawPath(path, paint);

            path.reset();
            path.moveTo(ox + 51 * s, oy + 31.5f * s);
            path.cubicTo(ox + 54 * s, oy + 32 * s, ox + 55.2f * s, oy + 34 * s, ox + 55.2f * s, oy + 36.5f * s);
            path.cubicTo(ox + 55.2f * s, oy + 39 * s, ox + 54 * s, oy + 41 * s, ox + 51 * s, oy + 41.5f * s);
            path.close();
            canvas.drawPath(path, paint);

            canvas.drawCircle(ox + 32 * s, oy + 36.5f * s, 19 * s, paint);
        } else {
            // Horse ears
            path.reset();
            path.moveTo(ox + 18.5f * s, oy + 24 * s);
            path.lineTo(ox + 13.5f * s, oy + 9.5f * s);
            path.quadTo(ox + 13 * s, oy + 7 * s, ox + 15.8f * s, oy + 8.2f * s);
            path.lineTo(ox + 25 * s, oy + 18.5f * s);
            path.close();
            canvas.drawPath(path, paint);

            path.reset();
            path.moveTo(ox + 45.5f * s, oy + 24 * s);
            path.lineTo(ox + 50.5f * s, oy + 9.5f * s);
            path.quadTo(ox + 51 * s, oy + 7 * s, ox + 48.2f * s, oy + 8.2f * s);
            path.lineTo(ox + 39 * s, oy + 18.5f * s);
            path.close();
            canvas.drawPath(path, paint);

            // Inner ears
            paint.setShader(null);
            paint.setColor(Color.argb(82, Color.red(spec.visor), Color.green(spec.visor), Color.blue(spec.visor)));
            path.reset();
            path.moveTo(ox + 19 * s, oy + 21.5f * s);
            path.lineTo(ox + 16 * s, oy + 11.8f * s);
            path.lineTo(ox + 22.5f * s, oy + 18.5f * s);
            path.close();
            canvas.drawPath(path, paint);

            path.reset();
            path.moveTo(ox + 45 * s, oy + 21.5f * s);
            path.lineTo(ox + 48 * s, oy + 11.8f * s);
            path.lineTo(ox + 41.5f * s, oy + 18.5f * s);
            path.close();
            canvas.drawPath(path, paint);

            // Horse head
            paint.setShader(new LinearGradient(ox, oy + 8f * s, ox, oy + 56f * s, spec.light, spec.color, Shader.TileMode.CLAMP));
            rect.set(ox + 14 * s, oy + 17.5f * s, ox + 50 * s, oy + 56.5f * s);
            canvas.drawOval(rect, paint);

            // Mane tuft
            paint.setShader(null);
            paint.setColor(spec.light);
            drawHorseMane(canvas, s, ox, oy);
        }

        // Visor
        paint.setShader(null);
        paint.setColor(spec.visor);
        rect.set(ox + 18 * s, oy + 28 * s, ox + 46 * s, oy + 45 * s);
        canvas.drawRoundRect(rect, 8.5f * s, 8.5f * s, paint);
        strokePaint.setStrokeWidth(1.2f * s);
        canvas.drawRoundRect(rect, 8.5f * s, 8.5f * s, strokePaint);

        // Eyes
        paint.setColor(spec.eye);
        rect.set(ox + 23.5f * s, oy + 33.2f * s, ox + 28.7f * s, oy + 40.0f * s);
        canvas.drawRoundRect(rect, 2.6f * s, 2.6f * s, paint);
        rect.set(ox + 35.3f * s, oy + 33.2f * s, ox + 40.5f * s, oy + 40.0f * s);
        canvas.drawRoundRect(rect, 2.6f * s, 2.6f * s, paint);

        if (spec.species == Species.HORSE) {
            paint.setColor(Color.argb(97, Color.red(spec.visor), Color.green(spec.visor), Color.blue(spec.visor)));
            canvas.drawCircle(ox + 28.8f * s, oy + 50 * s, 1.35f * s, paint);
            canvas.drawCircle(ox + 35.2f * s, oy + 50 * s, 1.35f * s, paint);
        }
    }

    private void drawOxHorns(Canvas canvas, float s, float ox, float oy) {
        if (spec.horns == HornStyle.WIDE) {
            drawCubic(canvas, ox, oy, s, 18, 25, 8, 24, 5, 17, 8, 11, 10, 8.5f, 13, 10.5f, 12.5f, 13.5f, 12.2f, 16.5f, 16, 19, 22, 20);
            drawCubic(canvas, ox, oy, s, 46, 25, 56, 24, 59, 17, 56, 11, 54, 8.5f, 51, 10.5f, 51.5f, 13.5f, 51.8f, 16.5f, 48, 19, 42, 20);
        } else if (spec.horns == HornStyle.STUBBY) {
            drawCubic(canvas, ox, oy, s, 19, 24, 13, 22, 11, 16, 14.5f, 13, 17, 11, 19.5f, 13.5f, 19.5f, 16, 20, 17.5f, 21.5f, 19, 24, 19.5f);
            drawCubic(canvas, ox, oy, s, 45, 24, 51, 22, 53, 16, 49.5f, 13, 47, 11, 44.5f, 13.5f, 44.5f, 16, 44, 17.5f, 42.5f, 19, 40, 19.5f);
        } else if (spec.horns == HornStyle.PERKY) {
            drawCubic(canvas, ox, oy, s, 20, 23, 14, 19, 13, 11, 17, 8, 19.2f, 6.8f, 21, 9, 20, 12.5f, 19.5f, 15, 21.5f, 17.5f, 25, 19);
            drawCubic(canvas, ox, oy, s, 44, 23, 50, 19, 51, 11, 47, 8, 44.8f, 6.8f, 43, 9, 44, 12.5f, 44.5f, 15, 42.5f, 17.5f, 39, 19);
        } else {
            drawCubic(canvas, ox, oy, s, 19, 24, 10, 21, 8, 13, 13, 9, 15.5f, 7, 17.5f, 9.5f, 16.5f, 12.5f, 15.8f, 15, 18, 17.5f, 23, 19);
            drawCubic(canvas, ox, oy, s, 45, 24, 54, 21, 56, 13, 51, 9, 48.5f, 7, 46.5f, 9.5f, 47.5f, 12.5f, 48.2f, 15, 46, 17.5f, 41, 19);
        }
    }

    private void drawHorseMane(Canvas canvas, float s, float ox, float oy) {
        if (spec.mane == ManeStyle.WAVE) {
            drawCubic(canvas, ox, oy, s, 25, 19, 27, 11, 35, 8.5f, 39, 13, 36.5f, 13.5f, 35.5f, 15.5f, 38, 18.5f, 34, 18, 29, 18.5f, 25, 19);
        } else if (spec.mane == ManeStyle.CREST) {
            drawCubic(canvas, ox, oy, s, 27, 19, 28, 11, 32, 7.5f, 36, 10.5f, 35, 13, 36, 15.5f, 38, 18.5f, 34.5f, 18, 30.5f, 18.5f, 27, 19);
        } else {
            drawCubic(canvas, ox, oy, s, 26, 19, 26.5f, 11.5f, 32.5f, 8, 37.5f, 11.5f, 35, 12.5f, 34.5f, 14.5f, 36.5f, 17.5f, 33.5f, 17.5f, 30, 18.5f, 26, 19);
        }
    }

    private void drawCubic(
            Canvas canvas, float ox, float oy, float s,
            float x0, float y0,
            float c1x, float c1y, float c2x, float c2y, float x1, float y1,
            float c3x, float c3y, float c4x, float c4y, float x2, float y2,
            float c5x, float c5y, float c6x, float c6y, float x3, float y3
    ) {
        path.reset();
        path.moveTo(ox + x0 * s, oy + y0 * s);
        path.cubicTo(ox + c1x * s, oy + c1y * s, ox + c2x * s, oy + c2y * s, ox + x1 * s, oy + y1 * s);
        path.cubicTo(ox + c3x * s, oy + c3y * s, ox + c4x * s, oy + c4y * s, ox + x2 * s, oy + y2 * s);
        path.cubicTo(ox + c5x * s, oy + c5y * s, ox + c6x * s, oy + c6y * s, ox + x3 * s, oy + y3 * s);
        path.close();
        canvas.drawPath(path, paint);
    }
}
