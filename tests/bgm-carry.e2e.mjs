// v0.15.2 "앞 큐에서 이어서" in the real app (hidden, PLAYER_TEST, silent fixtures):
// one BGM keeps running while the picture changes (cut and black dissolve),
// a cancelled dissolve gives it back, a track without the option restarts.
import {_electron as electron} from 'playwright';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import {execFileSync} from 'node:child_process';
const out=path.resolve(process.env.TEST_OUT||path.join(os.tmpdir(),'raon-carry-test'));await fs.mkdir(out,{recursive:true});
const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',make=(name,args)=>{const file=path.join(out,name);execFileSync(ffmpeg,['-y','-v','error',...args,file]);return file;};
const clip=c=>make(`carry-${c}.mp4`,['-f','lavfi','-i',`color=c=${c}:s=320x180:r=30:d=30`,'-c:v','libx264','-pix_fmt','yuv420p']);
const files=[clip('red'),clip('blue'),clip('green'),clip('white'),make('carry-bgm.wav',['-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','60'])];
const app=await electron.launch({args:[process.cwd(),`--user-data-dir=${path.join(out,'profile')}`],env:{...process.env,PLAYER_TEST:'1'},timeout:30000});
const checks=[],errors=[],wait=ms=>new Promise(r=>setTimeout(r,ms));const ok=(name,cond,detail='')=>{checks.push(name+(detail?' · '+detail:''));assert.ok(cond,name+' '+detail);};
try{
 let page,host;for(let i=0;i<100&&!(page&&host);i++){page=app.windows().find(p=>p.url().startsWith('player://app/'));host=app.windows().find(p=>p.url().endsWith('/render-host.html'));if(!(page&&host))await wait(100);}
 page.on('pageerror',e=>errors.push(e.message));host.on('pageerror',e=>errors.push('host: '+e.message));await page.waitForFunction(()=>!!window.playerDiagnostics,{timeout:20000});
 const media=await page.evaluate(p=>window.native.importPaths(p),files);assert.equal(media.filter(m=>m.error).length,0,JSON.stringify(media));
 await page.evaluate(async media=>{const [r,b,g,w,a]=media;window.playerDiagnostics.setShowMode?.(false);const demo=await window.native.demo();
  const bgm=(id,carry)=>({id,mediaId:a.id,kind:'bgm',volume:1,loop:false,offset:0,start:'cue',delay:0,channels:[],carry});
  const cue=(id,m,extra)=>({...demo.cues[0],id,name:id,mediaId:m.id,playbackMediaId:null,layer:0,in:0,out:30,mode:'once',auto:false,note:'',blackBefore:0,tracks:[],...extra});
  await window.playerDiagnostics.loadProject({...demo,name:'BGM 이어서',media,cues:[cue('c1',r,{tracks:[bgm('b1',false)]}),cue('c2',b,{tracks:[bgm('b2',true)]}),cue('c3',g,{blackBefore:1,tracks:[bgm('b3',true)]}),cue('c4',w,{blackBefore:3,tracks:[bgm('b4',true)]}),cue('c5',r,{tracks:[bgm('b5',false)]})],
   layers:demo.layers.map(x=>({...x,mute:true})),outputs:[]});},media);
 const go=async name=>{await page.waitForFunction(()=>document.getElementById('readyState').textContent==='READY',null,{timeout:20000});const p=page.evaluate(()=>window.playerDiagnostics.go().then(()=>'ok',e=>'error: '+e.message));return p;};
 const bgm=()=>host.evaluate(()=>{const d=window.playbackEngine.active[0],t=[...d.tracks.values()][0];return {cue:d.cue.id,id:t.spec.id,same:t.el===window.__bgmEl,playing:!!t.el&&!t.el.paused,time:t.el?.currentTime||0,gain:t.gain?.gain.value};});
 const mark=()=>host.evaluate(()=>{window.__bgmEl=[...window.playbackEngine.active[0].tracks.values()][0].el;});
 await go();await wait(1500);let s=await bgm();ok('cue 1 BGM starts',s.cue==='c1'&&s.playing&&s.time>1,JSON.stringify(s));await mark();
 const t1=s.time;await go();await wait(300);s=await bgm();ok('cut to cue 2: same BGM continues',s.cue==='c2'&&s.same&&s.playing&&s.time>t1,`${t1.toFixed(2)} → ${s.time.toFixed(2)}`);
 // Black dissolve (1 s): picture fades, the carried BGM does not stop or restart.
 const t2=s.time;const p3=go();await wait(600);const mid=await host.evaluate(()=>({tr:!!window.playbackEngine.transition,el:window.playbackEngine.prepared&&[...window.playbackEngine.prepared.tracks.values()][0].el===window.__bgmEl,playing:!window.__bgmEl.paused}));
 ok('during dissolve BGM already moved and playing',mid.tr&&mid.el&&mid.playing,JSON.stringify(mid));assert.equal(await p3,'ok');s=await bgm();ok('dissolve to cue 3: same BGM',s.cue==='c3'&&s.same&&s.playing&&s.time>t2,`${t2.toFixed(2)} → ${s.time.toFixed(2)}`);
 // Cancelled dissolve (BLACK pressed is too drastic; HOLD cancels): BGM returns to cue 3.
 const p4=go();await wait(700);await host.evaluate(()=>window.playbackEngine.hold());const r4=await p4;s=await bgm();
 ok('cancelled dissolve returns BGM to cue 3',r4.startsWith('error')&&s.cue==='c3'&&s.same,`${r4.slice(0,40)} · ${JSON.stringify(s)}`);
 await host.evaluate(()=>window.playbackEngine.resume());await wait(400);s=await bgm();ok('resume continues it',s.playing&&s.same,s.time.toFixed(2));
 // Cue 4 again without hold, then cue 5 without the option: restarts from the top.
 await page.evaluate(()=>window.playerDiagnostics.select('c4'));assert.equal(await go(),'ok');s=await bgm();ok('cue 4 carried',s.cue==='c4'&&s.same&&s.playing);
 await go();await wait(300);s=await bgm();ok('cue 5 (option off) restarts BGM',s.cue==='c5'&&!s.same&&s.playing&&s.time<1,s.time.toFixed(2));
 // Jumping straight to a carry cue with nothing on air plays it normally.
 await page.evaluate(()=>window.playerDiagnostics.getEngine().command?.('black')).catch(()=>{});await host.evaluate(()=>window.playbackEngine.black());
 await page.evaluate(()=>window.playerDiagnostics.select('c2'));await go();await wait(500);s=await bgm();ok('jump to cue 2 starts its BGM',s.cue==='c2'&&s.playing&&s.time>.2,s.time.toFixed(2));
 const saved=await page.evaluate(()=>window.playerDiagnostics.getState().cues.map(c=>c.tracks[0].carry));ok('option saved',JSON.stringify(saved)==='[false,true,true,true,false]');
 assert.deepEqual(errors,[]);console.log(checks.map(c=>'✔ '+c).join('\n'));console.log(`bgm carry e2e: OK (${checks.length})`);
}catch(e){console.log(checks.map(c=>'✔ '+c).join('\n'));console.log('errors',errors);throw e;}finally{await app.close();}
