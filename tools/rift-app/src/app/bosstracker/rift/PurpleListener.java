package app.bosstracker.rift;

import android.app.Notification;
import android.content.ComponentName;
import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Bundle;
import android.os.PowerManager;
import android.os.SystemClock;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import java.util.HashMap;
import java.util.Map;

/** Sees PURPLE's "Maluk's rift has appeared" and tells the dashboard once. It clears nothing. */
public class PurpleListener extends NotificationListenerService {
    static volatile boolean connected;
    private final Map<String, Long> handled = new HashMap<>();
    private Store store;
    private ConnectivityManager.NetworkCallback network;
    private volatile long quietUntil;
    private volatile long lostAt = -1;
    private long clockBase;

    @Override public void onCreate() {
        super.onCreate();
        store = new Store(this);
        clockBase = System.currentTimeMillis() - SystemClock.elapsedRealtime();
        network = new ConnectivityManager.NetworkCallback() {
            @Override public void onLost(Network n) { lostAt = SystemClock.elapsedRealtime(); }
            @Override public void onAvailable(Network n) {
                long now = SystemClock.elapsedRealtime();
                if (lostAt >= 0 && now - lostAt > Logic.MINUTE) quietUntil = now + Logic.BACKLOG;
                lostAt = -1;
            }
        };
        ((ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE)).registerDefaultNetworkCallback(network);
    }

    @Override public void onDestroy() {
        connected = false;
        ((ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE)).unregisterNetworkCallback(network);
        super.onDestroy();
    }

    @Override public void onListenerConnected() { connected = true; store.add("เริ่มเฝ้าแจ้งเตือน PURPLE"); }

    @Override public void onListenerDisconnected() {
        connected = false;
        rebind(this);
    }

    /**
     * Android binds the listener again only when asked. After MuMu restarts it tries twice while the
     * user is not started yet, then ignores requestRebind ("a previous rebind attempt was made").
     * Switching the component off and on makes it bind afresh (20/12, tested in MuMu).
     */
    static void rebind(Context context) {
        ComponentName me = new ComponentName(context, PurpleListener.class);
        android.content.pm.PackageManager pm = context.getPackageManager();
        pm.setComponentEnabledSetting(me, android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_DISABLED, android.content.pm.PackageManager.DONT_KILL_APP);
        pm.setComponentEnabledSetting(me, android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_DEFAULT, android.content.pm.PackageManager.DONT_KILL_APP);
        requestRebind(me);
    }

    @Override public void onNotificationPosted(StatusBarNotification sbn) {
        checkPause();
        Bundle extras = sbn.getNotification().extras;
        CharSequence text = extras.getCharSequence(Notification.EXTRA_TEXT);
        if (!Logic.isMalukOpened(sbn.getPackageName(), text == null ? null : text.toString())) return;
        long when = sbn.getNotification().when;
        if (Logic.isOld(System.currentTimeMillis(), when > 0 ? when : sbn.getPostTime())) return;
        long now = SystemClock.elapsedRealtime();
        Long before = handled.get(sbn.getKey());
        if (before != null && now - before < Logic.REPEAT) return; // the same notification updated
        handled.put(sbn.getKey(), now);
        CharSequence title = extras.getCharSequence(Notification.EXTRA_TITLE);
        store.add("พบแจ้งเตือนมัลลุค · " + title);
        String skip = Logic.skipReason(now, quietUntil);
        if (skip != null) { store.add(skip); return; }
        new Thread(() -> send(now), "send").start();
    }

    /** The PC slept: the wall clock jumps ahead of the time since boot. */
    private void checkPause() {
        long now = SystemClock.elapsedRealtime();
        long base = System.currentTimeMillis() - now;
        if (base - clockBase > Logic.MINUTE) quietUntil = now + Logic.BACKLOG;
        clockBase = base;
    }

    private void send(long seenAt) {
        PowerManager.WakeLock lock = ((PowerManager) getSystemService(Context.POWER_SERVICE))
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "rift:send");
        lock.acquire(Logic.MAX_AGE + Logic.MINUTE);
        try {
            if (store.secret().isEmpty()) { store.add("ยังไม่ได้ใส่รหัสลับ จึงไม่ได้ส่ง"); return; }
            boolean told = false;
            while (true) {
                long age = SystemClock.elapsedRealtime() - seenAt;
                if (age > Logic.MAX_AGE) { store.add("ส่งไม่สำเร็จ: เว็บไม่ตอบภายในเวลา"); return; }
                try {
                    Site r = Site.post(store.secret(), Logic.body(Config.BOSS_ID, age));
                    if (r.status < 500) { store.add(describe(r)); return; }
                } catch (Exception e) { /* no network or timeout: try again */ }
                if (!told) { store.add("เว็บยังไม่ตอบ กำลังลองใหม่"); told = true; }
                SystemClock.sleep(10_000);
            }
        } finally {
            if (lock.isHeld()) lock.release();
        }
    }

    private static String describe(Site r) {
        if (r.status == 401) return "ส่งไม่สำเร็จ: รหัสลับไม่ถูกต้อง";
        if (r.status == 404) return "ส่งไม่สำเร็จ: ไม่พบมัลลุคในเซิร์ฟที่เลือก";
        if (r.status != 200) return "ส่งไม่สำเร็จ: เว็บตอบ " + r.status;
        if (r.data.optBoolean("ignored")) return "disabled".equals(r.data.optString("reason"))
                ? "เว็บไม่รับ: สวิตช์ในแท็บ Rift ปิดอยู่" : "เว็บไม่รับ: ต้องเลือกเซิร์ฟใหม่ในแท็บ Rift";
        if (r.data.optBoolean("unchanged")) return "รอบนี้ถูกตั้งดันเปิดไปแล้ว";
        return "✅ ส่งสำเร็จ ตั้งดันเปิดแล้ว";
    }
}
