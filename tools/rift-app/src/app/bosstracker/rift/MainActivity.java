package app.bosstracker.rift;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.provider.Settings;
import android.text.InputType;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

public class MainActivity extends Activity {
    private static final int GOOD = Color.rgb(74, 222, 128), BAD = Color.rgb(248, 113, 113), TEXT = Color.rgb(244, 244, 245), DIM = Color.rgb(170, 170, 180);
    private Store store;
    private TextView access, secretState, log;
    private Button accessButton, check;
    private EditText secret;
    private final SharedPreferences.OnSharedPreferenceChangeListener changed = (p, k) -> runOnUiThread(this::refresh);

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        store = new Store(this);
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setPadding(dp(20), dp(20), dp(20), dp(20));
        add(page, label("Maluk Signal", 24, TEXT, true), 0);
        add(page, label("เมื่อ PURPLE แจ้งว่ารอยแยกของมัลลุคปรากฏ แอปนี้จะตั้งดันเปิดให้ในเว็บ เซิร์ฟที่ใช้เลือกในเว็บ: ตั้งค่า → Rift", 14, DIM, false), 4);

        LinearLayout one = card(page);
        add(one, access = label("", 16, TEXT, true), 0);
        accessButton = button("เปิดสิทธิ์อ่านแจ้งเตือน");
        accessButton.setOnClickListener(v -> startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)));
        add(one, accessButton, 8);

        LinearLayout two = card(page);
        add(two, secretState = label("", 16, TEXT, true), 0);
        secret = new EditText(this);
        secret.setHint("วางรหัสลับที่นี่");
        secret.setHintTextColor(DIM);
        secret.setTextColor(TEXT);
        secret.setSingleLine(true);
        secret.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        add(two, secret, 4);
        check = button("บันทึกและตรวจสอบ");
        check.setOnClickListener(v -> check());
        add(two, check, 8);

        LinearLayout three = card(page);
        add(three, label("ประวัติล่าสุด", 16, TEXT, true), 0);
        add(three, log = label("", 14, DIM, false), 6);

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.rgb(15, 13, 20));
        scroll.setFitsSystemWindows(true);
        scroll.addView(page);
        setContentView(scroll);
    }

    @Override protected void onResume() {
        super.onResume();
        store.listen(changed);
        // Allowed but not connected (it stayed that way after a restart on 18/12): ask Android again.
        if (allowed() && !PurpleListener.connected) {
            store.add("ยังไม่ได้เชื่อมกับแจ้งเตือน: ขอเชื่อมอีกครั้ง");
            PurpleListener.rebind(this);
        }
        refresh();
    }
    @Override protected void onPause() { store.unlisten(changed); super.onPause(); }

    private boolean allowed() {
        String list = Settings.Secure.getString(getContentResolver(), "enabled_notification_listeners");
        return list != null && list.contains(new ComponentName(this, PurpleListener.class).flattenToString());
    }

    private void refresh() {
        boolean ok = allowed();
        access.setText(!ok ? "ยังไม่ได้เปิดสิทธิ์อ่านแจ้งเตือน" : PurpleListener.connected ? "กำลังเฝ้าแจ้งเตือน PURPLE" : "เปิดสิทธิ์แล้ว กำลังเริ่มทำงาน…");
        access.setTextColor(ok ? GOOD : BAD);
        accessButton.setText(ok ? "ตั้งค่าสิทธิ์" : "เปิดสิทธิ์อ่านแจ้งเตือน");
        boolean has = !store.secret().isEmpty();
        secretState.setText(has ? "ใส่รหัสลับแล้ว" : "ยังไม่ได้ใส่รหัสลับ");
        secretState.setTextColor(has ? GOOD : BAD);
        secret.setHint(has ? "วางรหัสใหม่ถ้าต้องการเปลี่ยน" : "วางรหัสลับที่นี่");
        log.setText(store.log().isEmpty() ? "ยังไม่มี" : store.log());
    }

    /** boss_id -1 exists on no server: this checks the secret and the switch, and marks nothing. */
    private void check() {
        String typed = secret.getText().toString().trim();
        String value = typed.isEmpty() ? store.secret() : typed;
        if (value.isEmpty()) { secret.setError("ใส่รหัสลับก่อน"); return; }
        check.setEnabled(false);
        new Thread(() -> {
            String result;
            boolean valid = false;
            try {
                Site r = Site.post(value, Logic.body(-1, 0));
                valid = r.status == 404 || r.status == 200;
                if (r.status == 401) result = "รหัสลับไม่ถูกต้อง";
                else if (!valid) result = "เว็บตอบ " + r.status + " ลองใหม่อีกครั้ง";
                else if ("disabled".equals(r.data.optString("reason"))) result = "รหัสถูกต้อง แต่สวิตช์ในเว็บยังปิดอยู่ (ตั้งค่า → Rift)";
                else if (r.data.optBoolean("ignored")) result = "รหัสถูกต้อง แต่ต้องเลือกเซิร์ฟในเว็บใหม่ (ตั้งค่า → Rift)";
                else result = "รหัสถูกต้อง พร้อมใช้งาน";
            } catch (Exception e) {
                result = "ต่อเว็บไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองใหม่";
            }
            if (valid) store.saveSecret(value);
            store.add("ตรวจสอบ: " + result);
            boolean clear = valid;
            runOnUiThread(() -> { if (clear) secret.setText(""); check.setEnabled(true); refresh(); });
        }).start();
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    private TextView label(String text, int size, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(size);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }

    private Button button(String text) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextColor(Color.WHITE);
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(Color.rgb(109, 40, 217));
        shape.setCornerRadius(dp(10));
        b.setBackground(shape);
        return b;
    }

    private LinearLayout card(LinearLayout page) {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setPadding(dp(16), dp(14), dp(16), dp(14));
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(Color.rgb(28, 25, 36));
        shape.setCornerRadius(dp(14));
        c.setBackground(shape);
        add(page, c, 16);
        return c;
    }

    private void add(LinearLayout parent, View view, int top) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        p.topMargin = dp(top);
        parent.addView(view, p);
    }
}
