package com.oney.WebRTCModule;

import org.junit.Test;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public final class ScreenRefreshTest {
    private static final long MS = 1_000_000L;

    @Test public void onlyStalledPublishedFramesCanTriggerAnInputRefresh() {
        CoveScreenRenderStats.Counter counter = new CoveScreenRenderStats.Counter();
        assertFalse(counter.claimRefresh(200 * MS, true));
        counter.presented(250 * MS);
        assertFalse(counter.claimRefresh(409 * MS, true));
        assertTrue(counter.claimRefresh(410 * MS, true));
        assertFalse(counter.claimRefresh(2409 * MS, true));
        assertTrue(counter.claimRefresh(2410 * MS, true));
    }

    @Test public void aSecondLossCanRecoverSoonAfterFramesResume() {
        CoveScreenRenderStats.Counter counter = new CoveScreenRenderStats.Counter();
        counter.presented(100 * MS);
        assertTrue(counter.claimRefresh(300 * MS, true));
        for (int i = 0; i < 4; ++i) counter.presented((500 + 33 * i) * MS);
        assertFalse(counter.claimRefresh(899 * MS, true));
        assertTrue(counter.claimRefresh(900 * MS, true));
        assertFalse(counter.claimRefresh(1500 * MS, false));
    }
}
