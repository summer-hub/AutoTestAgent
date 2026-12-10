#!/bin/bash
cd /data/ijk_build/ohos_ijkplayer/tpc_c_cplusplus

echo "=== Buildtools ==="
ls lycium/Buildtools/ | head
echo "=== check required cmds ==="
MISSING=""
for cmd in gcc g++ cmake make pkg-config autoconf autoreconf automake patch unzip tar git ninja curl sha512sum wget meson nasm yasm texinfo; do
  if ! which $cmd >/dev/null 2>&1; then MISSING="$MISSING $cmd"; fi
done
echo "MISSING:$MISSING"
if [ -n "$MISSING" ]; then
  apt-get update -qq 2>&1 | tail -1
  apt-get install -y -qq $MISSING 2>&1 | tail -3
fi

echo "=== set archs to arm64-v8a only ==="
for f in community/openssl_3.4.3/HPKBUILD thirdparty/ohos_ffmpeg-ff8.0/HPKBUILD thirdparty/libyuv-ijk/HPKBUILD thirdparty/soundtouch-ijk/HPKBUILD; do
  if [ -f "$f" ]; then
    sed -i 's/^archs=.*/archs=("arm64-v8a")/' "$f"
    echo "--- $f:"; grep -E "^pkgname|^pkgver|^archs|^depends|^buildtools" "$f"
  else
    echo "MISSING $f"
  fi
done
echo "=== done ==="
