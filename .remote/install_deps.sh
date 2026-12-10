#!/bin/bash
# 1. 将 lycium 构建产物拷入 ijkplayer third_party（仅 arm64-v8a）
set -e
cd /data/ijk_build/ohos_ijkplayer
TPC=tpc_c_cplusplus/lycium/usr
TP=ijkplayer/src/main/cpp/third_party

echo "=== lycium usr output ==="
ls $TPC/

mkdir -p $TP/ffmpeg/ffmpeg $TP/yuv $TP/soundtouch $TP/openssl

# ffmpeg: usr/ohos_ffmpeg-ff8.0 -> third_party/ffmpeg/ffmpeg/
cp -arf $TPC/ohos_ffmpeg-ff8.0/. $TP/ffmpeg/ffmpeg/
# yuv
cp -arf $TPC/yuv/. $TP/yuv/
# soundtouch
cp -arf $TPC/soundtouch/. $TP/soundtouch/
# openssl_3.4.3 -> openssl
cp -arf $TPC/openssl_3.4.3/. $TP/openssl/
# x86_64 特有的 lib64 目录重命名（arm64 不受影响，但按 README 处理）
[ -d $TP/openssl/x86_64/lib64 ] && mv $TP/openssl/x86_64/lib64 $TP/openssl/x86_64/lib || true

echo "=== third_party tree (arm64 part) ==="
find $TP -maxdepth 3 -name "arm64-v8a" -exec ls -la {} \; | head -20
echo "=== ffmpeg arm64 libs ==="
ls $TP/ffmpeg/ffmpeg/arm64-v8a/lib/ 2>/dev/null
echo "=== openssl arm64 libs ==="
ls $TP/openssl/arm64-v8a/lib/ 2>/dev/null
echo "=== yuv arm64 libs ==="
ls $TP/yuv/arm64-v8a/lib/ 2>/dev/null
echo "=== soundtouch arm64 libs ==="
ls $TP/soundtouch/arm64-v8a/lib/ 2>/dev/null
echo "PREP_DEPS_OK"
