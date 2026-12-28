package com.oney.WebRTCModule;

import org.junit.Test;
import static org.junit.Assert.assertEquals;

public final class ScreenPullPacerTest {
    private static final long MS = 1_000_000L;

    @Test public void onlySpendsBufferedHeadroom() {
        ScreenPullPacer pacer = new ScreenPullPacer(48_000, 4_320);
        assertEquals(0, pacer.delayNs(1 * MS, 0, 0));
        assertEquals(0, pacer.delayNs(2 * MS, 30 * 48, 0));
        assertEquals(3 * MS, pacer.delayNs(3 * MS, 33 * 48, 0));
        assertEquals(10 * MS, pacer.delayNs(6 * MS, 60 * 48, 0));
        assertEquals(0, pacer.delayNs(8 * MS, -1, 0));
        assertEquals(0, pacer.delayNs(9 * MS, 4_321, 0));
    }

    @Test public void shortDeviceBuffersAreNeverPaced() {
        ScreenPullPacer pacer = new ScreenPullPacer(48_000, 960);
        for (int i = 0; i < 50; i++) assertEquals(0, pacer.delayNs(i * MS, 960, 0));
    }

    @Test public void aBlockingWriteConsumesTheWaitAndThereIsNoCatchUpBurst() {
        ScreenPullPacer pacer = new ScreenPullPacer(44_100, 4_410);
        assertEquals(10 * MS, pacer.delayNs(MS, 4_410, 0));
        assertEquals(4 * MS, pacer.delayNs(17 * MS, 4_410, 0));
        assertEquals(0, pacer.delayNs(31 * MS, 4_410, 0));
        assertEquals(10 * MS, pacer.delayNs(150 * MS, 4_410, 0));
    }

    @Test public void anUnderrunBacksOffAndIncreasesTheReserve() {
        ScreenPullPacer pacer = new ScreenPullPacer(8_000, 720);
        assertEquals(10 * MS, pacer.delayNs(MS, 480, 2));
        assertEquals(0, pacer.delayNs(11 * MS, 480, 3));
        assertEquals(0, pacer.delayNs(2000 * MS, 480, 3));
        assertEquals(5 * MS, pacer.delayNs(2011 * MS, 360, 3));
        pacer.reset();
        assertEquals(0, pacer.delayNs(2020 * MS, 320, 4));
    }
}
