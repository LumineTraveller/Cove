// Keep the first forwarding decision for all fragments of an L1T2 enhancement frame.
if (packet && packetTemporalLayer == 1 && tmpTemporalLayer >= 0 &&
    context->GetSpatialLayers() == 1 && context->GetTemporalLayers() == 2)
{
  const auto choice = context->frames.packet(this->payloadDescriptor->frameNumber,
    packet->GetTimestamp(), tmpTemporalLayer == 1 || context->GetTargetTemporalLayer() == 1);
  if (choice == cove::EnhancementFrames::Omit)
    return false;
  if (choice == cove::EnhancementFrames::Forward)
  {
    marker = this->payloadDescriptor->endOfFrame;
    return true;
  }
}
