package homes.dafeiyu.owo.mobile;

import static homes.dafeiyu.owo.mobile.MobileApi.json;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import java.util.regex.Pattern;

public final class MainActivity extends Activity {
    private enum Screen { LOGIN, DEVICES, CONNECT, THREADS, CHAT }
    private interface Job<T> { T run() throws IOException; }
    private record Account(String email, String token) {}
    private record PairState(String status, JSONObject bootstrap) {}
    private record PendingSend(String thread, JSONObject body) {}

    private static final Pattern ID = Pattern.compile("[0-9a-fA-F-]{36}");
    private static final String SETUP = "在电脑设置中开启「手机控制」，两端连接同一个 Tailscale 私网。";
    private static final String OFFLINE = "电脑暂不可达。请检查 OwO 和 Tailscale 私网连接。";

    private final MobileApi api = new MobileApi();
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<String, String> drafts = new HashMap<>();
    private final List<JSONObject> threads = new ArrayList<>();
    private SessionVault vault;
    private MobileViews views;
    private Screen screen = Screen.LOGIN;
    private Account account;
    private MobileApi.Desktop desktop;
    private String computer = "", workspace = "", workspaceId = "";
    private String thread = "", threadTitle = "", nextThreads = "";
    private String pairing = "", snapshot = "", deviceNotice = "";
    private PendingSend pending;
    private boolean online, working, paged;
    private int generation;
    private long lastSync;
    private LinearLayout root, body;
    private TextView status, title;
    private ScrollView scroll;
    private EditText composer;
    private Button send;

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            switch (screen) {
                case DEVICES -> refreshDevices();
                case CONNECT -> { if ("pending".equals(pairing)) refreshPair(false); }
                case THREADS -> { if (!paged) refreshThreads(false); }
                case CHAT -> { if (!thread.isEmpty()) refreshChat(); else if (!online) checkDesktop(); }
                default -> { }
            }
            main.postDelayed(this, screen == Screen.CONNECT ? 2_500 : 6_000);
        }
    };

    @Override public void onCreate(Bundle savedState) {
        super.onCreate(savedState);
        views = new MobileViews(this);
        vault = new SessionVault(this);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        render();
        run(() -> {
            String saved = vault.read();
            if (saved == null) return null;
            try {
                JSONObject result = api.account(saved, "GET", "/session", null);
                return new Account(required(result, "email"), saved);
            } catch (MobileApi.Failure error) {
                if (error.status != 401) throw error;
                vault.clear();
                return null;
            }
        }, restored -> {
            if (restored != null) signedIn(restored);
        }, error -> showStatus("暂时无法验证已有登录。可重新登录。", true));
    }

    @Override protected void onStart() {
        super.onStart();
        main.postDelayed(tick, 1500);
    }

    @Override protected void onStop() {
        main.removeCallbacks(tick);
        super.onStop();
    }

    @Override protected void onDestroy() {
        generation++;
        main.removeCallbacksAndMessages(null);
        worker.shutdownNow();
        super.onDestroy();
    }

    @Override public void onBackPressed() {
        switch (screen) {
            case CHAT -> showThreads();
            case CONNECT, THREADS -> showDevices("");
            default -> super.onBackPressed();
        }
    }

    private void go(Screen next) {
        generation++;
        working = false;
        screen = next;
        render();
    }

    private void signedIn(Account value) {
        account = value;
        showDevices("");
    }

    private void clearDesktop() {
        desktop = null;
        computer = workspace = workspaceId = thread = threadTitle = pairing = snapshot = nextThreads = "";
        online = false;
        pending = null;
        lastSync = 0;
        drafts.clear();
        threads.clear();
    }

    private void showDevices(String notice) {
        clearDesktop();
        deviceNotice = notice;
        go(Screen.DEVICES);
        showStatus(notice, true);
        refreshDevices();
    }

    private void showThreads() {
        if (desktop == null) { showDevices(""); return; }
        threads.clear();
        nextThreads = "";
        paged = false;
        go(Screen.THREADS);
        refreshThreads(false);
    }

    private void openChat(String id, String name) {
        thread = id;
        threadTitle = name;
        snapshot = "";
        go(Screen.CHAT);
        if (thread.isEmpty()) views.empty(body, "开始一项任务", workspace);
        else refreshChat();
    }

    private void refreshDevices() {
        String token = account.token;
        run(() -> api.account(token, "GET", "/devices", null), result -> {
            List<JSONObject> rows = objects(result.optJSONArray("devices"));
            body.removeAllViews();
            if (rows.isEmpty()) views.empty(body, "还没有可用电脑", SETUP);
            for (JSONObject row : rows) {
                boolean available = row.optBoolean("online");
                views.row(body, row.optString("name", "我的电脑"),
                        available ? "在线 · 点击连接" : "离线 · " + time(row.optLong("last_seen_at")),
                        available ? () -> selectDesktop(row) : null);
            }
            showStatus(deviceNotice, !deviceNotice.isEmpty());
        }, error -> {
            if (accountExpired(error)) return;
            if (body.getChildCount() == 0) views.empty(body, "暂时无法发现电脑", "检查手机网络后点击刷新。");
            showStatus(userMessage(error, "暂时无法连接 OwO 账号服务。"), true);
        });
    }

    private void selectDesktop(JSONObject row) {
        String id = row.optString("id");
        if (!ID.matcher(id).matches()) return;
        desktop = api.new Desktop(account.token, id);
        computer = row.optString("name", "我的电脑");
        pairing = "connecting";
        go(Screen.CONNECT);
        refreshPair(true);
    }

    private void refreshPair(boolean claim) {
        MobileApi.Desktop connection = desktop;
        run(() -> {
            JSONObject result = connection.request(claim ? "POST" : "GET", "/connect",
                    claim ? json("platform", "android") : null);
            String state = required(result, "status");
            JSONObject bootstrap = "ready".equals(state) ? connection.request("GET", "/bootstrap", null) : null;
            return new PairState(state, bootstrap);
        }, result -> {
            pairing = result.status;
            if (result.bootstrap == null) {
                paintConnect();
                return;
            }
            JSONObject group = result.bootstrap.optJSONObject("workspace");
            workspaceId = group == null ? "" : group.optString("id");
            if (!ID.matcher(workspaceId).matches()) {
                pairing = "retry";
                paintConnect();
                showStatus("授权工作区暂不可用。", true);
                return;
            }
            workspace = group.optString("name", "OwOBot 工作区");
            synced();
            showThreads();
        }, error -> {
            if (accountExpired(error)) return;
            pairing = "retry";
            paintConnect();
            showStatus(userMessage(error, OFFLINE), true);
        });
    }

    private void refreshThreads(boolean more) {
        String cursor = more ? nextThreads : "";
        if (more && !ID.matcher(cursor).matches()) return;
        MobileApi.Desktop connection = desktop;
        run(() -> connection.request("GET", "/threads" + (more ? "?cursor=" + cursor : ""), null), result -> {
            if (!more) threads.clear();
            threads.addAll(objects(result.optJSONArray("threads")));
            paged = more;
            nextThreads = optional(result, "next_cursor");
            body.removeAllViews();
            if (threads.isEmpty()) views.empty(body, "还没有会话", "点「新任务」，让 " + computer + " 开始工作。");
            for (JSONObject row : threads) {
                String id = row.optString("thread_id");
                if (!ID.matcher(id).matches()) continue;
                String name = row.optString("title", "OwOBot 会话");
                views.row(body, name, taskStatus(row.optString("status")) + "  ·  " + time(row.optLong("updated_at")),
                        () -> openChat(id, name));
            }
            if (!nextThreads.isEmpty()) body.addView(views.button("加载较早会话", false, () -> refreshThreads(true)));
            synced();
            showStatus("", false);
        }, this::desktopError);
    }

    private void refreshChat() {
        String id = thread;
        if (!ID.matcher(id).matches()) return;
        MobileApi.Desktop connection = desktop;
        run(() -> connection.request("GET", "/threads/" + id, null), data -> {
            synced();
            String name = optional(data, "title");
            if (!name.isEmpty()) {
                threadTitle = name;
                title.setText(name);
            }
            String state = data.optString("status");
            String notice = pending != null && pending.thread.equals(thread) ? " · 有一条消息待确认送达" : "";
            showStatus(taskStatus(state) + notice, "approval".equals(state) || !notice.isEmpty());
            paintMessages(data.optJSONArray("messages"));
        }, this::desktopError);
    }

    private void checkDesktop() {
        MobileApi.Desktop connection = desktop;
        run(() -> connection.request("GET", "/bootstrap", null), result -> {
            synced();
            showStatus("电脑在线", false);
        }, this::desktopError);
    }

    private void synced() {
        online = true;
        lastSync = System.currentTimeMillis();
        updateSend();
    }

    private void desktopError(IOException error) {
        if (accountExpired(error)) return;
        if (error instanceof MobileApi.Failure failure && !failure.account && failure.status == 401) {
            showDevices("设备授权已失效。重新连接后在电脑上确认。");
            return;
        }
        online = false;
        showStatus(userMessage(error, OFFLINE) + (lastSync == 0 ? "" : "\n上次同步 " + time(lastSync)), true);
        updateSend();
    }

    private void submitTask() {
        if (!online || working || (pending != null && !pending.thread.equals(thread))) return;
        if (pending == null) {
            String value = composer.getText().toString().trim();
            if (value.isEmpty()) return;
            JSONObject body = json("command_id", UUID.randomUUID().toString(), "workspace_id", workspaceId,
                    "type", thread.isEmpty() ? "start" : "follow_up", "payload", json("text", value));
            if (!thread.isEmpty()) {
                try { body.put("thread_id", thread); }
                catch (JSONException impossible) { throw new IllegalStateException(impossible); }
            }
            pending = new PendingSend(thread, body);
        }
        PendingSend command = pending;
        MobileApi.Desktop connection = desktop;
        hideKeyboard();
        showStatus("正在确认送达…", false);
        run(() -> {
            JSONObject receipt = connection.request("POST", "/commands", command.body);
            String id = required(receipt, "thread_id");
            String state = receipt.optString("status");
            if (!ID.matcher(id).matches() || (!"accepted".equals(state) && !"queued".equals(state))) {
                throw new IOException("Unconfirmed receipt");
            }
            return id;
        }, id -> {
            drafts.remove(command.thread);
            pending = null;
            openChat(id, threadTitle);
            showStatus("电脑已接收，正在同步…", false);
        }, error -> {
            if (accountExpired(error)) return;
            if (error instanceof MobileApi.Failure failure && !failure.account && failure.status == 401) {
                desktopError(error);
            } else if (error instanceof MobileApi.Failure failure && failure.status >= 400 && failure.status < 500
                    && failure.status != 408 && failure.status != 429) {
                pending = null;
                showStatus(userMessage(error, "电脑未接收。请检查会话状态后再试。"), true);
            } else {
                showStatus("暂未确认送达。重试将沿用同一条发送记录。", true);
            }
        });
    }

    private void signOut() {
        String previous = account.token;
        vault.clear();
        account = null;
        clearDesktop();
        go(Screen.LOGIN);
        int current = generation;
        worker.execute(() -> {
            try { api.account(previous, "DELETE", "/session", null); }
            catch (IOException unavailable) {
                main.post(() -> {
                    if (generation == current) showStatus("已退出本机。账号服务暂不可达，可在电脑设置撤销设备。", true);
                });
            }
        });
    }

    private boolean accountExpired(IOException error) {
        if (!(error instanceof MobileApi.Failure failure) || !failure.account || failure.status != 401) return false;
        vault.clear();
        account = null;
        clearDesktop();
        go(Screen.LOGIN);
        showStatus("登录已失效，请重新登录。", true);
        return true;
    }

    private <T> void run(Job<T> job, Consumer<T> success, Consumer<IOException> failure) {
        if (working || isDestroyed()) return;
        int guard = generation;
        working = true;
        updateSend();
        worker.execute(() -> {
            try {
                T result = job.run();
                main.post(() -> finished(guard, () -> success.accept(result)));
            } catch (IOException error) {
                main.post(() -> finished(guard, () -> failure.accept(error)));
            }
        });
    }

    private void finished(int guard, Runnable use) {
        if (isDestroyed() || guard != generation) return;
        working = false;
        use.run();
        updateSend();
    }


    private void render() {
        root = views.col();
        views.frame(root);
        body = views.col();
        body.setPadding(views.dp(20), views.dp(12), views.dp(20), views.dp(16));
        scroll = new ScrollView(this);
        scroll.setFillViewport(screen == Screen.LOGIN);
        scroll.addView(body);
        composer = null;
        send = null;
        if (screen != Screen.LOGIN) paintHeader();
        root.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        if (screen == Screen.LOGIN) paintLogin();
        else if (screen == Screen.CONNECT) paintConnect();
        else if (screen == Screen.CHAT) paintComposer();
        setContentView(root);
        root.requestApplyInsets();
    }

    private void paintHeader() {
        LinearLayout top = new LinearLayout(this);
        top.setGravity(Gravity.CENTER_VERTICAL);
        top.setPadding(views.dp(12), views.dp(6), views.dp(12), views.dp(6));
        if (screen != Screen.DEVICES) {
            Button back = views.button(screen == Screen.CHAT ? "会话" : "电脑", false, this::onBackPressed);
            back.setContentDescription(screen == Screen.CHAT ? "回到会话列表" : "回到电脑列表");
            top.addView(back);
        }
        String heading = switch (screen) {
            case DEVICES -> "OwO";
            case CONNECT -> computer;
            case THREADS -> "会话";
            case CHAT -> threadTitle.isEmpty() ? "新任务" : threadTitle;
            default -> "OwO";
        };
        LinearLayout labels = views.col();
        labels.setPadding(views.dp(8), 0, views.dp(8), 0);
        title = views.text(heading, screen == Screen.DEVICES ? 26 : 20, views.ink, true);
        title.setSingleLine();
        title.setEllipsize(TextUtils.TruncateAt.END);
        labels.addView(title);
        String detail = switch (screen) {
            case DEVICES -> account.email;
            case CONNECT -> "手机控制";
            default -> computer + "  ·  " + workspace;
        };
        TextView subtitle = views.text(detail, 12, views.muted, false);
        subtitle.setSingleLine();
        subtitle.setEllipsize(TextUtils.TruncateAt.END);
        labels.addView(subtitle);
        top.addView(labels, new LinearLayout.LayoutParams(0, -2, 1));
        if (screen == Screen.DEVICES) {
            top.addView(views.button("刷新", false, this::refreshDevices));
            Button exit = views.button("退出", false, () -> new AlertDialog.Builder(this)
                    .setTitle("退出 OwO 账号？")
                    .setMessage("本机将清除登录信息和会话内容。")
                    .setNegativeButton("取消", null)
                    .setPositiveButton("退出登录", (dialog, which) -> signOut()).show());
            exit.setContentDescription("退出登录");
            top.addView(exit);
        } else if (screen == Screen.THREADS) {
            top.addView(views.button("新任务", true, () -> openChat("", "")));
        } else if (screen == Screen.CHAT) {
            top.addView(views.button("刷新", false, () -> { if (thread.isEmpty()) checkDesktop(); else refreshChat(); }));
        }
        root.addView(top);
        View divider = new View(this);
        divider.setBackgroundColor(views.line);
        root.addView(divider, new LinearLayout.LayoutParams(-1, views.dp(1)));
        status = views.text("", 13, views.muted, false);
        status.setPadding(views.dp(20), views.dp(9), views.dp(20), views.dp(2));
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        status.setVisibility(View.GONE);
        root.addView(status);
    }

    private void paintLogin() {
        body.setGravity(Gravity.CENTER_VERTICAL);
        body.setPadding(views.dp(24), views.dp(24), views.dp(24), views.dp(20));
        ImageView mark = new ImageView(this);
        mark.setImageResource(R.drawable.owo_mark);
        mark.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        body.addView(mark, views.margin(views.dp(62), views.dp(62), 0, 12));
        body.addView(views.text("登录 OwO", 32, views.ink, true));
        body.addView(views.text("用你在电脑上使用的 OwO 账号登录。", 15, views.muted, false),
                views.margin(-1, -2, 8, 24));
        EditText email = views.field("邮箱", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS, R.id.email);
        email.setSingleLine(true);
        email.setAutofillHints(View.AUTOFILL_HINT_EMAIL_ADDRESS);
        body.addView(email, views.margin(-1, -2, 0, 10));
        EditText password = views.field("密码", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD, R.id.password);
        password.setSingleLine(true);
        password.setAutofillHints(View.AUTOFILL_HINT_PASSWORD);
        body.addView(password, views.margin(-1, -2, 0, 14));
        Button login = views.button("登录", true, () -> {
            String address = email.getText().toString().trim();
            String pass = password.getText().toString();
            if (address.isEmpty() || pass.isEmpty()) { showStatus("请输入邮箱和密码。", true); return; }
            if (working) return;
            hideKeyboard();
            showStatus("正在登录…", false);
            run(() -> {
                JSONObject result = api.account(null, "POST", "/login", json("email", address, "password", pass));
                String token = required(result, "token");
                if (!MobileApi.validToken(token)) throw new IOException("Invalid session");
                String name = required(result, "email");
                try { vault.write(token); }
                catch (IOException failure) {
                    try { api.account(token, "DELETE", "/session", null); }
                    catch (IOException ignored) { }
                    throw failure;
                }
                return new Account(name, token);
            }, this::signedIn, error -> {
                password.setText("");
                showStatus(userMessage(error, "登录暂不可用，请检查网络后重试。"), true);
            });
        });
        body.addView(login, views.margin(-1, views.dp(50), 0, 8));
        status = views.text("", 14, views.muted, false);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        body.addView(status);
        body.setFocusableInTouchMode(true);
        body.requestFocus();
    }

    private void paintConnect() {
        body.removeAllViews();
        String heading = switch (pairing) {
            case "pending" -> "请在电脑上确认";
            case "denied" -> "电脑未允许连接";
            case "required" -> "授权已过期或被撤销";
            case "retry" -> "暂时无法连接";
            default -> "正在连接电脑…";
        };
        String detail = "pending".equals(pairing) ? "在 OwO 的「设置 → 手机控制」中允许此设备。" : SETUP;
        views.empty(body, heading, detail);
        if (!"pending".equals(pairing) && !"connecting".equals(pairing)) {
            body.addView(views.button("重新连接", true, () -> refreshPair(true)), views.margin(-1, views.dp(48), 12, 0));
        }
    }

    private void paintComposer() {
        LinearLayout box = new LinearLayout(this);
        box.setGravity(Gravity.BOTTOM);
        box.setPadding(views.dp(12), views.dp(8), views.dp(12), views.dp(8));
        box.setBackgroundColor(views.background);
        composer = views.field(thread.isEmpty() ? "描述要交给电脑的任务" : "补充要求",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES,
                R.id.composer);
        composer.setMaxLines(6);
        composer.setFilters(new InputFilter[]{new InputFilter.LengthFilter(16_000)});
        composer.setText(drafts.getOrDefault(thread, ""));
        String target = thread;
        composer.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                if (s.length() == 0) drafts.remove(target);
                else drafts.put(target, s.toString());
                updateSend();
            }
            @Override public void afterTextChanged(Editable s) {}
        });
        box.addView(composer, new LinearLayout.LayoutParams(0, -2, 1));
        send = views.button("发送", true, this::submitTask);
        send.setId(R.id.send);
        LinearLayout.LayoutParams side = new LinearLayout.LayoutParams(-2, views.dp(49));
        side.setMarginStart(views.dp(8));
        box.addView(send, side);
        root.addView(box);
        updateSend();
    }

    private void updateSend() {
        if (send == null || composer == null) return;
        boolean retry = pending != null && pending.thread.equals(thread);
        boolean ready = retry || (pending == null && !composer.getText().toString().trim().isEmpty());
        composer.setEnabled(!retry);
        send.setText(retry ? "重试发送" : "发送");
        send.setEnabled(online && !working && ready);
        send.setAlpha(send.isEnabled() ? 1f : .50f);
    }

    private void paintMessages(JSONArray messages) {
        String updated = messages == null ? "[]" : messages.toString();
        if (updated.equals(snapshot)) return;
        ScrollView view = scroll;
        int previous = view.getScrollY();
        boolean follow = snapshot.isEmpty() || body.getHeight() - view.getHeight() - previous < views.dp(80);
        snapshot = updated;
        body.removeAllViews();
        List<JSONObject> rows = objects(messages);
        if (rows.isEmpty()) views.empty(body, "等待工作进度", "电脑接收后会在这里更新。");
        for (JSONObject message : rows) {
            String kind = message.optString("kind");
            if ("text".equals(kind)) {
                boolean own = "user".equals(message.optString("role"));
                String author = optional(message, "author");
                views.card(body, own ? "你" : author.isEmpty() ? "OwO" : author,
                        message.optString("text"), own, false);
            } else if ("approval".equals(kind)) {
                String detail = optional(message, "detail");
                String summary = message.optString("title") + (detail.isEmpty() ? "" : "\n" + detail);
                String heading = "pending".equals(message.optString("state")) ? "需要在电脑上确认" : "审批已处理";
                views.card(body, heading, summary, false, true);
            } else {
                String label = optional(message, "label");
                if (!label.isEmpty()) body.addView(views.text("·  " + label, 13, views.muted, false),
                        views.margin(-1, -2, 0, 8));
            }
        }
        view.post(() -> {
            if (scroll == view) view.scrollTo(0, follow ? body.getHeight() : previous);
        });
    }

    private void showStatus(String value, boolean emphasis) {
        status.setText(value);
        status.setVisibility(value.isEmpty() ? View.GONE : View.VISIBLE);
        status.setTextColor(emphasis ? views.attention : views.muted);
    }

    private static String taskStatus(String state) {
        return switch (state) {
            case "approval" -> "在电脑上待确认";
            case "running" -> "进行中";
            case "completed" -> "已完成";
            case "failed" -> "执行失败";
            case "stopped" -> "已停止";
            case "interrupted" -> "已中断";
            default -> "等待进度";
        };
    }

    private static String userMessage(IOException error, String fallback) {
        if (!(error instanceof MobileApi.Failure failure)) return fallback;
        if (failure.status == 429) return "请求过于频繁。请稍后重试。";
        return switch (failure.code) {
            case "invalid_login" -> "邮箱或密码有误。";
            case "not_found" -> "OwO 手机版服务暂未开放。";
            case "desktop_unavailable" -> "电脑已离线或手机控制已关闭。";
            default -> fallback;
        };
    }

    private static String time(long value) {
        if (value <= 0) return "尚未同步";
        return new SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(new Date(value));
    }

    private static List<JSONObject> objects(JSONArray array) {
        List<JSONObject> rows = new ArrayList<>();
        if (array == null) return rows;
        for (int i = 0; i < array.length(); i++) {
            JSONObject row = array.optJSONObject(i);
            if (row != null) rows.add(row);
        }
        return rows;
    }

    private static String optional(JSONObject value, String name) {
        return value.isNull(name) ? "" : value.optString(name);
    }

    private static String required(JSONObject value, String name) throws IOException {
        String result = optional(value, name);
        if (result.isEmpty()) throw new IOException("Missing response field");
        return result;
    }

    private void hideKeyboard() {
        View focus = getCurrentFocus();
        if (focus != null) ((InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE))
                .hideSoftInputFromWindow(focus.getWindowToken(), 0);
    }
}
