#pragma once
#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <limits>

namespace cove {
struct ScrollHint {
    int16_t x = 0, y = 0;
};

// Compare sparse, changed luma samples against the picture the decoder
// actually has. One vertical or horizontal search serves all slices. This
// only adds a starting point; normal block matching still tests its cost.
inline ScrollHint estimateScroll(const uint8_t* image, int stride, const uint8_t* reference,
                                 int pitch, int width, int height) {
    if (!image || !reference || width < 256 || height < 256 ||
        width > 4096 || height > 4096 || stride < width || pitch < width) return {};
    const int radius = std::min(192, std::min(width, height) / 4);
    struct Sample { const uint8_t* reference; int level; };
    Sample samples[128];
    int n = 0;
    const int dx = (width - 2 * radius) / 24;
    const int dy = (height - 2 * radius) / 32;
    for (int i = 0; i < 32 && n < 128; ++i) {
        const int y = radius + dy * i + (i * 17 % dy);
        for (int j = 0; j < 24 && n < 128; ++j) {
            const int x = radius + dx * j + ((j * 23 + i * 11) % dx);
            const uint8_t* prev = reference + y * pitch + x;
            const int curr = image[y * stride + x];
            if (std::abs(curr - *prev) >= 18) samples[n++] = {prev, curr};
        }
    }
    if (n < 10) return {};
    int lowest = n * 10;
    ScrollHint hint;
    for (int distance = 1; distance <= radius; ++distance) {
        for (int axis : {pitch, 1}) {
            for (int shift : {-distance, distance}) {
                const int offset = axis * shift;
                int cost = 0;
                for (int i = 0; i < n && cost < lowest; ++i)
                    cost += std::min(36, std::abs(samples[i].level - samples[i].reference[offset]));
                if (cost < lowest) {
                    lowest = cost;
                    const auto qpel = static_cast<int16_t>(shift * 4);
                    if (axis == pitch) hint = {0, qpel};
                    else hint = {qpel, 0};
                }
            }
        }
    }
    return hint;
}
} // namespace cove
