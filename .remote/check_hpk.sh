#!/bin/bash
for f in \
  /data/ijk_build/tpc_c_cplusplus/thirdparty/ohos_ffmpeg-ff8.0/HPKBUILD \
  /data/ijk_build/tpc_c_cplusplus/thirdparty/openssl/HPKBUILD \
  /data/ijk_build/soundtouch/doc/soundtouch-ijk/HPKBUILD \
  /data/ijk_build/libyuv/doc/libyuv-ijk/HPKBUILD ; do
  echo "######## $f"
  if [ -f "$f" ]; then
    grep -E "^pkgname|^pkgver|^pkgrel|^archs|^depends|^makedepends|^source|^downloadpackage|^buildtools|^builddir|^packagename" "$f"
  else
    echo "NOT FOUND"
  fi
done
echo "######## thirdparty dirs"
ls /data/ijk_build/tpc_c_cplusplus/thirdparty/
echo "######## ffmpeg HPKBUILD build() section (first 80 lines)"
sed -n '1,90p' /data/ijk_build/tpc_c_cplusplus/thirdparty/ohos_ffmpeg-ff8.0/HPKBUILD
