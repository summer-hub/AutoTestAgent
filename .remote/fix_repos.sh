#!/bin/bash
set -e
cd /data/ijk_build

echo "=== fetch soundtouch ijk-r0.1.2-dev ==="
cd soundtouch
git fetch --depth=1 origin ijk-r0.1.2-dev
git checkout FETCH_HEAD 2>/dev/null
ls doc/ 2>/dev/null && echo "soundtouch doc OK"
cd ..

echo "=== fetch libyuv ijk-r0.2.1-dev ==="
cd libyuv
git fetch --depth=1 origin ijk-r0.2.1-dev
git checkout FETCH_HEAD 2>/dev/null
ls doc/ 2>/dev/null && echo "libyuv doc OK"
cd ..

echo "=== clone gitcode tpc_c_cplusplus ==="
git clone --depth=1 https://gitcode.com/CPF-ApplicationTPC/tpc_c_cplusplus.git tpc_gitcode 2>&1 | tail -1
ls tpc_gitcode/thirdparty/ | grep -iE "ffmpeg|openssl|soundtouch|libyuv|yuv"
echo "=== openssl version in gitcode repo ==="
grep -E "^pkgname|^pkgver" tpc_gitcode/thirdparty/openssl/HPKBUILD
echo "=== ffmpeg ff8.0 HPKBUILD key fields ==="
grep -E "^pkgname|^pkgver|^archs|^depends|^source" tpc_gitcode/thirdparty/ohos_ffmpeg-ff8.0/HPKBUILD
