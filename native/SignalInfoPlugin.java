package il.antennamap.app;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.telephony.CellInfo;
import android.telephony.CellInfoLte;
import android.telephony.CellInfoNr;
import android.telephony.CellSignalStrengthLte;
import android.telephony.CellSignalStrengthNr;
import android.telephony.TelephonyManager;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.List;

/**
 * קורא עוצמת אות (RSRP) ודור רשת (4G/5G) של התא הרשום כרגע.
 * דורש הרשאת מיקום (שכבר מתבקשת עבור מדידת המיקום). לא דורש READ_PHONE_STATE.
 * הערה: ברשתות 5G NSA התא הרשום הוא לרוב LTE (עוגן), ולכן ידווח 4G.
 */
@CapacitorPlugin(name = "SignalInfo")
public class SignalInfoPlugin extends Plugin {

    @PluginMethod
    public void getSignal(PluginCall call) {
        JSObject out = new JSObject();
        try {
            Context ctx = getContext();
            boolean fine = ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
            if (!fine) {
                out.put("ok", false);
                out.put("reason", "no_permission");
                call.resolve(out);
                return;
            }
            TelephonyManager tm = (TelephonyManager) ctx.getSystemService(Context.TELEPHONY_SERVICE);
            if (tm == null) {
                out.put("ok", false);
                out.put("reason", "no_telephony");
                call.resolve(out);
                return;
            }
            List<CellInfo> cells = tm.getAllCellInfo();
            Integer lteRsrp = null;
            Integer nrRsrp = null;
            if (cells != null) {
                for (CellInfo ci : cells) {
                    if (!ci.isRegistered()) continue;
                    if (ci instanceof CellInfoLte) {
                        CellSignalStrengthLte s = ((CellInfoLte) ci).getCellSignalStrength();
                        int v = s.getRsrp();
                        if (v != Integer.MAX_VALUE && v < 0) lteRsrp = v;
                    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && ci instanceof CellInfoNr) {
                        CellSignalStrengthNr s = (CellSignalStrengthNr) ((CellInfoNr) ci).getCellSignalStrength();
                        int v = s.getSsRsrp();
                        if (v != Integer.MAX_VALUE && v < 0) nrRsrp = v;
                    }
                }
            }
            out.put("ok", true);
            if (nrRsrp != null) {
                out.put("tech", "5G");
                out.put("rsrp", nrRsrp.intValue());
            } else if (lteRsrp != null) {
                out.put("tech", "4G");
                out.put("rsrp", lteRsrp.intValue());
            } else {
                out.put("tech", JSObject.NULL);
                out.put("rsrp", JSObject.NULL);
            }
            call.resolve(out);
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("reason", "error");
            out.put("message", String.valueOf(t.getMessage()));
            call.resolve(out);
        }
    }
}
