package app.bosstracker.rift;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** After MuMu restarts Android may leave the listener unbound (18/12: missed two Maluk openings). Ask for it again. */
public class BootReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        if (!Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        new Store(context).add("เปิดเครื่องใหม่: ขอเชื่อมกับแจ้งเตือนอีกครั้ง");
        PurpleListener.rebind(context);
    }
}
