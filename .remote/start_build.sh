#!/bin/bash
cd /data/ijk_build/ohos_ijkplayer/tpc_c_cplusplus

echo "=== zlib_1_3_1 HPKBUILD ==="
if [ -f community/zlib_1_3_1/HPKBUILD ]; then
  sed -i 's/^archs=.*/archs=("arm64-v8a")/' community/zlib_1_3_1/HPKBUILD
  grep -E "^pkgname|^pkgver|^archs|^buildtools" community/zlib_1_3_1/HPKBUILD
else
  find . -maxdepth 3 -iname "*zlib*" -type d
fi

echo "=== try install texinfo again (non-fatal) ==="
apt-get install -y -qq texinfo >/dev/null 2>&1 && echo "texinfo ok" || echo "texinfo skip"

echo "=== start build in background ==="
cd lycium
LOG=/data/ijk_build/build_thirdparty.log
: > $LOG
nohup setsid bash -c 'export OHOS_SDK=/data/ijk_build/ohos-sdk-15/linux/15; cd /data/ijk_build/ohos_ijkplayer/tpc_c_cplusplus/lycium; bash build.sh zlib_1_3_1 openssl_3.4.3 ohos_ffmpeg-ff8.0 libyuv-ijk soundtouch-ijk' >> $LOG 2>&1 &
echo "BUILD_PID=$!"
sleep 5
tail -5 $LOG
