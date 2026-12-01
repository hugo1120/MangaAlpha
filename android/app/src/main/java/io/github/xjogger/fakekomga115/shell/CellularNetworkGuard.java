package io.github.xjogger.fakekomga115.shell;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;

public final class CellularNetworkGuard {
    private CellularNetworkGuard() {}

    public static boolean isMetered(Context context) {
        ConnectivityManager manager = context.getSystemService(ConnectivityManager.class);
        if (manager == null) return false;
        Network network = manager.getActiveNetwork();
        NetworkCapabilities caps = network == null ? null : manager.getNetworkCapabilities(network);
        boolean activeMetered = manager.isActiveNetworkMetered();
        if (caps == null) return activeMetered;
        return isMeteredFromFlags(
                activeMetered,
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED),
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR),
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                        || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET));
    }

    public static boolean isMeteredFromFlags(boolean activeMetered, boolean hasNotMeteredCapability,
            boolean hasCellularTransport, boolean hasWifiOrEthernet) {
        if (hasWifiOrEthernet && !hasCellularTransport && hasNotMeteredCapability) return activeMetered;
        return activeMetered || !hasNotMeteredCapability || hasCellularTransport;
    }
}
