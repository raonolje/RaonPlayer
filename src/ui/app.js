import {RemoteEngine as PlaybackEngine} from './remote-engine.js';
import {OUTPUT_FITS,OUTPUT_FIT_LABELS,normalizeOutputFit,describeOutputFit} from './output-fit.js';

const $=id=>document.getElementById(id);
const sources=[['pgm','PGM'],['pvw','PVW'],['layer0','레이어 01'],['layer1','레이어 02'],['layer2','레이어 03'],['layer3','레이어 04']];
const fmt=(value=0)=>{const n=Math.max(0,Number(value)||0);return `${String(Math.floor(n/60)).padStart(2,'0')}:${(n%60).toFixed(3).padStart(6,'0')}`;};
const sourceLabel=key=>sources.find(([s])=>s===key)?.[1]||'10뷰 격자';
const uuid=()=>crypto.randomUUID();
const EXTRA_FIELDS=['cueSaturation','cueBrightness','saturationNum','brightnessNum','cueBlackBefore','cueVolume','volumeNum','cueTrackVolume','trackVolumeNum','cueFadeIn','cueFadeOut','cueZoom','zoomNum','cueX','cueY','resetTransform'];
const CHANNELS=['L','R','C','LFE','SL','SR'];
const MODE_LABEL={once:'한 번',full:'전체 반복',loop:'구간 반복',pingpong:'핑퐁 ↔'};
const START_LABEL={cue:'큐와 함께',manual:'수동',delay:'지연'};
const channelLabel=n=>!n?'—':n===6?'5.1':n===8?'7.1':n===1?'MONO':n===2?'STEREO':n+'ch';
const initial=()=>({schema:'raon-player/1',name:'새 공연',media:[],cues:[],layers:Array.from({length:4},(_,i)=>({opacity:1,enabled:true,mute:i>0,fit:'contain',x:0,y:0,scale:1})),output:{width:1920,height:1080,fps:60,auto:true,fit:'contain'},outputs:[],views:Array.from({length:10},(_,i)=>i===0?'pgm':i===1?'pvw':`layer${(i-2)%4}`)});

init().catch(e=>{console.error(e);$('statusMessage').textContent=e.message;$('statusMessage').className='error';});

async function init(){
 let state=initial(),selectedId=null,dirty=false,locked=false,busy=false,transitioning=false,prepareSerial=0,autoPending=false,pendingAuto=null,projectSerial=0,followingAuto=false;
 // v0.14 operator UX: show mode, last GO'd cue (for the countdown), pause toggle, two-press BLACK.
 let showMode=localStorage.getItem('raon.showMode')==='1',lastGoId=null,holding=false,blackArmedUntil=0,lastScrolledId=null,mediaFilter='',restoringOutputs=false;
 const openLayerDetails=new Set();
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
 // Warnings that must not be missed during a show: red banner above the monitors until 확인.
 const warn=message=>{status(message,true);$('alertText').textContent=message;$('alertBanner').hidden=false;};
 $('alertDismiss').onclick=()=>{$('alertBanner').hidden=true;};
 // Show mode and output lock both protect the running show from edits.
 const editBlocked=()=>showMode||locked;
 const guardEdit=()=>{if(showMode)throw new Error('공연 모드에서는 큐를 편집할 수 없습니다. 위의 "공연 모드"를 눌러 끄세요.');if(locked)throw new Error('출력 잠금 중에는 큐를 편집할 수 없습니다.');};
 const action=fn=>async(...args)=>{try{return await fn(...args);}catch(e){error(e);}};
 window.playerShared={source:key=>engine.source(key),views:()=>state.views,sourceLabel,outputFullscreen:(id,full)=>window.native.outputFullscreen(id,full),info:()=>({output:state.output,fps:engine.fps,active:engine.active.map(d=>d?.cue.name||null)})};
 // Expose deterministic operations for local diagnostics and acceptance tests.
 window.playerDiagnostics={getState:()=>structuredClone(state),getEngine:()=>engine,addMedia:items=>addMedia(items),select:async id=>selectCue(id),go:()=>go(),loadProject:project=>loadProject(project),readPixel:(x,y)=>engine.command('pixel',{x,y})};
 engine.onError=e=>{console.error(e);warn(e.message||String(e));$('programState').textContent='HOLD / ERROR';};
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
 engine.onAuto=cue=>{followingAuto=true;lastGoId=cue.id;holding=false;renderHold();const index=state.cues.findIndex(c=>c.id===cue.id);selectedId=state.cues[index+1]?.id||cue.id;renderQueue();renderLayers();inspector();if(state.layers[cue.layer]?.pgm!==false)$('programTitle').textContent=cue.name;$('programState').textContent='ON AIR';$('readyState').textContent=state.cues[index+1]?'PREPARING':'END OF CUES';};
 engine.onEnd=deck=>{if(!deck.cue.auto||locked)return;pendingAuto=deck;void pumpAuto();};
 // ---- v0.15.3 several media → cues at once ----
 const mediaPicked=new Set();
 const pictureMedia=()=>{const query=mediaFilter.trim().toLowerCase();return state.media.filter(m=>!m.cache&&!m.name.startsWith('↔ ')&&m.kind!=='audio'&&!m.missing&&(!query||m.name.toLowerCase().includes(query)));};
 function renderMediaBatch(){
  for(const id of [...mediaPicked])if(!state.media.some(m=>m.id===id&&!m.missing))mediaPicked.delete(id);
  const visible=pictureMedia(),n=visible.filter(m=>mediaPicked.has(m.id)).length,blocked=editBlocked();
  $('addSelectedCues').textContent=n?`선택 큐 추가 (${n})`:'선택 큐 추가';$('addSelectedCues').disabled=!n||blocked;$('addAllCues').disabled=!visible.length||blocked;
  $('mediaSelectAll').checked=!!visible.length&&n===visible.length;$('mediaSelectAll').indeterminate=n>0&&n<visible.length;$('mediaSelectAll').disabled=!visible.length;
 }
 function addCuesFor(list){
  guardEdit();const first=state.cues.length;
  for(const m of list)state.cues.push({id:uuid(),name:m.name,mediaId:m.id,playbackMediaId:null,layer:0,in:0,out:m.kind==='image'?10:(m.duration||10),mode:'once',auto:false,tracks:[],saturation:100,brightness:100,volume:100,blackBefore:0,fadeIn:0,fadeOut:0,note:''});
  if(!list.length)return 0;mark();renderQueue();selectCue(state.cues[first].id).catch(error);return list.length;
 }
 function renderLibrary(){
  const list=$('mediaList');list.replaceChildren();
  const query=mediaFilter.trim().toLowerCase();
  state.media.filter(m=>!m.cache&&!m.name.startsWith('↔ ')&&(!query||m.name.toLowerCase().includes(query))).forEach(m=>{
   const item=document.createElement('div');item.className='media-item'+(m.missing?' missing':'')+(mediaPicked.has(m.id)?' picked':'');
   // v0.15.3: checkbox for adding several pictures to the cue list at once.
   if(m.kind!=='audio'&&!m.missing){const pick=document.createElement('input');pick.type='checkbox';pick.className='media-pick';pick.checked=mediaPicked.has(m.id);pick.title='선택 (선택 큐 추가)';pick.onclick=e=>e.stopPropagation();pick.onchange=()=>{if(pick.checked)mediaPicked.add(m.id);else mediaPicked.delete(m.id);item.classList.toggle('picked',pick.checked);renderMediaBatch();};item.append(pick);}
   // Drag a picture onto the cue list to add a cue there (audio: onto a cue row as a track).
   item.draggable=!m.missing;item.ondragstart=e=>{e.dataTransfer.setData('application/x-raon-media',m.id);e.dataTransfer.effectAllowed='copy';};
   const title=document.createElement('strong');title.textContent=(m.kind==='image'?'▧ ':m.kind==='audio'?'♪ ':'▷ ')+m.name;title.title=m.path;
   const info=document.createElement('p');info.textContent=m.missing?'파일 누락 · 다시 연결 필요':m.kind==='audio'?`오디오 · ${fmt(m.duration)} · ${m.codec||'오디오'} · ${channelLabel(m.audioChannels)}`:`${m.width||'?'}×${m.height||'?'} · ${m.kind==='image'?'IMAGE':fmt(m.duration)} · ${m.codec||'기본 디코더'}${m.alpha?' · ALPHA':''}${m.hasAudio?' · ♪'+channelLabel(m.audioChannels):''}`;info.title=info.textContent;
   const actions=document.createElement('div');actions.className='actions';
   const add=document.createElement('button');add.className='small accent';add.textContent=m.missing?'다시 연결':m.kind==='audio'?'♪ 선택 큐에 추가':'＋ 큐 추가';
   add.onclick=action(async()=>{guardEdit();if(m.missing){const replacement=await window.native.relink(m.id);if(replacement){Object.assign(m,replacement);for(const c of state.cues)if(c.mediaId===m.id)c.playbackMediaId=null;renderLibrary();renderQueue();if(selected()?.mediaId===m.id||selected()?.tracks?.some(t=>t.mediaId===m.id))await selectCue(selectedId);mark();}}else if(m.kind==='audio')await addTrack(m);else addCue(m);});
   const remove=document.createElement('button');remove.className='small';remove.textContent='빼기';remove.title='미디어 목록에서 뺍니다 (원본 파일은 지우지 않습니다)';remove.onclick=action(()=>{guardEdit();return removeMedia(m);});
   actions.append(add,remove);
   queueMicrotask(renderMediaBatch);
   // Only for codecs the player may not decode (H.265, ProRes …); H.264/VP9/AV1 need no conversion.
   if(m.kind==='video'&&!m.missing&&environment.ffmpeg&&!m.sourceId&&!(m.codec&&PLAYABLE.has(String(m.codec).toLowerCase()))){const convert=document.createElement('button');convert.className='small compat';convert.textContent='호환 변환';convert.title='로컬에서 H.264 MP4 또는 알파 VP9 WebM 호환본 생성';convert.onclick=action(async()=>{guardEdit();
    $('job').querySelector('h2').textContent='공연용 호환 포맷 변환';$('job').querySelector('p').textContent='원본을 유지하고 로컬 호환본을 만듭니다. 알파는 VP9 WebM으로 보존하며, 일반 영상은 H.264 MP4로 변환합니다.';$('job').showModal();$('jobProgress').textContent='로컬 변환 준비 중…';
    try{const result=await window.native.transcode(m.id);await addMedia([result]);status('호환본을 미디어에 추가했습니다. 새 큐로 추가해 사용하세요.');}finally{$('job').close();}
   });actions.append(convert);}
   item.append(title,info,actions);list.append(item);
  });{const total=state.media.filter(m=>!m.cache&&!m.name.startsWith('↔ ')).length;$('mediaCount').textContent=query?`${list.children.length} / ${total}개 파일`:total+'개 파일';}
  const compat=state.media.filter(needsCompat).length;$('transcodeAll').textContent=compat?`호환 변환 일괄 (${compat})`:'호환 변환 일괄';$('transcodeAll').disabled=!compat||!environment.ffmpeg;
 }
 function renderQueue(){
  const body=$('cueList'),order=state.cues.map(c=>c.id).join('|'),live=activeIds();
  if(order!==queueOrder){body.replaceChildren();queueRows.clear();queueOrder=order;
   for(const c of state.cues){const row=document.createElement('tr');row.dataset.id=c.id;for(let i=0;i<7;i++)row.append(document.createElement('td'));row.onclick=action(()=>selectCue(c.id));
    // Drag rows to reorder (not in show mode / while locked).
    row.draggable=true;row.ondragstart=e=>{if(editBlocked()){e.preventDefault();return;}e.dataTransfer.setData('application/x-raon-cue',c.id);e.dataTransfer.effectAllowed='move';row.classList.add('dragging');};row.ondragend=()=>row.classList.remove('dragging');
    queueRows.set(c.id,row);body.append(row);}
  }
  state.cues.forEach((c,i)=>{
   const onAir=live.has(c.id),next=c.id===selectedId;
   const row=queueRows.get(c.id),className=[next?'selected':'',onAir?'onair':''].join(' ');if(row.className!==className)row.className=className;
   const missing=mediaById(c.mediaId)?.missing,ready=engine.prepared?.cue.id===c.id;
   const label=missing?'MISSING':onAir&&!(next&&ready)?'ON AIR':ready?'NEXT · READY':next?'NEXT':c.mode==='pingpong'&&!c.playbackMediaId?'FILE':'STANDBY';
   const colored=(c.saturation??100)!==100||(c.brightness??100)!==100,tracks=c.tracks?.length||0;
   const modeLabel=(c.blackBefore>0?`■${c.blackBefore}s → `:'')+(c.fadeIn>0?`◑${c.fadeIn}s `:'')+(MODE_LABEL[c.mode]||c.mode)+(c.fadeOut>0?` ◐${c.fadeOut}s`:'')+(tracks?` · ♪${tracks}${(c.trackVolume??100)!==100?` ${c.trackVolume}%`:''}`:'')+(colored?' · 색':'')+((c.volume??100)!==100?` · 🔊${c.volume}%`:'')+((c.zoom??100)!==100||c.x||c.y?` · ⤢${c.zoom??100}%`:'');
   const range=c.mode==='full'?'전체':`${fmt(c.in)} → ${fmt(c.out)}`;
   const values=[String(i+1).padStart(2,'0'),c.name,c.note||'','L'+(c.layer+1),range,(c.auto?'⤵ ':'')+modeLabel,label];
   values.forEach((v,index)=>{const td=row.children[index];if(td.textContent!==v)td.textContent=v;if(index===2&&td.title!==v)td.title=v;if(index===6){const cls=label==='NEXT · READY'?'ready':label==='MISSING'?'error':label==='ON AIR'?'onair-label':'';if(td.className!==cls)td.className=cls;}});
  });$('queueEmpty').hidden=state.cues.length>0;$('cueCount').textContent=String(state.cues.length);
  // Keep NEXT in view: scroll once each time the NEXT cue changes (not while the operator scrolls around).
  if(selectedId&&selectedId!==lastScrolledId){lastScrolledId=selectedId;const row=queueRows.get(selectedId);if(row)scrollQueueTo(row);}
  const pending=state.cues.filter(c=>c.mode==='pingpong'&&!c.playbackMediaId).length,ppLabel=pending?`핑퐁 일괄 생성 (${pending})`:'핑퐁 일괄 생성';
  if($('pingpongAll').textContent!==ppLabel)$('pingpongAll').textContent=ppLabel;$('pingpongAll').disabled=!pending||!environment.ffmpeg;
 }
 function inspector(){
  const c=selected(),blocked=editBlocked();const fields=['cueName','cueLayer','cueIn','cueOut','cueMode','cueAuto','cueNote',...EXTRA_FIELDS,'editTracks','resetColor'];fields.forEach(id=>$(id).disabled=!c||blocked);
  $('prepareLoop').disabled=!c||blocked||c.mode!=='pingpong'||!!c.playbackMediaId||!environment.ffmpeg;$('prepareLoop').hidden=!c||c.mode!=='pingpong';
  for(const id of ['duplicateCue','moveTop','moveUp','moveDown','moveBottom','moveTo','deleteCue'])$(id).disabled=!c||blocked;
  renderNext();renderMarks();
  if(!c){$('cueBlackBefore').value='';$('cueFadeIn').value='';$('cueFadeOut').value='';showVolume(100);showTrackVolume(100);showTransform({});$('cueNote').value='';$('trackCount').textContent='0';showColor(100,100);return;}
  $('cueName').value=c.name;$('cueLayer').value=String(c.layer);$('cueIn').value=c.in;$('cueOut').value=c.out;$('cueMode').value=c.mode;$('cueAuto').checked=c.auto;$('cueNote').value=c.note||'';
  // Arrow keys in IN/OUT step one frame of the clip.
  {const fps=mediaById(c.mediaId)?.fps||0,step=fps>0?String(Math.round(1e6/fps)/1e6):'0.001';$('cueIn').step=step;$('cueOut').step=step;$('frameHint').textContent=fps>0?`${Math.round(fps*1000)/1000}fps · ↑↓ 1프레임`:'';}
  for(const id of ['cueIn','cueOut'])$(id).disabled=c.mode==='full'||blocked;
  $('cueBlackBefore').value=c.blackBefore||0;$('cueFadeIn').value=c.fadeIn||0;$('cueFadeOut').value=c.fadeOut||0;showVolume(c.volume??100);showTrackVolume(c.trackVolume??100);showTransform(c);$('trackCount').textContent=String(c.tracks?.length||0);showColor(c.saturation??100,c.brightness??100);
  $('selectedName').textContent=c.name;$('cacheState').textContent=c.mode==='pingpong'?(c.playbackMediaId?'핑퐁 파일 준비됨 · 영상 전용 (오디오는 트랙으로)':'핑퐁 파일을 먼저 생성하세요'):c.mode==='full'?'영상 처음부터 끝까지 반복합니다':c.mode==='loop'?'IN→OUT 구간을 반복합니다':'구간 편집은 다음 GO에 반영됩니다';
  if($('tracksDialog').open)renderTrackRows();
 }
 function showTransform(c){const z=c.zoom??100;$('cueZoom').value=z;for(const [id,v] of [['zoomNum',z],['cueX',c.x||0],['cueY',c.y||0]])if(document.activeElement!==$(id))$(id).value=v;}
 function showTrackVolume(v){$('cueTrackVolume').value=v;if(document.activeElement!==$('trackVolumeNum'))$('trackVolumeNum').value=v;}
function showVolume(v){$('cueVolume').value=v;if(document.activeElement!==$('volumeNum'))$('volumeNum').value=v;}
 function showColor(s,b){$('cueSaturation').value=s;$('cueBrightness').value=b;for(const [id,v] of [['saturationNum',s],['brightnessNum',b]])if(document.activeElement!==$(id))$(id).value=v;}
 // Scroll only the cue list itself to show the NEXT row (scrollIntoView moved the whole screen too).
 function scrollQueueTo(row){const box=$('queueScroll'),head=box.querySelector('thead')?.offsetHeight||0,r=row.getBoundingClientRect(),b=box.getBoundingClientRect();
  if(showMode){box.scrollTop+=r.top-b.top-(b.height-r.height)/2;return;}
  if(r.top<b.top+head)box.scrollTop-=b.top+head-r.top;else if(r.bottom>b.bottom)box.scrollTop+=r.bottom-b.bottom;}
 // ---- v0.14 transport: NEXT (name · memo · auto), ON AIR countdown, pause toggle ----
 const goDeck=()=>engine.active.find(d=>d&&d.cue.id===lastGoId)||engine.active.filter(Boolean).at(-1)||null;
 function renderNext(){
  const c=selected(),name=c?c.name:'선택된 큐 없음';if($('selectedName').textContent!==name)$('selectedName').textContent=name;
  const note=c?.note||'';if($('nextNote').textContent!==note)$('nextNote').textContent=note;
  const d=goDeck(),cue=d&&state.cues.find(x=>x.id===d.cue.id),index=cue?state.cues.indexOf(cue):-1;
  const auto=cue?.auto&&state.cues[index+1]?.id===c?.id?'ON AIR 큐가 끝나면 자동으로 나갑니다':'';if($('autoInfo').textContent!==auto)$('autoInfo').textContent=auto;
 }
 function renderClock(){
  const d=goDeck(),el=$('remainTime');let text='—',cls='',name='송출 없음';
  if(d){name=d.cue.name;const mode=d.cue.mode;
   if(d.ended){text='END';cls='alert';}
   else if(mode!=='once'&&d.media?.kind!=='image'){text=mode==='pingpong'?'핑퐁 반복 중':'반복 중';cls='loop';}
   else if(d.media?.kind==='image'){text='이미지';cls='loop';}
   else{const left=Math.max(0,(d.out-d.time)/(d.rate||1));text=(left>=60?String(Math.floor(left/60)).padStart(2,'0')+':':'00:')+(left%60).toFixed(1).padStart(4,'0');cls=left<=5?'alert':left<=10?'warn':'';}
   if(holding&&!d.ended)text='Ⅱ '+text;}
  if(el.textContent!==text)el.textContent=text;if(el.className!==cls)el.className=cls;if($('onairName').textContent!==name)$('onairName').textContent=name;
 }
 function renderHold(){$('hold').textContent=holding?'▶ 재개':'Ⅱ 일시정지';$('hold').classList.toggle('paused',holding);}
 // IN/OUT ← current PGM position, when this cue's clip is on air (rehearsal: GO, pause or scrub, mark).
 const markDeck=c=>c&&engine.active.find(d=>d&&d.media?.id===c.mediaId&&d.media?.kind==='video');
 function renderMarks(){const c=selected(),ok=!!markDeck(c)&&!editBlocked()&&c.mode!=='full';$('markIn').disabled=!ok;$('markOut').disabled=!ok;}
 function renderLayers(){
  const list=$('layerList');list.replaceChildren();
  state.layers.forEach((layer,i)=>{
   const item=document.createElement('section');item.className='layer-item';
   const head=document.createElement('div');head.className='layer-head';const title=document.createElement('strong');title.textContent=`${String(i+1).padStart(2,'0')} · ${i===0?'배경':i===3?'최상단':'레이어'}`;
   const enable=document.createElement('input');enable.type='checkbox';enable.checked=layer.enabled;enable.disabled=locked;enable.title='레이어 표시';enable.onchange=()=>{layer.enabled=enable.checked;mark();};
   const name=document.createElement('div');name.className='layer-name';name.id=`layerName${i}`;name.textContent=engine.active[i]?.cue.name||'비어 있음';
   const controls=document.createElement('div');controls.className='layer-controls';const opacity=document.createElement('input');opacity.type='range';opacity.min='0';opacity.max='1';opacity.step='.01';opacity.value=layer.opacity;opacity.disabled=locked;opacity.setAttribute('aria-label',`레이어 ${i+1} 불투명도`);
   const value=document.createElement('input');value.type='number';value.className='num-box';value.min='0';value.max='100';value.step='1';value.value=String(Math.round(layer.opacity*100));value.disabled=locked;value.title='불투명도 숫자 입력 (0–100%) · Enter';value.setAttribute('aria-label',`레이어 ${i+1} 불투명도 숫자 입력 (%)`);const pct=document.createElement('span');pct.className='num-unit';pct.textContent='%';
   const setOpacity=v=>{layer.opacity=Math.max(0,Math.min(100,Math.round(Number(v)||0)))/100;opacity.value=layer.opacity;mark();};
   opacity.oninput=()=>{layer.opacity=Number(opacity.value);value.value=String(Math.round(layer.opacity*100));mark();};value.oninput=()=>{if(value.value!==''&&Number.isFinite(Number(value.value)))setOpacity(value.value);};value.onchange=()=>{setOpacity(value.value===''?100:value.value);value.value=String(Math.round(layer.opacity*100));};value.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();value.blur();}};controls.append(opacity,value,pct);
   const row=document.createElement('div');row.className='layer-row';
   const fitLabel=document.createElement('label');fitLabel.textContent='맞춤';const fit=document.createElement('select');for(const [v,l] of [['contain','FIT'],['cover','FILL / CROP'],['stretch','STRETCH']]){const o=new Option(l,v);fit.add(o);}fit.value=layer.fit;fit.disabled=locked;fit.onchange=()=>{layer.fit=fit.value;mark();};fitLabel.append(fit);
   const muteLabel=document.createElement('label');muteLabel.className='check';const mute=document.createElement('input');mute.type='checkbox';mute.checked=layer.mute;mute.disabled=locked;mute.onchange=()=>{layer.mute=mute.checked;engine.active[i]?.setMuted(layer.mute);mark();};muteLabel.append(mute,'음소거');row.append(fitLabel,muteLabel);
   const pgmLabel=document.createElement('label');pgmLabel.className='check';pgmLabel.title='끄면 이 레이어는 PGM(공연 출력)·PVW에 합성되지 않고, 이 레이어를 소스로 연 출력 창(예: PAN)에만 나갑니다';const pgm=document.createElement('input');pgm.type='checkbox';pgm.checked=layer.pgm!==false;pgm.disabled=locked;pgm.onchange=()=>{layer.pgm=pgm.checked;mark();renderLayers();};pgmLabel.append(pgm,'PGM에 합성');row.append(pgmLabel);
   const transform=document.createElement('div');transform.className='layer-row layer-transform';
   for(const [key,label,min,max,step] of [['x','X · px',-16384,16384,1],['y','Y · px',-16384,16384,1],['scale','크기 배율',.05,4,.01]]){const l=document.createElement('label');l.textContent=label;const input=document.createElement('input');input.type='number';input.min=min;input.max=max;input.step=step;input.value=layer[key];input.disabled=locked;input.onchange=()=>{layer[key]=Math.min(max,Math.max(min,Number(input.value)||0));input.value=layer[key];mark();};l.append(input);transform.append(l);}
   const clear=document.createElement('button');clear.textContent='비우기';clear.className='small';clear.title='이 레이어의 영상을 내립니다';clear.disabled=locked||!engine.active[i];clear.onclick=()=>{if(locked)return;engine.active[i]?.dispose();engine.active[i]=null;renderLayers();renderQueue();};
   // Compact head for the show (show · mute · clear); fine adjustment folds away.
   const showLabel=document.createElement('label');showLabel.className='check';showLabel.title='레이어 표시 (끄면 이 레이어를 합성하지 않음)';showLabel.append(enable);
   muteLabel.title='이 레이어 영상 소리 끄기';if(layer.pgm===false){const tag=document.createElement('span');tag.className='layer-tag';tag.textContent='PGM 제외';tag.title='이 레이어는 PGM에 합성되지 않고 레이어 출력 창(PAN 등)에만 나갑니다';name.append(tag);}head.append(title,showLabel,muteLabel,clear);
   const details=document.createElement('details');details.open=openLayerDetails.has(i);details.ontoggle=()=>{details.open?openLayerDetails.add(i):openLayerDetails.delete(i);};
   const summary=document.createElement('summary');summary.textContent=`세부 조정 · 불투명도 ${Math.round(layer.opacity*100)}% · ${{contain:'FIT',cover:'FILL',stretch:'STRETCH'}[layer.fit]||'FIT'}${layer.x||layer.y||layer.scale!==1?' · 위치/크기 변경됨':''}${layer.pgm===false?' · PGM 제외':''}`;
   row.replaceChildren(fitLabel);details.append(summary,controls,row,transform);
   item.append(head,name,details);list.append(item);
  });
 }
 async function addMedia(items){
  const errors=[];for(const item of items){if(item.error){errors.push(`${item.name}: ${item.error}`);continue;}const existing=state.media.find(m=>m.path===item.path);if(!existing)state.media.push(item);}
  renderLibrary();inspector();mark();status(errors.length?errors.join(' / '):'미디어를 불러왔습니다. 큐에 추가하세요.',!!errors.length);
 }
 function addCue(m,index=state.cues.length){
  guardEdit();if(m.kind==='audio')return addTrack(m);
  const cue={id:uuid(),name:m.name,mediaId:m.id,playbackMediaId:null,layer:0,in:0,out:m.kind==='image'?10:(m.duration||10),mode:'once',auto:false,tracks:[],saturation:100,brightness:100,volume:100,blackBefore:0,fadeIn:0,fadeOut:0,note:''};state.cues.splice(Math.max(0,Math.min(index,state.cues.length)),0,cue);mark();selectCue(cue.id).catch(error);
 }
 // Audio tracks: BGM starts with the cue by default, SFX waits for a manual
 // trigger. Track edits are applied live, also to the cue on air.
 function newTrack(m,kind){return {id:'t'+uuid().slice(0,8),mediaId:m.id,kind,volume:1,loop:false,offset:0,start:kind==='sfx'?'manual':'cue',delay:0,channels:[]};}
 async function addTrack(m,kind=null,target=null){
  guardEdit();const c=target||selected();if(!c)throw new Error('오디오를 넣을 큐를 먼저 선택하세요.');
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
   $('readyState').textContent='READY';$('readyState').className='status ready';$('go').disabled=locked;renderQueue();ramSweep();if(ramWarning)warn(`다음 큐(${c.name})를 메모리에 올리지 못해 디스크에서 재생합니다: ${ramWarning}`);else status('다음 큐 준비 완료 · GO로 공연 출력에 반영');return true;
  }catch(e){if(serial!==prepareSerial)return false;$('readyState').textContent='ERROR';$('readyState').className='status error';renderQueue();throw e;}
 }
 async function go(){
  if(locked)throw new Error('출력 잠금을 해제하세요.');if(busy)return false;
  if(!engine.prepared?.ready)throw new Error('먼저 다음 큐를 READY 상태로 준비하세요.');busy=true;$('go').disabled=true;
  try{await engine.sync(state,locked);
   const nextCue=engine.prepared.cue,live=state.cues.find(c=>c.id===nextCue.id)||nextCue,dissolve=Number(live.blackBefore)||0,outgoing=engine.active[nextCue.layer];
   if(dissolve>0&&outgoing){transitioning=true;$('programState').textContent=`■ BLACK ${dissolve}s`;status(`블랙 디졸브 ${dissolve}초 · ${outgoing.cue.name} → ${nextCue.name}`);}
   let deck;try{deck=await engine.go();}finally{transitioning=false;}
   lastGoId=deck.cue.id;holding=false;renderHold();if(document.activeElement&&document.activeElement!==document.body)document.activeElement.blur();
   $('pgmEmpty').hidden=true;if(state.layers[deck.cue.layer]?.pgm!==false)$('programTitle').textContent=deck.cue.name;$('programState').textContent='ON AIR';$('programState').className='status ready';
   renderLayers();renderQueue();ramSweep();status(`ON AIR · ${deck.cue.name}`);const index=state.cues.findIndex(c=>c.id===deck.cue.id);const next=state.cues[index+1];if(next)await selectCue(next.id);else{$('readyState').textContent='END OF CUES';$('readyState').className='status';$('previewTitle').textContent='마지막 큐';renderQueue();}return true;
  }finally{busy=false;$('go').disabled=locked||!engine.prepared?.ready;if(pendingAuto)queueMicrotask(pumpAuto);}
 }
 async function loadProject(project){
  if(locked)throw new Error('프로젝트를 바꾸기 전에 출력 잠금을 해제하세요.');++projectSerial;pendingAuto=null;clearTimeout(autosaveTimer);engine.hold();engine.black();engine.clearPreview();state=project;selectedId=null;ramSweep();if(ramPinnedSig){ramPinnedSig='';window.native.ramPin([]).catch(error);}engine.layers=state.layers;await engine.resize(state.output);await engine.sync(state,locked);$('projectName').textContent=state.name;$('pgmEmpty').hidden=false;$('pvwEmpty').hidden=false;$('programTitle').textContent='출력 대기';$('programState').textContent='STANDBY';renderLibrary();document.querySelector('.library').scrollTop=0;renderQueue();renderLayers();inspector();renderSettings();dirty=false;$('dirtyStatus').textContent='프로젝트 불러옴';lastGoId=null;holding=false;renderHold();lastScrolledId=null;$('alertBanner').hidden=true;renderOutputsSaved();if(state.cues.length)await selectCue(state.cues[0].id);
  const missing=state.media.filter(m=>m.missing&&!m.cache).length,saved=state.outputs?.length||0;
  if(missing)warn(`누락된 미디어 ${missing}개 · 미디어 목록에서 "다시 연결"하세요.`);
  status(`프로젝트를 불러왔습니다.${saved?` 저장된 출력 창 ${saved}개 · 위의 "출력 복원"으로 다시 열 수 있습니다.`:' 출력 설정을 확인하세요.'}`);
 }
 function renderSettings(){
  $('outWidth').value=state.output.width;$('outHeight').value=state.output.height;$('outFps').value=state.output.fps;$('outAuto').checked=state.output.auto!==false;for(const id of ['outWidth','outHeight'])$(id).disabled=$('outAuto').checked;renderCanvasStatus();
  const select=$('displaySelect'),previousDisplay=select.value;select.replaceChildren();environment.displays.forEach((d,i)=>select.add(new Option(displayLabel(d,i),String(d.id))));if([...select.options].some(o=>o.value===previousDisplay))select.value=previousDisplay;renderAlias();
  const fitSelect=$('outputFit');if(!fitSelect.options.length)OUTPUT_FITS.forEach(([v,l])=>fitSelect.add(new Option(l,v)));fitSelect.value=normalizeOutputFit(state.output.fit);renderOutputFitInfo();
  const views=$('viewSettings');views.replaceChildren();state.views.forEach((source,i)=>{const row=document.createElement('div');row.className='view-setting';const label=document.createElement('label');label.textContent=`VIEW ${String(i+1).padStart(2,'0')}`;const select=document.createElement('select');sources.forEach(([v,l])=>select.add(new Option(l,v)));select.value=source;select.onchange=()=>{state.views[i]=select.value;mark();};row.append(label,select);views.append(row);});
  $('diagnostics').textContent=JSON.stringify({version:environment.version,render:'독립 재생 엔진 / WebGL · 운영 미리보기 10 FPS',maxTexture:engine.pgm.maxTexture,ffmpeg:environment.ffmpeg,ffprobe:environment.ffprobe,videoDecode:environment.gpu.video_decode,compositing:environment.gpu.gpu_compositing,physicalDisplays:environment.displays.length,cache:environment.cacheDir},null,2);renderOutputList();
 }
 // ---- monitors: readable names (number · pixels · position), per-PC aliases ----
 const displayKey=d=>`${d.bounds.width}x${d.bounds.height}@${d.bounds.x},${d.bounds.y}`;
 const aliases=()=>{try{return JSON.parse(localStorage.getItem('raon.displayAliases')||'{}');}catch{return {};}};
 function displayLabel(d,i){
  const a=aliases()[displayKey(d)],sf=d.scaleFactor||1,w=Math.round(d.bounds.width*sf),h=Math.round(d.bounds.height*sf),p=environment.displays.find(x=>x.primary)||environment.displays[0];let pos='';
  if(p&&!d.primary&&p!==d){const dx=d.bounds.x-p.bounds.x,dy=d.bounds.y-p.bounds.y;pos=dx>=p.bounds.width?'오른쪽':dx+d.bounds.width<=0?'왼쪽':dy>=p.bounds.height?'아래':dy+d.bounds.height<=0?'위':'';}
  return `${i+1}번${a?` · ${a}`:''} · ${w}×${h}${d.primary||p===d?' · 주 모니터':pos?' · '+pos:''}`;
 }
 const displayName=id=>{const i=environment.displays.findIndex(d=>String(d.id)===String(id));return i<0?'없는 모니터':displayLabel(environment.displays[i],i);};
 function renderAlias(){const d=environment.displays.find(d=>String(d.id)===$('displaySelect').value);$('displayAlias').value=d?aliases()[displayKey(d)]||'':'';}
 $('saveAlias').onclick=()=>{const d=environment.displays.find(d=>String(d.id)===$('displaySelect').value);if(!d)return;const all=aliases(),v=$('displayAlias').value.trim();if(v)all[displayKey(d)]=v;else delete all[displayKey(d)];localStorage.setItem('raon.displayAliases',JSON.stringify(all));const keep=$('displaySelect').value;renderSettings();$('displaySelect').value=keep;status(v?`모니터 이름을 "${v}"(으)로 저장했습니다 (이 PC).`:'모니터 이름을 지웠습니다.');};
 // ---- output windows: saved in the project, restored with one button ----
 function savedOutputFor(source,displayId,fullscreen,fit,view){const i=environment.displays.findIndex(d=>String(d.id)===String(displayId)),d=environment.displays[i];return {source,fullscreen:!!fullscreen,fit:normalizeOutputFit(fit),view:fit==='pan'&&view?{width:view.width,height:view.height}:null,display:d?{id:String(d.id),x:d.bounds.x,y:d.bounds.y,width:d.bounds.width,height:d.bounds.height,index:i}:null};}
 function syncSavedOutputs(){if(restoringOutputs)return;const next=[...outputWindows.values()].filter(o=>!o.window.closed).map(o=>o.saved);if(JSON.stringify(next)!==JSON.stringify(state.outputs||[])){state.outputs=next;mark();}renderOutputsSaved();}
 // Same id → same position and size → same size → same order → primary.
 function findDisplay(saved){const list=environment.displays,s=saved?.display;if(!s)return list.find(d=>d.primary)||list[0];
  return list.find(d=>String(d.id)===s.id)||list.find(d=>d.bounds.x===s.x&&d.bounds.y===s.y&&d.bounds.width===s.width&&d.bounds.height===s.height)||list.find(d=>!d.primary&&d.bounds.width===s.width&&d.bounds.height===s.height)||list.find(d=>d.bounds.width===s.width&&d.bounds.height===s.height)||list[s.index]||list.find(d=>d.primary)||list[0];}
 function renderOutputsSaved(){
  const saved=state.outputs||[],open=[...outputWindows.values()].filter(o=>!o.window.closed).length;
  $('restoreOutputsTop').hidden=!saved.length||open>0;$('restoreOutputsTop').textContent=`출력 복원 (${saved.length})`;$('restoreOutputs').disabled=!saved.length;
  $('outputSavedInfo').textContent=saved.length?'이 프로젝트에 저장된 출력 창: '+saved.map(o=>`${sourceLabel(o.source)} → ${(()=>{const d=findDisplay(o);return d?displayName(d.id):'주 모니터';})()}${o.fullscreen?' · 전체 화면':''}${o.source!=='multiview'?' · '+OUTPUT_FIT_LABELS[o.fit]:''}`).join(' / '):'저장된 출력 창 구성이 없습니다.';
 }
 async function restoreOutputs(){
  const saved=state.outputs||[];if(!saved.length)throw new Error('이 프로젝트에 저장된 출력 창 구성이 없습니다.');
  environment=await window.native.environment();restoringOutputs=true;let opened=0;const failed=[];
  try{for(const o of saved){const d=findDisplay(o);const already=[...outputWindows.values()].some(w=>!w.window.closed&&w.source===o.source&&String(w.saved.display?.id)===String(d?.id));if(already)continue;
   try{await openOutput(o.source,{display:d?String(d.id):$('displaySelect').value,fullscreen:o.fullscreen,fit:o.fit,view:o.view});opened++;}catch(e){failed.push(`${sourceLabel(o.source)}: ${e.message}`);}}}
  finally{restoringOutputs=false;renderOutputsSaved();}
  if(failed.length)warn(`출력 창 ${opened}개 복원, ${failed.length}개 실패 · ${failed.join(' / ')}`);else status(`출력 창 ${opened}개를 저장된 구성대로 열었습니다.`);
 }
 $('restoreOutputs').onclick=action(restoreOutputs);$('restoreOutputsTop').onclick=action(restoreOutputs);
 function renderOutputList(){
  const list=$('outputList'),key=[...outputWindows.entries()].map(([id,o])=>id+(o.window.closed?'x':'')+o.fit).join('|');if(list.dataset.key===key)return;list.dataset.key=key;list.replaceChildren();
  for(const [id,item] of outputWindows){if(item.window.closed){outputWindows.delete(id);continue;}const row=document.createElement('div');row.className='output-line';const name=document.createElement('span');name.textContent=`${sourceLabel(item.source)} → ${item.saved.display?displayName(item.saved.display.id):'주 모니터'}${item.saved.fullscreen?' · 전체 화면':''}${item.fit==='pan'&&item.saved.view?` · PAN 보이는 영역 ${item.saved.view.width}×${item.saved.view.height}`:''}`;const close=document.createElement('button');close.className='small';close.textContent='창 닫기';close.onclick=()=>{item.window.close();outputWindows.delete(id);renderOutputList();syncSavedOutputs();};row.append(name);if(item.source!=='multiview'){const fit=document.createElement('select');fit.title='이 창의 출력 맞춤';OUTPUT_FITS.forEach(([v])=>fit.add(new Option(OUTPUT_FIT_LABELS[v],v)));fit.value=item.fit||'contain';fit.onchange=action(async()=>{if(locked){fit.value=item.fit;throw new Error('출력 잠금을 해제하세요.');}if(fit.value==='pan'&&!/^layer[0-3]$/.test(item.source)){fit.value=item.fit;throw new Error('PAN 맞춤은 레이어 소스 창에서만 쓸 수 있습니다.');}const view=fit.value==='pan'?item.saved.view||panDefaultView():null;await engine.command('setOutputFit',{id,fit:fit.value,view});item.fit=fit.value;item.saved.fit=fit.value;item.saved.view=view;syncSavedOutputs();status(sourceLabel(item.source)+' 창 맞춤: '+OUTPUT_FIT_LABELS[fit.value]);});row.append(fit);}row.append(close);list.append(row);}
 }
 engine.onOutputClosed=id=>{outputWindows.delete(id);renderOutputList();syncSavedOutputs();};
 async function openOutput(source,opts={}){
  renderOutputList();if(outputWindows.size>=10)throw new Error('독립 출력 창은 최대 10개입니다.');
  const id=uuid(),fit=normalizeOutputFit(opts.fit??state.output.fit),display=opts.display??$('displaySelect').value,fullscreen=opts.fullscreen??$('fullScreen').checked,view=fit==='pan'?opts.view||panDefaultView():null;
  if(fit==='pan'&&!/^layer[0-3]$/.test(source))throw new Error('PAN 맞춤은 레이어 소스(레이어 01–04) 창에서만 쓸 수 있습니다.');
  await engine.command('openOutput',{id,source,display,fullscreen,fit,view});
  const win={closed:false,close(){this.closed=true;engine.fire('closeOutput',{id});}};outputWindows.set(id,{window:win,source,fit,saved:savedOutputFor(source,display,fullscreen,fit,view)});renderOutputList();syncSavedOutputs();status(sourceLabel(source)+' 독립 창을 열었습니다.');return {id};
 }
 window.playerDiagnostics.openOutput=openOutput;
 $('importMedia').onclick=action(async()=>{guardEdit();await addMedia(await window.native.importMedia());});
 $('mediaSearch').oninput=()=>{mediaFilter=$('mediaSearch').value;renderLibrary();};
 $('go').onclick=action(go);
 // 일시정지 / 재개: one toggle button (P).
 const pauseShow=()=>{pendingAuto=null;++projectSerial;engine.hold();holding=true;renderHold();$('programState').textContent='HOLD';status('현재 프레임에서 일시정지했습니다. 다시 누르면 재개합니다.');};
 const resumeShow=()=>{engine.resume();holding=false;renderHold();$('programState').textContent='ON AIR';status('재생을 재개했습니다.');};
 $('hold').onclick=()=>holding?resumeShow():pauseShow();
 $('resume').onclick=resumeShow;
 // BLACK needs two presses within 2 s (button or B B); Esc cancels.
 const doBlack=()=>{if(locked)throw new Error('출력 잠금을 해제하세요.');pendingAuto=null;++projectSerial;engine.black();holding=false;renderHold();$('pgmEmpty').hidden=true;$('programTitle').textContent='BLACK';$('programState').textContent='BLACK';renderLayers();renderQueue();ramSweep();status('출력을 BLACK으로 전환했습니다.');};
 const disarmBlack=()=>{blackArmedUntil=0;$('black').classList.remove('armed');$('black').textContent='BLACK';};
 const pressBlack=()=>{if(locked)throw new Error('출력 잠금을 해제하세요.');if(performance.now()<blackArmedUntil){disarmBlack();doBlack();return;}blackArmedUntil=performance.now()+2000;$('black').classList.add('armed');$('black').textContent='한 번 더 = BLACK';status('BLACK: 2초 안에 한 번 더 누르면 출력이 꺼집니다 (Esc 취소).');setTimeout(()=>{if(blackArmedUntil&&performance.now()>=blackArmedUntil)disarmBlack();},2100);};
 // 페이드 아웃 (v0.15.3): to black and stop; BGM marked "페이드 아웃 후에도 계속" goes on.
 const doFadeOut=async()=>{if(locked)throw new Error('출력 잠금을 해제하세요.');pendingAuto=null;const r=await engine.command('fadeOut');if(!r?.layers){status('페이드 아웃할 송출 영상이 없습니다.');return;}status(`페이드 아웃 ${r.seconds}초 · 끝나면 블랙에서 멈춥니다 (표시한 BGM은 계속).`);};
 $('fadeOutBtn').onclick=action(doFadeOut);window.playerDiagnostics.fadeOut=doFadeOut;
 $('black').onclick=action(pressBlack);
 window.playerDiagnostics.black=doBlack;
 $('lock').onclick=()=>{locked=!locked;engine.sync(state,locked);$('lock').textContent='출력 잠금 '+(locked?'켜짐':'꺼짐');$('lock').classList.toggle('locked',locked);$('go').disabled=locked||!engine.prepared?.ready;disarmBlack();renderLayers();inspector();status(locked?'GO·BLACK·레이어 조작과 큐 편집을 잠갔습니다.':'출력 잠금을 해제했습니다.');};
 // 공연 모드 (F2): big cue list, countdown and NEXT memo; editing is blocked.
 function applyShowMode(){document.body.classList.toggle('show-mode',showMode);$('showMode').textContent=showMode?'공연 모드 켜짐':'공연 모드';$('showMode').setAttribute('aria-pressed',String(showMode));lastScrolledId=null;inspector();renderLayers();renderQueue();}
 $('showMode').onclick=()=>{showMode=!showMode;localStorage.setItem('raon.showMode',showMode?'1':'0');applyShowMode();status(showMode?'공연 모드: 큐 편집·삭제가 막히고 큐 목록·남은 시간이 크게 보입니다. (F2로 끄기)':'편집 모드로 돌아왔습니다.');};
 window.playerDiagnostics.setShowMode=on=>{if(!!on!==showMode)$('showMode').click();return showMode;};
 $('openProject').onclick=action(async()=>{if(locked)throw new Error('출력 잠금을 해제하세요.');const result=await window.native.open();if(result){await loadProject(result.project);if(result.rebuild)status(`핑퐁 파일 ${result.rebuild}개가 이 PC에 없습니다 · "핑퐁 일괄 생성"으로 다시 만드세요.`,true);}});
 $('saveProject').onclick=action(async()=>{const result=await window.native.save(state);if(result){dirty=false;clearTimeout(autosaveTimer);$('projectName').textContent=result.split(/[\\/]/).at(-1);$('dirtyStatus').textContent='저장 완료';status('프로젝트 저장: '+result);}});
 $('demoProject').onclick=action(async()=>{if(locked)throw new Error('출력 잠금을 해제하세요.');await loadProject(await window.native.demo());status('데모 준비 완료 · GO를 차례로 눌러 레이어와 알파 합성을 확인하세요.');});
 $('packageProject').onclick=action(async()=>{status('미디어와 루프 캐시를 패키지로 복사 중…');$('packageProject').disabled=true;try{const file=await window.native.packageProject(state);status(file?'공연 패키지 저장 완료: '+file:'패키지 저장을 취소했습니다.');}finally{$('packageProject').disabled=false;}});
 $('restore').onclick=action(async()=>{if(locked)throw new Error('프로젝트를 바꾸기 전에 출력 잠금을 해제하세요.');const recovery=await window.native.recovery();if(recovery)await loadProject(recovery);else status('복구할 자동 저장본이 없습니다.');});
 $('showOutputs').onclick=action(async()=>{environment=await window.native.environment();renderSettings();$('settings').showModal();await renderAudioDevices();});$('closeSettings').onclick=()=>$('settings').close();
 // Settings tabs: 출력 창 / 합성 캔버스 / 오디오 / 멀티뷰 / 진단.
 for(const tab of document.querySelectorAll('#settings .tab'))tab.onclick=()=>{for(const t of document.querySelectorAll('#settings .tab'))t.classList.toggle('active',t===tab);for(const p of document.querySelectorAll('#settings .tab-panel'))p.hidden=p.dataset.panel!==tab.dataset.tab;};
 for(const el of document.querySelectorAll('.app-version'))el.textContent='v'+environment.version;
 function renderCanvasStatus(){const c=engine.canvas||state.output,text=(state.output.auto!==false?'자동 · ':'')+`${c.width} × ${c.height}`;if($('canvasStatus').textContent!==text){$('canvasStatus').textContent=text;if($('settings').open)renderOutputFitInfo();}}
 $('outAuto').onchange=()=>{for(const id of ['outWidth','outHeight'])$(id).disabled=$('outAuto').checked;};
 $('applyCanvas').onclick=action(async()=>{if(locked)throw new Error('출력 잠금을 해제하세요.');const auto=$('outAuto').checked,max=engine.pgm.maxTexture||16384,width=Math.round(Number($('outWidth').value)),height=Math.round(Number($('outHeight').value));if(!auto&&(!Number.isFinite(width)||!Number.isFinite(height)||width<64||width>max||height<64||height>max))throw new Error(`가로·세로 64–${max} 범위를 입력하세요.`);const output={width:auto?state.output.width:width,height:auto?state.output.height:height,fps:Number($('outFps').value),auto,fit:normalizeOutputFit(state.output.fit)};await engine.resize(output);state.output=output;renderSettings();mark();if(selected())await selectCue(selectedId);status(auto?'합성 캔버스를 영상 크기 자동 맞춤으로 설정했습니다.':'합성 캔버스를 변경했습니다.');});
 $('openOutput').onclick=action(()=>openOutput($('outputSource').value));
 // Output fit (LED processor mapping): default for newly opened windows, saved with the project.
 function renderOutputFitInfo(){const d=environment?.displays?.find(d=>String(d.id)===$('displaySelect').value)||environment?.displays?.[0],c=engine.canvas||state.output;$('outputFitInfo').textContent=d?'전체 화면 기준 · '+describeOutputFit({width:c.width,height:c.height},{width:Math.round(d.bounds.width*(d.scaleFactor||1)),height:Math.round(d.bounds.height*(d.scaleFactor||1))},state.output.fit,panDefaultView())+(state.output.fit==='pan'?' · 소스는 레이어 01–04 중 PAN 영상이 올라갈 레이어로 고르세요.':''):'';renderPanView();}
 function renderPanView(){const on=$('outputFit').value==='pan';$('panViewRow').hidden=!on;if(!on)return;const v=panDefaultView();for(const [id,k] of [['panViewW','width'],['panViewH','height']])if(document.activeElement!==$(id))$(id).value=String(v[k]);$('panViewAuto').textContent=state.output.panView?'직접 지정':'지금 캔버스 크기 (자동)';}
 for(const id of ['panViewW','panViewH'])$(id).onchange=()=>{const w=Math.round(Number($('panViewW').value)),h=Math.round(Number($('panViewH').value));state.output.panView=w>=16&&h>=16?{width:w,height:h}:null;mark();renderOutputFitInfo();};
 $('panViewReset').onclick=()=>{state.output.panView=null;mark();renderOutputFitInfo();};
 $('outputFit').onchange=()=>{state.output.fit=normalizeOutputFit($('outputFit').value);renderOutputFitInfo();mark();status('새로 여는 출력 창 맞춤: '+OUTPUT_FIT_LABELS[state.output.fit]+' · 이미 열린 창은 목록에서 바꾸세요.');};$('displaySelect').onchange=()=>{renderOutputFitInfo();renderAlias();};$('openMultiview').onclick=action(()=>openOutput('multiview'));
 $('duplicateCue').onclick=action(async()=>{guardEdit();const c=selected();if(!c)return;const index=state.cues.indexOf(c),copy={...c,id:uuid(),name:c.name+' · 복사'};state.cues.splice(index+1,0,copy);mark();await selectCue(copy.id);});
 $('deleteCue').onclick=action(async()=>{guardEdit();const index=state.cues.findIndex(c=>c.id===selectedId);if(index<0)return;const c=state.cues[index];
  if(activeIds().has(c.id))throw new Error('송출 중인 큐는 삭제할 수 없습니다. 다음 큐로 넘기거나 BLACK한 뒤 삭제하세요.');
  if(!confirm(`큐 ${String(index+1).padStart(2,'0')} "${c.name}"을(를) 삭제할까요?\n(미디어 파일은 그대로 남습니다)`))return;state.cues.splice(index,1);mark();await selectCue(state.cues[Math.min(index,state.cues.length-1)]?.id||null);});
 // v0.15.3 batch add
 $('mediaSelectAll').onchange=()=>{const all=$('mediaSelectAll').checked;for(const m of pictureMedia())all?mediaPicked.add(m.id):mediaPicked.delete(m.id);renderLibrary();};
 $('addSelectedCues').onclick=action(()=>{const list=pictureMedia().filter(m=>mediaPicked.has(m.id));const n=addCuesFor(list);mediaPicked.clear();renderLibrary();status(`큐 ${n}개를 맨 끝에 추가했습니다.`);});
 $('addAllCues').onclick=action(()=>{
  const used=new Set(state.cues.map(c=>c.mediaId)),hasCopy=new Set(state.media.filter(m=>m.sourceId).map(m=>m.sourceId));
  const visible=pictureMedia(),list=visible.filter(m=>!used.has(m.id)&&!hasCopy.has(m.id)&&!(m.sourceId&&used.has(m.sourceId)));
  const n=addCuesFor(list),skipped=visible.length-n;status(n?`큐 ${n}개를 맨 끝에 추가했습니다.${skipped?` (이미 큐에 있거나 호환본으로 대신한 ${skipped}개 제외)`:''}`:'추가할 새 미디어가 없습니다. 모두 이미 큐에 있습니다.');
 });
 // v0.15.3 move to top / bottom / number
 const moveSelectedTo=target=>{if(editBlocked())return;const index=state.cues.findIndex(c=>c.id===selectedId);if(index<0)return;const to=Math.max(0,Math.min(state.cues.length-1,target));if(to===index)return;const [cue]=state.cues.splice(index,1);state.cues.splice(to,0,cue);renderQueue();mark();status(`"${cue.name}" → ${to+1}번`);};
 $('moveTop').onclick=()=>moveSelectedTo(0);$('moveBottom').onclick=()=>moveSelectedTo(state.cues.length-1);
 $('moveTo').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();const n=Math.round(Number($('moveTo').value));if(Number.isFinite(n)&&n>=1)moveSelectedTo(n-1);$('moveTo').value='';$('moveTo').blur();}else if(e.key==='Escape'){$('moveTo').value='';$('moveTo').blur();}};
 for(const [id,delta] of [['moveUp',-1],['moveDown',1]])$(id).onclick=()=>{if(editBlocked())return;const index=state.cues.findIndex(c=>c.id===selectedId);if(index<0||index+delta<0||index+delta>=state.cues.length)return;[state.cues[index],state.cues[index+delta]]=[state.cues[index+delta],state.cues[index]];renderQueue();mark();};
 const edit=async()=>{
  const c=selected();if(!c)return;if(editBlocked()){inspector();guardEdit();}const m=mediaById(c.mediaId),mode=$('cueMode').value;let start=Number($('cueIn').value),end=Number($('cueOut').value);
  // 전체 반복: always the whole clip.
  if(mode==='full'&&m.kind!=='image'){start=0;end=m.duration||end;}
  if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<=start||m.kind!=='image'&&end>m.duration+.02){inspector();throw new Error('IN은 0 이상, OUT은 IN 이후이며 영상 길이 이내여야 합니다.');}
  const changed=c.in!==start||c.out!==end||c.mode!==mode;
  const dissolve=Math.min(30,Math.max(0,Number($('cueBlackBefore').value)||0)),layer=Number($('cueLayer').value),secs=id=>Math.round(Math.min(30,Math.max(0,Number($(id).value)||0))*100)/100;
  // Media, range, mode or layer changes need a new READY deck. Name, auto,
  // dissolve, colour and audio tracks apply live (also to the cue on air).
  const reprepare=changed||layer!==c.layer;
  Object.assign(c,{name:$('cueName').value.trim()||m.name,layer,in:start,out:end,mode,auto:$('cueAuto').checked,blackBefore:Math.round(dissolve*100)/100,fadeIn:secs('cueFadeIn'),fadeOut:secs('cueFadeOut'),note:$('cueNote').value.trim().slice(0,300)});if(changed)c.playbackMediaId=null;mark();
  if(reprepare)await selectCue(c.id);else{renderQueue();inspector();}
 };
 for(const id of ['cueName','cueLayer','cueIn','cueOut','cueMode','cueAuto','cueBlackBefore','cueFadeIn','cueFadeOut','cueNote'])$(id).onchange=action(edit);
 // IN / OUT ← where the on-air clip is now (rounded to the clip's frame).
 for(const [id,key] of [['markIn','cueIn'],['markOut','cueOut']])$(id).onclick=action(async()=>{
  guardEdit();const c=selected(),d=markDeck(c);if(!d)throw new Error('이 큐의 영상이 송출 중일 때만 현재 위치를 찍을 수 있습니다. GO한 뒤 일시정지하거나 PGM 타임라인으로 위치를 옮기세요.');
  const fps=mediaById(c.mediaId)?.fps||0,t=fps>0?Math.round(d.time*fps)/fps:Math.round(d.time*1000)/1000;$(key).value=Math.round(t*1e6)/1e6;await edit();status(`${key==='cueIn'?'IN':'OUT'} = ${fmt(t)} (${c.name})`);
 });
 // 채도·명도: preview on PVW while dragging; also changes the cue on air.
 for(const [id,key,num] of [['cueSaturation','saturation','saturationNum'],['cueBrightness','brightness','brightnessNum']]){
  const setColor=v=>{const c=selected();if(!c||editBlocked()){inspector();return;}c[key]=Math.max(0,Math.min(200,Math.round(Number(v)||0)));showColor(c.saturation??100,c.brightness??100);mark();renderQueue();};
  $(id).oninput=()=>setColor($(id).value);
  // Typed value: applied live while typing a valid number, clamped on Enter / leaving the box.
  $(num).oninput=()=>{if($(num).value!==''&&Number.isFinite(Number($(num).value)))setColor($(num).value);};$(num).onchange=()=>{setColor($(num).value===''?100:$(num).value);$(num).value=selected()?.[key]??100;};
  $(num).onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();$(num).blur();}else if(e.key==='Escape'){e.preventDefault();$(num).value=selected()?.[key]??100;$(num).blur();}};
 }
 // 영상 볼륨 (v0.15.3): the cue's own video sound, live on air too.
 {const setVolume=v=>{const c=selected();if(!c||editBlocked()){inspector();return;}c.volume=Math.max(0,Math.min(200,Math.round(Number(v)||0)));showVolume(c.volume);mark();renderQueue();};
  $('cueVolume').oninput=()=>setVolume($('cueVolume').value);
  $('volumeNum').oninput=()=>{if($('volumeNum').value!==''&&Number.isFinite(Number($('volumeNum').value)))setVolume($('volumeNum').value);};$('volumeNum').onchange=()=>{setVolume($('volumeNum').value===''?100:$('volumeNum').value);$('volumeNum').value=selected()?.volume??100;};
  $('volumeNum').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();$('volumeNum').blur();}else if(e.key==='Escape'){e.preventDefault();$('volumeNum').value=selected()?.volume??100;$('volumeNum').blur();}};}
 {const setTV=v=>{const c=selected();if(!c||editBlocked()){inspector();return;}c.trackVolume=Math.max(0,Math.min(200,Math.round(Number(v)||0)));showTrackVolume(c.trackVolume);mark();renderQueue();};
  $('cueTrackVolume').oninput=()=>setTV($('cueTrackVolume').value);
  $('trackVolumeNum').oninput=()=>{if($('trackVolumeNum').value!==''&&Number.isFinite(Number($('trackVolumeNum').value)))setTV($('trackVolumeNum').value);};$('trackVolumeNum').onchange=()=>{setTV($('trackVolumeNum').value===''?100:$('trackVolumeNum').value);$('trackVolumeNum').value=selected()?.trackVolume??100;};
  $('trackVolumeNum').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();$('trackVolumeNum').blur();}else if(e.key==='Escape'){e.preventDefault();$('trackVolumeNum').value=selected()?.trackVolume??100;$('trackVolumeNum').blur();}};}
 // 큐별 확대·위치 (v0.15.4): PVW while editing, live on air too.
 {const setT=(key,v,min,max)=>{const c=selected();if(!c||editBlocked()){inspector();return;}c[key]=Math.max(min,Math.min(max,Math.round(Number(v)||0)));showTransform(c);mark();renderQueue();};
  $('cueZoom').oninput=()=>setT('zoom',$('cueZoom').value,10,400);
  $('zoomNum').oninput=()=>{const v=$('zoomNum').value;if(v!==''&&Number.isFinite(Number(v))&&Number(v)>=10)setT('zoom',v,10,400);};$('zoomNum').onchange=()=>{setT('zoom',$('zoomNum').value===''?100:$('zoomNum').value,10,400);$('zoomNum').value=selected()?.zoom??100;};
  for(const [id,key] of [['cueX','x'],['cueY','y']]){$(id).oninput=()=>{const v=$(id).value;if(v!==''&&v!=='-'&&Number.isFinite(Number(v)))setT(key,v,-16384,16384);};$(id).onchange=()=>{setT(key,$(id).value===''?0:$(id).value,-16384,16384);$(id).value=selected()?.[key]||0;};}
  for(const id of ['zoomNum','cueX','cueY'])$(id).addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();$(id).blur();}});
  $('resetTransform').onclick=()=>{const c=selected();if(!c||editBlocked())return;c.zoom=100;c.x=0;c.y=0;showTransform(c);mark();renderQueue();};}
 $('resetColor').onclick=()=>{const c=selected();if(!c||editBlocked())return;c.saturation=100;c.brightness=100;showColor(100,100);mark();renderQueue();};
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
   const volume=number(0,200,1,Math.round((t.volume??1)*100));volume.title='이 트랙 볼륨 0–200% (큐의 BGM 볼륨에 곱해짐)';volume.onchange=()=>{t.volume=Math.min(200,Math.max(0,Math.round(Number(volume.value)||0)))/100;volume.value=Math.round(t.volume*100);commitTracks();};
   const offset=number(0,86400,.1,t.offset||0);offset.onchange=()=>{t.offset=Math.max(0,Number(offset.value)||0);commitTracks();};
   const start=select([['cue','큐와 함께 (처음부터)'],['manual','수동 (버튼·숫자키)'],['delay','지연 (영상 재생 후 N초)']],t.start);start.onchange=()=>{t.start=start.value;commitTracks(true);};
   const delay=number(0,86400,.1,t.delay||0);delay.disabled=t.start!=='delay';delay.onchange=()=>{t.delay=Math.max(0,Number(delay.value)||0);commitTracks();};
   const loop=document.createElement('input');loop.type='checkbox';loop.checked=!!t.loop;loop.onchange=()=>{t.loop=loop.checked;commitTracks();};
   const keep=document.createElement('input');keep.type='checkbox';keep.checked=!!t.keepOnFade;keep.title='이 큐가 페이드 아웃(영상 끝 또는 F)으로 블랙이 되어도 이 트랙은 멈추지 않고 계속 흐릅니다. 다음 큐에서 "앞 큐에서 이어서"로 이어받을 수 있습니다.';keep.onchange=()=>{t.keepOnFade=keep.checked;commitTracks();};
   const carry=document.createElement('input');carry.type='checkbox';carry.checked=!!t.carry;carry.title='앞 큐에서 같은 파일이 재생 중이면 처음부터 다시 틀지 않고 그대로 이어 갑니다 (영상만 바뀜). 바로 이 큐로 건너뛰면 평소처럼 시작합니다.';carry.onchange=()=>{t.carry=carry.checked;commitTracks();};
   const channels=document.createElement('div');channels.className='channel-picks';channels.title='체크한 스피커로만 출력 · 아무것도 체크하지 않으면 자동';
   CHANNELS.forEach((name,ch)=>{const l=document.createElement('label');const box=document.createElement('input');box.type='checkbox';box.checked=(t.channels||[]).includes(ch);box.onchange=()=>{const set=new Set(t.channels||[]);box.checked?set.add(ch):set.delete(ch);t.channels=[...set].sort((a,b)=>a-b);auto.textContent=t.channels.length?'':'자동';commitTracks();};l.append(box,name);channels.append(l);});
   const auto=document.createElement('span');auto.className='channel-auto';auto.textContent=t.channels?.length?'':'자동';channels.append(auto);
   const remove=document.createElement('button');remove.className='small';remove.textContent='삭제';remove.onclick=()=>{c.tracks.splice(i,1);commitTracks(true);};
   row.append(field(`${i+1}. 종류`,kind),field('오디오 파일',file,'wide'),field('볼륨 %',volume),field('파일 시작 위치 · 초',offset),field('시작',start),field('지연 · 초',delay),field('반복',loop,'check'),field('앞 큐에서 이어서',carry,'check'),field('페이드 아웃 후에도 계속',keep,'check'),field('출력 채널 (5.1)',channels,'wide'),remove);
   box.append(row);
  });
 }
 const addTrackOfKind=async kind=>{const c=selected();if(!c)throw new Error('큐를 먼저 선택하세요.');const m=state.media.find(m=>m.kind==='audio'&&!m.missing);if(!m)throw new Error('먼저 "오디오 파일 불러오기"로 오디오를 가져오세요.');await addTrack(m,kind);renderTrackRows();};
 $('editTracks').onclick=action(async()=>{if(!selected())return;guardEdit();renderTrackRows();$('tracksDialog').showModal();});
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
  guardEdit();const c=selected();if(!c||c.mode!=='pingpong')return;$('job').querySelector('h2').textContent='핑퐁 파일 생성 중';$('job').querySelector('p').textContent='선택한 구간의 정방향 + 역방향 영상을 조각으로 나눠 로컬에서 만듭니다. 고해상도 영상은 몇 분 걸릴 수 있습니다. 영상 전용이며, 소리는 오디오 트랙으로 넣으세요.';$('job').showModal();$('jobProgress').textContent='준비 중…';
  try{attachPingpong(c,await window.native.pingpong(c.mediaId,c));mark();renderLibrary();await selectCue(c.id);status('핑퐁 파일 준비 완료 · 영상 전용 · 프로젝트를 저장하면 핑퐁 파일도 프로젝트 옆에 함께 보관됩니다.');}finally{$('job').close();inspector();}
 });
 // Same rendered file → one media entry (the same cue range always gives the same file).
 function attachPingpong(c,result){const existing=state.media.find(m=>m.path===result.path);if(existing)c.playbackMediaId=existing.id;else{state.media.push(result);c.playbackMediaId=result.id;}}
 // 핑퐁 일괄 생성: every pingpong cue without a file, one after another.
 let jobPrefix='',batchCancelled=false;
 // 호환 변환 일괄: convert every video that needs it, then point its cues at
 // the compatible copy (in/out, tracks, colour unchanged; original file kept).
 $('transcodeAll').onclick=action(async()=>{
  guardEdit();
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
  guardEdit();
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
 // Keys. Space is GO unless the operator is typing text: a focused slider,
 // checkbox or button no longer swallows it (and is not activated by it).
 const typingTarget=t=>t?.isContentEditable||t?.tagName==='TEXTAREA'||t?.tagName==='SELECT'||(t?.tagName==='INPUT'&&!['checkbox','radio','range','button','submit','color'].includes(t.type));
 const anyDialog=()=>['settings','job','tracksDialog','shortcutsDialog'].some(id=>$(id).open);
 const stepNext=delta=>{if(!state.cues.length)return;const index=state.cues.findIndex(c=>c.id===selectedId),next=state.cues[Math.max(0,Math.min(state.cues.length-1,(index<0?(delta>0?-1:state.cues.length):index)+delta))];if(next&&next.id!==selectedId)action(selectCue)(next.id);};
 document.addEventListener('keydown',e=>{
  if(e.ctrlKey&&e.key.toLowerCase()==='s'&&!$('settings').open&&!$('job').open){e.preventDefault();document.activeElement?.blur();$('saveProject').click();return;}
  if(e.key==='F2'&&!$('job').open){e.preventDefault();$('showMode').click();return;}
  if(anyDialog()||typingTarget(e.target)||e.ctrlKey||e.altKey||e.metaKey)return;
  if(e.code==='Space'){e.preventDefault();if(!e.repeat){if(e.target!==document.body)e.target.blur?.();action(go)();}return;}
  if(e.key==='Escape'&&blackArmedUntil){disarmBlack();status('BLACK을 취소했습니다.');return;}
  if(e.repeat)return;
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();stepNext(e.key==='ArrowDown'?1:-1);return;}
  const key=e.key.toLowerCase();
  if(key==='b'){e.preventDefault();action(pressBlack)();return;}
  if(key==='f'&&!e.ctrlKey&&!e.altKey&&!e.metaKey){e.preventDefault();if(!e.repeat)action(doFadeOut)();return;}
  if(key==='p'){e.preventDefault();$('hold').click();return;}
  if((e.key==='ArrowLeft'||e.key==='ArrowRight')&&panTarget()){e.preventDefault();panKeyDown(e.key==='ArrowRight'?1:-1,e.shiftKey);return;}
  if((e.key==='ArrowLeft'||e.key==='ArrowRight')&&!showMode){e.preventDefault();seekBy(e.key==='ArrowRight'?10:-10);return;}
  if(key==='l'){e.preventDefault();$('lock').click();return;}
  if(e.key==='?'){e.preventDefault();$('shortcutsDialog').showModal();return;}
  // 1–9: play the on-air audio track with that number (Shift: stop).
  const digit=/^(Digit|Numpad)([1-9])$/.exec(e.code);if(digit){const item=onAirTracks()[Number(digit[2])-1];if(item){e.preventDefault();triggerTrack(item,e.shiftKey?'stop':'play');}}
 });
 // A button clicked with the mouse gives its focus back, so a later Space cannot press it again.
 document.addEventListener('click',e=>{const b=e.target.closest?.('button');if(b&&e.detail>0&&!b.closest('dialog'))b.blur();});
 document.addEventListener('change',e=>{if(['checkbox','range','select-one'].includes(e.target.type)&&!e.target.closest('dialog'))e.target.blur();});
 $('showShortcuts').onclick=()=>$('shortcutsDialog').showModal();$('closeShortcuts').onclick=()=>$('shortcutsDialog').close();
 // Drag & drop: files from Explorer → media; media → cue list (cue at that spot, audio → track on that cue); cue rows → reorder.
 const hasType=(e,type)=>[...(e.dataTransfer?.types||[])].includes(type);
 document.addEventListener('dragover',e=>{e.preventDefault();if(hasType(e,'Files'))document.body.classList.add('drop-active');});document.addEventListener('dragleave',e=>{if(!e.relatedTarget)document.body.classList.remove('drop-active');});
 document.addEventListener('drop',action(async e=>{e.preventDefault();document.body.classList.remove('drop-active');if(!hasType(e,'Files'))return;guardEdit();const paths=window.native.droppedFiles([...e.dataTransfer.files]);if(paths.length)await addMedia(await window.native.importPaths(paths));}));
 const queueBox=$('queueScroll');let dropRow=null;
 const clearDrop=()=>{dropRow?.classList.remove('drop-before','drop-after');dropRow=null;queueBox.classList.remove('drop-target');};
 const dropSpot=e=>{const row=e.target.closest?.('tr[data-id]');if(!row)return {index:state.cues.length,row:null,after:false};const r=row.getBoundingClientRect(),after=e.clientY>r.top+r.height/2,i=state.cues.findIndex(c=>c.id===row.dataset.id);return {index:i+(after?1:0),row,after};};
 queueBox.addEventListener('dragover',e=>{if(!hasType(e,'application/x-raon-cue')&&!hasType(e,'application/x-raon-media'))return;e.preventDefault();e.stopPropagation();if(editBlocked())return;const spot=dropSpot(e);clearDrop();queueBox.classList.add('drop-target');if(spot.row){dropRow=spot.row;dropRow.classList.add(spot.after?'drop-after':'drop-before');}});
 queueBox.addEventListener('dragleave',e=>{if(!queueBox.contains(e.relatedTarget))clearDrop();});
 queueBox.addEventListener('drop',action(async e=>{
  const cueId=e.dataTransfer.getData('application/x-raon-cue'),mediaId=e.dataTransfer.getData('application/x-raon-media');if(!cueId&&!mediaId)return;
  e.preventDefault();e.stopPropagation();const spot=dropSpot(e);clearDrop();guardEdit();
  if(cueId){const from=state.cues.findIndex(c=>c.id===cueId);if(from<0)return;const [c]=state.cues.splice(from,1);state.cues.splice(spot.index>from?spot.index-1:spot.index,0,c);renderQueue();mark();status(`큐 "${c.name}" 순서를 옮겼습니다.`);return;}
  const m=mediaById(mediaId);if(!m)return;
  if(m.kind==='audio'){const target=spot.row?state.cues.find(c=>c.id===spot.row.dataset.id):selected();if(!target)throw new Error('오디오는 큐 행 위에 놓으세요.');await addTrack(m,null,target);return;}
  addCue(m,spot.index);
 }));
 setInterval(()=>{
  $('fps').textContent=Math.round(engine.fps)+' FPS';renderCanvasStatus();$('renderInfo').textContent=engine.pgm.lastError?'GPU 오류':`출력 ${Math.round(engine.fps)} FPS · 미리보기 10 FPS`;
  const active=engine.active.filter(Boolean);$('programTime').textContent=fmt(active.at(-1)?.time);$('previewTime').textContent=fmt(engine.prepared?.time);
  for(let i=0;i<4;i++)if($('layerName'+i))$('layerName'+i).textContent=engine.active[i]?.cue.name||'비어 있음';
  if(active.length&&active.every(d=>d.ended))$('programState').textContent='END / HOLD';
  renderOutputList();renderAudioStatus();renderTrackPanel();renderClock();renderNext();renderMarks();
 },250);
 // ---- digital mixer (v0.14.1): per-channel strip = meter + fader + dB box + mute, master strip; saved on this PC ----
 // Faders never jump on a click: drag moves relative to where it was grabbed, wheel ±0.5 dB, ↑↓ ±0.5 / PgUp·PgDn ±3,
 // double-click = 0 dB, the dB box takes a typed value. The panel keeps a fixed height so nothing below moves.
 const FADER_MIN=-40,FADER_MAX=36;
 const meterPct=db=>Math.max(0,Math.min(100,(db+60)/60*100));
 // v0.15.5: up to +36 dB (quiet sources into a mixer); 0 dB stays a little above the middle.
 const TAPER=[[-40,0],[-30,.1],[-20,.22],[-10,.38],[-5,.47],[0,.56],[6,.66],[12,.75],[24,.88],[36,1]];
 const posOf=db=>{db=Math.max(FADER_MIN,Math.min(FADER_MAX,db));for(let i=1;i<TAPER.length;i++){const [d1,p1]=TAPER[i],[d0,p0]=TAPER[i-1];if(db<=d1)return p0+(p1-p0)*(db-d0)/(d1-d0);}return 1;};
 const dbOf=p=>{p=Math.max(0,Math.min(1,p));for(let i=1;i<TAPER.length;i++){const [d1,p1]=TAPER[i],[d0,p0]=TAPER[i-1];if(p<=p1)return d0+(d1-d0)*(p-p0)/(p1-p0);}return FADER_MAX;};
 const clampDb=v=>Math.max(FADER_MIN,Math.min(FADER_MAX,Math.round(v*10)/10));
 const faders=(()=>{try{const v=JSON.parse(localStorage.getItem('raon.faders')||'null');if(v&&Array.isArray(v.gains)&&v.gains.length===6)return {gains:v.gains.map(n=>clampDb(Number(n)||0)),mutes:(v.mutes||[]).slice(0,6).map(Boolean).concat(Array(6).fill(false)).slice(0,6),master:clampDb(Number(v.master)||0),masterMute:!!v.masterMute};}catch{}return {gains:[0,0,0,0,0,0],mutes:[false,false,false,false,false,false],master:0,masterMute:false};})();
 // Whole numbers of 10 dB and more without the decimal so "+24" fits the narrow box.
 const dbText=v=>v<=FADER_MIN?'-∞':(v>0?'+':'')+(Math.abs(v)>=10&&Number.isInteger(v)?String(v):v.toFixed(1));
 const parseDb=text=>{const t=String(text).trim().replace(/dB$/i,'').trim();if(!t||/^(-?∞|-?inf|off|끔)$/i.test(t))return FADER_MIN;const n=Number(t.replace(',','.'));return Number.isFinite(n)?clampDb(n):null;};
 let faderTimer=null;const pushFaders=()=>{localStorage.setItem('raon.faders',JSON.stringify(faders));clearTimeout(faderTimer);faderTimer=setTimeout(()=>engine.command('channelLevels',faders).catch(error),15);renderFaderUI();};
 const strips=[];
 {const scale=document.createElement('div');scale.className='mixer-scale';scale.setAttribute('aria-hidden','true');for(const d of [36,24,12,0,-10,-20,-30,-40]){const s=document.createElement('span');s.textContent=d===-40?'-∞':(d>0?'+':'')+d;s.style.bottom=posOf(d)*100+'%';if(d===0)s.className='zero';scale.append(s);}$('meterBars').append(scale);}
 function makeStrip(name,title,get,set,getMute,setMute,master){
  const strip=document.createElement('div');strip.className='strip'+(master?' master':'');
  const label=document.createElement('span');label.className='strip-name';label.textContent=name;label.title=title;
  const body=document.createElement('div');body.className='strip-body';
  const meter=document.createElement('div');meter.className='strip-meter';const fill=document.createElement('div');fill.className='meter-fill';const peak=document.createElement('div');peak.className='meter-peak';meter.append(fill,peak);
  const track=document.createElement('div');track.className='fader-track';track.tabIndex=0;track.setAttribute('role','slider');track.setAttribute('aria-label',title+' 볼륨 (dB)');track.setAttribute('aria-valuemin',String(FADER_MIN));track.setAttribute('aria-valuemax',String(FADER_MAX));
  track.title=`${title} 볼륨 · 끌기 / 휠 ±0.5 dB / 더블 클릭 = 0 dB`;
  const zero=document.createElement('i');zero.className='fader-zero';zero.style.bottom=posOf(0)*100+'%';const cap=document.createElement('div');cap.className='fader-cap';track.append(zero,cap);body.append(meter,track);
  const box=document.createElement('input');box.className='strip-db';box.type='text';box.inputMode='decimal';box.spellcheck=false;box.title=`${title} 볼륨을 숫자로 입력 (dB, ${FADER_MIN} 이하 = 끔, 최대 +${FADER_MAX}) · Enter`;box.setAttribute('aria-label',title+' 볼륨 숫자 입력');
  const mute=document.createElement('button');mute.className='small fader-mute';mute.textContent='M';mute.title=title+' 음소거';
  const apply=v=>{v=clampDb(v);if(v!==get()){set(v);pushFaders();}};
  let drag=null;
  track.addEventListener('pointerdown',e=>{if(e.button!==0)return;e.preventDefault();track.focus({preventScroll:true});track.setPointerCapture(e.pointerId);drag={y:e.clientY,pos:posOf(get()),h:track.getBoundingClientRect().height};strip.classList.add('dragging');});
  track.addEventListener('pointermove',e=>{if(!drag)return;const v=dbOf(drag.pos-(e.clientY-drag.y)/drag.h);apply(e.shiftKey?v:Math.round(v*2)/2);});
  const end=()=>{drag=null;strip.classList.remove('dragging');};track.addEventListener('pointerup',end);track.addEventListener('pointercancel',end);
  track.addEventListener('dblclick',()=>apply(0));
  track.addEventListener('wheel',e=>{e.preventDefault();const d=e.deltaY||e.deltaX;if(!d)return;const step=e.shiftKey?0.1:0.5;apply(Math.round((get()+(d<0?step:-step))/step)*step);},{passive:false});
  track.addEventListener('keydown',e=>{const steps={ArrowUp:.5,ArrowDown:-.5,PageUp:3,PageDown:-3};if(e.key in steps){e.preventDefault();e.stopPropagation();apply(Math.max(FADER_MIN,get())+steps[e.key]);}else if(e.key==='Home'){e.preventDefault();e.stopPropagation();apply(0);}});
  box.addEventListener('focus',()=>box.select());
  const commit=()=>{const v=parseDb(box.value);if(v!==null)apply(v);box.value=dbText(get());};
  box.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();commit();box.blur();}else if(e.key==='Escape'){e.preventDefault();box.value=dbText(get());box.blur();}else if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();apply(Math.max(FADER_MIN,get())+(e.key==='ArrowUp'?.5:-.5));box.value=dbText(get());box.select();}});
  box.addEventListener('blur',commit);
  mute.onclick=()=>{setMute(!getMute());pushFaders();};
  strip.append(label,body,box,mute);strips.push({strip,cap,track,box,mute,fill,peak,get,getMute,hold:-100,holdAt:0});return strip;
 }
 CHANNELS.forEach((name,i)=>$('meterBars').append(makeStrip(name,{L:'왼쪽',R:'오른쪽',C:'센터',LFE:'우퍼(LFE)',SL:'왼쪽 서라운드',SR:'오른쪽 서라운드'}[name]+` (${name})`,()=>faders.gains[i],v=>{faders.gains[i]=v;},()=>faders.mutes[i],v=>{faders.mutes[i]=v;},false)));
 $('meterBars').append(makeStrip('MST','마스터',()=>faders.master,v=>{faders.master=v;},()=>faders.masterMute,v=>{faders.masterMute=v;},true));
 $('faderReset').onclick=()=>{faders.gains.fill(0);faders.mutes.fill(false);faders.master=0;faders.masterMute=false;pushFaders();status('채널 볼륨을 모두 0 dB로 되돌렸습니다.');};
 function renderFaderUI(){
  for(const s of strips){const v=s.get(),m=s.getMute();s.cap.style.bottom=`calc(${posOf(v)*100}% - 9px)`;s.track.setAttribute('aria-valuenow',String(v));s.track.setAttribute('aria-valuetext',dbText(v)+' dB'+(m?' · 음소거':''));
   if(document.activeElement!==s.box){const t=dbText(v);if(s.box.value!==t)s.box.value=t;}
   s.mute.classList.toggle('on',m);s.strip.classList.toggle('muted',m);s.strip.classList.toggle('changed',v!==0);}
  const changed=faders.gains.some(v=>v!==0)||faders.mutes.some(Boolean)||faders.master!==0||faders.masterMute;$('faderReset').disabled=!changed;$('meterFaderState').classList.toggle('on',changed);
 }
 engine.command('channelLevels',faders).catch(error);renderFaderUI();
 window.playerDiagnostics.faders=next=>{if(next){Object.assign(faders,structuredClone(next));pushFaders();}return structuredClone(faders);};
 window.playerDiagnostics.faderStrips=()=>strips.map(s=>({value:s.get(),box:s.box.value,mute:s.getMute(),cap:s.cap.style.bottom}));
 function renderMeter(){
  const a=engine.audio,levels=a?.levels,now=performance.now();
  const mode=!a?'—':a.channelCount>=6?'5.1 출력':`${a.channelCount}ch 다운믹스`;if($('meterMode').textContent!==mode){$('meterMode').textContent=mode;$('meterMode').className=a?.channelCount>=6?'ok':'warn';}
  const levelOf=i=>i<6?levels?.[i]||{rms:-100,peak:-100}:{rms:Math.max(-100,...(levels||[]).map(l=>l.rms)),peak:Math.max(-100,...(levels||[]).map(l=>l.peak))};
  strips.forEach((m,i)=>{const l=levelOf(i);
   if(l.peak>=m.hold||now-m.holdAt>1500){m.hold=l.peak;m.holdAt=now;}
   m.fill.style.height=meterPct(l.rms)+'%';m.peak.style.bottom=`calc(${meterPct(m.hold)}% - 2px)`;m.peak.classList.toggle('clip',m.hold>-1);m.strip.title=m.hold>-60?`피크 ${Math.round(m.hold)} dBFS`:'';});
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
 // Top-most layer that is on PGM (a PAN-only layer is moved with the PAN panel instead).
 const mainDeck=()=>engine.active.filter((d,i)=>d&&state.layers[i]?.pgm!==false).at(-1);
 const seekTime=d=>d.in+(d.out-d.in)*Number($('pgmSeek').value)/1000;
 $('pgmSeek').addEventListener('pointerdown',()=>{scrubbing=true;});
 const clock=t=>{const n=Math.max(0,t);return `${String(Math.floor(n/60)).padStart(2,'0')}:${(n%60).toFixed(1).padStart(4,'0')}`;};
 const showSeek=(d,t)=>{const len=d?Math.max(0,d.out-d.in):0,p=len?Math.max(0,Math.min(1,(t-d.in)/len)):0;$('pgmSeek').style.setProperty('--p',(p*100).toFixed(2)+'%');const now=d?clock(t-d.in):'00:00.0',left=d?'-'+clock(d.out-t):'-00:00.0';if($('seekNow').textContent!==now)$('seekNow').textContent=now;if($('seekLeft').textContent!==left)$('seekLeft').textContent=left;};
 $('pgmSeek').addEventListener('input',()=>{scrubbing=true;const d=mainDeck();if(d){$('programTime').textContent=fmt(seekTime(d));showSeek(d,seekTime(d));}});
 $('pgmSeek').addEventListener('change',action(async()=>{const d=mainDeck();try{if(d)await engine.command('seek',{uid:d.uid,time:seekTime(d)});}finally{scrubbing=false;}}));
 // ±10 s: repeated presses build on the last target, not on a snapshot that has not caught up yet.
 let lastJump=null;
 const seekBy=action(async delta=>{const d=mainDeck();if(!d||locked||!(d.out>d.in))return;const base=lastJump&&lastJump.uid===d.uid&&performance.now()-lastJump.at<600?lastJump.time:d.time;const time=Math.max(d.in,Math.min(d.out-.02,base+delta));lastJump={uid:d.uid,time,at:performance.now()};showSeek(d,time);await engine.command('seek',{uid:d.uid,time});status(`PGM ${delta>0?'10초 뒤':'10초 전'} → ${clock(time-d.in)} · ${d.cue.name}`);});
 $('seekBack').onclick=()=>seekBy(-10);$('seekFwd').onclick=()=>seekBy(10);
 $('pgmRate').onchange=action(async()=>{const d=mainDeck();if(d){const r=await engine.command('rate',{uid:d.uid,rate:Number($('pgmRate').value)});status(`재생 속도 ${r}× · ${d.cue.name} (오디오 트랙은 정상 속도)`);}});
 // ---- PAN control (v0.15): a long layer video in a PAN output window, moved left/right live ----
 // Mouse: drag the overview (relative, never jumps; Shift = fine), wheel = small steps.
 // Keys: hold ← / → to move at the set speed (Shift ×3), release to stop. Buttons: timed move, ends.
 // The render process glides x toward the target, so hand jitter and steps stay smooth on the wall.
 const panTarget=()=>{for(const o of outputWindows.values())if(!o.window.closed&&o.fit==='pan'){const m=/^layer([0-3])$/.exec(o.source);if(m)return {layer:Number(m[1]),view:o.saved.view||panDefaultView()};}return null;};
 function panDefaultView(){const v=state.output.panView;if(v?.width&&v?.height)return {width:v.width,height:v.height};const c=engine.canvas||state.output;return {width:c.width,height:c.height};}
 const panFrac=p=>{const s=engine.layerSizes?.[p.layer];if(!s)return 1;return Math.min(1,(p.view.width/p.view.height)/(s.width/s.height));};
 try{const v=JSON.parse(localStorage.getItem('raon.pan')||'null');if(v){$('panSeconds').value=String(v.seconds||30);$('panSmooth').value=String(v.smooth??0.15);}}catch{}
 const savePanPrefs=()=>localStorage.setItem('raon.pan',JSON.stringify({seconds:Number($('panSeconds').value)||30,smooth:Number($('panSmooth').value)}));
 const panSpeed=()=>1/Math.max(1,Math.min(600,Number($('panSeconds').value)||30));
 const sendPan=payload=>{const p=panTarget();if(!p)return Promise.resolve();return engine.command('pan',{layer:p.layer,tau:Number($('panSmooth').value),...payload}).catch(error);};
 let panLocal=null,panPending=null,panSending=false,panKey=0;
 // Drag targets go out at most once per frame, always the latest one.
 const flushPan=async()=>{if(panSending||panPending===null)return;panSending=true;const t=panPending;panPending=null;try{await sendPan({target:t});}finally{panSending=false;if(panPending!==null)requestAnimationFrame(flushPan);}};
 const panPos=()=>{const p=panTarget();return p?engine.pans?.[p.layer]||{x:0,target:0,velocity:0}:null;};
 $('panStrip').addEventListener('pointerdown',e=>{if(e.button!==0||!panTarget())return;e.preventDefault();$('panStrip').setPointerCapture(e.pointerId);const p=panTarget(),f=panFrac(p),w=$('panStrip').getBoundingClientRect().width*(1-f)||1;panLocal={x0:e.clientX,t0:panPos().target,w,last:e.clientX};$('panStrip').classList.add('dragging');});
 $('panStrip').addEventListener('pointermove',e=>{if(!panLocal)return;const fine=e.shiftKey?0.2:1;panLocal.t0+=(e.clientX-panLocal.last)/panLocal.w*fine;panLocal.last=e.clientX;panLocal.t0=Math.max(0,Math.min(1,panLocal.t0));panPending=panLocal.t0;panLocal.shown=panLocal.t0;requestAnimationFrame(flushPan);renderPan();});
 const endPanDrag=()=>{if(!panLocal)return;panLocal=null;$('panStrip').classList.remove('dragging');};$('panStrip').addEventListener('pointerup',endPanDrag);$('panStrip').addEventListener('pointercancel',endPanDrag);
 $('panStrip').addEventListener('wheel',e=>{if(!panTarget())return;e.preventDefault();const d=e.deltaY||e.deltaX;if(!d)return;sendPan({nudge:(d>0?1:-1)*(e.shiftKey?0.002:0.01)});},{passive:false});
 $('panHome').onclick=()=>sendPan({target:0});$('panEnd').onclick=()=>sendPan({target:1});$('panStop').onclick=()=>{panKey=0;sendPan({velocity:0});};
 $('panLeft').onclick=()=>sendPan({velocity:-panSpeed(),until:0});$('panRight').onclick=()=>sendPan({velocity:panSpeed(),until:1});
 $('panSeconds').onchange=()=>{$('panSeconds').value=String(Math.max(1,Math.min(600,Math.round(Number($('panSeconds').value)||30))));savePanPrefs();const v=panPos();if(v?.velocity)sendPan({velocity:Math.sign(v.velocity)*panSpeed(),until:v.velocity>0?1:0});};
 $('panSeconds').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();$('panSeconds').blur();}};
 $('panSmooth').onchange=()=>{savePanPrefs();sendPan({});};
 $('panPgmOff').onclick=()=>{const p=panTarget();if(!p)return;state.layers[p.layer].pgm=false;mark();renderLayers();renderPan();status(`레이어 ${String(p.layer+1).padStart(2,'0')}를 PGM 합성에서 뺐습니다 (이 레이어는 PAN 창에만 나갑니다).`);};
 // Held arrow keys (called from the main key handler while a PAN window is open).
 const panKeyDown=(dir,fast)=>{if(panKey===dir)return;panKey=dir;sendPan({velocity:dir*panSpeed()*(fast?3:1),until:dir>0?1:0});};
 const panKeyUp=dir=>{if(panKey!==dir)return;panKey=0;sendPan({velocity:0});};
 document.addEventListener('keyup',e=>{if(e.key==='ArrowLeft')panKeyUp(-1);if(e.key==='ArrowRight')panKeyUp(1);});
 window.addEventListener('blur',()=>{if(panKey){panKey=0;sendPan({velocity:0});}});
 engine.onPreviewImage=(key,bitmap)=>{const p=panTarget();if(!p||key!=='pan'+p.layer)return;const c=$('panThumb');if(c.width!==bitmap.width||c.height!==bitmap.height){c.width=bitmap.width;c.height=bitmap.height;}c.getContext('2d',{alpha:false}).drawImage(bitmap,0,0);};
 function renderPan(){
  const p=panTarget();$('panPanel').hidden=!p;document.body.classList.toggle('pan-open',!!p);if(!p)return;
  const d=engine.active[p.layer],pos=panPos(),f=panFrac(p),x=panLocal?panLocal.shown??pos.target:pos.x,s=engine.layerSizes?.[p.layer];
  $('panTitle').textContent=`· 레이어 ${String(p.layer+1).padStart(2,'0')}${d?' · '+d.cue.name:' · 비어 있음'}`;
  const range=s?Math.round(s.width*(1-f)):0,text=d?`${(x*100).toFixed(1)}% · ${Math.round(x*range)} / ${range} px${pos.velocity?pos.velocity>0?' · ▶ 이동 중':' · ◀ 이동 중':''}`:'영상 없음';if($('panPos').textContent!==text)$('panPos').textContent=text;
  $('panFrame').style.width=(f*100)+'%';$('panFrame').style.left=(x*(1-f)*100)+'%';$('panStrip').classList.toggle('moving',!!pos.velocity);
  $('panPgmWarn').hidden=state.layers[p.layer]?.pgm===false;$('panThumb').hidden=!d;
  for(const id of ['panHome','panLeft','panStop','panRight','panEnd'])$(id).disabled=!d;
 }
 setInterval(renderPan,50);
 window.playerDiagnostics.pan=()=>({target:panTarget(),pos:panPos()});
 function renderScrub(){
  const d=mainDeck(),off=!d||locked||!(d.out>d.in);for(const id of ['pgmSeek','pgmRate','seekBack','seekFwd'])$(id).disabled=off;
  if(!scrubbing&&!(lastJump&&performance.now()-lastJump.at<600))showSeek(d,d?d.time:0);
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
 $('toolsStatus').textContent=environment.ffmpeg?(environment.ffmpegSource==='bundled'?'FFmpeg 내장 · 연결됨':'FFmpeg 연결됨'):'FFmpeg 없음 · 기본 재생 가능';
 renderLibrary();renderQueue();renderLayers();renderSettings();inspector();renderHold();renderOutputsSaved();applyShowMode();
 status('준비 완료 · 레이어 01 영상 소리는 켜져 있고, 02–04는 음소거로 시작합니다. 오른쪽 레이어 패널에서 바꿀 수 있습니다.');
}

