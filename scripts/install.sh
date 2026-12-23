#!/bin/sh
# One-line installer for Open Skydive on macOS (Apple silicon) and Linux (x64).
# Verifies the SHA-256 digest before mounting or extracting.
set -eu

REPO="${SKYDIVE_REPO:-Valen-Team/open-skydive}"
BASE_URL="${SKYDIVE_RELEASE_BASE_URL:-https://github.com/$REPO/releases}"
MIRROR="${SKYDIVE_GITHUB_MIRROR:-}"
VERSION="${SKYDIVE_VERSION:-}"
INSTALL_DIR="${SKYDIVE_INSTALL_DIR:-}"
BIN_DIR="${SKYDIVE_BIN_DIR:-$HOME/.local/bin}"
MODE="auto"
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --version X.Y.Z       Install a specific release version
  --install-dir DIR     Target directory (/Applications or ~/Applications on macOS; ~/.local/opt/open-skydive on Linux)
  --bin-dir DIR         Directory for the open-skydive launcher on portable Linux (default: ~/.local/bin)
  --deb                 Install the Debian/Ubuntu .deb package using sudo apt-get
  --base-url URL        Override the GitHub releases base URL
  --dry-run             Resolve and print the download URL, SHA-256 and install path without installing
  -h, --help            Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || { echo "Missing value for --version" >&2; exit 1; }
      VERSION="$2"
      shift 2
      ;;
    --install-dir)
      [ "$#" -ge 2 ] || { echo "Missing value for --install-dir" >&2; exit 1; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    --bin-dir)
      [ "$#" -ge 2 ] || { echo "Missing value for --bin-dir" >&2; exit 1; }
      BIN_DIR="$2"
      shift 2
      ;;
    --deb)
      MODE="deb"
      shift
      ;;
    --base-url)
      [ "$#" -ge 2 ] || { echo "Missing value for --base-url" >&2; exit 1; }
      BASE_URL="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "Missing required command: $1" >&2
    exit 1
  }
}

valid_version() {
  printf '%s' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'
}

valid_sha256() {
  printf '%s' "$1" | grep -Eq '^[0-9a-fA-F]{64}$'
}

valid_asset_name() {
  name="$1"
  [ -n "$name" ] || return 1
  case "$name" in
    .|..|*..*|*/*|*\\*) return 1 ;;
  esac
  [ "$(printf '%s\n' "$name" | wc -l)" -eq 1 ] || return 1
  printf '%s\n' "$name" | LC_ALL=C grep -Eq '^[A-Za-z0-9._-]+$'
}

is_loopback_http_url() {
  [ "$(printf '%s\n' "$1" | wc -l)" -eq 1 ] || return 1
  printf '%s\n' "$1" | LC_ALL=C grep -Eq '^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?(/.*)?$'
}

valid_release_url() {
  url="$1"
  allow_loopback="$2"
  [ -n "$url" ] || return 1
  [ "$(printf '%s\n' "$url" | wc -l)" -eq 1 ] || return 1
  case "$url" in
    *[[:space:]]*|*\\*) return 1 ;;
  esac
  authority="${url#*://}"
  authority="${authority%%/*}"
  authority="${authority%%\?*}"
  authority="${authority%%\#*}"
  case "$authority" in
    ""|*@*) return 1 ;;
  esac
  case "$url" in
    https://*) return 0 ;;
    http://*)
      [ "$allow_loopback" -eq 1 ] && is_loopback_http_url "$url"
      return $?
      ;;
    *) return 1 ;;
  esac
}

valid_asset_url() {
  url="$1"
  valid_release_url "$url" "$ALLOW_LOOPBACK_HTTP" || return 1
  case "$url" in
    "${BASE_URL}/"*)
      rel="${url#"${BASE_URL}/"}"
      [ -n "$rel" ] || return 1
      rel_path="${rel%%\?*}"
      rel_path="${rel_path%%\#*}"
      case "/$rel_path/" in
        */../*) return 1 ;;
      esac
      if printf '%s\n' "$rel_path" | LC_ALL=C grep -Eiq '(^|/)(\.|%2e)(\.|%2e)(/|$)'; then
        return 1
      fi
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

apply_mirror() {
  url="$1"
  if [ -n "$MIRROR" ]; then
    prefix="${MIRROR%/}/"
    printf '%s%s' "$prefix" "$url"
  else
    printf '%s' "$url"
  fi
}

compute_sha256() {
  file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    echo "Missing SHA-256 tool (expected shasum, sha256sum or openssl)" >&2
    exit 1
  fi
}

need_cmd curl
while [ "${BASE_URL%/}" != "$BASE_URL" ]; do
  BASE_URL="${BASE_URL%/}"
done
if ! valid_release_url "$BASE_URL" 1; then
  echo "Invalid or insecure release base URL: $BASE_URL (must use https:// or local loopback http://)" >&2
  exit 1
fi
ALLOW_LOOPBACK_HTTP=0
if is_loopback_http_url "$BASE_URL"; then
  ALLOW_LOOPBACK_HTTP=1
fi
OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Darwin)
    if [ "$ARCH" != "arm64" ]; then
      echo "Open Skydive macOS packages require Apple silicon (arm64). Try https://valen-team.github.io/open-skydive/demo/ or run from source." >&2
      exit 1
    fi
    ASSET_KEY="darwin-arm64-dmg"
    if [ -z "$INSTALL_DIR" ]; then
      if [ -w "/Applications" ]; then
        INSTALL_DIR="/Applications"
      else
        INSTALL_DIR="$HOME/Applications"
      fi
    fi
    ;;
  Linux)
    if [ "$ARCH" != "x86_64" ] && [ "$ARCH" != "amd64" ]; then
      echo "Open Skydive Linux packages require x86_64 (amd64)." >&2
      exit 1
    fi
    if [ "$MODE" = "deb" ]; then
      ASSET_KEY="linux-x64-deb"
      [ -n "$INSTALL_DIR" ] || INSTALL_DIR="/opt/open-skydive"
    else
      ASSET_KEY="linux-x64-tar"
      [ -n "$INSTALL_DIR" ] || INSTALL_DIR="$HOME/.local/opt/open-skydive"
    fi
    ;;
  *)
    echo "Unsupported OS: $OS. On Windows, run scripts/install.ps1 in PowerShell." >&2
    exit 1
    ;;
esac

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/open-skydive-install.XXXXXX")"
MOUNT_DIR=""
cleanup() {
  if [ -n "$MOUNT_DIR" ] && [ -d "$MOUNT_DIR" ]; then
    hdiutil detach "$MOUNT_DIR" -quiet >/dev/null 2>&1 || hdiutil detach -force "$MOUNT_DIR" -quiet >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT INT TERM

ASSET_NAME=""
ASSET_URL=""
EXPECTED_SHA=""

parse_latest_json() {
  json_file="$1"
  key="$2"
  flat="$(tr -d '\r\n' < "$json_file")"
  ver="$(printf '%s' "$flat" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)".*/\1/p')"
  block="$(printf '%s' "$flat" | sed -n "s/.*\"$key\"[[:space:]]*:[[:space:]]*{\([^}]*\)}.*/\1/p")"
  if [ -z "$block" ]; then
    return 1
  fi
  name="$(printf '%s' "$block" | sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  url="$(printf '%s' "$block" | sed -n 's/.*"url"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  sha="$(printf '%s' "$block" | sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F]\{64\}\)".*/\1/p')"
  if ! valid_asset_name "$name"; then
    echo "Invalid asset name in release manifest: $name" >&2
    exit 1
  fi
  if ! valid_asset_url "$url"; then
    echo "Untrusted or invalid asset URL in release manifest: $url" >&2
    exit 1
  fi
  if ! valid_version "$ver" || ! valid_sha256 "$sha"; then
    echo "Invalid version or SHA-256 in release manifest" >&2
    exit 1
  fi
  VERSION="$ver"
  ASSET_NAME="$name"
  ASSET_URL="$url"
  EXPECTED_SHA="$(printf '%s' "$sha" | tr 'A-F' 'a-f')"
  return 0
}

if [ -n "$VERSION" ]; then
  valid_version "$VERSION" || { echo "Invalid version: $VERSION (expected X.Y.Z)" >&2; exit 1; }
else
  manifest_url="$(apply_mirror "$BASE_URL/latest/download/latest.json")"
  if curl -fsSL --retry 2 "$manifest_url" -o "$WORK_DIR/latest.json" 2>/dev/null; then
    parse_latest_json "$WORK_DIR/latest.json" "$ASSET_KEY" || true
  fi
fi

if [ -z "$VERSION" ]; then
  effective="$(curl -fsSL -o /dev/null -w '%{url_effective}' "$(apply_mirror "$BASE_URL/latest")")"
  effective="${effective%/}"
  VERSION="$(printf '%s' "$effective" | sed -n 's#.*/tag/v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)$#\1#p')"
  valid_version "$VERSION" || {
    echo "Could not determine the latest Open Skydive release from $BASE_URL/latest" >&2
    exit 1
  }
fi

if [ -z "$ASSET_NAME" ]; then
  case "$ASSET_KEY" in
    darwin-arm64-dmg) ASSET_NAME="Open-Skydive-${VERSION}-mac-arm64.dmg" ;;
    linux-x64-deb) ASSET_NAME="open-skydive_${VERSION}_amd64.deb" ;;
    linux-x64-tar) ASSET_NAME="open-skydive-linux-x64.tar.gz" ;;
  esac
  ASSET_URL="$BASE_URL/download/v${VERSION}/${ASSET_NAME}"
fi

if ! valid_asset_name "$ASSET_NAME"; then
  echo "Invalid asset name: $ASSET_NAME" >&2
  exit 1
fi
if ! valid_asset_url "$ASSET_URL"; then
  echo "Untrusted or invalid asset URL: $ASSET_URL" >&2
  exit 1
fi

if [ -z "$EXPECTED_SHA" ]; then
  sum_url="$(apply_mirror "${ASSET_URL}.sha256")"
  curl -fsSL --retry 3 "$sum_url" -o "$WORK_DIR/asset.sha256"
  EXPECTED_SHA="$(awk 'NR==1 {print tolower($1)}' "$WORK_DIR/asset.sha256")"
  valid_sha256 "$EXPECTED_SHA" || {
    echo "Invalid SHA-256 sidecar downloaded from $sum_url" >&2
    exit 1
  }
fi

DOWNLOAD_URL="$(apply_mirror "$ASSET_URL")"

if [ "$DRY_RUN" -eq 1 ]; then
  printf 'version=%s\nasset=%s\nurl=%s\nsha256=%s\ninstall_dir=%s\n' \
    "$VERSION" "$ASSET_NAME" "$DOWNLOAD_URL" "$EXPECTED_SHA" "$INSTALL_DIR"
  exit 0
fi

ARCHIVE="$WORK_DIR/$ASSET_NAME"
echo "Downloading Open Skydive v${VERSION} (${ASSET_NAME})..."
curl -fL --retry 3 "$DOWNLOAD_URL" -o "$ARCHIVE"

ACTUAL_SHA="$(compute_sha256 "$ARCHIVE")"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "SHA-256 verification failed for $ASSET_NAME" >&2
  echo "  expected: $EXPECTED_SHA" >&2
  echo "  actual:   $ACTUAL_SHA" >&2
  exit 1
fi
echo "Verified SHA-256: $ACTUAL_SHA"

if [ "$OS" = "Darwin" ]; then
  need_cmd hdiutil
  need_cmd ditto
  need_cmd codesign
  mkdir -p "$INSTALL_DIR"
  MOUNT_DIR="$WORK_DIR/mount"
  mkdir -p "$MOUNT_DIR"
  hdiutil attach -readonly -nobrowse -mountpoint "$MOUNT_DIR" "$ARCHIVE" >/dev/null
  SRC_APP="$MOUNT_DIR/Open Skydive.app"
  [ -d "$SRC_APP" ] || { echo "Open Skydive.app not found inside disk image" >&2; exit 1; }
  STAGED_APP="$INSTALL_DIR/.Open Skydive.app.new.$$"
  DEST_APP="$INSTALL_DIR/Open Skydive.app"
  BACKUP_APP="$INSTALL_DIR/.Open Skydive.app.bak.$$"
  rm -rf "$STAGED_APP" "$BACKUP_APP"
  ditto "$SRC_APP" "$STAGED_APP"
  hdiutil detach "$MOUNT_DIR" -quiet >/dev/null 2>&1 || true
  MOUNT_DIR=""
  codesign --verify --strict --deep "$STAGED_APP"
  if [ -d "$DEST_APP" ]; then
    mv "$DEST_APP" "$BACKUP_APP"
  fi
  if mv "$STAGED_APP" "$DEST_APP"; then
    rm -rf "$BACKUP_APP"
  else
    [ -d "$BACKUP_APP" ] && mv "$BACKUP_APP" "$DEST_APP"
    exit 1
  fi
  echo "Installed Open Skydive v${VERSION} to $DEST_APP"
  echo "Open it with: open \"$DEST_APP\""
elif [ "$MODE" = "deb" ]; then
  need_cmd apt-get
  if [ "$(id -u)" -eq 0 ]; then
    apt-get install -y "$ARCHIVE"
  else
    need_cmd sudo
    sudo apt-get install -y "$ARCHIVE"
  fi
  echo "Installed Open Skydive v${VERSION} (/usr/bin/open-skydive)"
else
  need_cmd tar
  EXTRACT_DIR="$WORK_DIR/extracted"
  mkdir -p "$EXTRACT_DIR"
  tar -xzf "$ARCHIVE" -C "$EXTRACT_DIR"
  SRC_DIR="$EXTRACT_DIR/open-skydive-linux-x64"
  [ -x "$SRC_DIR/open-skydive" ] || { echo "Executable missing in portable archive" >&2; exit 1; }
  PARENT_DIR="$(dirname "$INSTALL_DIR")"
  mkdir -p "$PARENT_DIR" "$BIN_DIR"
  STAGED_DIR="$PARENT_DIR/.open-skydive.new.$$"
  BACKUP_DIR="$PARENT_DIR/.open-skydive.bak.$$"
  rm -rf "$STAGED_DIR" "$BACKUP_DIR"
  mv "$SRC_DIR" "$STAGED_DIR"
  if [ -e "$INSTALL_DIR" ]; then
    mv "$INSTALL_DIR" "$BACKUP_DIR"
  fi
  if mv "$STAGED_DIR" "$INSTALL_DIR"; then
    rm -rf "$BACKUP_DIR"
  else
    [ -e "$BACKUP_DIR" ] && mv "$BACKUP_DIR" "$INSTALL_DIR"
    exit 1
  fi
  ln -sfn "$INSTALL_DIR/open-skydive" "$BIN_DIR/open-skydive"
  APPS_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$APPS_DIR"
  cat > "$APPS_DIR/open-skydive.desktop" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=Open Skydive
Comment=Control your desktop with text and voice
Exec="$INSTALL_DIR/open-skydive"
Icon=$INSTALL_DIR/resources/app/assets/icon.png
Terminal=false
Categories=Utility;Accessibility;
StartupWMClass=open-skydive
EOF
  echo "Installed Open Skydive v${VERSION} to $INSTALL_DIR"
  echo "Launcher linked at $BIN_DIR/open-skydive"
fi
