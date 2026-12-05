[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$bin = Join-Path $repo '.superpowers\cs2-latency-lab\bin'
$scratch = Join-Path $bin 'probe-build'
$null = New-Item -ItemType Directory -Force -Path $scratch
$exe = Join-Path $bin 'dx11-probe.exe'
$locator = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (!(Test-Path -LiteralPath $locator)) { throw 'Install Visual Studio C++ x64 build tools and a Windows 10/11 SDK to rebuild the probe.' }
$vs = & $locator -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) { throw 'MSVC x64 build tools were not found.' }
$toolVersion = (Get-Content -LiteralPath (Join-Path $vs 'VC\Auxiliary\Build\Microsoft.VCToolsVersion.default.txt') -Raw).Trim()
$vc = Join-Path $vs "VC\Tools\MSVC\$toolVersion"
$sdk = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots').KitsRoot10
$headers = Get-ChildItem -LiteralPath (Join-Path $sdk 'Include') -Directory |
    Where-Object { Test-Path (Join-Path $_.FullName 'shared\dxgi1_5.h') } |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (!$headers) { throw 'Windows SDK with dxgi1_5.h was not found.' }
$libs = Join-Path $sdk ('Lib\' + $headers.Name)
$compiler = Join-Path $vc 'bin\Hostx64\x64\cl.exe'
$buildArgs = @('/nologo', '/std:c++17', '/W4', '/O2', '/MT', '/EHsc', '/utf-8', '/DUNICODE', '/D_UNICODE',
    "/I$vc\include", "/I$($headers.FullName)\um", "/I$($headers.FullName)\shared", "/I$($headers.FullName)\ucrt", "/I$($headers.FullName)\winrt",
    "/Fo$scratch\probe.obj", "/Fe$exe", (Join-Path $PSScriptRoot 'probe.cpp'),
    '/link', '/INCREMENTAL:NO', "/LIBPATH:$vc\lib\x64", "/LIBPATH:$libs\um\x64", "/LIBPATH:$libs\ucrt\x64",
    'user32.lib', 'dxgi.lib', 'd3d11.lib', 'd3dcompiler.lib')
$oldTemp = $env:TEMP
$oldTmp = $env:TMP
try {
    $env:TEMP = $scratch
    $env:TMP = $scratch
    & $compiler @buildArgs | Out-Host
    if ($LASTEXITCODE) { throw "MSVC failed with exit code $LASTEXITCODE." }
} finally {
    $env:TEMP = $oldTemp
    $env:TMP = $oldTmp
}
Write-Output $exe
