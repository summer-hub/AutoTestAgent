#!/bin/bash
cd /data/ijk_build

fetch_tar() {
  local name=$1 repo=$2 branch=$3 tries=0
  while [ $tries -lt 5 ]; do
    tries=$((tries+1))
    echo "--- attempt $tries for $name ---"
    if curl -sL --connect-timeout 15 --max-time 240 -o /tmp/$name.tar.gz \
        "https://codeload.github.com/$repo/tar.gz/refs/heads/$branch"; then
      if tar tzf /tmp/$name.tar.gz >/dev/null 2>&1; then
        tar xzf /tmp/$name.tar.gz
        rm -rf $name
        mv $name-$branch $name
        echo "OK $name"
        return 0
      fi
    fi
    sleep 3
  done
  echo "FAIL $name"
  return 1
}

fetch_tar soundtouch bilibili/soundtouch ijk-r0.1.2-dev || true
fetch_tar libyuv bilibili/libyuv ijk-r0.2.1-dev || true

echo "=== check doc dirs ==="
ls soundtouch/doc/ 2>/dev/null || echo "soundtouch doc missing"
ls libyuv/doc/ 2>/dev/null || echo "libyuv doc missing"

echo "=== clone gitcode tpc_c_cplusplus ==="
rm -rf tpc_gitcode
for i in 1 2 3; do
  git clone --depth=1 https://gitcode.com/CPF-ApplicationTPC/tpc_c_cplusplus.git tpc_gitcode && break
  rm -rf tpc_gitcode; sleep 3
done
ls tpc_gitcode/thirdparty/ 2>/dev/null | grep -iE "ffmpeg|openssl" || echo "tpc clone issue"
echo "=== openssl version ==="
grep -E "^pkgname|^pkgver" tpc_gitcode/thirdparty/openssl/HPKBUILD 2>/dev/null
echo "=== ffmpeg HPKBUILD ==="
grep -E "^pkgname|^pkgver|^archs|^depends|^source" tpc_gitcode/thirdparty/ohos_ffmpeg-ff8.0/HPKBUILD 2>/dev/null
