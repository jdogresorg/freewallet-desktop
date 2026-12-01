#!/bin/bash

set -euo pipefail

usage() {
  printf 'Usage: %s <absolute path to .app> <absolute dmg output path> <codesign identity SHA-1> [--notarize <absolute env file>]\n' "$0" >&2
  exit 2
}

if [[ $# -ne 3 && $# -ne 5 ]]; then
  usage
fi

app_path=$1
dmg_path=$2
identity=$3
notary_env=

if [[ $app_path != /* || $dmg_path != /* ]]; then
  printf 'The app and DMG paths must be absolute.\n' >&2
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
  if [[ $4 != --notarize || $5 != /* ]]; then
    usage
  fi
  notary_env=$5
  if [[ ! -f $notary_env ]]; then
    printf 'Notary environment file not found.\n' >&2
    exit 2
  fi
fi

case $0 in
  /*) script_path=$0 ;;
  *) script_path=$PWD/$0 ;;
esac
script_dir=$(dirname "$script_path")
entitlements=$script_dir/entitlements.mac.plist
frameworks=$app_path/Contents/Frameworks

if [[ ! -f $entitlements || ! -d $frameworks ]]; then
  printf 'Required entitlements or Frameworks directory is missing.\n' >&2
  exit 1
fi

printf 'Signing nested NW.js code from deepest to shallowest...\n'
# Sign loose Mach-O executables first (x64 ships Helpers/app_mode_loader outside any bundle)
# (skip bundle main binaries and dylibs, which the bundle pass below signs)
find "$frameworks" -depth -type f -perm -u+x -path "*/Helpers/*" ! -path "*/Helpers/*.app/*" ! -name "*.dylib" -print |
while IFS= read -r code_path; do
  if file -b "$code_path" | grep -q "Mach-O"; then
    codesign --force --timestamp --options runtime --entitlements "$entitlements" --sign "$identity" "$code_path"
  fi
done

find "$frameworks" -depth \
  \( \( -type f \( -name '*.dylib' -o -name '*.so' -o -name '*.node' \) \) \
     -o \( -type d \( -name '*.app' -o -name '*.framework' \) \) \) \
  -print |
while IFS= read -r code_path; do
  codesign --force --timestamp --options runtime --entitlements "$entitlements" --sign "$identity" "$code_path"
done

codesign --force --timestamp --options runtime --entitlements "$entitlements" --sign "$identity" "$app_path"
codesign --verify --deep --strict --verbose=2 "$app_path"

dmg_dir=$(dirname "$dmg_path")
dmg_name=$(basename "$dmg_path" .dmg)
if [[ ! -d $dmg_dir ]]; then
  printf 'DMG output directory does not exist: %s\n' "$dmg_dir" >&2
  exit 1
fi
staging=$dmg_dir/.${dmg_name}.staging.$(date -u +%Y%m%dT%H%M%SZ).$$
mkdir "$staging"

notary_args=()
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
fi

# Submit one file to the notary service and fail unless Apple records it as Accepted
notarize_file() {
  local file=$1 json=$2 status id rc
  set +e
  xcrun notarytool submit "$file" --wait --output-format json "${notary_args[@]}" > "$json"
  rc=$?
  set -e
  status=$(/usr/bin/plutil -extract status raw -o - "$json" 2>/dev/null || true)
  id=$(/usr/bin/plutil -extract id raw -o - "$json" 2>/dev/null || true)
  printf 'Notarization of %s: %s (id %s, exit %s)\n' "$(basename "$file")" "${status:-unknown}" "${id:-none}" "$rc"
  if [[ $status != Accepted ]]; then
    if [[ -n $id ]]; then
      xcrun notarytool log "$id" "${notary_args[@]}"
    fi
    exit 1
  fi
}

if [[ -n $notary_env ]]; then
  # Notarize and staple the app itself so it passes Gatekeeper after leaving the DMG
  app_zip=$staging/app-for-notary.zip
  /usr/bin/ditto -c -k --keepParent "$app_path" "$app_zip"
  notarize_file "$app_zip" "$staging/notary-app.json"
  xcrun stapler staple "$app_path"
  syspolicy_check distribution "$app_path"
fi

/usr/bin/ditto "$app_path" "$staging/dmg-root/$(basename "$app_path")"
ln -s /Applications "$staging/dmg-root/Applications"
hdiutil create -srcfolder "$staging/dmg-root" -volname "$dmg_name" -format UDZO "$dmg_path"
codesign --force --timestamp --sign "$identity" "$dmg_path"

if [[ -n $notary_env ]]; then
  notarize_file "$dmg_path" "$staging/notary-dmg.json"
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

printf 'Created signed DMG: %s\n' "$dmg_path"
