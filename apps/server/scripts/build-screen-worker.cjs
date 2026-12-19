'use strict';

// Optional build for mediasoup 3.20.0. Use Meson and Ninja on a private
// copy. The installed worker and the package cache stay usable as-is.
// Build on the server's target OS/architecture with a C++20 compiler,
// Python (Meson), Ninja and the pinned mediasoup subprojects available.
// npm run build:screen-worker -w cove-server
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const server = path.resolve(__dirname, '..');
const packageDir = path.resolve(path.dirname(require.resolve('mediasoup')), '../..');
const version = '3.20.0';
const platform = process.platform;
const name = platform + '-' + process.arch;
const binary = 'mediasoup-worker' + (platform === 'win32' ? '.exe' : '');
const header = 'include/RTC/RTP/Codecs/AV1.hpp';
const implementation = 'src/RTC/RTP/Codecs/AV1.cpp';

// libuv 1.51 uses alloc_cb.len / 65536 datagrams per nonblocking read.
// The extra slots belong to the read, never to an individual RTP packet.
// Pin the callback and ring contracts as well as the libuv version.
function prepareLinuxUdp(target, load) {
  load('subprojects/libuv.wrap', 'c940eb25419f0539666a41fef58e5a65e98258f90cac41e5d01003b97f65a2c9');
  load('src/RTC/PortManager.cpp', 'ab67190ff6913b1d2445893fb06d831ac0dcb71f30eeff8455ff3c7acfa8e587');
  load('include/DepLibUring.hpp', '1300427249eca6d0230612ce65c875fa4f7b4139be2de4ab77f9a6a906ca1306');
  fs.copyFileSync(path.join(server, 'native/screen-worker/UdpReceiveBatch.hpp'),
    path.join(target, 'include/UdpReceiveBatch.hpp'));

  const udp = 'src/handles/UdpSocketHandle.cpp';
  fs.writeFileSync(path.join(target, udp), load(udp,
    'bcf63f9138266f6c21a056d486c4a36b39ebb0a32d82f14609a5464674bca12b')
    .replace('#include "handles/UdpSocketHandle.hpp"', '#include "handles/UdpSocketHandle.hpp"\n#include "UdpReceiveBatch.hpp"')
    .replace('uint8_t ReadBuffer[ReadBufferSize];', 'uint8_t ReadBuffer[cove::UdpReceiveBatch::slots * ReadBufferSize];')
    .replace('buf->len = ReadBufferSize;',
      'buf->len = uv_udp_using_recvmmsg(this->uvHandle) ? sizeof(ReadBuffer) : ReadBufferSize;')
    .replace('socket->OnUvRecv(nread, buf, addr, flags);',
      `#ifdef MS_LIBURING_SUPPORTED
		cove::udpBatch.receive(reinterpret_cast<const uint8_t*>(buf->base),
		  nread > 0 ? static_cast<size_t>(nread) : 0,
		  (flags & UV_UDP_MMSG_CHUNK) && !(flags & UV_UDP_PARTIAL), cove::submitPendingVideo);
#endif
		socket->OnUvRecv(nread, buf, addr, flags);
#ifdef MS_LIBURING_SUPPORTED
		cove::udpBatch.endCallback();
#endif`)
    .replace('send_libuv:', 'send_libuv:\n\tcove::udpBatch.finish(cove::submitPendingVideo);')
    .replace('this->closed = true;',
      `#ifdef MS_LIBURING_SUPPORTED
	cove::udpBatch.finish(cove::submitPendingVideo);
#endif
	this->closed = true;`));

  const router = 'src/RTC/Router.cpp';
  fs.writeFileSync(path.join(target, router), load(router,
    'c27a470c34c05f62076e976cdcca20edf9b0325d0f36041633ad3ab30d6d8852')
    .replace('#include "DepLibUring.hpp"', '#include "DepLibUring.hpp"\n#include "UdpReceiveBatch.hpp"')
    // Only the RTP dispatch, never a data channel or RTCP repair.
    .replace(/(void Router::OnTransportProducerRtpPacketReceived\([\s\S]*?)DepLibUring::Submit\(\);/,
      `$1if (producer->GetKind() == RTC::Media::Kind::VIDEO && !packet->HasMarker())
					cove::udpBatch.videoFragment();
				DepLibUring::Submit();`));

  const ring = 'src/DepLibUring.cpp';
  fs.writeFileSync(path.join(target, ring), load(ring,
    'aded2e71dde6558f56e7108bcfac674696a9812ad98e796500c44827921b2045')
    .replace('#include "DepLibUring.hpp"', '#include "DepLibUring.hpp"\n#include "UdpReceiveBatch.hpp"')
    .replace('const socklen_t addrlen = Utils::IP::GetAddressLen(addr);',
      `const socklen_t addrlen = Utils::IP::GetAddressLen(addr);
	addr = cove::retainUdpAddress(addr, addrlen, userData->idx);`)
    .replace('return DepLibUring::liburing->PrepareWrite(',
      'cove::udpBatch.immediate();\n\treturn DepLibUring::liburing->PrepareWrite(')
    .replace('const auto err = io_uring_submit(std::addressof(this->ring));',
      `if (cove::udpBatch.defer(cove::udpBatch.candidate() ? DepLibUV::GetTimeUs() : 0,
	      io_uring_sq_ready(&this->ring) < 64 && io_uring_sq_space_left(&this->ring) > 128 &&
	      this->availableUserDataEntries.size() > 128))
		return;
	const auto err = io_uring_submit(std::addressof(this->ring));`));
}

function prepare(target) {
  const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  if (pkg.name !== 'mediasoup' || pkg.version !== version)
    throw new Error('请先核对当前 mediasoup 版本与 AV1 分层处理逻辑。');
  const source = path.join(packageDir, 'worker');
  function load(file, digest) {
    const contents = fs.readFileSync(path.join(source, file), 'utf8').replaceAll('\r\n', '\n');
    if (createHash('sha256').update(contents).digest('hex') !== digest)
      throw new Error('mediasoup 源文件版本不匹配 ' + file);
    return contents;
  }
  const hpp = load(header, 'a915c1834f358ee14282fd3d065c5dfc39fce2a9e0cdc7bdca914f02c82d703e');
  const cpp = load(implementation, '3f6845b0e4a79a08f3b4841be98ea7ee275360bec721783da9513a703eeda18a');
  const producerHeader = 'include/RTC/Producer.hpp';
  const producerSource = 'src/RTC/Producer.cpp';
  const producerHpp = load(producerHeader, 'edce9223913631df50a2d8cefbf5ea8687eb1fbaf24346fe3e360fd41d01401e');
  const producerCpp = load(producerSource, 'b975ed3f996cd18186fe55004feb6d5a8bcc57bd9741ae652086655e9a4dbb49');
  const requestHeader = 'include/RTC/KeyFrameRequestManager.hpp';
  const requestHpp = load(requestHeader, '84d2f6bcc92975a92a6ae0b8aa64c2a1c820764304804bd812a0bd5bd56df38a');
  // Require a fresh directory so a previous build, symlink or installed
  // dependency can never be the destination of the source edits.
  fs.mkdirSync(target);
  for (const entry of ['meson.build', 'meson_options.txt', 'deps', 'fbs', 'include',
    'src', 'test', 'mocks', 'fuzzer', 'scripts', 'subprojects']) {
    fs.cpSync(path.join(source, entry), path.join(target, entry), {
      recursive: true,
      filter: file => entry !== 'subprojects' || file.endsWith('.wrap') || path.basename(file) === 'subprojects',
    });
  }
  if (platform === 'linux') prepareLinuxUdp(target, load);
  fs.copyFileSync(path.join(server, 'native/screen-worker/EnhancementFrames.hpp'),
    path.join(target, 'include/EnhancementFrames.hpp'));
  fs.writeFileSync(path.join(target, header), hpp
    .replace('#include "common.hpp"', '#include "common.hpp"\n#include "EnhancementFrames.hpp"')
    .replace('this->syncRequired = true;', 'this->frames.reset();\n\t\t\t\t\t\tthis->syncRequired = true;')
    .replace('bool syncRequired{ false };', 'bool syncRequired{ false };\n\t\t\t\t\tcove::EnhancementFrames frames;'));
  fs.copyFileSync(path.join(server, 'native/screen-worker/Av1NackClock.hpp'),
    path.join(target, 'include/Av1NackClock.hpp'));
  fs.copyFileSync(path.join(server, 'native/screen-worker/Av1Delivery.hpp'),
    path.join(target, 'include/Av1Delivery.hpp'));
  fs.copyFileSync(path.join(server, 'native/screen-worker/Av1LayerOpportunity.hpp'),
    path.join(target, 'include/Av1LayerOpportunity.hpp'));
  const svcHeader = 'include/RTC/SvcConsumer.hpp';
  fs.writeFileSync(path.join(target, svcHeader), load(svcHeader,
    '1b297550d2c83c4cb70f95ad1392c3b29632dc7597825901620bc21b4c7ed6e6')
    .replace("namespace RTC\n{",
      `namespace cove { class Av1Delivery; }
namespace RTC
{`)
    .replace("\t\tuint32_t GetDesiredBitrate() const override;",
      `		uint32_t GetDesiredBitrate() const override;
		cove::Av1Delivery* GetAv1Delivery() { return this->av1Delivery.get(); }
		uint32_t DeliveredAv1Bitrate(uint64_t now, uint32_t available, uint32_t maximum);
		bool HasAv1LayerBudget(uint64_t now, uint16_t feedbackSequence, uint32_t available);`)
    .replace("\t\tuint64_t lastBweDowngradeAtMs{ 0u };",
      `		uint64_t lastBweDowngradeAtMs{ 0u };
		std::unique_ptr<cove::Av1Delivery> av1Delivery;
		cove::Av1LayerOpportunity av1Opportunity;`)
    .replace("#include \"RTC/Consumer.hpp\"",
      `#include "RTC/Consumer.hpp"
#include "Av1LayerOpportunity.hpp"`));
  const svcSource = 'src/RTC/SvcConsumer.cpp';
  fs.writeFileSync(path.join(target, svcSource), load(svcSource,
    '16fa08587c6aaab9cd0ec50b9819e7994739a1cad21875e10f4c6ef3958fbca9')
    .replace("#include \"RTC/SvcConsumer.hpp\"",
      `#include "RTC/SvcConsumer.hpp"
#include "Av1Delivery.hpp"`)
    .replace("\t\tCreateRtpStream();",
      `		CreateRtpStream();
		if (mediaCodec->mimeType.subtype == RTC::RtpCodecMimeType::Subtype::AV1 &&
		    encoding.spatialLayers == 1 && encoding.temporalLayers == 2)
		{
			this->av1Delivery = std::make_unique<cove::Av1Delivery>();
		}`)
    .replace("\tvoid SvcConsumer::SendRtpPacket(",
      `	bool SvcConsumer::HasAv1LayerBudget(uint64_t now, uint16_t feedbackSequence, uint32_t available)
	{
		if (!available || !IsActive() || !this->externallyManagedBitrate || this->syncRequired ||
		    !this->rtpStream || this->preferredLayers.temporal != 1 ||
		    this->encodingContext->GetCurrentSpatialLayer() != 0 ||
		    this->encodingContext->GetTargetSpatialLayer() != 0 ||
		    this->encodingContext->GetTargetTemporalLayer() != 0 ||
		    this->rtpStream->GetMimeType().subtype != RTC::RtpCodecMimeType::Subtype::AV1 ||
		    this->producerRtpStream->GetSpatialLayers() != 1 ||
		    this->producerRtpStream->GetTemporalLayers() != 2 ||
		    this->producerRtpStream->GetScore() < 9 || this->rtpStream->GetScore() < 9 ||
		    this->rtpStream->GetFractionLost() || this->rtpStream->GetRtt() > 100 ||
		    this->rtpStream->GetActiveMs() < 100)
		{
			this->av1Opportunity.clear();
			return false;
		}

		const auto base = this->producerRtpStream->GetLayerBitrate(now, 0, 0);
		const auto extra = this->producerRtpStream->GetLayerBitrate(now, 0, 1);
		return this->av1Opportunity.ready(now, feedbackSequence, available, base, extra);
	}

	uint32_t SvcConsumer::DeliveredAv1Bitrate(uint64_t now, uint32_t available, uint32_t maximum)
	{
		if (!available || !this->av1Delivery || this->preferredLayers.temporal != 1 || !IsActive() || !this->externallyManagedBitrate ||
		    this->syncRequired || !this->rtpStream || this->encodingContext->GetCurrentSpatialLayer() != 0 ||
		    this->encodingContext->GetTargetSpatialLayer() != 0 || this->producerRtpStream->GetScore() < 9 ||
		    this->rtpStream->GetScore() < 9 || this->rtpStream->GetFractionLost() ||
		    this->rtpStream->GetRtt() > 100)
		{
			return available;
		}

		const auto base = this->producerRtpStream->GetLayerBitrate(now, 0, 0);
		const auto extra = this->producerRtpStream->GetLayerBitrate(now, 0, 1);
		const auto current = this->encodingContext->GetCurrentTemporalLayer();
		const auto target = this->encodingContext->GetTargetTemporalLayer();
		if (!base || current < 0 || target < 0) return available;

		const bool full = current == 1 && target == 1;
		return this->av1Delivery->retained(now, available, maximum, base, full ? extra : 0);
	}

	void SvcConsumer::SendRtpPacket(`)
    .replace("\tvoid SvcConsumer::UserOnTransportDisconnected()\n\t{\n\t\tMS_TRACE();",
      `	void SvcConsumer::UserOnTransportDisconnected()
	{
		MS_TRACE();
		if (this->av1Delivery) this->av1Delivery->reset();
		this->av1Opportunity = {};`)
    .replace("\tvoid SvcConsumer::UserOnPaused()\n\t{\n\t\tMS_TRACE();",
      `	void SvcConsumer::UserOnPaused()
	{
		MS_TRACE();
		if (this->av1Delivery) this->av1Delivery->reset();
		this->av1Opportunity = {};`));
  const transportSource = 'src/RTC/Transport.cpp';
  fs.writeFileSync(path.join(target, transportSource), load(transportSource,
    'b171057bb6703e7efbe7c32ad5317be79f66bf38c6dfda55d09b7c42ae218ab2')
    .replace("#include \"RTC/SvcConsumer.hpp\"",
      `#include "RTC/SvcConsumer.hpp"
#include "Av1Delivery.hpp"`)
    .replace("\t/* Instance methods. */",
      `	// A second video, including a paused one, can share this budget.
	// Do not use screen-specific delivery information in that case.
	static RTC::SvcConsumer* OnlyScreen(const auto& consumers)
	{
		if (consumers.size() > 4) return nullptr;
		RTC::SvcConsumer* found = nullptr;
		for (const auto& [id, consumer] : consumers)
		{
			if (consumer->GetKind() != RTC::Media::Kind::VIDEO) continue;
			if (found || consumer->GetType() != RTC::RtpParameters::Type::SVC) return nullptr;
			found = static_cast<RTC::SvcConsumer*>(consumer);
		}
		return found;
	}

	/* Instance methods. */`)
    .replace("\t\t\t\t\t\t\tthis->tccClient->ReceiveRtcpTransportFeedback(feedback);",
      `							auto* screen = this->tccClient->GetBweType() == RTC::BweType::TRANSPORT_CC
							  ? OnlyScreen(this->mapConsumers) : nullptr;
							auto* delivery = screen ? screen->GetAv1Delivery() : nullptr;
							this->tccClient->ReceiveRtcpTransportFeedback(feedback, delivery);
							if (delivery && delivery->withdraw(this->shared->GetTimeMs()))
							{
								DistributeAvailableOutgoingBitrate(false);
								ComputeOutgoingDesiredBitrate();
							}
							else if (delivery)
							{
								auto available = this->tccClient->GetAvailableBitrate();
								if (this->maxOutgoingBitrate) available = std::min(available, this->maxOutgoingBitrate);
								if (feedback->GetPacketStatusCount() < 3 || this->tccClient->GetPacketLoss() != 0.) available = 0;
								if (screen->HasAv1LayerBudget(this->shared->GetTimeMs(), feedback->GetBaseSequenceNumber(), available))
								{
									DistributeAvailableOutgoingBitrate(false);
									ComputeOutgoingDesiredBitrate();
								}
							}`)
    .replace("\t\tthis->tccClient->RescheduleNextAvailableBitrateEvent();",
      `		if (multimapPriorityConsumer.size() == 1 &&
		    this->tccClient->GetBweType() == RTC::BweType::TRANSPORT_CC)
		{
			auto* screen = OnlyScreen(this->mapConsumers);
			if (screen && screen == multimapPriorityConsumer.begin()->second && screen->GetAv1Delivery())
			{
				const auto budget = this->tccClient->GetPacketLoss() == 0.
				  ? screen->DeliveredAv1Bitrate(this->shared->GetTimeMs(), availableBitrate, this->maxOutgoingBitrate)
				  : availableBitrate;
				screen->GetAv1Delivery()->applied(budget > availableBitrate);
				availableBitrate = budget;
			}
		}

		if (reschedule)
			this->tccClient->RescheduleNextAvailableBitrateEvent();`)
    .replace(/(void Transport::OnConsumerSendRtpPacket\([\s\S]*?this->transportWideCcSeq\+\+;)/,
      `$1
			if (consumer->GetType() == RTC::RtpParameters::Type::SVC)
			{
				auto* delivery = static_cast<RTC::SvcConsumer*>(consumer)->GetAv1Delivery();
				if (delivery)
					delivery->sent(this->transportWideCcSeq, packet->GetLength(), this->shared->GetTimeMs());
			}`)
    .replace("\tvoid Transport::DistributeAvailableOutgoingBitrate()",
      `	void Transport::DistributeAvailableOutgoingBitrate(bool reschedule)`));
  const tccHeader = 'include/RTC/TransportCongestionControlClient.hpp';
  fs.writeFileSync(path.join(target, tccHeader), load(tccHeader,
    'b5d4b9c3b5a98238edf09f867f5db961c3a2846046a7ad8d83616ace1a047024')
    .replace("namespace RTC\n{",
      `namespace cove { class Av1Delivery; }
namespace RTC
{`)
    .replace("\t\tvoid ReceiveRtcpTransportFeedback(const RTC::RTCP::FeedbackRtpTransportPacket* feedback);",
      `		void ReceiveRtcpTransportFeedback(const RTC::RTCP::FeedbackRtpTransportPacket* feedback,
		                                  cove::Av1Delivery* delivery = nullptr);`));
  const tccSource = 'src/RTC/TransportCongestionControlClient.cpp';
  fs.writeFileSync(path.join(target, tccSource), load(tccSource,
    'e8568a76085559bae2340c924e83af7b93e8de22e471f9567fdddaccaba28350')
    .replace("#include \"RTC/TransportCongestionControlClient.hpp\"",
      `#include "RTC/TransportCongestionControlClient.hpp"
#include "Av1Delivery.hpp"`)
    .replace("\tvoid TransportCongestionControlClient::ReceiveRtcpTransportFeedback(\n\t  const RTC::RTCP::FeedbackRtpTransportPacket* feedback)",
      `	void TransportCongestionControlClient::ReceiveRtcpTransportFeedback(
	  const RTC::RTCP::FeedbackRtpTransportPacket* feedback, cove::Av1Delivery* delivery)`)
    .replace("\t\tfor (const auto& result : feedback->GetPacketResults())\n\t\t{",
      `		const auto now = delivery ? this->shared->GetTimeMs() : 0;
		int64_t ticks = delivery ? 4 * feedback->GetReferenceTimestamp() : 0;
		for (const auto& result : feedback->GetPacketResults())
		{
			if (delivery)
			{
				if (result.received) ticks += result.delta;
				delivery->feedback(result.sequenceNumber, result.received, ticks, now);
			}`));
  const transportHeader = 'include/RTC/Transport.hpp';
  fs.writeFileSync(path.join(target, transportHeader), load(transportHeader,
    'a2a43d57748e1468d036299045e8fef713f5d178700208b08e527578b1e6096c')
    .replace("\t\tvirtual void DistributeAvailableOutgoingBitrate() final;",
      `		virtual void DistributeAvailableOutgoingBitrate(bool reschedule = true) final;`));
  const nackHeader = 'include/RTC/NackGenerator.hpp';
  fs.writeFileSync(path.join(target, nackHeader), load(nackHeader,
    '8078076d47ddac0da1275cfcbc24ff7be692fddcabd37ce74b086776d325fff3')
    .replace("#include \"common.hpp\"",
      `#include "common.hpp"
#include "Av1NackClock.hpp"`)
    .replace("\t\tvoid Reset();",
      `		void Reset();
		void ScheduleFirstNack() { this->av1Clock.enable(); }
		void UpdateReportedRtt(uint32_t value, uint32_t lastRr, uint32_t dlrr)
		{
			UpdateRtt(this->av1Clock.active()
			  ? this->av1Clock.observe(value, this->shared->GetTimeUs(), lastRr, dlrr)
			  : value);
		}`)
    .replace("\t\tuint16_t lastSeq{ 0u };",
      `		cove::Av1NackClock av1Clock;
		uint16_t lastSeq{ 0u };`));
  const streamRecv = 'src/RTC/RTP/RtpStreamRecv.cpp';
  fs.writeFileSync(path.join(target, streamRecv), load(streamRecv,
    '294309930d355971d74c55dd6caa2e7adb758b7a4f43e3a5c6e2540e17f5683a')
    .replace("this->nackGenerator.reset(new RTC::NackGenerator(this, this->shared, this->sendNackDelayMs));",
      `this->nackGenerator.reset(new RTC::NackGenerator(this, this->shared, this->sendNackDelayMs));
				if (params.mimeType.subtype == RTC::RtpCodecMimeType::Subtype::AV1 && params.spatialLayers == 1)
					this->nackGenerator->ScheduleFirstNack();`)
    .replace("this->nackGenerator->UpdateRtt(static_cast<uint32_t>(this->rtt));",
      "this->nackGenerator->UpdateReportedRtt(static_cast<uint32_t>(this->rtt), lastRr, dlrr);"));
  const nackSource = 'src/RTC/NackGenerator.cpp';
  fs.writeFileSync(path.join(target, nackSource), load(nackSource,
    '8ea1386ecb9421481ebf9872f893d7cb222adc30a11b3b00c51b321c6fe30345')
    .replace(`if (this->nackList.erase(seq) != 0u)
			{`,
      `if (auto missing = this->nackList.find(seq); missing != this->nackList.end())
			{
				if (isRecovered && this->av1Clock.active())
					this->av1Clock.delivered(this->shared->GetTimeMs(), missing->second.sentAtMs);
				this->nackList.erase(missing);`)
    .replace(`if (!this->timer->IsActive())
		{
			MayRunTimer();
		}`,
      `if (!this->timer->IsActive())
		{
			if (!this->nackList.empty() && this->av1Clock.active() &&
			    this->av1Clock.arm(this->shared->GetTimeMs(), this->sendNackDelayMs, TimerInterval,
			      this->nackList.size(), this->nackList.begin()->second.sentAtMs != 0u))
				this->timer->Start(this->sendNackDelayMs + 2u);
			else
				MayRunTimer();
		}`)
    .replace(`this->started = false;
		this->lastSeq = 0u;`,
      `this->started = false;
		this->av1Clock.reset();
		this->lastSeq = 0u;`)
    .replace("const std::vector<uint16_t> nackBatch = GetNackBatch(NackFilter::TIME);",
      `if (this->av1Clock.active())
		{
			const auto now = this->shared->GetTimeMs();
			if (this->av1Clock.pending(now))
			{
				const auto first = GetNackBatch(NackFilter::SEQ);
				if (!first.empty()) this->listener->OnNackGeneratorNackRequired(first);
			}
			const auto* hole = this->nackList.size() == 1 ? &this->nackList.begin()->second : nullptr;
			if (const auto wait = this->av1Clock.wait(now, this->nackList.size(),
			      hole ? hole->retries : 0u, hole ? hole->sentAtMs : 0u,
			      hole ? hole->createdAtMs : 0u, this->sendNackDelayMs))
			{
				this->timer->Start(wait);
				return;
			}
		}
		const std::vector<uint16_t> nackBatch = GetNackBatch(NackFilter::TIME);`));
  fs.copyFileSync(path.join(server, 'native/screen-worker/Av1Sequence.hpp'),
    path.join(target, 'include/Av1Sequence.hpp'));
  fs.writeFileSync(path.join(target, producerHeader), producerHpp
    .replace("#include \"RTC/KeyFrameRequestManager.hpp\"",
      "#include \"RTC/KeyFrameRequestManager.hpp\"\n#include \"Av1Sequence.hpp\"")
    .replace("RTC::KeyFrameRequestManager* keyFrameRequestManager{ nullptr };",
      "RTC::KeyFrameRequestManager* keyFrameRequestManager{ nullptr };\n\t\tcove::Av1Refresh av1Refresh;"));
  fs.writeFileSync(path.join(target, requestHeader), requestHpp
    .replace("void Restart()\n\t\t{\n\t\t\tthis->timer->Restart();\n\t\t}",
      `void BringForward(uint32_t delayMs)
		{
			if (this->ordinaryTimeout) return;
			this->ordinaryTimeout = this->timer->GetTimeout();
			this->timer->Restart(delayMs);
		}
		void Restart()
		{
			if (!this->ordinaryTimeout)
				this->timer->Restart();
			else
			{
				this->timer->Restart(this->ordinaryTimeout);
				this->ordinaryTimeout = 0;
			}
		}`)
    .replace("bool retryOnTimeout{ true };",
      "bool retryOnTimeout{ true };\n\t\tuint64_t ordinaryTimeout{ 0u };")
    .replace("void KeyFrameNeeded(uint32_t ssrc);",
      `void KeyFrameNeeded(uint32_t ssrc);
		bool RetryPendingKeyFrame(uint32_t ssrc, uint32_t delayMs = 0)
		{
			if (this->keyFrameRequestDelay) return false;
			const auto it = this->mapSsrcPendingKeyFrameInfo.find(ssrc);
			if (it == this->mapSsrcPendingKeyFrameInfo.end() || !it->second->GetRetryOnTimeout())
				return false;
			if (delayMs)
				it->second->BringForward(delayMs);
			else
				this->OnKeyFrameRequestTimeout(it->second);
			return true;
		}`));
  fs.writeFileSync(path.join(target, producerSource), producerCpp
    .replace("if (packet->IsKeyFrame())",
      `if (packet->IsKeyFrame() ||
		    (this->av1Refresh.watching(packet->GetSsrc()) &&
		     packet->GetPayloadType() == rtpStream->GetPayloadType() &&
		     this->av1Refresh.packet(packet->GetTimestamp(), packet->GetSequenceNumber(),
		       packet->HasMarker(), packet->GetPayload(), packet->GetPayloadLength(),
		       packet->HasMarker() ? this->shared->GetTimeMs() : 0u, isRtx)))`)
    .replace("this->keyFrameRequestManager->KeyFrameReceived(packet->GetSsrc());",
      "this->av1Refresh.cancel();\n\t\t\t\tthis->keyFrameRequestManager->KeyFrameReceived(packet->GetSsrc());")
    .replace("\n\n\t\t// May have to announce a new RTP stream to the listener.",
      `
		else if (!isRtx && this->keyFrameRequestManager && this->av1Refresh.watching(packet->GetSsrc()) &&
		         packet->HasMarker() && !this->paused &&
		         this->av1Refresh.retry(packet->GetSsrc(), this->shared->GetTimeMs(), true))
		{
			this->keyFrameRequestManager->RetryPendingKeyFrame(packet->GetSsrc());
		}

		// May have to announce a new RTP stream to the listener.`)
    .replace("this->keyFrameRequestManager->KeyFrameNeeded(ssrc);",
      `// A new viewer cannot use a key frame that was already in flight.
		this->av1Refresh.nextKey();
		if (this->av1Refresh.retry(ssrc, this->shared->GetTimeMs()) &&
		    this->keyFrameRequestManager->RetryPendingKeyFrame(ssrc,
		      this->av1Refresh.waitForEncoder(this->shared->GetTimeMs())))
			return;
		this->keyFrameRequestManager->KeyFrameNeeded(ssrc);`)
    .replace("rtpStream->RequestKeyFrame();",
      `if (this->type == RTC::RtpParameters::Type::SIMPLE &&
		    this->rtpHeaderExtensionIds.dependencyDescriptor == 0u &&
		    rtpStream->GetMimeType().subtype == RTC::RtpCodecMimeType::Subtype::AV1 &&
		    rtpStream->GetSpatialLayers() == 1 && rtpStream->GetTemporalLayers() == 1)
			this->av1Refresh.requested(ssrc, this->shared->GetTimeMs(),
			  rtpStream->GetActiveMs() >= 2'000u && rtpStream->GetScore() >= 8u &&
			  rtpStream->GetRtt() >= 0 && rtpStream->GetRtt() <= 100);
		rtpStream->RequestKeyFrame();`));
  fs.copyFileSync(path.join(server, 'native/screen-worker/temporalLayer.inc'),
    path.join(target, 'include/temporalLayer.inc'));
  fs.writeFileSync(path.join(target, implementation), cpp
    .replace('RTP::Packet* /*packet*/, bool& marker)', 'RTP::Packet* packet, bool& marker)')
    .replace('// Upgrade current temporal layer if needed.', '#include "temporalLayer.inc"\n\t\t\t\t// Upgrade current temporal layer if needed.'));
}

function run(cwd, args) {
  const python = process.env.PYTHON || (platform === 'win32' ? 'python' : 'python3');
  const result = spawnSync(python, ['-m', 'mesonbuild.mesonmain', ...args], {
    cwd, stdio: 'inherit', windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('媒体转发器编译失败，请检查 C++20 编译器、Python、Meson 和 Ninja。');
}

function build(root = path.join(server, '../../runtime/media-worker'), distribution = path.join(server, 'dist'), jobs = 4) {
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new RangeError('Invalid build parallelism');
  fs.mkdirSync(root, { recursive: true });
  const base = fs.realpathSync(root);
  const scratch = fs.mkdtempSync(path.join(base, 'worker-'));
  try {
    const target = path.join(scratch, 'source');
    prepare(target);
    const windowsGcc = platform === 'win32' && /g\+\+(\.exe)?$/i.test(process.env.CXX || '');
    run(target, ['setup', '--buildtype=release', '-Db_ndebug=true', '-Doptimization=2',
      ...(windowsGcc ? ['-Dcpp_link_args=-static'] : []), 'out']);
    for (const task of ['flatbuffers-generator', 'mediasoup-worker'])
      run(target, ['compile', '-C', 'out', '-j', String(jobs), task]);
    const dir = path.join(distribution, 'screen-worker', version, name);
    const file = path.join(dir, binary);
    fs.mkdirSync(dir, { recursive: true });
    const staged = file + '.' + process.pid + '.tmp';
    fs.copyFileSync(path.join(target, 'out', binary), staged, fs.constants.COPYFILE_EXCL);
    fs.renameSync(staged, file);
    console.log(file);
  } finally {
    // Remove only the private source snapshot and object files we just made.
    if (fs.realpathSync(scratch) === scratch && path.dirname(scratch) === base)
      fs.rmSync(scratch, { recursive: true, maxRetries: 3, retryDelay: 250 });
  }
}

if (require.main === module) build();
module.exports = { prepare, build };
