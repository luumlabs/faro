package com.faro.mobile;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override public void onCreate(Bundle state) {
        registerPlugin(FaroSecurePlugin.class);
        registerPlugin(FaroTailscalePlugin.class);
        super.onCreate(state);
    }
}
