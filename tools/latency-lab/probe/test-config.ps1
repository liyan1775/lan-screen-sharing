[CmdletBinding()]
param([string]$Executable)
$ErrorActionPreference = 'Stop'
if (!$Executable) { $Executable = & (Join-Path $PSScriptRoot 'build.ps1') }
function Check-Config($Arguments, $Expected) {
    $actual = & $Executable --describe-config @Arguments
    if ($LASTEXITCODE -ne 0 -or $actual -ne $Expected) { throw "Unexpected config for [$Arguments]: $actual" }
}
Check-Config @() 'mode=borderless load=light iterations=1 duration=0'
Check-Config @('--mode','windowed','--load','medium','--duration','3') 'mode=windowed load=medium iterations=12 duration=3'
Check-Config @('--load','heavy') 'mode=borderless load=heavy iterations=48 duration=0'
Check-Config @('--iterations','93','--load','heavy') 'mode=borderless load=heavy iterations=93 duration=0'
foreach ($bad in @('--load invalid','--duration -1','--duration 4s','--mode fullscreen','--iterations 0','--iterations 257','--unknown 1','--mode')) {
    $arguments = $bad.Split(' ')
    # Expected validation errors are printed to stderr by the executable.
    & $Executable --describe-config @arguments
    if ($LASTEXITCODE -eq 0) { throw "Invalid config accepted: $bad" }
}
Write-Output 'Probe configuration tests passed.'
exit 0
