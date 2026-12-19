package app.bosstracker.rift;

import java.util.Locale;

/** Pure rules, no Android classes, so they can be tested on the PC. Times are milliseconds. */
final class Logic {
    static final long MINUTE = 60_000L;
    static final long MAX_AGE = 8 * MINUTE;  // the site accepts at most 10 minutes of delay
    static final long BACKLOG = 3 * MINUTE;  // after a start or a pause PURPLE delivers old notifications late
    static final long REPEAT = 20 * MINUTE;

    private Logic() {}

    static boolean isMalukOpened(String pkg, String text) {
        if (!Config.PURPLE.equals(pkg) || text == null) return false;
        return (text.contains("มัลลุค") && text.contains("ปรากฏ")) || text.toLowerCase(Locale.ROOT).contains("maluk");
    }

    /** Android delivers every notification still in the list again whenever it regroups them; the post time stays. */
    static boolean isOld(long now, long postedAt) {
        return now - postedAt > BACKLOG;
    }

    /** null = send it, otherwise why not. sinceBoot and quietUntil use the time since boot. */
    static String skipReason(long sinceBoot, long quietUntil) {
        if (sinceBoot < BACKLOG) return "เพิ่งเปิดเครื่อง: อาจเป็นแจ้งเตือนเก่า ไม่ส่ง";
        if (sinceBoot < quietUntil) return "เพิ่งกลับมาออนไลน์: อาจเป็นแจ้งเตือนเก่า ไม่ส่ง";
        return null;
    }

    /** A fresh signal sends only boss_id, so "PURPLE late by (sec)" on the site still applies. */
    static String body(int bossId, long age) {
        if (age <= MINUTE) return "{\"boss_id\":" + bossId + "}";
        return String.format(Locale.ROOT, "{\"boss_id\":%d,\"delay_min\":%.2f}", bossId, age / (double) MINUTE);
    }
}
