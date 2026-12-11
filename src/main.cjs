const {app,BrowserWindow,protocol,ipcMain,dialog,screen,Menu} = require('electron');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {Readable}=require('node:stream');
const {spawn}=require('node:child_process');
const {randomUUID,createHash}=require('node:crypto');
const {parseRange,normalizeProject,cachePlan,loopFramePlan}=require('./core.cjs');
protocol.registerSchemesAsPrivileged([{scheme:'player',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true,corsEnabled:true}},{scheme:'media',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true,corsEnabled:true}}]);
const singleInstance=app.requestSingleInstanceLock();
if(!singleInstance)app.quit();
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
// Keep DirectComposition while selecting Chromium's primary-plane BufferQueue.
// This is app-scoped; hardware WebGL and output rendering remain enabled.
if(process.platform==='win32')app.commandLine.appendSwitch('enable-features','BufferQueue');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('site-per-process');
app.commandLine.appendSwitch('disable-background-timer-throttling');
let main,engineHost,engineReadyResolve,previewPending=false,snapshotPending=false,closing=false;const engineReady=new Promise(r=>engineReadyResolve=r),engineRequests=new Map();
let enginePriorityError=null;
// Scope Windows High (not realtime) priority to the playback/output renderer.
// The operator and unrelated apps keep their existing priority.
function prioritizeEngine(){
 if(process.platform!=='win32'||closing||!engineHost||engineHost.isDestroyed()||engineHost.webContents.isDestroyed())return;
 try{const pid=engineHost.webContents.getOSProcessId();if(pid>0&&os.getPriority(pid)!==os.constants.priority.PRIORITY_HIGH)os.setPriority(pid,os.constants.priority.PRIORITY_HIGH);enginePriorityError=null;}catch(e){enginePriorityError=e.message;}
}
function isMain(sender){return !!main&&!main.isDestroyed()&&sender.id===main.webContents.id;}
function isEngine(sender){return !!engineHost&&!engineHost.isDestroyed()&&sender.id===engineHost.webContents.id;}
let projectPath=null, ffmpeg='ffmpeg', ffprobe='ffprobe',autosaveQueue=Promise.resolve();
app.on('before-quit',()=>{closing=true;});
app.on('second-instance',()=>{if(main&&!main.isDestroyed()){if(main.isMinimized())main.restore();if(!process.env.PLAYER_TEST){main.show();main.focus();}}});
const media=new Map(),jobs=new Map();
const UI=path.join(__dirname,'ui');
const mime={'.svg':'image/svg+xml','.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.mjs':'text/javascript','.mp4':'video/mp4','.mov':'video/quicktime','.webm':'video/webm','.mkv':'video/x-matroska','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.wav':'audio/wav','.mp3':'audio/mpeg','.m4a':'audio/mp4','.aac':'audio/aac','.flac':'audio/flac','.ogg':'audio/ogg','.opus':'audio/ogg'};
const AUDIO_EXT=['.wav','.mp3','.m4a','.aac','.flac','.ogg','.opus'];
const csp="default-src 'self'; script-src 'self'; style-src 'self'; media-src media: blob:; img-src 'self' media: data: blob:; connect-src 'self' media:; object-src 'none'; frame-src 'none'; base-uri 'none'";
async function atomicWrite(file,text){const temp=file+'.'+randomUUID()+'.tmp';try{await fsp.writeFile(temp,text,'utf8');await fsp.rename(temp,file);}finally{await fsp.rm(temp,{force:true}).catch(()=>{});}}
// FFmpeg shipped with the portable build (resources/ffmpeg) comes first, so a show PC needs no install;
// then an override, C:/ffmpeg/bin and PATH (dev machines).
const bundledTool=name=>process.resourcesPath?path.join(process.resourcesPath,'ffmpeg',name+'.exe'):null;
let ffmpegSource=null;
async function findTool(name){
  const bundled=bundledTool(name),options=[process.env[name.toUpperCase()+'_PATH'],bundled&&fs.existsSync(bundled)?bundled:null,`C:/ffmpeg/bin/${name}.exe`,name].filter(Boolean);
  for(const candidate of options){try {await run(candidate,['-version'],15000);if(name==='ffmpeg')ffmpegSource=candidate===bundled?'bundled':'system';return candidate;}catch{}}
  return null;
}
function run(bin,args,timeout=30000,jobId=null){return new Promise((resolve,reject)=>{
 if(!bin)return reject(new Error('FFmpeg / FFprobe를 찾지 못했습니다. C:\\ffmpeg\\bin 또는 PATH를 확인해 주세요.'));
 const child=spawn(bin,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});if(jobId)jobs.set(jobId,child);
 let stdout='',stderr='',done=false;const finish=(err,result)=>{if(done)return;done=true;clearTimeout(timer);if(jobId)jobs.delete(jobId);err?reject(err):resolve(result);};
 const timer=setTimeout(()=>{child.kill();finish(new Error('미디어 처리 제한 시간을 초과했습니다.'));},timeout);
 child.stdout.on('data',b=>{stdout=(stdout+b.toString()).slice(-2000000);});
 child.stderr.on('data',b=>{stderr=(stderr+b.toString()).slice(-16000);if(jobId&&main&&!main.isDestroyed())main.webContents.send('job-progress',{id:jobId,text:stderr.split(/[\r\n]/).filter(Boolean).at(-1)||''});});
 child.on('error',e=>finish(e));child.on('close',code=>finish(code===0?null:new Error('미디어 처리 실패: '+stderr.slice(-1600)),stdout));
 });}
async function register(file,id=randomUUID()){
 const absolute=path.resolve(file);const st=await fsp.stat(absolute);if(!st.isFile())throw new Error('일반 파일만 불러올 수 있습니다.');
 const ext=path.extname(absolute).toLowerCase(),image=['.png','.jpg','.jpeg','.webp'].includes(ext);
 let details={},kind=image?'image':AUDIO_EXT.includes(ext)?'audio':'video';
 if(ffprobe){try{const data=JSON.parse(await run(ffprobe,['-v','error','-show_streams','-show_format','-of','json',absolute]));
  // Cover art in MP3/M4A is reported as a video stream; ignore attached pictures.
  const v=data.streams?.find(s=>s.codec_type==='video'&&!s.disposition?.attached_pic),au=data.streams?.find(s=>s.codec_type==='audio');
  if(!v&&au&&!image){kind='audio';details={duration:Number(data.format?.duration||au.duration)||0,codec:au.codec_name,hasAudio:true,audioChannels:au.channels||0,channelLayout:au.channel_layout||''};}
  else if(kind==='audio'){if(!au)throw new Error('오디오 스트림이 없습니다.');details={duration:Number(data.format?.duration||au.duration)||0,codec:au.codec_name,hasAudio:true,audioChannels:au.channels||0,channelLayout:au.channel_layout||''};}
  else{if(!v)throw new Error('영상 스트림이 없습니다.');kind=image?'image':'video';const [a,b]=String(v.avg_frame_rate||'0/1').split('/').map(Number);details={width:v.width,height:v.height,fps:b?a/b:0,duration:Number(data.format?.duration||v.duration)||0,codec:v.codec_name,hasAudio:!!au,audioChannels:au?.channels||0,channelLayout:au?.channel_layout||'',alpha:!!((v.tags?.alpha_mode||v.tags?.ALPHA_MODE)==='1'||/yuva|rgba|bgra|argb|abgr|gbrap/.test(v.pix_fmt||''))};}
 }catch(e){if(!image)throw e;}}
 const item={id,path:absolute,name:path.basename(absolute),kind,size:st.size,modified:st.mtimeMs,...details};media.set(id,item);return {...item,url:`media://asset/${id}`};
}
function bind(name,handler){ipcMain.handle(name,async(event,...args)=>{
 if(!isMain(event.sender)&&!isEngine(event.sender))throw new Error('허용되지 않은 창입니다.');
 return handler(...args);
});}
// ---- RAM cache (v0.13.4) ------------------------------------------------
// Every file a cue plays (video, ping-pong file, audio tracks) is read fully
// into memory before the cue becomes READY, and is then served from memory:
// playback never waits on a disk or network drive (no buffering on show day).
// Entries in use are pinned; unused ones stay cached (LRU) until room is needed.
const RAM_CHUNK=64*1024*1024;
const ram=new Map();let ramBytes=0;
const ramBudget=()=>Math.max(2*1024**3,Math.floor(os.totalmem()*0.7));
function ramStatus(){let pinned=0,inUse=0,loading=0,loadingBytes=0,loadedBytes=0;for(const e of ram.values()){if(e.pins>0)pinned++;if(e.refs>0)inUse++;if(!e.done){loading++;loadingBytes+=e.size;loadedBytes+=e.loaded;}}return {files:ram.size,bytes:ramBytes,budget:ramBudget(),pinned,inUse,loading,loadingBytes,loadedBytes,total:os.totalmem()};}
function ramEvict(need){
 if(ramBytes+need<=ramBudget())return true;
 const idle=[...ram.entries()].filter(([,e])=>e.done&&e.refs<=0&&e.pins<=0).sort((a,b)=>a[1].last-b[1].last);
 for(const [file,e] of idle){if(ramBytes+need<=ramBudget())break;ram.delete(file);ramBytes-=e.size;}
 return ramBytes+need<=ramBudget();
}
async function ramLoad(file){
 const st=await fsp.stat(file);let e=ram.get(file);
 if(e&&(e.size!==st.size||e.mtime!==st.mtimeMs)){if(e.refs>0||e.pins>0||!e.done)return e;ram.delete(file);ramBytes-=e.size;e=null;}
 if(e)return e;
 if(!ramEvict(st.size))throw new Error(`메모리가 부족해 미리 올릴 수 없습니다: ${path.basename(file)} (${(st.size/1024**3).toFixed(2)} GB, 캐시 ${(ramBytes/1024**3).toFixed(1)} / ${(ramBudget()/1024**3).toFixed(1)} GB)`);
 e={size:st.size,mtime:st.mtimeMs,chunks:[],loaded:0,done:false,refs:0,pins:0,last:Date.now()};ram.set(file,e);ramBytes+=st.size;
 e.promise=(async()=>{
  const fh=await fsp.open(file,'r');
  try{for(let pos=0;pos<st.size;){const n=Math.min(RAM_CHUNK,st.size-pos),buf=Buffer.allocUnsafeSlow(n);let got=0;while(got<n){const {bytesRead}=await fh.read(buf,got,n-got,pos+got);if(!bytesRead)throw new Error('파일을 끝까지 읽지 못했습니다.');got+=bytesRead;}e.chunks.push(buf);pos+=n;e.loaded=pos;}}
  finally{await fh.close();}
  e.done=true;return e;
 })();
 e.promise.catch(()=>{if(ram.get(file)===e){ram.delete(file);ramBytes-=e.size;}});
 return e;
}
async function ramAcquire(file,kind='refs'){const e=await ramLoad(file);e[kind]++;e.last=Date.now();try{await e.promise;}catch(err){e[kind]--;throw err;}return e;}
function ramRelease(file,kind='refs'){const e=ram.get(file);if(e){e[kind]=Math.max(0,e[kind]-1);e.last=Date.now();}}
function ramStream(e,start,end){
 let pos=start;
 return new ReadableStream({pull(controller){
  if(pos>end){controller.close();return;}
  const i=Math.floor(pos/RAM_CHUNK),off=pos-i*RAM_CHUNK,chunk=e.chunks[i],stop=Math.min(chunk.length,off+(end-pos)+1);
  controller.enqueue(new Uint8Array(chunk.buffer,chunk.byteOffset+off,stop-off));pos+=stop-off;
 }});
}
async function serve(request,file,extra={}){
 const cached=ram.get(file);
 if(cached?.done){
  cached.last=Date.now();const range=parseRange(request.headers.get('range'),cached.size);
  if(!range)return new Response(null,{status:416,headers:{'Content-Range':`bytes */${cached.size}`}});
  const headers={'Content-Type':mime[path.extname(file).toLowerCase()]||'application/octet-stream','Accept-Ranges':'bytes','Content-Length':String(range.end-range.start+1),...extra};
  if(range.partial)headers['Content-Range']=`bytes ${range.start}-${range.end}/${cached.size}`;
  if(request.method==='HEAD')return new Response(null,{status:range.partial?206:200,headers});
  return new Response(ramStream(cached,range.start,range.end),{status:range.partial?206:200,headers});
 }
 const st=await fsp.stat(file);const range=parseRange(request.headers.get('range'),st.size);
 if(!range)return new Response(null,{status:416,headers:{'Content-Range':`bytes */${st.size}`}});
 const headers={'Content-Type':mime[path.extname(file).toLowerCase()]||'application/octet-stream','Accept-Ranges':'bytes','Content-Length':String(range.end-range.start+1),...extra};
 if(range.partial)headers['Content-Range']=`bytes ${range.start}-${range.end}/${st.size}`;
 if(request.method==='HEAD')return new Response(null,{status:range.partial?206:200,headers});
 return new Response(Readable.toWeb(fs.createReadStream(file,{start:range.start,end:range.end})),{status:range.partial?206:200,headers});
}
function setupProtocols(){
 protocol.handle('player',async req=>{try{const url=new URL(req.url);if(!['app','engine'].includes(url.host))return new Response(null,{status:403});const filename=decodeURIComponent(url.pathname==='/'?'/index.html':url.pathname);const full=path.resolve(UI,'.'+filename);if(!full.startsWith(UI+path.sep))return new Response(null,{status:403});return await serve(req,full,{'Content-Security-Policy':csp});}catch{return new Response('Not found',{status:404});}});
 protocol.handle('media',async req=>{try{const u=new URL(req.url),item=media.get(u.pathname.slice(1));if(u.host!=='asset'||!item)return new Response(null,{status:404});return await serve(req,item.path,{'Access-Control-Allow-Origin':new URL(req.headers.get('origin')||'player://app').host==='engine'?'player://engine':'player://app'});}catch{return new Response('Media missing',{status:404});}});
}
if(singleInstance)app.whenReady().then(async()=>{
 app.setAppUserModelId('kr.raon.local-player');
 [ffmpeg,ffprobe]=await Promise.all([findTool('ffmpeg'),findTool('ffprobe')]);
 setupProtocols();Menu.setApplicationMenu(null);
 main=new BrowserWindow({width:1600,height:980,minWidth:1180,minHeight:760,backgroundColor:'#071322',title:'Raon Local Player',icon:path.join(__dirname,'assets','raon-player.ico'),show:!process.env.PLAYER_TEST,webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
 engineHost=new BrowserWindow({show:false,width:1920,height:1080,backgroundColor:'#000000',webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
 engineHost.webContents.on('did-finish-load',prioritizeEngine);main.webContents.setWindowOpenHandler(()=>({action:'deny'}));
 engineHost.webContents.setWindowOpenHandler(({url})=>{
  try{const u=new URL(url);if(u.protocol!=='player:'||u.host!=='engine'||u.pathname!=='/output.html'||u.searchParams.get('output')!=='1')return {action:'deny'};
   if(BrowserWindow.getAllWindows().filter(w=>w!==main&&w!==engineHost).length>=10)return {action:'deny'};
   const d=screen.getAllDisplays().find(d=>String(d.id)===u.searchParams.get('display'))||screen.getPrimaryDisplay();
   return {action:'allow',overrideBrowserWindowOptions:{x:d.bounds.x+40,y:d.bounds.y+40,width:960,height:540,show:false,fullscreen:false,backgroundColor:'#000000',title:'Raon · Output',icon:path.join(__dirname,'assets','raon-player.ico'),autoHideMenuBar:true,webPreferences:{preload:undefined,nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false}}};
  }catch{return {action:'deny'};}
 });
 for(const [win,host] of [[main,'app'],[engineHost,'engine']])win.webContents.on('will-navigate',(event,url)=>{if(!url.startsWith('player://'+host+'/'))event.preventDefault();});
 engineHost.webContents.on('did-create-window',win=>{win.on('close',event=>{if(closing)return;event.preventDefault();win.hide();if(engineHost&&!engineHost.isDestroyed()){const id=new URL(win.webContents.getURL()).searchParams.get('id');engineHost.webContents.send('output-closed',id);}});win.webContents.on('before-input-event',(_,input)=>{if(input.key==='Escape')win.setFullScreen(false);});win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',(e,url)=>{if(!url.startsWith('player://engine/'))e.preventDefault();});});
 const startupTimer=setTimeout(()=>engineReadyResolve({error:'재생 엔진을 초기화하지 못했습니다. GPU 드라이버를 확인하고 앱을 다시 실행하세요.'}),15000);startupTimer.unref();
 ipcMain.on('engine-ready',event=>{if(isEngine(event.sender)){prioritizeEngine();clearTimeout(startupTimer);engineReadyResolve();}});
 ipcMain.on('snapshot-ack',event=>{if(isMain(event.sender))snapshotPending=false;});
 ipcMain.on('engine-reply',(event,data)=>{if(!isEngine(event.sender))return;prioritizeEngine();const r=engineRequests.get(data.id);if(r){clearTimeout(r.timer);engineRequests.delete(data.id);r.resolve(data);}});
 ipcMain.on('preview-ack',event=>{if(isMain(event.sender)&&previewPending){previewPending=false;if(engineHost&&!engineHost.isDestroyed())engineHost.webContents.send('preview-credit');}});
 ipcMain.on('engine-preview',(event,data)=>{if(isEngine(event.sender)&&main&&!main.isDestroyed()&&!previewPending){previewPending=true;main.webContents.send('engine-preview',data);}});
 ipcMain.on('engine-event',(event,data)=>{if(isEngine(event.sender)&&main&&!main.isDestroyed()){prioritizeEngine();if(data.event==='snapshot'){if(snapshotPending)return;snapshotPending=true;}main.webContents.send('engine-event',data);}});
 bind('engine-command',async(method,payload)=>{const startup=await engineReady;if(startup?.error)throw new Error(startup.error);if(engineHost.isDestroyed()||engineHost.webContents.isCrashed())throw new Error('재생 프로세스가 중단되었습니다. 앱을 다시 실행하세요.');return new Promise((resolve,reject)=>{const id=randomUUID(),timer=setTimeout(()=>{engineRequests.delete(id);reject(new Error('재생 명령 응답 시간이 초과되었습니다.'));},120000);engineRequests.set(id,{resolve,reject,timer});engineHost.webContents.send('engine-command',{id,method,payload});});});
 engineHost.webContents.on('render-process-gone',(_,details)=>{for(const r of engineRequests.values()){clearTimeout(r.timer);r.reject(new Error('재생 프로세스 중단: '+details.reason));}engineRequests.clear();if(!main.isDestroyed())main.webContents.send('engine-event',{event:'error',data:'재생 프로세스가 중단되었습니다. 앱을 다시 실행하세요.'});});
 main.on('close',()=>{closing=true;for(const r of engineRequests.values()){clearTimeout(r.timer);r.reject(new Error('앱 종료'));}engineRequests.clear();for(const w of BrowserWindow.getAllWindows())if(w!==main&&w!==engineHost){w.destroy();}if(engineHost&&!engineHost.isDestroyed()){engineHost.destroy();}for(const child of jobs.values())child.kill();});
 bind('environment',()=>({ffmpeg:!!ffmpeg,ffprobe:!!ffprobe,ffmpegSource,version:app.getVersion(),enginePriorityError,cacheDir:path.join(app.getPath('userData'),'loop-cache'),displays:screen.getAllDisplays().map(d=>({id:d.id,label:d.label||`Display ${d.id}`,bounds:d.bounds,scaleFactor:d.scaleFactor,primary:d.id===screen.getPrimaryDisplay().id})),gpu:app.getGPUFeatureStatus()}));
 // Windowed outputs open at the video's own size (scaled down to fit the
 // monitor's work area), centred, like an ordinary player. Fullscreen covers the
 // monitor; the output page letterboxes with black when the aspect differs.
 const fitOutputWindow=(win,d,size)=>{
  const wa=d.workArea,w=Math.max(64,Number(size?.width)||960),h=Math.max(64,Number(size?.height)||540);
  const s=Math.min(1,(wa.width-80)/w,(wa.height-80)/h),cw=Math.max(160,Math.round(w*s)),ch=Math.max(90,Math.round(h*s));
  win.setContentBounds({x:Math.round(wa.x+(wa.width-cw)/2),y:Math.round(wa.y+(wa.height-ch)/2),width:cw,height:ch});
 };
 const outputSource=w=>{try{return new URL(w.webContents.getURL()).searchParams.get('source');}catch{return null;}};
 bind('configure-output',(pool,display,full,visible,size)=>{const win=BrowserWindow.getAllWindows().find(w=>{try{return new URL(w.webContents.getURL()).searchParams.get('pool')===pool;}catch{return false;}});if(!win)throw new Error('준비된 출력 창이 없습니다. 앱을 다시 실행하세요.');if(!visible){win.hide();prioritizeEngine();return true;}const d=screen.getAllDisplays().find(d=>String(d.id)===String(display))||screen.getPrimaryDisplay();win.setFullScreen(false);fitOutputWindow(win,d,size||{width:960,height:540});if(full)win.setFullScreen(true);if(!process.env.PLAYER_TEST)win.showInactive();prioritizeEngine();return true;});
 bind('fit-outputs',(width,height)=>{let n=0;for(const win of BrowserWindow.getAllWindows()){if(win===main||win===engineHost||!win.isVisible()||win.isFullScreen()||outputSource(win)!=='pgm')continue;fitOutputWindow(win,screen.getDisplayMatching(win.getBounds()),{width,height});n++;}return n;});
 bind('output-fullscreen',(id,full)=>{const win=BrowserWindow.getAllWindows().find(w=>{try{return w!==main&&new URL(w.webContents.getURL()).searchParams.get('id')===id;}catch{return false;}});if(!win)return false;win.setFullScreen(typeof full==='boolean'?full:!win.isFullScreen());return true;});
 bind('import',async()=>{const result=await dialog.showOpenDialog(main,{title:'로컬 미디어 불러오기',properties:['openFile','multiSelections'],filters:[{name:'영상 / 이미지 / BGM 오디오',extensions:['mp4','webm','mov','mkv','m4v','png','jpg','jpeg','webp','wav','mp3','m4a','aac','flac','ogg','opus']},{name:'BGM 오디오',extensions:['wav','mp3','m4a','aac','flac','ogg','opus']},{name:'모든 파일',extensions:['*']}]});if(result.canceled)return [];const results=[];for(const file of result.filePaths){try{results.push(await register(file));}catch(e){results.push({error:e.message,name:path.basename(file)});}}return results;});
 bind('import-paths',async paths=>{if(!Array.isArray(paths)||paths.length>200)throw new Error('파일 개수를 확인해 주세요.');const out=[];for(const file of paths){try{out.push(await register(String(file)));}catch(e){out.push({error:e.message,name:path.basename(String(file))});}}return out;});
 bind('save',async(project,saveAs=false)=>{
  let file=projectPath;if(!file||saveAs){const result=await dialog.showSaveDialog(main,{title:'프로젝트 저장',defaultPath:'공연.lmp',filters:[{name:'Raon Player Project',extensions:['lmp']}]});if(result.canceled)return null;file=result.filePath;}
  const base=path.dirname(file);const normalized=normalizeProject(project,base);
  // Generated pingpong files live in this PC's app cache. Keep a copy next to
  // the project ("<프로젝트> 핑퐁 파일") so opening the project — here or after
  // copying the folder — finds them READY without regenerating.
  const cacheDir=path.join(app.getPath('userData'),'loop-cache'),ppIds=new Set(normalized.cues.map(c=>c.playbackMediaId).filter(Boolean));
  const keepDir=path.join(base,path.parse(file).name+' 핑퐁 파일');
  for(const m of normalized.media){
   if(!ppIds.has(m.id)||path.relative(cacheDir,m.path).startsWith('..'))continue;
   try{
    const st=await fsp.stat(m.path),target=path.join(keepDir,path.basename(m.path));await fsp.mkdir(keepDir,{recursive:true});
    const same=await fsp.stat(target).then(t=>t.size===st.size).catch(()=>false);
    if(!same){const temp=target+'.'+randomUUID()+'.tmp';await fsp.copyFile(m.path,temp);await fsp.rename(temp,target);}
    m.path=target;const reg=media.get(m.id);if(reg)reg.path=target;
   }catch{}
  }
  normalized.media=normalized.media.map(m=>({id:m.id,name:m.name,path:path.relative(base,m.path)}));
  await atomicWrite(file,JSON.stringify(normalized,null,2));projectPath=file;return file;
 });
 // A pingpong file that is gone (other PC, deleted cache) is dropped and its
 // cue goes back to "핑퐁 파일 필요" so 일괄 생성 can rebuild it; the source
 // video itself is still reported as missing if it is missing.
 const settlePingpong=(project,loaded)=>{
  const sources=new Set([...project.cues.map(c=>c.mediaId),...project.cues.flatMap(c=>(c.tracks||[]).map(t=>t.mediaId))]);
  const gone=new Set(loaded.filter(m=>m.missing&&!sources.has(m.id)&&project.cues.some(c=>c.playbackMediaId===m.id)).map(m=>m.id));
  for(const c of project.cues)if(gone.has(c.playbackMediaId))c.playbackMediaId=null;
  return {media:loaded.filter(m=>!gone.has(m.id)),rebuild:gone.size};
 };
 bind('package-project',async data=>{
  const p=normalizeProject(data,app.getPath('userData'));
  const actual=[];for(const m of p.media){const registered=media.get(m.id);if(!registered)throw new Error('누락 미디어를 먼저 다시 연결해 주세요.');await fsp.access(registered.path);actual.push(registered);}
  const result=await dialog.showOpenDialog(main,{title:'공연 패키지를 저장할 폴더 선택',properties:['openDirectory','createDirectory']});if(result.canceled)return null;
  const dir=path.join(result.filePaths[0],'Raon-Show-'+new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID().slice(0,6));await fsp.mkdir(path.join(dir,'media'),{recursive:true});
  for(let i=0;i<p.media.length;i++){const m=p.media[i],name=m.id+'-'+path.basename(actual[i].path);await fsp.copyFile(actual[i].path,path.join(dir,'media',name),fs.constants.COPYFILE_EXCL);m.path=path.join('media',name);}
  const file=path.join(dir,'공연.lmp');await fsp.writeFile(file,JSON.stringify(p,null,2),'utf8');return file;
 });
 bind('demo',async()=>{
  const file=path.join(app.isPackaged?path.join(process.resourcesPath,'app.asar.unpacked','src','demo'):path.join(__dirname,'demo'),'데모.lmp');const project=normalizeProject(JSON.parse(await fsp.readFile(file,'utf8')),path.dirname(file));const list=[];for(const m of project.media)list.push({...await register(m.path,m.id),name:m.name});project.media=list;projectPath=null;return project;
 });
 bind('open',async()=>{
  const result=await dialog.showOpenDialog(main,{title:'프로젝트 열기',properties:['openFile'],filters:[{name:'Raon Player Project',extensions:['lmp']}]});if(result.canceled)return null;
  const file=result.filePaths[0];const stat=await fsp.stat(file);if(stat.size>20*1024*1024)throw new Error('프로젝트 파일이 너무 큽니다.');
  const project=normalizeProject(JSON.parse(await fsp.readFile(file,'utf8')),path.dirname(file));const loaded=[];
  for(const m of project.media){try{loaded.push({...await register(m.path,m.id),name:m.name,cache:project.cues.some(c=>c.playbackMediaId===m.id)});}catch{media.delete(m.id);loaded.push({...m,missing:true,url:null,kind:'video'});}}
  const settled=settlePingpong(project,loaded);project.media=settled.media;projectPath=file;return {project,path:file,rebuild:settled.rebuild};
 });
 bind('relink',async id=>{if(typeof id!=='string')throw new Error('미디어 ID 오류');const r=await dialog.showOpenDialog(main,{title:'누락 미디어 다시 연결',properties:['openFile']});return r.canceled?null:register(r.filePaths[0],id);});
 bind('pingpong',async(mediaId,cue)=>{
  const m=media.get(mediaId);if(!m)throw new Error('미디어를 먼저 불러오세요.');const plan=cachePlan(m,cue);const alpha=m.alpha;
  const dir=path.join(app.getPath('userData'),'loop-cache');await fsp.mkdir(dir,{recursive:true});
  const ext=alpha?'.webm':'.mp4',key=createHash('sha256').update(JSON.stringify([m.path,m.modified,m.size,plan,'pp-chunked-v5'])).digest('hex');const file=path.join(dir,key+ext);
  if(!fs.existsSync(file)){
   // Forward pass + reverse pass in short chunks, joined without re-encoding.
   // FFmpeg's reverse filter keeps a whole segment in memory, so the reverse
   // half is cut into chunks of ≤512 MB decoded frames (about one second of
   // 11120×1680). Endpoint frames are not repeated: F frames forward, then
   // frames F-2 … 1 backward (same as the previous single-pass cache).
   const work=path.join(dir,key+'.parts'),temp=path.join(dir,key+'.partial'+ext),F=plan.frames,fps=plan.fps;
   await fsp.rm(work,{recursive:true,force:true});await fsp.mkdir(work,{recursive:true});
   const encode=alpha?['-c:v','libvpx-vp9','-pix_fmt','yuva420p','-b:v','0','-crf','18','-auto-alt-ref','0','-row-mt','1','-cpu-used','4','-g',String(fps*2)]:['-c:v','libx264','-pix_fmt','yuv420p','-preset','veryfast','-crf','16','-g',String(fps*2)];
   const progress=text=>{if(main&&!main.isDestroyed())main.webContents.send('job-progress',{id:'pingpong',text});};
   // Frames a…b-1 of the range, counted by frame number (not timestamp) so
   // chunk boundaries never duplicate or drop a frame: seek about one second
   // early (a quarter frame before frame k0), then trim by frame count. The
   // fps filter is only needed when the source is faster than 60 fps.
   const resample=(m.fps||fps)>fps+.01;
   const segment=async(a,b,reverse,out)=>{
    const k0=resample?a:Math.max(0,a-Math.round(fps)),seek=plan.start+(k0-.25)/fps;
    const args=['-y','-v','error'];if(seek>0)args.push('-ss',seek.toFixed(6));if(alpha&&m.codec==='vp9')args.push('-c:v','libvpx-vp9');
    const pick=resample?`fps=${fps},trim=start_frame=0:end_frame=${b-a}`:`trim=start_frame=${a-k0}:end_frame=${b-k0}`;
    args.push('-i',m.path,'-vf',`${pick},setpts=PTS-STARTPTS${reverse?',reverse':''}`,'-an',...encode,out);
    await run(ffmpeg,args,30*60*1000,'pingpong');
   };
   try{
    const parts=[path.join(work,'000-forward'+ext)];
    progress(`정방향 ${F}프레임 인코딩 중… (${m.width}×${m.height})`);await segment(0,F,false,parts[0]);
    const frameBytes=m.width*m.height*(alpha?2.5:1.5),chunk=Math.max(2,Math.min(fps*4,Math.floor(512*1024*1024/frameBytes)));
    const chunks=[];for(let a=1;a<F-1;a+=chunk)chunks.push([a,Math.min(F-1,a+chunk)]);chunks.reverse();
    for(let i=0;i<chunks.length;i++){progress(`역방향 ${i+1}/${chunks.length} 조각 인코딩 중…`);const out=path.join(work,String(i+1).padStart(3,'0')+'-reverse'+ext);await segment(chunks[i][0],chunks[i][1],true,out);parts.push(out);}
    progress('조각 이어 붙이는 중…');
    const list=path.join(work,'list.txt');await fsp.writeFile(list,parts.map(p=>`file '${p.replace(/\\/g,'/').replace(/'/g,"'\\''")}'`).join('\n'),'utf8');
    await run(ffmpeg,['-y','-v','error','-f','concat','-safe','0','-i',list,'-c','copy',...(alpha?[]:['-movflags','+faststart']),temp],10*60*1000,'pingpong');
    await fsp.rename(temp,file);
   }catch(e){await fsp.rm(temp,{force:true});throw e;}
   finally{await fsp.rm(work,{recursive:true,force:true}).catch(()=>{});}
  }
  const result=await register(file);return {...result,name:`↔ ${m.name}`,cache:true,sourceId:m.id};
 });
 bind('loop-frames',async(id,cue,outputFps=60)=>{
  const m=media.get(id);if(!m)throw new Error('반복할 미디어가 없습니다.');
  const plan=loopFramePlan({...m,fps:Math.min(m.fps||30,outputFps===30?30:60)},cue),dir=path.join(app.getPath('userData'),'decoded-loops');await fsp.mkdir(dir,{recursive:true});
  const key=createHash('sha256').update(JSON.stringify([m.path,m.modified,m.size,plan,'decoded-v1'])).digest('hex');
  const file=path.join(dir,key+'.yuv'),audioFile=path.join(dir,key+'.f32');
  const valid=async(p,size)=>{try{return (await fsp.stat(p)).size===size;}catch{return false;}};
  if(!await valid(file,plan.bytes)){
   const temp=file+'.'+randomUUID()+'.partial',args=['-y','-v','error','-threads','2','-filter_threads','2'];
   if(m.alpha&&m.codec==='vp9')args.push('-c:v','libvpx-vp9');
   args.push('-i',m.path,'-vf',`trim=start=${plan.start}:end=${plan.end},setpts=PTS-STARTPTS,fps=${plan.fps},tpad=stop_mode=clone:stop_duration=1`,'-frames:v',String(plan.frames),'-an','-pix_fmt',m.alpha?'yuva420p':'yuv420p','-f','rawvideo',temp);
   try{await run(ffmpeg,args,20*60*1000,'loop-frames-'+randomUUID());if(!await valid(temp,plan.bytes))throw new Error('반복 프레임 캐시 길이가 일치하지 않습니다.');await fsp.rename(temp,file);}catch(e){await fsp.rm(temp,{force:true});throw e;}
  }
  let audioUrl=null;
  if(m.hasAudio){
   if(!await valid(audioFile,plan.audioBytes)){
    const temp=audioFile+'.'+randomUUID()+'.partial';
    // 6 channels = FFmpeg 5.1 order (FL FR FC LFE BL BR), identical to the
    // Web Audio 5.1 discrete order (L R C LFE SL SR). 5.1(side)/7.1 are remapped.
    const layout=plan.audioChannels===6?'5.1':'stereo';
    try{await run(ffmpeg,['-y','-v','error','-i',m.path,'-vn','-af',`atrim=start=${plan.start}:end=${plan.end},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=${layout},apad,atrim=end_sample=${Math.ceil(plan.duration*48000)}`,'-ac',String(plan.audioChannels),'-c:a','pcm_f32le','-f','f32le',temp],20*60*1000,'loop-audio-'+randomUUID());if(!await valid(temp,plan.audioBytes))throw new Error('반복 오디오 캐시 길이가 일치하지 않습니다.');await fsp.rename(temp,audioFile);}catch(e){await fsp.rm(temp,{force:true});throw e;}
   }
   const audioId='loop-a-'+key;media.set(audioId,{path:audioFile});audioUrl=`media://asset/${audioId}`;
  }
  const cacheId='loop-v-'+key;media.set(cacheId,{path:file});return {...plan,url:`media://asset/${cacheId}`,audioUrl};
 });
 bind('transcode',async id=>{
  const m=media.get(id);if(!m||m.kind!=='video')throw new Error('변환할 영상 파일을 선택해 주세요.');
  const dir=path.join(app.getPath('userData'),'compatible-media');await fsp.mkdir(dir,{recursive:true});
  const key=createHash('sha256').update(JSON.stringify([m.path,m.modified,m.size,'compatible-v1'])).digest('hex');const ext=m.alpha?'.webm':'.mp4';const file=path.join(dir,key+ext);
  if(!fs.existsSync(file)){
   const temp=path.join(dir,key+'.partial'+ext),args=['-y','-v','error','-stats'];if(m.alpha&&m.codec==='vp9')args.push('-c:v','libvpx-vp9');
   args.push('-i',m.path,'-map','0:v:0','-map','0:a?');
   // Keep 5.1 audio in compatible copies. libopus rejects 5.1(side), so
   // normalize multichannel layouts to standard 5.1 first.
   if(m.hasAudio&&m.audioChannels>2)args.push('-af','aformat=channel_layouts=5.1');
   args.push(...(m.alpha?['-c:v','libvpx-vp9','-pix_fmt','yuva420p','-b:v','0','-crf','18','-auto-alt-ref','0','-row-mt','1','-cpu-used','4','-c:a','libopus','-b:a',m.audioChannels>2?'384k':'160k']:['-vf','pad=ceil(iw/2)*2:ceil(ih/2)*2','-c:v','libx264','-pix_fmt','yuv420p','-preset','fast','-crf','18','-c:a','aac','-b:a',m.audioChannels>2?'640k':'192k','-movflags','+faststart']),temp);
   try{await run(ffmpeg,args,30*60*1000,'transcode');await fsp.rename(temp,file);}catch(e){await fsp.rm(temp,{force:true});throw e;}
  }
  return {...await register(file),name:m.name+' · 호환본',sourceId:id};
 });
 bind('cancel-job',()=>{for(const child of jobs.values())child.kill();return true;});
 bind('ram-acquire',async ids=>{const done=[];try{for(const id of ids||[]){const item=media.get(String(id));if(!item?.path)continue;await ramAcquire(item.path);done.push(item.path);}}catch(err){done.forEach(f=>ramRelease(f));throw err;}return {files:done,status:ramStatus()};});
bind('ram-release',async files=>{for(const f of files||[])ramRelease(f);return ramStatus();});
let ramPinned=[],ramPinQueue=Promise.resolve();
// Replaces the pinned set. Ids come in cue order, so earlier cues win when RAM
// runs out. Files kept in both sets stay loaded; calls are serialized.
bind('ram-pin',ids=>ramPinQueue=ramPinQueue.catch(()=>{}).then(async()=>{
 const files=[...new Set((ids||[]).map(id=>media.get(String(id))?.path).filter(Boolean))];
 const keep=new Set(files.filter(f=>ramPinned.includes(f)));
 ramPinned.filter(f=>!keep.has(f)).forEach(f=>ramRelease(f,'pins'));ramPinned=[...keep];const failed=[];
 for(const f of files){if(keep.has(f))continue;try{await ramAcquire(f,'pins');ramPinned.push(f);}catch(err){failed.push(`${path.basename(f)}: ${err.message}`);}}
 return {pinned:ramPinned.length,failed,status:ramStatus()};
}));
bind('ram-status',async()=>ramStatus());
bind('autosave',async project=>{const normalized=normalizeProject(project,app.getPath('userData'));const text=JSON.stringify(normalized,null,2);autosaveQueue=autosaveQueue.catch(()=>{}).then(()=>atomicWrite(path.join(app.getPath('userData'),'recovery.lmp'),text));await autosaveQueue;return true;});
 bind('recovery',async()=>{try{await autosaveQueue;const data=JSON.parse(await fsp.readFile(path.join(app.getPath('userData'),'recovery.lmp'),'utf8'));const project=normalizeProject(data,app.getPath('userData'));const loaded=[];for(const m of project.media){try{loaded.push({...await register(m.path,m.id),name:m.name,cache:project.cues.some(c=>c.playbackMediaId===m.id)});}catch{media.delete(m.id);loaded.push({...m,missing:true,kind:'video'});}}project.media=settlePingpong(project,loaded).media;projectPath=null;return project;}catch{return null;}});
 const operatorLoad=main.loadURL('player://app/index.html');
 await engineHost.loadURL('player://engine/render-host.html');
 await operatorLoad;
});
app.on('window-all-closed',()=>app.quit());




