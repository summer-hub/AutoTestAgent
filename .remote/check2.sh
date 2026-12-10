#!/bin/bash
cd /data/ijk_build
echo "=== soundtouch top-level dirs ==="
find soundtouch -maxdepth 1 -type d
echo "=== soundtouch any 'ijk' related dirs ==="
find soundtouch -maxdepth 2 -iname "*ijk*" -o -maxdepth 2 -iname "*doc*" | head
echo "=== libyuv top-level dirs ==="
find libyuv -maxdepth 1 -type d
echo "=== libyuv any 'ijk' related dirs ==="
find libyuv -maxdepth 2 -iname "*ijk*" -o -maxdepth 2 -iname "*doc*" | head
echo "=== tpc_gitcode openssl dirs ==="
ls tpc_gitcode/thirdparty/ | grep -iE "ssl|crypt"
echo "=== openssl_3.4.3 dir? ==="
ls tpc_gitcode/thirdparty/openssl_3.4.3/ 2>/dev/null || echo "no openssl_3.4.3 dir"
echo "=== full ffmpeg HPKBUILD (first 100 lines) ==="
head -100 tpc_gitcode/thirdparty/ohos_ffmpeg-ff8.0/HPKBUILD
