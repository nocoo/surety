param(
	[Parameter(Mandatory = $true, Position = 0)]
	[string]$Path
)

# Authenticode signing helper used by tauri build `bundle.windows.signCommand`.
# Requires env FUTURE_CODESIGN_PFX (PFX file path) and optional FUTURE_CODESIGN_PFX_PASSWORD.
$ErrorActionPreference = "Stop"

$pfx = $env:FUTURE_CODESIGN_PFX
if ([string]::IsNullOrWhiteSpace($pfx) -or -not (Test-Path -LiteralPath $pfx -PathType Leaf)) {
	throw "FUTURE_CODESIGN_PFX must point to an Authenticode code-signing PFX file"
}
if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
	throw "File to sign was not found: $Path"
}

$signtool = Get-Command signtool.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
if (-not $signtool) {
	$kits = Join-Path ${env:ProgramFiles(x86)} "Windows Kits\10\bin"
	$signtool = Get-ChildItem -LiteralPath $kits -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
		Where-Object { $_.FullName -match '\\x64\\signtool\.exe$' } |
		Sort-Object FullName -Descending |
		Select-Object -First 1 -ExpandProperty FullName
}
if (-not $signtool) {
	throw "signtool.exe was not found (install the Windows SDK signing tools)"
}

$arguments = @("sign", "/fd", "sha256", "/f", $pfx)
if (-not [string]::IsNullOrEmpty($env:FUTURE_CODESIGN_PFX_PASSWORD)) {
	$arguments += @("/p", $env:FUTURE_CODESIGN_PFX_PASSWORD)
}
$arguments += @("/tr", "http://timestamp.digicert.com", "/td", "sha256", $Path)

& $signtool @arguments
if ($LASTEXITCODE -ne 0) {
	throw "signtool failed for $Path (exit $LASTEXITCODE)"
}

$signature = Get-AuthenticodeSignature -LiteralPath $Path
if ($signature.SignatureType -ne "Authenticode" -or $null -eq $signature.SignerCertificate) {
	throw "Authenticode signature missing after signing: $Path"
}
Write-Host "Authenticode signed: $Path ($($signature.SignerCertificate.Subject))"
