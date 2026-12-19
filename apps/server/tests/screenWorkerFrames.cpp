#include "../native/screen-worker/EnhancementFrames.hpp"
#include "../native/screen-worker/Av1Sequence.hpp"
#include "../native/screen-worker/Av1NackClock.hpp"
#include "../native/screen-worker/Av1Delivery.hpp"
#include "../native/screen-worker/Av1LayerOpportunity.hpp"
#include "../native/screen-worker/UdpReceiveBatch.hpp"
#include <cassert>
#include <vector>

static void verifyAv1Delivery() {
  cove::Av1Delivery proof;
  const auto feed = [&](unsigned n, std::uint64_t shift, unsigned skew=0, bool batched=false) {
    for (unsigned i = 0; i <= n; ++i) {
      const auto seq = static_cast<std::uint16_t>(65500u + i);
      const auto sent = shift + 2*i;
      proof.sent(seq, 1000, sent);
      const auto at = (batched ? shift + 215 : shift + 20 + i/10 * 20);
      proof.feedback(seq, true, 50000 + 8*i + skew*i/100, at);
    }
  };
  // 100 packet spacings in 200 ms, with the transport sequence wrapping.
  feed(100, 1000);
  assert(proof.measured(1220) == 4'000'000);
  // Protect only a decodable current layer. The measured rate does
  // not pay for further upgrades, another subscriber, or a higher cap.
  const auto floor = [&](unsigned max, unsigned extra) {
    return proof.retained(1220, 500'000, max, 2'700'000, extra);
  };
  assert(floor(0, 0) == 2'700'000);
  assert(floor(0, 1'300'000) == 4'000'000);
  assert(floor(0, 1'300'001) == 2'700'000);
  assert(floor(3'999'999, 1'300'000) == 2'700'000);
  assert(floor(2'699'999, 0) == 500'000);
  assert(proof.retained(1220, 0, 0, 500'000, 0) == 0);
  assert(proof.retained(1220, 1, 0, 0, 500'000) == 1);
  assert(proof.retained(1220, 1, 0, 0xfffffff0u, 200) == 1);
  assert(proof.retained(1220, 8'000'000, 0, 2'700'000, 0) == 8'000'000);
  // A repeated report must neither double the rate nor refresh its timestamp.
  proof.feedback(64, true, 50800, 1325);
  assert(proof.measured(1356) == 0);
  proof.applied(true);
  assert(!proof.withdraw(1325));
  proof.sent(65, 1100, 1330);
  proof.feedback(65, false, 0, 1357);
  assert(proof.withdraw(1357));
  assert(!proof.withdraw(1357));
  assert(proof.measured(1357) == 0);
  proof.reset();
  // Use the smaller of the measured transmit and receive rates.
  feed(100, 2000, 40);
  assert(proof.measured(2220) == 3'809'523);
  proof.reset();
  feed(100, 3000, 80);
  assert(proof.measured(3220) == 0);
  proof.reset();
  feed(100, 4000, 0, true);
  assert(proof.measured(4215) == 0);
  proof.reset();
  feed(99, 5000);
  assert(proof.measured(5220) == 0);
  proof.sent(64, 1000, 5200);
  proof.feedback(64, true, 50800, 5620);
  assert(proof.measured(5620) == 0);
  proof.reset();
  proof.applied(true);
  feed(500, 6000, 32);
  assert(proof.withdraw(7020));
  assert(proof.measured(7020) == 0); // slow but continuous queue growth
  proof.reset();
  feed(100, 8000);
  proof.applied(true);
  proof.sent(65, 1000, 8202);
  proof.feedback(65, true, 50895, 8245);
  assert(proof.withdraw(8245));
  assert(!proof.withdraw(8246));
  proof.reset();
  feed(100, 0xffffff98u);
  assert(proof.measured(0xffffff98ull + 220) == 4'000'000);
  proof.reset();
  assert(proof.measured(0xffffff98ull + 220) == 0);
  // Unconfirmed data, a single ACK, or ten reports for audio alone carry
  // no credit. A lapped history slot cannot be claimed by its old ID.
  for (unsigned i = 0; i < 220; ++i) {
    proof.sent(4096 + i, 1150, 6100+i);
    proof.feedback(i, true, 12000+4*i, 6150+i);
  }
  assert(proof.measured(6370) == 0);
  // Coalesced delivery. The first packet is 20 ms late, but the
  // entire train arrived on time by the end of the same feedback.
  proof.reset();
  feed(100, 10000);
  proof.applied(true);
  proof.sent(65, 1000, 10202);
  proof.feedback(65, true, 50888, 10260);
  assert(!proof.measured(10260));
  for (unsigned i=2; i<=16; ++i) {
    proof.sent(64+i, 1000, 10200+2*i);
    proof.feedback(64+i, true, 50800+std::max(88u, i*8), 10260);
  }
  assert(!proof.withdraw(10260));
  assert(proof.measured(10260)==4'000'000);
  // A queue still present at the end of the report, even if small,
  // must relinquish protection immediately. So must any missing packet.
  for (unsigned mode : { 0u, 1u, 2u, 3u }) {
    proof.reset();
    feed(100, 11000);
    proof.applied(true);
    for (unsigned i=1; i<=12; ++i) {
      proof.sent(64+i, 1000, 11200+2*i);
      const auto growing = 8*i + 80;
      const auto coalesced = std::max(88u, 8*i);
      const auto delay = mode==0 ? growing : mode==1 ? coalesced :
        mode==2 ? std::max(88u, 8*i+28) : std::max(172u, 8*i);
      proof.feedback(64+i, !(mode==1 && i==5), 50800+delay, 11290);
    }
    assert(proof.withdraw(11290));
    assert(!proof.measured(11290));
    assert(!proof.withdraw(11290));
  }
}

static void verifyAv1LayerBudget() {
  cove::Av1LayerOpportunity budget;
  constexpr auto base = 2'200'000u, extra = 1'300'000u;
  auto check = [&](unsigned ms, std::uint16_t seq, unsigned available = 4'350'000u) {
    return budget.ready(ms, seq, available, base, extra);
  };
  assert(!check(100, 65510));
  assert(!check(164, 65530));
  assert(!check(165, 65510));
  assert(!check(166, 65509));
  assert(check(167, 22));               // independent feedback across a wrap
  assert(!check(288, 33));
  assert(!check(300, 53));
  assert(!check(359, 61));
  assert(check(365, 70));
  assert(!check(620, 74));
  assert(!check(1166, 75));            // throttle even if BWE fluctuates
  assert(!check(1167, 116));
  assert(!check(1238, 130, 4'349'999));
  assert(!check(1320, 158));
  assert(!check(1750, 229));            // stale report
  budget.clear();
  assert(!check(1860, 270));
  assert(!budget.ready(1940, 292, 4'350'000, base, 0));
  assert(!check(2000, 310));
  assert(!budget.ready(2110, 350, 0xffffffffu, 0xfffffff0u, 1000));
  assert(!check(2180, 396));
  assert(check(2245, 500));
}

static void verifyAv1Nacks() {
  cove::Av1NackClock clock;
  assert(!clock.active());
  assert(clock.observe(0, 1'000'750, 65'530, 24) == 0);
  assert(!clock.arm(1'000, 10, 40, 1, false));
  clock.enable();
  // sub-ms round trips, an actual zero and absent or inconsistent reports
  assert(clock.observe(0, 1'000'750, 65'530, 24) == 1);
  assert(clock.observe(0, 1'000'750, 0, 24) == 0);
  assert(clock.observe(0, 1'000'750, 65'530, 0) == 0);
  assert(clock.observe(0, 1'000'750, 65'530, 55) == 0);
  assert(clock.observe(0, 1'000'750, 65'530, 56) == 0);
  assert(clock.observe(0, 65'536'000'750, 0xfffffff0, 48) == 1);
  assert(clock.observe(25, 1'000'750, 65'530, 24) == 25);
  clock.reset();
  assert(!clock.arm(1'000, 0, 40, 1, false));
  assert(!clock.arm(1'000, 40, 40, 1, false));
  assert(!clock.arm(1'000, 10, 40, 0, false));
  assert(!clock.arm(1'000, 10, 40, 4, false));
  assert(!clock.arm(1'000, 10, 40, 1, true));
  assert(clock.arm(1'000, 10, 40, 1, false));
  assert(clock.pending(1'009));
  assert(clock.wait(1'009,1,0,0,1'000,10) == 1);
  assert(clock.wait(1'010,1,1,1'010,1'000,10) == 30);
  assert(!clock.pending(1'040));
  assert(clock.wait(1'040,1,1,1'010,1'000,10) == 0);
  assert(clock.wait(1'041,1,1,1'010,1'000,10) == 0);

  // Fast RTCP reports alone cannot move up a retry.
  assert(clock.observe(0, 1'000'750, 65'530, 24) == 1);
  assert(clock.observe(0, 2'000'750, 131'066, 24) == 1);
  assert(clock.arm(2'000,10,40,1,false));
  assert(clock.wait(2'010,1,1,2'010,2'000,10) == 30);
  assert(clock.wait(2'011,0,0,0,0,10) == 0);
  clock.delivered(2'011,2'010);
  assert(clock.arm(2'100,10,40,1,false));
  assert(clock.wait(2'110,1,1,2'110,2'100,10) == 30);
  clock.delivered(2'113,2'110);
  assert(clock.wait(2'114,0,0,0,0,10) == 0);

  assert(clock.arm(2'200,10,40,1,false));
  assert(clock.wait(2'211,1,1,2'211,2'200,10) == 16);
  assert(clock.wait(2'226,1,1,2'211,2'200,10) == 1);
  assert(clock.wait(2'227,1,1,2'211,2'200,10) == 0);
  assert(clock.arm(2'300,10,40,1,false));
  assert(clock.wait(2'311,1,1,2'311,2'300,10) == 29);
  assert(clock.wait(2'341,1,1,2'311,2'300,10) == 0);

  // More holes or an already retried packet use the ordinary deadline.
  assert(clock.arm(2'800,10,40,1,false));
  assert(clock.wait(2'813,1,1,2'811,2'800,10) == 14);
  assert(clock.wait(2'827,2,0,0,0,10) == 13);
  assert(clock.wait(2'829,1,2,2'811,2'800,10) == 11);
  assert(clock.wait(2'841,2,0,0,0,10) == 0);

  // A delayed media repair overrides a fast RTCP report. A packet issued
  // on receipt of the next sequence can have been sent after the timer.
  clock.delivered(2'865,2'840);
  assert(clock.arm(2'900,10,40,1,false));
  assert(clock.wait(2'916,1,1,2'916,2'900,10) == 40);
  assert(clock.wait(2'940,1,1,2'916,2'900,10) == 16);
  assert(clock.wait(2'956,1,1,2'916,2'900,10) == 0);
  assert(clock.arm(4'600,10,40,1,false));
  assert(clock.wait(4'612,1,1,4'612,4'600,10) == 28);
  clock.reset();
  assert(clock.wait(4'613,1,1,4'612,4'600,10) == 0);

  // 2,048 ticks are 31.25 ms. Wait for the sender's packet-history
  // window instead of spending a NACK it would ignore.
  assert(clock.observe(31, 5'000'000, 325'600, 32) == 31);
  assert(clock.observe(31, 6'000'000, 391'136, 32) == 31);
  assert(clock.arm(6'100,10,40,1,false));
  assert(clock.wait(6'115,1,1,6'115,6'100,10) == 41);
  assert(clock.wait(6'156,1,1,6'115,6'100,10) == 0);
  assert(clock.observe(50, 7'000'000, 455'440, 32) == 50);
  assert(!clock.arm(7'100,10,40,1,false));
  assert(clock.observe(101, 8'000'000, 1, 0) == 101);
  assert(!clock.arm(8'100,10,40,1,false));
  clock.reset();
  assert(clock.arm(8'200,10,40,1,false));
}

static void verifySimpleAv1Refresh() {
  using cove::startsAv1Key;
  using B=std::uint8_t;
  const auto valid=[](const std::vector<B>& in) {return startsAv1Key(in.data(), in.size());};
  const std::vector<B> packet{0x68, 5, 8,0,17,34,51, 0x30,0x14,0x36};
  assert(valid(packet));
  for(std::size_t i=0;i<9;++i)assert(!startsAv1Key(packet.data(),i));
  assert(!startsAv1Key(nullptr,90));
  auto q=packet;
  for(unsigned bit: {1,2,4,8,32,128}) { q=packet; q[0]^=bit; assert(!valid(q)); }
  for(unsigned len: {0,1,2,3,4,6,7,8,9,10,11,12,127,128,129,255}) {
    q=packet; q[1]=B(len); assert(!valid(q));
  }
  for(unsigned header: {0x88,0x0A,0x09,0x30,0}) { q=packet; q[2]=B(header);assert(!valid(q)); }
  for(unsigned header: {0x98,0x19,0x08,0x28,0}) { q=packet; q[7]=B(header);assert(!valid(q)); }
  for (auto h:{0x18, 0x30}){
    q=packet;q[7]=B(h);
    for(unsigned n=0;n<256;++n){ q[8]=B(n);assert(valid(q)==(n>=16&&n<32)); }
  }
  // Key frame preceded by a metadata element.
  assert(valid({0x38,5,8,0,17,34,51, 2,0x28,0x12, 0x18,0x1f}));
  assert(valid({0x08,5,8,0,17,34,51, 2,0x30,0x14}));
  assert(valid({0x68,6,0x0c,0,0,17,34,51, 0x34,0,0x14}));
  assert(!valid({0x68,6,0x0c,8,0,17,34,51, 0x34,0,0x14}));
  assert(!valid({0x68,5,8,8,17,34,51, 0x30,0x14}));
  assert(!valid({0x68,128,128,128,0,8,0,0x30,0x14}));
  assert(!valid({0x18,8,0,0,0,0,0,0,0}));
  cove::Av1Refresh ack;
  constexpr B mid[]{0xd0,1};
  constexpr B tail[]{0x90,1};
  auto start=[&](std::uint32_t stamp){ return ack.packet(stamp,65534,false,packet.data(),packet.size()); };
  assert(!start(53));
  ack.requested(12345);
  assert(!ack.watching(4321) && ack.watching(12345));
  assert(!start(53));
  assert(!ack.packet(53,0,true,tail,2));   // wrap, missing previous packet
  assert(!ack.packet(53,0,true,tail,2));   // duplicate
  assert(!ack.packet(54,65535,false,mid,2));
  assert(ack.packet(53,65535,false,mid,2));
  assert(!ack.watching(12345));
  assert(!ack.packet(53,65535,false,mid,2));
  ack.requested(12345);
  assert(!start(71));
  ack.nextKey();  // another viewer joined partway through
  assert(!ack.packet(71,65535,true,tail,2));
  assert(!start(99));
  assert(!ack.packet(99,65535,true,mid,2)); // marker on a continuation
  assert(!ack.watching(12345));
  ack.requested(555);
  auto whole=packet;
  whole[0]&=~0x40;
  assert(ack.packet(0,0,true,whole.data(),whole.size()));
  ack.requested(444);
  assert(!start(5));
  for (std::uint32_t n=1; n<4096; ++n)
    assert(!ack.packet(5,static_cast<std::uint16_t>(65534+n),false,mid,2));
  assert(!ack.packet(5,4094,true,tail,2));
  ack.requested(777);
  assert(!start(127));
  assert(ack.packet(127,65535,true,tail,2));
  // Receiver feedback must agree with several advancing non-key pictures.
  auto later = [&](std::uint32_t stamp, std::uint64_t time) {
    assert(!ack.packet(stamp, 19, true, tail, 2, time));
  };
  ack.requested(1, 10000, true);
  assert(!ack.retry(1, 10035));
  later(97, 10040);
  for (int i=0; i<8; ++i) later(97, 10140);
  assert(!ack.retry(1, 10180));
  later(105, 10187);
  later(104, 10191);
  assert(!ack.retry(1, 10220));
  later(107, 10230);
  assert(!ack.retry(9, 10240));
  assert(ack.retry(1, 10240));
  assert(ack.waitForEncoder(10240) == 110);
  assert(ack.waitForEncoder(10349) == 1);
  assert(!ack.waitForEncoder(10350));
  assert(!ack.retry(1, 10385));
  ack.requested(1, 10500, true);
  assert(!ack.retry(1, 10540));
  for (int i=0; i<5; ++i) later(200+i, 10810+i);
  assert(!ack.retry(1, 10865));  // cooldown
  auto qualify = [&](bool healthy, bool matching) {
    ack.requested(1, 16000, healthy);
    if (matching) assert(!ack.retry(1, 16033));
    for (int i=0; i<4; ++i) later(300+i,16320+i);
  };
  qualify(false, true);
  assert(!ack.retry(1, 16400));
  qualify(true, false);
  assert(!ack.retry(1, 16400));  // first request
  qualify(true, true);
  assert(!ack.retry(1, 16500));  // paused
  qualify(true, true);
  assert(!start(470));
  ack.nextKey();
  assert(!ack.retry(1, 16400));  // incomplete or still arriving
  qualify(true, true);
  assert(!ack.retry(1, 16701));  // no late acceleration of a stale request
  qualify(true, true);
  assert(ack.retry(1, 16400));
  for (bool repaired : {false, true}) {
    cove::Av1Refresh gap;
    gap.requested(7, 5000, true);
    assert(!gap.packet(11,5,false,packet.data(),packet.size(),5010,true));
    assert(!gap.canRepair(11));
    assert(!gap.packet(11,5,false,packet.data(),packet.size(),5020));
    assert(gap.canRepair(11));
    assert(!gap.packet(11,7,true,tail,2,5210));
    assert(!gap.packet(12,8,true,tail,2,5280));
    assert(!gap.packet(13,9,true,tail,2,5300));
    assert(!gap.packet(14,10,true,tail,2,5330));
    if (!repaired) gap.nextKey();  // receiver feedback must not mask a known hole
    assert(!gap.retry(7,5350,true)); // still within the RTX window
    if (repaired) assert(gap.packet(11,6,false,mid,2,5351,true));
    assert(gap.retry(7,5380,true) == !repaired);
    assert(!gap.retry(7,5390,true));
  }
}

static void verifyReceiveBatch() {
  cove::UdpReceiveBatch batch;
  unsigned submitted = 0;
  auto flush = [&] { ++submitted; };
  std::uint8_t rtp[12] = {0x80, 45};
  auto receive = [&] { batch.receive(rtp, sizeof(rtp), true, flush); };
  auto fragment = [&](std::uint64_t us) {
    receive();
    batch.videoFragment();
    assert(batch.defer(us, true));
    batch.endCallback();
  };
  fragment(500);
  ++rtp[3]; // A new sequence number in the same frame.
  fragment(503);
  assert(submitted == 0 && batch.queued());
  batch.receive(nullptr, 0, false, flush); // MMSG_FREE, including a missing marker.
  batch.finish(flush);
  assert(submitted == 1 && !batch.queued());
  fragment(1000);
  ++rtp[7]; // Timestamp change.
  fragment(1010);
  ++rtp[11]; // SSRC change.
  fragment(1020);
  assert(submitted == 3);
  rtp[1] = 111; // Sharing an Opus packet on the same UDP handle.
  receive();
  assert(submitted == 4 && !batch.defer(1030, true));
  rtp[1] = 45;
  fragment(2000);
  receive();
  assert(!batch.defer(2001, true)); // RTP marker or regular submit.
  assert(!batch.queued());
  fragment(3000);
  receive();
  batch.videoFragment();
  assert(!batch.defer(3000 + cove::UdpReceiveBatch::budgetUs, true));
  fragment(4000);
  receive();
  batch.videoFragment();
  assert(!batch.defer(4001, false)); // Low ring capacity.
  fragment(5000);
  receive();
  batch.immediate(); // A TCP write must retain its normal submit.
  batch.videoFragment();
  assert(!batch.defer(5010, true));
  fragment(6000);
  rtp[1] = 205;
  receive();
  assert(submitted == 5 && !batch.receiving()); // RTCP feedback.
  rtp[1] = 45;
  batch.receive(rtp, sizeof(rtp), false, flush);
  batch.videoFragment();
  assert(!batch.defer(7000, true)); // Single-read backend.
  fragment(8000);
  batch.finish(flush); // Closing a socket while processing a chunk.
  assert(submitted == 6 && !batch.queued());
}

int main() {
  verifyReceiveBatch();
  verifyAv1Nacks();
  verifyAv1Delivery();
  verifyAv1LayerBudget();
  verifySimpleAv1Refresh();
  using Frames = cove::EnhancementFrames;
  Frames frames;
  // Cover both kinds of wrap, reordered tails and simultaneous viewers.
  Frames other;
  for (std::uint32_t n = 0; n < 160000; n++) {
    const auto f = std::uint16_t(n);
    const auto stamp = std::uint32_t(0xfffa0000u + n * 1500u);
    for (int split = 1; split <= 6; ++split) {
      const bool chosen = (n & 1u) != 0;
      const auto r = frames.packet(f, stamp, split == 1 ? chosen : !chosen);
      if (split == 1) {
        assert(r == Frames::UseLayer);
        assert(other.packet(f, stamp, !chosen) == Frames::UseLayer);
      } else {
        assert(r == (chosen ? Frames::Forward : Frames::Omit));
        assert(other.packet(f, stamp, chosen) == (!chosen ? Frames::Forward : Frames::Omit));
      }
      if (n >= 15u) {
        const auto prev = frames.packet(f - 15, stamp - 15u * 1500u, chosen);
        assert(prev == (!chosen ? Frames::Forward : Frames::Omit));
      }
    }
  }
  frames.reset();
  assert(frames.packet(65535, 56789, false) == Frames::UseLayer);
  assert(frames.packet(65535, 56789, true) == Frames::Omit);
  assert(frames.packet(65535, 56790, true) == Frames::UseLayer);
  assert(frames.packet(65535, 56790, false) == Frames::Forward);
  frames.reset();
  assert(frames.packet(65535, 56790, false) == Frames::UseLayer);
}
