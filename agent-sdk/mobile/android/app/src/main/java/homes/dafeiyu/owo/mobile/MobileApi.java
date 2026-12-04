package homes.dafeiyu.owo.mobile;

import android.os.SystemClock;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;

final class MobileApi {
    private static final Pattern TOKEN = Pattern.compile("[A-Za-z0-9_-]{43}");
    private static final Pattern JOB_ID = Pattern.compile("[0-9a-f-]{36}");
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

        Desktop(String accountToken, String id) {
            this.accountToken = accountToken;
            this.id = id;
        }

        JSONObject request(String method, String path, JSONObject body) throws IOException {
            JSONObject operation = json("id", id, "method", method, "path", path, "body", body);
            String job = account(accountToken, "POST", "/v2/jobs", operation).optString("job");
            if (!JOB_ID.matcher(job).matches()) throw new IOException("Invalid relay job");
            long deadline = SystemClock.elapsedRealtime() + 16_000;
            do {
                try {
                    Thread.sleep(400);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new InterruptedIOException("Relay request interrupted");
                }
                JSONObject response = account(accountToken, "GET", "/v2/jobs/" + job, null);
                if (!response.optBoolean("pending")) {
                    JSONObject result = response.optJSONObject("body");
                    int status = response.optInt("status");
                    if (result == null || status < 200 || status > 599) throw new IOException("Invalid relay response");
                    if (status >= 300) throw new Failure(status, result.optString("error"), false);
                    return result;
                }
            } while (SystemClock.elapsedRealtime() < deadline);
            throw new Failure(408, "relay_timeout", false);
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
