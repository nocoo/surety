[CmdletBinding(SupportsShouldProcess = $true)]
param(
	[Parameter(Mandatory = $true)]
	[string]$InstallerPath,

	[string]$InstallDir = "",

	[string]$ExpectedSha256 = "",

	[switch]$KeepInstalled
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
	$tempBase = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
	$InstallDir = Join-Path $tempBase "future-smoke"
}

if (-not (Test-Path -LiteralPath $InstallerPath -PathType Leaf)) {
	throw "Installer not found: $InstallerPath"
}
$installer = (Resolve-Path -LiteralPath $InstallerPath).Path

$name = Split-Path -Leaf $installer
if ($name -notmatch '^Future_(?<version>[^_]+)_x64-setup\.exe$') {
	throw "Unexpected installer name (expected Future_<version>_x64-setup.exe): $name"
}
$expectedVersion = $Matches["version"]
Write-Host "Installer: $installer (version $expectedVersion)"

if (-not [string]::IsNullOrWhiteSpace($ExpectedSha256)) {
	$actualSha = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash
	if ($actualSha -ne $ExpectedSha256.Trim()) {
		throw "Installer SHA256 mismatch: expected $ExpectedSha256, got $actualSha"
	}
	Write-Host "SHA256 verified: $actualSha"
}

$tempRoot = [IO.Path]::GetFullPath(
	$(if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() })
).TrimEnd('\', '/')
$installRoot = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\', '/')
if (-not [IO.Path]::IsPathRooted($InstallDir)) {
	throw "InstallDir must be an absolute path: $InstallDir"
}
if (-not $installRoot.StartsWith("$tempRoot\", [StringComparison]::OrdinalIgnoreCase)) {
	throw "Refusing to install or delete outside the temp root ($tempRoot): $installRoot"
}
if ($installRoot -match '[\s"]') {
	# NSIS requires /D=<path> to be the last, unquoted argument; keep the smoke path simple.
	throw "InstallDir must not contain whitespace or quotes: $installRoot"
}
if ($WhatIfPreference) {
	Write-Host "WhatIf: would silently install $installer to $installRoot, verify files, then uninstall."
	exit 0
}

if (Test-Path -LiteralPath $installRoot) {
	if ($PSCmdlet.ShouldProcess($installRoot, "Remove stale temp install directory")) {
		Remove-Item -LiteralPath $installRoot -Recurse -Force
	}
}

if ($PSCmdlet.ShouldProcess($installer, "Silent install to $installRoot")) {
	$installProcess = Start-Process -FilePath $installer -ArgumentList "/S /D=$installRoot" -Wait -PassThru
	if ($installProcess.ExitCode -ne 0) {
		throw "Silent install failed with exit code $($installProcess.ExitCode)"
	}
}

$expectedFiles = @(
	"future-desktop.exe",
	"future-runtime.exe",
	"static\index.html",
	"uninstall.exe"
)
foreach ($relative in $expectedFiles) {
	$path = Join-Path $installRoot $relative
	if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
		throw "Installed file missing: $path"
	}
}
Write-Host "Installed files verified under $installRoot"

if ($KeepInstalled) {
	Write-Host "KeepInstalled set; leaving $installRoot in place"
	exit 0
}

$uninstaller = Join-Path $installRoot "uninstall.exe"
if ($PSCmdlet.ShouldProcess($uninstaller, "Silent uninstall from $installRoot")) {
	$uninstallProcess = Start-Process -FilePath $uninstaller -ArgumentList "/S" -Wait -PassThru
	if ($uninstallProcess.ExitCode -ne 0) {
		throw "Silent uninstall failed with exit code $($uninstallProcess.ExitCode)"
	}
}

# NSIS uninstallers can relaunch themselves from %TEMP% and return before deletion finishes.
$deadline = (Get-Date).AddSeconds(30)
while ((Test-Path -LiteralPath (Join-Path $installRoot "future-desktop.exe")) -and (Get-Date) -lt $deadline) {
	Start-Sleep -Milliseconds 250
}
if (Test-Path -LiteralPath (Join-Path $installRoot "future-desktop.exe")) {
	throw "Uninstall did not remove future-desktop.exe within 30 seconds"
}

# Only the verified temp-root directory is cleaned here. User app data is not passed
# /DELETEAPPDATA and is intentionally left untouched.
if (Test-Path -LiteralPath $installRoot) {
	Remove-Item -LiteralPath $installRoot -Recurse -Force
}
if (Test-Path -LiteralPath $installRoot) {
	throw "Temp install directory was not cleaned: $installRoot"
}

Write-Host "Desktop install smoke test passed (install, verify, uninstall)."
