import assert from 'node:assert/strict';
import test from 'node:test';
import { ScreenRelay, preferScreenCodecs, waitForLocalBudget } from '../../internal/web/assets/screen-relay.js';
import { MeshMedia } from '../../internal/web/assets/media.js';
import { formatMediaDiagnostics, formatVideoLinks } from '../../internal/web/assets/media-stats.js';
import { RoomClient } from '../../internal/web/assets/client.js';

const vp8 = { mimeType:'video/VP8' };
const vp9 = { mimeType:'video/VP9' };
const h264 = { mimeType:'VIDEO/H264', sdpFmtpLine:' Profile-Level-Id = 42E02A ; PACKETIZATION-MODE = 1' };
const mode0 = { ...h264, sdpFmtpLine:'profile-level-id=42e02a;packetization-mode=0' };
const rtx = { mimeType:'video/rtx', sdpFmtpLine:'apt=102' };
const red = { mimeType:'video/red' };
const fec = { mimeType:'video/ulpfec' };
const caps = { getCapabilities:() => ({ codecs:[vp8, rtx, mode0, vp9, h264, red, fec] }) };

test('codec preferences reorder browser entries without changing RTX or FEC associations', () => {
  let chosen;
  const transceiver = { setCodecPreferences:codecs => { chosen = codecs; } };
  assert.equal(preferScreenCodecs(transceiver, caps, 'h264'), true);
  assert.deepEqual(chosen, [h264, vp9, vp8, rtx, mode0, red, fec]);
  assert.equal(chosen[3], rtx);
  assert.equal(caps.getCapabilities().codecs[0], vp8);
  assert.equal(preferScreenCodecs(transceiver, caps, 'vp8'), true);
  assert.deepEqual(chosen, [vp8, rtx, red, fec]);
});

test('missing, empty or throwing codec APIs leave the browser defaults enabled', () => {
  assert.equal(preferScreenCodecs({}, caps, 'h264'), false);
  assert.equal(preferScreenCodecs({setCodecPreferences:assert.fail}, undefined, 'h264'), false);
  assert.equal(preferScreenCodecs({setCodecPreferences:assert.fail}, {getCapabilities:() => ({codecs:[]})}, 'h264'), false);
  assert.equal(preferScreenCodecs({setCodecPreferences:() => { throw new Error(); }}, caps, 'h264'), false);
});

test('1080p60 support takes precedence over profile; High, Main and Baseline are ranked within each tier', () => {
  const candidate = (profile, extra = '') => ({ mimeType:'video/H264', sdpFmtpLine:`packetization-mode=1;profile-level-id=${profile}${extra}` });
  const full = [candidate('640c2a'), candidate('4d001f',';max-fs=8160;max-mbps=489600'), h264];
  const asymmetric = ['64001f','4d001f','42e01f'].map(profile => candidate(profile,';level-asymmetry-allowed=1'));
  const unsupported = candidate('64001f',';max-fs=8160;max-mbps=489599');
  const codecs = [unsupported, ...asymmetric.toReversed(), ...full.toReversed(), vp8];
  let sorted;
  preferScreenCodecs({setCodecPreferences:value => { sorted = value; }}, {getCapabilities:() => ({codecs})}, 'h264');
  assert.deepEqual(sorted, [...full, ...asymmetric, vp8, unsupported]);
});

test('a nominated candidate pair can start when bitrate statistics are omitted', async () => {
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), 2500);
  try {
    const pc = { getStats:async () => new Map([['pair', {type:'candidate-pair',state:'succeeded',nominated:true}]]) };
    await waitForLocalBudget(pc, controller.signal);
    assert.equal(controller.signal.aborted, false);
  } finally { clearTimeout(abort); }
});

class FakePC {
  connectionState = 'connected';
  iceGatheringState = 'complete';
  senders = [];
  addTransceiver(kind) {
    const sender = { track:null, async replaceTrack(track) { this.track = track; } };
    this.senders.push(sender);
    return { sender, setCodecPreferences:codecs => { if (kind === 'video') this.codec = codecs[0]; } };
  }
  getSenders() { return this.senders; }
  async createOffer() {
    const mime = this.codec?.mimeType.split('/')[1];
    return {type:'offer', sdp:`v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 98\r\na=rtpmap:98 ${mime}/90000\r\na=fmtp:98 ${this.codec?.sdpFmtpLine ?? ''}\r\n`};
  }
  async setLocalDescription(value) { this.localDescription = {toJSON:() => value}; }
  async setRemoteDescription(description) {
    const params = description.sdp.match(/^a=fmtp:98 (.+)$/m)?.[1];
    if (params) this.codec = {...this.codec, sdpFmtpLine:params};
  }
  async getStats() {
    return new Map([
      ['pair',{type:'candidate-pair',state:'succeeded',nominated:true,availableOutgoingBitrate:16_000_000}],
      ['code',this.codec],
      ['video',{type:'outbound-rtp',kind:'video',framesEncoded:3,frameWidth:1280,frameHeight:720,codecId:'code'}],
    ]);
  }
  close() { this.connectionState = 'closed'; }
}

function setup(t, schedule = fn => queueMicrotask(fn), applyQuality = async () => true) {
  t.mock.method(globalThis, 'setTimeout', schedule);
  const globals = Object.fromEntries(['RTCPeerConnection','RTCRtpSender','RTCRtpReceiver'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { RTCPeerConnection:FakePC, RTCRtpSender:caps, RTCRtpReceiver:caps });
  t.after(() => Object.assign(globalThis, globals));
  const peers = new Set(['a','b','c']);
  const signals = [], notices = [], actions = [], pending = [];
  const client = {
    sendSignal: (...args) => signals.push(args),
    async requestScreenRelay(request) {
      actions.push(request);
      if (request.action === 'receiver') return new Promise((resolve, reject) => pending.push(reject));
      return { sessionId:crypto.randomUUID(), description:{type:'answer',sdp:request.description?.sdp ?? 'mock answer'} };
    },
  };
  const relay = new ScreenRelay(client, {
    peerIds:() => [...peers], presenter:() => 'a', applyQuality,
    onTrack() {}, onViewClosed() {}, onError:assert.fail, onCodecChange:notice => notices.push(notice),
  });
  return { relay, peers, signals, notices, actions, pending };
}

const mismatch = () => Object.assign(new Error('mismatch'), { code:'SCREEN_RELAY_CODEC_MISMATCH' });
const offer = (fromPeerId, epoch) => ({ fromPeerId, epoch, description:{type:'offer',sdp:'mock offer'} });
const failedDecode = (fromPeerId, epoch) => ({ ...offer(fromPeerId, epoch), codecMismatch:true });

test('forced VP8 starts directly, survives churn and restores H264 on the same live tracks', async t => {
  const { relay, peers, actions, signals, notices } = setup(t);
  const video = {kind:'video',readyState:'live'}, audio = {kind:'audio',readyState:'live'};
  await assert.rejects(relay.setEncodingPreference('other'));
  assert.equal(await relay.setEncodingPreference('vp8'), null);
  await relay.start(video,audio);
  const initial = relay.source;
  assert.equal(initial.pc.codec, vp8);
  await relay.handle('screen.description', failedDecode('a', initial.epoch));
  peers.delete('a'); relay.removePeer('a');
  await relay.start(video,audio);
  assert.equal(relay.source, initial);
  assert.equal(await relay.setEncodingPreference('auto'), 'h264');
  assert.equal(relay.source.videoSender.track, video);
  assert.equal(relay.source.audioSender.track, audio);
  assert.equal(await relay.setEncodingPreference('vp8'), 'vp8');
  assert.equal(relay.source.videoSender.track, video);
  assert.equal(relay.source.audioSender.track, audio);
  assert.deepEqual(signals.map(([,id,p]) => [id,p.codecMode,p.codecChange]), [
    ['b','h264',undefined],['c','h264',undefined],['b','vp8',undefined],['c','vp8',undefined],
  ]);
  assert.deepEqual(notices, []);
  assert.equal(actions.filter(a => a.action === 'start').length, 3);
  await relay.close();
});

test('returning to auto honors a known incompatible viewer and restores H264 only after departure', async t => {
  const { relay, peers } = setup(t);
  await relay.start({kind:'video',readyState:'live'},null);
  await relay.handle('screen.description', failedDecode('a', relay.source.epoch));
  assert.equal(await relay.setEncodingPreference('vp8'), 'vp8');
  assert.equal(await relay.setEncodingPreference('auto'), 'vp8');
  peers.delete('a'); relay.removePeer('a');
  await relay.share.operation;
  assert.equal(relay.source.codecMode, 'h264');
  await relay.close();
});

test('an unavailable forced codec restores the working encoder and leaves capture tracks live', async t => {
  const { relay } = setup(t);
  const video = {kind:'video',readyState:'live'}, audio = {kind:'audio',readyState:'live'};
  await relay.start(video,audio);
  const working = relay.source;
  globalThis.RTCRtpSender = {getCapabilities:() => ({codecs:[h264]})};
  await assert.rejects(relay.setEncodingPreference('vp8'), /VP8/);
  assert.equal(relay.encodingPreference, 'auto');
  assert.equal(relay.source, working);
  assert.equal(relay.source.codecMode, 'h264');
  assert.equal(relay.source.videoSender.track, video);
  assert.equal(relay.source.audioSender.track, audio);
  await relay.close();
});

test('stopping during a manual restart discards the late answer and never republishes the capture', async t => {
  const { relay, signals, peers, actions } = setup(t);
  const video = {kind:'video', readyState:'live'}, audio = {kind:'audio', readyState:'live'};
  await relay.start(video,audio);
  const working = relay.source;
  const request = relay.client.requestScreenRelay;
  let release;
  relay.client.requestScreenRelay = payload => payload.action === 'start'
    ? new Promise(resolve => { release = () => resolve({sessionId:'late',description:{type:'answer',sdp:''}}); })
    : request(payload);
  const switching = relay.setEncodingPreference('vp8');
  while (!release) await Promise.resolve();
  const candidate = relay.source;
  assert.notEqual(candidate, working);
  assert.equal(working.pc.connectionState, 'connected');
  assert.equal(working.videoSender.track, video);
  assert.equal(working.audioSender.track, audio);
  peers.delete('a');
  relay.removePeer('a');
  assert.ok(actions.some(action => action.action === 'remove' && action.sessionId === working.sessionId && action.peerId === 'a'));
  await relay.updateAudio(null);
  assert.equal(working.audioSender.track, null);
  await relay.stopSource();
  assert.equal(working.pc.connectionState, 'closed');
  assert.equal(candidate.pc.connectionState, 'closed');
  release();
  assert.equal(await switching, null);
  assert.equal(relay.source, null);
  assert.deepEqual(signals, []);
  assert.equal(relay.encodingPreference, 'vp8');
});

test('the viewer keeps its playing stream until the replacement video receives media', async t => {
  const { relay } = setup(t);
  const videoTracks = [];
  relay.onTrack = (_id, _role, track) => videoTracks.push(track);
  await relay.startView('a','original','vp8');
  const original = relay.views.get('a');
  const oldVideo = {kind:'video'};
  original.pc.ontrack({ track:oldVideo });
  await relay.startView('a','replacement','vp8');
  const replacement = relay.views.get('a');
  const newVideo = Object.assign(new EventTarget(), {kind:'video', muted:true});
  replacement.pc.ontrack({ track:newVideo });
  assert.equal(original.pc.connectionState, 'connected');
  assert.deepEqual(videoTracks, [oldVideo]);
  newVideo.dispatchEvent(new Event('unmute'));
  assert.deepEqual(videoTracks, [oldVideo,newVideo]);
  assert.equal(original.pc.connectionState, 'closed');
  await relay.close();
});

test('old upstream waits for late viewer answers and caps the wait if a viewer never replies', async t => {
  const timers = new Map();
  const { relay, peers } = setup(t, (fn, delay) => {
    if (![15000,1200].includes(delay)) return queueMicrotask(fn);
    const handle = {delay,fn};
    timers.set(delay, handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', handle => {
    if (handle && timers.get(handle.delay) === handle) timers.delete(handle.delay);
  });
  const request = relay.client.requestScreenRelay;
  relay.client.requestScreenRelay = payload => payload.action === 'receiver'
    ? Promise.resolve({description:{type:'answer',sdp:'viewer answer'}}) : request(payload);
  await relay.start({kind:'video',readyState:'live'}, null);
  const original = relay.source;
  await relay.setEncodingPreference('vp8');
  await relay.handle('screen.description', offer('a', relay.source.epoch));
  peers.delete('c'); relay.removePeer('c');
  assert.equal(original.pc.connectionState, 'connected');
  assert.ok(timers.has(15000));
  assert.ok(!timers.has(1200), 'one more viewer is still gathering candidates');
  await relay.handle('screen.description', offer('b', relay.source.epoch));
  await timers.get(1200).fn();
  await Promise.resolve();
  assert.equal(original.pc.connectionState, 'closed');
  assert.equal(timers.size, 0);

  const second = relay.source;
  await relay.setEncodingPreference('auto');
  await relay.handle('screen.description', offer('a', relay.source.epoch));
  assert.ok(!timers.has(1200));
  await timers.get(15000).fn();
  await Promise.resolve();
  assert.equal(second.pc.connectionState, 'closed');
  assert.ok(relay.source.started);
  await relay.close();
});

test('a viewer offering only Constrained Baseline gets a compatible encoder before VP8; departure restores High', async t => {
  const { relay, pending, peers, signals } = setup(t);
  const high = { mimeType:'video/H264', sdpFmtpLine:'profile-level-id=640c2a;packetization-mode=1' };
  const baseline = { mimeType:'video/H264', sdpFmtpLine:'profile-level-id=42e02a;packetization-mode=1' };
  globalThis.RTCRtpSender = {getCapabilities:() => ({codecs:[baseline, vp8, high]})};
  const video = {kind:'video',readyState:'live'};
  await relay.start(video, null);
  assert.deepEqual(relay.source.pc.codec, high);
  const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 98\r\na=rtpmap:98 H264/90000\r\na=fmtp:98 packetization-mode=1;profile-level-id=42e01f\r\n';
  const attempt = relay.handle('screen.description', {fromPeerId:'b',epoch:relay.source.epoch,description:{type:'offer',sdp}});
  while (!pending.length) await Promise.resolve();
  pending[0](mismatch());
  await attempt;
  assert.match(relay.source.pc.codec.sdpFmtpLine, /level-asymmetry-allowed=0;profile-level-id=42e01f/);
  assert.deepEqual(relay.source.qualityLimit, {width:1280,height:720,fps:30,bitrate:14_000_000});
  assert.equal(relay.source.videoSender.track, video);
  assert.ok(signals.some(([type,id,payload]) => type === 'screen.ready' && id === 'b' && payload.codecMode === 'h264'));
  peers.delete('b');
  relay.removePeer('b');
  await relay.share.operation;
  assert.deepEqual(relay.source.pc.codec, high);
  assert.equal(relay.source.qualityLimit, undefined);
  assert.equal(relay.source.videoSender.track, video);
  await relay.close();
});

test('concurrent mismatches share one fallback; departing members trigger at most one recovery', async t => {
  const { relay, peers, signals, notices, actions, pending } = setup(t);
  const video = { kind:'video', readyState:'live' };
  const audio = { kind:'audio', readyState:'live' };
  await relay.start(video, audio);
  const initial = relay.source;
  const attempts = ['a','b'].map(id => relay.handle('screen.description', offer(id, initial.epoch)));
  while (pending.length < 2) await Promise.resolve();
  pending.forEach(reject => reject(mismatch()));
  await Promise.all(attempts);
  assert.equal(relay.source.codecMode, 'vp8');
  assert.equal(relay.source.videoSender.track, video);
  assert.equal(relay.source.audioSender.track, audio);
  assert.equal(initial.pc.connectionState, 'closed');
  assert.deepEqual([...relay.share.incompatibleH264Peers], ['a','b']);
  assert.deepEqual(notices, [{reason:'peer',peerId:'a'}]);
  assert.deepEqual(signals.map(([, to, data]) => [to,data.codecPeerId]), [['a','a'], ['b','a'], ['c','a']]);
  await relay.handle('screen.description', failedDecode('c', initial.epoch));
  assert.deepEqual([...relay.share.incompatibleH264Peers], ['a','b']);
  peers.delete('a'); relay.removePeer('a');
  assert.equal(relay.source.codecMode, 'vp8');
  peers.delete('b'); relay.removePeer('b');
  await relay.share.operation;
  assert.equal(relay.source.codecMode, 'h264');
  assert.deepEqual(notices.at(-1), {reason:'restored',peerId:'b'});
  await relay.handle('screen.description', failedDecode('c', relay.source.epoch));
  assert.equal(relay.source.codecMode, 'vp8');
  peers.delete('c'); relay.removePeer('c');
  peers.add('d');
  await relay.start(video, audio);
  assert.equal(relay.source.codecMode, 'vp8');
  assert.deepEqual(actions.filter(action => ['start','stop'].includes(action.action)).map(action => action.action),
    ['start','stop','start','stop','start','stop','start']);
  await relay.close();
});

test('a first-frame failure requires current H264 RTP on a connected viewer', async t => {
  const { relay, signals } = setup(t);
  await relay.startView('a','current','h264');
  const view = relay.views.get('a');
  let framesDecoded = 0, packetsReceived = 0;
  view.pc.getStats = async () => new Map([
    ['codec',h264],
    ['video',{type:'inbound-rtp',kind:'video',framesDecoded,packetsReceived,codecId:'codec'}],
  ]);
  await relay.checkFirstFrame('a',view);
  packetsReceived = 20;
  view.pc.connectionState = 'connecting';
  await relay.checkFirstFrame('a',view);
  view.pc.connectionState = 'connected';
  framesDecoded = 1;
  await relay.checkFirstFrame('a',view);
  assert.equal(signals.length,1);
  framesDecoded = 0;
  await relay.checkFirstFrame('a',view);
  assert.deepEqual(signals[1], ['screen.description','a',{epoch:'current',codecMismatch:true,description:{type:'offer',sdp:''}}]);
  await relay.startView('a','new','vp8');
  await relay.checkFirstFrame('a',view);
  await relay.handle('screen.ready',{fromPeerId:'a',epoch:'current',codecMode:'h264'});
  assert.equal(relay.views.get('a').epoch,'new');
  assert.equal(signals.length,3);
  await relay.close();
});

test('a transient parameter failure retries before binding video and keeps the negotiated codec', async t => {
  let confirmed = 0;
  const { relay, peers, notices } = setup(t, undefined, async (sender, options) => {
    if (!options?.confirm) return true;
    assert.equal(sender.track, null);
    return ++confirmed > 1;
  });
  const video = { kind:'video',readyState:'live' };
  await relay.start(video,null);
  assert.equal(confirmed, 2);
  assert.equal(relay.source.codecMode,'h264');
  assert.equal(relay.source.videoSender.track,video);
  assert.deepEqual(notices,[]);
  peers.delete('a'); relay.removePeer('a');
  assert.equal(relay.source.codecMode,'h264');
  await relay.close();
});

test('the local control fetch preserves the codec mismatch code', async t => {
  const original = globalThis.location;
  globalThis.location = {href:'http://localhost:8080/'};
  t.after(() => { globalThis.location = original; });
  const client = new RoomClient({fetchImpl:async () => ({
    ok:false,
    json:async () => ({payload:{code:'SCREEN_RELAY_CODEC_MISMATCH'}}),
  })});
  client.bootstrap = {localControlToken:'test-token'};
  await assert.rejects(client.requestScreenRelay({action:'receiver'}), {code:'SCREEN_RELAY_CODEC_MISMATCH'});
});

test('one native stats sample feeds directional, three-state diagnostics and keeps the actual stats prefix', async () => {
  const media = new MeshMedia({});
  let calls = 0;
  const base = {kind:'video', frameWidth:1920, frameHeight:1080, framesPerSecond:60, framesDropped:0, bytesSent:100};
  const native = new Map([
    ['code',{mimeType:'VIDEO/h264'}],
    ['send',{...base,id:'send',type:'outbound-rtp',codecId:'code',encoderImplementation:'Native encoder',powerEfficientEncoder:true,powerEfficientDecoder:true}],
    ['recv',{...base,id:'recv',type:'inbound-rtp',codecId:'code',decoderImplementation:'Native decoder',powerEfficientDecoder:false}],
    ['unset',{...base,id:'unset',type:'inbound-rtp',codecId:'code'}],
  ]);
  media.peers.set('member',{pc:{async getStats(){ calls++; return native; }}});
  const rows = await media.getStatsSnapshot({videoOnly:true});
  assert.equal(calls,1);
  assert.deepEqual(rows.map(row => [row.powerEfficientEncoder,row.powerEfficientDecoder]), [[true,undefined],[undefined,false],[undefined,undefined]]);
  const text = formatVideoLinks(rows.map(row => ({...row,bitrate:8_000_000})));
  assert.match(text, /实际 1920×1080 · 60\.0 FPS · 8\.0 Mbps · 丢帧 0 · H264 · 硬件编码/);
  assert.match(text, /H264 · 软件或未加速解码/);
  assert.ok(text.endsWith(' · H264'));
  assert.match(formatMediaDiagnostics({rows}), /解码实现 Native decoder/);
});
