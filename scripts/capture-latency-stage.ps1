[CmdletBinding(DefaultParameterSetName='ByName')]
param(
  [Parameter(Mandatory,ParameterSetName='ByName')][string]$TargetProcess,
  [Parameter(Mandatory,ParameterSetName='ById')][ValidateRange(1,2147483647)][int]$TargetPid,
  [Parameter(Mandatory)][ValidatePattern('^[A-Za-z][A-Za-z0-9_-]*$')][string]$Stage,
  [Parameter(Mandatory)][string]$OutputDirectory,
  [ValidateRange(2,600)][int]$Seconds=45,
  [string]$PresentMonExe,
  [switch]$AwaitStageCheck,
  [switch]$FocusTarget
)
$ErrorActionPreference='Stop'
if ($PSCmdlet.ParameterSetName -eq 'ByName') {
  $found=@(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($TargetProcess)))
  if ($found.Count -ne 1) { throw '目标进程不唯一。请用 -TargetPid 指定游戏窗口所属进程。' }
  $TargetPid=$found[0].Id
}
$target=Get-Process -Id $TargetPid
$dir=(New-Item -ItemType Directory -Force -Path $OutputDirectory).FullName
$base=Join-Path $dir $Stage
if (Test-Path "$base.*") { throw "该标签已有记录，请换一个标签或目录 $base" }
if (!$PresentMonExe){
  $PresentMonExe=Join-Path $PSScriptRoot "..\tools\latency-lab\runtime\PresentMon-2.6.1-x64.exe"
  if (!(Test-Path -LiteralPath $PresentMonExe)){$PresentMonExe="D:\Apps\PresentMon\PresentMon-2.6.1-x64.exe"}
}
$tool=(Resolve-Path -LiteralPath $PresentMonExe).Path
$gpu=@(Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,CurrentRefreshRate,CurrentHorizontalResolution,CurrentVerticalResolution)
$meta=[ordered]@{phase=$Stage; processId=$TargetPid; processName=$target.ProcessName; requestedSeconds=$Seconds; gpu=$gpu
  tool=$tool; presentMonVersion=[Diagnostics.FileVersionInfo]::GetVersionInfo($tool).ProductVersion
  presentMonSHA256=(Get-FileHash $tool).Hash; status='started'; valid=$false}
if (!$meta.presentMonVersion) {
  $helpProcess=Start-Process $tool -ArgumentList "--help" -WindowStyle Hidden -Wait -PassThru -RedirectStandardError "$base.help.txt" -RedirectStandardOutput "$base.help-stdout.txt"
  $meta.presentMonVersion=[string]::Copy((Get-Content -LiteralPath "$base.help.txt","$base.help-stdout.txt" | Select-String "^PresentMon [0-9]" | Select-Object -First 1).Line)
  if (!$meta.presentMonVersion){throw "无法读取 PresentMon 版本"}
}
$argsPM=@('--process_id',"$TargetPid",'--session_name',('LatencyLab-'+[guid]::NewGuid().ToString('N')),
  '--set_circular_buffer_size','32768','--v2_metrics','--track_gpu_video','--no_console_stats','--timed',"$Seconds",'--terminate_after_timed','--output_file',('"' + $base + '.partial"'))
$meta.arguments=$argsPM
$pm=$null
$oldTemp=$env:TEMP
$oldTmp=$env:TMP
try {
  $scratch=(New-Item -Force -ItemType Directory (Join-Path $dir "tool-tmp")).FullName
  $env:TEMP=$env:TMP=$scratch
  if ($FocusTarget) {
    Add-Type -Namespace Lab -Name Window -MemberDefinition '
      [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
      [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out int pid);
      [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);
      [System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
      [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a,uint b,bool attach);
      public static void Focus(System.IntPtr target){
        if(target==System.IntPtr.Zero)return;
        int pid; uint fore=GetWindowThreadProcessId(GetForegroundWindow(),out pid), own=GetCurrentThreadId();
        bool linked=fore!=0 && fore!=own && AttachThreadInput(own,fore,true);
        try { SetForegroundWindow(target); } finally { if(linked)AttachThreadInput(own,fore,false); }
      }
      public static int ActivePid(){int pid; GetWindowThreadProcessId(GetForegroundWindow(), out pid); return pid;}'
    $shell=New-Object -ComObject WScript.Shell
    if ([Lab.Window]::ActivePid() -ne $TargetPid){$null=$shell.AppActivate($TargetPid)}
    $deadline=[DateTime]::UtcNow.AddSeconds(25)
    while ([Lab.Window]::ActivePid() -ne $TargetPid) {
      $target.Refresh()
      [Lab.Window]::Focus($target.MainWindowHandle)
      $meta.lastForegroundPid=[Lab.Window]::ActivePid()
      if ([DateTime]::UtcNow -ge $deadline){throw '游戏未在前台。请点击目标窗口，再重新开始。'}
      Start-Sleep -Milliseconds 250
    }
    Start-Sleep -Seconds 3
  }
  $meta.utc=[DateTime]::UtcNow.ToString('o')
  $pm=Start-Process -FilePath $tool -ArgumentList $argsPM -WindowStyle Hidden -PassThru -RedirectStandardError "$base.stderr.log" -RedirectStandardOutput "$base.stdout.log"
  $null=$pm.Handle
  $misses=0
  $deadline=[DateTime]::UtcNow.AddSeconds($Seconds+25)
  while (!$pm.WaitForExit(300)) {
    if ($FocusTarget -and [Lab.Window]::ActivePid() -ne $TargetPid){$misses++}
    if ($target.HasExited){throw '目标进程已提前退出'}
    if ([DateTime]::UtcNow -gt $deadline){throw 'PresentMon 超时'}
  }
  $pm.WaitForExit()
  $meta.foregroundMisses=$misses
  if ($misses -gt 0){throw '采集时游戏曾失去前台，已保留原始记录。本阶段需重录。'}
  if ($pm.ExitCode -ne 0 -or !(Test-Path "$base.partial")){throw "PresentMon 无有效输出。请查看 $base.stderr.log，若 ETW 权限不足，请在管理员 PowerShell 重跑。"}
  $loss=Select-String -LiteralPath "$base.stderr.log" -Pattern "(?i)warning:\s*[1-9]\d* (overflowed present events detected|ETW (events|buffers) were lost)\b"
  if ($loss){throw "ETW 记录到事件丢失，原始记录保留为 .partial。请重录。"}
  $first=@(Get-Content -LiteralPath "$base.partial" -TotalCount 2)
  if ($first.Count -lt 2 -or $first[0] -notmatch 'PresentMode' -or $first[0] -notmatch 'DisplayLatency' -or $first[0] -notmatch 'GPULatency'){throw '没有真实帧，或显示/GPU 表头不完整。请核对目标 PID 和 ETW 日志。'}
  $meta.header=[string]::Copy($first[0]); $meta.csvSHA256=(Get-FileHash "$base.partial").Hash
  Move-Item -LiteralPath "$base.partial" -Destination "$base.csv"
  if ($AwaitStageCheck) {
    $meta.status='awaiting-stage-check'
  } else {
    $meta.status='complete'; $meta.valid=$true
  }
} catch {
  $meta.status='failed'; $meta.error=$_.Exception.Message
  throw
} finally {
  $env:TEMP=$oldTemp
  $env:TMP=$oldTmp
  if ($pm -and !$pm.HasExited){$pm.Kill(); $pm.WaitForExit()}
  $meta.finishedUtc=[DateTime]::UtcNow.ToString('o')
  $meta | ConvertTo-Json -Depth 6 | Set-Content -Encoding UTF8 -LiteralPath "$base.meta.json"
}
