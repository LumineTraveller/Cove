using System;
using System.Threading;
using Clock = ScreenAudioLoopback.SamplePosition;

internal static class ScreenAudioClockTests {
    private const ulong Tick = 100000;
    private const ulong Start = 320000000000;
    private static int checks;

    private static void Check(bool ok) {
        if (!ok) throw new Exception("Audio clock check " + checks);
        ++checks;
    }

    private static Clock Running(out ulong stamp, out ulong end) {
        var clock = new Clock();
        for (uint i = 0; i <= 32; ++i) {
            ulong t = Start + i * Tick;
            Check(clock.WaitMs(t) == Timeout.Infinite);
            Check(clock.Advance(0, t, 480, true, t + Tick) == 480UL * i);
        }
        stamp = Start + 32 * Tick;
        end = 480 * 33;
        return clock;
    }

    private static int Main() {
        ulong stamp, end, packet;
        var clock = Running(out stamp, out end);
        Check(clock.WaitMs(stamp + Tick) == 24);
        Check(!clock.Idle(stamp + 3 * Tick + 34999, out packet));
        // A read held by the scheduler must not move the sample clock.
        Check(clock.Advance(0, stamp + Tick, 480, true, stamp + 5 * Tick) == end);
        Check(clock.WaitMs(stamp + 5 * Tick) == Timeout.Infinite);

        clock = Running(out stamp, out end);
        for (int i = 0; i < 29; ++i) {
            ulong now = stamp + (ulong)(3 + i) * Tick + 35000;
            Check(clock.Idle(now, out packet) && packet == end + 480UL * (ulong)i);
            Check(!clock.Idle(now, out packet));
        }
        // A 300 ms gap. 29 complete periods are already on the wire.
        stamp += 31 * Tick;
        Check(clock.Advance(0, stamp, 480, true, stamp + Tick) == end + 30 * 480);
        Check(clock.Advance(0, stamp + Tick, 480, true, stamp + 2 * Tick) == end + 31 * 480);

        clock = Running(out stamp, out end);
        stamp += Tick + 246910;
        Check(clock.Advance(0, stamp, 480, true, stamp + Tick) == end + 2 * 480);
        stamp += Tick + 52640;
        Check(clock.Advance(0, stamp, 480, true, stamp + Tick) == end + 3 * 480);
        stamp += Tick + 220480;
        Check(clock.Advance(0, stamp, 480, true, stamp + Tick) == end + 7 * 480);

        clock = Running(out stamp, out end);
        Check(!clock.Idle(stamp + 10 * Tick, out packet));
        Check(clock.WaitMs(stamp + 12 * Tick) == Timeout.Infinite);
        Check(clock.Advance(0, stamp + 7 * Tick, 480, true, stamp + 8 * Tick) == end);
        Check(clock.Advance(0, stamp + 9 * Tick, 480, false, stamp + 10 * Tick) == end + 480);
        Check(clock.WaitMs(stamp + 10 * Tick) == Timeout.Infinite);

        clock = Running(out stamp, out end);
        Check(clock.Advance(0, stamp - Tick, 480, true, stamp) == end);
        Check(clock.WaitMs(stamp) == Timeout.Infinite);
        Check(clock.Advance(0, stamp + Tick, 240, true, stamp + 2 * Tick) == end + 480);
        Check(clock.WaitMs(stamp + 3 * Tick) == Timeout.Infinite);

        clock = Running(out stamp, out end);
        Check(clock.Idle(stamp + 4 * Tick, out packet));
        // A device returning older data after a proven empty queue no
        // longer qualifies for proactive silence, even after a full probe.
        for (uint i = 1; i < 68; ++i) {
            ulong t = stamp + i * Tick;
            Check(clock.Advance(0, t, 480, true, t + Tick) == end + i * 480);
            Check(clock.WaitMs(t + Tick) == Timeout.Infinite);
        }

        clock = new Clock();
        Check(clock.Advance(900, Start, 480, true, Start + Tick) == 0);
        Check(clock.Advance(1620, Start + Tick, 480, true, Start + 2 * Tick) == 720);
        Check(clock.Advance(1900, Start + Tick, 480, true, Start + 3 * Tick) == 1200);
        Check(clock.WaitMs(Start + 10 * Tick) == Timeout.Infinite);
        Console.WriteLine("Audio clock assertions passed: " + checks);
        return 0;
    }
}
