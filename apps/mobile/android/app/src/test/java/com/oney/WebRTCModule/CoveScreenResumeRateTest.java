package com.oney.WebRTCModule;

import static org.junit.Assert.*;
import org.junit.Test;

public class CoveScreenResumeRateTest {
    private CoveScreenResumeRate idle() {
        CoveScreenResumeRate rate = new CoveScreenResumeRate();
        rate.update(1000, 20, 200000, 5_000_000, 0, .030, 0);
        assertTrue(rate.update(2000, 42, 550000, 4_000_000, 0, .040, 0));
        assertTrue(rate.update(3000, 42, 550000, 50000, 0, .040, 0));
        assertTrue(rate.update(4100, 42, 550000, Double.NaN, 0, .040, 0));
        return rate;
    }

    @Test public void onlyUsesPriorMovingVideoAndCooldownSurvivesRepeatedPauses() {
        CoveScreenResumeRate rate = idle();
        assertEquals(3_800_000, rate.resumed(4500));
        assertEquals(0, rate.resumed(4700));
        rate.update(5500, 80, 590000, 9_000_000, 0, .03, 0);
        assertEquals(0, rate.resumed(5800));
        rate.update(7300, 120, 1070000, 8_000_000, 0, .03, 0);
        rate.update(9200, 120, 1070000, 60000, 0, .03, 0);
        assertEquals(4_200_000, rate.resumed(10500));
    }

    @Test public void congestionUnknownFeedbackAndChangedCountersPreventProbing() {
        for (double[] row : new double[][] {
            {5100,50,0,.2,0}, {5100,50,0,.02,.12}, {5100,50,0,Double.NaN,0},
            {5100,50,1,.02,0}, {5100,1,0,.02,0}, {15100,50,0,.02,0},
        }) {
            CoveScreenResumeRate rate = idle();
            assertFalse(rate.update((long) row[0], row[1], 700000, 50000, row[2], row[3], row[4]));
            assertEquals(0, rate.resumed((long) row[0] + 100));
        }
    }

    @Test public void aDelayedReportStopsTheWindowAndNeedsTwoHealthySamples() {
        CoveScreenResumeRate rate = idle();
        assertFalse(rate.update(5000, 43, 580000, 4_000_000, 0, .400, 0));
        assertEquals(0, rate.resumed(5100));
        assertTrue(rate.update(6100, 43, 580000, Double.NaN, 0, .023, 0));
        assertEquals(0, rate.resumed(6200));
        assertTrue(rate.update(7200, 43, 580000, Double.NaN, 0, .020, 0));
        assertEquals(3_800_000, rate.resumed(7300));
        assertFalse(rate.update(7460, 47, 610000, 4_000_000, 1, .020, 0));
        rate.update(8010, 47, 610000, 4_000_000, 1, .020, 0);
        rate.update(9510, 47, 610000, 4_000_000, 1, .020, 0);
        assertEquals(0, rate.resumed(10510));
    }

    @Test public void staticInitialRefreshCannotUseAnUnconfirmedRate() {
        CoveScreenResumeRate rate = new CoveScreenResumeRate();
        rate.update(1000, 14, 137000, 4_500_000, 0, Double.NaN, Double.NaN);
        assertEquals(0, rate.resumed(1700));
        rate.update(2000, 14, 137000, 4_500_000, 0, .032, 0);
        assertEquals(0, rate.resumed(2200));
        rate.update(3000, 14, 137000, 4_500_000, 0, .022, 0);
        assertEquals(4_200_000, rate.resumed(4800));
        CoveScreenResumeRate silent = new CoveScreenResumeRate();
        for (int i = 1; i <= 5; i++) silent.update(i * 1000L, 0, 0, 5_000_000, 0, .02, 0);
        assertEquals(0, silent.resumed(5500));
    }

    @Test public void noEstimateOnStartupOrLowBitrateOrStaleFeedback() {
        CoveScreenResumeRate rate = new CoveScreenResumeRate();
        assertEquals(0, rate.resumed(100));
        for (int i = 1; i <= 20; ++i)
            rate.update(1000L * i, 25L * i, 150000L * i, i < 8 ? 5_000_000 : 50000, 0, .02, 0);
        assertEquals(0, rate.resumed(22000));
        assertEquals(0, idle().resumed(26000));
    }

    @Test public void movingEstimateNeedsCleanFeedbackAndHasNoRecurringFloor() {
        CoveScreenResumeRate r = new CoveScreenResumeRate();
        assertEquals(0, r.motionProbe(1000, 30, 27, 300000, 5_000_000, 1, .02, 0));
        assertEquals(0, r.motionProbe(2000, 60, 28, 314000, 80_000, 4, .03, .05));
        assertEquals(0, r.motionProbe(3000, 90, 30, 324000, 90_000, 4, .02, 0));
        assertEquals(350_000, r.motionProbe(4000, 120, 31, 340000, 95_000, 4, .022, 0));
        assertEquals(0, r.motionProbe(5000, 150, 32, 360000, 200_000, 4, .02, 0));
        assertEquals(0, r.motionProbe(6000, 180, 33, 380000, 300_000, 4, .02, 0));
        assertEquals(0, r.resumed(6001));
    }

    @Test public void noMotionProbeForIdleSourceHealthyFpsOrUnconfirmedNetwork() {
        for (int variant = 0; variant < 7; variant++) {
            CoveScreenResumeRate r = new CoveScreenResumeRate();
            for (int i = 1; i <= 8; ++i)
                assertEquals(0, r.motionProbe(i * 1000L, (variant == 0 ? 1 : 30) * i,
                    (variant == 1 ? 30 : 2) * i, variant == 6 ? 500000 : i * 10000,
                    variant == 2 ? 2000000 : 160000, variant == 3 ? i : 0,
                    variant == 4 ? .16 : .04, variant == 5 ? Double.NaN : 0));
        }
    }

    @Test public void recoveryUsesRecentMotionOnlyAfterHealthyReports() {
        CoveScreenResumeRate r = new CoveScreenResumeRate();
        assertEquals(0, r.motionProbe(1000, 30, 30, 1250000, 10_000_000, 1, .020, 0));
        assertEquals(0, r.motionProbe(2000, 60, 60, 2500000, 10_000_000, 1, .020, 0));
        assertEquals(0, r.motionProbe(3000, 90, 68, 2560000, 480_000, 2, .025, 0));
        assertFalse(r.verifyingMotion());
        assertEquals(0, r.motionProbe(4000, 120, 76, 2620000, Double.NaN, 2, .022, 0));
        assertTrue(r.verifyingMotion());
        assertEquals(1_920_000, r.motionProbe(4500, 135, 80, 2650000, Double.NaN, 2, .022, 0));
        assertFalse(r.verifyingMotion());
        assertEquals(0, r.motionProbe(5500, 165, 88, 2710000, 480_000, 2, .022, 0));
    }

    @Test public void noRestartFromStaleThroughputOrWhenOutputIsStillDense() {
        CoveScreenResumeRate r = new CoveScreenResumeRate();
        for (int n = 1; n <= 3; n++)
            assertEquals(0, r.motionProbe(n * 1000L, 30*n, 30*n, 500000*n, 4_000_000, 0, .02, 0));
        for (int n = 16; n <= 20; n++)
            assertEquals(0, r.motionProbe(n * 1000L, 30*n, 6*n, 3000000+n*50000, Double.NaN, 0, .02, 0));
        for (int n = 21; n <= 25; n++)
            assertEquals(0, r.motionProbe(n * 1000L, 30*n, 6*n, 3000000+n*250000, 550_000, 0, .02, 0));
    }
}
