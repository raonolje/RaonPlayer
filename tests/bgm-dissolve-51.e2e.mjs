// v0.13 features in the real app: 5.1 loop audio, audio tracks (offset,
// manual trigger, 5.1 channel routing), black dissolve, auto canvas, colour
// adjustment, streaming full loop, chunked pingpong file, media removal.
// Fixtures are generated with FFmpeg and are silent or near-silent.
import {_electron as electron} from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
const root=process.cwd();
const out=path.resolve(process.env.TEST_OUT||path.join(os.tmpdir(),'raon-v013-test'));await fs.mkdir(out,{recursive:true});
const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg';
const make=(name,args)=>{const file=path.join(out,name);execFileSync(ffmpeg,['-y','-v','error',...args,file]);return file;};
const surround=make('red-51.mp4',['-f','lavfi','-i','color=c=red:s=320x180:r=30:d=4','-f','lavfi','-i','aevalsrc=0.002*sin(2*PI*220*t)|0.002*sin(2*PI*330*t)|0.002*sin(2*PI*440*t)|0.002*sin(2*PI*60*t)|0.002*sin(2*PI*550*t)|0.002*sin(2*PI*660*t):c=5.1:s=48000:d=4','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-ac','6','-shortest']);
const blue=make('blue-cut.mp4',['-f','lavfi','-i','color=c=blue:s=320x180:r=30:d=3','-c:v','libx264','-pix_fmt','yuv420p']);
const bgm=make('bgm-silent.wav',['-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','12']);
const sfx=make('sfx-silent.wav',['-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','4']);
// Too large for the decoded-memory loop (3840×2160×4×60 ≈ 2 GB) → streaming loop.
const big=make('green-4k.mp4',['-f','lavfi','-i','color=c=green:s=3840x2160:r=30:d=2','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p']);
// Brightness rises every frame, so the pingpong file's frame order can be checked.
const ramp=make('ramp-4k.mp4',['-f','lavfi','-i','color=c=white:s=3840x2160:r=30:d=3,fade=t=in:st=0:d=3','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p']);
// H.265 + 5.1 source for 호환 변환 일괄.
// Loud 6-channel noise (converted only, never played): AAC needs its full bitrate for it.
const hevc=make('hevc-51.mp4',['-f','lavfi','-i','color=c=yellow:s=320x180:r=30:d=2','-f','lavfi','-i','aevalsrc=0.6*(random(0)-0.5)|0.6*(random(1)-0.5)|0.6*(random(2)-0.5)|0.6*(random(3)-0.5)|0.6*(random(4)-0.5)|0.6*(random(5)-0.5):c=5.1:s=48000:d=2','-c:v','libx265','-tag:v','hvc1','-pix_fmt','yuv420p','-c:a','aac','-ac','6','-shortest']);
const profile=`--user-data-dir=${path.join(out,'profile')}`;
// HARD_EXE=<path to RaonLocalPlayer.exe> tests a packaged build instead of the source tree.
const app=await electron.launch({...process.env.HARD_EXE?{executablePath:path.resolve(process.env.HARD_EXE),args:[profile]}:{args:[root,profile]},env:{...process.env,PLAYER_TEST:'1'},timeout:30000});
const checks=[],errors=[];const wait=ms=>new Promise(r=>setTimeout(r,ms));
try{
 await app.firstWindow();let page,host;
 for(let i=0;i<100&&!(page&&host);i++){page=app.windows().find(p=>p.url().startsWith('player://app/'));host=app.windows().find(p=>p.url().endsWith('/render-host.html'));if(!(page&&host))await wait(100);}
 for(const p of [page,host]){p.on('pageerror',e=>errors.push(e.message));p.on('console',m=>{if(m.type()==='error')errors.push(m.text());});}
 await page.waitForFunction(()=>!!window.playerDiagnostics,{timeout:20000});
 const imported=await page.evaluate(paths=>window.native.importPaths(paths),[surround,blue,bgm,sfx,big,ramp]);
 assert.equal(imported.filter(m=>m.error).length,0,JSON.stringify(imported));
 const [mRed,mBlue,mBgm,mSfx,mBig,mRamp]=imported;
 assert.equal(mRed.audioChannels,6);assert.equal(mBgm.kind,'audio');
 checks.push(`ffprobe: video audio ${mRed.audioChannels}ch (${mRed.channelLayout}), audio files registered as kind=audio`);
 await page.evaluate(items=>window.playerDiagnostics.addMedia(items),imported);
 const cue=(id,media,extra={})=>({id,name:id,mediaId:media.id,playbackMediaId:null,layer:0,in:0,out:media.duration,mode:'once',auto:false,tracks:[],saturation:100,brightness:100,blackBefore:0,...extra});
 const project=await page.evaluate(cues=>{const s=window.playerDiagnostics.getState();s.cues=cues;return s;},[
  cue('loop',mRed,{out:2,mode:'loop',tracks:[
   {id:'bgm',mediaId:mBgm.id,kind:'bgm',volume:.5,loop:false,offset:3,start:'cue',delay:0,channels:[]},
   {id:'door',mediaId:mSfx.id,kind:'sfx',volume:1,loop:false,offset:0,start:'manual',delay:0,channels:[4,5]}]}),
  cue('next',mBlue,{blackBefore:1}),
  cue('gray',mRed,{saturation:0,brightness:200}),
  cue('stream',mBig,{mode:'full'}),
  cue('pp',mRamp,{mode:'pingpong',out:3})]);
 const ready=()=>page.waitForFunction(()=>document.getElementById('readyState').textContent==='READY',null,{timeout:120000});
 await page.evaluate(s=>window.playerDiagnostics.loadProject(s),project);await ready();
 const prep=await host.evaluate(()=>{const d=window.playbackEngine.prepared;return {channels:d.cache?.audio?.numberOfChannels,tracks:[...d.tracks.keys()],routed:!!d.tracks.get('door')?.router};});
 assert.equal(prep.channels,6);assert.deepEqual(prep.tracks,['bgm','door']);assert.ok(prep.routed);
 const audio=await host.evaluate(()=>{const c=window.playbackEngine.prepared.fader.context.destination;return {max:c.maxChannelCount,count:c.channelCount,mode:c.channelCountMode};});
 assert.equal(audio.count,Math.min(6,audio.max));assert.equal(audio.mode,'explicit');
 checks.push(`loop PCM cache 6 channels; 2 audio tracks loaded, SFX routed to SL+SR; destination ${audio.count}/${audio.max}ch${audio.max>=6?'':' (this PC is not set to 5.1)'}`);
 // GO loop: BGM starts at its file offset (3 s) and keeps flowing across loop wraps.
 await page.evaluate(()=>window.playerDiagnostics.go());await ready();await wait(3200);
 const live=await host.evaluate(()=>{const d=window.playbackEngine.active[0],b=d.tracks.get('bgm').el,s=d.tracks.get('door').el;window.__trackEls=[b,s];return {cycle:d.cycle,bgmTime:b.currentTime,bgmPlaying:!b.paused,sfxPlaying:!s.paused};});
 assert.ok(live.cycle>=1,'loop did not wrap: '+JSON.stringify(live));assert.ok(live.bgmPlaying);assert.ok(live.bgmTime>5.9,'BGM offset/continuity: '+JSON.stringify(live));assert.ok(!live.sfxPlaying,'manual SFX started by itself');
 checks.push(`picture looped ${live.cycle}x; BGM started at offset 3 s and kept flowing (${live.bgmTime.toFixed(2)} s); manual SFX waited`);
 // 5.1 meter: the loop clip has a different quiet tone on each of its 6 channels.
 const levels=await page.evaluate(()=>window.playerDiagnostics.getEngine().audio?.levels);
 assert.equal(levels?.length,6);assert.ok(levels.every(l=>l.rms>-75&&l.rms<-40),'meter levels '+JSON.stringify(levels));
 checks.push(`5.1 meter shows all 6 channels: ${levels.map(l=>l.rms).join(' / ')} dBFS`);
 // Manual trigger (what the ▶ button / number key sends).
 const uid=await page.evaluate(()=>window.playerDiagnostics.getEngine().active[0].uid);
 await page.evaluate(u=>window.playerDiagnostics.getEngine().track(u,'door','play'),uid);await wait(400);
 const sfxOn=await host.evaluate(()=>!window.__trackEls[1].paused&&window.__trackEls[1].currentTime>0.1);assert.ok(sfxOn);
 await page.keyboard.press('Shift+Digit2');await wait(300);
 assert.ok(await host.evaluate(()=>window.__trackEls[1].paused),'Shift+2 did not stop SFX');
 checks.push('manual SFX: ▶ trigger played it, Shift+2 stopped it');
 // HOLD pauses tracks, RESUME continues.
 await page.locator('#hold').click();await wait(400);
 const held=await host.evaluate(()=>({paused:window.__trackEls[0].paused,t:window.__trackEls[0].currentTime}));assert.ok(held.paused);
 await page.locator('#resume').click();await wait(400);
 const resumed=await host.evaluate(()=>({paused:window.__trackEls[0].paused,t:window.__trackEls[0].currentTime}));assert.ok(!resumed.paused&&resumed.t>=held.t);
 checks.push(`HOLD paused BGM at ${held.t.toFixed(2)} s; RESUME continued`);
 // Independent PGM output window must show the picture.
 const {id:outId}=await page.evaluate(()=>window.playerDiagnostics.openOutput('pgm'));
 const outPixel=await (async()=>{for(let i=0;i<40;i++){const px=await app.evaluate(async({BrowserWindow},id)=>{const w=BrowserWindow.getAllWindows().find(w=>{try{return new URL(w.webContents.getURL()).searchParams.get('id')===id;}catch{return false;}});if(!w)return null;if(!w.isVisible())w.showInactive();const img=await w.webContents.capturePage(),s=img.getSize(),b=img.toBitmap(),o=((s.height>>1)*s.width+(s.width>>1))*4;return [b[o+2],b[o+1],b[o]];},outId);if(px&&px[0]>200)return px;await wait(250);}return null;})();
 assert.ok(outPixel&&outPixel[0]>200&&outPixel[2]<60,'PGM output window is not showing the picture: '+JSON.stringify(outPixel));
 await page.evaluate(id=>window.playerDiagnostics.getEngine().command('closeOutput',{id}),outId);
 checks.push(`independent PGM output window shows the live picture (center RGB ${outPixel.join(',')})`);
 const canvas=await host.evaluate(()=>window.playbackEngine.canvas);assert.deepEqual(canvas,{width:320,height:180});
 checks.push(`auto canvas follows the on-air video: ${canvas.width}x${canvas.height}`);
 const center=async()=>{const c=await host.evaluate(()=>window.playbackEngine.canvas);return page.evaluate(([x,y])=>window.playerDiagnostics.readPixel(x,y),[c.width>>1,c.height>>1]);};
 // Black dissolve (1 s) before the next cue.
 const before=await center();assert.ok(before[0]>200&&before[2]<40,'PGM not red: '+before);
 const samples=await page.evaluate(async([x,y])=>{const t0=performance.now(),list=[];const going=window.playerDiagnostics.go();
  while(performance.now()-t0<1800){const p=await window.playerDiagnostics.readPixel(x,y);list.push([Math.round(performance.now()-t0),p[0],p[1],p[2]]);await new Promise(r=>setTimeout(r,25));}
  await going;return list;},[160,90]);
 const mid=samples.filter(s=>s[1]>40&&s[1]<200),black=samples.filter(s=>s[1]<12&&s[3]<12),firstBlue=samples.find(s=>s[3]>200);
 assert.ok(mid.length>=5,'no gradual fade: '+JSON.stringify(samples));assert.ok(black.length>=1,'never reached black');assert.ok(firstBlue&&firstBlue[0]>=900,'next cue started before dissolve finished');
 checks.push(`black dissolve 1.0 s: ${mid.length} mid-fade samples, black at ${black[0][0]} ms, next cue at ${firstBlue[0]} ms`);
 await wait(300);
 const after=await host.evaluate(()=>({paused:window.__trackEls.map(e=>e.paused),src:window.__trackEls.map(e=>e.getAttribute('src')),active:window.playbackEngine.active[0].cue.id}));
 assert.deepEqual(after.paused,[true,true]);assert.deepEqual(after.src,[null,null]);assert.equal(after.active,'next');
 checks.push('audio tracks stopped and released when the next video started');
 // Colour: red at saturation 0 % and brightness 200 % → neutral grey ≈ 2 × 0.2126 × 255.
 await ready();await page.evaluate(()=>window.playerDiagnostics.go());await ready();await wait(300);
 const gray=await center();assert.ok(Math.abs(gray[0]-gray[1])<8&&Math.abs(gray[1]-gray[2])<8&&gray[0]>85&&gray[0]<135,'colour adjust: '+gray);
 checks.push(`saturation 0 % + brightness 200 %: red became grey (${gray.slice(0,3).join(',')})`);
 // Timeline jump and 2× speed on the on-air once cue (4 s clip).
 const gUid=await page.evaluate(()=>window.playerDiagnostics.getEngine().active[0].uid);
 await page.evaluate(u=>window.playerDiagnostics.getEngine().command('seek',{uid:u,time:.5}),gUid);await wait(200);
 const afterSeek=await host.evaluate(()=>window.playbackEngine.active[0].time);assert.ok(afterSeek>=.45&&afterSeek<1,'seek '+afterSeek);
 await page.evaluate(u=>window.playerDiagnostics.getEngine().command('rate',{uid:u,rate:2}),gUid);
 const r0=await host.evaluate(()=>window.playbackEngine.active[0].time);await wait(1000);const r1=await host.evaluate(()=>window.playbackEngine.active[0].time);
 assert.ok(r1-r0>1.6&&r1-r0<2.4,'2x speed advanced '+(r1-r0));
 await page.evaluate(u=>window.playerDiagnostics.getEngine().command('rate',{uid:u,rate:1}),gUid);
 checks.push(`timeline jump to 0.5 s (→ ${afterSeek.toFixed(2)} s) and 2× speed (${(r1-r0).toFixed(2)} s in 1 s)`);
 // Streaming full loop (4K, beyond the decoded-memory budget).
 const streamDeck=await host.evaluate(()=>({stream:!!window.playbackEngine.prepared?.stream,cache:!!window.playbackEngine.prepared?.cache}));
 assert.deepEqual(streamDeck,{stream:true,cache:false});
 await page.evaluate(()=>window.playerDiagnostics.go());await wait(5000);
 const st=await host.evaluate(()=>{const d=window.playbackEngine.active[0];return {swaps:d.swaps,canvas:window.playbackEngine.canvas,time:d.time};});
 const green=await center();
 assert.ok(st.swaps>=2,'streaming loop did not wrap: '+JSON.stringify(st));assert.ok(green[1]>90&&green[0]<40,'stream picture: '+green);
 checks.push(`4K full-clip loop streamed from file: ${st.swaps} wraps in 5 s, canvas ${st.canvas.width}x${st.canvas.height}`);
 // Chunked pingpong file (4K → 3 reverse chunks), frame order verified.
 await page.locator('#black').click();
 // 핑퐁 일괄 생성 button builds every pingpong cue that has no file yet.
 assert.equal(await page.locator('#pingpongAll').textContent(),'핑퐁 일괄 생성 (1)');
 await page.locator('#pingpongAll').click();
 await page.waitForFunction(()=>window.playerDiagnostics.getState().cues.find(c=>c.id==='pp').playbackMediaId&&!document.getElementById('job').open,null,{timeout:300000});
 const pp=await page.evaluate(()=>{const s=window.playerDiagnostics.getState();return s.media.find(m=>m.id===s.cues.find(c=>c.id==='pp').playbackMediaId);});
 assert.ok(await page.locator('#pingpongAll').isDisabled(),'batch button should be idle when nothing is pending');
 // Per-frame brightness of source and result: result must be source frames
 // 0…89 followed by 88…1 (no repeated endpoints, no duplicates at chunk joins).
 const luma=file=>[...execFileSync(ffmpeg,['-v','error','-i',file,'-vf','scale=1:1:flags=area,format=gray','-f','rawvideo','-'],{maxBuffer:1<<20})];
 const src=luma(ramp),seq=luma(pp.path),expected=[...src,...src.slice(1,-1).reverse()];
 assert.equal(src.length,90);assert.equal(seq.length,expected.length,`pingpong frames ${seq.length} ≠ ${expected.length}`);
 const bad=seq.findIndex((v,i)=>Math.abs(v-expected[i])>2);assert.equal(bad,-1,`frame order differs at ${bad}: ${seq.slice(bad-2,bad+3)} vs ${expected.slice(bad-2,bad+3)}`);
 checks.push(`pingpong 4K 3 s: 178 frames = source 0…89 then 88…1 (3 reverse chunks joined without re-encoding), every frame in order`);
 // Save keeps tracks and colour.
 const saved=path.join(out,'왕복.lmp');await app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});},saved);
 await page.locator('#saveProject').click();await page.waitForFunction(()=>document.getElementById('dirtyStatus').textContent==='저장 완료');
 const savedCues=JSON.parse(await fs.readFile(saved,'utf8')).cues;
 assert.equal(savedCues[0].tracks.length,2);assert.deepEqual(savedCues[0].tracks[1].channels,[4,5]);assert.equal(savedCues[0].tracks[0].offset,3);assert.equal(savedCues[2].saturation,0);assert.equal(savedCues[3].mode,'full');
 checks.push('project save keeps audio tracks (offset, channels), colour and full-loop mode');
 // The pingpong file is kept next to the project and referenced relatively.
 const savedProject=JSON.parse(await fs.readFile(saved,'utf8')),ppCue=savedProject.cues.find(c=>c.id==='pp'),ppMedia=savedProject.media.find(m=>m.id===ppCue.playbackMediaId);
 assert.ok(ppMedia.path.startsWith('왕복 핑퐁 파일'),'pingpong path: '+ppMedia.path);
 const kept=path.join(out,ppMedia.path);assert.equal((await fs.stat(kept)).size,(await fs.stat(pp.path)).size);
 // Reopen: READY straight away (no regeneration).
 await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});},saved);
 await page.locator('#openProject').click();await page.waitForFunction(()=>document.querySelectorAll('#cueList tr').length===5);
 await page.evaluate(()=>window.playerDiagnostics.select('pp'));await ready();
 checks.push(`pingpong file kept beside the project ("${path.dirname(ppMedia.path)}"); reopened project is READY without regenerating`);
 // Another PC without the file: the cue goes back to "needs file" and the batch button offers it.
 await fs.rm(kept);await fs.rm(pp.path,{force:true});
 await page.locator('#openProject').click();await page.waitForFunction(()=>document.querySelectorAll('#cueList tr').length===5);
 const reopened=await page.evaluate(()=>({pp:window.playerDiagnostics.getState().cues.find(c=>c.id==='pp').playbackMediaId,button:document.getElementById('pingpongAll').textContent,status:document.getElementById('statusMessage').textContent}));
 assert.equal(reopened.pp,null);assert.equal(reopened.button,'핑퐁 일괄 생성 (1)');assert.ok(reopened.status.includes('핑퐁 파일 1개'),reopened.status);
 checks.push('missing pingpong file on reopen: cue returns to "needs file", batch button shows (1)');
 // Remove a media file from the library (confirm dialog accepted).
 await page.evaluate(()=>{window.confirm=()=>true;});
 await page.locator('.media-item').filter({hasText:'sfx-silent.wav'}).getByRole('button',{name:'빼기'}).click();
 const afterRemove=await page.evaluate(()=>{const s=window.playerDiagnostics.getState();return {media:s.media.map(m=>m.name),tracks:s.cues[0].tracks.map(t=>t.id)};});
 assert.ok(!afterRemove.media.includes('sfx-silent.wav'));assert.deepEqual(afterRemove.tracks,['bgm']);
 await page.locator('.media-item').filter({hasText:'blue-cut.mp4'}).getByRole('button',{name:'빼기'}).click();
 const cuesLeft=await page.evaluate(()=>window.playerDiagnostics.getState().cues.map(c=>c.id));assert.ok(!cuesLeft.includes('next'));
 checks.push('media removal: audio file dropped from tracks, video file removed with its cue');
 // 호환 변환 일괄: H.265 + 5.1 → H.264 + AAC 5.1 640k, and its cue switches to the copy.
 const [mHevc]=await page.evaluate(p=>window.native.importPaths(p),[hevc]);await page.evaluate(i=>window.playerDiagnostics.addMedia(i),[mHevc]);
 await page.locator('.media-item').filter({hasText:'hevc-51.mp4'}).getByRole('button',{name:'＋ 큐 추가',exact:true}).click();
 assert.equal(await page.locator('#transcodeAll').textContent(),'호환 변환 일괄 (1)');
 await page.locator('#transcodeAll').click();
 await page.waitForFunction(id=>{const s=window.playerDiagnostics.getState();return !document.getElementById('job').open&&s.cues.some(c=>c.mediaId!==id&&c.name==='hevc-51.mp4');},mHevc.id,{timeout:120000});
 const conv=await page.evaluate(()=>{const s=window.playerDiagnostics.getState(),c=s.cues.find(c=>c.name==='hevc-51.mp4');return s.media.find(m=>m.id===c.mediaId);});
 const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_type,codec_name,channels,bit_rate','-of','json',conv.path],{encoding:'utf8'})).streams;
 const v=probe.find(s=>s.codec_type==='video'),a=probe.find(s=>s.codec_type==='audio');
 assert.equal(v.codec_name,'h264');assert.equal(a.channels,6);assert.ok(Number(a.bit_rate)>450000,'audio bitrate '+a.bit_rate);
 assert.ok(await page.locator('#transcodeAll').isDisabled());
 checks.push(`호환 변환 일괄: H.265 5.1 → ${v.codec_name} + AAC ${a.channels}ch ${Math.round(a.bit_rate/1000)}kbps, cue switched to the compatible copy`);
 await page.screenshot({path:path.join(out,'player-v013.png')});
 const real=errors.filter(x=>!/Electron Security Warning|Autofill/.test(x));assert.equal(real.length,0,real.join('\n'));
 console.log(JSON.stringify({checks,out},null,2));
}finally{await app.close();}
