[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ExpectedSha256,
    [Parameter(Mandatory)][ValidateSet('unsigned', 'signed')][string]$SigningState
)
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'Installer smoke requires a disposable hosted Windows runner.'
}

function Get-ProductRegistration {
    $roots = @(
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    Get-ItemProperty $roots -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq 'Peacock Wallet' }
}

function Invoke-Installer([string]$File, [string]$Arguments) {
    $child = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru
    if (!$child.WaitForExit(180000)) { throw 'Installer did not finish in three minutes.' }
    if ($child.ExitCode -ne 0) { throw "Installer returned $($child.ExitCode)." }
}

$installerPath = (Resolve-Path -LiteralPath $Installer).Path
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $installerPath).Hash -ne $ExpectedSha256) {
    throw 'Installer differs from its sealed candidate.'
}
$auth = Get-AuthenticodeSignature -LiteralPath $installerPath
if ($SigningState -eq 'unsigned' -and $auth.Status -ne 'NotSigned') { throw 'Unexpected unsigned candidate signature status.' }
if ($SigningState -eq 'signed' -and ($auth.Status -ne 'Valid' -or !$auth.TimeStamperCertificate)) {
    throw 'Expected a trusted timestamped installer signature.'
}
if (@(Get-ProductRegistration).Count -ne 0) { throw 'A prior wallet is installed on this runner.' }

$isMsi = [IO.Path]::GetExtension($installerPath) -eq '.msi'
if ($isMsi) { Invoke-Installer 'msiexec.exe' "/i `"$installerPath`" /qn /norestart" }
else { Invoke-Installer $installerPath '/S' }
$entries = @(Get-ProductRegistration)
if ($entries.Count -ne 1 -or $entries[0].DisplayVersion -ne $Version) {
    throw "Expected exactly one registered Peacock Wallet $Version after installation."
}
$installDirectory = ([string]$entries[0].InstallLocation).Trim('"')
if (!$installDirectory) {
    $candidates = @((Join-Path $env:ProgramFiles 'Peacock Wallet'), (Join-Path $env:LOCALAPPDATA 'Peacock Wallet'))
    $locations = @($candidates | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'user-wallet.exe') })
    if ($locations.Count -ne 1) { throw 'Cannot locate the registered Peacock Wallet installation.' }
    $installDirectory = $locations[0]
}
$application = Join-Path $installDirectory 'user-wallet.exe'
if (!(Test-Path -LiteralPath $application -PathType Leaf)) { throw 'Registered wallet executable is missing.' }

# Enable a process-local observation port only on this clean hosted test machine.
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = $listener.LocalEndpoint.Port
$listener.Stop()
$previousFlags = $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
try {
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-address=127.0.0.1 --remote-debugging-port=$port"
    $app = Start-Process -FilePath $application -WorkingDirectory $installDirectory -PassThru
} finally {
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $previousFlags
}
try {
    node scripts/release/check-windows-startup.mjs $port
    if ($LASTEXITCODE -ne 0) { throw 'Installed wallet first-run interaction failed.' }
    $trustChildren = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($app.Id) AND Name='certutil.exe'" |
        Where-Object { $_.CommandLine -match '(?i)-user\s+-addstore\s+-f\s+Root(?:\s|$)' })
    $promptPending = @($trustChildren | Where-Object {
        (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).MainWindowTitle -eq 'Security Warning'
    }).Count -gt 0
    Write-Output "Peacock Windows localhost certificate consent pending after navigation: $promptPending"
    if ($env:PEACOCK_QA_REQUIRE_PENDING_TRUST -eq '1' -and !$promptPending) {
        throw 'This first-run fixture requires a still-unanswered Windows certificate prompt.'
    }
    $app.Refresh()
    if ($app.HasExited -or $app.MainWindowHandle -eq [IntPtr]::Zero -or $app.MainWindowTitle -ne 'Peacock Wallet') {
        throw 'The independently observed wallet process did not retain its visible Peacock Wallet window.'
    }
} finally {
    # Keep a handle to each exact current-user trust child. The wallet must retire them itself.
    $trustProcesses = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($app.Id) AND Name='certutil.exe'" |
        Where-Object { $_.CommandLine -match '(?i)-user\s+-addstore\s+-f\s+Root(?:\s|$)' } |
        ForEach-Object {
            $child = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
            if ($child) { $null = $child.Handle; $child }
        })
    if (!$app.HasExited) { Stop-Process -Id $app.Id -Force; $null = $app.WaitForExit(10000) }
    foreach ($child in $trustProcesses) {
        if (!$child.WaitForExit(5000)) { throw 'The wallet left its certificate-consent helper running after exit.' }
    }
    Write-Output "Verified wallet-owned certificate helpers exited with the installer test wallet: $($trustProcesses.Count)"

}

if ($isMsi) { Invoke-Installer 'msiexec.exe' "/x `"$installerPath`" /qn /norestart" }
else { Invoke-Installer (Join-Path $installDirectory 'uninstall.exe') '/S' }
$deadline = [DateTime]::UtcNow.AddSeconds(30)
do {
    $removed = @(Get-ProductRegistration).Count -eq 0 -and !(Test-Path -LiteralPath $application)
    if (!$removed) { Start-Sleep -Milliseconds 500 }
} until ($removed -or [DateTime]::UtcNow -ge $deadline)
if (!$removed) { throw 'Uninstall left the application executable or product registration behind.' }
$result = "Peacock Wallet $Version ($SigningState). $(Split-Path -Leaf $installerPath) SHA-256 $ExpectedSha256. Installed, opened recovery, returned to sign in, and uninstalled on $env:ImageOS $env:ImageVersion."
Write-Output $result
[IO.File]::AppendAllText($env:GITHUB_STEP_SUMMARY, $result + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
