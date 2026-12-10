#!/bin/bash
set -e
OUT=/data/ijk_build/native_build/arm64-v8a/output
TP=/data/ijk_build/ohos_ijkplayer/ijkplayer/src/main/cpp/third_party
CPPSHARED=/data/ijk_build/ohos-sdk-15/linux/15/native/llvm/lib/aarch64-linux-ohos/libc++_shared.so
PKG=/data/ijk_build/package/ohos_ijkplayer_arm64
rm -rf /data/ijk_build/package
mkdir -p $PKG/third_party/ffmpeg/ffmpeg $PKG/ijkplayer_libs

# ---- third_party：按 README 结构图四个库分开，仅保留构建必需部分 ----
# ffmpeg: ffmpeg/ffmpeg/arm64-v8a/{include,lib}
cp -a $TP/ffmpeg/ffmpeg/arm64-v8a $PKG/third_party/ffmpeg/ffmpeg/arm64-v8a
rm -rf $PKG/third_party/ffmpeg/ffmpeg/arm64-v8a/bin $PKG/third_party/ffmpeg/ffmpeg/arm64-v8a/share
# openssl: openssl/arm64-v8a/{include,lib}
mkdir -p $PKG/third_party/openssl
cp -a $TP/openssl/arm64-v8a $PKG/third_party/openssl/arm64-v8a
rm -rf $PKG/third_party/openssl/arm64-v8a/bin $PKG/third_party/openssl/arm64-v8a/share $PKG/third_party/openssl/arm64-v8a/ssl $PKG/third_party/openssl/arm64-v8a/lib/pkgconfig $PKG/third_party/openssl/arm64-v8a/lib/cmake $PKG/third_party/openssl/arm64-v8a/lib/engines-3 $PKG/third_party/openssl/arm64-v8a/lib/ossl-modules
# soundtouch: include + arm64-v8a/{include,lib}
mkdir -p $PKG/third_party/soundtouch
cp -a $TP/soundtouch/include $PKG/third_party/soundtouch/include
cp -a $TP/soundtouch/arm64-v8a $PKG/third_party/soundtouch/arm64-v8a
rm -rf $PKG/third_party/soundtouch/arm64-v8a/bin $PKG/third_party/soundtouch/arm64-v8a/share $PKG/third_party/soundtouch/arm64-v8a/lib/pkgconfig
# yuv: include + arm64-v8a/{include,lib}
mkdir -p $PKG/third_party/yuv
cp -a $TP/yuv/include $PKG/third_party/yuv/include
cp -a $TP/yuv/arm64-v8a $PKG/third_party/yuv/arm64-v8a
rm -rf $PKG/third_party/yuv/arm64-v8a/bin $PKG/third_party/yuv/arm64-v8a/share $PKG/third_party/yuv/arm64-v8a/lib/pkgconfig

# ---- ijkplayer 本体 so ----
mkdir -p $PKG/ijkplayer_libs/arm64-v8a
cp -f $OUT/libijkplayer.so $OUT/libijksdl.so $OUT/libijkplayer_napi.so $OUT/libijkplayer_audio_napi.so $PKG/ijkplayer_libs/arm64-v8a/
cp -f $CPPSHARED $PKG/ijkplayer_libs/arm64-v8a/

cat > $PKG/README.txt << 'EOF'
ohos_ijkplayer arm64-v8a 预编译产物（按 README "Building from Source" 目录结构，各库分开）
========================================================================================
来源: https://gitcode.com/CPF-ApplicationTPC/ohos_ijkplayer (master)

目录结构（与 README third_party 结构图一致，ffmpeg / openssl / soundtouch / yuv 分开存放）:
  third_party/                       # 对应 ijkplayer/src/main/cpp/third_party/
    ffmpeg/ffmpeg/arm64-v8a/         # FFmpeg ohos-n8.0: libavcodec/libavdevice/libavfilter/libavformat/libavutil/libswresample/libswscale + 头文件
    openssl/arm64-v8a/               # OpenSSL 3.4.3: libssl.so.3 / libcrypto.so.3 + 头文件
    soundtouch/                      # soundtouch ijk-r0.1.2-dev: include/ + arm64-v8a/lib/libsoundtouch.a
    yuv/                             # libyuv ijk-r0.2.1-dev: include/ + arm64-v8a/lib/libyuv.a
  ijkplayer_libs/arm64-v8a/          # ijkplayer 模块构建产物:
                                     #   libijkplayer_napi.so       NAPI 入口（XComponent libraryname: ijkplayer_napi）
                                     #   libijkplayer_audio_napi.so 纯音频 NAPI 入口
                                     #   libijkplayer.so            播放器核心
                                     #   libijksdl.so               SDL 适配层
                                     #   libc++_shared.so           c++_shared 运行时

构建方式:
  - lycium 交叉编译: zlib_1_3_1 -> openssl_3.4.3 -> ohos_ffmpeg-ff8.0(ohos-n8.0)，libyuv-ijk、soundtouch-ijk
  - OHOS SDK native (API 26 Beta) + ohos.toolchain.cmake, arm64-v8a, RelWithDebInfo, c++_shared
  - README 步骤 5 的 x86_64/lib64 -> lib 重命名仅影响 x86_64（本包仅 arm64-v8a，不受影响）

使用:
  1. third_party/ 整体放入工程 ijkplayer/src/main/cpp/third_party/（仅含 arm64-v8a 产物）
  2. ijkplayer_libs/arm64-v8a/ 即最终模块 so，等价于 IDE 构建产物，直接放 HAR/HAP 的 libs/arm64-v8a/
构建日期: 2026-11-24
EOF

cd /data/ijk_build/package
zip -r -q ohos_ijkplayer_arm64.zip ohos_ijkplayer_arm64
echo "=== structure ==="
unzip -l ohos_ijkplayer_arm64.zip | grep -vE "include/|man" | head -45
echo "=== counts ==="
unzip -l ohos_ijkplayer_arm64.zip | tail -2
find /data/ijk_build/package/ohos_ijkplayer_arm64 -type f | wc -l
echo "PACKAGE_OK"
