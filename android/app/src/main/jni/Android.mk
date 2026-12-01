LOCAL_PATH := $(call my-dir)

include $(CLEAR_VARS)
LOCAL_MODULE := mangaresample
LOCAL_SRC_FILES := manga_resample_jni.cpp
LOCAL_CPPFLAGS := -O3 -fvisibility=hidden
LOCAL_LDLIBS := -ljnigraphics -lm
LOCAL_LDFLAGS += -Wl,-z,max-page-size=16384 -Wl,-z,common-page-size=16384
include $(BUILD_SHARED_LIBRARY)
