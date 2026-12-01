package io.github.xjogger.fakekomga115.shell;

import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class CellularNetworkGuardTest {
    @Test
    public void treatsCellularAndMeteredConnectionsAsMetered() {
        assertTrue(CellularNetworkGuard.isMeteredFromFlags(false, true, true, false));
        assertTrue(CellularNetworkGuard.isMeteredFromFlags(false, true, true, true));
        assertTrue(CellularNetworkGuard.isMeteredFromFlags(true, true, false, true));
        assertTrue(CellularNetworkGuard.isMeteredFromFlags(false, false, false, true));
        assertTrue(CellularNetworkGuard.isMeteredFromFlags(false, false, false, false));
    }

    @Test
    public void allowsUnmeteredWifiEthernetAndOtherUnmeteredTransports() {
        assertFalse(CellularNetworkGuard.isMeteredFromFlags(false, true, false, true));
        assertFalse(CellularNetworkGuard.isMeteredFromFlags(false, true, false, false));
    }
}
