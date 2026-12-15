package app.bosstracker.rift;

import android.content.Context;
import android.content.SharedPreferences;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/** The secret (private app storage, never logged, no backup) and what the screen shows. */
final class Store {
    private static final int MAX_LINES = 40;
    private final SharedPreferences prefs;

    Store(Context context) { prefs = context.getSharedPreferences("state", Context.MODE_PRIVATE); }

    String secret() { return prefs.getString("secret", ""); }
    void saveSecret(String value) { prefs.edit().putString("secret", value).apply(); }

    String log() { return prefs.getString("log", ""); }

    synchronized void add(String line) {
        String time = new SimpleDateFormat("dd/MM HH:mm:ss", Locale.ROOT).format(new Date());
        String[] old = log().split("\n");
        StringBuilder text = new StringBuilder(time).append("  ").append(line);
        for (int i = 0; i < Math.min(old.length, MAX_LINES - 1); i++) if (!old[i].isEmpty()) text.append('\n').append(old[i]);
        prefs.edit().putString("log", text.toString()).apply();
    }

    void listen(SharedPreferences.OnSharedPreferenceChangeListener l) { prefs.registerOnSharedPreferenceChangeListener(l); }
    void unlisten(SharedPreferences.OnSharedPreferenceChangeListener l) { prefs.unregisterOnSharedPreferenceChangeListener(l); }
}
