#!/bin/bash
SDK=/data/ijk_build/ohos-sdk-15/linux/15
RE=$SDK/native/llvm/bin/llvm-readelf
OUT=/data/ijk_build/native_build/arm64-v8a/output
TP=/data/ijk_build/ohos_ijkplayer/ijkplayer/src/main/cpp/third_party

echo "=== NEEDED of libijkplayer_napi.so ==="
$RE -d $OUT/libijkplayer_napi.so | grep NEEDED
echo "=== NEEDED of libijkplayer.so ==="
$RE -d $OUT/libijkplayer.so | grep NEEDED
echo "=== NEEDED of libijksdl.so ==="
$RE -d $OUT/libijksdl.so | grep NEEDED
echo "=== arch check ==="
$RE -h $OUT/libijkplayer_napi.so | grep -E "Machine|Class"
echo "=== libc++_shared in SDK ==="
find $SDK/native/llvm/lib -name "libc++_shared.so" -path "*aarch64*" 2>/dev/null
ls $SDK/native/llvm/lib/aarch64-linux-ohos/c++/ 2>/dev/null | head
echo "=== ffmpeg so sonames ==="
for f in $TP/ffmpeg/ffmpeg/arm64-v8a/lib/*.so; do $RE -d $f | grep -m1 SONAME; done
