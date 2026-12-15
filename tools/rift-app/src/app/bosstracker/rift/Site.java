package app.bosstracker.rift;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Scanner;
import org.json.JSONObject;

/** One POST to the dashboard. */
final class Site {
    final int status;
    final JSONObject data;

    private Site(int status, JSONObject data) { this.status = status; this.data = data; }

    static Site post(String secret, String body) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(Config.URL).openConnection();
        try {
            c.setConnectTimeout(15000);
            c.setReadTimeout(15000);
            c.setInstanceFollowRedirects(false);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            c.setRequestProperty("x-rift-hook-secret", secret);
            try (OutputStream out = c.getOutputStream()) { out.write(body.getBytes(StandardCharsets.UTF_8)); }
            int status = c.getResponseCode();
            String text = "";
            try (InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream()) {
                if (in != null) { Scanner s = new Scanner(in, "UTF-8").useDelimiter("\\A"); if (s.hasNext()) text = s.next(); }
            }
            JSONObject data;
            try { data = new JSONObject(text); } catch (Exception e) { data = new JSONObject(); }
            return new Site(status, data);
        } finally {
            c.disconnect();
        }
    }
}
