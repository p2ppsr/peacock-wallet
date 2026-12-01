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
"$RUNNER_TEMP/prompt" > "$RUNNER_TEMP/before.json"
open_app first
firstpid=$pid
python3 "$root/bridge.py"
test "$("$RUNNER_TEMP/visible" "$pid")" = visible
if pgrep -P "$pid" -x security >/dev/null; then echo 'Unexpected helper process'; exit 1; fi
log="$RUNNER_TEMP/first.stderr"
grep -F 'Requesting macOS authorization for local HTTPS certificate trust.' "$log" >/dev/null
if grep -F 'macOS did not enable system trust for local HTTPS:' "$log" >/dev/null; then
  state=declined_by_os
elif grep -F 'macOS authorized the local HTTPS certificate.' "$log" >/dev/null; then
  state=authorized_by_os
else
  state=pending
fi
for _ in {1..20}; do
  "$RUNNER_TEMP/prompt" > "$RUNNER_TEMP/during.json"
  ! cmp -s "$RUNNER_TEMP/before.json" "$RUNNER_TEMP/during.json" && break
  sleep 0.15
done
echo "First launch visible with native certificate authorization $state."
test "$state" != authorized_by_os
if [[ "$CPU" == x86_64 && "$state" == pending ]]; then
  set +e
  python3 "$root/observe.py" "$RUNNER_TEMP/prompt" "$RUNNER_TEMP/before.json" "$RUNNER_TEMP/during.json" cancel
  pressed=$?
  set -e
  if [[ "$pressed" == 0 ]]; then
    for _ in {1..60}; do
      grep -F 'macOS did not enable system trust for local HTTPS:' "$log" >/dev/null && break
      sleep .2
    done
    grep -F 'macOS did not enable system trust for local HTTPS:' "$log" >/dev/null
    state=canceled_by_user
  elif [[ "$pressed" != 77 ]]; then exit "$pressed"; fi
fi
# The same public leaf must be findable in login/Certificates for manual recovery.
pem="$support/certificates/metanet-localhost.pem"
fingerprint=$(openssl x509 -in "$pem" -outform DER | shasum -a 256 | awk '{print toupper($1)}')
security find-certificate -a -Z -c 'User Wallet Localhost' "$HOME/Library/Keychains/login.keychain-db"   | awk '/SHA-256 hash:/ {print toupper($NF)}' | grep -Fx "$fingerprint" >/dev/null
echo 'The public certificate in login Keychain matches the leaf served over HTTPS.'
quit_app
echo 'Ordinary Quit terminated the exact wallet PID.'
set +e
python3 "$root/observe.py" "$RUNNER_TEMP/prompt" "$RUNNER_TEMP/before.json" "$RUNNER_TEMP/during.json" "$state"
prompt_status=$?
set -e
open_app second
test "$pid" != "$firstpid"
python3 "$root/bridge.py"
test "$("$RUNNER_TEMP/visible" "$pid")" = visible
sleep 1
if grep -F 'Requesting macOS authorization for local HTTPS certificate trust.' "$RUNNER_TEMP/second.stderr" >/dev/null; then
  echo 'The existing certificate prompted again after reopen'; exit 1
fi
quit_app
test "$prompt_status" = 0
echo "Source $SOURCE_SHA on $CPU: first-launch wallet visible and responsive with authorization $state; exact manual-recovery leaf in login Keychain; ordinary Quit and reopen passed." | tee -a "$GITHUB_STEP_SUMMARY"
