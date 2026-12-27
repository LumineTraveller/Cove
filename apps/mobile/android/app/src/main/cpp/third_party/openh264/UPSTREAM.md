[Cisco OpenH264 v2.7.0](https://github.com/cisco/openh264/tree/1bca62311e447fd9c39fc93de2c4b96cd5ce971c/codec)

The Android screen sender uses the encoder, common and processing sources and public headers. The directories here are relative to the upstream `codec` directory. The 64-bit ARM and x86 assembly sources are included. Cove extends the single-layer motion search in `encoder_ext.cpp`, `svc_enc_frame.h`, `svc_base_layer_md.cpp` and `svc_motion_estimate.h` with a shared scroll predictor and a 192-pixel search range. Normal per-block matching validates every proposed vector.

The upstream license is also distributed in `assets/third-party/OpenH264-LICENSE.txt`.
