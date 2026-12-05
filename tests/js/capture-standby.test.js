import test from 'node:test';
import assert from 'node:assert/strict';
import {MeshMedia} from '../../internal/web/assets/media.js';
import {screenSender} from './helpers/screen-sender.js';

function fixture() {
  const events = [], writes = [];
  const track = new EventTarget();
  const stream = {getTracks:() => [track], getVideoTracks:() => [track], getAudioTracks:() => []};
  const surface = {width:1920, height:1080, displaySurface:'monitor'};
  const media = new MeshMedia({room:{members:[{peerId:'self'}]}, sendUnacknowledged() {}},
    {onState:event => events.push(event)});
  media.setIdentity('self', 'host');
  Object.assign(track, {
    readyState:'live', constraints:{}, getSettings:() => surface,
    getConstraints:() => track.constraints,
    async applyConstraints(value) { writes.push(value); track.constraints = value; },
    stop() { track.readyState = 'ended'; },
  });
  const settle = () => media.syncCapturePolicy();
  const pause = async () => { media.setLocalPreviewPaused(true); await settle(); };
  return {media, events, writes, track, stream, surface, settle, pause};
}

function defer() {
  let resolve;
  const promise = new Promise(done => {resolve = done;});
  return {promise, resolve};
}

test('only a paused sole presenter enters standby, and a seated but reconnecting viewer keeps full capture', async () => {
  const f = fixture(), {media, track, writes} = f;
  await media.setScreenStream(f.stream);
  assert.equal(track.constraints.frameRate.max, 60);
  media.client.room.members.push({peerId:'reconnecting'});
  await f.pause();
  assert.equal(media.captureStandby, false);
  media.client.room.members.pop();
  await f.settle();
  assert.equal(media.captureStandby, true);
  assert.equal(track.constraints.frameRate.max, 1);
  assert.equal(media.quality, '1080p60');
  assert.equal(media.setLocalPreviewPaused(false), false, 'wait before attaching the local preview');
  await f.settle();
  assert.equal(media.setLocalPreviewPaused(false), true);
  assert.deepEqual(writes.map(v => v.frameRate.max), [60, 1, 60]);
  assert.equal(media.screenVideoTrack, track);
});

test('arriving mid-standby waits for the current quality and a peer that leaves mid-restore never gets a track', async () => {
  const f = fixture(), {media, track} = f;
  await media.setScreenStream(f.stream);
  const pendingIdle = defer(), started = defer(), restoring = defer(), proceed = defer();
  const write = track.applyConstraints;
  track.applyConstraints = async value => {
    if (value.frameRate.max === 1) {started.resolve(); await pendingIdle.promise;}
    else {restoring.resolve(); await proceed.promise;}
    await write(value);
  };
  media.setLocalPreviewPaused(true);
  await started.promise;
  const bound = [], peer = {peerId:'friend',screenSender:screenSender(() => bound.push(track.constraints.frameRate.max))};
  media.peers.set(peer.peerId, peer);
  const bind = media.bindScreenSender(peer);
  pendingIdle.resolve();
  await restoring.promise;
  assert.deepEqual(bound, []);
  const quality = media.setQuality('720p60');
  media.peers.delete(peer.peerId);
  void f.settle();
  proceed.resolve();
  await Promise.all([bind, quality, f.settle()]);
  assert.equal(media.captureStandby, true);
  assert.deepEqual(bound, []);
  media.peers.set(peer.peerId, peer);
  await media.bindScreenSender(peer);
  assert.deepEqual(bound, [60]);
  assert.equal(track.constraints.width.max, 1280);
  assert.equal(track.constraints.height.max, 720);
  assert.equal(media.captureStandby, false);
});

test('transient restore failure retries before binding or showing frames, failed standby keeps full rate', async () => {
  const f = fixture(), {media, track} = f;
  await media.setScreenStream(f.stream);
  const original = track.applyConstraints;
  let reject = true;
  track.applyConstraints = async value => {
    if (reject) {reject = false; throw new Error('busy');}
    await original(value);
  };
  await f.pause();
  assert.equal(media.captureStandby, false);
  assert.equal(track.constraints.frameRate.max, 60);
  media.setLocalPreviewPaused(false);
  await f.pause();
  assert.equal(media.captureStandby, true);
  reject = true;
  const retryScheduled = defer(), retry = defer();
  media.setTimer = callback => {retryScheduled.resolve(); void retry.promise.then(callback);};
  const bindings = [], peer = {peerId:'new',screenSender:screenSender(t => bindings.push(t))};
  media.peers.set(peer.peerId, peer);
  const bound = media.bindScreenSender(peer);
  await retryScheduled.promise;
  assert.equal(media.setLocalPreviewPaused(false), false);
  assert.deepEqual(bindings, []);
  retry.resolve();
  await bound;
  assert.deepEqual(bindings, [track]);
  assert.equal(track.constraints.frameRate.max, 60);
  assert.equal(media.setLocalPreviewPaused(false), true);
});

test('relay startup waits for full rate and skips a departed member, even across voice reconnection', async () => {
  const f = fixture(), {media, track} = f;
  media.client.bootstrap = {screenRelay:true};
  const relayStarts = [], announcements = [];
  media.relay.start = async video => relayStarts.push([video, track.constraints.frameRate.max]);
  media.relay.announce = id => { if (id) announcements.push(id); };
  media.openVoicePeer = (peerId, role, link) => {
    const peer = {peerId, role, link};
    media.peers.set(peerId, peer);
    return peer;
  };
  await media.setScreenStream(f.stream);
  await f.pause();
  const original = track.applyConstraints, entered = defer(), resumed = defer();
  track.applyConstraints = async constraints => {
    if (constraints.frameRate.max === 60) {entered.resolve(); await resumed.promise;}
    await original(constraints);
  };
  media.addPeer('left', 'viewer');
  await entered.promise;
  assert.deepEqual(relayStarts, []);
  media.peers.delete('left');
  const other = media.addPeer('watching', 'viewer');
  media.peers.set('watching', {...other});
  resumed.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(relayStarts, [[track, 60]]);
  assert.deepEqual(announcements, ['watching']);
});

test('changing source on the same track reconciles constraints and an ended capture cannot mark the next track idle', async () => {
  const f = fixture(), {media, track} = f;
  await media.setScreenStream(f.stream);
  await f.pause();
  f.surface.displaySurface = 'browser';
  track.constraints = {};
  track.dispatchEvent(new Event('configurationchange'));
  await new Promise(setImmediate);
  await f.settle();
  assert.equal(track.constraints.frameRate.max, 1);
  track.readyState = 'ended';
  track.dispatchEvent(new Event('ended'));
  await new Promise(setImmediate);
  assert.equal(media.captureStandby, false);
  assert.equal(media.screenVideoTrack, null);
  assert.equal(media.capturePolicy, null);
});

for (const relay of [false, true]) {
  test(`double refusal pauses a live ${relay ? 'relay' : 'mesh'} sender before changing the profile and retries on the same track`, async () => {
    const f = fixture(), {media, track, events} = f;
    await media.setScreenStream(f.stream);
    const bindings = [], sender = screenSender(value => bindings.push(value));
    await sender.replaceTrack(track);
    await media.applyVideoQuality(sender, {confirm:true});
    if (relay) {
      media.client.bootstrap = {screenRelay:true};
      media.relay.source = {started:true, videoSender:sender};
    } else media.peers.set('viewer', {screenSender:sender});
    const write = sender.setParameters;
    let retry;
    media.setTimer = callback => {retry = callback; return 1;};
    track.applyConstraints = async () => {
      assert.equal(sender.track, null, 'old dimensions may no longer be transmitted');
      throw new Error('capture busy');
    };
    sender.setParameters = async () => {throw new Error('encoder busy');};
    assert.equal(await media.setQuality('720p60'), false);
    assert.equal(sender.track, null);
    assert.equal(media.screenVideoTrack, track);
    assert.ok(events.some(event => event.message?.includes('已暂停发送画面')));
    sender.setParameters = write;
    retry();
    await new Promise(setImmediate);
    assert.equal(sender.track, track);
    assert.deepEqual(bindings, [track, null, track]);
    const parameters = sender.getParameters().encodings[0];
    assert.equal(parameters.maxBitrate, 8_000_000);
    assert.equal(parameters.maxFramerate, 60);
    assert.ok(parameters.scaleResolutionDownBy >= 1.5 || parameters.scaleResolutionDownTo?.maxWidth === 1280);
  });
}

test('a new mesh sender that refuses its caps receives no frame until confirmation', async () => {
  const f = fixture(), {media, track} = f;
  await media.setScreenStream(f.stream);
  const bindings = [], sender = screenSender(t => bindings.push(t));
  const peer = {peerId:'new', screenSender:sender};
  media.peers.set(peer.peerId, peer);
  const write = sender.setParameters;
  sender.setParameters = async () => {};
  assert.equal(await media.bindScreenSender(peer), false, 'resolved but ignored constraints are also a refusal');
  assert.deepEqual(bindings, []);
  sender.setParameters = write;
  assert.equal(await media.bindScreenSender(peer), true);
  assert.deepEqual(bindings, [track]);
});
