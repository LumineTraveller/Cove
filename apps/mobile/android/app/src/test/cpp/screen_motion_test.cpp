#include "cove_screen_motion.h"
#include <cstdlib>
#include <iostream>
#include <random>
#include <vector>

static void require(bool ok, const char* detail) {
    if (!ok) {
        std::cerr << detail << '\n';
        std::exit(1);
    }
}

static void checkSize(int w, int h) {
    const int stride = w + 8;
    const int pitch = w + 64;
    std::vector<uint8_t> image(stride * h);
    std::vector<uint8_t> decoded(pitch * h);
    std::mt19937 random(3049);
    for (auto& px : decoded) px = uint8_t(random() >> 24);
    for (auto& px : image) px = uint8_t(random() >> 24);
    auto estimate = [&] { return cove::estimateScroll(image.data(), stride, decoded.data(), pitch, w, h); };
    auto unrelated = estimate();
    require(!unrelated.x && !unrelated.y, "unrelated pictures");
    for (int axis = 0; axis < 2; ++axis) {
        for (int shift : {-192, -149, -128, -63, -1, 0, 1, 17, 48, 96, 128, 141, 192}) {
            if (std::abs(shift) > std::min(w, h) / 4) continue;
            const int sx = axis ? 0 : shift;
            const int sy = axis ? shift : 0;
            for (int y = 0; y < h; ++y) {
                for (int x = 0; x < w; ++x) {
                    const int p = ((y + h + sy) % h) * pitch + (x + w + sx) % w;
                    image[y * stride + x] = decoded[p] ^ uint8_t((x + y) & 3);
                }
            }
            auto value = estimate();
            require(value.x == sx * 4 && value.y == sy * 4, "unexpected scroll prediction");
        }
    }
    auto invalid = cove::estimateScroll(image.data(), w - 1, decoded.data(), pitch, w, h);
    require(!invalid.x && !invalid.y, "out-of-bounds input rejected");
}

int main() {
    checkSize(1264, 2780);
    checkSize(2780, 1264);
    checkSize(512, 512);
    return 0;
}
