import {RemoteEngine as PlaybackEngine} from './remote-engine.js';
import {OUTPUT_FITS,OUTPUT_FIT_LABELS,normalizeOutputFit,describeOutputFit} from './output-fit.js';

const $=id=>document.getElementById(id);
const sources=[['pgm','PGM'],['pvw','PVW'],['layer0','레이어 01'],['layer1','레이어 02'],['layer2','레이어 03'],['layer3','레이어 04']];
const fmt=(value=0)=>{const n=Math.max(0,Number(value)||0);return `${String(Math.floor(n/60)).padStart(2,'0')}:${(n%60).toFixed(3).padStart(6,'0')}`;};
const sourceLabel=key=>sources.find(([s])=>s===key)?.[1]||'10뷰 격자';
const uuid=()=>crypto.randomUUID();
const EXTRA_FIELDS=['cueSaturation','cueBrightness','cueBlackBefore'];
const CHANNELS=['L','R','C','LFE','SL','SR'];
const MODE_LABEL={once:'한 번',full:'전체 반복',loop:'구간 반복',pingpong:'핑퐁 ↔'};
const START_LABEL={cue:'큐와 함께',manual:'수동',delay:'지연'};
const channelLabel=n=>!n?'—':n===6?'5.1':n===8?'7.1':n===1?'MONO':n===2?'STEREO':n+'ch';
const initial=()=>({schema:'raon-player/1',name:'새 공연',media:[],cues:[],layers:Array.from({length:4},(_,i)=>({opacity:1,enabled:true,mute:i>0,fit:'contain',x:0,y:0,scale:1})),output:{width:1920,height:1080,fps:60,auto:true},views:Array.from({length:10},(_,i)=>i===0?'pgm':i===1?'pvw':`layer${(i-2)%4}`)});

init().catch(e=>{console.error(e);$('statusMessage').textContent=e.message;$('statusMessage').className='error';});

async function init(){
 let state=initial(),selectedId=null,dirty=false,locked=false,busy=false,transitioning=false,prepareSerial=0,autoPending=false,pendingAuto=null,projectSerial=0,followingAuto=false;
 const ramHeld=new Map();let ramPinnedSig='';
 let environment=await window.native.environment();
 const outputWindows=new Map();
 const engine=new PlaybackEngine($('pgm'),$('pvw'),state.layers,state.output);
 await engine.init();engine.sync(state,locked);
 const selected=()=>state.cues.find(c=>c.id===selectedId);
 const mediaById=id=>state.media.find(m=>m.id===id);
 // Codecs Chromium plays without help. Others (H.265 needs a hardware decoder,
 // ProRes/DNx/MPEG-2 are not supported) are offered for batch conversion.
 const PLAYABLE=new Set(['h264','vp9','vp8','av1']);
 const needsCompat=m=>m.kind==='video'&&!m.missing&&!m.cache&&!m.sourceId&&!m.name.startsWith('↔ ')&&!!m.codec&&!PLAYABLE.has(String(m.codec).toLowerCase())&&!state.media.some(x=>x.sourceId===m.id);
 const activeIds=()=>new Set(engine.active.filter(Boolean).map(d=>d.cue.id));
 let queueOrder=null;const queueRows=new Map();
 const status=(message,error=false)=>{$('statusMessage').textContent=message;$('statusMessage').className=error?'error':'';};
 let autosaveTimer;
 const mark=()=>{engine.sync(state,locked);dirty=true;$('dirtyStatus').textContent='저장되지 않은 변경';clearTimeout(autosaveTimer);autosaveTimer=setTimeout(()=>window.native.autosave(state).then(()=>{$('dirtyStatus').textContent='자동 저장됨 · 프로젝트 저장 권장';}).catch(e=>status(e.message,true)),900);};
 const error=e=>{console.error(e);status(e.message||String(e),true);};
 const action=fn=>async(...args)=>{try{return await fn(...args);}catch(e){error(e);}};
 window.playerShared={source:key=>engine.source(key),views:()=>state.views,sourceLabel,outputFullscreen:(id,full)=>window.native.outputFullscreen(id,full),info:()=>({output:state.output,fps:engine.fps,active:engine.active.map(d=>d?.cue.name||null)})};
 // Expose deterministic operations for local diagnostics and acceptance tests.
 window.playerDiagnostics={getState:()=>structuredClone(state),getEngine:()=>engine,addMedia:items=>addMedia(items),select:async id=>selectCue(id),go:()=>go(),loadProject:project=>loadProject(project),readPixel:(x,y)=>engine.command('pixel',{x,y})};
 engine.onError=e=>{error(e);$('programState').textContent='HOLD / ERROR';};
 const pumpAuto=async()=>{
  if(!pendingAuto||autoPending||busy||locked)return;
  const deck=pendingAuto;pendingAuto=null;
  const index=state.cues.findIndex(c=>c.id===deck.cue.id),next=index<0?null:state.cues[index+1];
  if(!next||!engine.active.includes(deck))return;
  const serial=projectSerial,generation=engine.generation||0;autoPending=true;
  try{if(selectedId!==next.id||!engine.prepared?.ready)await selectCue(next.id);if(serial===projectSerial&&generation===(engine.generation||0)&&!locked&&engine.active.includes(deck))await go();}
  catch(e){error(e);}finally{autoPending=false;if(pendingAuto)queueMicrotask(pumpAuto);}
 };
 engine.onState=()=>{renderQueue();renderLayers();{const p=engine.prepared?.cue;if(p&&!ramHeld.has(p.id))ramHold(state.cues.find(c=>c.id===p.id)||p);ramSweep();}if(followingAuto&&engine.prepared){selectedId=engine.prepared.cue.id;inspector();$('previewTitle').textContent=engine.prepared.cue.name;$('readyState').textContent='READY';$('readyState').className='status ready';$('go').disabled=locked;}};
 engine.onAuto=cue=>{followingAuto=true;const index=state.cues.findIndex(c=>c.id===cue.id);selectedId=state.cues[index+1]?.id||cue.id;renderQueue();renderLayers();inspector();$('programTitle').textContent=cue.name;$('programState').textContent='ON AIR';$('readyState').textContent=state.cues[index+1]?'PREPARING':'END OF CUES';};
 engine.onEnd=deck=>{if(!deck.cue.auto||locked)return;pendingAuto=deck;void pumpAuto();};
 function renderLibrary(){
  const list=$('mediaList');list.replaceChildren();
  state.media.filter(m=>!m.cache&&!m.name.startsWith('↔ ')).forEach(m=>{
   const item=document.createElement('div');item.className='media-item'+(m.missing?' missing':'');
   const title=document.createElement('strong');title.textContent=(m.kind==='image'?'▧ ':m.kind==='audio'?'♪ ':'▷ ')+m.name;title.title=m.path;
   const info=document.createElement('p');info.textContent=m.missing?'파일 누락 · 다시 연결 필요':m.kind==='audio'?`오디오 (BGM·효과음) · ${fmt(m.duration)}\n${m.codec||'오디오'} · ${channelLabel(m.audioChannels)}`:`${m.width||'?'} × ${m.height||'?'} · ${m.kind==='image'?'IMAGE':fmt(m.duration)}\n${m.codec||'기본 디코더'}${m.alpha?' · ALPHA':''}${m.hasAudio?' · 오디오 '+channelLabel(m.audioChannels):''}`;info.style.whiteSpace='pre-line';
   const actions=document.createElement('div');actions.className='actions';
   const add=document.createElement('button');add.className='small accent';add.textContent=m.missing?'다시 연결':m.kind==='audio'?'♪ 선택 큐에 추가':'＋ 큐 추가';
   add.onclick=action(async()=>{if(m.missing){const replacement=await window.native.relink(m.id);if(replacement){Object.assign(m,replacement);for(const c of state.cues)if(c.mediaId===m.id)c.playbackMediaId=null;renderLibrary();renderQueue();if(selected()?.mediaId===m.id||selected()?.tracks?.some(t=>t.mediaId===m.id))await selectCue(selectedId);mark();}}else if(m.kind==='audio')await addTrack(m);else addCue(m);});
   const remove=document.createElement('button');remove.className='small';remove.textContent='빼기';remove.title='미디어 목록에서 뺍니다 (원본 파일은 지우지 않습니다)';remove.onclick=action(()=>removeMedia(m));
   actions.append(add,remove);
   if(m.kind==='video'&&!m.missing&&environment.ffmpeg){const convert=document.createElement('button');convert.className='small';convert.textContent='호환 변환';convert.title='로컬에서 H.264 MP4 또는 알파 VP9 WebM 호환본 생성';convert.onclick=action(async()=>{
    $('job').querySelector('h2').textContent='공연용 호환 포맷 변환';$('job').querySelector('p').textContent='원본을 유지하고 로컬 호환본을 만듭니다. 알파는 VP9 WebM으로 보존하며, 일반 영상은 H.264 MP4로 변환합니다.';$('job').showModal();$('jobProgress').textContent='로컬 변환 준비 중…';
    try{const result=await window.native.transcode(m.id);await addMedia([result]);status('호환본을 미디어에 추가했습니다. 새 큐로 추가해 사용하세요.');}finally{$('job').close();}
   });actions.append(convert);}
   item.append(title,info,actions);list.append(item);
  });$('mediaCount').textContent=state.media.filter(m=>!m.cache&&!m.name.startsWith('↔ ')).length+'개 파일';
  const compat=state.media.filter(needsCompat).length;$('transcodeAll').textContent=compat?`호환 변환 일괄 (${compat})`:'호환 변환 일괄';$('transcodeAll').disabled=!compat||!environment.ffmpeg;
 }
 function renderQueue(){
  const body=$('cueList'),order=state.cues.map(c=>c.id).join('|'),live=activeIds();
  if(order!==queueOrder){body.replaceChildren();queueRows.clear();queueOrder=order;
   for(const c of state.cues){const row=document.createElement('tr');row.dataset.id=c.id;for(let i=0;i<6;i++)row.append(document.createElement('td'));row.onclick=action(()=>selectCue(c.id));queueRows.set(c.id,row);body.append(row);}
  }
  state.cues.forEach((c,i)=>{
   const row=queueRows.get(c.id),className=[c.id===selectedId?'selected':'',live.has(c.id)?'onair':''].join(' ');if(row.className!==className)row.className=className;
   const label=mediaById(c.mediaId)?.missing?'MISSING':engine.prepared?.cue.id===c.id?'READY':live.has(c.id)?'ON AIR':c.mode==='pingpong'&&!c.playbackMediaId?'FILE':'STANDBY';
   const colored=(c.saturation??100)!==100||(c.brightness??100)!==100,tracks=c.tracks?.length||0;
   const modeLabel=(c.blackBefore>0?`■${c.blackBefore}s → `:'')+(MODE_LABEL[c.mode]||c.mode)+(tracks?` · ♪${tracks}`:'')+(colored?' · 색':'');
   const range=c.mode==='full'?'전체':`${fmt(c.in)} → ${fmt(c.out)}`;
   const values=[String(i+1).padStart(2,'0'),c.name,'L'+(c.layer+1),range,modeLabel,label];
   values.forEach((v,index)=>{const td=row.children[index];if(td.textContent!==v)td.textContent=v;if(index===5){const cls=label==='READY'?'ready':label==='MISSING'?'error':'';if(td.className!==cls)td.className=cls;}});
  });$('queueEmpty').hidden=state.cues.length>0;$('cueCount').textContent=String(state.cues.length);
  const pending=state.cues.filter(c=>c.mode==='pingpong'&&!c.playbackMediaId).length,ppLabel=pending?`핑퐁 일괄 생성 (${pending})`:'핑퐁 일괄 생성';
  if($('pingpongAll').textContent!==ppLabel)$('pingpongAll').textContent=ppLabel;$('pingpongAll').disabled=!pending||!environment.ffmpeg;
 }
 function inspector(){
  const c=selected();const fields=['cueName','cueLayer','cueIn','cueOut','cueMode','cueAuto',...EXTRA_FIELDS,'editTracks','resetColor'];fields.forEach(id=>$(id).disabled=!c);
  $('prepareLoop').disabled=!c||c.mode!=='pingpong'||!!c.playbackMediaId||!environment.ffmpeg;
  if(!c){$('selectedName').textContent='선택된 큐 없음';$('cueBlackBefore').value='';$('trackCount').textContent='0';showColor(100,100);return;}
  $('cueName').value=c.name;$('cueLayer').value=String(c.layer);$('cueIn').value=c.in;$('cueOut').value=c.out;$('cueMode').value=c.mode;$('cueAuto').checked=c.auto;
  for(const id of ['cueIn','cueOut'])$(id).disabled=c.mode==='full';
  $('cueBlackBefore').value=c.blackBefore||0;$('trackCount').textContent=String(c.tracks?.length||0);showColor(c.saturation??100,c.brightness??100);
  $('selectedName').textContent=c.name;$('cacheState').textContent=c.mode==='pingpong'?(c.playbackMediaId?'핑퐁 파일 준비됨 · 영상 전용 (오디오는 트랙으로)':'핑퐁 파일을 먼저 생성하세요'):c.mode==='full'?'영상 처음부터 끝까지 반복합니다':c.mode==='loop'?'IN→OUT 구간을 반복합니다':'구간 편집은 다음 GO에 반영됩니다';
  if($('tracksDialog').open)renderTrackRows();
 }
 function showColor(s,b){$('cueSaturation').value=s;$('cueBrightness').value=b;$('saturationValue').textContent=s+'%';$('brightnessValue').textContent=b+'%';}
 function renderLayers(){
  const list=$('layerList');list.replaceChildren();
  state.layers.forEach((layer,i)=>{
   const item=document.createElement('section');item.className='layer-item';
   const head=document.createElement('div');head.className='layer-head';const title=document.createElement('strong');title.textContent=`${String(i+1).padStart(2,'0')} · ${i===0?'배경':i===3?'최상단':'레이어'}`;
   const enable=document.createElement('input');enable.type='checkbox';enable.checked=layer.enabled;enable.disabled=locked;enable.title='레이어 표시';enable.onchange=()=>{layer.enabled=enable.checked;mark();};head.append(title,enable);
   const name=document.createElement('div');name.className='layer-name';name.id=`layerName${i}`;name.textContent=engine.active[i]?.cue.name||'비어 있음';
   const controls=document.createElement('div');controls.className='layer-controls';const opacity=document.createElement('input');opacity.type='range';opacity.min='0';opacity.max='1';opacity.step='.01';opacity.value=layer.opacity;opacity.disabled=locked;opacity.setAttribute('aria-label',`레이어 ${i+1} 불투명도`);
   const value=document.createElement('output');value.textContent=Math.round(layer.opacity*100)+'%';opacity.oninput=()=>{layer.opacity=Number(opacity.value);value.textContent=Math.round(layer.opacity*100)+'%';mark();};controls.append(opacity,value);
   const row=document.createElement('div');row.className='layer-row';
   const fitLabel=document.createElement('label');fitLabel.textContent='맞춤';const fit=document.createElement('select');for(const [v,l] of [['contain','FIT'],['cover','FILL / CROP'],['stretch','STRETCH']]){const o=new Option(l,v);fit.add(o);}fit.value=layer.fit;fit.disabled=locked;fit.onchange=()=>{layer.fit=fit.value;mark();};fitLabel.append(fit);
   const muteLabel=document.createElement('label');muteLabel.className='check';const mute=document.createElement('input');mute.type='checkbox';mute.checked=layer.mute;mute.disabled=locked;mute.onchange=()=>{layer.mute=mute.checked;engine.active[i]?.setMuted(layer.mute);mark();};muteLabel.append(mute,'음소거');row.append(fitLabel,muteLabel);
   const transform=document.createElement('div');transform.className='layer-row layer-transform';
   for(const [key,label,min,max,step] of [['x','X · px',-16384,16384,1],['y','Y · px',-16384,16384,1],['scale','크기 배율',.05,4,.01]]){const l=document.createElement('label');l.textContent=label;const input=document.createElement('input');input.type='number';input.min=min;input.max=max;input.step=step;input.value=layer[key];input.disabled=locked;input.onchange=()=>{layer[key]=Math.min(max,Math.max(min,Number(input.value)||0));input.value=layer[key];mark();};l.append(input);transform.append(l);}
   const clear=document.createElement('button');clear.textContent='레이어 비우기';clear.className='small';clear.disabled=locked;clear.onclick=()=>{engine.active[i]?.dispose();engine.active[i]=null;renderLayers();renderQueue();};transform.append(clear);
   item.append(head,name,controls,row,transform);list.append(item);
  });
 }
 async function addMedia(items){
  const errors=[];for(const item of items){if(item.error){errors.push(`${item.name}: ${item.error}`);continue;}const existing=state.media.find(m=>m.path===item.path);if(!existing)state.media.push(item);}
  renderLibrary();inspector();mark();status(errors.length?errors.join(' / '):'미디어를 불러왔습니다. 큐에 추가하세요.',!!errors.length);
 }
 function addCue(m){
  if(m.kind==='audio')return addTrack(m);
  const cue={id:uuid(),name:m.name,mediaId:m.id,playbackMediaId:null,layer:0,in:0,out:m.kind==='image'?10:(m.duration||10),mode:'once',auto:false,tracks:[],saturation:100,brightness:100,blackBefore:0};state.cues.push(cue);mark();selectCue(cue.id).catch(error);
 }
 // Audio tracks: BGM starts with the cue by default, SFX waits for a manual
 // trigger. Track edits are applied live, also to the cue on air.
 function newTrack(m,kind){return {id:'t'+uuid().slice(0,8),mediaId:m.id,kind,volume:1,loop:false,offset:0,start:kind==='sfx'?'manual':'cue',delay:0,channels:[]};}
 async function addTrack(m,kind=null){
  const c=selected();if(!c)throw new Error('오디오를 넣을 큐를 먼저 선택하세요.');
  if((c.tracks||=[]).length>=8)throw new Error('큐 하나에 오디오 트랙은 최대 8개입니다.');
  const k=kind||(c.tracks.some(t=>t.kind==='bgm')?'sfx':'bgm');c.tracks.push(newTrack(m,k));mark();renderQueue();inspector();
  status(`♪ ${m.name} → ${c.name} ${k==='bgm'?'BGM':'효과음'} 트랙 추가 · 오디오 트랙에서 시작 위치·시작 방식·채널을 정하세요.`);
 }
 // Remove an imported file from the media list (the file on disk is kept).
 async function removeMedia(m){
  const onAir=engine.active.some(d=>d&&(d.media?.id===m.id||d.cue.mediaId===m.id||d.cue.tracks?.some(t=>t.mediaId===m.id)));
  if(onAir)throw new Error('송출 중인 큐가 쓰는 미디어는 뺄 수 없습니다. BLACK 또는 다음 큐로 넘긴 뒤 빼세요.');
  const cues=state.cues.filter(c=>c.mediaId===m.id),withTrack=state.cues.filter(c=>c.mediaId!==m.id&&c.tracks?.some(t=>t.mediaId===m.id));
  const detail=[cues.length?`이 영상을 쓰는 큐 ${cues.length}개가 함께 삭제됩니다.`:'',withTrack.length?`큐 ${withTrack.length}개에서 이 오디오 트랙이 빠집니다.`:''].filter(Boolean).join('\n');
  if(!confirm(`"${m.name}"을(를) 미디어에서 뺄까요?\n${detail?detail+'\n':''}(원본 파일은 지워지지 않습니다)`))return;
  const removedCues=new Set(cues.map(c=>c.id)),derived=new Set(state.media.filter(x=>x.sourceId===m.id||cues.some(c=>c.playbackMediaId===x.id)).map(x=>x.id));
  state.cues=state.cues.filter(c=>!removedCues.has(c.id));
  for(const c of state.cues){c.tracks=(c.tracks||[]).filter(t=>t.mediaId!==m.id);if(c.playbackMediaId===m.id)c.playbackMediaId=null;}
  state.media=state.media.filter(x=>x.id!==m.id&&!derived.has(x.id));
  const wasSelected=removedCues.has(selectedId);mark();renderLibrary();renderQueue();inspector();
  if(wasSelected)await selectCue(state.cues[0]?.id||null);
  status(`"${m.name}"을(를) 미디어에서 뺐습니다.${cues.length?` 큐 ${cues.length}개 삭제.`:''}`);
 }
 // ---- RAM cache (v0.13.4) ----
 // A cue's files (video or ping-pong file + audio tracks) are read fully into
 // memory before it becomes READY and stay there while it is READY or ON AIR.
 // If RAM is short the cue still plays, from disk, with a warning.
 const cueMediaIds=c=>[c.mode==='pingpong'&&!c.playbackMediaId?null:c.playbackMediaId||c.mediaId,...(c.tracks||[]).map(t=>t.mediaId)].filter(id=>id&&mediaById(id)&&!mediaById(id).missing);
 async function ramHold(c){
  const ids=cueMediaIds(c),sig=ids.join('|'),held=ramHeld.get(c.id);
  if(held?.sig===sig)return held.promise;
  const entry={sig,files:[]};ramHeld.set(c.id,entry);if(held)held.promise.then(()=>{if(held.files.length)window.native.ramRelease(held.files).catch(()=>{});});
  entry.promise=window.native.ramAcquire(ids).then(r=>{if(ramHeld.get(c.id)===entry)entry.files=r.files;else window.native.ramRelease(r.files).catch(()=>{});return '';},
   e=>String(e.message||e).replace(/^Error invoking remote method '[^']+': (Error: )?/,''));
  return entry.promise;
 }
 function ramSweep(){
  const keep=new Set([...activeIds(),engine.prepared?.cue.id,selectedId].filter(Boolean));
  for(const [id,entry] of ramHeld)if(!keep.has(id)){ramHeld.delete(id);entry.promise.then(()=>{if(entry.files.length)window.native.ramRelease(entry.files).catch(()=>{});});}
 }
 async function selectCue(id){
  if(transitioning||engine.transition){status('블랙 디졸브 중입니다. 전환이 끝난 뒤 큐를 선택하세요.',true);return false;}
  followingAuto=false;
  const serial=++prepareSerial;selectedId=id;renderQueue();inspector();const c=selected();$('go').disabled=true;$('readyState').textContent='LOADING';$('readyState').className='status';
  if(!c){engine.clearPreview();$('readyState').textContent='EMPTY';return false;}
  $('previewTitle').textContent=c.name;$('pvwEmpty').hidden=true;
  if(c.mode==='pingpong'&&!c.playbackMediaId){engine.clearPreview();$('readyState').textContent='NEEDS FILE';$('readyState').className='status error';return false;}
  const m=mediaById(c.playbackMediaId||c.mediaId);if(!m){engine.clearPreview();throw new Error('미디어가 없습니다.');}
  try{
   $('readyState').textContent='LOADING RAM';const ramWarning=await ramHold(c);if(serial!==prepareSerial)return false;$('readyState').textContent='LOADING';
   const ready=await engine.prepare(c,m);if(!ready||serial!==prepareSerial)return false;
   $('readyState').textContent='READY';$('readyState').className='status ready';$('go').disabled=locked;renderQueue();ramSweep();status(ramWarning?`다음 큐 준비 완료 · ⚠ 메모리에 올리지 못해 디스크에서 재생: ${ramWarning}`:'다음 큐 준비 완료 · GO로 공연 출력에 반영',!!ramWarning);return true;
  }catch(e){if(serial!==prepareSerial)return false;$('readyState').textContent='ERROR';$('readyState').className='status error';renderQueue();throw e;}
 }
 async function go(){
  if(locked)throw new Error('출력 잠금을 해제하세요.');if(busy)return false;
  if(!engine.prepared?.ready)throw new Error('먼저 다음 큐를 READY 상태로 준비하세요.');busy=true;$('go').disabled=true;
  try{await engine.sync(state,locked);
   const nextCue=engine.prepared.cue,live=state.cues.find(c=>c.id===nextCue.id)||nextCue,dissolve=Number(live.blackBefore)||0,outgoing=engine.active[nextCue.layer];
   if(dissolve>0&&outgoing){transitioning=true;$('programState').textContent=`■ BLACK ${dissolve}s`;status(`블랙 디졸브 ${dissolve}초 · ${outgoing.cue.name} → ${nextCue.name}`);}
   let deck;try{deck=await engine.go();}finally{transitioning=false;}
   $('pgmEmpty').hidden=true;$('programTitle').textContent=deck.cue.name;$('programState').textContent='ON AIR';$('programState').className='status ready';
   renderLayers();renderQueue();ramSweep();status(`ON AIR · ${deck.cue.name}`);const index=state.cues.findIndex(c=>c.id===deck.cue.id);const next=state.cues[index+1];if(next)await selectCue(next.id);else{$('readyState').textContent='END OF CUES';$('readyState').className='status';$('previewTitle').textContent='마지막 큐';renderQueue();}return true;
  }finally{busy=false;$('go').disabled=locked||!engine.prepared?.ready;if(pendingAuto)queueMicrotask(pumpAuto);}
 }
 async function loadProject(project){
  if(locked)throw new Error('프로젝트를 바꾸기 전에 출력 잠금을 해제하세요.');++projectSerial;pendingAuto=null;clearTimeout(autosaveTimer);engine.hold();engine.black();engine.clearPreview();state=project;selectedId=null;ramSweep();if(ramPinnedSig){ramPinnedSig='';window.native.ramPin([]).catch(error);}engine.layers=state.layers;await engine.resize(state.output);await engine.sync(state,locked);$('projectName').textContent=state.name;$('pgmEmpty').hidden=false;$('pvwEmpty').hidden=false;$('programTitle').textContent='출력 대기';$('programState').textContent='STANDBY';renderLibrary();document.querySelector('.library').scrollTop=0;renderQueue();renderLayers();inspector();renderSettings();dirty=false;$('dirtyStatus').textContent='프로젝트 불러옴';if(state.cues.length)await selectCue(state.cues[0].id);status('프로젝트를 불러왔습니다. 누락 미디어와 출력 설정을 확인하세요.');
 }
 function renderSettings(){
  $('outWidth').value=state.output.width;$('outHeight').value=state.output.height;$('outFps').value=state.output.fps;$('outAuto').checked=state.output.auto!==false;for(const id of ['outWidth','outHeight'])$(id).disabled=$('outAuto').checked;renderCanvasStatus();
  const select=$('displaySelect'),previousDisplay=select.value;select.replaceChildren();environment.displays.forEach((d,i)=>select.add(new Option(`${i+1}. ${d.label} · ${d.bounds.width}×${d.bounds.height}`,String(d.id))));if([...select.options].some(o=>o.value===previousDisplay))select.value=previousDisplay;
  const fitSelect=$('outputFit');if(!fitSelect.options.length)OUTPUT_FITS.forEach(([v,l])=>fitSelect.add(new Option(l,v)));fitSelect.value=normalizeOutputFit(state.output.fit);renderOutputFitInfo();
  const views=$('viewSettings');views.replaceChildren();state.views.forEach((source,i)=>{const row=document.createElement('div');row.className='view-setting';const label=document.createElement('label');label.textContent=`VIEW ${String(i+1).padStart(2,'0')}`;const select=document.createElement('select');sources.forEach(([v,l])=>select.add(new Option(l,v)));select.value=source;select.onchange=()=>{state.views[i]=select.value;mark();};row.append(label,select);views.append(row);});
  $('diagnostics').textContent=JSON.stringify({version:environment.version,render:'독립 재생 엔진 / WebGL · 운영 미리보기 10 FPS',maxTexture:engine.pgm.maxTexture,ffmpeg:environment.ffmpeg,ffprobe:environment.ffprobe,videoDecode:environment.gpu.video_decode,compositing:environment.gpu.gpu_compositing,physicalDisplays:environment.displays.length,cache:environment.cacheDir},null,2);renderOutputList();
 }
 function renderOutputList(){
  const list=$('outputList');list.replaceChildren();for(const [id,item] of outputWindows){if(item.window.closed){outputWindows.delete(id);continue;}const row=document.createElement('div');row.className='output-line';const name=document.createElement('span');name.textContent=sourceLabel(item.source);const close=document.createElement('button');close.className='small';close.textContent='창 닫기';close.onclick=()=>{item.window.close();outputWindows.delete(id);renderOutputList();};row.append(name);if(item.source!=='multiview'){const fit=document.createElement('select');fit.title='이 창의 출력 맞춤';OUTPUT_FITS.forEach(([v])=>fit.add(new Option(OUTPUT_FIT_LABELS[v],v)));fit.value=item.fit||'contain';fit.onchange=action(async()=>{if(locked){fit.value=item.fit;throw new Error('출력 잠금을 해제하세요.');}await engine.command('setOutputFit',{id,fit:fit.value});item.fit=fit.value;status(sourceLabel(item.source)+' 창 맞춤: '+OUTPUT_FIT_LABELS[fit.value]);});row.append(fit);}row.append(close);list.append(row);}
 }
 engine.onOutputClosed=id=>{outputWindows.delete(id);renderOutputList();};
 async function openOutput(source){
  renderOutputList();if(outputWindows.size>=10)throw new Error('독립 출력 창은 최대 10개입니다.');
  const id=uuid(),fit=normalizeOutputFit(state.output.fit);await engine.command('openOutput',{id,source,display:$('displaySelect').value,fullscreen:$('fullScreen').checked,fit});
  const win={closed:false,close(){this.closed=true;engine.fire('closeOutput',{id});}};outputWindows.set(id,{window:win,source,fit});renderOutputList();status(sourceLabel(source)+' 독립 창을 열었습니다.');return {id};
 }
 window.playerDiagnostics.openOutput=openOutput;
 $('importMedia').onclick=action(async()=>addMedia(await window.native.importMedia()));
 $('go').onclick=action(go);
 $('hold').onclick=()=>{pendingAuto=null;++projectSerial;engine.hold();$('programState').textContent='HOLD';status('현재 프레임에서 일시정지했습니다.');};
 $('resume').onclick=()=>{engine.resume();$('programState').textContent='ON AIR';status('재생을 재개했습니다.');};
 $('black').onclick=action(async()=>{if(locked)throw new Error('출력 잠금을 해제하세요.');pendingAuto=null;++projectSerial;engine.black();$('pgmEmpty').hidden=true;$('programTitle').textContent='BLACK';$('programState').textContent='BLACK';renderLayers();renderQueue();ramSweep();status('출력을 BLACK으로 전환했습니다.');});
 $('lock').onclick=()=>{locked=!locked;engine.sync(state,locked);$('lock').textContent='출력 잠금 '+(locked?'켜짐':'꺼짐');$('lock').classList.toggle('locked',locked);$('go').disabled=locked||!engine.prepared?.ready;renderLayers();status(locked?'GO·BLACK·레이어 조작을 잠갔습니다.':'출력 잠금을 해제했습니다.');};
 $('openProject').onclick=action(async()=>{if(locked)throw new Error('출력 잠금을 해제하세요.');const result=await window.native.open();if(result){await loadProject(result.project);if(result.rebuild)status(`핑퐁 파일 ${result.rebuild}개가 이 PC에 없습니다 · "핑퐁 일괄 생성"으로 다시 만드세요.`,true);}});
 $('saveProject').onclick=action(async()=>{const result=await window.native.save(state);if(result){dirty=false;clearTimeout(autosaveTimer);$('projectName').textContent=result.split(/[\\/]/).at(-1);$('dirtyStatus').textContent='저장 완료';status('프로젝트 저장: '+result);}});
 $('demoProject').onclick=action(async()=>{if(locked)throw new Error('출력 잠금을 해제하세요.');await loadProject(await window.native.demo());status('데모 준비 완료 · GO를 차례로 눌러 레이어와 알파 합성을 확인하세요.');});
 $('packageProject').onclick=action(async()=>{status('미디어와 루프 캐시를 패키지로 복사 중…');$('packageProject').disabled=true;try{const file=await window.native.packageProject(state);status(file?'공연 패키지 저장 완료: '+file:'패키지 저장을 취소했습니다.');}finally{$('packageProject').disabled=false;}});
 $('restore').onclick=action(async()=>{if(locked)throw new Error('프로젝트를 바꾸기 전에 출력 잠금을 해제하세요.');const recovery=await window.native.recovery();if(recovery)await loadProject(recovery);else status('복구할 자동 저장본이 없습니다.');});
 $('showOutputs').onclick=action(async()=>{environment=await window.native.environment();renderSettings();$('settings').showModal();await renderAudioDevices();});$('closeSettings').onclick=()=>$('settings').close();
 function renderCanvasStatus(){const c=engine.canvas||state.output,text=(state.output.auto!==false?'자동 · ':'')+`${c.width} × ${c.height}`;if($('canvasStatus').textContent!==text){$('canvasStatus').textContent=text;if($('settings').open)renderOutputFitInfo();}}
 $('outAuto').onchange=()=>{for(const id of ['outWidth','outHeight'])$(id).disabled=$('outAuto').checked;};
 $('applyCanvas').onclick=action(async()=>{if(locked)throw new Error('출력 잠금을 해제하세요.');const auto=$('outAuto').checked,max=engine.pgm.maxTexture||16384,width=Math.round(Number($('outWidth').value)),height=Math.round(Number($('outHeight').value));if(!auto&&(!Number.isFinite(width)||!Number.isFinite(height)||width<64||width>max||height<64||height>max))throw new Error(`가로·세로 64–${max} 범위를 입력하세요.`);const output={width:auto?state.output.width:width,height:auto?state.output.height:height,fps:Number($('outFps').value),auto,fit:normalizeOutputFit(state.output.fit)};await engine.resize(output);state.output=output;renderSettings();mark();if(selected())await selectCue(selectedId);status(auto?'합성 캔버스를 영상 크기 자동 맞춤으로 설정했습니다.':'합성 캔버스를 변경했습니다.');});
 $('openOutput').onclick=action(()=>openOutput($('outputSource').value));
 // Output fit (LED processor mapping): default for newly opened windows, saved with the project.
 function renderOutputFitInfo(){const d=environment?.displays?.find(d=>String(d.id)===$('displaySelect').value)||environment?.displays?.[0],c=engine.canvas||state.output;$('outputFitInfo').textContent=d?'전체 화면 기준 · '+describeOutputFit({width:c.width,height:c.height},{width:Math.round(d.bounds.width*(d.scaleFactor||1)),height:Math.round(d.bounds.height*(d.scaleFactor||1))},state.output.fit):'';}
 $('outputFit').onchange=()=>{state.output.fit=normalizeOutputFit($('outputFit').value);renderOutputFitInfo();mark();status('새로 여는 출력 창 맞춤: '+OUTPUT_FIT_LABELS[state.output.fit]+' · 이미 열린 창은 목록에서 바꾸세요.');};$('displaySelect').onchange=renderOutputFitInfo;$('openMultiview').onclick=action(()=>openOutput('multiview'));
 $('duplicateCue').onclick=action(async()=>{const c=selected();if(!c)return;const index=state.cues.indexOf(c),copy={...c,id:uuid(),name:c.name+' · 복사'};state.cues.splice(index+1,0,copy);mark();await selectCue(copy.id);});
 $('deleteCue').onclick=action(async()=>{const index=state.cues.findIndex(c=>c.id===selectedId);if(index<0)return;state.cues.splice(index,1);mark();await selectCue(state.cues[Math.min(index,state.cues.length-1)]?.id||null);});
 for(const [id,delta] of [['moveUp',-1],['moveDown',1]])$(id).onclick=()=>{const index=state.cues.findIndex(c=>c.id===selectedId);if(index<0||index+delta<0||index+delta>=state.cues.length)return;[state.cues[index],state.cues[index+delta]]=[state.cues[index+delta],state.cues[index]];renderQueue();mark();};
 const edit=async()=>{
  const c=selected();if(!c)return;const m=mediaById(c.mediaId),mode=$('cueMode').value;let start=Number($('cueIn').value),end=Number($('cueOut').value);
  // 전체 반복: always the whole clip.
  if(mode==='full'&&m.kind!=='image'){start=0;end=m.duration||end;}
  if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<=start||m.kind!=='image'&&end>m.duration+.02){inspector();throw new Error('IN은 0 이상, OUT은 IN 이후이며 영상 길이 이내여야 합니다.');}
  const changed=c.in!==start||c.out!==end||c.mode!==mode;
  const dissolve=Math.min(30,Math.max(0,Number($('cueBlackBefore').value)||0)),layer=Number($('cueLayer').value);
  // Media, range, mode or layer changes need a new READY deck. Name, auto,
  // dissolve, colour and audio tracks apply live (also to the cue on air).
  const reprepare=changed||layer!==c.layer;
  Object.assign(c,{name:$('cueName').value.trim()||m.name,layer,in:start,out:end,mode,auto:$('cueAuto').checked,blackBefore:Math.round(dissolve*100)/100});if(changed)c.playbackMediaId=null;mark();
  if(reprepare)await selectCue(c.id);else{renderQueue();inspector();}
 };
 for(const id of ['cueName','cueLayer','cueIn','cueOut','cueMode','cueAuto','cueBlackBefore'])$(id).onchange=action(edit);
 // 채도·명도: preview on PVW while dragging; also changes the cue on air.
 for(const [id,key] of [['cueSaturation','saturation'],['cueBrightness','brightness']])$(id).oninput=()=>{const c=selected();if(!c)return;c[key]=Math.round(Number($(id).value));showColor(c.saturation??100,c.brightness??100);mark();renderQueue();};
 $('resetColor').onclick=()=>{const c=selected();if(!c)return;c.saturation=100;c.brightness=100;showColor(100,100);mark();renderQueue();};
 // ---- audio track editor ----
 const commitTracks=(rerender=false)=>{mark();renderQueue();$('trackCount').textContent=String(selected()?.tracks?.length||0);if(rerender)renderTrackRows();};
 function renderTrackRows(){
  const c=selected(),box=$('trackRows');box.replaceChildren();$('tracksTitle').textContent=c?`오디오 트랙 · ${c.name}`:'오디오 트랙';if(!c)return;
  const audio=state.media.filter(m=>m.kind==='audio');
  if(!c.tracks?.length){const p=document.createElement('p');p.className='hint';p.textContent=audio.length?'트랙이 없습니다. 아래에서 BGM이나 효과음 트랙을 추가하세요.':'먼저 "오디오 파일 불러오기"로 WAV / MP3 등 오디오를 가져오세요.';box.append(p);return;}
  const field=(label,el,cls='')=>{const l=document.createElement('label');if(cls)l.className=cls;l.append(label,el);return l;};
  const select=(options,value)=>{const s=document.createElement('select');for(const [v,l] of options)s.add(new Option(l,v));s.value=value;return s;};
  const number=(min,max,step,value)=>{const n=document.createElement('input');n.type='number';n.min=min;n.max=max;n.step=step;n.value=value;return n;};
  c.tracks.forEach((t,i)=>{
   const row=document.createElement('div');row.className='track-row';
   const kind=select([['bgm','BGM'],['sfx','효과음']],t.kind);kind.onchange=()=>{t.kind=kind.value;commitTracks();};
   const file=select(audio.map(m=>[m.id,(m.missing?'⚠ ':'')+m.name+(m.duration?` · ${fmt(m.duration)}`:'')]),t.mediaId);file.onchange=()=>{t.mediaId=file.value;commitTracks();};
   const volume=number(0,100,1,Math.round((t.volume??1)*100));volume.onchange=()=>{t.volume=Math.min(100,Math.max(0,Number(volume.value)||0))/100;commitTracks();};
   const offset=number(0,86400,.1,t.offset||0);offset.onchange=()=>{t.offset=Math.max(0,Number(offset.value)||0);commitTracks();};
   const start=select([['cue','큐와 함께 (처음부터)'],['manual','수동 (버튼·숫자키)'],['delay','지연 (영상 재생 후 N초)']],t.start);start.onchange=()=>{t.start=start.value;commitTracks(true);};
   const delay=number(0,86400,.1,t.delay||0);delay.disabled=t.start!=='delay';delay.onchange=()=>{t.delay=Math.max(0,Number(delay.value)||0);commitTracks();};
   const loop=document.createElement('input');loop.type='checkbox';loop.checked=!!t.loop;loop.onchange=()=>{t.loop=loop.checked;commitTracks();};
   const channels=document.createElement('div');channels.className='channel-picks';channels.title='체크한 스피커로만 출력 · 아무것도 체크하지 않으면 자동';
   CHANNELS.forEach((name,ch)=>{const l=document.createElement('label');const box=document.createElement('input');box.type='checkbox';box.checked=(t.channels||[]).includes(ch);box.onchange=()=>{const set=new Set(t.channels||[]);box.checked?set.add(ch):set.delete(ch);t.channels=[...set].sort((a,b)=>a-b);auto.textContent=t.channels.length?'':'자동';commitTracks();};l.append(box,name);channels.append(l);});
   const auto=document.createElement('span');auto.className='channel-auto';auto.textContent=t.channels?.length?'':'자동';channels.append(auto);
   const remove=document.createElement('button');remove.className='small';remove.textContent='삭제';remove.onclick=()=>{c.tracks.splice(i,1);commitTracks(true);};
   row.append(field(`${i+1}. 종류`,kind),field('오디오 파일',file,'wide'),field('볼륨 %',volume),field('파일 시작 위치 · 초',offset),field('시작',start),field('지연 · 초',delay),field('반복',loop,'check'),field('출력 채널 (5.1)',channels,'wide'),remove);
   box.append(row);
  });
 }
 const addTrackOfKind=async kind=>{const c=selected();if(!c)throw new Error('큐를 먼저 선택하세요.');const m=state.media.find(m=>m.kind==='audio'&&!m.missing);if(!m)throw new Error('먼저 "오디오 파일 불러오기"로 오디오를 가져오세요.');await addTrack(m,kind);renderTrackRows();};
 $('editTracks').onclick=action(async()=>{if(!selected())return;renderTrackRows();$('tracksDialog').showModal();});
 $('closeTracks').onclick=()=>$('tracksDialog').close();
 $('addBgm').onclick=action(()=>addTrackOfKind('bgm'));$('addSfx').onclick=action(()=>addTrackOfKind('sfx'));
 $('importTrack').onclick=action(async()=>{
  const items=await window.native.importMedia();await addMedia(items);
  const audio=items.filter(i=>!i.error&&i.kind==='audio');if(!audio.length){if(items.length)throw new Error('오디오 파일(WAV / MP3 / AAC / FLAC / OGG)을 선택하세요.');return;}
  for(const a of audio)await addTrack(state.media.find(m=>m.path===a.path)||a);renderTrackRows();
 });
 // ---- on-air audio tracks: buttons + number keys ----
 let trackPanelKey='';
 const onAirTracks=()=>{const items=[];engine.active.forEach(d=>{if(d)for(const t of d.tracks||[])items.push({d,t});});return items;};
 const triggerTrack=(item,action='play')=>engine.track(item.d.uid,item.t.id,action).catch(error);
 function renderTrackPanel(){
  const items=onAirTracks(),panel=$('trackPanel'),key=items.map(({d,t})=>d.uid+':'+t.id).join('|');
  if(key!==trackPanelKey){trackPanelKey=key;panel.replaceChildren();
   const head=document.createElement('span');head.className='track-head';panel.append(head);
   items.forEach((item,i)=>{const chip=document.createElement('div');chip.className='track-chip';chip.dataset.index=i;
    const k=document.createElement('kbd');k.textContent=i<9?String(i+1):'·';const name=document.createElement('strong');const state=document.createElement('span');state.className='track-state';
    const play=document.createElement('button');play.className='small';play.textContent='▶';play.title='처음(시작 위치)부터 재생';play.onclick=()=>triggerTrack(onAirTracks()[i]);
    const stop=document.createElement('button');stop.className='small';stop.textContent='■';stop.title='정지';stop.onclick=()=>triggerTrack(onAirTracks()[i],'stop');
    chip.append(k,name,state,play,stop);panel.append(chip);});
  }
  const head=panel.querySelector('.track-head');if(head)head.textContent=engine.transition?`■ 블랙 디졸브 진행 중 · ${engine.transition.seconds}초`:items.length?'ON AIR 오디오':'';
  items.forEach(({t},i)=>{const chip=panel.children[i+1];if(!chip)return;chip.classList.toggle('playing',t.playing);
   const name=`${t.kind==='sfx'?'효과음':'BGM'} · ${t.name}`;if(chip.children[1].textContent!==name)chip.children[1].textContent=name;
   const st=!t.loaded?'불러오는 중':t.playing?`재생 ${fmt(t.time)} / ${fmt(t.duration)}${t.loop?' · 반복':''}`:t.ended?'끝남':t.fired?'정지':t.start==='manual'?'대기 · 수동':t.start==='delay'?`대기 · ${t.delay}초 후`:'대기';
   if(chip.children[2].textContent!==st)chip.children[2].textContent=st;});
 }
 $('prepareLoop').onclick=action(async()=>{
  const c=selected();if(!c||c.mode!=='pingpong')return;$('job').querySelector('h2').textContent='핑퐁 파일 생성 중';$('job').querySelector('p').textContent='선택한 구간의 정방향 + 역방향 영상을 조각으로 나눠 로컬에서 만듭니다. 고해상도 영상은 몇 분 걸릴 수 있습니다. 영상 전용이며, 소리는 오디오 트랙으로 넣으세요.';$('job').showModal();$('jobProgress').textContent='준비 중…';
  try{attachPingpong(c,await window.native.pingpong(c.mediaId,c));mark();renderLibrary();await selectCue(c.id);status('핑퐁 파일 준비 완료 · 영상 전용 · 프로젝트를 저장하면 핑퐁 파일도 프로젝트 옆에 함께 보관됩니다.');}finally{$('job').close();inspector();}
 });
 // Same rendered file → one media entry (the same cue range always gives the same file).
 function attachPingpong(c,result){const existing=state.media.find(m=>m.path===result.path);if(existing)c.playbackMediaId=existing.id;else{state.media.push(result);c.playbackMediaId=result.id;}}
 // 핑퐁 일괄 생성: every pingpong cue without a file, one after another.
 let jobPrefix='',batchCancelled=false;
 // 호환 변환 일괄: convert every video that needs it, then point its cues at
 // the compatible copy (in/out, tracks, colour unchanged; original file kept).
 $('transcodeAll').onclick=action(async()=>{
  if(!environment.ffmpeg)throw new Error('호환 변환에는 FFmpeg가 필요합니다.');
  const targets=state.media.filter(needsCompat);if(!targets.length){status('변환이 필요한 영상이 없습니다.');return;}
  if(!confirm(`영상 ${targets.length}개를 호환 포맷(H.264 MP4 / 알파는 VP9 WebM)으로 변환합니다.\n오디오 채널은 유지됩니다(5.1 → AAC 640k).\n끝나면 그 영상을 쓰던 큐가 호환본을 쓰도록 바뀝니다. 원본 파일은 그대로 둡니다.\n\n진행할까요?`))return;
  $('job').querySelector('h2').textContent=`호환 변환 일괄 · ${targets.length}개`;$('job').querySelector('p').textContent='원본은 그대로 두고 호환본을 차례로 만듭니다. 이미 변환한 파일은 바로 넘어갑니다.';
  batchCancelled=false;$('job').showModal();const failed=[];let done=0,moved=0;const before=selected()?.mediaId;
  try{
   for(const [i,m] of targets.entries()){
    if(batchCancelled)break;jobPrefix=`${i+1}/${targets.length} · ${m.name}`;$('jobProgress').textContent=jobPrefix+' · 준비 중…';
    try{
     const result=await window.native.transcode(m.id);let copy=state.media.find(x=>x.path===result.path);if(!copy){state.media.push(result);copy=result;}
     for(const c of state.cues)if(c.mediaId===m.id){c.mediaId=copy.id;moved++;}
     done++;mark();renderLibrary();renderQueue();
    }catch(e){if(batchCancelled)break;failed.push(`${m.name}: ${e.message.replace(/^Error invoking remote method 'transcode': (Error: )?/,'')}`);}
   }
  }finally{jobPrefix='';$('job').close();renderLibrary();renderQueue();inspector();}
  const sel=selected();if(sel&&sel.mediaId!==before)await selectCue(sel.id);
  status(batchCancelled?`호환 변환 일괄을 취소했습니다 · ${done}개 완료`:failed.length?`호환 변환 ${done}개 완료(큐 ${moved}개 전환), ${failed.length}개 실패 · ${failed.join(' / ')}`:`호환 변환 ${done}개 완료 · 큐 ${moved}개가 호환본으로 바뀌었습니다.`,!!failed.length);
 });
 $('pingpongAll').onclick=action(async()=>{
  if(!environment.ffmpeg)throw new Error('핑퐁 파일을 만들려면 FFmpeg가 필요합니다.');
  const targets=state.cues.filter(c=>c.mode==='pingpong'&&!c.playbackMediaId&&!mediaById(c.mediaId)?.missing);
  if(!targets.length){status('모든 핑퐁 큐에 파일이 준비돼 있습니다.');return;}
  $('job').querySelector('h2').textContent=`핑퐁 파일 일괄 생성 · ${targets.length}개`;$('job').querySelector('p').textContent='핑퐁 큐의 정방향 + 역방향 파일을 차례로 만듭니다. 이미 만든 구간은 바로 넘어갑니다. 끝나면 프로젝트를 저장하세요. 핑퐁 파일이 프로젝트 옆 폴더에 함께 보관됩니다.';
  batchCancelled=false;$('job').showModal();const failed=[];let done=0;
  try{
   for(const [i,c] of targets.entries()){
    if(batchCancelled)break;jobPrefix=`${i+1}/${targets.length} · ${c.name}`;$('jobProgress').textContent=jobPrefix+' · 준비 중…';
    try{attachPingpong(c,await window.native.pingpong(c.mediaId,c));done++;mark();renderQueue();}
    catch(e){if(batchCancelled)break;failed.push(`${c.name}: ${e.message.replace(/^Error invoking remote method 'pingpong': (Error: )?/,'')}`);}
   }
  }finally{jobPrefix='';$('job').close();renderLibrary();renderQueue();inspector();}
  const sel=selected();if(sel&&targets.includes(sel)&&sel.playbackMediaId)await selectCue(sel.id);
  status(batchCancelled?`핑퐁 일괄 생성을 취소했습니다 · ${done}개 완료`:failed.length?`핑퐁 ${done}개 완료, ${failed.length}개 실패 · ${failed.join(' / ')}`:`핑퐁 파일 ${done}개 준비 완료 · 프로젝트를 저장하면 핑퐁 파일도 함께 보관됩니다.`,!!failed.length);
 });
 $('cancelJob').onclick=()=>{batchCancelled=true;window.native.cancelJob();};$('job').addEventListener('cancel',e=>{e.preventDefault();batchCancelled=true;window.native.cancelJob();});window.native.onJob(data=>{$('jobProgress').textContent=(jobPrefix?jobPrefix+' · ':'')+data.text;});
 document.addEventListener('keydown',e=>{
  if(e.ctrlKey&&e.key.toLowerCase()==='s'&&!$('settings').open&&!$('job').open){e.preventDefault();document.activeElement?.blur();$('saveProject').click();return;}
  if(['INPUT','SELECT','TEXTAREA'].includes(e.target.tagName)||$('settings').open||$('job').open||$('tracksDialog').open)return;
  if(e.code==='Space'&&!e.repeat){e.preventDefault();action(go)();return;}
  // 1–9: play the on-air audio track with that number (Shift: stop).
  const digit=/^(Digit|Numpad)([1-9])$/.exec(e.code);if(digit&&!e.repeat&&!e.ctrlKey&&!e.altKey){const item=onAirTracks()[Number(digit[2])-1];if(item){e.preventDefault();triggerTrack(item,e.shiftKey?'stop':'play');}}
 });
 document.addEventListener('dragover',e=>{e.preventDefault();document.body.classList.add('drop-active');});document.addEventListener('dragleave',e=>{if(!e.relatedTarget)document.body.classList.remove('drop-active');});document.addEventListener('drop',action(async e=>{e.preventDefault();document.body.classList.remove('drop-active');const paths=window.native.droppedFiles([...e.dataTransfer.files]);if(paths.length)await addMedia(await window.native.importPaths(paths));}));
 setInterval(()=>{
  $('fps').textContent=Math.round(engine.fps)+' FPS';renderCanvasStatus();$('renderInfo').textContent=engine.pgm.lastError?'GPU 오류':`출력 ${Math.round(engine.fps)} FPS · 미리보기 10 FPS`;
  const active=engine.active.filter(Boolean);$('programTime').textContent=fmt(active.at(-1)?.time);$('previewTime').textContent=fmt(engine.prepared?.time);
  for(let i=0;i<4;i++)if($('layerName'+i))$('layerName'+i).textContent=engine.active[i]?.cue.name||'비어 있음';
  if(active.length&&active.every(d=>d.ended))$('programState').textContent='END / HOLD';
  renderOutputList();renderAudioStatus();renderTrackPanel();
 },250);
 // ---- 5.1 audio meter (10 Hz) ----
 const meterBars=CHANNELS.map(name=>{const ch=document.createElement('div');ch.className='meter-ch';const track=document.createElement('div');track.className='meter-track';const fill=document.createElement('div');fill.className='meter-fill';const peak=document.createElement('div');peak.className='meter-peak';track.append(fill,peak);const label=document.createElement('span');label.textContent=name;const db=document.createElement('small');ch.append(track,label,db);$('meterBars').append(ch);return {fill,peak,db,hold:-100,holdAt:0};});
 const meterPct=db=>Math.max(0,Math.min(100,(db+60)/60*100));
 function renderMeter(){
  const a=engine.audio,levels=a?.levels,now=performance.now();
  const mode=!a?'—':a.channelCount>=6?'5.1 출력':`장치 ${a.channelCount}ch · 다운믹스`;if($('meterMode').textContent!==mode){$('meterMode').textContent=mode;$('meterMode').className=a?.channelCount>=6?'ok':'warn';}
  meterBars.forEach((m,i)=>{const l=levels?.[i]||{rms:-100,peak:-100};
   if(l.peak>=m.hold||now-m.holdAt>1500){m.hold=l.peak;m.holdAt=now;}
   m.fill.style.height=meterPct(l.rms)+'%';m.peak.style.bottom=`calc(${meterPct(m.hold)}% - 2px)`;
   const text=m.hold>-60?String(Math.round(m.hold)):'';if(m.db.textContent!==text)m.db.textContent=text;});
 }
 // ---- RAM cache panel (1 Hz) ----
 const gb=b=>(b/1024**3).toFixed(1);
 async function renderRam(){
  let r;try{r=await window.native.ramStatus();}catch{return;}
  const text=r.loading?`올리는 중 ${gb(r.loadedBytes)} / ${gb(r.loadingBytes)} GB`:`${gb(r.bytes)} / ${gb(r.budget)} GB · ${r.files}개`;
  if($('ramText').textContent!==text)$('ramText').textContent=text;$('ramText').className=r.loading?'warn':r.files?'ok':'';
  $('ramFill').style.width=Math.min(100,r.bytes/r.budget*100).toFixed(1)+'%';
  const label=ramPinnedSig?`미리 올리기 해제 (${r.pinned}개 고정)`:'전체 미리 올리기';if($('ramPinAll').textContent!==label)$('ramPinAll').textContent=label;
 }
 setInterval(renderRam,1000);renderRam();
 $('ramPinAll').onclick=action(async()=>{
  if(ramPinnedSig){ramPinnedSig='';await window.native.ramPin([]);renderRam();status('전체 미리 올리기를 해제했습니다. READY·ON AIR 큐의 파일은 계속 메모리에 있습니다.');return;}
  const ids=[...new Set(state.cues.flatMap(cueMediaIds))];if(!ids.length)throw new Error('미리 올릴 큐가 없습니다.');
  ramPinnedSig=ids.join('|');$('ramPinAll').disabled=true;status(`큐 파일 ${ids.length}개를 메모리에 올리는 중…`);
  try{const r=await window.native.ramPin(ids);renderRam();status(r.failed.length?`${r.pinned}개 올림 · ${r.failed.length}개는 메모리 부족으로 디스크에서 재생: ${r.failed[0]}`:`큐 파일 ${r.pinned}개를 모두 메모리에 올렸습니다 (${gb(r.status.bytes)} GB).`,r.failed.length>0);}
  finally{$('ramPinAll').disabled=false;}
 });
 // ---- PGM timeline + speed (top-most on-air video) ----
 let scrubbing=false;
 const mainDeck=()=>engine.active.filter(Boolean).at(-1);
 const seekTime=d=>d.in+(d.out-d.in)*Number($('pgmSeek').value)/1000;
 $('pgmSeek').addEventListener('pointerdown',()=>{scrubbing=true;});
 $('pgmSeek').addEventListener('input',()=>{scrubbing=true;const d=mainDeck();if(d)$('programTime').textContent=fmt(seekTime(d));});
 $('pgmSeek').addEventListener('change',action(async()=>{const d=mainDeck();try{if(d)await engine.command('seek',{uid:d.uid,time:seekTime(d)});}finally{scrubbing=false;}}));
 $('pgmRate').onchange=action(async()=>{const d=mainDeck();if(d){const r=await engine.command('rate',{uid:d.uid,rate:Number($('pgmRate').value)});status(`재생 속도 ${r}× · ${d.cue.name} (오디오 트랙은 정상 속도)`);}});
 function renderScrub(){
  const d=mainDeck(),off=!d||locked||!(d.out>d.in);$('pgmSeek').disabled=off;$('pgmRate').disabled=off;
  if(!scrubbing){$('pgmSeek').value=d&&d.out>d.in?Math.round(Math.max(0,Math.min(1,(d.time-d.in)/(d.out-d.in)))*1000):0;const r=String(d?.rate||1);if($('pgmRate').value!==r)$('pgmRate').value=r;}
 }
 setInterval(()=>{renderMeter();renderScrub();},100);
 function renderAudioStatus(){
  const a=engine.audio,el=$('audioStatus');if(!a){el.textContent='AUDIO —';return;}
  const label=a.channelCount>=6?'AUDIO 5.1':`AUDIO ${a.channelCount===2?'2.0':a.channelCount+'CH'}`;
  if(el.textContent!==label)el.textContent=label;el.className=a.channelCount>=6?'ok':'warn';
  el.title=a.channelCount>=6?`6채널 출력 · ${a.sampleRate}Hz`:`장치가 최대 ${a.maxChannelCount}채널입니다. Windows 스피커 구성을 5.1로 바꾸거나 5.1 장치를 선택하세요. (5.1 소스는 다운믹스됨)`;
  if($('settings').open)$('audioInfo').textContent=`장치 최대 ${a.maxChannelCount}채널 · 출력 ${a.channelCount}채널 · ${a.sampleRate}Hz · ${a.state}${a.channelCount>=6?' · 5.1 출력 가능':' · ⚠ 5.1 아님 (다운믹스)'}${a.sinkError?' · 장치 오류: '+a.sinkError:''}`;
 }
 async function renderAudioDevices(){
  const select=$('audioDevice'),current=engine.audio?.sinkId||'';
  let devices=[];try{devices=await engine.command('audioDevices');}catch(e){error(e);}
  select.replaceChildren(new Option('시스템 기본 장치',''));for(const d of devices)select.add(new Option(d.label,d.id));
  select.value=devices.some(d=>d.id===current)?current:'';renderAudioStatus();
 }
 $('audioDevice').onchange=action(async()=>{await engine.command('setAudioSink',{id:$('audioDevice').value});renderAudioStatus();status('오디오 출력 장치를 변경했습니다 · '+$('audioDevice').selectedOptions[0].text);});
 $('refreshAudio').onclick=action(renderAudioDevices);
 $('audioTest').onclick=action(async()=>{$('audioTest').disabled=true;try{await engine.command('audioTest');}finally{$('audioTest').disabled=false;}});
 engine.onAudioTest=d=>{if(d.done){status('5.1 채널 테스트 완료 · L → R → C → LFE → SL → SR 순서로 들렸는지 확인하세요.');return;}status(`채널 테스트 ${d.channel+1}/6 · ${d.name}${d.outputChannels<6?` · ⚠ 현재 ${d.outputChannels}채널 출력이라 다운믹스됩니다`:''}`);};
 $('toolsStatus').textContent=environment.ffmpeg?'FFmpeg 연결됨':'FFmpeg 없음 · 기본 재생 가능';
 renderLibrary();renderQueue();renderLayers();renderSettings();inspector();
 status('준비 완료 · 레이어 01 영상 소리는 켜져 있고, 02–04는 음소거로 시작합니다. 오른쪽 레이어 패널에서 바꿀 수 있습니다.');
}

