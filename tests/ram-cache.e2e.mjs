// v0.13.4 RAM cache in the real app: a cue's files are in memory before READY,
// are served from memory (the file is deleted from disk and still plays),
// are released once the cue is neither READY nor ON AIR, and "전체 미리 올리기"
// pins every cue's files. Fixtures are generated with FFmpeg and are silent.
import {_electron as electron} from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
const root=process.cwd();
const out=path.resolve(process.env.TEST_OUT||path.join(os.tmpdir(),'raon-ram-test'));await fs.mkdir(out,{recursive:true});
const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg';
const make=(name,args)=>{const file=path.join(out,name);execFileSync(ffmpeg,['-y','-v','error',...args,file]);return file;};
const red=make('ram-red.mp4',['-f','lavfi','-i','color=c=red:s=320x180:r=30:d=6','-c:v','libx264','-pix_fmt','yuv420p']);
const blue=make('ram-blue.mp4',['-f','lavfi','-i','color=c=blue:s=320x180:r=30:d=6','-c:v','libx264','-pix_fmt','yuv420p']);
const bgm=make('ram-bgm.wav',['-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','8']);
const profile=`--user-data-dir=${path.join(out,'profile')}`;
const app=await electron.launch({...process.env.HARD_EXE?{executablePath:path.resolve(process.env.HARD_EXE),args:[profile]}:{args:[root,profile]},env:{...process.env,PLAYER_TEST:'1'},timeout:30000});
const checks=[],errors=[];const wait=ms=>new Promise(r=>setTimeout(r,ms));
try{
 await app.firstWindow();let page,host;
 for(let i=0;i<100&&!(page&&host);i++){page=app.windows().find(p=>p.url().startsWith('player://app/'));host=app.windows().find(p=>p.url().endsWith('/render-host.html'));if(!(page&&host))await wait(100);}
 for(const p of [page,host]){p.on('pageerror',e=>errors.push(e.message));p.on('console',m=>{if(m.type()==='error')errors.push(m.text());});}
 await page.waitForFunction(()=>!!window.playerDiagnostics,{timeout:20000});
 const status=()=>page.evaluate(()=>window.native.ramStatus());
 const imported=await page.evaluate(paths=>window.native.importPaths(paths),[red,blue,bgm]);
 assert.equal(imported.filter(m=>m.error).length,0,JSON.stringify(imported));
 const [mRed,mBlue,mBgm]=imported;
 await page.evaluate(items=>window.playerDiagnostics.addMedia(items),imported);
 const cue=(id,media,extra={})=>({id,name:id,mediaId:media.id,playbackMediaId:null,layer:0,in:0,out:media.duration,mode:'once',auto:false,tracks:[],saturation:100,brightness:100,blackBefore:0,...extra});
 const project=await page.evaluate(cues=>{const s=window.playerDiagnostics.getState();s.cues=cues;return s;},[
  cue('a',mRed,{tracks:[{id:'bgm',mediaId:mBgm.id,kind:'bgm',volume:.5,loop:false,offset:0,start:'cue',delay:0,channels:[]}]}),
  cue('b',mBlue)]);
 const ready=()=>page.waitForFunction(()=>document.getElementById('readyState').textContent==='READY',null,{timeout:60000});
 await page.evaluate(s=>window.playerDiagnostics.loadProject(s),project);await ready();
 let s=await status();
 assert.equal(s.loading,0);assert.equal(s.inUse,2,JSON.stringify(s));
 const expected=(await fs.stat(red)).size+(await fs.stat(bgm)).size;assert.ok(s.bytes>=expected,JSON.stringify(s));
 checks.push(`READY cue a: video + BGM in RAM before READY (${s.files} files, ${(s.bytes/1024).toFixed(0)} KB, budget ${(s.budget/1024**3).toFixed(1)} GB)`);
 // The file is gone from disk: it must still be served (from memory) and play.
 const size=(await fs.stat(red)).size;await fs.rm(red);
 const fetched=await page.evaluate(async url=>{const r=await fetch(url);const ranged=await fetch(url,{headers:{range:'bytes=100-199'}});return {status:r.status,len:(await r.arrayBuffer()).byteLength,rstatus:ranged.status,rlen:(await ranged.arrayBuffer()).byteLength,range:ranged.headers.get('content-range')};},mRed.url);
 assert.deepEqual(fetched,{status:200,len:size,rstatus:206,rlen:100,range:`bytes 100-199/${size}`});
 await page.evaluate(()=>window.playerDiagnostics.go());await ready();await wait(1500);
 const live=await host.evaluate(()=>{const d=window.playbackEngine.active[0];return {cue:d.cue.id,time:d.time};});
 assert.equal(live.cue,'a');assert.ok(live.time>0.8,'cue a did not play from RAM: '+JSON.stringify(live));
 const px=await page.evaluate(()=>window.playerDiagnostics.readPixel(160,90));
 checks.push(`deleted source file still served from RAM (200 full ${size} B, 206 range) and plays (t=${live.time.toFixed(2)}s, pixel ${JSON.stringify(px)})`);
 s=await status();assert.equal(s.inUse,3,'a on air + b READY: '+JSON.stringify(s));
 // GO b on the same layer: a is neither READY nor ON AIR any more → released (stays cached, LRU).
 await page.evaluate(()=>window.playerDiagnostics.go());await wait(500);
 s=await status();assert.equal(s.inUse,1,'after GO b only b held: '+JSON.stringify(s));assert.ok(s.files>=3);
 checks.push(`after GO b: in use ${s.inUse} (b), released files stay cached (${s.files} files)`);
 // Pin all cue files, then unpin.
 await page.click('#ramPinAll');
 await page.waitForFunction(()=>document.getElementById('ramPinAll').textContent.includes('해제'),null,{timeout:20000});
 await page.waitForFunction(async()=>(await window.native.ramStatus()).pinned===3,null,{timeout:20000});
 checks.push('전체 미리 올리기: 3 files pinned (video a, BGM, video b)');
 await page.click('#ramPinAll');
 await page.waitForFunction(async()=>(await window.native.ramStatus()).pinned===0,null,{timeout:20000});
 const label=await page.textContent('#ramPinAll');assert.equal(label,'전체 미리 올리기');
 checks.push('미리 올리기 해제: 0 pinned');
 const panel=await page.textContent('#ramText');assert.match(panel,/GB/);
 checks.push(`panel: "${panel}"`);
 assert.deepEqual(errors.filter(e=>!/Autoplay|favicon/i.test(e)),[]);
 console.log(checks.map(c=>'✓ '+c).join('\n'));console.log(`\n${checks.length} checks passed`);
}finally{await app.close().catch(()=>{});}
