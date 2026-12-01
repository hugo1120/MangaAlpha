#include <android/bitmap.h>
#include <jni.h>
#include <math.h>

#define STB_IMAGE_RESIZE_IMPLEMENTATION
#include "stb_image_resize2.h"

namespace {

class LockedBitmap {
public:
    LockedBitmap(JNIEnv* env, jobject bitmap) : env_(env), bitmap_(bitmap) {
        if (AndroidBitmap_getInfo(env_, bitmap_, &info) != ANDROID_BITMAP_RESULT_SUCCESS ||
            info.format != ANDROID_BITMAP_FORMAT_RGBA_8888 ||
            (info.flags & ANDROID_BITMAP_FLAGS_ALPHA_MASK) == ANDROID_BITMAP_FLAGS_ALPHA_UNPREMUL) {
            return;
        }
        locked_ = AndroidBitmap_lockPixels(env_, bitmap_, &pixels) == ANDROID_BITMAP_RESULT_SUCCESS;
    }

    ~LockedBitmap() {
        if (locked_) AndroidBitmap_unlockPixels(env_, bitmap_);
    }

    explicit operator bool() const { return locked_ && pixels; }

    AndroidBitmapInfo info{};
    void* pixels = nullptr;

private:
    JNIEnv* env_;
    jobject bitmap_;
    bool locked_ = false;
};

stbir_real sinc(stbir_real x) {
    constexpr stbir_real pi = 3.14159265358979323846;
    return x == 0.0 ? 1.0 : sin(pi * x) / (pi * x);
}

stbir_real lanczos3(stbir_real x, stbir_real, void*) {
    return fabs(x) < 3.0 ? sinc(x) * sinc(x / 3.0) : 0.0;
}

stbir_real lanczos3Support(stbir_real, void*) { return 3.0; }

} // namespace

extern "C" JNIEXPORT jboolean JNICALL
Java_io_github_xjogger_fakekomga115_reader_viewer_PageResampler_resizeNative(
        JNIEnv* env, jobject, jobject input, jobject output, jint filter, jdouble top, jdouble bottom) {
    LockedBitmap source(env, input);
    if (!source) return JNI_FALSE;
    LockedBitmap target(env, output);
    if (!target || filter < 0 || filter > 3) return JNI_FALSE;

    STBIR_RESIZE resize;
    // Android ARGB_8888 stores RGBA bytes in memory. Filter premultiplied channels
    // together to preserve coverage at transparent edges and keep opaque pages opaque.
    stbir_resize_init(&resize, source.pixels, source.info.width, source.info.height, source.info.stride,
                      target.pixels, target.info.width, target.info.height, target.info.stride,
                      STBIR_RGBA_PM, STBIR_TYPE_UINT8);
    const bool sameWidth = source.info.width == target.info.width;
    const bool sameRows = top == floor(top) && bottom - top == target.info.height;
    constexpr stbir_filter filters[] = {
        STBIR_FILTER_MITCHELL, STBIR_FILTER_BOX, STBIR_FILTER_CATMULLROM, STBIR_FILTER_DEFAULT
    };
    stbir_set_filters(&resize, sameWidth ? STBIR_FILTER_POINT_SAMPLE : filters[filter],
                      sameRows ? STBIR_FILTER_POINT_SAMPLE : filters[filter]);
    if (filter == 3) {
        stbir_set_filter_callbacks_new(&resize,
            sameWidth ? nullptr : lanczos3, sameWidth ? nullptr : lanczos3Support, nullptr,
            sameRows ? nullptr : lanczos3, sameRows ? nullptr : lanczos3Support, nullptr);
    }
    if (!stbir_set_input_subrect(&resize, 0.0, top / source.info.height, 1.0, bottom / source.info.height)) {
        return JNI_FALSE;
    }
    if (!stbir_resize_extended(&resize)) return JNI_FALSE;
    // Negative lobes can overshoot at alpha edges. Keep the result valid for Android's
    // premultiplied compositor, with a fast path for opaque sources.
    if ((source.info.flags & ANDROID_BITMAP_FLAGS_ALPHA_MASK) != ANDROID_BITMAP_FLAGS_ALPHA_OPAQUE) {
        auto* row = static_cast<unsigned char*>(target.pixels);
        for (uint32_t y = 0; y < target.info.height; ++y, row += target.info.stride) {
            for (uint32_t x = 0; x < target.info.width; ++x) {
                auto* pixel = row + 4 * x;
                for (int c = 0; c < 3; ++c) if (pixel[c] > pixel[3]) pixel[c] = pixel[3];
            }
        }
    }
    return JNI_TRUE;
}
