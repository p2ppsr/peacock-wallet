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

# Read the actual user's entry screen through Windows accessibility without entering credentials.
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$recoveryControl = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::NameProperty,
    'Restore wallet data file',
    [System.Windows.Automation.PropertyConditionFlags]::IgnoreCase
)
$app = Start-Process -FilePath $application -PassThru
try {
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    $found = $null
    do {
        $app.Refresh()
        if ($app.HasExited) { throw "Installed wallet exited with code $($app.ExitCode) before rendering login." }
        if ($app.MainWindowHandle -ne [IntPtr]::Zero -and $app.MainWindowTitle -eq 'Peacock Wallet') {
            $window = [System.Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
            $found = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $recoveryControl)
        }
        if (!$found) { Start-Sleep -Milliseconds 500 }
    } until ($found -or [DateTime]::UtcNow -ge $deadline)
    if (!$found) { throw 'The installed wallet did not render the Restore wallet data file control on its first-run screen.' }
} finally {
    if (!$app.HasExited) { Stop-Process -Id $app.Id -Force; $null = $app.WaitForExit(10000) }
}

if ($isMsi) { Invoke-Installer 'msiexec.exe' "/x `"$installerPath`" /qn /norestart" }
else { Invoke-Installer (Join-Path $installDirectory 'uninstall.exe') '/S' }
$deadline = [DateTime]::UtcNow.AddSeconds(30)
do {
    $removed = @(Get-ProductRegistration).Count -eq 0 -and !(Test-Path -LiteralPath $application)
    if (!$removed) { Start-Sleep -Milliseconds 500 }
} until ($removed -or [DateTime]::UtcNow -ge $deadline)
if (!$removed) { throw 'Uninstall left the application executable or product registration behind.' }
$result = "Peacock Wallet $Version ($SigningState). $(Split-Path -Leaf $installerPath) SHA-256 $ExpectedSha256. Installed, launched the Restore wallet data file screen, and uninstalled on $env:ImageOS $env:ImageVersion."
Write-Output $result
[IO.File]::AppendAllText($env:GITHUB_STEP_SUMMARY, $result + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
