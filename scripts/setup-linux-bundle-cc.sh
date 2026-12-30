#!/usr/bin/env bash
set -euo pipefail

DEST=${1:?usage: setup-linux-bundle-cc.sh <toolchain-directory>}
case $(uname -s)-$(uname -m) in
  Linux-x86_64)
    arch=x86_64
    sha256=02aa270f183da276e5b5920b1dac44a63f1a49e55050ebde3aecc9eb82f93239
    ;;
  Linux-aarch64)
    arch=aarch64
    sha256=958ed7d1e00d0ea76590d27666efbf7a932281b3d7ba0c6b01b0ff26498f667f
    ;;
  *) echo 'The Linux bundle compiler needs a native Linux x64 or arm64 runner' >&2; exit 1 ;;
esac

version=0.15.2
zig_dist="zig-$arch-linux-$version"
mkdir -p "$DEST"
DEST=$(cd "$DEST" && pwd)
archive=${CODEGRAPH_ZIG_ARCHIVE:-"$DEST/$zig_dist.tar.xz"}
if [[ -z "${CODEGRAPH_ZIG_ARCHIVE:-}" ]]; then
  curl --retry 2 -fsSL "https://ziglang.org/download/$version/$zig_dist.tar.xz" -o "$archive"
fi
checksum=$(sha256sum < "$archive")
if [[ "${checksum%% *}" != "$sha256" ]]; then
  echo "[bundle] Zig archive SHA-256 mismatch: $archive" >&2
  exit 1
fi
echo "[bundle] verified $zig_dist ($sha256)" >&2
tar -xJf "$archive" -C "$DEST"

# Node's Linux releases require glibc 2.28. Keep the native libraries on that ABI.
cat > "$DEST/cc" <<WRAPPER
#!/usr/bin/env bash
# Cargo's cc crate can supply --target. Keep the glibc target last.
exec "\$(dirname -- "\$0")/$zig_dist/zig" cc "\$@" -target "$arch-linux-gnu.2.28"
WRAPPER
chmod +x "$DEST/cc"
printf '%s\n' "$DEST/cc"
