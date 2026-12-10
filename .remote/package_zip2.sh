#!/bin/bash
set -e
# 按 README third_party 目录结构分开打包（ffmpeg/openssl/soundtouch/yuv 四个独立目录）
# ijkplayer 本体 so 单独目录（IDE 构建产物）
OUT=/data/ijk_build/native_build/arm64-v8a/output
TP=/data/ijk_build/ohos_ijkplayer/ijkplayer/src/main/cpp/third_party
CPPSHARED=/data/ijk_build/ohos-sdk-15/linux/15/native/llvm/lib/aarch64-linux-ohos/libc++_shared.so
PKG=/data/ijk_build/package/ohos_ijkplayer_arm64
rm -rf /data/ijk_build/package
mkdir -p $PKG

# ---- third_party：完全对齐 README 步骤4-6 及目录结构图（各库分开）----
cp -a $TP $PKG/third_party

# ---- ijkplayer 本体 so（IDE 构建产物，README "Build and Run in IDE"）----
mkdir -p $PKG/ijkplayer_libs/arm64-v8a
cp -f $OUT/libijkplayer.so $OUT/libijksdl.so $OUT/libijkplayer_napi.so $OUT/libijkplayer_audio_napi.so $PKG/ijkplayer_libs/arm64-v8a/
cp -f $CPPSHARED $PKG/ijkplayer_libs/arm64-v8a/

cat > $PKG/README.txt << 'EOF'
ohos_ijkplayer arm64-v8a 预编译产物（按 README "Building from Source" 目录结构分开打包）
====================================================================================
来源: https://gitcode.com/CPF-ApplicationTPC/ohos_ijkplayer (master)

目录结构（与 README third_party 结构图一致，各库分开）:
  third_party/                    # 对应 ijkplayer/src/main/cpp/third_party/
    ffmpeg/ffmpeg/arm64-v8a/      # FFmpeg ohos-n8.0 (libavcodec/libavdevice/libavfilter/libavformat/libavutil/libswresample/libswscale + include)
    openssl/arm64-v8a/            # OpenSSL 3.4.3 (libssl.so.3 / libcrypto.so.3 + include)
    soundtouch/                   # soundtouch ijk-r0.1.2-dev (include + arm64-v8a/lib/libsoundtouch.a)
    yuv/                          # libyuv ijk-r0.2.1-dev (include + arm64-v8a/lib/libyuv.a)
  ijkplayer_libs/arm64-v8a/       # ijkplayer 模块构建产物 (libijkplayer_napi.so / libijkplayer_audio_napi.so / libijkplayer.so / libijksdl.so / libc++_shared.so)

构建方式:
  - lycium 交叉编译: zlib_1_3_1 / openssl_3.4.3 / ohos_ffmpeg-ff8.0(ohos-n8.0) / libyuv-ijk / soundtouch-ijk
  - OHOS SDK native (API 26 Beta) + ohos.toolchain.cmake, arm64-v8a, RelWithDebInfo, c++_shared
  - 第三方依赖: x86_64 的 lib64->lib 重命名已在 third_party/openssl 中处理; arm64-v8a 无需处理

使用:
  1. 将 third_party/ 整个目录覆盖到工程 ijkplayer/src/main/cpp/third_party/（仅含 arm64-v8a，IDE 构建时只编 arm64）
  2. ijkplayer_libs/arm64-v8a/ 下为最终模块 so（等同于 IDE 构建产物），可直接用于 HAR/HAP 的 libs/arm64-v8a
构建日期: 2026-11-24
EOF

cd /data/ijk_build/package
zip -r -q ohos_ijkplayer_arm64.zip ohos_ijkplayer_arm64
echo "=== zip top structure ==="
unzip -l ohos_ijkplayer_arm64.zip | head -40
echo "..."
echo "=== total ==="
unzip -l ohos_ijkplayer_arm64.zip | tail -3
echo "PACKAGE_OK: /data/ijk_build/package/ohos_ijkplayer_arm64.zip"
