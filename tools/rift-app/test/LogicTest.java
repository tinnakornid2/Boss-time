package app.bosstracker.rift;

public class LogicTest {
    static void check(boolean ok, String what) { if (!ok) throw new AssertionError(what); System.out.println("ok " + what); }
    public static void main(String[] a) {
        String maluk = "รอยแยกปราสาทของมัลลุคได้ปรากฏ";
        check(Logic.isMalukOpened(Config.PURPLE, maluk), "Thai text");
        check(Logic.isMalukOpened(Config.PURPLE, "Maluk's rift has appeared"), "English text");
        check(!Logic.isMalukOpened("com.other", maluk), "other app");
        check(!Logic.isMalukOpened(Config.PURPLE, "กำลังถูกโจมตี") && !Logic.isMalukOpened(Config.PURPLE, null), "other text");
        check(Logic.skipReason(59_000, 0) != null, "right after a start");
        check(Logic.skipReason(600_000, 700_000) != null, "right after a pause");
        check(Logic.skipReason(800_000, 700_000) == null, "normal");
        // 17/12: posted 03:22:25, delivered again 03:42, 04:35, 05:22 and 06:59; the last one opened a false run.
        long posted = 1797452545095L;
        check(!Logic.isOld(posted + 1_500, posted), "just posted");
        check(Logic.isOld(1797465548000L, posted), "delivered again hours later");
        check(!Logic.isOld(posted - 5_000, posted), "clock set back");
        check(Logic.body(269, 5000).equals("{\"boss_id\":269}"), "fresh body");
        check(Logic.body(269, 180_000).equals("{\"boss_id\":269,\"delay_min\":3.00}"), "late body");
    }
}
