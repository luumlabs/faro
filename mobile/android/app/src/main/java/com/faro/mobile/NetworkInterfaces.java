package com.faro.mobile;

import android.net.ConnectivityManager;
import android.net.LinkProperties;
import com.getcapacitor.JSObject;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.util.Collections;
import org.json.JSONArray;

final class NetworkInterfaces {
    static void addTo(JSObject options, ConnectivityManager manager) throws Exception {
        JSONArray interfaces = new JSONArray();
        for (NetworkInterface net : Collections.list(NetworkInterface.getNetworkInterfaces())) {
            JSObject item = new JSObject();
            item.put("name", net.getName()); item.put("index", net.getIndex());
            item.put("mtu", net.getMTU()); item.put("up", net.isUp()); item.put("loopback", net.isLoopback());
            item.put("multicast", net.supportsMulticast());
            JSONArray addresses = new JSONArray();
            for (InterfaceAddress address : net.getInterfaceAddresses()) {
                if (address.getAddress() == null) continue;
                String ip = address.getAddress().getHostAddress();
                int zone = ip.indexOf('%');
                addresses.put((zone < 0 ? ip : ip.substring(0, zone)) + "/" + address.getNetworkPrefixLength());
            }
            item.put("addresses", addresses); interfaces.put(item);
        }
        LinkProperties active = manager.getLinkProperties(manager.getActiveNetwork());
        options.put("interfaces", interfaces);
        options.put("defaultRoute", active == null ? "" : active.getInterfaceName());
    }
}
