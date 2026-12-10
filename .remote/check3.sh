#!/bin/bash
cd /data/ijk_build
echo "=== search openssl_3.4.3 refs in tpc_gitcode ==="
grep -rl "openssl_3.4.3" tpc_gitcode/ --include=HPKBUILD --include="*.md" --include="*.sh" 2>/dev/null | head
echo "=== search HPKBUILD in soundtouch tree ==="
find soundtouch -name "HPKBUILD" -o -name "*.patch" | head
echo "=== search HPKBUILD in libyuv tree ==="
find libyuv -name "HPKBUILD" -o -name "*.patch" | head
echo "=== ohos_ijkplayer repo top ==="
ls ohos_ijkplayer/
echo "=== search soundtouch/yuv/openssl in ohos_ijkplayer ==="
grep -rln "soundtouch-ijk\|libyuv-ijk\|openssl_3.4.3\|thirdparty" ohos_ijkplayer/ --include="*.md" --include="*.sh" --include="HPKBUILD" 2>/dev/null | head
echo "=== tpc_gitcode community dir ==="
ls tpc_gitcode/community/ 2>/dev/null | head -30
