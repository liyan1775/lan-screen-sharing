[CmdletBinding()]
param(
  [string]$TargetProcess,
  [ValidateRange(0,2147483647)][int]$TargetPid=0,
  [ValidateSet('borderless','windowed')][string]$Mode='borderless',
  [ValidateSet('light','medium','heavy')][string]$Load='light',
  [ValidateRange(5,600)][int]$Seconds=45,
  [string]$PresentMonExe,
  [string]$BrowserExe,
  [switch]$AutoSelectSingleScreen
)
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$lab=Join-Path $root '.superpowers\cs2-latency-lab'
$run=Join-Path $lab ('run-'+(Get-Date -Format yyyyMMdd-HHmmss)+'-'+[guid]::NewGuid().ToString('N').Substring(0,6))
$null=New-Item -ItemType Directory -Force -Path $run,(Join-Path $lab 'go-tmp')
$old=@{}
foreach($name in 'TEMP','TMP','GOTMPDIR','GOCACHE','GOMODCACHE','GOPROXY','GOTOOLCHAIN','PLAYWRIGHT_BROWSERS_PATH'){
  $old[$name]=[Environment]::GetEnvironmentVariable($name,'Process')
}
Push-Location $root
try {
  $env:TEMP=$env:TMP=$env:GOTMPDIR=(Join-Path $lab 'go-tmp')
  if (!$BrowserExe) {
    $BrowserExe=@("${env:ProgramFiles}\Google\Chrome\Application\chrome.exe","${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe") | Where-Object {Test-Path -LiteralPath $_} | Select-Object -First 1
  }
  if (!$BrowserExe){throw '未找到 Chrome 或 Edge，请用 -BrowserExe 指定浏览器 exe。'}
  $portable=Join-Path $root "tools\latency-lab\runtime"
  $nodeExe=Join-Path $portable "node.exe"
  $bundled=Test-Path -LiteralPath $nodeExe
  if (!$bundled){$nodeExe=(Get-Command node -ErrorAction Stop).Source}
  if (!$PresentMonExe){
    $PresentMonExe=Join-Path $portable "PresentMon-2.6.1-x64.exe"
    if (!(Test-Path -LiteralPath $PresentMonExe)){$PresentMonExe="D:\Apps\PresentMon\PresentMon-2.6.1-x64.exe"}
  }
  $PresentMonExe=(Resolve-Path -LiteralPath $PresentMonExe).Path
  if (Get-Process -Name '局域网屏幕共享','局域网屏幕共享-[0-9]*' -ErrorAction SilentlyContinue){throw '请先退出已运行的屏幕共享应用，以便测量 A 基线。'}
  $product=(Resolve-Path -LiteralPath 'dist/局域网屏幕共享.exe').Path
  $productVersion=(& $product --version | Out-String).Trim()
  . (Join-Path $PSScriptRoot 'release-version.ps1')
  Assert-SemVer $productVersion
  $productHash=(Get-FileHash -LiteralPath $product).Hash.ToLowerInvariant()
  $manifest=Join-Path $root "dist/release-$productVersion/SHA256SUMS.txt"
  if (Test-Path -LiteralPath $manifest) {
    $expectedLine="$productHash  局域网屏幕共享-$productVersion.exe"
    if ((Get-Content -Encoding UTF8 -LiteralPath $manifest) -notcontains $expectedLine) {
      throw "固定路径的 EXE 与 $manifest 中的发布校验值不一致。"
    }
  }
  if ($TargetProcess -and $TargetPid){throw '请选择 -TargetProcess 或 -TargetPid。'}
  if ($TargetProcess) {
    $matchesFound=@(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($TargetProcess)))
    if ($matchesFound.Count -ne 1){throw '目标不唯一，请用 -TargetPid。'}
    $TargetPid=$matchesFound[0].Id
  }
  if ($TargetPid){$null=Get-Process -Id $TargetPid}
  else {
    $probe=Join-Path $lab 'bin\dx11-probe.exe'
    if ($bundled -and !(Test-Path $probe)){throw "诊断包缺少探针，请完整解压。"}
    if (!$bundled -and (!(Test-Path $probe) -or (Get-Item tools/latency-lab/probe/probe.cpp).LastWriteTimeUtc -gt (Get-Item $probe).LastWriteTimeUtc)){
      & tools/latency-lab/probe/build.ps1 | Out-Host
    }
  }
  $viewer=Join-Path $lab 'viewer.exe'
  if ($bundled -and !(Test-Path $viewer)){throw "诊断包缺少观众，请完整解压。"}
  if (!$bundled -and (!(Test-Path $viewer) -or (Get-Item tools/latency-lab/viewer/main.go).LastWriteTimeUtc -gt (Get-Item $viewer).LastWriteTimeUtc)){
    . (Join-Path $PSScriptRoot 'resolve-go.ps1')
    $go=Resolve-GoExecutable ''
    $cachedModules=(& $go env GOMODCACHE | Out-String).Trim()
    $env:GOMODCACHE=Join-Path $lab 'modules'
    if ($cachedModules -and (Test-Path "$cachedModules/cache/download")){
      $env:GOPROXY=([uri]([IO.Path]::GetFullPath("$cachedModules/cache/download"))).AbsoluteUri+',https://proxy.golang.org,direct'
    }
    $env:GOCACHE=Join-Path $lab 'go-cache'
    $env:GOTOOLCHAIN='local'
    & $go build -mod=readonly -o $viewer ./tools/latency-lab/viewer
    if ($LASTEXITCODE){throw '零解码观众编译失败'}
  }
  $env:PLAYWRIGHT_BROWSERS_PATH=Join-Path $lab 'browsers'
  $chooser='manual'
  if ($AutoSelectSingleScreen) {
    Add-Type -AssemblyName System.Windows.Forms
    if ([Windows.Forms.Screen]::AllScreens.Count -ne 1){throw '检测到多块显示器，请去掉 -AutoSelectSingleScreen 并手选游戏所在屏幕。'}
    $chooser='auto'
  }
  Write-Host "每阶段 $Seconds 秒。A 仅游戏，B 房主进房，C 独自共享整屏，D 接入零解码观众。采集期间保持游戏前台。"
  Write-Host "记录目录 $run"
  & $nodeExe tools/latency-lab/run.mjs $run $lab $PresentMonExe $BrowserExe $Seconds $TargetPid $Mode $Load $chooser $productVersion $productHash
  if ($LASTEXITCODE){throw "该轮未完整通过。请查看 $run 下的 failure.log、阶段元数据和原始记录。"}
} finally {
  $profilePath=Join-Path $run "browser-profile"
  if ((Test-Path (Join-Path $run "browser-closed.json")) -and (Test-Path -LiteralPath $profilePath)){
    $resolved=(Resolve-Path -LiteralPath $profilePath).Path
    if ($resolved -eq [IO.Path]::GetFullPath($profilePath) -and $resolved.StartsWith($lab+"\run-",[StringComparison]::OrdinalIgnoreCase)){
      try { Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction Stop } catch {Write-Warning "浏览器临时配置仍占用，请稍后清理 $resolved"}
    }
  }
  Pop-Location
  foreach($name in $old.Keys){[Environment]::SetEnvironmentVariable($name,$old[$name],'Process')}
}
