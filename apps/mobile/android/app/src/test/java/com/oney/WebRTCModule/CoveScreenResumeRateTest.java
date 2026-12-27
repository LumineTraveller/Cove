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
}
