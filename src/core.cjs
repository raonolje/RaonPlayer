const path = require('node:path');
const MAX_VIEWS = 10;
const MAX_LAYERS = 4;
// once: play and hold the end · full: loop the whole clip (start→end)
// loop: loop IN→OUT · pingpong: forward+reverse rendered file, looped
const MODES = new Set(['once', 'full', 'loop', 'pingpong']);
const TRACK_STARTS = new Set(['cue', 'manual', 'delay']);
const MAX_TRACKS = 8;
const MAX_PINGPONG = 120;
const MAX_DISSOLVE = 30;
const MAX_CANVAS = 16384;
// Loop PCM keeps 5.1 (6 channels) for multichannel sources, stereo otherwise.
const loopAudioChannels = media => (Number(media.audioChannels) > 2 ? 6 : 2);
function finite(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}
function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m || (!m[1] && !m[2])) return null;
  let start, end;
  if (!m[1]) { const suffix = Number(m[2]); if (suffix <= 0) return null; start = Math.max(0, size - suffix); end = size - 1; }
  else { start = Number(m[1]); end = m[2] ? Number(m[2]) : size - 1; }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return null;
  return { start, end: Math.min(end, size - 1), partial: true };
}
function normalizeProject(input, baseDir) {
  if (!input || input.schema !== 'raon-player/1') throw new Error('지원하지 않는 프로젝트 형식입니다.');
  if (!Array.isArray(input.media) || input.media.length > 10000 || !Array.isArray(input.cues) || input.cues.length > 10000) throw new Error('프로젝트 목록이 올바르지 않습니다.');
  const ids = new Set();
  const media = input.media.map(m => {
    if (!m || typeof m.id !== 'string' || !/^[\w-]{1,80}$/.test(m.id) || ids.has(m.id) || typeof m.path !== 'string' || !m.path || m.path.includes('\0')) throw new Error('미디어 항목이 올바르지 않습니다.');
    ids.add(m.id);
    return { id: m.id, path: path.resolve(baseDir, m.path), name: String(m.name || path.basename(m.path)).slice(0,256) };
  });
  const cueIds = new Set();
  const cues = input.cues.map(c => {
    if (!c || typeof c.id !== 'string' || !/^[\w-]{1,80}$/.test(c.id) || cueIds.has(c.id) || !ids.has(c.mediaId)) throw new Error('큐의 미디어 연결이 올바르지 않습니다.');
    cueIds.add(c.id);
    return { id: c.id.slice(0,80), name: String(c.name || '큐').slice(0,256), mediaId: c.mediaId,
      playbackMediaId: ids.has(c.playbackMediaId) ? c.playbackMediaId : null,
      layer: Math.round(finite(c.layer,0,3,0)), in: finite(c.in,0,86400,0), out: finite(c.out,0,86400,0),
      mode: MODES.has(c.mode) ? c.mode : 'once', auto: !!c.auto,
      // Audio tracks (BGM / SFX): run independently of the picture loop and
      // stop when the next video replaces this cue on its layer.
      tracks: normalizeTracks(c, ids),
      // Per-cue picture adjustment in percent (100 = unchanged).
      saturation: Math.round(finite(c.saturation,0,200,100)), brightness: Math.round(finite(c.brightness,0,200,100)),
      // v0.15.3: volume of the video's own sound (%), fade in at GO / fade out at the end (or the 페이드 아웃 button), seconds.
      volume: Math.round(finite(c.volume,0,200,100)),
      // v0.15.5: level of all this cue's audio tracks (BGM / SFX), %, on top of each track's own volume.
      trackVolume: Math.round(finite(c.trackVolume,0,200,100)),
      // v0.15.4: per-cue zoom (%) and position (px) on top of the layer's own position / size.
      zoom: Math.round(finite(c.zoom,10,400,100)), x: Math.round(finite(c.x,-16384,16384,0)), y: Math.round(finite(c.y,-16384,16384,0)),
      fadeIn: Math.round(finite(c.fadeIn,0,MAX_DISSOLVE,0)*100)/100, fadeOut: Math.round(finite(c.fadeOut,0,MAX_DISSOLVE,0)*100)/100,
      // Seconds to dissolve the current picture on this cue's layer to black
      // before this cue starts (0 = cut).
      blackBefore: Math.round(finite(c.blackBefore,0,MAX_DISSOLVE,0)*100)/100,
      // Operator memo / script cue shown with NEXT (v0.14).
      note: String(c.note || '').replace(/[\r\n]+/g,' ').slice(0,300) };
  });
  const layers = Array.from({length:4},(_,i) => {
    const l = input.layers?.[i] || {};
    return { opacity: finite(l.opacity,0,1,1), x:finite(l.x,-16384,16384,0), y:finite(l.y,-16384,16384,0), scale:finite(l.scale,0.05,4,1), fit:['contain','cover','stretch'].includes(l.fit)?l.fit:'contain', mute:l.mute!==false, enabled:l.enabled!==false, pgm:l.pgm!==false };
  });
  // auto (default): canvas follows the on-air video's native size.
  const output = { width:Math.round(finite(input.output?.width,64,MAX_CANVAS,1920)),height:Math.round(finite(input.output?.height,64,MAX_CANVAS,1080)),fps:input.output?.fps===30?30:60,auto:input.output?.auto!==false,
    // How standalone outputs map the canvas onto their window/monitor (LED processor input).
    fit:['contain','contain-topleft','stretch','cover','pan'].includes(input.output?.fit)?input.output.fit:'contain',
    // PAN windows (v0.15): visible area = the show's size (e.g. 5560×840); null = current canvas.
    panView:input.output?.panView&&Number(input.output.panView.width)>=16&&Number(input.output.panView.height)>=16?{width:Math.min(65536,Math.round(Number(input.output.panView.width))),height:Math.min(65536,Math.round(Number(input.output.panView.height)))}:null };
  const allowed=['pgm','pvw','layer0','layer1','layer2','layer3'];
  // Standalone output windows to reopen with "출력 복원" (v0.14): source, monitor, fullscreen, fit.
  const outputs=(Array.isArray(input.outputs)?input.outputs:[]).slice(0,10).filter(o=>o&&[...allowed,'multiview'].includes(o.source)).map(o=>({source:o.source,fullscreen:!!o.fullscreen,fit:['contain','contain-topleft','stretch','cover','pan'].includes(o.fit)?o.fit:'contain',view:o.view&&Number(o.view.width)>=16&&Number(o.view.height)>=16?{width:Math.min(65536,Math.round(Number(o.view.width))),height:Math.min(65536,Math.round(Number(o.view.height)))}:null,
    display:o.display&&typeof o.display==='object'?{id:String(o.display.id??'').slice(0,40),x:Math.round(finite(o.display.x,-65536,65536,0)),y:Math.round(finite(o.display.y,-65536,65536,0)),width:Math.round(finite(o.display.width,1,65536,1920)),height:Math.round(finite(o.display.height,1,65536,1080)),index:Math.round(finite(o.display.index,0,15,0))}:null}));
  const views=Array.from({length:MAX_VIEWS},(_,i)=>allowed.includes(input.views?.[i])?input.views[i]:(i===0?'pgm':i===1?'pvw':`layer${(i-2)%4}`));
  return { schema:'raon-player/1',name:String(input.name||'새 공연').slice(0,100),media,cues,layers,output,outputs,views };
}
function normalizeTracks(c, ids) {
  // Legacy v0.12 single BGM fields become one BGM track.
  const source = Array.isArray(c.tracks) ? c.tracks : (ids.has(c.bgmMediaId) ? [{ id:'bgm', mediaId:c.bgmMediaId, kind:'bgm', volume:c.bgmVolume, loop:c.bgmLoop, start:'cue' }] : []);
  const used = new Set();
  return source.filter(t => t && ids.has(t.mediaId)).slice(0, MAX_TRACKS).map((t, i) => {
    let id = typeof t.id === 'string' && /^[\w-]{1,80}$/.test(t.id) ? t.id : 't' + i;
    while (used.has(id)) id = (id + 'x').slice(-80);
    used.add(id);
    const kind = t.kind === 'sfx' ? 'sfx' : 'bgm';
    return { id, mediaId:t.mediaId, kind, volume:finite(t.volume,0,2,1), loop:!!t.loop,
      // offset: where playback starts inside the audio file (seconds).
      offset:finite(t.offset,0,86400,0),
      // start: with the cue / manual trigger / after a delay of video play time.
      start: TRACK_STARTS.has(t.start) ? t.start : (kind === 'sfx' ? 'manual' : 'cue'), delay:finite(t.delay,0,86400,0),
      // carry (v0.15.2): if the same file is already playing on air (previous cue), keep it running instead of restarting.
      carry:!!t.carry,
      // keepOnFade (v0.15.3): keeps playing when the cue fades out to black (actors move in the blackout).
      keepOnFade:!!t.keepOnFade,
      // channels: 5.1 speaker indexes (0 L,1 R,2 C,3 LFE,4 SL,5 SR); empty = automatic.
      channels:[...new Set((Array.isArray(t.channels) ? t.channels : []).map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < 6))].sort((a,b) => a - b) };
  });
}
// Pingpong files are rendered to disk in chunks and played back by streaming,
// so the length is no longer limited by decoded-frame memory.
function cachePlan(media, cue) {
  if(!Number.isFinite(media.width)||!Number.isFinite(media.height)||media.width<1||media.height<1||!Number.isFinite(media.duration)||media.duration<=0)throw new Error('FFprobe로 영상 크기와 길이를 먼저 확인해야 합니다.');
  const fps=Math.min(60,Math.max(1,media.fps || 30));
  const start=finite(cue.in,0,media.duration,0), end=finite(cue.out,0,media.duration,media.duration);
  const frames=Math.round((end-start)*fps);
  if (media.kind!=='video' || frames<3 || end<=start) throw new Error('핑퐁 구간은 3프레임 이상인 영상이어야 합니다.');
  if (end-start>MAX_PINGPONG) throw new Error(`핑퐁 구간은 최대 ${MAX_PINGPONG}초입니다. 구간을 줄여 주세요.`);
  return { start, end, fps, frames, duration:(frames*2-2)/fps };
}
function loopFramePlan(media,cue,budget=1024*1024*1024){
 if(media.kind!=='video'||![media.width,media.height,media.duration].every(n=>Number.isFinite(n)&&n>0))throw new Error('반복 프레임을 준비할 영상 정보가 없습니다.');
 const start=cue.playbackMediaId?0:Number(cue.in),end=cue.playbackMediaId?media.duration:Number(cue.out||media.duration);
 const fps=Math.min(60,Math.max(1,media.fps||30)),frames=Math.round((end-start)*fps);
 if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end>media.duration+.001||frames<1||end<=start)throw new Error('반복 IN / OUT 구간을 확인하세요.');
 const chroma=Math.ceil(media.width/2)*Math.ceil(media.height/2),frameBytes=media.width*media.height*(media.alpha?2:1)+2*chroma;
 const audioChannels=media.hasAudio?loopAudioChannels(media):0;
 const bytes=frameBytes*frames,audioBytes=media.hasAudio?Math.ceil(frames/fps*48000)*4*audioChannels:0;
 if(bytes+audioBytes>budget)throw new Error('무공백 반복 프레임 캐시가 1 GiB 한도를 초과합니다. 반복 구간을 줄이세요.');
 return {start,end,fps,frames,width:media.width,height:media.height,frameBytes,bytes,audioBytes,audioChannels,duration:frames/fps,format:media.alpha?'I420A':'I420'};
}
module.exports={MAX_VIEWS,MAX_LAYERS,MAX_DISSOLVE,finite,parseRange,normalizeProject,cachePlan,loopFramePlan,loopAudioChannels};
