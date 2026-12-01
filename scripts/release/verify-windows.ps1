param([Parameter(Mandatory)][string]$InstallerDirectory)
$ErrorActionPreference = 'Stop'
$signTool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" |
    Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1
if (!$signTool) { throw 'Windows SDK SignTool is required.' }
foreach ($name in 'user-wallet-windows-x64.exe','user-wallet-windows-x64.msi') {
    $path = (Resolve-Path -LiteralPath (Join-Path $InstallerDirectory $name)).Path
    & $signTool.FullName verify /pa /all /tw $path
    if ($LASTEXITCODE -ne 0) { throw "Windows trust verification failed for $name." }
    $sig = Get-AuthenticodeSignature -LiteralPath $path
    if ($sig.Status -ne 'Valid' -or !$sig.TimeStamperCertificate -or !$sig.SignerCertificate) {
        throw "Expected a trusted timestamp and signer for $name."
    }
    $certificate = Join-Path $env:RUNNER_TEMP "$name.cer"
    [IO.File]::WriteAllBytes($certificate, $sig.SignerCertificate.RawData)
    node scripts/release/verify-profile.mjs $certificate
    if ($LASTEXITCODE -ne 0) { throw "Publisher or signing profile failed verification for $name." }
}
