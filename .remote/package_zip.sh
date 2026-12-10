#!/bin/bash
set -e
OUT=/data/ijk_build/native_build/arm64-v8a/output
TP=/data/ijk_build/ohos_ijkplayer/ijkplayer/src/main/cpp/third_party
CPPSHARED=/data/ijk_build/ohos-sdk-15/linux/15/native/llvm/lib/aarch64-linux-ohos/libc++_shared.so
STAGE=/data/ijk_build/package/ohos_ijkplayer_arm64-libs/arm64-v8a

rm -rf /data/ijk_build/package
mkdir -p $STAGE

# ijkplayer 构建产物（4 个）
cp -f $OUT/libijkplayer.so $OUT/libijksdl.so $OUT/libijkplayer_napi.so $OUT/libijkplayer_audio_napi.so $STAGE/
# FFmpeg ohos-n8.0（7 个）
cp -f $TP/ffmpeg/ffmpeg/arm64-v8a/lib/lib{avcodec,avdevice,avfilter,avformat,avutil,swresample,swscale}.so $STAGE/
# OpenSSL 3.4.3（2 个）
cp -f $TP/openssl/arm64-v8a/lib/libssl.so.3 $TP/openssl/arm64-v8a/lib/libcrypto.so.3 $STAGE/
# libc++_shared（c++_shared STL 运行时）
cp -f $CPPSHARED $STAGE/

cat > /data/ijk_build/package/ohos_ijkplayer_arm64-libs/README.txt << 'EOF'
ohos_ijkplayer arm64-v8a 预编译动态库
=====================================
来源: https://gitcode.com/CPF-ApplicationTPC/ohos_ijkplayer (master)
构建方式: README "Building from Source" 流程
  - lycium 交叉编译: zlib_1_3_1 / openssl_3.4.3 / ohos_ffmpeg-ff8.0(ohos-n8.0) / libyuv-ijk / soundtouch-ijk
  - OHOS SDK native (API 26 Beta, linux-x64) + ohos.toolchain.cmake, arm64-v8a, RelWithDebInfo, c++_shared

ijkplayer 本体:
  libijkplayer_napi.so      NAPI 入口 (XComponent libraryname)
  libijkplayer_audio_napi.so 纯音频 NAPI 入口
  libijkplayer.so           播放器核心
  libijksdl.so              SDL 适配层

第三方依赖 (预编译, 需随包分发):
  libavcodec.so libavdevice.so libavfilter.so libavformat.so
  libavutil.so libswresample.so libswscale.so   (FFmpeg ohos-n8.0, LGPL-2.1)
  libssl.so.3 libcrypto.so.3                    (OpenSSL 3.4.3)
  libc++_shared.so                              (OHOS NDK 运行时)

系统集成库 (libEGL/libace_napi.z/libuv/libnative_*.so 等) 由设备系统提供, 不随包分发。

用法: 将 arm64-v8a 下所有 .so 放入应用模块 libs/arm64-v8a/ (或 HAR 的 libs/arm64-v8a/)。
构建日期: 2026-11-24
EOF

cd /data/ijk_build/package
zip -r -q ohos_ijkplayer_arm64-libs.zip ohos_ijkplayer_arm64-libs
echo "=== zip content ==="
unzip -l ohos_ijkplayer_arm64-libs.zip
echo "PACKAGE_OK: /data/ijk_build/package/ohos_ijkplayer_arm64-libs.zip"
