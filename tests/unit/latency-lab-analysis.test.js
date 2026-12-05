import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { analyzeStage, compare, run } from '../../tools/latency-lab/analyze.mjs';

// Deliberately small numerical fixtures, never used as hardware measurements.
const header = 'Application,ProcessID,SwapChainAddress,PresentMode,FrameTime,DisplayLatency,GPULatency,GPUBusy,AllInputToPhotonLatency,ClickToPhotonLatency';
const independent = 'Hardware: Independent Flip';
const composed = 'Composed: Flip';
function csv(count, override = () => ({})) {
  const lines = [header];
  for (let i = 0; i < count; i++) {
    const frame = { app:'probe.exe', pid:42, address:'0xA', mode:independent, frame:10,
      display:5, gpu:2, busy:2, input:'NA', click:'NA', ...override(i) };
    lines.push(Object.values(frame).join(','));
  }
  return lines.join('\n');
}

test('2.6 字段、零和 NA 的区别、最慢 1% / 0.1% 均值', () => {
  const stage = analyzeStage(csv(1000, i => ({ frame:i < 10 ? 100 : 10, click:i === 0 ? 0 : 'NA' })));
  assert.equal(stage.onePercentLow,10);
  assert.equal(stage.pointOnePercentLow,10);
  assert.equal(stage.p99,10);
  assert.equal(stage.p999,100);
  assert.equal(stage.latency.click.count,1);
  assert.equal(stage.latency.click.median,0);
  assert.equal(stage.latency.gpuStart.column,'GPULatency');
  assert.equal(stage.latency.render.median,null);
  assert.equal(stage.latency.presentDisplay.median,null);
  assert.equal(stage.latency.input.count,0);
  assert.deepEqual(stage.issues,[]);
});

test('只选主交换链，硬件合成独立翻转和桌面合成分别计数', () => {
  const stage = analyzeStage(csv(1200,i => i < 100 ? {address:'0xB', frame:1000} :
    {mode:i < 200 ? 'Hardware Composed: Independent Flip' : independent}));
  assert.equal(stage.records,1100);
  assert.equal(stage.averageFps,100);
  assert.equal(stage.modes['Hardware Composed: Independent Flip'].count,100);
  assert.equal(stage.modes[composed].count,0);
});

test('多进程、主链歧义、中途无效帧或样本不足均不下分界结论', () => {
  assert.throws(() => analyzeStage(csv(10,i=>({pid:i%2}))),/多个进程/);
  const ambiguous = analyzeStage(csv(2000,i=>({address:String(i%2)})));
  const short = analyzeStage(csv(10));
  const missing = analyzeStage(csv(2000,i=>({frame:i===50 ? 'NA' : 10})));
  for (const s of [ambiguous,short,missing]) {
    assert.ok(s.issues.length);
    assert.match(compare(s,s).join(' '),/未达比较条件/);
  }
  assert.match(compare(short,null).join(' '),/缺少阶段/);
});

test('分界比较区分显示路径、GPU 延后和主播侧实际报告的软编线索', () => {
  const before = analyzeStage(csv(1000));
  const after = analyzeStage(csv(1000,() => ({frame:15, mode:composed, gpu:6, display:20})));
  after.media = '本机编码偏好：自动（优先硬件 H.264）';
  const first = compare(before,after).join(' ');
  assert.match(first,/合成路径占比/);
  assert.match(first,/GPU 开始/);
  assert.match(first,/画面更晚/);
  assert.doesNotMatch(first,/软编竞争/);
  after.media += '\n  限制 编码性能 / 本区间时长：未报告';
  assert.match(compare(before,after).join(' '),/软编竞争/);
});

test('分开判断输入和点击，只在两端都有足够样本时解释中位数和 P95', () => {
  const baseline = analyzeStage(csv(1000, i => ({input:i < 100 ? 4 : 'NA', click:i < 20 ? 5 : 'NA'})));
  const changes = analyzeStage(csv(1000, i => ({input:i < 90 ? 4 : i < 100 ? 30 : 'NA', click:i < 20 ? 10 : 'NA'})));
  const message = compare(baseline, changes).join('\n');
  assert.match(message,/键鼠输入到上屏的慢样本变慢（P95 4.00 → 30.00 ms/);
  assert.match(message,/点击到上屏变慢（中位数 5.00 → 10.00 ms/);
  assert.match(message,/点击到上屏有效记录 20 → 20 帧，只比较中位数/);
  const sparse = analyzeStage(csv(1000, i => ({input:20, click:i < 19 ? 25 : 'NA'})));
  const sparseMessage = compare(baseline, sparse).join('\n');
  assert.match(sparseMessage,/点击到上屏有效记录 20 → 19 帧.*无法判断/);
  assert.doesNotMatch(sparseMessage,/点击到上屏变慢/);
});

test('目录入口合并媒体文本、标记失败与缺采、生成两种格式', async t => {
  const root = resolve('.superpowers/cs2-latency-lab');
  await mkdir(root,{recursive:true});
  const dir = await mkdtemp(join(root,'analysis-unit-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  await writeFile(join(dir,'C.csv'),csv(20));
  await writeFile(join(dir,'A.csv'),csv(1000));
  await writeFile(join(dir,'B.csv'),csv(1000));
  await writeFile(join(dir,'A.stderr.log'),'warning: 0 ETW events were lost.\n[ETW Status] EventsLost=0');
  await writeFile(join(dir,'B.stderr.log'),'warning: 3939 overflowed present events detected. This could be due to a high-fps application.\nwarning: 33 ETW events were lost.\nwarning: 5 ETW buffers were lost.');
  await writeFile(join(dir,'D.csv'),csv(1000));
  await writeFile(join(dir,'D.media.txt'),'当前视频快照\n  发送 60 FPS');
  await writeFile(join(dir,'D_audio.csv'),csv(20));
  await writeFile(join(dir,'D_audio.meta.json'),'{"valid":false}');
  const data = await run(dir);
  const report = await readFile(join(dir,'report.md'),'utf8');
  assert.match(report,/A → B/);
  assert.match(report,/D → D_audio/);
  assert.match(report,/未报告/);
  assert.match(report,/当前视频快照/);
  assert.match(data.stages.D_audio.error,/阶段失败/);
  assert.deepEqual(data.stages.A.issues,[]);
  assert.match(data.stages.B.issues.join(' '), /3939 overflowed.*33 ETW events.*5 ETW buffers/);
  assert.match(data.comparisons[0].findings.join(' '),/未达比较条件/);
  assert.equal(JSON.parse(await readFile(join(dir,'report.json'),'utf8')).stages.D.validFrames,1000);
});
