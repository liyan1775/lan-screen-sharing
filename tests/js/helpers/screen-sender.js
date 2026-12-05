export function screenSender(replaceTrack) {
  let parameters = {encodings:[{}]};
  return {
    track:null,
    async replaceTrack(track) { await replaceTrack?.(track); this.track = track; },
    getParameters:() => structuredClone(parameters),
    async setParameters(value) { parameters = structuredClone(value); },
  };
}
