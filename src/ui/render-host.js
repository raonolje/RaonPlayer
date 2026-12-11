import {PlaybackEngine} from './engine.js';
import {loopMemory} from './loop-cache.js';
import {audioContext,audioInfo,audioDevices,setAudioSink,channelTest,CHANNEL_NAMES,onAudioChange,audioBus,audioLevels,setChannelLevels,channelLevels} from './audio-out.js';
const engine=new PlaybackEngine(document.getElementById('pgm'),document.getElementById('pvw'),[],{width:1920,height:1080,fps:60});
window.playbackEngine=engine;
let manifest={cues:[],media:[],views:[]},locked=false,sequence=0,preparing=null,autoSerial=0,prepareSerial=0;
const outputPool=[];let poolReady;
const failedOutputs=new Map(),outputs=new Map(),ids=new WeakMap();let nextId=0;
function deck(d){if(!d)return null;if(!ids.has(d))ids.set(d,++nextId);return {uid:ids.get(d),cue:d.cue,media:d.media,ready:d.ready,playing:d.playing,ended:d.ended,time:d.time,frameIndex:d.frameIndex,absoluteFrame:d.absoluteFrame,behindFrames:d.behindFrames,fade:d.fade,fadedOut:!!d.fadedOut,fadingOut:d.manualFadeAt!=null&&!d.fadedOut,onAir:!!d.onAir,in:d.in,out:d.out,rate:d.rate,stream:!!d.stream,tracks:d.tracksState(),audioChannels:d.cache?.audio?.numberOfChannels||d.media.audioChannels||0,cache:d.cache?{frames:d.cache.frames,fps:d.cache.fps,duration:d.cache.duration}:null};}
function snapshot(){return {sequence:++sequence,active:engine.active.map(deck),prepared:deck(engine.prepared),fps:engine.fps,running:engine.running,generation:engine.generation||0,transition:engine.transition,audio:audioInfo()&&{...audioInfo(),levels:audioLevels(),faders:channelLevels()},maxTexture:engine.pgm.maxTexture,memory:{...loopMemory(),gpu:engine.pgm.gpuMemory()},output:engine.output,canvas:engine.canvas,pans:panState(),layerSizes:engine.active.map(d=>d?{width:d.width,height:d.height}:null)};}
// Audio track files are looked up in the synced project, so on-air edits can
// load new tracks without re-preparing the picture.
const mediaFor=id=>manifest.media.find(m=>m.id===id)||null;
const trackMedia=cue=>(cue?.tracks||[]).map(t=>{const m=mediaFor(t.mediaId);return m?[m.id,m.url,!!m.missing]:[t.mediaId,null,true];});
engine.onTrackError=e=>emit('error',e.message);
// Open the shared audio graph at startup so the operator sees the channel
// layout before the first GO, and restore this PC's chosen output device.
audioContext();audioBus();
try{const sink=localStorage.getItem('raon.audioSink');if(sink)setAudioSink(sink).catch(e=>emit('error',e.message+' · 기본 장치로 출력합니다.'));}catch{}
onAudioChange(()=>emit('snapshot',snapshot()));
const emit=(event,data)=>window.native.engineEvent({event,data});
// Canvas follows the on-air video: windowed outputs take the new aspect,
// fullscreen outputs keep the monitor size and letterbox.
engine.onCanvas=size=>{emit('snapshot',snapshot());window.native.fitOutputs(size.width,size.height).catch(()=>{});};
engine.onError=e=>emit('error',e.message);
function assertOutputs(){if(failedOutputs.size)throw new Error('오류가 난 출력 창을 닫고 다시 연 뒤 재개하세요.');}
// Only picture-relevant fields decide whether a READY deck can be reused;
// colour, dissolve, name and audio-track edits are applied live by updateCue.
const prepKey=(cue,media)=>JSON.stringify([cue.id,cue.mediaId,cue.playbackMediaId,cue.layer,cue.in,cue.out,cue.mode,media,trackMedia(cue)]);
async function prepare(cue,media){engine.assertGPU();
 const key=prepKey(cue,media);
 if(preparing?.key===key)return preparing.promise;
 const serial=++prepareSerial;
 if(preparing){await preparing.promise.catch(()=>{});if(serial!==prepareSerial)return false;}
 if(engine.prepared&&prepKey(engine.prepared.cue,engine.prepared.media)===key){engine.prepared.updateCue(cue);return true;}
 const record={key,promise:engine.prepare(cue,media,mediaFor)};preparing=record;
 try{return await record.promise;}finally{if(preparing===record)preparing=null;}
}
async function go(){assertOutputs();const d=await engine.go(),generation=engine.generation||0;
 await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('출력 프레임 대기 시간이 초과되었습니다.')),3000);(engine.presentationWaiters??=[]).push(()=>{clearTimeout(timer);resolve();});});
 if(generation!==(engine.generation||0)||!engine.active.includes(d))throw Object.assign(new Error('정지 또는 프로젝트 변경으로 큐 전환을 취소했습니다.'),{code:'PLAYBACK_CANCELLED'});return d;
}
engine.onEnd=async d=>{
 if(!d.cue.auto||locked)return;
 const serial=autoSerial,generation=engine.generation||0;
 const index=manifest.cues.findIndex(c=>c.id===d.cue.id),cue=index>=0?manifest.cues[index+1]:null;
 if(!cue)return;
 const media=manifest.media.find(m=>m.id===(cue.playbackMediaId||cue.mediaId));
 try{
  if(!await prepare(cue,media))return;
  if(serial!==autoSerial||generation!==(engine.generation||0)||locked||!engine.active.includes(d))return;
  // Recheck the queue after async preparation: deleting/reordering a live cue
  // must not execute an obsolete automatic transition.
  const now=manifest.cues.findIndex(c=>c.id===d.cue.id);
  if(now<0||manifest.cues[now+1]?.id!==cue.id)return;
  await go();emit('auto',{cue,snapshot:snapshot()});
  const next=manifest.cues[now+2],m=next&&manifest.media.find(m=>m.id===(next.playbackMediaId||next.mediaId));
  if(next&&m&&!(next.mode==='pingpong'&&!next.playbackMediaId))void prepare(next,m).catch(e=>emit('error',e.message));
 }catch(e){if(e.code==='PLAYBACK_CANCELLED'||serial!==autoSerial||generation!==(engine.generation||0)||locked)return;emit('error',e.message);}
};
// ---- PAN (v0.15): left/right position of a long layer video in PAN output windows ----
// x follows target with a short time constant (hand jitter and key steps become a glide);
// velocity (fraction per second) moves the target: timed move, held arrow keys.
const pans=Array.from({length:4},()=>({x:0,target:0,velocity:0,tau:.15,uid:null,at:0,until:null}));
const clamp01=v=>Math.max(0,Math.min(1,Number(v)||0));
function stepPans(now){
 pans.forEach((p,i)=>{const d=engine.active[i],uid=d?deck(d).uid:null;
  if(uid!==p.uid){p.uid=uid;p.x=p.target=0;p.velocity=0;p.until=null;}
  const dt=p.at?Math.min(.1,(now-p.at)/1000):0;p.at=now;
  if(p.velocity&&dt){p.target=clamp01(p.target+p.velocity*dt);if((p.velocity>0&&p.target>=(p.until??1))||(p.velocity<0&&p.target<=(p.until??0))){p.target=p.until??p.target;p.velocity=0;p.until=null;}}
  const k=p.tau>0?1-Math.exp(-dt/p.tau):1;p.x+=(p.target-p.x)*k;if(Math.abs(p.target-p.x)<2e-5)p.x=p.target;});
}
const panState=()=>pans.map(p=>({x:p.x,target:p.target,velocity:p.velocity,tau:p.tau}));
const subscribers=new Map();engine.afterPresent=()=>{stepPans(performance.now());for(const [win,render] of subscribers){if(win.closed)subscribers.delete(win);else try{render();}catch{}}};
// One immutable GPU snapshot per composite revision. Output workers receive
// reference-counted clones instead of independent async bitmap copy requests.
const outputSnapshots=new Map();
async function captureOutput(key){
 if(key==='pgm'||key==='pvw'){
  const compositor=engine[key];let entry=outputSnapshots.get(key);
  if(entry?.revision!==compositor.revision){
   const frame=new VideoFrame(compositor.canvas,{timestamp:Math.round(performance.now()*1000)});
   entry?.frame.close();entry={revision:compositor.revision,frame};outputSnapshots.set(key,entry);
  }
  return entry.frame.clone();
 }
 if(/^layer[0-3]$/.test(key)){const d=engine.active[Number(key.at(-1))];if(!d)return null;if(d.cache)return d.frame.clone();return createImageBitmap(d.element);}
 return null;
}
window.playerShared={capture:captureOutput,outputError:(id,message)=>{failedOutputs.set(id,message);engine.hold();engine.onError(new Error(message));},subscribe:(win,render)=>{subscribers.set(win,render);return ()=>subscribers.delete(win);},pan:key=>{const p=pans[Number(key.at(-1))];return p?{x:Math.round(p.x*1e6)/1e6}:null;},frames:()=>engine.active.map(d=>d?.cache?{uid:deck(d).uid,frame:d.absoluteFrame}:null),signature:key=>key==='pgm'?engine.pgm.revision:key==='pvw'?engine.pvw.revision:(()=>{const d=engine.active[Number(key.at(-1))];return d?[deck(d).uid,d.renderKey]:null;})(),source:key=>engine.source(key),views:()=>manifest.views,sourceLabel:key=>({pgm:'PGM',pvw:'PVW',layer0:'레이어 01',layer1:'레이어 02',layer2:'레이어 03',layer3:'레이어 04'}[key]||key),outputFullscreen:(id,full)=>window.native.outputFullscreen(id,full),info:()=>({output:engine.output,fps:engine.fps})};
const methods={
 init:async({layers,output})=>{engine.layers=layers;engine.resize(output);await poolReady;},
 sync:({state,lock})=>{manifest=state;locked=lock;engine.layers=state.layers;const byId=new Map(state.cues.map(c=>[c.id,c]));engine.active.forEach((d,i)=>{d?.setMuted(state.layers[i].mute);d?.updateCue(byId.get(d.cue.id));});engine.prepared?.updateCue(byId.get(engine.prepared.cue.id));},
 prepare:({cue,media})=>prepare(cue,media),
 // Timeline jump and playback speed of an on-air deck.
 seek:({uid,time})=>{const d=engine.active.find(d=>d&&ids.get(d)===uid);if(!d)throw new Error('송출 중인 큐가 아닙니다.');d.seek(time);return d.time;},
 rate:({uid,rate})=>{const d=engine.active.find(d=>d&&ids.get(d)===uid);if(!d)throw new Error('송출 중인 큐가 아닙니다.');return d.setRate(rate);},
 // Manual trigger of an on-air audio track (button or number key).
 track:({uid,trackId,action})=>{const d=engine.active.find(d=>d&&ids.get(d)===uid);if(!d)throw new Error('송출 중인 큐가 아닙니다.');d.trigger(trackId,action);return true;},
 audioInfo:()=>audioInfo(),
 audioDevices:()=>audioDevices(),
 setAudioSink:async({id})=>{const info=await setAudioSink(id);try{if(id)localStorage.setItem('raon.audioSink',id);else localStorage.removeItem('raon.audioSink');}catch{}return info;},
 channelLevels:payload=>setChannelLevels(payload),
 // PAN control: target (0–1, drag), nudge (step), velocity (fraction/s; held keys, timed move to "until"), tau (smoothing s), stop.
 pan:({layer,target,nudge,velocity,until,tau,stop,jump})=>{const p=pans[layer];if(!p)throw new Error('레이어 번호가 잘못되었습니다.');
  if(Number.isFinite(tau))p.tau=Math.max(0,Math.min(1,tau));
  if(stop){p.velocity=0;p.until=null;p.target=p.x;}
  if(Number.isFinite(target)){p.velocity=0;p.until=null;p.target=clamp01(target);}
  if(Number.isFinite(nudge)){p.velocity=0;p.until=null;p.target=clamp01(p.target+nudge);}
  if(Number.isFinite(velocity)){p.velocity=velocity;p.until=Number.isFinite(until)?clamp01(until):null;}
  if(jump){p.x=p.target;}
  return panState()[layer];},
 audioTest:async()=>{const ok=await channelTest((ch,n)=>emit('audioTest',{channel:ch,name:CHANNEL_NAMES[ch],outputChannels:n}));emit('audioTest',{done:true});return ok;},
 go:async()=>deck(await go()),
 hold:()=>{++autoSerial;engine.hold();},resume:()=>{assertOutputs();engine.resume();},
 fadeOut:()=>engine.fadeOutAll(),black:()=>{++autoSerial;engine.black();for(const w of outputs.values())if(!w.closed)w.forceBlack?.();},clearPreview:()=>{++prepareSerial;engine.clearPreview();},
 resize:({output})=>engine.resize(output),
 mute:({uid,muted})=>engine.active.find(d=>ids.get(d)===uid)?.setMuted(muted),
 dispose:({uid})=>{const i=engine.active.findIndex(d=>ids.get(d)===uid);if(i>=0){engine.active[i].dispose();engine.active[i]=null;}},
 stats:()=>snapshot(),
 pixel:({x,y})=>{const p=new Uint8Array(4),gl=engine.pgm.gl;gl.readPixels(x,y,1,1,gl.RGBA,gl.UNSIGNED_BYTE,p);return Array.from(p);},
 openOutput:async({id,source,display,fullscreen,fit,view})=>{engine.assertGPU();
  await poolReady;const entry=outputPool.find(p=>!p.id);if(!entry)throw new Error('독립 출력 창은 최대 10개입니다.');
  entry.id=id;outputs.set(id,entry.w);entry.w.configureOutput({id,source,fit,view});
  try{await window.native.configureOutput(entry.pool,display,fullscreen,true,source==='multiview'?null:engine.canvas);}catch(e){entry.w.disableOutput();entry.id=null;outputs.delete(id);throw e;}return true;
 },
 setOutputFit:({id,fit,view})=>{const w=outputs.get(id);if(!w)throw new Error('출력 창을 찾지 못했습니다.');w.setOutputFit(fit,view);return true;},
 closeOutput:async({id})=>{failedOutputs.delete(id);const p=outputPool.find(p=>p.id===id);if(p){p.w.disableOutput();p.id=null;outputs.delete(id);await window.native.configureOutput(p.pool,null,false,false);emit('outputClosed',id);}},

};
window.native.onEngineCommand(async({id,method,payload})=>{try{if(!Object.hasOwn(methods,method))throw new Error('지원하지 않는 재생 명령');const value=await methods[method](payload||{});window.native.engineReply({id,value,snapshot:snapshot()});}catch(e){window.native.engineReply({id,error:e.message,snapshot:snapshot()});}});
window.native.onOutputClosed(id=>{failedOutputs.delete(id);const p=outputPool.find(p=>p.id===id);if(p){p.w.disableOutput();p.id=null;outputs.delete(id);emit('outputClosed',id);}});
setInterval(()=>{emit('snapshot',snapshot());for(const [id,w] of outputs)if(w.closed){failedOutputs.delete(id);outputs.delete(id);emit('outputClosed',id);}},100);
engine.render(performance.now());
poolReady=(async()=>{for(let i=0;i<10;i++){
 const pool='slot-'+i,u=new URL('player://engine/output.html');u.searchParams.set('output','1');u.searchParams.set('pool',pool);u.searchParams.set('id','idle-'+pool);
 const w=window.open(u.href,'pool-'+pool,'width=960,height=540');if(!w)throw new Error('출력 창을 미리 준비하지 못했습니다.');
 for(let n=0;!w.configureOutput;n++){if(n>1000)throw new Error('출력 창 준비 시간이 초과되었습니다.');await new Promise(r=>setTimeout(r,10));}
 await w.outputReady;outputPool.push({pool,w,id:null});
}})();poolReady.catch(e=>emit('error',e.message));window.native.engineReady();

// At most one thumbnail batch may be capturing, encoding, or waiting for the
// operator. Unchanged sources need no JPEG, and encoding runs off this clock.
let previewWorker,previewBusy=false,previewCredit=true;
const previewKeys=new Map();
// A PAN output window is open on a layer with a video: send its thumbnail every 500 ms.
let panThumbAt=0;
function panThumbLayer(){if(performance.now()-panThumbAt<500)return -1;for(const w of outputs.values()){try{if(w.closed)continue;const q=new URL(w.location.href).searchParams;const m=/^layer([0-3])$/.exec(q.get('source')||'');if(q.get('fit')==='pan'&&m&&engine.active[Number(m[1])]?.ready)return Number(m[1]);}catch{}}return -1;}
const previewStats=window.previewDiagnostics={captured:0,sent:0,errors:0,waiting:0};
window.native.onPreviewCredit(()=>{previewCredit=true;previewStats.waiting=0;});
function startPreviewWorker(){
 const worker=new Worker(new URL('./preview-worker.js',import.meta.url));
 worker.onmessage=({data})=>{previewBusy=false;if(data.error){previewStats.errors++;previewKeys.clear();return;}previewCredit=false;previewStats.waiting=1;previewStats.sent++;window.native.enginePreview(data.images);};
 worker.onerror=()=>{previewStats.errors++;previewBusy=false;worker.terminate();previewWorker=startPreviewWorker();previewKeys.clear();};return worker;
}
previewWorker=startPreviewWorker();
setInterval(async()=>{
 if(previewBusy||!previewCredit)return;
 const keys=['pgm','pvw'].filter(k=>previewKeys.get(k)!==engine[k].revision);
 const panLayer=panThumbLayer();
 if(!keys.length&&panLayer<0)return;previewBusy=true;const bitmaps={},revisions=new Map();
 try{
  if(panLayer>=0){const d=engine.active[panLayer],src=d.cache?d.frame:d.element,w=Math.max(1,d.width),h=Math.max(1,d.height);bitmaps['pan'+panLayer]=await createImageBitmap(src,{resizeWidth:1600,resizeHeight:Math.max(16,Math.round(1600*h/w)),resizeQuality:'medium'});panThumbAt=performance.now();}
  for(const k of keys){const source=engine.source(k);revisions.set(k,engine[k].revision);bitmaps[k]=await createImageBitmap(source,{resizeWidth:480,resizeHeight:Math.max(32,Math.round(480*source.height/source.width)),resizeQuality:'low'});}
  previewWorker.postMessage(bitmaps,Object.values(bitmaps));for(const [k,v] of revisions)previewKeys.set(k,v);previewStats.captured++;
 }catch{for(const bitmap of Object.values(bitmaps))bitmap.close();previewBusy=false;previewStats.errors++;}
},100);
