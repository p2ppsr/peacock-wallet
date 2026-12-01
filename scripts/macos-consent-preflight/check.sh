#!/bin/bash
set -euo pipefail
test "$RUNNER_ENVIRONMENT" = github-hosted
test "$RUNNER_OS" = macOS
test "$(uname -m)" = "$CPU"
test "$(git -C product rev-parse HEAD)" = "$SOURCE_SHA"

app="$GITHUB_WORKSPACE/product/src-tauri/target/debug/bundle/macos/Peacock Wallet.app"
plist="$app/Contents/Info.plist"
test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$plist")" = app.user.wallet
test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$plist")" = 0.9.10
exe=$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$plist")
test "$(lipo -archs "$app/Contents/MacOS/$exe")" = "$CPU"
codesign --verify --deep --strict "$app"
codesign -dvv "$app" 2>&1 | grep -F 'Signature=adhoc' >/dev/null
support="$HOME/Library/Application Support/app.user.wallet"
test ! -e "$support"
for port in 2121 3321 3301; do
  if lsof -nPiTCP:"$port" -sTCP:LISTEN >/dev/null; then echo 'Bridge port already in use'; exit 1; fi
done

root=scripts/macos-consent-preflight
xcrun swiftc "$root/controls.swift" -o "$RUNNER_TEMP/controls"
xcrun swiftc "$root/visible.swift" -o "$RUNNER_TEMP/visible"
controls="$RUNNER_TEMP/controls"
xcrun swiftc "$root/prompt.swift" -o "$RUNNER_TEMP/prompt"
# Isolate wallet traffic after compilation and until the process exits.
anchor=com.apple/peacock-consent-preflight
token=''; pid=''
cleanup() {
  if [[ -n "$pid" ]]; then kill -TERM "$pid" 2>/dev/null || true; fi
  if [[ -n "$token" ]]; then
    sudo -n /sbin/pfctl -a "$anchor" -F rules >/dev/null 2>&1 || true
    sudo -n /sbin/pfctl -X "$token" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT
remote=$(python3 -c 'import socket; print(socket.gethostbyname("api.github.com"))')
sudo -n /sbin/pfctl -sr 2>/dev/null | grep -F 'anchor "com.apple/*"' >/dev/null
token=$(sudo -n /sbin/pfctl -E 2>&1 | awk '/Token/ {print $NF}')
test -n "$token"
echo 'block return out quick on ! lo0 all' | sudo -n /sbin/pfctl -a "$anchor" -f - >/dev/null
if python3 -c 'import socket,sys;socket.create_connection((sys.argv[1],443),1).close()' "$remote" 2>/dev/null; then
  echo 'Egress is still enabled; aborting'; exit 1
fi

open_app() {
  local prefix=$1
  open -n --stderr "$RUNNER_TEMP/$prefix.stderr" --stdout "$RUNNER_TEMP/$prefix.stdout" "$app"
  for _ in {1..50}; do
    pid=$(pgrep -x "$exe" | head -1 || true)
    [[ -n "$pid" ]] && break
    sleep 0.2
  done
  test -n "$pid"
  lsof -a -p "$pid" -d txt -Fn | grep -Fx "n$app/Contents/MacOS/$exe" >/dev/null
}
quit_app() {
  "$controls" quit "$pid"
  for _ in {1..100}; do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
  if kill -0 "$pid" 2>/dev/null; then echo 'Ordinary Quit did not exit'; return 1; fi
  pid=''
}
baseline=$("$controls" consent-windows)
open_app first
trap 'status=$?; if test "$status" != 0; then for known in "No application delegate" "already controls Quit" "Could not install the application Quit handler" "Missing macOS application menu" "Missing macOS application submenu" "Could not enable the secure browser connection menu" "Waiting for the macOS certificate decision before quitting." ; do if grep -Fl "$known" "$RUNNER_TEMP"/{first,second}.stderr >/dev/null 2>&1; then echo "Wallet reported: $known"; fi; done; fi; cleanup' EXIT
python3 "$root/bridge.py"
test "$("$RUNNER_TEMP/visible" "$pid")" = visible
"$controls" navigate "$pid"
if grep -F 'Requesting macOS authorization for local HTTPS' "$RUNNER_TEMP/first.stderr" >/dev/null; then exit 1; fi
test "$("$controls" consent-windows)" = "$baseline"
quit_app
echo 'Clean first launch, visible wallet, restore navigation, both bridge transports and ordinary Quit passed.'
open_app second
python3 "$root/bridge.py"
log="$RUNNER_TEMP/second.stderr"
echo 'Opening the wallet-owned menu and choosing Not now.'
"$controls" connect "$pid"
"$controls" not-now "$pid"
sleep 0.5
if grep -F 'Requesting macOS authorization for local HTTPS' "$log" >/dev/null; then exit 1; fi
test "$("$controls" consent-windows)" = "$baseline"
echo 'Not now left the wallet open without a system trust request.'
"$controls" connect "$pid"
"$controls" confirm "$pid"
for _ in {1..80}; do
  active=$("$controls" consent-windows)
  if [[ "$active" != "$baseline" ]] && grep -F 'Requesting macOS authorization for local HTTPS' "$log" >/dev/null; then break; fi
  sleep 0.2
done
if [[ "$active" = "$baseline" ]]; then echo 'No original system permission window was observable'; exit 1; fi
grep -F 'Requesting macOS authorization for local HTTPS' "$log" >/dev/null
if grep -Eq 'macOS authorized the local HTTPS|macOS did not enable system trust' "$log"; then echo 'No pending decision was available'; exit 1; fi
"$RUNNER_TEMP/prompt" > "$RUNNER_TEMP/active.json"
echo 'Observed real outstanding authorization after Continue.'
pem="$support/certificates/metanet-localhost.pem"
fingerprint=$(openssl x509 -in "$pem" -outform DER | shasum -a 256 | awk '{print toupper($1)}')
security find-certificate -a -Z -c 'User Wallet Localhost' "$HOME/Library/Keychains/login.keychain-db" | awk '/SHA-256 hash:/ {print toupper($NF)}' | grep -Fx "$fingerprint" >/dev/null
echo 'The exact served certificate is present in login Keychain.'
echo "Requesting $QUIT_ROUTE on the wallet PID."
"$controls" "$QUIT_ROUTE" "$pid"
"$controls" quit-guidance "$pid"
kill -0 "$pid"
test "$("$RUNNER_TEMP/visible" "$pid")" = visible
grep -F 'Waiting for the macOS certificate decision before quitting.' "$log" >/dev/null
"$RUNNER_TEMP/prompt" > "$RUNNER_TEMP/queued.json"
python3 - "$RUNNER_TEMP/active.json" "$RUNNER_TEMP/queued.json" <<'WITNESS'
import json,sys
def dialogs(path):
    return {(r['pid'],r['id']) for r in json.load(open(path)) if r['width']>=220 and r['height']>=80 and r['alpha']>0}
if not dialogs(sys.argv[1]).intersection(dialogs(sys.argv[2])):
    raise SystemExit("The original native authorization dialog was not still visible.")
WITNESS
echo "Verified $SOURCE_SHA $CPU: fresh launch and ordinary quit; explicit Continue created native consent; $QUIT_ROUTE while pending kept the wallet visible, displayed the instruction and preserved the original dialog. No system dialog received input." | tee -a "$GITHUB_STEP_SUMMARY"
