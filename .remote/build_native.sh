#!/bin/bash
# 2. 使用 OHOS SDK toolchain 直接构建 ijkplayer native 模块（arm64-v8a）
set -e
SDK=/data/ijk_build/ohos-sdk-15/linux/15
NATIVE=$SDK/native
CMAKE=$NATIVE/build-tools/cmake/bin/cmake
NINJA=$NATIVE/build-tools/cmake/bin/ninja
SRC=/data/ijk_build/ohos_ijkplayer/ijkplayer/src/main/cpp
BUILD=/data/ijk_build/native_build/arm64-v8a
export OHOS_SDK_NATIVE=$NATIVE
export OHOS_ARCH=arm64-v8a

rm -rf $BUILD
mkdir -p $BUILD

cd $BUILD
"$CMAKE" \
  -DOHOS_ARCH=arm64-v8a \
  -DCMAKE_TOOLCHAIN_FILE=$NATIVE/build/cmake/ohos.toolchain.cmake \
  -DCMAKE_BUILD_TYPE=RelWithDebInfo \
  -DOHOS_STL=c++_shared \
  -DCMAKE_SKIP_RPATH=true \
  -DCMAKE_LIBRARY_OUTPUT_DIRECTORY=$BUILD/output \
  -G Ninja \
  $SRC 2>&1 | tail -20

echo "=== building ==="
"$NINJA" -j 16 2>&1 | tail -15

echo "=== output so files ==="
ls -la $BUILD/output/
echo "NATIVE_BUILD_OK"
