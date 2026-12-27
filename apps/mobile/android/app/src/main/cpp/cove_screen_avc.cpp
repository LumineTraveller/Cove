#include "codec_api.h"
#include <jni.h>
#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <new>

namespace {
// The Java encoder serializes all calls except releasePacket(). Each compressed
// packet owns its memory until WebRTC releases its last EncodedImage reference.
struct Encoder {
    ISVCEncoder* codec = nullptr;
    int width = 0;
    int height = 0;
    int bitrate = 0;
    bool initialized = false;

    ~Encoder() {
        if (!codec) return;
        if (initialized) codec->Uninitialize();
        WelsDestroySVCEncoder(codec);
    }
};

bool validSize(int w, int h) {
    return w >= 64 && h >= 64 && w <= 4096 && h <= 4096 &&
        (w | h) % 2 == 0 && w * h <= 4096 * 2304;
}

bool readPlane(JNIEnv* env, jobject data, int stride, int width, int height, unsigned char*& start) {
    if (!data || stride < width || stride > 32768 ||
            env->GetDirectBufferCapacity(data) < int64_t(stride) * (height - 1) + width)
        return false;
    start = static_cast<unsigned char*>(env->GetDirectBufferAddress(data));
    return start != nullptr;
}
} // namespace

extern "C" JNIEXPORT jlong JNICALL
Java_com_oney_WebRTCModule_CoveScreenAvcEncoder_nativeStart(
    JNIEnv*, jclass, jint width, jint height, jint bitrate, jint threads) {
    if (!validSize(width, height)) return 0;
    auto state = std::unique_ptr<Encoder>(new (std::nothrow) Encoder());
    if (!state || WelsCreateSVCEncoder(&state->codec) != 0 || !state->codec) return 0;
    SEncParamExt config{};
    if (state->codec->GetDefaultParams(&config) != cmResultSuccess) return 0;
    state->width = width;
    state->height = height;
    state->bitrate = std::clamp<int>(bitrate, 64000, 20000000);
    // OpenH264's screen mode performs an additional full-frame search. Real-time
    // mode with independent slices pipelines motion search on the same picture.
    config.iUsageType = CAMERA_VIDEO_REAL_TIME;
    config.iPicWidth = width;
    config.iPicHeight = height;
    config.fMaxFrameRate = 30;
    config.iTargetBitrate = state->bitrate;
    config.iRCMode = RC_BITRATE_MODE;
    config.iTemporalLayerNum = config.iSpatialLayerNum = 1;
    config.iMultipleThreadIdc = std::clamp<int>(threads, 1, std::min(4, height / 64));
    config.iNumRefFrame = 1;
    config.bEnableLongTermReference = false;
    config.iComplexityMode = LOW_COMPLEXITY;
    config.bEnableDenoise = false;
    config.bEnableAdaptiveQuant = false;
    config.bEnableBackgroundDetection = false;
    config.bEnableSceneChangeDetect = false;
    config.bEnableFrameSkip = false; // WebRTC owns congestion pacing.
    config.bUseLoadBalancing = false;
    config.iLoopFilterDisableIdc = 2;
    config.uiIntraPeriod = 0;
    auto& layer = config.sSpatialLayers[0];
    layer.iVideoWidth = width;
    layer.iVideoHeight = height;
    layer.fFrameRate = config.fMaxFrameRate;
    layer.iSpatialBitrate = state->bitrate;
    layer.uiProfileIdc = PRO_BASELINE;
    layer.sSliceArgument.uiSliceMode = config.iMultipleThreadIdc == 1
        ? SM_SINGLE_SLICE : SM_FIXEDSLCNUM_SLICE;
    layer.sSliceArgument.uiSliceNum = config.iMultipleThreadIdc;
    if (state->codec->InitializeExt(&config) != cmResultSuccess) return 0;
    state->initialized = true;
    return reinterpret_cast<jlong>(state.release());
}

extern "C" JNIEXPORT void JNICALL
Java_com_oney_WebRTCModule_CoveScreenAvcEncoder_nativeStop(JNIEnv*, jclass, jlong handle) {
    delete reinterpret_cast<Encoder*>(handle);
}

extern "C" JNIEXPORT jobject JNICALL
Java_com_oney_WebRTCModule_CoveScreenAvcEncoder_nativeEncode(
    JNIEnv* env, jclass, jlong handle, jobject y, jint strideY, jobject u, jint strideU,
    jobject v, jint strideV, jlong timestampNs, jint bitrate, jboolean forceKey, jintArray frameInfo) {
    auto* state = reinterpret_cast<Encoder*>(handle);
    if (!state || !frameInfo || env->GetArrayLength(frameInfo) < 1) return nullptr;
    SSourcePicture image{};
    image.iPicWidth = state->width;
    image.iPicHeight = state->height;
    image.iColorFormat = videoFormatI420;
    image.uiTimeStamp = timestampNs / 1000000;
    image.iStride[0] = strideY;
    image.iStride[1] = strideU;
    image.iStride[2] = strideV;
    if (!readPlane(env, y, strideY, state->width, state->height, image.pData[0]) ||
        !readPlane(env, u, strideU, state->width / 2, state->height / 2, image.pData[1]) ||
        !readPlane(env, v, strideV, state->width / 2, state->height / 2, image.pData[2])) return nullptr;
    bitrate = std::clamp<int>(bitrate, 64000, 20000000);
    if (std::abs(state->bitrate - bitrate) > state->bitrate / 20) {
        SBitrateInfo updated{SPATIAL_LAYER_ALL, bitrate};
        if (state->codec->SetOption(ENCODER_OPTION_BITRATE, &updated) == cmResultSuccess)
            state->bitrate = bitrate;
    }
    if (forceKey && state->codec->ForceIntraFrame(true) != cmResultSuccess) return nullptr;
    SFrameBSInfo frame{};
    if (state->codec->EncodeFrame(&image, &frame) != cmResultSuccess) return nullptr;
    jint status = frame.eFrameType == videoFrameTypeSkip ? -1 :
        (frame.eFrameType == videoFrameTypeIDR ? 1 : 0);
    env->SetIntArrayRegion(frameInfo, 0, 1, &status);
    const int size = frame.iFrameSizeInBytes;
    if (status < 0 || size <= 0 || size > 32 * 1024 * 1024) return nullptr;
    std::unique_ptr<unsigned char[]> packet(new (std::nothrow) unsigned char[size]);
    if (!packet) return nullptr;
    int offset = 0;
    for (int i = 0; i < frame.iLayerNum; ++i) {
        const auto& layer = frame.sLayerInfo[i];
        int length = 0;
        for (int j = 0; j < layer.iNalCount; ++j) {
            const int part = layer.pNalLengthInByte[j];
            if (part <= 0 || part > size - offset - length) return nullptr;
            length += part;
        }
        if (!length) continue;
        if (!layer.pBsBuf) return nullptr;
        std::memcpy(packet.get() + offset, layer.pBsBuf, length);
        offset += length;
    }
    if (offset != size) return nullptr;
    jobject buffer = env->NewDirectByteBuffer(packet.get(), size);
    if (buffer) packet.release();
    return buffer;
}

extern "C" JNIEXPORT void JNICALL
Java_com_oney_WebRTCModule_CoveScreenAvcEncoder_releasePacket(JNIEnv* env, jclass, jobject packet) {
    delete[] static_cast<unsigned char*>(env->GetDirectBufferAddress(packet));
}
