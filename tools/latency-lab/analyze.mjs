import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCSV } from '../../scripts/compare-game-frametimes.mjs';

// Keep distinct time origins separate, even when both columns describe display latency.
const metrics = [
  ['display', '从 CPU 开始一帧到上屏', 'DisplayLatency'],
  ['presentDisplay', '从调用 Present 到上屏', 'MsUntilDisplayed'],
  ['gpuStart', '从 CPU 开始一帧到 GPU 开工', 'MsGPULatency', 'GPULatency'],
  ['gpuBusy', 'GPU 实际忙碌时间', 'MsGPUBusy', 'GPUBusy'],
  ['render', '从调用 Present 到渲染结束', 'MsRenderPresentLatency', 'MsUntilRenderComplete'],
  ['cpu', 'CPU 准备一帧的忙碌时间', 'MsCPUBusy', 'CPUBusy'],
  ['input', '键鼠输入到上屏', 'MsAllInputToPhotonLatency', 'AllInputToPhotonLatency'],
  ['click', '点击到上屏', 'MsClickToPhotonLatency', 'ClickToPhotonLatency'],
];
const standardModes = ['Hardware: Independent Flip', 'Hardware Composed: Independent Flip', 'Composed: Flip'];
const stages = { A: '仅游戏或探针', B: '已进房，未共享', C: '已共享，无观众', D: '观众接收屏幕' };
const minFrames = 1000;
const minSeconds = 5;
const fmt = n => Number.isFinite(n) ? n.toFixed(2) : '未报告';
const sum = values => values.reduce((a, b) => a + b, 0);
const nearestRank = (sorted, q) => sorted[Math.ceil(sorted.length * q) - 1] ?? null;
const available = value => value != null && value.trim() !== '' && Number.isFinite(Number(value)) && Number(value) >= 0;
const field = (row, names) => names.find(name => Object.hasOwn(row, name.toLowerCase())) ?? null;

function distribution(rows, column) {
  const values = column ? rows.map(row => row[column.toLowerCase()]).filter(available).map(Number).sort((a,b) => a-b) : [];
  return { column, count: values.length, missing: rows.length - values.length,
    median: values.length ? (values[Math.floor((values.length-1)/2)] + values[Math.floor(values.length/2)]) / 2 : null,
    p95: nearestRank(values, .95), p99: nearestRank(values, .99) };
}

export function analyzeStage(csv) {
  const records = parseCSV(csv);
  const chains = new Map();
  const processes = new Set();
  for (const row of records) {
    if (!row.application?.trim() || !/^\d+$/.test(row.processid) || !row.swapchainaddress?.trim()) {
      throw new Error('记录缺少应用名、PID 或交换链地址，无法选择主交换链。');
    }
    processes.add(JSON.stringify([row.application.toLowerCase(), row.processid]));
    const id = row.swapchainaddress.toLowerCase();
    if (!chains.has(id)) chains.set(id, []);
    chains.get(id).push(row);
  }
  if (processes.size !== 1) throw new Error('混有多个进程，请按目标 PID 重新采集。');
  const ranked = [...chains.entries()].sort((a,b) => b[1].length - a[1].length);
  const [address, rows] = ranked[0];
  const share = rows.length / records.length;
  const first = rows[0];
  const frameField = field(first, ['MsBetweenPresents', 'CPUFrameTime', 'FrameTime']);
  if (!frameField) throw new Error('缺少连续帧间隔列（MsBetweenPresents / CPUFrameTime / FrameTime）。');
  const times = [];
  let invalidInterior = 0;
  for (const [i, row] of rows.entries()) {
    const value = row[frameField.toLowerCase()];
    if (available(value) && Number(value) > 0) times.push(Number(value));
    else if (i > 0 && i < rows.length - 1) invalidInterior++;
  }
  times.sort((a, b) => a - b);
  const seconds = sum(times) / 1000;
  const issues = [];
  if (share < .8) issues.push('最活跃交换链不足全部记录的 80%，主画面身份不明确。');
  if (times.length < minFrames || seconds < minSeconds) issues.push(`短样本（需要至少 ${minFrames} 帧及 ${minSeconds} 秒）。`);
  if (invalidInterior) issues.push(`中途缺少 ${invalidInterior} 个帧间隔，帧率和尾部统计不完整。`);
  // A single extreme stall is still a real observation and must remain in the slow tail.
  const low = q => {
    const tail = times.slice(-Math.ceil(times.length * q));
    return tail.length ? 1000 * tail.length / sum(tail) : null;
  };
  const modeCounts = new Map(standardModes.map(mode => [mode, 0]));
  for (const row of rows) {
    const mode = row.presentmode?.trim();
    const name = !mode || /^(na|n\/a|unknown)$/i.test(mode) ? '未报告' : mode;
    modeCounts.set(name, (modeCounts.get(name) ?? 0) + 1);
  }
  const modes = Object.fromEntries([...modeCounts].map(([mode,count]) => [mode, {count, percent: count * 100 / rows.length}]));
  const latency = Object.fromEntries(metrics.map(([key,,...names]) => [key, distribution(rows, field(first, names))]));
  return { application: first.application, processId: first.processid, address, share, records: rows.length,
    chains: ranked.map(([address, data]) => ({address, records:data.length})), issues,
    frameField, validFrames: times.length, seconds, averageFps: seconds ? times.length / seconds : null,
    onePercentLow: low(.01), pointOnePercentLow: low(.001), p99: nearestRank(times,.99), p999: nearestRank(times,.999),
    modes, latency };
}

const meaningfulRise = (before, after) => Number.isFinite(before) && Number.isFinite(after) &&
  after - before >= Math.max(1, .2 * before);

export function compare(before, after) {
  if (!before || !after) return ['缺少阶段记录，尚不能判定这一步。'];
  if (before.error || after.error || before.issues.length || after.issues.length) return ['采集质量未达比较条件。请查看阶段明细后复采。'];
  if (before.application.toLowerCase() !== after.application.toLowerCase() || before.frameField !== after.frameField) {
    return ['目标程序或帧间隔口径不同，请统一后复采。'];
  }
  const findings = [];
  const knownModes = stage => (stage.modes['未报告']?.percent ?? 0) <= 10;
  const composed = stage => stage.modes['Composed: Flip'].percent;
  if (knownModes(before) && knownModes(after) && composed(after) - composed(before) >= 20) {
    findings.push(`桌面合成路径占比从 ${fmt(composed(before))}% 升到 ${fmt(composed(after))}%，请留意共享或窗口覆盖引起的呈现路径变化。`);
  } else if (knownModes(before) && knownModes(after)) {
    const hardwareComposed = 'Hardware Composed: Independent Flip';
    const a = before.modes[hardwareComposed].percent, b = after.modes[hardwareComposed].percent;
    if (Math.abs(a-b) >= 20) {
      findings.push(`硬件合成独立翻转占比由 ${fmt(a)}% 变为 ${fmt(b)}%。路径变化是否伴随操作延迟，可对照上屏时间。`);
    }
  }
  const rising = key => {
    const a = before.latency[key], b = after.latency[key];
    return a.count >= 100 && b.count >= 100 && meaningfulRise(a.p95, b.p95);
  };
  const change = key => `${fmt(before.latency[key].p95)} → ${fmt(after.latency[key].p95)} ms`;
  if (rising('gpuStart')) findings.push(`GPU 开始处理这一帧的时间变晚（P95 ${change('gpuStart')}）。可能有排队或 CPU 提交变晚，需结合 GPU 忙碌和 CPU 耗时判断。`);
  if (rising('gpuBusy')) findings.push(`GPU 处理单帧的忙碌时间增加（P95 ${change('gpuBusy')}）。`);
  if (rising('render')) findings.push(`提交后等待 GPU 完成渲染的时间增加（P95 ${change('render')}）。`);
  const display = ['display', 'presentDisplay'].find(rising);
  if (display) findings.push(`画面更晚显示（${after.latency[display].column} P95 ${change(display)}）。`);
  const inputCaveats = [];
  for (const [key, title] of [['input','键鼠输入到上屏'], ['click','点击到上屏']]) {
    const a = before.latency[key], b = after.latency[key];
    const count = Math.min(a.count, b.count);
    if (count < 20) {
      inputCaveats.push(`${title}有效记录 ${a.count} → ${b.count} 帧，任一阶段不足 20 帧就无法判断这项操作延迟。`);
      continue;
    }
    if (meaningfulRise(a.median, b.median)) findings.push(`${title}变慢（中位数 ${fmt(a.median)} → ${fmt(b.median)} ms）。`);
    if (rising(key)) findings.push(`${title}的慢样本变慢（P95 ${change(key)}）。`);
    if (count < 100) inputCaveats.push(`${title}有效记录 ${a.count} → ${b.count} 帧，只比较中位数。P95 需两阶段各有 100 帧。`);
  }
  const tail = ['p99', 'p999'].find(key => meaningfulRise(before[key], after[key]));
  const low = ['onePercentLow', 'pointOnePercentLow'].find(key =>
    meaningfulRise(1000 / before[key], 1000 / after[key]));
  if (meaningfulRise(1000 / before.averageFps, 1000 / after.averageFps)) {
    findings.push(`平均帧率从 ${fmt(before.averageFps)} 降到 ${fmt(after.averageFps)} FPS。`);
  }
  if (tail || low) {
    const evidence = tail ? `帧时间 ${tail === 'p99' ? 'P99' : 'P99.9'} ${fmt(before[tail])} → ${fmt(after[tail])} ms` :
      `${low === 'onePercentLow' ? '1%' : '0.1%'} low ${fmt(before[low])} → ${fmt(after[low])} FPS`;
    findings.push(`慢帧更突出（${evidence}）。` +
      (rising('cpu') ? `CPU 准备时间也增加（P95 ${change('cpu')}）。` : ''));
    if (after.media && /^\s*(限制 编码性能\s*\/|编码加速 软件或未加速编码)/m.test(after.media)) {
      findings.push('本阶段主播媒体诊断同时报告编码性能限制或软件编码，可用硬件编码与相同场景复测 CPU / 软编竞争。');
    }
  }
  if (!findings.length) findings.push('已报告指标中未见达到下述阈值的跳变。');
  findings.push(...inputCaveats);
  const thin = ['gpuStart','gpuBusy','render','display','presentDisplay'].filter(key =>
    Math.min(before.latency[key].count,after.latency[key].count) < 100);
  if (thin.length) findings.push(`以下指标有效样本少于 100，无法据此排除问题：${thin.map(k => metrics.find(([key])=>k===key)[1]).join('、')}。`);
  if (!knownModes(before) || !knownModes(after)) findings.push('呈现模式的未报告占比超过 10%，无法判定路径变化。');
  return findings;
}

export function markdown(report) {
  const lines = ['# 屏幕共享对游戏呈现的影响', '', '## 延迟从哪一步开始变化', ''];
  for (const { from, to, findings } of report.comparisons) lines.push(`- **${from} → ${to}**（${stages[to] ?? to}）　${findings.join(' ')}`);
  lines.push('', '单轮对照用作定位线索。时间升幅同时达到 20% 和 1 ms，或合成路径占比变化达到 20 个百分点，即列为线索。请用相同场景复测，判断它是否稳定出现。', '',
    '## 帧率和慢帧', '', '|阶段|有效帧 / 秒|平均 FPS|1% low|0.1% low|P99 帧时间 ms|P99.9 帧时间 ms|','|---|---:|---:|---:|---:|---:|---:|');
  for (const [label,s] of Object.entries(report.stages)) {
    if (!s.error) lines.push(`|${label}|${s.validFrames} / ${fmt(s.seconds)}|${[s.averageFps,s.onePercentLow,s.pointOnePercentLow,s.p99,s.p999].map(fmt).join('|')}|`);
  }
  lines.push('', '平均 FPS 按有效帧间隔的总时间计算。low FPS 取最慢 1% 或 0.1% 帧间隔的平均值，再换算为帧率。', '');
  for (const [label,s] of Object.entries(report.stages)) {
    lines.push(`## ${label} · ${stages[label] ?? '自定义对照'}`, '');
    if (s.error) { lines.push(s.error,''); continue; }
    lines.push(`目标 ${s.application}，PID ${s.processId}。最活跃交换链 \`${s.address}\` 占 ${fmt(s.share*100)}%（共 ${s.chains.length} 条）。帧间隔取 \`${s.frameField}\`。`, '');
    for (const issue of s.issues) lines.push(`- ${issue}`);
    lines.push('', '|呈现路径|帧数|占主链记录|','|---|---:|---:|');
    for (const [name,m] of Object.entries(s.modes)) lines.push(`|${name}|${m.count}|${fmt(m.percent)}%|`);
    lines.push('', '|延迟指标（ms）|CSV 列|有效 / 总帧|中位数|P95|P99|','|---|---|---:|---:|---:|---:|');
    for (const [key,title] of metrics) {
      const m = s.latency[key];
      lines.push(`|${title}|${m.column ?? '缺列'}|${m.count} / ${s.records}|${[m.median,m.p95,m.p99].map(fmt).join('|')}|`);
    }
    if (s.media) lines.push('', '主播复制的媒体诊断', '', ...s.media.trimEnd().split(/\r?\n/).map(line => '    '+line));
    lines.push('');
  }
  lines.push('显示延迟的两个指标分别从 CPU 开始一帧、调用 Present 起算。输入延迟只统计有测量值的帧。缺列、空值和 NA 均记作未报告。');
  return lines.join('\n')+'\n';
}

async function optionalFile(path) {
  try {
    const data = await readFile(path);
    const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf16le' : 'utf8';
    return data.toString(encoding).replace(/^\uFEFF/,'');
  }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

export async function run(directory) {
  const results = Object.create(null);
  const files = await readdir(directory);
  const tags = [...new Set(files.filter(f => /^[a-z][\w-]*\.(csv|meta\.json)$/i.test(f))
    .map(f => f.replace(/\.(csv|meta\.json)$/i,'')))].sort();
  if (!tags.length) throw new Error('目录里未找到阶段 CSV 或采集元信息（如 A.csv）。');
  for (const tag of tags) {
    try {
      const meta = JSON.parse(await optionalFile(join(directory, tag+'.meta.json')) ?? 'null');
      if (meta?.valid === false || meta?.status === 'failed') throw new Error('采集元信息标记阶段失败，请复采。'+(meta.error ?? ''));
      const raw = await readFile(join(directory,tag+'.csv'));
      const digest = createHash('sha256').update(raw).digest('hex');
      if (meta?.csvSHA256 && digest !== meta.csvSHA256.toLowerCase()) throw new Error('CSV 校验值与采集记录不一致，请核对原件。');
      const stage = analyzeStage(raw.toString('utf8'));
      if (meta?.processId != null && String(meta.processId) !== stage.processId) throw new Error('CSV 的目标 PID 与采集记录不一致。');
      const stderr = await optionalFile(join(directory,tag+'.stderr.log'));
      // PresentMon 2.6.1's actual diagnostics; zero counters are not a loss.
      const losses = stderr?.split(/\r?\n/).filter(line =>
        /warning:\s*[1-9]\d* (?:overflowed present events detected|ETW (?:buffers|events) were lost)\b/i.test(line));
      if (losses?.length) stage.issues.push(`PresentMon 报告采集事件溢出或丢失，本段不参与比较。日志：${losses.join(' ')}`);
      stage.csvSHA256 = digest;
      stage.media = await optionalFile(join(directory,tag+'.media.txt'));
      results[tag] = stage;
    } catch(e) { results[tag] = { error: e.message }; }
  }
  const pairs = [['A','B'],['B','C'],['C','D'], ...Object.keys(results).filter(k => !(Object.hasOwn(stages,k))).map(k => ['D',k])];
  const report = { stages: results, comparisons: pairs.map(([from,to]) => ({from,to,findings:compare(results[from],results[to])})) };
  await writeFile(join(directory,'report.md'), markdown(report),'utf8');
  await writeFile(join(directory,'report.json'), JSON.stringify(report,null,2)+'\n','utf8');
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) { console.error('用法：node tools/latency-lab/analyze.mjs <阶段 CSV 所在目录>'); process.exitCode = 2; }
  else run(resolve(process.argv[2])).then(report => {
    console.log(join(resolve(process.argv[2]),'report.md'));
    if (Object.values(report.stages).some(s => s.error)) process.exitCode = 1;
  }).catch(e => { console.error(e.message); process.exitCode = 1; });
}
