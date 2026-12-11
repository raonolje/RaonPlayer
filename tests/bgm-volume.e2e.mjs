// v0.15.5 audio levels in the real app (hidden, PLAYER_TEST, silent fixtures):
// the cue's BGM volume and the track volume (up to 200 %) reach the on-air BGM
// gain live; the channel faders go up to +36 dB and reach the audio bus.
import {_electron as electron} from 'playwright';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import {execFileSync} from 'node:child_process';
const out=path.resolve(process.env.TEST_OUT||path.join(os.tmpdir(),'raon-bgmvol-test'));await fs.mkdir(out,{recursive:true});
const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',make=(name,args)=>{const file=path.join(out,name);execFileSync(ffmpeg,['-y','-v','error',...args,file]);return file;};
const files=[make('bv-red.mp4',['-f','lavfi','-i','color=c=red:s=320x180:r=30:d=30','-c:v','libx264','-pix_fmt','yuv420p']),make('bv-bgm.wav',['-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','60'])];
const app=await electron.launch({args:[process.cwd(),`--user-data-dir=${path.join(out,'profile')}`],env:{...process.env,PLAYER_TEST:'1'},timeout:30000});
const checks=[],errors=[],wait=ms=>new Promise(r=>setTimeout(r,ms));const ok=(name,cond,detail='')=>{checks.push(name+(detail?' · '+detail:''));assert.ok(cond,name+' '+detail);};
try{
 let page,host;for(let i=0;i<100&&!(page&&host);i++){page=app.windows().find(p=>p.url().startsWith('player://app/'));host=app.windows().find(p=>p.url().endsWith('/render-host.html'));if(!(page&&host))await wait(100);}
 page.on('pageerror',e=>errors.push(e.message));host.on('pageerror',e=>errors.push('host: '+e.message));await page.waitForFunction(()=>!!window.playerDiagnostics,{timeout:20000});
 const media=await page.evaluate(p=>window.native.importPaths(p),files);assert.equal(media.filter(m=>m.error).length,0,JSON.stringify(media));
 await page.evaluate(async media=>{const [v,a]=media;window.playerDiagnostics.setShowMode?.(false);const demo=await window.native.demo();
  const cue=(id,extra)=>({...demo.cues[0],id,name:id,mediaId:v.id,playbackMediaId:null,layer:0,in:0,out:30,mode:'loop',auto:false,note:'',blackBefore:0,tracks:[],...extra});
  await window.playerDiagnostics.loadProject({...demo,name:'BGM 볼륨',media,cues:[cue('c1',{tracks:[{id:'b1',mediaId:a.id,kind:'bgm',volume:1,loop:true,offset:0,start:'cue',delay:0,channels:[]}]}),cue('c2')],layers:demo.layers.map(x=>({...x,mute:true})),outputs:[]});},media);
 await page.waitForFunction(()=>document.getElementById('readyState').textContent==='READY',null,{timeout:30000});await page.evaluate(()=>window.playerDiagnostics.go());
 const gain=()=>host.evaluate(()=>{const d=window.playbackEngine.active[0],t=d&&[...d.tracks.values()][0];return t?.gain?Math.round(t.gain.gain.value*100)/100:null;});
 await host.waitForFunction(()=>{const d=window.playbackEngine.active[0];return d&&d.playClock>.5;},null,{timeout:30000});ok('BGM on air at 100 %',await gain()===1,String(await gain()));
 await page.evaluate(()=>window.playerDiagnostics.select('c1'));
 await page.fill('#trackVolumeNum','50');await page.press('#trackVolumeNum','Enter');await wait(700);ok('cue BGM volume 50 % live',await gain()===.5,String(await gain()));
 await page.click('#editTracks');const tv=page.locator('#trackRows .track-row input[type=number]').first();ok('track volume field goes to 200',await tv.getAttribute('max')==='200');
 await tv.fill('180');await tv.press('Enter');await tv.evaluate(e=>e.blur());await wait(700);ok('track 180 % × cue 50 % = 0.9 live',await gain()===.9,String(await gain()));
 await page.keyboard.press('Escape');
 const saved=await page.evaluate(()=>{const c=window.playerDiagnostics.getState().cues[0];return [c.trackVolume,c.tracks[0].volume];});ok('saved',JSON.stringify(saved)==='[50,1.8]',JSON.stringify(saved));
 ok('cue list shows ♪1 50%',await page.evaluate(()=>document.querySelector('.cue-table').textContent.includes('♪1 50%')));
 // Channel faders: +36 dB.
 await page.fill('.strip:nth-child(2) .strip-db','30');await page.keyboard.press('Enter');await page.fill('.strip:nth-child(8) .strip-db','99');await page.keyboard.press('Enter');
 const f=await page.evaluate(()=>window.playerDiagnostics.faders());ok('typed +30 / clamp +36',f.gains[0]===30&&f.master===36,JSON.stringify(f));
 const e=await page.evaluate(async()=>{await new Promise(r=>setTimeout(r,400));await window.playerDiagnostics.getEngine().command('stats');return window.playerDiagnostics.getEngine().audio?.faders;});ok('bus gets +30 / +36',e&&e.gains[0]===30&&e.master===36,JSON.stringify(e));
 ok('master cap at the top',(await page.evaluate(()=>window.playerDiagnostics.faderStrips()[6].cap)).startsWith('calc(100%'),JSON.stringify(await page.evaluate(()=>window.playerDiagnostics.faderStrips()[6])));
 await page.click('#faderReset');
 assert.deepEqual(errors,[]);console.log('bgm volume e2e: OK ('+checks.length+')');for(const c of checks)console.log(' ✓ '+c);
}finally{await app.close();}
