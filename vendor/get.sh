#!/bin/sh
# Downloads the linux2wasm engine and Linux image into this folder and checks every file against a pinned sha256.
# They are not in git: the Linux image is GPL software (see ../README.md, "What is inside").
set -eu
cd "$(dirname "$0")"
V86=0.5.473
# A commit, not a branch: copy/v86 changed these files on master on 2026-12-29 and every download stopped at the checksum.
BIOS="https://raw.githubusercontent.com/copy/v86/b8a39b11dd2076870699e6cac053556271b9bfab/bios"
get() { # name url sha256
  if [ -f "$1" ] && echo "$3  $1" | shasum -a 256 -c - >/dev/null 2>&1; then echo "ok    $1"; return; fi
  curl -fsSL --retry 3 -o "$1.part" "$2"
  echo "$3  $1.part" | shasum -a 256 -c - >/dev/null || { echo "checksum mismatch: $1" >&2; rm -f "$1.part"; exit 1; }
  mv "$1.part" "$1"; echo "fetched $1"
}
get libv86.mjs  "https://cdn.jsdelivr.net/npm/v86@$V86/build/libv86.mjs" f9f3b4cae7dafb882e10e51aae9137ec52d5aed5ffbc9026f9081c73bbaae4c8
get v86.wasm    "https://cdn.jsdelivr.net/npm/v86@$V86/build/v86.wasm"   2f0c4150f266415b754a84a32e6f8e4c975a1d3abb94c78b047fa30027db1ef1
get seabios.bin "$BIOS/seabios.bin" 73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98
get vgabios.bin "$BIOS/vgabios.bin" a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880
get linux.bin   "https://i.copy.sh/buildroot-bzimage68.bin" 507a759c70ab7a490a233be454d0b5b88bc667956a410b531cb4edc091e2eb1c

# The unkernel engine (unkernel.js): a real Linux 7.x kernel compiled to WebAssembly, and Alpine Linux 3.24 (aarch64).
# From the pinned GitHub release of github.com/pithings/unkernel: the SDK is MIT, the kernel GPL-2.0 (unkernel/LICENSE).
UNK=v0.2.0-261128-df6d726
UREL="https://github.com/pithings/unkernel/releases/download/$UNK"
get alpine.erofs "$UREL/alpine.erofs" 9d6c94d4bede21d514c1648d82a148b9033445de5e9cf2016ac1ba272b8ce961
if [ ! -f unkernel/.version ] || [ "$(cat unkernel/.version)" != "$UNK" ]; then
  get unkernel.tgz "$UREL/unkernel.tgz" 0ebeec77c56961336cf2714de33e24566aaf940d55ea3b19fa4b08f642c16dfd
  mkdir -p unkernel/_chunks
  tar -xzf unkernel.tgz -C unkernel --strip-components=1 package/LICENSE package/LICENSE-MIT package/THIRD-PARTY.md
  tar -xzf unkernel.tgz -C unkernel --strip-components=2 package/dist/web.mjs package/dist/unkernel.wasm \
    package/dist/_chunks/core.mjs package/dist/_chunks/vk-host.mjs package/dist/_chunks/vk-shader.mjs
  rm -f unkernel.tgz
  echo "$UNK" >unkernel/.version
  echo "fetched unkernel $UNK"
else
  echo "ok    unkernel $UNK"
fi

# Python 3 for the unkernel pod: Alpine's own signed packages, copied unchanged to a release of this repository so
# their URLs never move (Alpine's mirror drops a package when a newer build lands). Installed on first use, offline.
mkdir -p apk
AREL="https://github.com/flisk-sh/linux2wasm/releases/download/apk-alpine3.24-python3.14"
while read -r sum name; do get "apk/$name" "$AREL/$name" "$sum"; done <<'APKS'
28cb76bb6d11d2a55c3061b5fcb2ab84996412a248b2c9fe52bb710d0a2a84e7 libbz2-1.0.8-r6.apk
cf19455af9c5c9dcd3915294d299f743553855519431bba38577b8c4a23c4373 libexpat-2.11.0-r0.apk
231d78957b26072bee17deab6cfc26c6ad3336ab52435f479ad63a2af1e6d1d4 libffi-3.8.2-r0.apk
369aaa6e9d099a737bad6dd3e6c2fe7bb1547ca26d22b94ee0411228f709b403 libgcc-15.2.0-r5.apk
51a7aa4b3ec40b144d0801c0544e0a9f62e2a41d04b6067bb5e95786040741c6 libncursesw-6.6_p20260516-r0.apk
a6912c654c821db4f8a801321709205bd482b0e515b862f2d02045e21b73d97d libpanelw-6.6_p20260516-r0.apk
2302e766d4e4926038ec166ecb85837ee884576115236ddb565e3a5fca4a11d7 libstdc++-15.2.0-r5.apk
358959600f99f58deee30ca9089c7f6f0f1bd73cc0021e321a7dbf6f735935c6 mpdecimal-4.0.1-r0.apk
e0c546b9461bdce206a90bc720cb69aa4628b5a5b8d908c3e5084e00f28f6a9d ncurses-terminfo-base-6.6_p20260516-r0.apk
5b3b31cb75a51d0b4956d128f3d737be654740590c0262c4fbd6aae2dfb2afb4 python3-3.14.10-r2.apk
9f0ae0923c02b0d6aba62e9173542b65396ba3f0efefcbf087ea32f1120e7b34 readline-8.3.3-r1.apk
b39d8d73c1208838a436f2d481ba605b52a095f8d6ff781556eafc81cd1a13e9 sqlite-libs-3.53.4-r0.apk
9be375832e747afe14f98e400e8b55d8f6fde25e41663090c81600628daab093 xz-libs-5.8.4-r0.apk
APKS
