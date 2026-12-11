import {acquireLoop,loopAudio} from './loop-cache.js';
import {audioBus} from './audio-out.js';
const waitEvent=(element,event,timeout=20000)=>new Promise((resolve,reject)=>{
 const onEvent=()=>{cleanup();resolve();},onError=()=>{cleanup();reject(new Error('재생할 수 없는 미디어입니다. MP4(H.264) 또는 WebM(VP9)으로 변환해 주세요.'));};
 const timer=setTimeout(()=>{cleanup();reject(new Error('미디어 준비 시간을 초과했습니다.'));},timeout);
 const cleanup=()=>{clearTimeout(timer);element.removeEventListener(event,onEvent);element.removeEventListener('error',onError);};
 element.addEventListener(event,onEvent,{once:true});element.addEventListener('error',onError,{once:true});
});
const rampTo=(param,value,seconds)=>{const c=loopAudio(),t=c.currentTime;param.cancelScheduledValues(t);param.setValueAtTime(param.value,t);param.linearRampToValueAtTime(value,t+Math.max(.005,seconds));};
// READY waits until the decoder has enough data to play through (bounded),
// so the first seconds after GO do not stall on large files.
const warm=async v=>{if(v.readyState>=4)return;await waitEvent(v,'canplaythrough',8000).catch(()=>{});};
const seekTo=async(v,t)=>{if(Math.abs(v.currentTime-t)<1e-4&&v.readyState>=2)return;const done=waitEvent(v,'seeked');v.currentTime=t;await done;if(v.readyState<2)await waitEvent(v,'loadeddata');};
// Loops whose decoded RGBA frames fit this budget are decoded to memory for
// frame-exact gapless wraps. Larger ones (e.g. 11120×1680 LED clips) stream
// from the file with two alternating decoders instead.
const MEMORY_LOOP_LIMIT=512*1024**2;
export const CHANNEL_LABELS=['L','R','C','LFE','SL','SR'];
// Send a source only to the chosen 5.1 speakers. The source is folded to
// stereo first; when both left-side (L/SL) and right-side (R/SR) speakers are
// chosen, left feeds the left side and right feeds the right side. Centre,
// LFE and one-sided choices get the mono sum. LFE is low-passed at 120 Hz.
function channelRouter(c,channels){
 const sel=[...new Set(channels.filter(n=>Number.isInteger(n)&&n>=0&&n<6))],left=[0,4],right=[1,5];
 const stereo=sel.some(n=>left.includes(n))&&sel.some(n=>right.includes(n));
 const input=c.createGain();input.channelCount=2;input.channelCountMode='explicit';input.channelInterpretation='speakers';
 const split=c.createChannelSplitter(2),merger=c.createChannelMerger(6),nodes=[input,split,merger];input.connect(split);
 for(const ch of sel){
  let target=merger,index=ch;
  if(ch===3){const lp=c.createBiquadFilter();lp.type='lowpass';lp.frequency.value=120;lp.connect(merger,0,3);nodes.push(lp);target=lp;index=0;}
  if(stereo&&left.includes(ch))split.connect(target,0,index);
  else if(stereo&&right.includes(ch))split.connect(target,1,index);
  else{const mono=c.createGain();mono.gain.value=.5;split.connect(mono,0);split.connect(mono,1);mono.connect(target,0,index);nodes.push(mono);}
 }
 return {input,output:merger,disconnect(){for(const n of nodes)n.disconnect();}};
}
const TRACK_PARTS=['el','src','router','gain','media','started'];
function swapTrackAudio(a,deckA,b,deckB){
 for(const k of TRACK_PARTS)[a[k],b[k]]=[b[k],a[k]];
 for(const [t,d] of [[a,deckA],[b,deckB]]){if(!t.gain)continue;t.gain.disconnect();t.gain.connect(d.ensureFader());d.wireTrack(t);if(t.el)t.el.loop=!!t.spec.loop;}
}
export class Deck {
 constructor(media,cue,outputFps=60,mediaFor=()=>null){
  this.media=media;this.cue={...cue,tracks:(cue.tracks||[]).map(t=>({...t}))};this.mediaFor=mediaFor;this.outputFps=outputFps;
  this.playSerial=0;this.element=null;this.ready=false;this.disposed=false;this.playing=false;this.ended=false;this.imageTime=0;this.started=0;this.fadeStart=null;
  this.tracks=new Map();this.playClock=0;this.lastTick=null;this.swaps=0;
  const whole=cue.playbackMediaId||cue.mode==='full';this.in=whole?0:cue.in;this.out=whole?media.duration:cue.out;
 }
 get looping(){return this.media.kind==='video'&&this.cue.mode!=='once';}
 // Picture adjustment applied by the compositor (1 = unchanged).
 get saturation(){return (this.cue.saturation??100)/100;}
 get brightness(){return (this.cue.brightness??100)/100;}
 // Every audio source of this deck (video audio + tracks) ends in one fader so a
 // black dissolve fades picture and sound together.
 ensureFader(){if(!this.fader){const c=loopAudio();this.fader=c.createGain();this.fader.connect(audioBus());}return this.fader;}
 // ---- audio tracks (BGM / SFX) ----
 async syncTracks(specs=this.cue.tracks||[],{strict=false}={}){
  const want=new Map(specs.map(s=>[s.id,s]));
  for(const [id,t] of this.tracks)if(!want.has(id)||want.get(id).mediaId!==t.spec.mediaId){this.disposeTrack(t);this.tracks.delete(id);}
  const loads=[];
  for(const s of specs){const t=this.tracks.get(s.id);
   if(!t){const n={spec:{...s}};this.tracks.set(s.id,n);loads.push(this.loadTrack(n).catch(e=>{if(this.tracks.get(s.id)===n)this.tracks.delete(s.id);if(strict)throw e;this.onTrackError?.(e);}));}
   else{const rewire=JSON.stringify(t.spec.channels||[])!==JSON.stringify(s.channels||[]);t.spec={...s};this.applyTrack(t,rewire);}
  }
  await Promise.all(loads);
 }
 async loadTrack(t){
  const m=this.mediaFor(t.spec.mediaId);
  if(!m||m.missing||!m.url)throw new Error(`오디오 파일이 누락되었습니다 (${m?.name||'트랙'}). 다시 연결해 주세요.`);
  const a=new Audio();a.crossOrigin='anonymous';a.preload='auto';
  try{const ready=waitEvent(a,'canplay');a.src=m.url;a.load();await ready;}
  catch{a.removeAttribute('src');a.load();throw new Error(`오디오를 재생할 수 없습니다 (${m.name}). WAV / MP3 / AAC / FLAC / OGG 파일을 사용하세요.`);}
  if(this.disposed||this.tracks.get(t.spec.id)!==t){a.removeAttribute('src');a.load();return;}
  const c=loopAudio();t.media=m;t.el=a;t.src=c.createMediaElementSource(a);t.gain=c.createGain();t.gain.connect(this.ensureFader());
  this.wireTrack(t);this.applyTrack(t,false);
  try{await seekTo(a,this.trackOffset(t));}catch{}
  // A track added while the cue is on air starts right away if it runs with the cue.
  if(this.playing&&t.spec.start==='cue'&&!t.fired){t.fired=true;this.startTrack(t);}
 }
 trackOffset(t){return Math.max(0,Math.min(t.spec.offset||0,Number.isFinite(t.el?.duration)?Math.max(0,t.el.duration-.05):Infinity));}
 wireTrack(t){
  if(!t.src)return;t.src.disconnect();t.router?.disconnect();t.router=null;
  if(t.spec.channels?.length){t.router=channelRouter(loopAudio(),t.spec.channels);t.src.connect(t.router.input);t.router.output.connect(t.gain);}else t.src.connect(t.gain);
 }
 applyTrack(t,rewire){if(!t.el)return;t.el.loop=!!t.spec.loop;if(this.fadeStart==null)t.gain.gain.value=this.trackLevel(t)*this.trackFactor(t);if(rewire)this.wireTrack(t);}
 // ---- v0.15.3 cue fades ----
 // inF: fade in after GO (play time, so HOLD pauses it). outF: fade out at the
 // end of a "once" cue, or after the 페이드 아웃 button (any cue, also loops).
 fadeParts(){
  let inF=1,outF=1;const fi=Number(this.cue.fadeIn)||0,fo=Number(this.cue.fadeOut)||0;
  if(this.onAir&&fi>0)inF=Math.max(0,Math.min(1,this.playClock/fi));
  if(fo>0&&this.cue.mode==='once'&&this.media.kind!=='audio')outF=this.ended?0:Math.max(0,Math.min(1,(this.out-.012-this.time)/fo));
  if(this.manualFadeAt!=null)outF=Math.min(outF,Math.max(0,1-(performance.now()-this.manualFadeAt)/this.manualFadeMs));
  if(this.fadedOut)outF=0;
  return {inF,outF};
 }
 // v0.15.4 per-cue zoom / position, added to the layer transform by the compositor.
 get cueTransform(){const c=this.cue;return {x:Number(c.x)||0,y:Number(c.y)||0,zoom:Math.max(.1,Math.min(4,(Number(c.zoom)||100)/100))};}
 get edgeFade(){const {inF,outF}=this.fadeParts();return inF*outF;}
 // A carried BGM is already playing: no fade in. keepOnFade tracks ignore the fade out.
 // v0.15.5: track volume (0–200 %) × the cue's BGM volume (0–200 %).
 trackLevel(t){const tv=Number(t.spec.volume??1),cv=Number(this.cue.trackVolume??100);return Math.max(0,Math.min(2,Number.isFinite(tv)?tv:1))*Math.max(0,Math.min(2,Number.isFinite(cv)?cv/100:1));}
 trackFactor(t){const {inF,outF}=this.fadeParts();return (t.carried?1:inF)*(t.spec.keepOnFade?1:outF);}
 get videoLevel(){return this.muted?0:this.edgeFade*Math.max(0,Math.min(2,(this.cue.volume??100)/100));}
 startManualFade(seconds){if(this.fadedOut||this.manualFadeAt!=null)return;this.manualFadeAt=performance.now();this.manualFadeMs=Math.max(50,seconds*1000);}
 // Called every frame for on-air decks: audio follows the fades; when the fade
 // out is complete the picture stops (black) and only keepOnFade tracks go on.
 applyEdge(){
  if(this.disposed)return;const {outF}=this.fadeParts(),c=loopAudio(),now=c.currentTime;
  const drive=(param,v,tau=.03)=>{if(!param||param.__raonTarget===v)return;param.__raonTarget=v;param.cancelScheduledValues(now);param.setTargetAtTime(v,now,tau);};
  const v=this.videoLevel;drive(this.gain?.gain,v);drive(this.loopGain?.gain,v);
  for(const t of this.tracks.values())if(t.gain)drive(t.gain.gain,this.trackLevel(t)*this.trackFactor(t),.06);
  if(outF<=0&&!this.fadedOut&&(this.manualFadeAt!=null||this.ended||this.cue.mode==='once')){
   this.fadedOut=true;if(this.playing)this.pause(true);
   for(const t of this.tracks.values())if(!t.spec.keepOnFade&&t.el&&!t.el.paused){t.el.pause();t.started=false;}
   this.onFadedOut?.(this);
  }
 }
 startTrack(t,restart=true){if(!t.el||this.disposed)return;if(restart){try{t.el.currentTime=this.trackOffset(t);}catch{}}t.started=true;loopAudio().resume();t.el.play().catch(()=>{});}
 stopTrack(t){if(!t.el)return;t.el.pause();try{t.el.currentTime=this.trackOffset(t);}catch{}t.started=false;}
 // Operator trigger (button / number key): play restarts from the offset.
 trigger(id,action='play'){const t=this.tracks.get(id);if(!t?.el)throw new Error('오디오 트랙이 아직 준비되지 않았습니다.');if(action==='stop')this.stopTrack(t);else{t.fired=true;this.startTrack(t);}}
 fireCueTracks(){for(const t of this.tracks.values())if(t.spec.start==='cue'&&!t.fired){t.fired=true;this.startTrack(t);}}
 resumeTracks(){for(const t of this.tracks.values())if(t.started&&t.el?.paused&&!t.el.ended){loopAudio().resume();t.el.play().catch(()=>{});}}
 pauseTracks(){for(const t of this.tracks.values())if(t.el&&!t.el.paused)t.el.pause();}
 // Delayed tracks count video play time (paused time does not count).
 advanceClock(now){
  const dt=this.lastTick==null?0:Math.min(.25,(now-this.lastTick)/1000);this.lastTick=now;this.playClock+=dt;
  for(const t of this.tracks.values())if(t.spec.start==='delay'&&!t.fired&&t.el&&this.playClock>=(t.spec.delay||0)){t.fired=true;this.startTrack(t);}
 }
 // v0.15.2 "앞 큐에서 이어서": a track with carry takes over the still-playing
 // element of the same file from an on-air deck (normally the cue it replaces),
 // so the BGM runs on while only the picture changes. The audio parts are
 // swapped, so the old deck keeps this deck's unused preload and disposes it.
 // If that file was already started there but is stopped or ended, this cue
 // does not restart it (it can still be played by hand).
 adoptTracks(decks){
  const moved=[];
  for(const t of this.tracks.values()){
   if(!t.spec.carry||!t.el)continue;
   for(const d of decks){
    if(!d||d===this||d.disposed)continue;
    const o=[...d.tracks.values()].find(o=>o.el&&o.fired&&o.spec.mediaId===t.spec.mediaId&&!moved.some(m=>m.o===o));
    if(!o)continue;
    if(o.el.paused||o.el.ended){t.fired=true;moved.push({d,o,t,swapped:false});break;}
    const oc=!!o.carried;swapTrackAudio(t,this,o,d);t.fired=true;o.fired=false;t.carried=true;o.carried=false;
    t.gain.gain.__raonTarget=undefined;rampTo(t.gain.gain,this.trackLevel(t),.4);moved.push({d,o,t,swapped:true,oc});break;
   }
  }
  return moved;
 }
 // Undo adoptTracks (cue change cancelled): the BGM goes back to its deck.
 returnTracks(moved){
  for(const {d,o,t,swapped,oc} of moved.reverse()){
   t.fired=false;if(!swapped||d.disposed||this.disposed)continue;
   swapTrackAudio(t,this,o,d);o.fired=true;t.carried=false;o.carried=oc;if(o.gain)o.gain.gain.__raonTarget=undefined;if(o.gain)o.gain.gain.value=d.trackLevel(o);if(t.el&&!t.el.paused)t.el.pause();
  }
 }
 disposeTrack(t){const a=t.el;t.router?.disconnect();t.src?.disconnect();t.gain?.disconnect();t.el=null;if(a){a.pause();a.removeAttribute('src');a.load();}}
 tracksState(){return [...this.tracks.values()].map(t=>({id:t.spec.id,name:t.media?.name||'오디오',kind:t.spec.kind,start:t.spec.start,delay:t.spec.delay||0,loaded:!!t.el,playing:!!t.el&&!t.el.paused,ended:!!t.el?.ended,fired:!!t.fired,time:t.el?.currentTime||0,duration:Number.isFinite(t.el?.duration)?t.el.duration:0,volume:t.spec.volume??1,loop:!!t.spec.loop,channels:t.spec.channels||[],carry:!!t.spec.carry}));}
 // Live edits from the operator apply without re-preparing: name, auto,
 // dissolve, colour and audio tracks (new files load in the background).
 updateCue(c){
  if(!c||c.id!==this.cue.id)return;for(const k of ['name','auto','blackBefore','saturation','brightness','volume','trackVolume','fadeIn','fadeOut','zoom','x','y'])this.cue[k]=c[k];
  this.cue.tracks=(c.tracks||[]).map(t=>({...t}));this.syncTracks(this.cue.tracks).catch(e=>this.onTrackError?.(e));
 }
 get fade(){return (this.fadeStart==null?1:Math.max(0,1-(performance.now()-this.fadeStart)/this.fadeDuration))*this.edgeFade;}
 startFade(seconds){this.fadeStart=performance.now();this.fadeDuration=Math.max(1,seconds*1000);if(this.fader)rampTo(this.fader.gain,0,seconds);}
 cancelFade(){this.fadeStart=null;if(this.fader)rampTo(this.fader.gain,1,.05);}
 // ---- picture ----
 async load(){
  if(this.media.missing||!this.media.url)throw new Error('미디어 파일이 누락되었습니다. 다시 연결해 주세요.');
  await this.syncTracks(this.cue.tracks||[],{strict:true});
  if(this.looping){
   const fps=Math.min(this.media.fps||30,this.outputFps===30?30:60),frames=Math.max(1,Math.round((this.out-this.in)*fps)),bytes=(this.media.width||0)*(this.media.height||0)*4*frames;
   if(!(bytes>0&&bytes<=MEMORY_LOOP_LIMIT))return this.loadStream();
   const lease=await acquireLoop(this.media,{...this.cue,in:this.in,out:this.out},this.outputFps);
   if(this.disposed){lease.release();throw new Error('준비가 취소되었습니다.');}
   this.lease=lease;this.cache=lease.cache;this.in=this.cache.start;this.out=this.in+this.cache.duration;
   this.element=document.createElement('video');this.element.muted=true;
   this.offset=0;this.ready=true;this.updateFrame(0);return this;
  }
  if(this.media.kind==='image'){
   const image=new Image();image.crossOrigin='anonymous';const waiting=waitEvent(image,'load');image.src=this.media.url;this.element=image;await waiting;this.imageTime=this.in;
  }else{
   const v=this.makeVideo();this.element=v;
   const metadata=waitEvent(v,'loadedmetadata');v.src=this.media.url;v.load();await metadata;
   // Route the element through Web Audio so 5.1 tracks reach a 6-channel
   // destination (and the selected device) instead of the default stereo sink.
   if(this.media.hasAudio!==false){const c=loopAudio();this.elementSource=c.createMediaElementSource(v);this.gain=c.createGain();this.gain.gain.value=0;this.elementSource.connect(this.gain).connect(this.ensureFader());}
   this.out=this.out>this.in?Math.min(this.out,v.duration):v.duration;
   if(this.in>=v.duration||this.out<=this.in)throw new Error('IN / OUT 구간이 영상 길이를 벗어났습니다.');
   if(this.in>0)await seekTo(v,this.in);await warm(v);
   if(v.readyState<2)await waitEvent(v,'loadeddata');
  }
  if(this.disposed)throw new Error('준비가 취소되었습니다.');this.ready=true;return this;
 }
 makeVideo(){const v=document.createElement('video');v.crossOrigin='anonymous';v.preload='auto';v.playsInline=true;v.muted=true;v.disablePictureInPicture=true;return v;}
 // Streaming loop: decoder A plays IN→OUT while decoder B waits, paused on
 // the IN frame. At the end of the range B takes over and A seeks back to IN.
 async loadStream(){
  const open=async()=>{const v=this.makeVideo();const meta=waitEvent(v,'loadedmetadata');v.src=this.media.url;v.load();await meta;return v;};
  this.element=await open();this.standby=await open();const a=this.element,b=this.standby;
  this.out=this.out>this.in?Math.min(this.out,a.duration):a.duration;
  if(this.in>=a.duration||this.out<=this.in)throw new Error('반복 IN / OUT 구간이 영상 길이를 벗어났습니다.');
  await Promise.all([seekTo(a,this.in),seekTo(b,this.in)]);await Promise.all([warm(a),warm(b)]);
  if(this.media.hasAudio!==false){const c=loopAudio();this.gain=c.createGain();this.gain.gain.value=0;this.gain.connect(this.ensureFader());this.streamSources=[a,b].map(v=>{const s=c.createMediaElementSource(v);s.connect(this.gain);return s;});}
  this.stream=true;this.frameDur=1/Math.max(1,this.media.fps||30);this.cycle=0;
  if(this.disposed)throw new Error('준비가 취소되었습니다.');this.ready=true;return this;
 }
 swap(){
  const next=this.standby,prev=this.element;if(!next||!this.playing)return;
  next.muted=prev.muted;next.play().catch(()=>{});
  this.element=next;this.standby=prev;this.swaps++;this.cycle=this.swaps;
  prev.pause();seekTo(prev,this.in).catch(()=>{});
 }
 // AudioContext.currentTime advances in device-sized blocks on some Windows
 // outputs. Use the monotonic render clock for video instead of quantizing
 // a 60fps picture to those blocks.
 get elapsed(){return this.offset+(this.playing?Math.max(0,(performance.now()-this.visualEpoch)/1000)*this.rate:0);}
 get time(){return this.cache?this.in+(this.elapsed%this.cache.duration):this.media.kind==='image'?this.imageTime:this.element?.currentTime||0;}
 get width(){return this.cache?.width||this.element?.videoWidth||this.element?.naturalWidth||1;}
 get height(){return this.cache?.height||this.element?.videoHeight||this.element?.naturalHeight||1;}
 get renderSource(){return this.frame||this.element;}
 get renderKey(){return this.cache?this.frameIndex:this.media.kind==='image'?'image':this.stream?this.swaps+':'+this.element.currentTime:this.element.currentTime;}
 setMuted(muted){if(this.element)this.element.muted=muted;if(this.standby)this.standby.muted=muted;this.muted=muted;const v=this.videoLevel;for(const g of [this.gain,this.loopGain])if(g){g.gain.cancelScheduledValues(0);g.gain.value=v;g.gain.__raonTarget=v;}}
 updateFrame(absolute){
  const index=absolute%this.cache.frames;
  if(index!==this.frameIndex){this.frame=this.cache.framesData[index];this.frameIndex=index;}
  this.absoluteFrame=absolute;this.cycle=Math.floor(absolute/this.cache.frames);
 }
 viewSource(){
  if(!this.cache)return this.element;
  if(!this.view){this.view=new OffscreenCanvas(this.width,this.height);this.viewContext=this.view.getContext('2d');}
  if(this.viewIndex!==this.frameIndex){this.viewContext.clearRect(0,0,this.width,this.height);this.viewContext.drawImage(this.frame,0,0);this.viewIndex=this.frameIndex;}return this.view;
 }
 async play(muted=true){
  if(!this.ready||this.disposed)return;
  const serial=++this.playSerial;
  if(this.cache){
   if(this.playing){this.setMuted(muted);this.resumeTracks();return;}
   const context=loopAudio();await context.resume();if(this.disposed||serial!==this.playSerial)return;
   this.audioEpoch=context.currentTime;this.visualEpoch=performance.now();this.playing=true;this.ended=false;this.lastTick=null;this.setMuted(muted);
   this.startLoopAudio(muted);
   // Audio tracks are independent of the picture loop: they keep running across wraps.
   this.fireCueTracks();this.resumeTracks();
   return;
  }
  this.playing=true;this.ended=false;this.lastTick=null;this.started=performance.now()-this.imageTime*1000;if(this.media.kind!=='image'){if(this.gain)await loopAudio().resume();this.setMuted(muted);await this.element.play();}
  if(!this.disposed&&serial===this.playSerial){this.fireCueTracks();this.resumeTracks();}
 }
 startLoopAudio(muted=this.muted){
  if(!this.cache?.audio)return;const context=loopAudio(),source=context.createBufferSource(),gain=context.createGain();
  source.buffer=this.cache.audio;source.loop=true;source.loopEnd=this.cache.duration;source.playbackRate.value=this.rate;gain.gain.value=muted?0:this.edgeFade*Math.max(0,Math.min(2,(this.cue.volume??100)/100));
  source.connect(gain).connect(this.ensureFader());source.start(context.currentTime,this.offset%this.cache.duration);this.audioSource=source;this.loopGain=gain;
 }
 stopLoopAudio(){this.audioSource?.stop();this.audioSource?.disconnect();this.loopGain?.disconnect();this.audioSource=null;this.loopGain=null;}
 // Playback speed of the picture (and its own audio). Audio tracks keep normal speed.
 get rate(){return this._rate||1;}
 setRate(r){
  r=Math.min(2,Math.max(.25,Number(r)||1));
  if(this.cache){if(this.playing){this.offset=this.elapsed;this.visualEpoch=performance.now();}this._rate=r;if(this.audioSource)this.audioSource.playbackRate.value=r;return r;}
  this._rate=r;for(const v of [this.element,this.standby])if(v instanceof HTMLMediaElement){v.preservesPitch=true;v.playbackRate=r;}return r;
 }
 // Jump to a time inside IN–OUT while on air (or paused).
 seek(t){
  if(!this.ready||this.disposed)return;t=Math.min(this.out-.02,Math.max(this.in,Number(t)||0));
  if(this.cache){const rel=t-this.in;this.offset=rel;if(this.playing){this.visualEpoch=performance.now();this.stopLoopAudio();this.startLoopAudio();}const f=Math.floor(rel*this.cache.fps);this.absoluteFrame=f-1;this.updateFrame(f);return;}
  if(this.media.kind==='image'){this.imageTime=t;this.started=performance.now()-t*1000;return;}
  this.element.currentTime=t;
  // A once-cue holding its last frame plays on from the new position.
  if(this.ended){this.ended=false;this.play(this.muted).catch(()=>{});}
 }
 // keepAudio: a once-cue reaching its end holds the last frame while its audio tracks continue.
 pause(keepAudio=false){++this.playSerial;if(this.cache&&this.playing)this.offset=this.elapsed;this.playing=false;this.lastTick=null;this.stopLoopAudio();if(this.media.kind!=='image')this.element?.pause();if(!keepAudio)this.pauseTracks();}
 tick(now){
  if(!this.ready||!this.playing)return false;
  this.advanceClock(now);
  if(this.cache){
   const target=Math.floor(this.elapsed*this.cache.fps+1e-7);
   // Preserve frame order through the wrap even if a timer is a little late.
   // The render scheduler catches up with short ticks rather than dropping a
   // cached end/start frame. Sustained overload is reported, not hidden.
   const frame=this.rate>1?Math.max(target,this.absoluteFrame):Math.min(target,this.absoluteFrame+1);this.behindFrames=target-frame;
   if(this.behindFrames/this.cache.fps>.25){
    this.overloadSince??=performance.now();
    if(performance.now()-this.overloadSince>=1000){this.offset=this.absoluteFrame/this.cache.fps;this.visualEpoch=performance.now();this.behindFrames=0;this.overloadSince=null;throw new Error('반복 출력의 250ms 이상 지연이 1초간 지속되었습니다. 출력 해상도나 레이어 부하를 줄이세요.');}
   }else this.overloadSince=null;
   this.updateFrame(frame);return false;
  }
  if(this.stream){
   // Whole clip: swap when the decoder reports the end (last frame shown for its
   // full time). Section: swap halfway through the last frame of the range.
   const v=this.element,whole=this.out>=v.duration-.001;
   if(v.ended||(!whole&&v.currentTime>=this.out-this.frameDur*.5))this.swap();
   return false;
  }
  if(this.media.kind==='image')this.imageTime=(now-this.started)/1000;
  const t=this.time;
  if(t>=this.out-0.012||this.element?.ended){
   if(this.cue.mode!=='once'){
    if(this.media.kind==='image'){this.imageTime=this.in;this.started=now-this.in*1000;}
    else throw new Error('반복 영상이 준비되지 않았습니다. 큐를 다시 준비하세요.');return false;
   }
   this.pause(true);this.ended=true;return true;
  }return false;
 }
 dispose(){
  const tracks=[...this.tracks.values()],nodes=[this.elementSource,...(this.streamSources||[]),this.gain,this.fader].filter(Boolean),standby=this.standby,audible=tracks.some(t=>t.el&&!t.el.paused);
  this.disposed=true;this.pause(true);this.onDispose?.();this.onDispose=null;this.frame=null;this.lease?.release();this.lease=null;this.cache=null;this.view=null;this.viewContext=null;
  for(const v of [this.element,standby])if(v instanceof HTMLVideoElement){v.removeAttribute('src');v.load();}
  this.element=null;this.standby=null;this.streamSources=null;this.elementSource=null;this.gain=null;this.tracks.clear();
  // Audio tracks end when their cue is replaced. A 30ms ramp avoids a click on the cut.
  if(this.fader)rampTo(this.fader.gain,0,.03);this.fader=null;
  const finish=()=>{for(const t of tracks)this.disposeTrack(t);for(const n of nodes)n.disconnect();};
  if(audible)setTimeout(finish,60);else finish();
 }
}
export class Compositor {
 gpuMemory(){return {reserved:this.gpuReserved||0,budget:2*1024**3,entries:this.loopTextures?.size||0};}
 async prime(deck,yieldFrame,cancelled){
  if(!deck.cache)return;
  this.loopTextures??=new Map();let entry=this.loopTextures.get(deck.cache);
  if(!entry){
   const bytes=deck.width*deck.height*4*deck.cache.frames;
   if((this.gpuReserved||0)+bytes>this.gpuMemory().budget)throw new Error('고속 반복 GPU 캐시 합계가 2 GiB를 초과합니다. 구간을 줄이거나 30fps로 준비하세요.');
   entry={bytes,owners:new Set(),textures:[],ready:false};this.loopTextures.set(deck.cache,entry);this.gpuReserved=(this.gpuReserved||0)+bytes;
  }
  const cache=deck.cache;entry.owners.add(deck);
  deck.onDispose=()=>{entry.owners.delete(deck);if(!entry.owners.size){for(const t of entry.textures)this.gl.deleteTexture(t);this.loopTextures.delete(cache);this.gpuReserved-=entry.bytes;}};
  if(!entry.promise)entry.promise=(async()=>{
   const gl=this.gl;
   for(const frame of cache.framesData){
    if(cancelled()||this.lost)throw new Error('고속 반복 준비가 취소되었습니다.');
    const tex=gl.createTexture();entry.textures.push(tex);gl.bindTexture(gl.TEXTURE_2D,tex);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,frame);
    // Spread upload work across presentation ticks; never upload a complete
    // 1080p60 loop in one task while another layer is on air.
    await yieldFrame();
   }
   // A fixed number of presentation ticks does not establish GPU completion.
   // Poll a submitted fence with a zero timeout; keep presenting while the
   // upload batch is pending, then validate without waiting for that batch.
   if(this.webgl2){
    const fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
    if(!fence)throw new Error('고속 반복 GPU 완료 확인을 시작하지 못했습니다.');
    gl.flush();const deadline=performance.now()+30000;
    try{for(;;){
     if(cancelled()||this.lost)throw new Error('고속 반복 준비가 취소되었습니다.');
     const state=gl.clientWaitSync(fence,0,0);
     if(state===gl.ALREADY_SIGNALED||state===gl.CONDITION_SATISFIED)break;
     if(state===gl.WAIT_FAILED)throw new Error('고속 반복 GPU 완료 확인에 실패했습니다.');
     if(performance.now()>deadline)throw new Error('고속 반복 GPU 준비 시간이 초과되었습니다.');
     await yieldFrame();
    }}finally{gl.deleteSync(fence);}
   }else{await yieldFrame();await yieldFrame();}
   if(cancelled()||this.lost)throw new Error('고속 반복 준비가 취소되었습니다.');
   if(gl.getError()!==gl.NO_ERROR)throw new Error('고속 반복 GPU 프레임을 준비하지 못했습니다. GPU 메모리나 구간 크기를 확인하세요.');
   entry.ready=true;
  })();
  await entry.promise;
 }
 constructor(canvas){
  this.metrics={allocations:0,updates:0,maxUploadMs:0,maxDrawMs:0,slowCalls:[]};this.canvas=canvas;const options={alpha:false,premultipliedAlpha:false,preserveDrawingBuffer:true,antialias:false,powerPreference:'high-performance'},gl=canvas.getContext('webgl2',options)||canvas.getContext('webgl',options);this.webgl2=!!gl?.fenceSync;
  if(!gl)throw new Error('WebGL GPU 합성을 시작할 수 없습니다. GPU 드라이버를 확인해 주세요.');this.gl=gl;this.textures=new Map();
  const compile=(type,source)=>{const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(s));return s;};
  const program=gl.createProgram();gl.attachShader(program,compile(gl.VERTEX_SHADER,this.webgl2?'#version 300 es\nin vec2 p;in vec2 uv;out vec2 v;uniform vec4 rect;void main(){gl_Position=vec4(p*rect.zw+rect.xy,0.,1.);v=uv;}':'attribute vec2 p;attribute vec2 uv;varying vec2 v;uniform vec4 rect;void main(){gl_Position=vec4(p*rect.zw+rect.xy,0.,1.);v=uv;}'));
  gl.attachShader(program,compile(gl.FRAGMENT_SHADER,this.webgl2?'#version 300 es\nprecision mediump float;in vec2 v;uniform sampler2D tex;uniform float opacity;uniform float saturation;uniform float brightness;uniform float planar;uniform float hasAlpha;uniform sampler2D planeU;uniform sampler2D planeV;uniform sampler2D planeA;out vec4 frag;void main(){vec4 c=texture(tex,v);if(planar>0.5){float y=(c.r-16./255.)*255./219.;float u=(texture(planeU,v).r-128./255.)*255./224.;float w=(texture(planeV,v).r-128./255.)*255./224.;c=vec4(y+1.5748*w,y-0.187324*u-0.468124*w,y+1.8556*u,hasAlpha>0.5?texture(planeA,v).r:1.);}float lum=dot(c.rgb,vec3(.2126,.7152,.0722));c.rgb=mix(vec3(lum),c.rgb,saturation)*brightness;frag=vec4(c.rgb,c.a*opacity);}':'precision mediump float;varying vec2 v;uniform sampler2D tex;uniform float opacity;uniform float saturation;uniform float brightness;uniform float planar;uniform float hasAlpha;uniform sampler2D planeU;uniform sampler2D planeV;uniform sampler2D planeA;void main(){vec4 c=texture2D(tex,v);if(planar>0.5){float y=(c.r-16./255.)*255./219.;float u=(texture2D(planeU,v).r-128./255.)*255./224.;float w=(texture2D(planeV,v).r-128./255.)*255./224.;c=vec4(y+1.5748*w,y-0.187324*u-0.468124*w,y+1.8556*u,hasAlpha>0.5?texture2D(planeA,v).r:1.);}float lum=dot(c.rgb,vec3(.2126,.7152,.0722));c.rgb=mix(vec3(lum),c.rgb,saturation)*brightness;gl_FragColor=vec4(c.rgb,c.a*opacity);}'));gl.linkProgram(program);if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(program));gl.useProgram(program);this.program=program;
  const buffer=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,0,0,1,-1,1,0,-1,1,0,1,-1,1,0,1,1,-1,1,0,1,1,1,1]),gl.STATIC_DRAW);
  const pos=gl.getAttribLocation(program,'p'),uv=gl.getAttribLocation(program,'uv');gl.enableVertexAttribArray(pos);gl.vertexAttribPointer(pos,2,gl.FLOAT,false,16,0);gl.enableVertexAttribArray(uv);gl.vertexAttribPointer(uv,2,gl.FLOAT,false,16,8);
  this.planarUniform=gl.getUniformLocation(program,'planar');this.alphaUniform=gl.getUniformLocation(program,'hasAlpha');for(let n=1;n<4;n++)gl.uniform1i(gl.getUniformLocation(program,['','planeU','planeV','planeA'][n]),n);this.rect=gl.getUniformLocation(program,'rect');this.opacity=gl.getUniformLocation(program,'opacity');this.saturationU=gl.getUniformLocation(program,'saturation');this.brightnessU=gl.getUniformLocation(program,'brightness');gl.uniform1f(this.saturationU,1);gl.uniform1f(this.brightnessU,1);gl.uniform1i(gl.getUniformLocation(program,'tex'),0);gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,true);gl.pixelStorei(gl.UNPACK_ALIGNMENT,1);gl.enable(gl.BLEND);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);gl.clearColor(0,0,0,1);
  this.maxTexture=gl.getParameter(gl.MAX_TEXTURE_SIZE);canvas.addEventListener('webglcontextlost',e=>{e.preventDefault();this.lost=true;});
 }
 render(decks,layers,master){
  const gl=this.gl;if(this.lost)throw new Error('GPU 컨텍스트가 중단되었습니다. 앱을 다시 실행해 주세요.');
  // Output workers pass plain frame records without a fade; treat as fully visible.
  const fades=decks.map(d=>Number.isFinite(d?.fade)?d.fade:1),colors=decks.map(d=>[Number.isFinite(d?.saturation)?d.saturation:1,Number.isFinite(d?.brightness)?d.brightness:1]),transforms=decks.map(d=>d?.cueTransform||null),config=JSON.stringify([master.width,master.height,layers,fades,colors,transforms]);
  if(this.previousConfig===config&&this.previousDecks?.length===decks.length&&this.previousDecks.every((d,i)=>d===decks[i]&&this.previousKeys[i]===d?.renderKey))return;
  this.previousConfig=config;this.previousDecks=[...decks];this.previousKeys=decks.map(d=>d?.renderKey);this.revision=(this.revision||0)+1;
  gl.viewport(0,0,this.canvas.width,this.canvas.height);gl.clear(gl.COLOR_BUFFER_BIT);
  const live=new Set(decks.filter(Boolean));for(const [d,t] of this.textures){if(!live.has(d)){if(!t.external){gl.deleteTexture(t.tex);for(const tex of t.extraPlanes||[])gl.deleteTexture(tex);}this.textures.delete(d);}}
  decks.forEach((deck,i)=>{
   const layer=layers[i],opacity=layer?.opacity*fades[i];if(!deck?.ready||!deck.element||!layer.enabled||!(opacity>0))return;
   const gpu=this.loopTextures?.get(deck.cache);
   let rec=this.textures.get(deck);if(gpu?.ready){if(!rec){rec={external:true};this.textures.set(deck,rec);}rec.tex=gpu.textures[deck.frameIndex];rec.key=deck.renderKey;rec.hasFrame=true;}
   if(!rec){const tex=gl.createTexture();rec={tex,key:null,hasFrame:false};this.textures.set(deck,rec);gl.bindTexture(gl.TEXTURE_2D,tex);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);}
   gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,rec.tex);
   const image=deck.media.kind==='image',key=deck.renderKey;
   if(rec.key!==key&&(deck.cache||image||!deck.element.seeking&&deck.element.readyState>=2)){
    const uploadAt=performance.now();let operation='texImage2D';
    try{
     if(deck.uploadPlanar){
      operation='planarBufferUpload';const p=deck.uploadPlanar;rec.extraPlanes??=[];const format=this.webgl2?gl.RED:gl.LUMINANCE,internal=this.webgl2?gl.R8:gl.LUMINANCE;
      p.planes.forEach((plane,n)=>{let tex=n===0?rec.tex:rec.extraPlanes[n-1];if(!tex){tex=gl.createTexture();rec.extraPlanes[n-1]=tex;gl.activeTexture(gl.TEXTURE0+n);gl.bindTexture(gl.TEXTURE_2D,tex);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);}
       gl.activeTexture(gl.TEXTURE0+n);gl.bindTexture(gl.TEXTURE_2D,tex);const data=p.bytes.subarray(plane.offset,plane.offset+plane.width*plane.height);if(rec.planarSize===p.size){gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,plane.width,plane.height,format,gl.UNSIGNED_BYTE,data);this.metrics.updates++;}else{gl.texImage2D(gl.TEXTURE_2D,0,internal,plane.width,plane.height,0,format,gl.UNSIGNED_BYTE,data);this.metrics.allocations++;}});rec.planarSize=p.size;rec.width=deck.width;rec.height=deck.height;gl.activeTexture(gl.TEXTURE0);
     }else if(rec.width===deck.width&&rec.height===deck.height&&!rec.planarSize){operation='texSubImage2D';gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,gl.RGBA,gl.UNSIGNED_BYTE,deck.renderSource);this.metrics.updates++;}
     else{gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,deck.renderSource);rec.width=deck.width;rec.height=deck.height;rec.planarSize=null;this.metrics.allocations++;}
     rec.key=key;rec.hasFrame=true;this.lastError=null;
    }catch(e){this.previousConfig=null;this.lastError=e.message;return;}
    finally{const ms=performance.now()-uploadAt;this.metrics.maxUploadMs=Math.max(this.metrics.maxUploadMs,ms);if(ms>20){this.metrics.slowCalls.push({operation,ms,at:uploadAt});if(this.metrics.slowCalls.length>30)this.metrics.slowCalls.shift();}}
   }
   if(!rec.hasFrame)return;
   const W=master.width,H=master.height;let rw=W,rh=H;
   if(layer.w>0&&layer.h>0){rw=layer.w;rh=layer.h;}else if(layer.fit!=='stretch'){const scale=layer.fit==='cover'?Math.max(W/deck.width,H/deck.height):Math.min(W/deck.width,H/deck.height);rw=deck.width*scale;rh=deck.height*scale;}
   const tf=transforms[i]||{x:0,y:0,zoom:1};
   gl.uniform4f(this.rect,(layer.x+tf.x)*2/W,-(layer.y+tf.y)*2/H,rw/W*layer.scale*tf.zoom,rh/H*layer.scale*tf.zoom);gl.uniform1f(this.opacity,opacity);gl.uniform1f(this.saturationU,Number.isFinite(deck.saturation)?deck.saturation:1);gl.uniform1f(this.brightnessU,Number.isFinite(deck.brightness)?deck.brightness:1);gl.uniform1f(this.planarUniform,deck.uploadPlanar?1:0);gl.uniform1f(this.alphaUniform,deck.uploadPlanar?.planes.length===4?1:0);for(let n=1;n<4;n++){gl.activeTexture(gl.TEXTURE0+n);gl.bindTexture(gl.TEXTURE_2D,rec.extraPlanes?.[n-1]||rec.tex);}gl.activeTexture(gl.TEXTURE0);const drawAt=performance.now();gl.drawArrays(gl.TRIANGLES,0,6);const ms=performance.now()-drawAt;this.metrics.maxDrawMs=Math.max(this.metrics.maxDrawMs,ms);if(ms>20){this.metrics.slowCalls.push({operation:'drawArrays',ms,at:drawAt});if(this.metrics.slowCalls.length>30)this.metrics.slowCalls.shift();}
  });
 }
}
export class PlaybackEngine {
 constructor(pgm,pvw,layers,output){this.layers=layers;this.output=output;this.pgm=new Compositor(pgm);this.pvw=new Compositor(pvw);this.active=Array(4).fill(null);this.prepared=null;this.token=0;this.frames=0;this.fps=0;this.last=0;this.fpsAt=performance.now();this.running=false;this.onEnd=()=>{};this.onError=()=>{};}
 assertGPU(){if(this.contextError||this.pgm.lost||this.pvw.lost||this.pgm.gl.isContextLost()||this.pvw.gl.isContextLost())throw new Error('GPU 컨텍스트가 중단되었습니다. 앱을 다시 실행해 주세요.');}
 disposeRetired(){for(const old of this.retired||[])old.dispose();this.retired=[];}
 async prepare(cue,media,mediaFor=()=>null){
  this.assertGPU();
  const token=++this.token;if(this.prepared){this.prepared.dispose();this.prepared=null;}
  const deck=new Deck(media,cue,this.output.fps,mediaFor);deck.onTrackError=e=>this.onTrackError?.(e);
  try{await deck.load();if(token!==this.token){deck.dispose();return false;}await this.pgm.prime(deck,()=>new Promise(resolve=>(this.presentationWaiters??=[]).push(resolve)),()=>token!==this.token);if(token!==this.token){deck.dispose();return false;}this.prepared=deck;return true;}catch(e){deck.dispose();if(token===this.token)throw e;return false;}
 }
 clearPreview(){++this.token;this.prepared?.dispose();this.prepared=null;}
 async go(){
  this.assertGPU();
  const next=this.prepared;if(!next?.ready)throw new Error('다음 큐가 준비되지 않았습니다.');
  const generation=this.generation||0,cancelled=()=>generation!==(this.generation||0)||this.prepared!==next||next.disposed;
  const cancelError=()=>Object.assign(new Error('정지 또는 프로젝트 변경으로 큐 전환을 취소했습니다.'),{code:'PLAYBACK_CANCELLED'});
  // Black dissolve before this cue: the picture (and its audio/BGM) on the
  // target layer fades to black while it keeps looping, then this cue cuts in.
  const outgoing=this.active[next.cue.layer],dissolve=Math.min(30,Math.max(0,Number(next.cue.blackBefore)||0));
  // Carried BGM moves to the new cue first, so a black dissolve does not fade it.
  const carried=next.adoptTracks([outgoing,...this.active.filter(d=>d&&d!==outgoing)]);
  try{
  next.onAir=true;
  if(outgoing&&dissolve>0&&outgoing.fade>0){
   this.transition={layer:next.cue.layer,seconds:dissolve,started:Date.now(),cue:next.cue.id};outgoing.startFade(dissolve);
   try{
    while(outgoing.fade>0){if(cancelled()||outgoing.disposed)throw cancelError();await this.nextPresentation();}
    await this.nextPresentation();if(cancelled()||outgoing.disposed)throw cancelError();
   }catch(e){if(!outgoing.disposed)outgoing.cancelFade();throw e;}
   finally{this.transition=null;}
  }
  await next.play(this.layers[next.cue.layer].mute);
  try{this.assertGPU();}catch(e){next.pause();outgoing?.cancelFade();throw e;}
  if(cancelled()){next.pause();if(outgoing&&!outgoing.disposed)outgoing.cancelFade();throw cancelError();}
  this.applyCanvas(this.canvasFor(next));
  const old=this.active[next.cue.layer];this.active[next.cue.layer]=next;this.prepared=null;this.running=true;
  // Release the old decoder only after the newly active deck has been rendered.
  if(old)(this.retired??=[]).push(old);return next;
  }catch(e){next.onAir=false;next.returnTracks(carried);throw e;}
 }
 hold(){this.generation=(this.generation||0)+1;this.active.forEach(d=>d?.pause());this.prepared?.pause();for(const old of this.retired||[])old.pause();this.running=false;}
 nextPresentation(){return new Promise(resolve=>(this.presentationWaiters??=[]).push(resolve));}
 resume(){this.assertGPU();this.active.forEach((d,i)=>{if(!d)return;if(!d.ended&&!d.fadedOut)d.play(this.layers[i].mute).catch(e=>this.onError(e));else d.resumeTracks();});this.running=true;}
 // v0.15.3 페이드 아웃: every on-air layer fades to black over its cue's 페이드 아웃
 // time (2 s if not set) and stops; tracks marked "페이드 아웃 후에도 계속" go on.
 fadeOutAll(){let n=0,longest=0;for(const d of this.active){if(!d||d.fadedOut||d.manualFadeAt!=null)continue;const s=Number(d.cue.fadeOut)>0?Number(d.cue.fadeOut):2;d.startManualFade(s);n++;longest=Math.max(longest,s);}return {layers:n,seconds:longest};}
 black(){this.generation=(this.generation||0)+1;this.prepared?.pause();this.active.forEach(d=>d?.dispose());this.active.fill(null);this.disposeRetired();this.running=false;}
 // Auto canvas (default): like an ordinary player, the composition takes the
 // native size of the base picture — the incoming cue when no lower layer is
 // occupied. Overlays on upper layers keep the current canvas. Output windows
 // letterbox the canvas, so a fullscreen output with another aspect gets black bars.
 canvasFor(deck){
  if(!this.output.auto||!deck||this.layers[deck.cue.layer]?.pgm===false||this.active.slice(0,deck.cue.layer).some(Boolean))return null;
  const w=Math.round(deck.width),h=Math.round(deck.height);if(!(w>=16&&h>=16))return null;
  const s=Math.min(1,(this.pgm.maxTexture||16384)/w,(this.pgm.maxTexture||16384)/h);
  return {width:Math.max(64,Math.round(w*s)),height:Math.max(64,Math.round(h*s))};
 }
 get canvas(){return {width:this.pgm.canvas.width,height:this.pgm.canvas.height};}
 applyCanvas(size){
  const c=this.pgm.canvas;if(!size||(c.width===size.width&&c.height===size.height))return;
  c.width=size.width;c.height=size.height;this.pgm.previousConfig=null;this.onCanvas?.(this.canvas);
 }
 resize(output){
  const size=output.auto?this.canvas:{width:output.width,height:output.height},current=this.canvas;
  const changes=size.width!==current.width||size.height!==current.height||output.fps!==this.output.fps;
  if(changes&&this.active.some(Boolean))throw new Error('캔버스 크기를 바꾸기 전에 BLACK으로 정지하세요.');
  if(Math.max(size.width,size.height)>this.pgm.maxTexture)throw new Error('GPU 최대 텍스처 크기를 초과합니다.');
  this.clearPreview();this.output=output;
  if(changes){this.deadline=0;this.frames=0;this.fps=0;this.fpsAt=performance.now();}
  this.applyCanvas(size);
 }
 render(now){
  if(this.pgm.lost||this.pvw.lost){if(!this.contextError){this.contextError=true;this.hold();this.disposeRetired();this.fps=0;this.onError(new Error('GPU 컨텍스트가 중단되었습니다. 앱을 다시 실행해 주세요.'));}}
  else{
  try{
   this.active.forEach(d=>{if(d?.tick(now))this.onEnd(d);d?.applyEdge();});
   // A layer with pgm:false (v0.15) plays only into its own layer output window (PAN).
   const pgmLayers=this.layers.some(l=>l?.pgm===false)?this.layers.map(l=>l?.pgm===false?{...l,enabled:false}:l):this.layers;
   const master=this.canvas;this.pgm.render(this.active,pgmLayers,master);
   const preview=[...this.active];if(this.prepared)preview[this.prepared.cue.layer]=this.prepared;
   // PVW shows the canvas the prepared cue will produce on GO.
   const pvwMaster=(this.prepared&&this.canvasFor(this.prepared))||master,pvwHeight=Math.max(64,Math.round(960*pvwMaster.height/pvwMaster.width));
   if(this.pvw.canvas.width!==960||this.pvw.canvas.height!==pvwHeight){this.pvw.canvas.width=960;this.pvw.canvas.height=pvwHeight;this.pvw.previousConfig=null;}
   this.pvw.render(this.prepared?preview:[],pgmLayers,pvwMaster);
   this.disposeRetired();this.afterPresent?.();
   this.frames++;if(now-this.fpsAt>=1000){this.fps=this.frames*1000/(now-this.fpsAt);this.frames=0;this.fpsAt=now;}
  }catch(e){this.onError(e);this.hold();}
  }
  // RAF is throttled for hidden operator windows. The local render clock must
  // keep driving a separate visible PGM output while the operator minimizes UI.
  for(const resolve of this.presentationWaiters||[])resolve();this.presentationWaiters=[];
  const interval=1000/this.output.fps;this.deadline=(this.deadline||now)+interval;
  if(this.deadline<performance.now()-interval)this.deadline=performance.now()+interval;
  if(this.active.some(d=>d?.playing&&d.behindFrames>0))this.deadline=Math.min(this.deadline,performance.now()+Math.max(1,interval/2));
  this.timer=setTimeout(()=>this.render(performance.now()),Math.max(1,this.deadline-performance.now()));
 }
 source(name){if(name==='pgm')return this.pgm.canvas;if(name==='pvw')return this.pvw.canvas;if(/^layer[0-3]$/.test(name))return this.active[Number(name.at(-1))]?.viewSource()||null;return null;}
}
