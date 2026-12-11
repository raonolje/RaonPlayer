// v0.15.3 cue fades in the real app (hidden, PLAYER_TEST, silent fixtures):
// fade in at GO, fade out to black at the end of a once cue (BGM stops),
// 페이드 아웃 key on a loop (picture stops, "페이드 아웃 후에도 계속" BGM goes on in the
// blackout), next scene carries that BGM and fades the picture in; HOLD/RESUME
// keeps the faded cue stopped; cue volume applies live.
import {_electron as electron} from 'playwright';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import {execFileSync} from 'node:child_process';
const out=path.resolve(process.env.TEST_OUT||path.join(os.tmpdir(),'raon-fade-test'));await fs.mkdir(out,{recursive:true});
const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',make=(name,args)=>{const file=path.join(out,name);execFileSync(ffmpeg,['-y','-v','error',...args,file]);return file;};
const clip=c=>make(`fade-${c}.mp4`,['-f','lavfi','-i',`color=c=${c}:s=320x180:r=30:d=30`,'-c:v','libx264','-pix_fmt','yuv420p']);
const files=[clip('red'),clip('blue'),clip('lime'),make('fade-bgm.wav',['-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','60'])];
const app=await electron.launch({args:[process.cwd(),`--user-data-dir=${path.join(out,'profile')}`],env:{...process.env,PLAYER_TEST:'1'},timeout:30000});
const checks=[],errors=[],wait=ms=>new Promise(r=>setTimeout(r,ms));const ok=(name,cond,detail='')=>{checks.push(name+(detail?' · '+detail:''));assert.ok(cond,name+' '+detail);};
try{
 let page,host;for(let i=0;i<100&&!(page&&host);i++){page=app.windows().find(p=>p.url().startsWith('player://app/'));host=app.windows().find(p=>p.url().endsWith('/render-host.html'));if(!(page&&host))await wait(100);}
 page.on('pageerror',e=>errors.push(e.message));host.on('pageerror',e=>errors.push('host: '+e.message));await page.waitForFunction(()=>!!window.playerDiagnostics,{timeout:20000});
 const media=await page.evaluate(p=>window.native.importPaths(p),files);assert.equal(media.filter(m=>m.error).length,0,JSON.stringify(media));
 await page.evaluate(async media=>{const [r,b,g,a]=media;window.playerDiagnostics.setShowMode?.(false);const demo=await window.native.demo();
  const bgm=(id,extra)=>({id,mediaId:a.id,kind:'bgm',volume:1,loop:false,offset:0,start:'cue',delay:0,channels:[],...extra});
  const cue=(id,m,extra)=>({...demo.cues[0],id,name:id,mediaId:m.id,playbackMediaId:null,layer:0,in:0,out:30,mode:'once',auto:false,note:'',blackBefore:0,tracks:[],...extra});
  await window.playerDiagnostics.loadProject({...demo,name:'페이드',media,cues:[
   cue('c1',r,{out:9,fadeIn:3,fadeOut:3,tracks:[bgm('b1')]}),
   cue('c2',b,{out:4,mode:'loop',fadeOut:3,tracks:[bgm('b2',{keepOnFade:true})]}),
   cue('c3',g,{fadeIn:3,tracks:[bgm('b3',{carry:true})]})],layers:demo.layers.map(x=>({...x,mute:true})),outputs:[]});},media);
 const go=async()=>{await page.waitForFunction(()=>document.getElementById('readyState').textContent==='READY',null,{timeout:30000});return page.evaluate(()=>window.playerDiagnostics.go().then(()=>'ok',e=>'error: '+e.message));};
 const at=(x,cue)=>host.waitForFunction(([x,cue])=>{const d=window.playbackEngine.active[0];return d&&d.cue.id===cue&&d.playClock>=x;},[x,cue],{timeout:30000,polling:30});
 const px=()=>page.evaluate(()=>window.playerDiagnostics.readPixel(160,90));
 const st=()=>host.evaluate(()=>{const d=window.playbackEngine.active[0],t=[...d.tracks.values()][0];return {cue:d.cue.id,fadedOut:!!d.fadedOut,playing:d.playing,bgm:!!t.el&&!t.el.paused,same:t.el===window.__el,gain:Math.round(t.gain.gain.value*100)/100};});
 // 1. Fade in, then fade out at the end of a once cue.
 const g1=go();await at(.3,'c1');let p=await px(),s=await st();ok('c1 fades in',p[0]>15&&p[0]<210&&s.gain<.8,`R ${p[0]} · BGM gain ${s.gain}`);
 await at(3.6,'c1');p=await px();s=await st();ok('c1 full after 1 s',p[0]>230&&s.gain>.95,`R ${p[0]} · ${s.gain}`);
 await at(6.8,'c1');p=await px();ok('c1 fading out before the end',p[0]>15&&p[0]<210,`R ${p[0]}`);
 assert.equal(await g1,'ok');await at(8.99,'c1').catch(()=>{});await wait(800);p=await px();s=await st();ok('c1 black at end, BGM stopped',p[0]<10&&s.fadedOut&&!s.bgm,`R ${p[0]} · ${JSON.stringify(s)}`);
 // 2. Loop cue, 페이드 아웃 by the F key: picture stops black, keepOnFade BGM goes on.
 assert.equal(await go(),'ok');await at(.3,'c2');p=await px();ok('c2 loop on air',p[2]>230,JSON.stringify(p));
 await page.evaluate(()=>document.activeElement?.blur());await page.keyboard.press('f');await wait(1200);p=await px();ok('F: loop fading',p[2]>15&&p[2]<230,`B ${p[2]}`);
 await wait(2600);p=await px();s=await st();ok('loop black and stopped, BGM goes on',p[2]<10&&s.fadedOut&&!s.playing&&s.bgm&&s.gain>.95,`B ${p[2]} · ${JSON.stringify(s)}`);
 await host.evaluate(()=>{window.__el=[...window.playbackEngine.active[0].tracks.values()][0].el;});
 await page.evaluate(()=>window.playerDiagnostics.getEngine().hold());await wait(300);s=await st();ok('HOLD pauses the blackout BGM',!s.bgm);
 await page.evaluate(()=>window.playerDiagnostics.getEngine().resume());await wait(400);p=await px();s=await st();ok('RESUME: BGM again, picture stays black',s.bgm&&!s.playing&&p[2]<10,JSON.stringify(s));
 // 3. Next scene carries the BGM (no dip) and fades its picture in.
 const g3=go();await at(.3,'c3');p=await px();s=await st();ok('c3 carries BGM without fade, picture fades in',s.cue==='c3'&&s.same&&s.bgm&&s.gain>.9&&p[1]>15&&p[1]<210,`G ${p[1]} · ${JSON.stringify(s)}`);
 await at(3.6,'c3');p=await px();ok('c3 full',p[1]>230,`G ${p[1]}`);
 assert.equal(await g3,'ok');
 // 4. Cue volume: typed value reaches the on-air deck.
 await page.evaluate(()=>window.playerDiagnostics.select('c3'));await page.fill('#volumeNum','50');await page.press('#volumeNum','Enter');await wait(400);
 const vol=await host.evaluate(()=>window.playbackEngine.active[0].cue.volume);ok('cue volume live',vol===50,String(vol));
 const ui=await page.evaluate(()=>({btn:!!document.getElementById('fadeOutBtn'),row:[...document.querySelectorAll('#cueList tr')].map(r=>r.children[5]?.textContent)}));ok('cue list shows fades',ui.btn&&ui.row.some(t=>t.includes('◑3s'))&&ui.row.some(t=>t.includes('◐3s'))&&ui.row.some(t=>t.includes('🔊50%')),JSON.stringify(ui.row));
 const saved=await page.evaluate(()=>window.playerDiagnostics.getState().cues.map(c=>[c.fadeIn,c.fadeOut,c.volume,!!c.tracks[0].keepOnFade]));ok('saved',JSON.stringify(saved)==='[[3,3,100,false],[0,3,100,true],[3,0,50,false]]',JSON.stringify(saved));
 assert.deepEqual(errors,[]);console.log(checks.map(c=>'✔ '+c).join('\n'));console.log(`fade e2e: OK (${checks.length})`);
}catch(e){console.log(checks.map(c=>'✔ '+c).join('\n'));console.log('errors',errors);throw e;}finally{await app.close();}
