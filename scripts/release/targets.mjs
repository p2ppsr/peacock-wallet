import assert from 'node:assert/strict'

const filenames = {
  'darwin-aarch64': ['user-wallet-updater-darwin-aarch64.tar.gz'],
  'darwin-x86_64': ['user-wallet-updater-darwin-x86_64.tar.gz'],
  'linux-x86_64': ['user-wallet-updater-linux-x86_64.AppImage', 'user-wallet-updater-linux-x86_64.AppImage.tar.gz'],
  'windows-x86_64': ['user-wallet-updater-windows-x86_64.exe'],
  'windows-x86_64-nsis': ['user-wallet-updater-windows-x86_64.exe'],
  'windows-x86_64-msi': ['user-wallet-updater-windows-x86_64.msi']
}
export const targets = Object.keys(filenames)
export function verifyTarget(target, filename) {
  assert.ok(Object.hasOwn(filenames, target) && filenames[target].includes(filename),
    `Unexpected Peacock updater name for ${target}: ${filename}`)
}
