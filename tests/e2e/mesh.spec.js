import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { installSyntheticMedia } from './fixtures/synthetic-media.js';
import { selectedLANIPv4, shutdownOwnedServices, startOwnedService } from './fixtures/services.js';
import { reloadWithUnloadCheck } from './fixtures/unload.js';

const browserPath = process.env.LANSW_BROWSER_PATH;

function auditLocalRequests(context, externalRequests) {
  const checkURL = (target) => {
    let hostname;
    try { hostname = new URL(target).hostname; } catch { return; }
    if (!['localhost', '127.0.0.1', '::1'].includes(hostname)) externalRequests.push(target);
  };
  context.on('request', (request) => checkURL(request.url()));
  context.on('websocket', (socket) => checkURL(socket.url()));
}

async function createScenario({ denyViewerMic = false, captureWidth = 1280, captureHeight = 720, captureFps = 30, separateSender = false, lateViewerCodec = '', startAlone = false, captureTab = false } = {}) {
  if (!process.env.LANSW_EXE) throw new Error('Set LANSW_EXE to the built test executable before running BrowserE2E.');
  if (!browserPath) throw new Error('Set LANSW_BROWSER_PATH to an installed Chromium or Edge executable before running BrowserE2E.');
  const lanIP = selectedLANIPv4();
  const services = [];
  const externalRequests = [];
  let browser, senderBrowser;
  const contexts = [];
  try {
    const signalPorts = new Set();
    while (signalPorts.size < 3) {
      const service = await startOwnedService({ lanIP });
      const signalPort = Number(service.signalPort);
      if (signalPorts.has(signalPort)) { await service.shutdown(); continue; }
      signalPorts.add(signalPort);
      services.push(service);
    }
    const args = ['--mute-audio'];
    if (captureTab) args.push('--auto-select-tab-capture-source-by-title=LAN capture dimensions test');
    if (process.env.LANSW_TEST_DISABLE_MDNS === '1') args.push('--disable-features=WebRtcHideLocalIpsWithMdns');
    browser = await chromium.launch({ headless: true, executablePath: browserPath, args });
    if (separateSender) senderBrowser = await chromium.launch({ headless: true, executablePath: browserPath, args });
    const context = async (denyMicrophone = false, sender = false) => {
      const value = await (sender && senderBrowser ? senderBrowser : browser).newContext();
      contexts.push(value);
      auditLocalRequests(value, externalRequests);
      await value.addInitScript(installSyntheticMedia, { denyMicrophone, captureWidth, captureHeight, captureFps });
      return value;
    };
    const hostContext = await context(false, true);
    const viewer1Context = await context(denyViewerMic);
    const viewer2Context = await context();
    if (lateViewerCodec) await viewer2Context.addInitScript(codecMode => {
      const addTransceiver = RTCPeerConnection.prototype.addTransceiver;
      RTCPeerConnection.prototype.addTransceiver = function (kind, init) {
        const transceiver = addTransceiver.call(this, kind, init);
        if (kind === 'video' && init.direction === 'recvonly') {
          const compatible = RTCRtpReceiver.getCapabilities('video').codecs.filter(codec =>
            codecMode === 'vp8' ? codec.mimeType.toLowerCase() === 'video/vp8' :
              codec.mimeType.toLowerCase() === 'video/h264' && /profile-level-id=42e0/i.test(codec.sdpFmtpLine) && /packetization-mode=1/i.test(codec.sdpFmtpLine));
          if (!compatible.length) throw new Error('Test browser lacks the requested viewer codec: ' + codecMode);
          const setPreferences = transceiver.setCodecPreferences.bind(transceiver);
          transceiver.setCodecPreferences = () => setPreferences(compatible);
          transceiver.setCodecPreferences();
        }
        return transceiver;
      };
    }, lateViewerCodec);
    const host = await hostContext.newPage();
    const viewer1 = await viewer1Context.newPage();
    const viewer2 = await viewer2Context.newPage();
    let sourceTab;
    if (captureTab) {
      sourceTab = await hostContext.newPage();
      await sourceTab.setViewportSize({width:1280, height:720});
      await sourceTab.setContent('<title>LAN capture dimensions test</title><style>@keyframes motion {to{transform:translateX(60vw)}}i{display:block;width:12vw;height:80vh;background:teal;animation:motion 1s infinite alternate linear}</style><i></i>');
    }
    await host.goto(services[0].baseURL);
    if (captureTab) await host.evaluate(() => { delete navigator.mediaDevices.getDisplayMedia; });
    await host.locator('#quick-create-room').click();
    await host.locator('#create-room').click();
    await host.locator('#invite-room').click();
    await host.locator('.invite-card').waitFor({ state: 'visible' });
    const invite = await host.evaluate(() => ({
      hostIPv4: document.querySelector('#host-address').value,
      hostPort: Number(document.querySelector('#host-port').value),
      roomCode: document.querySelector('#room-code').textContent,
    }));
    assert.equal(invite.hostIPv4, lanIP, 'host invite must use the selected private interface');
    assert.ok(invite.hostPort > 0, 'host invite must expose the port bound after room creation');
    await host.locator('#invite-dialog [data-close-dialog]').click();

    async function join(page, service) {
      await page.goto(service.baseURL);
      await page.locator('#quick-manual-join').click();
      await page.locator('#join-manual-fields > summary').click();
      await page.locator('#join-address').fill(invite.hostIPv4);
      await page.locator('#join-port').fill(String(invite.hostPort));
      await page.locator('#join-code').fill(invite.roomCode);
      await page.locator('#join-room').click();
      await page.locator('#toggle-mic').waitFor({ state: 'visible' });
    }
    const joinFirstViewer = () => join(viewer1, services[1]);
    if (!startAlone) await joinFirstViewer();
    const joinSecondViewer = () => join(viewer2, services[2]);
    if (!lateViewerCodec && !startAlone) {
      await joinSecondViewer();
      await Promise.all([host, viewer1, viewer2].map((page) => page.waitForFunction(() => document.querySelectorAll('#members .member-seat:not([data-empty="true"])').length === 3)));
    }
    return {
      browser, senderBrowser, contexts, services, host, sourceTab, viewers: [viewer1, viewer2], joinFirstViewer, joinSecondViewer, invite, externalRequests, auditContext: (value) => auditLocalRequests(value, externalRequests),
      async close() {
        await Promise.allSettled(contexts.map((value) => value.close()));
        await browser.close().catch(() => {});
        await senderBrowser?.close().catch(() => {});
        await shutdownOwnedServices(services);
      },
    };
  } catch (error) {
    await Promise.allSettled(contexts.map((value) => value.close()));
    await browser?.close().catch(() => {});
    await senderBrowser?.close().catch(() => {});
    await shutdownOwnedServices(services);
    throw error;
  }
}

async function withScenario(t, options, action) {
  const scenario = await createScenario(options);
  t.after(() => scenario.close());
  let result;
  try { result = await action(scenario); }
  catch (error) {
    for (const [index,page] of [scenario.host,...scenario.viewers].entries()) if (page.url() !== 'about:blank') t.diagnostic(JSON.stringify({ page:index,...await page.evaluate(() => ({
      error:document.querySelector('#error-message').textContent,
      stage:document.querySelector('#app').dataset.stage,
      pcs:window.__lanScreenTest.pcs.map(pc => ({state:pc.connectionState,signaling:pc.signalingState,send:pc.getSenders().map(sender=>sender.track?.kind??null)})),
      screenSignals:[...window.__lanScreenTest.sent,...window.__lanScreenTest.incoming].filter(message=>message.type.startsWith('screen.')).map(message=>({type:message.type,direction:message.direction})),
      httpErrors:window.__lanScreenTest.network.httpErrors,
    })) }));
    t.diagnostic('Video transport details: '+JSON.stringify(await scenario.host.evaluate(async()=>{
      const details=[];
      for(const pc of window.__lanScreenTest.pcs){
        const sender=pc.getSenders().find(item=>item.track?.kind==='video');
        if(!sender)continue;
        const reports=await pc.getStats();
        const {encodings,degradationPreference}=sender.getParameters();
        const {width,height,frameRate}=sender.track.getSettings();
        details.push({encodings,degradationPreference,capture:{width,height,frameRate},
          feedback:pc.remoteDescription?.sdp.split(/\r?\n/).filter(line=>/^a=(rtcp-fb|extmap):/.test(line)),
          reports:[...reports.values()].filter(report=>['candidate-pair','remote-inbound-rtp','outbound-rtp'].includes(report.type)).map(report=>{
            const fields=['type','kind','state','nominated','availableOutgoingBitrate','currentRoundTripTime','roundTripTime','fractionLost','packetsLost','packetsSent','retransmittedPacketsSent','bytesSent','framesEncoded','frameWidth','frameHeight','targetBitrate','totalEncodeTime','qualityLimitationReason','qualityLimitationDurations'];
            return Object.fromEntries(fields.filter(field=>report[field]!==undefined).map(field=>[field,report[field]]));
          })});
      }
      return details;
    })));
    throw error;
  }
  assert.deepEqual(scenario.externalRequests, [], 'browser contexts must not contact external network services');
  return result;
}

async function enableMic(page) { await page.locator('#toggle-mic').click(); }

async function shareSyntheticScreen(page) {
  // Use the real capture control; the fixture supplies synthetic tracks.
  await page.locator('#open-settings').click();
  await page.locator('#share-mode').selectOption('combined');
  await page.locator('#settings-dialog [data-close-dialog]').click();
  await page.locator('#start-share').click();
  await page.locator('#open-settings').click();
  if (!await page.locator('.settings-section').evaluate(node => node.open)) await page.locator('.settings-section > summary').click();
  await page.locator('#manual-verify-start').click();
  await page.locator('#settings-dialog [data-close-dialog]').click();
}

async function openDiagnostics(page) {
  await page.locator('#open-settings').click();
  if (!await page.locator('.settings-section').evaluate(node=>node.open)) await page.locator('.settings-section > summary').click();
}

async function waitForMesh(pages) {
  await Promise.all(pages.map((page) => page.waitForFunction(() => {
    const state = window.__lanScreenTest;
    const active = state?.pcs.filter(pc => pc.connectionState !== 'closed');
    return active?.length >= 2 && active.every(pc => pc.connectionState === 'connected');
  }, null, { timeout: 25_000 })));
}

async function memberIds(page) {
  return page.locator('#members .member-seat:not([data-empty="true"])').evaluateAll((seats) => seats.map((seat) => seat.dataset.peerId));
}

async function collectActualPCStats(page) {
  return page.evaluate(async () => {
    const result = [];
    for (const [index, pc] of window.__lanScreenTest.pcs.entries()) {
      const reports = await pc.getStats();
      for (const report of reports.values()) {
        if (report.type === 'outbound-rtp' || report.type === 'inbound-rtp') result.push({
          pc: index, state: pc.connectionState, type: report.type, kind: report.kind ?? report.mediaType,
          bytes: report.bytesSent ?? report.bytesReceived ?? 0,
          frames: report.framesEncoded ?? report.framesDecoded ?? report.framesSent ?? report.framesReceived ?? 0,
          width: report.frameWidth, height: report.frameHeight, fps: report.framesPerSecond,
          timestamp:report.timestamp,
          limit:report.qualityLimitationReason,
        });
      }
    }
    return result;
  });
}

async function waitForActualPCStats(page, predicate, message) {
  const deadline=Date.now()+10000;
  let rows=[];
  while(Date.now()<deadline){
    rows=await collectActualPCStats(page);
    if(predicate(rows))return rows;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.fail(message+': '+JSON.stringify(rows));
}

async function activeVideoCodec(page, codec, direction, requiredProfile = '') {
  const readCodec = () => page.evaluate(async ({ codec, direction, requiredProfile }) => {
    for (const pc of window.__lanScreenTest.pcs) {
      if (pc.connectionState !== 'connected') continue;
      const reports = await pc.getStats();
      for (const report of reports.values()) {
        if (report.type !== direction || report.kind !== 'video' || !(report.framesDecoded || report.framesEncoded)) continue;
        const active = reports.get(report.codecId);
        const profile = active?.sdpFmtpLine?.match(/profile-level-id=([0-9a-f]{6})/i)?.[1]?.toLowerCase() ?? '';
        if (active?.mimeType?.toLowerCase() === `video/${codec.toLowerCase()}` && profile.startsWith(requiredProfile)) return {
          mime:active.mimeType, profile, implementation: report.encoderImplementation ?? report.decoderImplementation ?? null,
          efficient: report.powerEfficientEncoder ?? report.powerEfficientDecoder ?? null,
          width:report.frameWidth, height:report.frameHeight,
        };
      }
    }
    return false;
  }, { codec, direction, requiredProfile });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const result = await readCodec();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  assert.fail(`No active ${direction} ${codec} video was observed`);
}

test('saved encoding preference starts in VP8 and switches all live viewers using the original capture', async t => withScenario(t, {}, async ({host, viewers}) => {
  const mode = host.getByRole('combobox', { name:'视频编码模式（排障用）', exact:true });
  const reminder = host.locator('[aria-labelledby="sharing-settings-title"] #vp8ModeReminder');
  const restore = reminder.getByRole('button', { name:'恢复自动编码', exact:true });
  await openDiagnostics(host);
  assert.equal(await mode.inputValue(), 'auto');
  assert.equal(await reminder.isVisible(), false);
  const saved = host.waitForResponse(response => response.url().endsWith('/api/v1/preferences') && response.request().method() !== 'GET');
  await mode.selectOption('vp8');
  assert.equal((await saved).status(), 200);
  await reloadWithUnloadCheck(host, true);
  await host.locator('body[data-stage="voice"]').waitFor();
  await openDiagnostics(host);
  assert.equal(await mode.inputValue(), 'vp8');
  await restore.waitFor();
  await host.locator('#settings-dialog [data-close-dialog]').click();
  await shareSyntheticScreen(host);
  async function verifyStream(codec, pages) {
    await Promise.all([
      activeVideoCodec(host, codec, 'outbound-rtp'),
      ...pages.map(page => activeVideoCodec(page, codec, 'inbound-rtp')),
    ]);
    await Promise.all(pages.map(async page => {
      const player = page.locator('#remote-screen');
      const first = await player.evaluate(video => video.getVideoPlaybackQuality().totalVideoFrames);
      await page.waitForFunction(frames => {
        const video = document.querySelector('#remote-screen');
        return !video.paused && video.videoWidth > 0 && video.getVideoPlaybackQuality().totalVideoFrames > frames;
      }, first);
      // Both generations can be connected during handover. Check the tracks
      // actually attached to the room's player and shared-audio element.
      const playing = await page.waitForFunction(async codec => {
        const video = document.querySelector('#remote-screen').srcObject?.getVideoTracks()[0];
        const audio = document.querySelector('audio[data-track-role="systemAudio"]')?.srcObject?.getAudioTracks()[0];
        for (const [index, pc] of window.__lanScreenTest.pcs.entries()) {
          if (pc.connectionState !== 'connected') continue;
          const receivers = pc.getReceivers();
          if (![video,audio].every(track => track && receivers.some(receiver => receiver.track === track))) continue;
          const reports = await pc.getStats();
          if ([...reports.values()].some(row => row.type === 'inbound-rtp' && row.framesDecoded > 0 &&
            reports.get(row.codecId)?.mimeType?.toLowerCase() === 'video/' + codec.toLowerCase())) return {index};
        }
        return false;
      }, codec);
      const {index} = await playing.jsonValue();
      const isAudio = row => row.pc === index && row.type === 'inbound-rtp' && row.kind === 'audio' && row.state === 'connected';
      const rows = await waitForActualPCStats(page, rows => rows.some(row => isAudio(row) && row.bytes > 0), 'system audio received alongside screen video');
      const audio = rows.find(isAudio);
      await waitForActualPCStats(page, rows => rows.some(row => row.pc === index && row.type === 'inbound-rtp' &&
        row.kind === 'audio' && row.bytes > audio.bytes && row.state === 'connected'), 'system audio continues on the live video connection');
    }));
    await host.waitForFunction(() => {
      const {captures, pcs} = window.__lanScreenTest;
      const tracks = captures.find(capture => capture.type === 'display').tracks;
      return pcs.some(pc => pc.connectionState === 'connected' && tracks.every(track =>
        track.readyState === 'live' && pc.getSenders().some(sender => sender.track === track)));
    });
    assert.equal(await host.evaluate(() => window.__lanScreenTest.captures.filter(capture => capture.type === 'display-request').length), 1);
  }
  async function verifyCopiedPreference(label) {
    await host.evaluate(() => {
      window.__encodingReport = '';
      Object.defineProperty(navigator, 'clipboard', { configurable:true, value:{
        writeText:async text => { window.__encodingReport = text; },
      } });
    });
    await host.locator('#copy-media-diagnostics').click();
    await host.waitForFunction(text => window.__encodingReport.split('\n').some(line => line === '本机编码偏好：' + text), label);
  }
  await verifyStream('VP8', viewers);
  await openDiagnostics(host);
  await verifyCopiedPreference('兼容模式（仅 VP8）');
  await Promise.all(viewers.map(page => page.evaluate(() => {
    window.__codecNotices = [];
    const toast = document.querySelector('#watch-toast');
    new MutationObserver(() => { if (toast.textContent) window.__codecNotices.push(toast.textContent); })
      .observe(toast, {subtree:true, childList:true, characterData:true});
  })));
  await restore.click();
  assert.equal(await mode.isDisabled(), true);
  assert.equal(await restore.isDisabled(), true);
  await verifyStream('H264', viewers);
  await reminder.waitFor({ state:'hidden' });
  assert.equal(await mode.inputValue(), 'auto');
  await verifyCopiedPreference('自动（优先硬件 H.264）');
  await mode.selectOption('vp8');
  await verifyStream('VP8', viewers);
  for (const page of viewers) {
    const notices = await page.evaluate(() => window.__codecNotices.filter(text => /编码|VP8|H\.264/.test(text)));
    for (const text of notices) {
      assert.match(text, /分享者/);
      assert.doesNotMatch(text, /不兼容|无法使用|已离开房间/);
    }
  }
  await restore.waitFor();
  await viewers[1].locator('#leave-room').click();
  await host.waitForFunction(() => document.querySelectorAll('#members .member-seat:not([data-empty="true"])').length === 2);
  await verifyStream('VP8', [viewers[0]]);
  await restore.click();
  await verifyStream('H264', [viewers[0]]);
}));

test('a late Constrained Baseline-only viewer decodes video and remaining members recover the original profile', async t => withScenario(t, {lateViewerCodec:'baseline',captureWidth:1920,captureHeight:1080}, async ({host, viewers, joinSecondViewer}) => {
  const [viewer, limited] = viewers;
  await shareSyntheticScreen(host);
  const initial = await activeVideoCodec(host, 'H264', 'outbound-rtp');
  assert.match(initial.profile, /^[0-9a-f]{6}$/);
  await activeVideoCodec(viewer, 'H264', 'inbound-rtp', initial.profile.slice(0, 4));
  await joinSecondViewer();
  const receivers = await Promise.all(viewers.map(page => activeVideoCodec(page, 'H264', 'inbound-rtp', '42e0')));
  if (!initial.profile.startsWith('42e0') && receivers[1].profile === '42e01f') {
    assert.ok(receivers.every(result => result.width <= 1280 && result.height <= 720));
    const encoding = await host.evaluate(() => {
      const sender = window.__lanScreenTest.pcs.filter(pc => pc.connectionState === 'connected')
        .flatMap(pc => pc.getSenders()).find(sender => sender.track?.kind === 'video');
      return sender.getParameters().encodings[0];
    });
    assert.ok(encoding.maxFramerate <= 30 && encoding.maxBitrate <= 14_000_000);
  }
  await limited.waitForFunction(() => document.querySelector('#remote-screen').videoWidth > 0);
  await limited.locator('#leave-room').click();
  const restored = await activeVideoCodec(viewer, 'H264', 'inbound-rtp', initial.profile.slice(0, 4));
  assert.equal(await host.evaluate(() => window.__lanScreenTest.captures.filter(item => item.type === 'display-request').length), 1);
  t.diagnostic('H264 profile IDs ' + JSON.stringify({initial:initial.profile, viewers:receivers.map(item => item.profile), restored:restored.profile}));
}));

test('H264 forwarding falls back for a named VP8-only viewer and restores on departure without interrupting voice', async t => withScenario(t, { lateViewerCodec:'vp8' }, async ({host, viewers, joinSecondViewer}) => {
  const [viewer, incompatible] = viewers;
  await Promise.all([enableMic(host), enableMic(viewer)]);
  const before = await waitForActualPCStats(viewer, rows => rows.some(row => row.type === 'inbound-rtp' && row.kind === 'audio' && row.bytes > 0), 'initial microphone audio');
  const voice = before.find(row => row.type === 'inbound-rtp' && row.kind === 'audio' && row.bytes > 0);
  await shareSyntheticScreen(host);
  const initial = await Promise.all([
    activeVideoCodec(host,'H264','outbound-rtp'), activeVideoCodec(viewer,'H264','inbound-rtp'),
    viewer.waitForFunction(() => document.querySelector('#remote-screen').videoWidth > 0),
  ]);
  t.diagnostic('H264: ' + JSON.stringify(initial.slice(0,2)));
  await joinSecondViewer();
  const notice = await host.locator('#watch-toast').filter({hasText:'已自动切回兼容模式（VP8）'}).textContent();
  assert.match(notice, /因「[^」]+」当前浏览器无法使用 H\.264/);
  const member = await incompatible.locator('#members [data-self="true"] strong').textContent().then(name => name.replace(/ · 本机$/, ''));
  assert.ok(member && notice.includes(`「${member}」`), 'the notice names the incompatible member');
  await Promise.all(viewers.map(page => page.locator('#watch-toast').filter({hasText:notice}).waitFor()));
  const fallback = await Promise.all([
    activeVideoCodec(host,'VP8','outbound-rtp'), ...viewers.map(page => activeVideoCodec(page,'VP8','inbound-rtp')),
    ...viewers.map(page => page.waitForFunction(() => document.querySelector('#remote-screen').videoWidth > 0)),
  ]);
  t.diagnostic('VP8: ' + JSON.stringify(fallback.slice(0,3)));
  await waitForActualPCStats(viewer, rows => rows.some(row => row.pc === voice.pc && row.type === 'inbound-rtp' && row.kind === 'audio' && row.state === 'connected' && row.bytes > voice.bytes), 'the original microphone link stays connected across fallback');
  await openDiagnostics(host);
  await host.locator('#videoEncodingMode').selectOption('vp8');
  await host.locator('#restoreAutoEncoding').click();
  const autoFallback = host.locator('#settings-toast').filter({hasText:/自动.*VP8/});
  await autoFallback.waitFor();
  assert.equal(await host.locator('#videoEncodingMode').inputValue(), 'auto');
  assert.equal(await host.locator('#vp8ModeReminder').isVisible(), false);
  await Promise.all([activeVideoCodec(host,'VP8','outbound-rtp'), ...viewers.map(page => activeVideoCodec(page,'VP8','inbound-rtp'))]);
  await host.locator('#settings-dialog [data-close-dialog]').click();
  await incompatible.locator('#leave-room').click();
  const restored = `「${member}」已离开房间，已自动切回 H.264 优先模式。`;
  await Promise.all([host, viewer].map(page => page.locator('#watch-toast').filter({hasText:restored}).waitFor()));
  t.diagnostic('Restored: ' + JSON.stringify(await Promise.all([activeVideoCodec(host,'H264','outbound-rtp'), activeVideoCodec(viewer,'H264','inbound-rtp')])));
  assert.equal(await host.evaluate(() => window.__lanScreenTest.captures.filter(item => item.type === 'display-request').length), 1);
}));

async function assertTrackRoleMapping(page, role) {
  const data = await page.evaluate(async () => {
    const messages = window.__lanScreenTest.incoming;
    const own = messages.find((message) => message.type === 'room.created' || message.type === 'room.joined');
    const memberIds = [...document.querySelectorAll('#members .member-seat:not([data-empty="true"])')].map((element) => element.dataset.peerId);
    const hostPeerId = messages.find((message) => message.type === 'room.joined')?.payload?.members?.find((member) => member.role === 'host')?.peerId ?? own?.peerId;
    const sources = new Map();
    for (const message of messages.filter((item) => item.type === 'rtc.description' && item.payload?.fromPeerId)) {
      const roles = sources.get(message.payload.fromPeerId) ?? new Set();
      for (const track of message.payload.tracks ?? []) roles.add(track.role);
      sources.set(message.payload.fromPeerId, roles);
    }
    let inboundVideoBytes=0;
    for(const pc of window.__lanScreenTest.pcs)for(const report of (await pc.getStats()).values())if(report.type==='inbound-rtp'&&(report.kind??report.mediaType)==='video')inboundVideoBytes+=report.bytesReceived??0;
    return {
      ownPeerId: own?.peerId,
      hostPeerId,
      memberIds,
      receivedKinds: window.__lanScreenTest.received.map((track) => track.kind),
      sources: [...sources].map(([peerId, roles]) => ({ peerId, roles: [...roles] })),
      inboundVideoBytes,
    };
  });
  const remoteSources = data.sources.filter((source) => source.peerId !== data.ownPeerId);
  assert.ok(data.ownPeerId && data.memberIds.includes(data.ownPeerId), 'the local identity must match an authenticated room member');
  assert.ok(remoteSources.length >= 1, 'incoming track sidecars must be attributed to remote peers');
  assert.ok(remoteSources.every((source) => data.memberIds.includes(source.peerId)), 'server-derived fromPeerId values must match authenticated room members');
  assert.ok(data.receivedKinds.includes('audio'), 'native received audio tracks must reach the browser');
  if (role === 'host') {
    assert.equal(data.inboundVideoBytes, 0, 'inactive reserved video slots must not transmit a second screen to the active presenter');
    assert.equal(remoteSources.length, 2, 'host receives tracks from both authenticated viewers');
    for (const source of remoteSources) assert.ok(source.roles.includes('microphone'), `viewer ${source.peerId} exposes the microphone MID mapping`);
  } else {
    assert.ok(data.receivedKinds.includes('video'), 'a native received video track must reach each viewer');
    const host = remoteSources.find((source) => source.peerId === data.hostPeerId);
    assert.ok(host, 'the authenticated host is the source of screen tracks');
    for (const sourceRole of ['screenVideo', 'systemAudio', 'microphone']) assert.ok(host.roles.includes(sourceRole), `host mid sidecar must map ${sourceRole}`);
    const otherViewers = remoteSources.filter((source) => source.peerId !== data.hostPeerId);
    for (const source of otherViewers) assert.deepEqual(new Set(source.roles), new Set(['screenVideo','systemAudio','microphone']), 'each member reserves slots to allow later presentation handoff');
  }
}

test('hostPlusTwoViewersExchangeSyntheticTracks', async (t) => withScenario(t, {}, async ({ host, viewers }) => {
  await Promise.all([host, ...viewers].map(enableMic));
  await shareSyntheticScreen(host);
  await waitForMesh([host, ...viewers]);
  await assertTrackRoleMapping(host, 'host');
  await Promise.all(viewers.map((page) => assertTrackRoleMapping(page, 'viewer')));
  const ids = await memberIds(host);
  assert.equal(new Set(ids).size, 3, 'the room must contain three distinct authenticated peers');
  for (const page of [host, ...viewers]) {
    const stats = await waitForActualPCStats(page,rows=>rows.some(item=>item.kind==='video'&&item.bytes>0&&item.frames>0)&&rows.some(item=>item.kind==='audio'&&item.bytes>0),'native media stats must report video frames and audio bytes');
    assert.ok(stats.some((item) => item.kind === 'video' && item.bytes > 0 && item.frames > 0), 'native RTCPeerConnection video stats must show sent/received frames and bytes');
    assert.ok(stats.some((item) => item.kind === 'audio' && item.bytes > 0), 'native RTCPeerConnection audio stats must show real transport bytes');
  }
  const descriptions = await host.evaluate(() => window.__lanScreenTest.sent.filter((message) => message.type === 'rtc.description'));
  const pairTargets = new Set(descriptions.map((message) => message.payload?.toPeerId).filter(Boolean));
  assert.equal(pairTargets.size, 2, 'host must negotiate independently with each viewer');
  assert.ok(descriptions.some((message) => message.payload?.tracks?.some((track) => track.role === 'screenVideo')));
  assert.ok(descriptions.some((message) => message.payload?.tracks?.some((track) => track.role === 'systemAudio')));
  assert.ok(descriptions.some((message) => message.payload?.tracks?.some((track) => track.role === 'microphone')));
  const pairs = new Set();
  for (const page of [host, ...viewers]) {
    const pagePairs = await page.evaluate(() => {
      const connected = [...window.__lanScreenTest.incoming, ...window.__lanScreenTest.sent];
      const ownMessage = connected.findLast((message) => message.type === 'room.created' || message.type === 'room.joined');
      const ownPeerId = ownMessage?.peerId;
      return connected.filter((message) => message.type === 'rtc.description').map((message) => {
        const otherPeerId = message.payload?.toPeerId ?? message.payload?.fromPeerId;
        return [ownPeerId, otherPeerId].filter(Boolean).sort().join(':');
      });
    });
    for (const pair of pagePairs) pairs.add(pair);
  }
  assert.equal(pairs.size, 3, 'the native peer connections must cover host-viewer pairs and the viewer-viewer pair');
}));

test('thirdViewerIsRejected', async (t) => withScenario(t, {}, async ({ browser, contexts, services, invite, viewers, auditContext }) => {
  const extraService = await startOwnedService({ lanIP: invite.hostIPv4 });
  services.push(extraService);
  const context = await browser.newContext();
  contexts.push(context);
  auditContext(context);
  await context.addInitScript(installSyntheticMedia, {});
  const third = await context.newPage();
  await third.goto(extraService.baseURL);
  await third.locator('#quick-manual-join').click();
  await third.locator('#join-invite').fill(`${invite.hostIPv4}:${invite.hostPort}  房间码 ${invite.roomCode}`);
  await third.locator('#join-room').click();
  await third.locator('#error-message').waitFor({ state: 'visible' });
  assert.match(await third.locator('#error-message').textContent(), /房间已满/);
  assert.equal(await third.locator('#toggle-mic').isVisible(), false, 'rejected viewer must not enter media UI');
  const requestId = `viewer-host-control-${crypto.randomUUID()}`;
  await viewers[0].evaluate((id) => {
    const socket = window.__lanScreenTest.sockets.at(-1);
    socket.send(JSON.stringify({ v: 1, type: 'host.endRoom', requestId: id, roomId: 'forged-room', payload: {} }));
  }, requestId);
  await viewers[0].waitForFunction((id) => window.__lanScreenTest.incoming.some((message) => message.type === 'error' && message.requestId === id), requestId);
  const denied = await viewers[0].evaluate((id) => window.__lanScreenTest.incoming.find((message) => message.type === 'error' && message.requestId === id),requestId);
  assert.equal(denied.payload.code, 'HOST_ONLY', 'a joined viewer cannot forge a host room-ending command');
}));

test('viewerCanJoinWithMicDenied', async (t) => withScenario(t, { denyViewerMic: true }, async ({ host, viewers }) => {
  await shareSyntheticScreen(host);
  await enableMic(viewers[1]);
  await viewers[0].locator('#toggle-mic').click();
  await viewers[0].locator('#error-message').waitFor({ state: 'visible' });
  assert.match(await viewers[0].locator('#error-message').textContent(), /麦克风权限未开启/);
  await waitForMesh([host, ...viewers]);
  await viewers[0].waitForFunction(() => window.__lanScreenTest.received.some((track) => track.kind === 'video'));
  await viewers[0].waitForFunction(() => window.__lanScreenTest.received.some((track) => track.kind === 'audio'));
  await assertTrackRoleMapping(viewers[0], 'viewer');
  const capture = await viewers[0].evaluate(() => window.__lanScreenTest.captures.find((item) => item.type === 'microphone-request'));
  assert.equal(capture.denied, true, 'microphone denial must come from the synthetic permission fixture');
  assert.equal(await viewers[0].locator('#toggle-mic').isVisible(), true);
  await viewers[0].waitForFunction(() => document.querySelector('#remote-screen').videoWidth > 0 &&
    [...document.querySelectorAll('audio[data-track-role="microphone"]')].some(audio =>
      audio.srcObject?.getAudioTracks().some(track => !track.muted)));
}));

test('screenStopPreservesVoice', async (t) => withScenario(t, {}, async ({ host, viewers }) => {
  await Promise.all([host, ...viewers].map(enableMic));
  await shareSyntheticScreen(host);
  await waitForMesh([host, ...viewers]);
  await host.locator('#stop-share').click();
  await host.waitForFunction(() => {
    const voice = window.__lanScreenTest.pcs.filter(pc => pc.getTransceivers().some(tx => tx.__trackRole === 'microphone'));
    return voice.length === 2 && voice.every(pc => pc.connectionState === 'connected');
  });
  await new Promise((resolve) => setTimeout(resolve, 2100));
  const senders = await host.evaluate(() => window.__lanScreenTest.pcs.flatMap((pc) => pc.getSenders().map((sender) => ({ kind: sender.track?.kind ?? null }))));
  assert.ok(senders.some((sender) => sender.kind === 'audio'), 'voice sender remains attached after screen stop');
  const stats = await Promise.all([host, ...viewers].map(collectActualPCStats));
  assert.ok(stats.flat().some((item) => item.kind === 'audio' && item.bytes > 0), 'voice continues carrying native RTP bytes after screen stop');
  await openDiagnostics(host);
  assert.equal(await host.locator('#actual-stats').isVisible(), true);
}));

test('viewerViewerVoiceConnects', async (t) => withScenario(t, {}, async ({ host, viewers }) => {
  await Promise.all([host, ...viewers].map(enableMic));
  await waitForMesh([host, ...viewers]);
  const [first, second] = await Promise.all(viewers.map((page) => memberIds(page)));
  assert.equal(new Set(first).size, 3);
  assert.equal(new Set(second).size, 3);
  for (const page of viewers) {
    const descriptions = await page.evaluate(() => window.__lanScreenTest.sent.filter((message) => message.type === 'rtc.description'));
    const otherViewer = await page.locator('#members .member-seat[data-role="viewer"]:not([data-self="true"])').getAttribute('data-peer-id');
    const viewerPair = descriptions.find((message) => message.payload?.toPeerId === otherViewer);
    assert.ok(viewerPair, 'each viewer negotiates an independent connection');
    assert.deepEqual(new Set(viewerPair.payload.tracks.map((track) => track.role)), new Set(['screenVideo','systemAudio','microphone']), 'all members reserve media slots so any member can later share');
    await page.waitForFunction(() => window.__lanScreenTest.received.some((track) => track.kind === 'audio'));
  }
  let viewerStats=[], ready=false;
  const deadline=Date.now()+10000;
  while(Date.now()<deadline){
    viewerStats=await Promise.all(viewers.map(collectActualPCStats));
    ready=viewerStats.every(rows=>[0,1].every(pc=>['outbound-rtp','inbound-rtp'].every(type=>rows.some(row=>row.pc===pc&&row.type===type&&row.kind==='audio'&&row.bytes>0))));
    if(ready)break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  const diagnosis = await Promise.all(viewers.map(page=>page.evaluate(()=>({sources:window.__lanScreenTest.sources.map(s=>({label:s.label,context:s.audio.state,track:s.track.readyState})),senders:window.__lanScreenTest.pcs.map(pc=>pc.getSenders().map(s=>({kind:s.track?.kind,state:s.track?.readyState}))),error:document.querySelector('#error-message').textContent}))));
  assert.ok(ready, 'every viewer connection must send and receive native audio RTP bytes: '+JSON.stringify({viewerStats,diagnosis}));
}));

test('localSocketLossAutomaticallyResumesSameSeatAndRetainsMicrophone', async (t) => withScenario(t, {}, async ({ host, viewers, services }) => {
  const viewer = viewers[0];
  const original = await viewer.evaluate(() => {
    const joined = [...window.__lanScreenTest.incoming, ...window.__lanScreenTest.sent].findLast((message) => message.type === 'room.joined');
    return { roomId: joined.roomId, peerId: joined.peerId, resumeToken: joined.payload.resumeToken };
  });
  assert.ok(original.peerId && original.resumeToken, 'initial UI join receives an authenticated identity');
  await enableMic(viewer);
  const microphoneRequests=await viewer.evaluate(()=>window.__lanScreenTest.captures.filter(item=>item.type==='microphone-request').length);
  await viewer.evaluate(() => window.__lanScreenTest.sockets.findLast(socket=>new URL(socket.url).pathname==='/ws/v1'&&socket.readyState===WebSocket.OPEN).close());
  await viewer.waitForFunction(()=>window.__lanScreenTest.incoming.filter(message=>message.type==='room.joined').length>=2);
  await waitForMesh([host, ...viewers]);
  const rejoined=await viewer.evaluate(()=>window.__lanScreenTest.incoming.findLast(message=>message.type==='room.joined'));
  assert.equal(rejoined.roomId,original.roomId);assert.equal(rejoined.peerId,original.peerId,'automatic resume retains the original identity');
  assert.notEqual(rejoined.payload.resumeToken,original.resumeToken,'resume credentials rotate');
  assert.equal(await viewer.locator('#toggle-mic').getAttribute('aria-pressed'),'true','a live page retains its granted microphone');
  assert.equal(await viewer.evaluate(()=>window.__lanScreenTest.captures.filter(item=>item.type==='microphone-request').length),microphoneRequests);
  const hostIds = await memberIds(host);
  assert.ok(hostIds.includes(rejoined.peerId), 'fresh viewer rejoins the same room');
  assert.equal(services.length, 3);
}));

test('viewerAndHostRefreshRestoreRoomAndMicrophoneWithoutRecapturingScreen', async (t) => withScenario(t, {}, async ({ host, viewers, invite }) => {
  const [viewer,other]=viewers;
  const originalHost=await host.evaluate(()=>window.__lanScreenTest.incoming.find(message=>message.type==='room.created'));
  const originalViewer=await viewer.evaluate(()=>window.__lanScreenTest.incoming.find(message=>message.type==='room.joined'));
  await enableMic(host);await enableMic(viewer);await shareSyntheticScreen(host);
  await viewer.waitForFunction(()=>document.querySelector('#remote-screen').videoWidth>0);
  const hostVolume=viewer.getByRole('slider',{name:'房主 · 语音音量',exact:true});
  const hostMute=viewer.getByRole('button',{name:/^(取消静音|静音)房主 · 语音$/});
  const systemVolume=viewer.getByRole('slider',{name:'房主 · 共享声音音量',exact:true});
  const assertAudio=async (role,slider,muteButton,volume,muted)=>{
    assert.equal(await slider.inputValue(),String(volume));
    if (muteButton) assert.equal(await muteButton.getAttribute('aria-pressed'),String(muted));
    await viewer.waitForFunction(({role,volume,muted})=>{
      const hostId=document.querySelector('#members [data-role="host"]')?.dataset.peerId;
      const audio=[...document.querySelectorAll(`audio[data-track-role="${role}"]`)]
        .find(element=>element.dataset.sourcePeerId===hostId);
      return audio?.volume===volume && audio.muted===muted;
    },{role,volume,muted});
  };
  const openSound=async()=>{
    await viewer.locator('#watch-sound').click();
    await hostVolume.waitFor();
    await systemVolume.waitFor();
  };
  const closeSound=()=>viewer.locator('#sound-dialog [data-close-dialog]').click();
  await openSound();
  await assertAudio('microphone',hostVolume,hostMute,1,false);
  await assertAudio('systemAudio',systemVolume,null,0.3,false);
  assert.equal(await viewer.locator('#sound-dialog .audio-source[data-role="systemAudio"] output').textContent(),'30%');
  const systemMute=viewer.getByRole('button',{name:/^(取消静音|静音)房主 · 共享声音$/});
  await systemMute.click();
  await assertAudio('systemAudio',systemVolume,systemMute,0.3,true);
  await systemMute.click();
  await assertAudio('systemAudio',systemVolume,systemMute,0.3,false);
  await hostVolume.fill('0.4');
  await hostMute.click();
  await systemVolume.fill('0.65');
  await assertAudio('microphone',hostVolume,hostMute,0.4,true);
  await assertAudio('systemAudio',systemVolume,null,0.65,false);
  await closeSound();
  await viewer.locator('#voice-only').click();
  await viewer.locator('#room-text').click();
  await viewer.locator('#text-panel').waitFor();
  await reloadWithUnloadCheck(viewer,true);
  await viewer.locator('#watch-toast [role="status"]').filter({hasText:'已恢复麦克风'}).waitFor();
  await viewer.locator('#text-panel').waitFor();
  assert.equal(await viewer.locator('#voice-only').getAttribute('aria-pressed'),'true');
  await viewer.locator('#close-text').click();
  await viewer.locator('#voice-only').click();
  await viewer.locator('body[data-stage="watch"]').waitFor();
  await openSound();
  await assertAudio('microphone',hostVolume,hostMute,0.4,true);
  await assertAudio('systemAudio',systemVolume,null,0.65,false);
  await closeSound();
  const restored=await viewer.evaluate(()=>window.__lanScreenTest.incoming.findLast(message=>message.type==='room.joined'));
  assert.equal(restored.roomId,originalViewer.roomId);assert.equal(restored.peerId,originalViewer.peerId);
  assert.equal(await viewer.locator('#toggle-mic').getAttribute('aria-pressed'),'true');
  assert.equal(await viewer.evaluate(()=>window.__lanScreenTest.captures.filter(item=>item.type==='microphone-request').length),1);
  assert.equal(await viewer.evaluate(()=>window.__lanScreenTest.captures.filter(item=>item.type==='display-request').length),0);
  await openSound();
  await systemVolume.fill('0');
  await closeSound();
  await reloadWithUnloadCheck(viewer,true);
  await viewer.locator('body[data-stage="watch"]').waitFor();
  await openSound();
  await assertAudio('systemAudio',systemVolume,systemMute,0,false);
  await closeSound();
  await viewer.waitForFunction(()=>document.querySelector('#remote-screen').videoWidth>0);
  await host.locator('#stop-share').click();await shareSyntheticScreen(other);
  await host.waitForFunction(()=>document.querySelector('#remote-screen').videoWidth>0);
  await reloadWithUnloadCheck(host, true);await host.locator('body[data-stage="watch"]').waitFor();
  const resumedHost=await host.evaluate(()=>window.__lanScreenTest.incoming.find(message=>message.type==='room.state'&&message.payload.resumed));
  assert.equal(resumedHost.roomId,originalHost.roomId);assert.equal(resumedHost.peerId,originalHost.peerId);assert.equal(resumedHost.payload.roomCode,invite.roomCode);
  await host.locator('#watch-toast [role="status"]').filter({hasText:'已恢复麦克风'}).waitFor();
  assert.equal(await host.evaluate(()=>window.__lanScreenTest.captures.filter(item=>item.type==='display-request').length),0);
  await host.waitForFunction(()=>document.querySelector('#remote-screen').videoWidth>0);
  for(const page of [host,...viewers])assert.equal((await memberIds(page)).length,3,'refresh does not remove or duplicate a seat');
  await other.locator('#stop-share').click();await shareSyntheticScreen(host);
  const captures=await host.evaluate(()=>window.__lanScreenTest.captures.length);
  await host.evaluate(()=>window.__lanScreenTest.sockets.findLast(socket=>new URL(socket.url).pathname==='/ws/v1'&&socket.readyState===WebSocket.OPEN).close());
  await host.waitForFunction(()=>window.__lanScreenTest.incoming.filter(message=>message.type==='room.state'&&message.payload.resumed).length>=2);
  await host.locator('#connection-status').filter({hasText:'正在共享屏幕'}).waitFor();
  assert.equal(await host.evaluate(()=>window.__lanScreenTest.captures.length),captures,'a transport interruption retains all active capture');
  assert.equal(await host.locator('#toggle-mic').getAttribute('aria-pressed'),'true');
  assert.equal(await host.locator('#stop-share').isEnabled(),true);
  await viewer.waitForFunction(()=>document.querySelector('#remote-screen').videoWidth>0);
  await reloadWithUnloadCheck(host, true);await host.locator('body[data-stage="voice"]').waitFor();
  await viewer.locator('body[data-stage="voice"]').waitFor();
  const notice=host.locator('#restore-share-note');
  await notice.waitFor();
  assert.match(await notice.textContent(),/之前的共享已停止/);
  const startShare=host.getByRole('button',{name:'选择内容并开始共享',exact:true});
  await startShare.waitFor();
  assert.equal(await startShare.isEnabled(),true);
  const presenterRestored=await host.evaluate(()=>window.__lanScreenTest.incoming.find(message=>message.type==='room.state'&&message.payload.resumed));
  assert.equal(presenterRestored.roomId,originalHost.roomId);assert.equal(presenterRestored.peerId,originalHost.peerId);
  await host.locator('#watch-toast [role="status"]').filter({hasText:'已恢复麦克风'}).waitFor();
  assert.equal(await host.evaluate(()=>window.__lanScreenTest.captures.filter(item=>item.type==='display-request').length),0,
    'refreshing a presenter releases its vanished screen capture without ending the room');
  assert.equal((await memberIds(host)).length,3);
  await viewer.locator('#leave-room').click();
  await viewer.locator('body[data-stage="entry"]').waitFor();
  assert.equal(await viewer.evaluate(()=>sessionStorage.getItem('lan-screen-sharing.room-ui')),null);
  await host.locator('#end-room').click();await host.locator('#confirm-accept').click();
  for(const page of [host,...viewers]) { await page.locator('body[data-stage="entry"]').waitFor();await reloadWithUnloadCheck(page,false);await page.locator('#quick-create-room').waitFor();assert.equal(await page.evaluate(()=>sessionStorage.getItem('lan-screen-sharing.room')),null,'explicit end clears refresh recovery'); }
  await host.locator('#quick-create-room').click();
  await host.locator('#create-room').click();
  await host.locator('#invite-room').click();
  const newInvite=await host.locator('#invite-text').inputValue();
  await host.locator('#invite-dialog [data-close-dialog]').click();
  await viewer.locator('#quick-manual-join').click();
  await viewer.locator('#join-invite').fill(newInvite);
  await viewer.locator('#join-room').click();
  await viewer.locator('body[data-stage="voice"]').waitFor();
  const joined=await viewer.evaluate(()=>window.__lanScreenTest.incoming.findLast(message=>message.type==='room.joined'));
  assert.notEqual(joined.roomId,originalViewer.roomId);
  assert.equal(await viewer.locator('#toggle-mic').getAttribute('aria-pressed'),'false');
  assert.equal(await viewer.locator('#text-panel').isVisible(),false);
  assert.equal(await viewer.evaluate(()=>window.__lanScreenTest.captures.length),0);
  await enableMic(host);await shareSyntheticScreen(host);
  await viewer.locator('body[data-stage="watch"]').waitFor();
  assert.equal(await viewer.locator('#voice-only').getAttribute('aria-pressed'),'false');
  await openSound();
  await assertAudio('microphone',hostVolume,hostMute,1,false);
  await assertAudio('systemAudio',systemVolume,null,0.3,false);
  await closeSound();
}));

test('briefLocalServiceFailureRetriesWithoutLeavingOrRecapturing', async (t) => withScenario(t, {}, async ({ host, viewers }) => {
  const viewer=viewers[0];await enableMic(viewer);
  const original=await viewer.evaluate(()=>window.__lanScreenTest.incoming.find(message=>message.type==='room.joined'));
  let failures=0;
  await viewer.route('**/api/v1/bootstrap',route=>++failures<=2 ? route.fulfill({status:503,body:'temporary test outage'}) : route.continue());
  await viewer.evaluate(()=>{window.__recoveryStages=[];window.__recoveryObserver=new MutationObserver(()=>window.__recoveryStages.push(document.querySelector('#app').dataset.stage));window.__recoveryObserver.observe(document.querySelector('#app'),{attributes:true,attributeFilter:['data-stage']});window.__lanScreenTest.sockets.findLast(socket=>new URL(socket.url).pathname==='/ws/v1'&&socket.readyState===WebSocket.OPEN).close();});
  await viewer.waitForFunction(()=>window.__lanScreenTest.incoming.filter(message=>message.type==='room.joined').length>=2);
  await viewer.locator('#connection-status').filter({hasText:'媒体已连接'}).waitFor();
  const restored=await viewer.evaluate(()=>window.__lanScreenTest.incoming.findLast(message=>message.type==='room.joined'));
  assert.equal(restored.peerId,original.peerId);assert.equal(restored.roomId,original.roomId);assert.ok(failures>=3);
  assert.equal(await viewer.evaluate(()=>window.__recoveryStages.includes('entry')),false,'the room stays visible through retries');
  assert.equal(await viewer.locator('#toggle-mic').getAttribute('aria-pressed'),'true');
  assert.equal((await memberIds(host)).length,3);
  await viewer.locator('#leave-room').click();await viewer.locator('body[data-stage="entry"]').waitFor();await reloadWithUnloadCheck(viewer,false);await viewer.locator('#quick-create-room').waitFor();
  assert.equal(await viewer.evaluate(()=>sessionStorage.getItem('lan-screen-sharing.room')),null,'explicit leave does not refresh back into the room');
}));

test('isolationSettingsDoNotMarkRealValidation', async (t) => withScenario(t, {}, async ({ host }) => {
  await shareSyntheticScreen(host);
  await openDiagnostics(host);
  await host.locator('#manual-check-status').waitFor({ state: 'visible' });
  // The checklist can open while the negotiated sender is still starting.
  await host.locator('#isolation-status').filter({hasText:'浏览器报告约束已应用'}).waitFor();
  const status = await host.locator('#isolation-status').textContent();
  assert.match(status, /浏览器报告约束已应用/);
  assert.doesNotMatch(status, /实机确认|人工确认通过/);
  assert.equal(await host.locator('#manual-verify-pass').isVisible(), true, 'test does not click or synthesize the user confirmation action');
}));

test('qualityStatsAreActualNotCSS', async (t) => withScenario(t, {}, async ({ host, viewers }) => {
  await shareSyntheticScreen(host);
  await openDiagnostics(host);
  await waitForMesh([host, ...viewers]);
  await host.waitForFunction(() => /实际 \d+×\d+/.test(document.querySelector('#actual-stats').textContent));
  const uiText = await host.locator('#actual-stats').textContent();
  assert.match(uiText, /FPS|分辨率|码率/);
  const stats = await collectActualPCStats(host);
  const video = stats.find((item) => item.kind === 'video' && item.bytes > 0 && item.frames > 0 && item.width > 0 && item.height > 0);
  assert.ok(video, 'native PC stats must contain encoded video dimensions, frames and bytes');
  assert.match(uiText, new RegExp(`${video.width}×${video.height}`));
  const declaration = await host.locator('#actual-stats').evaluate((element) => getComputedStyle(element).display);
  assert.notEqual(declaration, 'none', 'actual stats are read from visible product UI as well as native PC reports');
}));

test('a growing capture surface stays inside the selected resolution on the viewer', async t => withScenario(t, {
  startAlone: true, captureWidth: 1280, captureHeight: 720,
}, async ({host, viewers: [viewer], joinFirstViewer}) => {
  await host.locator('#open-settings').click();
  await host.locator('#quality-target').selectOption('720p60');
  await host.locator('#settings-dialog [data-close-dialog]').click();
  await joinFirstViewer();
  await host.locator('#start-share').click();
  await viewer.waitForFunction(() => document.querySelector('#remote-screen').videoWidth === 1280);
  await viewer.evaluate(() => {
    const video = document.querySelector('#remote-screen');
    window.__receivedSizes = [];
    function sample(_, {width, height}) {
      window.__receivedSizes.push([width, height]);
      video.requestVideoFrameCallback(sample);
    }
    video.requestVideoFrameCallback(sample);
  });
  await host.evaluate(() => {
    const capture = window.__lanScreenTest.captures.find(item => item.type === 'display').tracks[0];
    capture.canvas.width = 2560;
    capture.canvas.height = 1600;
  });
  await viewer.waitForFunction(() => window.__receivedSizes.length >= 60);
  const sizes = await viewer.evaluate(() => window.__receivedSizes);
  t.diagnostic('Decoded frame sizes while capture surface grows: ' + [...new Set(sizes.map(size => size.join('×')))].join(', '));
  assert.ok(sizes.every(([w,h]) => w > 0 && w <= 1280 && h > 0 && h <= 720));
  assert.ok(sizes.some(([w,h]) => Math.abs(w/h - 1.6) < 0.02), 'receiver displayed the new 16:10 surface');
}));

test('browser tab capture fits 4K, ultrawide and portrait surfaces into both quality presets', async t => withScenario(t, {
  captureTab:true, startAlone:true,
}, async ({host, sourceTab, viewers:[viewer], joinFirstViewer}) => {
  await joinFirstViewer();
  await host.locator('#start-share').click();
  const player = viewer.locator('#remote-screen');
  await viewer.waitForFunction(() => document.querySelector('#remote-screen').videoWidth > 0);
  for (const [quality, maxW, maxH] of [['1080p60',1920,1080], ['720p60',1280,720]]) {
    await host.locator('#open-settings').click();
    await host.locator('#quality-target').selectOption(quality);
    await host.locator('#settings-dialog [data-close-dialog]').click();
    await viewer.waitForFunction(h => document.querySelector('#remote-screen').videoHeight <= h, maxH);
    await player.evaluate(video => {
      if (window.__sizeFrame) video.cancelVideoFrameCallback(window.__sizeFrame);
      window.__sizes = [];
      function record(_, {width, height}) {
        window.__sizes.push([width, height]);
        window.__sizeFrame = video.requestVideoFrameCallback(record);
      }
      window.__sizeFrame = video.requestVideoFrameCallback(record);
    });
    for (const [width,height] of [[3840,2160],[3440,1440],[1080,1920],[2560,1600]]) {
      await sourceTab.setViewportSize({width,height});
      await viewer.waitForFunction(ratio => {
        const frames = window.__sizes.slice(-4);
        return frames.length === 4 && frames.every(([w,h]) => Math.abs(w/h - ratio) < 0.02);
      }, width / height, {timeout:12000});
      const observed = await player.evaluate(video => [video.videoWidth,video.videoHeight]);
      t.diagnostic(`${quality} source ${width}×${height}, received ${observed.join('×')}`);
    }
    const sizes = await viewer.evaluate(() => window.__sizes);
    assert.ok(sizes.every(([w,h]) => w <= maxW && h <= maxH), 'decoded frames outside the preset: ' +
      [...new Set(sizes.filter(([w,h]) => w > maxW || h > maxH).map(size => size.join('×')))].join(', '));
  }
}));

test('solo standby restores the selected quality on the same track for preview and a late viewer', async t => withScenario(t, {
  startAlone: true, captureWidth: 2560, captureHeight: 1600, captureFps: 60,
}, async ({host, viewers: [viewer], joinFirstViewer}) => {
  await host.locator('#start-share').click();
  await host.waitForFunction(() => window.__lanScreenTest.captures.some(item => item.type === 'display'));
  async function focusHost(focused) {
    await host.evaluate(value => {
      Object.defineProperty(document, 'hasFocus', {configurable: true, value: () => value});
      window.dispatchEvent(new Event(value ? 'focus' : 'blur'));
    }, focused);
  }
  const waitForCap = fps => host.waitForFunction(value => {
    const track = window.__lanScreenTest.captures.find(item => item.type === 'display').tracks[0];
    return track.readyState === 'live' && track.getConstraints().frameRate?.max === value;
  }, fps);
  await focusHost(false);
  await waitForCap(1);
  if (await host.evaluate(() => document.pictureInPictureEnabled)) {
    await host.locator('#pip-screen').click();
    await host.waitForFunction(() => document.pictureInPictureElement === document.querySelector('#remote-screen'));
    await waitForCap(60);
    await host.locator('#pip-screen').click();
    await waitForCap(1);
  }
  await focusHost(true);
  await waitForCap(60);
  await host.waitForFunction(() => document.querySelector('#remote-screen').videoWidth > 0);
  await focusHost(false);
  await waitForCap(1);
  await openDiagnostics(host);
  await host.locator('#pause-background-preview').uncheck();
  await waitForCap(60);
  await host.waitForFunction(() => document.querySelector('#remote-screen').videoWidth > 0);
  await host.locator('#pause-background-preview').check();
  await waitForCap(1);
  await host.locator('#quality-target').selectOption('720p60');
  await host.waitForFunction(() => /无人观看低干扰待机/.test(document.getElementById('performance-hint').textContent + document.getElementById('capture-stats').textContent));
  assert.doesNotMatch(await host.locator('#performance-hint').textContent(), /帧率偏低|发送受限/);
  await joinFirstViewer();
  await waitForCap(60);
  const active = await waitForActualPCStats(viewer, rows => rows.some(row => row.type === 'inbound-rtp'
    && row.kind === 'video' && row.frames > 8 && row.fps > 1), 'late viewer decodes moving video');
  const video = active.find(row => row.kind === 'video' && row.frames > 8);
  assert.ok(video.width > 0 && video.width <= 1280 && video.height > 0 && video.height <= 720);
  await viewer.locator('#leave-room').click();
  await waitForCap(1);
  const displays = await host.evaluate(() => window.__lanScreenTest.captures.filter(item => item.type === 'display').length);
  assert.equal(displays, 1);
}));

test('gameFocusPausesOnlyTheLocalPreviewAndPreservesSelectedQualityAndRTP', async (t) => withScenario(t, { captureWidth: 1920, captureHeight: 1080, captureFps: 60, separateSender: true }, async ({ host, viewers, senderBrowser }) => {
  for (const page of [host, ...viewers]) await enableMic(page);
  await host.locator('#start-share').click();
  await host.evaluate(() => {
    // Model switching to a game immediately after capture permission; keep native RTP.
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
    window.dispatchEvent(new Event('blur'));
  });
  await waitForMesh([host, ...viewers]);
  await host.waitForFunction(() => document.querySelector('#remote-screen').srcObject === null);
  const requested = await host.evaluate(() => window.__lanScreenTest.captures.find(capture => capture.type === 'display-request').constraints.video);
  assert.equal(requested.width.max, 1920); assert.equal(requested.height.max, 1080); assert.equal(requested.frameRate.max, 60);
  await openDiagnostics(host);
  await host.waitForFunction(() => document.querySelector('#quality-target-text').textContent.includes('目标 1080p60'));
  await waitForActualPCStats(host, rows => rows.filter(row => row.type === 'outbound-rtp' && row.kind === 'video' && row.frames > 0 && row.width === 1920 && row.height === 1080).length === 1, 'one video encoder must supply the actual 1080p stream');
  const codecs = await host.evaluate(async () => {
    const result = [];
    for (const pc of window.__lanScreenTest.pcs) for (const report of (await pc.getStats()).values()) {
      if (report.type !== 'outbound-rtp' || report.kind !== 'video' || !report.framesEncoded) continue;
      const stats = await pc.getStats(), codec = stats.get(report.codecId);
      const encoding = pc.getSenders().find(sender => sender.track?.kind === 'video')?.getParameters().encodings[0];
      result.push({ codec: codec?.mimeType, fmtp: codec?.sdpFmtpLine, efficient: report.powerEfficientEncoder ?? null, width: report.frameWidth, height: report.frameHeight, maxFramerate: encoding?.maxFramerate, maxBitrate: encoding?.maxBitrate });
    }
    return result;
  });
  assert.equal(codecs.length, 1, 'two viewers share one browser video encoder');
  await host.waitForFunction(async()=>{
    const relay=window.__lanScreenTest.pcs.find(pc=>pc.getSenders().some(sender=>sender.track?.kind==='video'));
    return relay && [...(await relay.getStats()).values()].some(row=>row.type==='candidate-pair'&&
      row.nominated&&row.availableOutgoingBitrate===36_000_000);
  },null,{timeout:12_000});
  t.diagnostic('Native relay candidate-pair estimate after REMB: 36 Mbps');
  assert.ok(codecs.every(row => row.width === 1920 && row.height === 1080 && row.maxFramerate === 60 && row.maxBitrate === 25_000_000));
  await host.locator('#settings-dialog [data-close-dialog]').click();
  const before = await Promise.all(viewers.map(collectActualPCStats));
  for (const viewer of viewers) await waitForActualPCStats(viewer,rows => rows.some(row => row.type==='inbound-rtp' && row.kind==='video' && row.width===1920 && row.height===1080 && row.frames>0),'each viewer must decode actual 1080p frames');
  await host.evaluate(() => {
    // Simulate the game's foreground state while capture, RTP and the product's timer stay native.
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('blur'));
  });
  await host.waitForFunction(() => document.querySelector('#remote-screen').srcObject === null);
  assert.equal(await host.evaluate(() => window.__lanScreenTest.captures.find(capture => capture.type === 'display').tracks.every(track => track.readyState === 'live')), true);
  for (let i = 0; i < viewers.length; i++) {
    const priorVideo = before[i].filter(row => row.type === 'inbound-rtp' && row.kind === 'video').reduce((sum, row) => sum + row.frames, 0);
    const priorAudio = before[i].filter(row => row.type === 'inbound-rtp' && row.kind === 'audio').reduce((sum, row) => sum + row.bytes, 0);
    await waitForActualPCStats(viewers[i], rows => rows.filter(row => row.type === 'inbound-rtp' && row.kind === 'video').reduce((sum, row) => sum + row.frames, 0) > priorVideo
      && rows.filter(row => row.type === 'inbound-rtp' && row.kind === 'audio').reduce((sum, row) => sum + row.bytes, 0) > priorAudio, 'receivers retain video and audio with local preview detached');
  }
  const cpuSession = await senderBrowser.newBrowserCDPSession();
  const senderCPU = async () => {
    const {processInfo} = await cpuSession.send('SystemInfo.getProcessInfo');
    return new Map(processInfo.map(proc => [proc.id, proc.cpuTime]));
  };
  const cpuBefore = await senderCPU();
  const cpuStart = performance.now();
  const sampleBefore=await Promise.all([host,...viewers].map(collectActualPCStats));
  // Include one full ten-second history interval with the settings panel closed.
  await new Promise(resolve=>setTimeout(resolve,11_000));
  const sampleAfter=await Promise.all([host,...viewers].map(collectActualPCStats));
  const cpuAfter = await senderCPU();
  const elapsed = (performance.now() - cpuStart) / 1000;
  if ([...cpuBefore.keys()].every(id => cpuAfter.has(id))) {
    const seconds = [...cpuAfter].reduce((sum, [id, cpu]) => sum + cpu - (cpuBefore.get(id) ?? 0), 0);
    t.diagnostic(`Sender browser CPU (one core = 100%): ${(seconds / elapsed * 100).toFixed(1)}% over ${elapsed.toFixed(1)} s`);
  }
  await cpuSession.detach();
  const actualVideo=sampleAfter.map((rows,index)=>{
    const active=rows.find(row=>row.kind==='video' && row.frames>0);
    const previous=sampleBefore[index].find(row=>row.kind==='video' && row.pc===active?.pc && row.type===active?.type);
    assert.ok(active && previous,'every participant has a stable native video report');
    const fps=(active.frames-previous.frames)/((active.timestamp-previous.timestamp)/1000);
    assert.ok(fps > 0 && Number.isFinite(fps), 'native frames advance with the preview detached');
    assert.ok(active.width > 0 && active.width <= 1920 && active.height > 0 && active.height <= 1080);
    // The general browser run already proves initial 1080p encode/decode and
    // the sender limits. Steady resolution/FPS are measured on fixed hardware.
    return { width:active.width, height:active.height, fps };
  });
  await host.evaluate(() => {
    delete document.hasFocus;
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  await host.waitForFunction(() => document.querySelector('#remote-screen').srcObject && document.querySelector('#remote-screen').videoWidth > 0);
  await host.bringToFront();
  await host.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await openDiagnostics(host);
  await host.evaluate(() => navigator.clipboard.writeText('等待本次媒体诊断'));
  await host.locator('#copy-media-diagnostics').click();
  await host.waitForFunction(async () => (await navigator.clipboard.readText()).includes('当前视频快照'));
  const report = await host.evaluate(() => navigator.clipboard.readText());
  const history = report.split(/\r?\n/).filter(line => /^\d{2}:\d{2}:\d{2} · /.test(line));
  const first = history[0];
  assert.match(first, /首个样本（待下次采样计算区间均值）/);
  const intoGame = history.findIndex(line => line.includes('可见→隐藏（跨切换区间）'));
  const inGame = history.findIndex((line, i) => i > intoGame && line.includes(' · 页面隐藏 · '));
  const returned = history.findIndex((line, i) => i > inGame && line.includes('隐藏→可见（跨切换区间）'));
  assert.ok(intoGame >= 0 && inGame > intoGame && returned > inGame, 'both transition intervals surround the stable background sample');
  assert.match(report, /突发关键帧时，短区间的平均码率可能高于用户上限/);
  for (const line of [first, history[intoGame], history[inGame], history[returned]]) t.diagnostic(line.split(' / 编码目标')[0]);
  const background = history[inGame];
  assert.match(background, /实际发送 \d+[.\d]* Mbps/);
  assert.match(background, /编码目标 \d+[.\d]* Mbps/);
  assert.match(background, /可用带宽估计 36(?:\.0+)? Mbps/);
  const profile = /profile-level-id=([0-9a-f]{6})/i.exec(codecs[0].fmtp);
  if (profile) assert.ok(background.toLowerCase().includes(profile[0].toLowerCase()), 'history carries the native negotiated profile');
  assert.ok(background.includes(codecs[0].codec.split('/')[1]), 'history carries the active codec');
  const targets = await host.evaluate(() => window.__lanScreenTest.pcs.flatMap(pc => pc.getSenders().filter(sender => sender.track?.kind === 'video').map(sender=>sender.getParameters().encodings[0])));
  assert.equal(targets.length,1);
  assert.ok(targets.every(target => target.maxFramerate === 60 && target.maxBitrate === 25_000_000));
  assert.equal(await host.locator('#quality-target').inputValue(), '1080p60');
  t.diagnostic('Native encoder evidence with selected quality preserved: ' + JSON.stringify(codecs));
  t.diagnostic('Native encode / two receiver decode with all three microphones: '+JSON.stringify(actualVideo));
  t.diagnostic('Fixed-hardware >=57 FPS acceptance gate: '+(process.env.LANSW_FIXED_HARDWARE_PERFORMANCE === '1' ? 'enabled' : 'not requested; run npm run test:encoding-performance'));
  if (process.env.LANSW_FIXED_HARDWARE_PERFORMANCE === '1') {
    for (const [index, row] of actualVideo.entries()) {
      assert.equal(row.width, 1920);
      assert.equal(row.height, 1080);
      assert.ok(row.fps >= 57, `participant ${index} must retain actual 1080p60, observed ${row.fps.toFixed(2)} FPS`);
    }
  }
}));
