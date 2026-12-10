#!/bin/bash
set -e
cd /data/ijk_build
echo "=== ohos_ijkplayer/doc ==="
ls ohos_ijkplayer/doc/
echo "=== make SDK path link ==="
mkdir -p /data/ijk_build/ohos-sdk-15/linux
ln -sfn /data/ohos-sdk/linux /data/ijk_build/ohos-sdk-15/linux/15
ls /data/ijk_build/ohos-sdk-15/linux/15/ | head -8
echo "=== place tpc_c_cplusplus inside ohos_ijkplayer (as prebuild.sh expects) ==="
rm -rf ohos_ijkplayer/tpc_c_cplusplus
cp -a tpc_gitcode ohos_ijkplayer/tpc_c_cplusplus
ls ohos_ijkplayer/tpc_c_cplusplus/ | head
echo "=== copy ijk deps into thirdparty ==="
cp -arf ohos_ijkplayer/doc/libyuv-ijk ohos_ijkplayer/tpc_c_cplusplus/thirdparty/ 2>&1
cp -arf ohos_ijkplayer/doc/soundtouch-ijk ohos_ijkplayer/tpc_c_cplusplus/thirdparty/ 2>&1
ls ohos_ijkplayer/tpc_c_cplusplus/thirdparty/ | grep -E "libyuv|soundtouch|ffmpeg|openssl"
echo "=== check toolchain .cmd files needed by build.sh ==="
ls /data/ohos-sdk/linux/native/llvm/bin/ | grep -c "cmd" || echo "0 cmd files"
echo "=== community openssl_3.4.3 present ==="
ls ohos_ijkplayer/tpc_c_cplusplus/community/ | grep openssl
