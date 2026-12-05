# Windows 屏幕共享延迟实验台

在同一个真实游戏窗口上连续测四次。A 只有游戏，B 多了已进房的主播窗口，C 多了真实屏幕采集，D 再接入一个只收 RTP 的本机观众。每次都切回游戏，并检查它是否一直处于前台。

## 在本机开始

从仓库运行实验台需要 Windows x64、可见桌面、Chrome 或 Edge、Node.js、项目依赖（`npm ci`）和 PresentMon Console 2.6.1 x64。用发布包解压出的 EXE 放在 `dist/局域网屏幕共享.exe`；脚本会读取其版本和 SHA-256，如项目中有对应版本的发布校验清单，还会核对 EXE 是否一致。

首次构建本机观众需要 `go.mod` 指定的 Go 工具链。使用内置 DX11 探针还需要 Visual Studio C++ x64 工具和 Windows SDK。先退出已有的局域网屏幕共享程序，保持实体屏幕解锁。打开管理员 Windows PowerShell，进入项目目录后运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\run-latency-lab.ps1 -Load heavy -PresentMonExe 'D:\Apps\PresentMon\PresentMon-2.6.1-x64.exe'
```

默认每阶段 45 秒。看到浏览器选屏窗口时，选择**整个屏幕**中正在显示探针或游戏的显示器，然后点“共享”。脚本会自动建房、关闭附近房间发现、使用无系统声模式并接入观众。它使用独立浏览器配置。只有一块显示器时，可加 `-AutoSelectSingleScreen` 自动选择这块实际显示器。多屏时必须手选。请勿在测量期间切换窗口。

想对比轻载时，另起一轮并把参数改为 `-Load light`。窗口模式用 `-Mode windowed`。探针响应鼠标移动。要观察输入延迟，在四段中做相似的真实鼠标操作。USB、显示面板扫描和人的反应时间需要其他测量手段。探针输出的 FPS 是成功提交给 Windows 的帧数，显示时间以 PresentMon 为准。

## 在 CS2 机器复用

准备好上述依赖后，启动 CS2，进入可重复的场景，等着色器和地图加载完成，然后在项目内运行。使用真实游戏进程时会跳过 DX11 探针：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\run-latency-lab.ps1 -TargetProcess cs2.exe -Seconds 60
```

可以用 `-TargetPid 1234` 代替进程名。使用同一地图、视角、分辨率、刷新率、限帧设置和输入动作。脚本只管理自己启动的探针、房主、观众和专用浏览器。PresentMon 在其他目录时传 `-PresentMonExe '路径\PresentMon-2.6.1-x64.exe'`。

## 看结果与补测

打开本轮终端给出的 `.superpowers/cs2-latency-lab/run-…/report.md`。首段逐一比较 A→B、B→C、C→D。其后是主交换链、尾部帧时间、独立翻转和桌面合成路径占比，以及每项延迟的有效样本数。P95 表示 95% 的有效观测小于或等于该数值。高帧率下很多提交帧会被替换；显示和输入列按各自实际报告的帧统计。2.6.1 默认 v2 表头没有旧版的 MsRenderPresentLatency，报告保留缺列标识。

同目录保留每阶段原始 CSV、含 PID / GPU / 刷新率 / 工具版本 / 哈希的元数据、房主状态和观众逐秒 RTP 日志。观众以视频 RTP 的 marker 估计每秒帧数，码率包含 RTP 头，不含网络链路开销。可用阶段结束后从正式“复制媒体诊断”动作得到的 C.media.txt、D.media.txt 检查主播编码情况。复制失败不影响原始 ETW 采集。不要仅凭 GPU 开始时间变晚或慢帧增加断定使用了软件编码。

若要追加系统声、VP8、最小化或异机观众等手动对照，先在真实房间设好相应状态，再按以下方式单录。将示例目录替换为真实本轮目录，并沿用相同目标、时长和场景：

```powershell
$run = '.superpowers\cs2-latency-lab\run-实际目录'
.\scripts\capture-latency-stage.ps1 -TargetProcess cs2.exe -Stage D_vp8 -Seconds 60 -OutputDirectory $run -FocusTarget
if (Test-Path .\tools\latency-lab\runtime\node.exe) {
  .\tools\latency-lab\runtime\node.exe tools/latency-lab/analyze.mjs $run
} else {
  node tools/latency-lab/analyze.mjs $run
}
```

也可以把手工复制的诊断文本存为同标签的 `D_vp8.media.txt` 后重新分析。单录模式的房间人数、共享源、编码设置由操作者核实。多个轮次不要混在同一目录。

## 中断时从哪里看

- ETW 无权限、目标退出、前台被抢占或丢事件时，检查该阶段的 `.meta.json`、`.stderr.log` 和 `.partial`。保留这些记录，重新开一轮。仅有进程名权限警告时，按 PID 仍可能成功采集。
- 选错窗口或标签页时，脚本会检查捕获轨道的 displaySurface 并停止。改选整个显示器。观众已入房但没有连续视频包时，查看 `viewer.stderr.log`、`viewer.ndjson` 和 `host.ndjson`。
- 隔离桌面、锁屏、远程会话可能导致呈现被遮挡。探针的 `probe.log` 记录桌面、显卡、分辨率、成功呈现数和遮挡数。
- `tests/unit/latency-lab-analysis.test.js` 的测试样本只用于验证分析逻辑。现场诊断以本轮 PresentMon 原始 CSV 和真实媒体证据为准。
