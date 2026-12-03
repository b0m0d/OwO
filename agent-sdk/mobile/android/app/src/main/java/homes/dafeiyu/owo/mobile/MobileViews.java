package homes.dafeiyu.owo.mobile;

import android.app.Activity;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

final class MobileViews {
    private final Activity activity;
    private final boolean night;
    final int background, surface, ink, muted, line, accent, tint, onAccent, attention;

    MobileViews(Activity activity) {
        this.activity = activity;
        night = (activity.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
        background = color("#FAFBF9", "#151C1A");
        surface = color("#FFFFFF", "#1D2824");
        ink = color("#182923", "#E6F0E9");
        muted = color("#52665E", "#ABBBB3");
        line = color("#D9E4DC", "#394B43");
        accent = color("#176356", "#8CD7C0");
        tint = color("#E4F2E9", "#25453B");
        onAccent = color("#FFFFFF", "#132C24");
        attention = color("#83541A", "#F4CA94");
    }

    private int color(String day, String dark) {
        return Color.parseColor(night ? dark : day);
    }

    void frame(View root) {
        activity.getWindow().setStatusBarColor(background);
        activity.getWindow().setNavigationBarColor(background);
        activity.getWindow().getDecorView().setSystemUiVisibility(night ? 0
                : View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        root.setBackgroundColor(background);
        if (Build.VERSION.SDK_INT >= 30) {
            activity.getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets bars = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                view.setPadding(bars.left, bars.top, bars.right,
                        Math.max(bars.bottom, insets.getInsets(WindowInsets.Type.ime()).bottom));
                return WindowInsets.CONSUMED;
            });
        }
    }

    int dp(int n) {
        return Math.round(activity.getResources().getDisplayMetrics().density * n);
    }

    LinearLayout col() {
        LinearLayout view = new LinearLayout(activity);
        view.setOrientation(LinearLayout.VERTICAL);
        return view;
    }

    LinearLayout.LayoutParams margin(int width, int height, int top, int bottom) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(width, height);
        params.topMargin = dp(top);
        params.bottomMargin = dp(bottom);
        return params;
    }

    TextView text(String value, int size, int color, boolean strong) {
        TextView view = new TextView(activity);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        if (strong) view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        view.setLineSpacing(dp(2), 1f);
        return view;
    }

    EditText field(String hint, int type, int id) {
        EditText field = new EditText(activity);
        field.setId(id);
        field.setSaveEnabled(false);
        field.setInputType(type);
        field.setHint(hint);
        field.setTextColor(ink);
        field.setHintTextColor(muted);
        field.setTextSize(16);
        field.setGravity(Gravity.CENTER_VERTICAL);
        field.setPadding(dp(15), dp(11), dp(15), dp(11));
        field.setMinimumHeight(dp(50));
        field.setBackground(shape(surface, line, 18));
        return field;
    }

    Button button(String label, boolean primary, Runnable action) {
        Button button = new Button(activity);
        button.setAllCaps(false);
        button.setText(label);
        button.setTextSize(14);
        button.setTextColor(primary ? onAccent : accent);
        button.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        button.setPadding(dp(13), 0, dp(13), 0);
        button.setMinimumHeight(dp(48));
        button.setMinHeight(dp(48));
        button.setMinimumWidth(dp(48));
        button.setMinWidth(dp(48));
        button.setBackground(pressable(primary ? accent : background, primary ? accent : background, 15));
        button.setOnClickListener(view -> action.run());
        return button;
    }

    void row(LinearLayout parent, String label, String detail, Runnable action) {
        LinearLayout item = col();
        item.setPadding(dp(15), dp(13), dp(15), dp(13));
        item.setMinimumHeight(dp(64));
        item.setBackground(action == null ? shape(surface, line, 16) : pressable(surface, line, 16));
        item.addView(text(label, 17, ink, true));
        item.addView(text(detail, 13, muted, false), margin(-1, -2, 4, 0));
        if (action != null) {
            item.setOnClickListener(view -> action.run());
            item.setFocusable(true);
            item.setContentDescription(label + "，" + detail);
        }
        parent.addView(item, margin(-1, -2, 0, 9));
    }

    void empty(LinearLayout parent, String heading, String detail) {
        parent.addView(text(heading, 25, ink, true), margin(-1, -2, 34, 10));
        parent.addView(text(detail, 15, muted, false));
    }

    void card(LinearLayout parent, String heading, String detail, boolean own, boolean warning) {
        LinearLayout card = col();
        card.setPadding(dp(14), dp(11), dp(14), dp(12));
        card.setBackground(shape(own ? tint : surface, own ? tint : line, 18));
        card.addView(text(heading, 13, warning ? attention : muted, true));
        TextView message = text(detail, 16, ink, false);
        message.setTextIsSelectable(true);
        card.addView(message, margin(-1, -2, 4, 0));
        LinearLayout.LayoutParams place = margin(-1, -2, 0, 11);
        if (own) place.setMarginStart(dp(38));
        else if (!warning) place.setMarginEnd(dp(18));
        parent.addView(card, place);
    }

    private GradientDrawable shape(int fill, int stroke, int radius) {
        GradientDrawable draw = new GradientDrawable();
        draw.setColor(fill);
        draw.setCornerRadius(dp(radius));
        draw.setStroke(dp(1), stroke);
        return draw;
    }

    private RippleDrawable pressable(int fill, int stroke, int radius) {
        return new RippleDrawable(ColorStateList.valueOf(0x3279A394), shape(fill, stroke, radius), null);
    }
}
