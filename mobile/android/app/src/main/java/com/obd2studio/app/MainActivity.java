package com.obd2studio.app;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ElmTcpPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
