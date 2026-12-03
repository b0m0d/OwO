package homes.dafeiyu.owo.mobile;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;

final class MobileApi {
    private static final Pattern TOKEN = Pattern.compile("[A-Za-z0-9_-]{43}");
    private static final Pattern TAILNET = Pattern.compile(
            "https://[a-z0-9-]+(?:\\.[a-z0-9-]+)+\\.ts\\.net:8443");
    private static final Pattern QA_ORIGIN = Pattern.compile("http://127\\.0\\.0\\.1:[0-9]{1,5}");
    private static final int MAX_RESPONSE = 2 * 1024 * 1024;

    static final class Failure extends IOException {
        final int status;
        final String code;
        final boolean account;

        Failure(int status, String code, boolean account) {
            super("HTTP " + status);
            this.status = status;
            this.code = code;
            this.account = account;
        }
    }

    static boolean validToken(String token) {
        return token != null && TOKEN.matcher(token).matches();
    }

    static JSONObject json(Object... pairs) {
        JSONObject value = new JSONObject();
        try {
            for (int i = 0; i < pairs.length; i += 2) value.put((String) pairs[i], pairs[i + 1]);
        } catch (JSONException error) {
            throw new IllegalArgumentException(error);
        }
        return value;
    }

    JSONObject account(String token, String method, String path, JSONObject body) throws IOException {
        return request(BuildConfig.ACCOUNT_ORIGIN + "/account/api/mobile" + path, token, method, body, true);
    }

    final class Desktop {
        private final String accountToken;
        final String id;
        private String origin;
        private String key;

        Desktop(String accountToken, String id) {
            this.accountToken = accountToken;
            this.id = id;
        }

        private void renewAccess() throws IOException {
            JSONObject access = account(accountToken, "POST", "/access", json("id", id));
            String nextOrigin = access.optString("origin");
            String nextKey = access.optString("access");
            boolean allowed = TAILNET.matcher(nextOrigin).matches()
                    || (BuildConfig.LOCAL_QA && QA_ORIGIN.matcher(nextOrigin).matches());
            if (!allowed || !validToken(nextKey)) throw new IOException("Invalid access");
            origin = nextOrigin;
            key = nextKey;
        }

        JSONObject request(String method, String path, JSONObject body) throws IOException {
            if (key == null) renewAccess();
            try {
                return call(method, path, body);
            } catch (Failure error) {
                if (error.status != 409 || !"native_access_expired".equals(error.code)) throw error;
                renewAccess();
                return call(method, path, body);
            }
        }

        private JSONObject call(String method, String path, JSONObject body) throws IOException {
            return MobileApi.request(origin + "/mobile/api/v1/native" + path, key, method, body, false);
        }
    }

    private static JSONObject request(String url, String token, String method, JSONObject body, boolean account)
            throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        connection.setConnectTimeout(5_000);
        connection.setReadTimeout(9_000);
        connection.setRequestMethod(method);
        connection.setRequestProperty("Accept", "application/json");
        if (token != null) connection.setRequestProperty("Authorization", "Bearer " + token);
        try {
            if (body != null) {
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                connection.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream stream = connection.getOutputStream()) { stream.write(bytes); }
            }
            int status = connection.getResponseCode();
            boolean ok = status >= 200 && status < 300;
            JSONObject response;
            try (InputStream stream = ok ? connection.getInputStream() : connection.getErrorStream()) {
                response = readJson(stream);
            } catch (IOException malformed) {
                if (ok) throw malformed;
                response = new JSONObject();
            }
            if (!ok) throw new Failure(status, response.optString("error"), account);
            return response;
        } finally {
            connection.disconnect();
        }
    }

    private static JSONObject readJson(InputStream stream) throws IOException {
        if (stream == null) return new JSONObject();
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int n;
        while ((n = stream.read(buffer)) != -1) {
            if (bytes.size() + n > MAX_RESPONSE) throw new IOException("Response too large");
            bytes.write(buffer, 0, n);
        }
        try {
            return new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8));
        } catch (JSONException error) {
            throw new IOException("Invalid response", error);
        }
    }
}
