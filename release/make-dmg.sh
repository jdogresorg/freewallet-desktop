#!/bin/bash

# Package a signed .app into a drag-to-Applications DMG with the installer background, then sign, notarize and staple it
set -euo pipefail

usage() {
  printf 'Usage: %s <absolute path to signed .app> <absolute dmg output path> <codesign identity SHA-1> [--notarize <absolute env file>]\n' "$0" >&2
  exit 2
}

if [[ $# -ne 3 && $# -ne 5 ]]; then
  usage
fi

app_path=${1%/}
dmg_path=$2
identity=$3
notary_env=

if [[ $app_path != /* || $dmg_path != /* || $dmg_path != *.dmg ]]; then
  printf 'The app and DMG paths must be absolute, and the DMG path must end in .dmg.\n' >&2
  exit 2
fi
if [[ ! -d $app_path || $app_path != *.app ]]; then
  printf 'App bundle not found: %s\n' "$app_path" >&2
  exit 2
fi
if [[ ! $identity =~ ^[[:xdigit:]]{40}$ ]]; then
  printf 'The codesign identity must be a 40-character SHA-1 fingerprint.\n' >&2
  exit 2
fi
if [[ -e $dmg_path ]]; then
  printf 'Refusing to overwrite existing DMG: %s\n' "$dmg_path" >&2
  exit 2
fi
if [[ $# -eq 5 ]]; then
  if [[ $4 != --notarize || $5 != /* || ! -f $5 ]]; then
    usage
  fi
  notary_env=$5
fi

case $0 in
  /*) script_path=$0 ;;
  *) script_path=$PWD/$0 ;;
esac
script_dir=$(dirname "$script_path")
background=$(dirname "$script_dir")/misc/mac-installer-bg.png
if [[ ! -f $background ]]; then
  printf 'Installer background not found: %s\n' "$background" >&2
  exit 1
fi

app_file=$(basename "$app_path")
app_name=${app_file%.app}
version=$(/usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$app_path/Contents/Info.plist")
volname="$app_name $version"
if [[ -e "/Volumes/$volname" ]]; then
  printf 'A volume named %s is already mounted; eject it first.\n' "$volname" >&2
  exit 1
fi

dmg_dir=$(dirname "$dmg_path")
dmg_base=$(basename "$dmg_path" .dmg)
if [[ ! -d $dmg_dir ]]; then
  printf 'DMG output directory does not exist: %s\n' "$dmg_dir" >&2
  exit 1
fi
staging=$dmg_dir/.${dmg_base}.dmg-staging.$(date -u +%Y%m%dT%H%M%SZ).$$
mkdir "$staging"
mkdir "$staging/dmg-root" "$staging/dmg-root/.background"
/usr/bin/ditto "$app_path" "$staging/dmg-root/$app_file"
ln -s /Applications "$staging/dmg-root/Applications"
cp "$background" "$staging/dmg-root/.background/mac-installer-bg.png"

rw_dmg=$staging/rw.dmg
hdiutil create -srcfolder "$staging/dmg-root" -volname "$volname" -fs HFS+ -format UDRW -megabytes "$(( $(du -sm "$staging/dmg-root" | cut -f1) + 50 ))" "$rw_dmg"
device=$(hdiutil attach -readwrite -noverify -noautoopen "$rw_dmg" | awk '/Apple_HFS/ {print $1; exit}')
mount_point="/Volumes/$volname"
if [[ -z $device || ! -d $mount_point ]]; then
  printf 'The writable DMG did not mount at %s.\n' "$mount_point" >&2
  exit 1
fi

# Detach the writable image on any failure so no volume is left mounted
detach_rw() {
  local tries
  for tries in 1 2 3 4 5; do
    if hdiutil detach "$device" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  hdiutil detach -force "$device"
}
trap 'detach_rw' ERR

# Match the window layout of the earlier releases: 520 by 340, 72 px icons, app left of the arrow, Applications right
osascript <<APPLESCRIPT
tell application "Finder"
  tell disk "$volname"
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set the bounds of container window to {400, 100, 920, 440}
    set viewOptions to the icon view options of container window
    set arrangement of viewOptions to not arranged
    set icon size of viewOptions to 72
    set text size of viewOptions to 12
    set background picture of viewOptions to file ".background:mac-installer-bg.png"
    set position of item "$app_file" of container window to {160, 218}
    set position of item "Applications" of container window to {360, 218}
    update without registering applications
    delay 2
    close
  end tell
end tell
APPLESCRIPT

for tries in 1 2 3 4 5 6 7 8 9 10; do
  if [[ -f "$mount_point/.DS_Store" ]]; then
    break
  fi
  sleep 1
done
if [[ ! -f "$mount_point/.DS_Store" ]]; then
  printf 'Finder did not write the window layout.\n' >&2
  detach_rw
  exit 1
fi
sync
trap - ERR
detach_rw

hdiutil convert "$rw_dmg" -format UDZO -imagekey zlib-level=9 -o "$dmg_path"
codesign --force --timestamp --sign "$identity" "$dmg_path"

if [[ -n $notary_env ]]; then
  # shellcheck disable=SC1090
  source "$notary_env"
  if [[ -n ${NOTARY_PROFILE:-} ]]; then
    notary_args=(--keychain-profile "$NOTARY_PROFILE")
  else
    if [[ -z ${NOTARY_KEY_PATH:-} || -z ${NOTARY_KEY_ID:-} || -z ${NOTARY_ISSUER:-} ]]; then
      printf 'Notary credentials are incomplete.\n' >&2
      exit 1
    fi
    notary_args=(--key "$NOTARY_KEY_PATH" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER")
  fi
  json=$staging/notary-dmg.json
  set +e
  xcrun notarytool submit "$dmg_path" --wait --output-format json "${notary_args[@]}" > "$json"
  rc=$?
  set -e
  status=$(/usr/bin/plutil -extract status raw -o - "$json" 2>/dev/null || true)
  id=$(/usr/bin/plutil -extract id raw -o - "$json" 2>/dev/null || true)
  printf 'Notarization of %s: %s (id %s, exit %s)\n' "$(basename "$dmg_path")" "${status:-unknown}" "${id:-none}" "$rc"
  if [[ $status != Accepted ]]; then
    if [[ -n $id ]]; then
      xcrun notarytool log "$id" "${notary_args[@]}"
    fi
    exit 1
  fi
  xcrun stapler staple "$dmg_path"
  set +e
  assessment=$(spctl -a -t open --context context:primary-signature -vv "$dmg_path" 2>&1)
  assessment_exit=$?
  set -e
  printf '%s\n' "$assessment"
  if [[ $assessment_exit -ne 0 || $assessment != *accepted* || $assessment != *'source=Notarized Developer ID'* ]]; then
    printf 'The stapled DMG did not pass the notarized Developer ID assessment.\n' >&2
    exit 1
  fi
fi

printf 'Created DMG %s (volume "%s"); staging left at %s\n' "$dmg_path" "$volname" "$staging"
