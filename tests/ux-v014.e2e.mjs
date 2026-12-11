// Hidden (PLAYER_TEST) check of the v0.14 operator UX: show mode, countdown, NEXT memo,
// Space with a focused control, two-press BLACK, pause toggle, ↑↓, drag reorder,
// saved/restored output windows, live channel faders. Layers are muted (no sound).
import {_electron as electron} from 'playwright';import path from 'node:path';import os from 'node:os';import fs from 'node:fs';import assert from 'node:assert/strict';
const out=process.env.TEST_OUT?path.resolve(process.env.TEST_OUT):null;
const app=await electron.launch({args:[process.cwd(),`--user-data-dir=${path.join(os.tmpdir(),'raon-ux-v014-profile')}`],env:{...process.env,PLAYER_TEST:'1'}});const errors=[],checks=[];
const ok=(name,cond,detail='')=>{checks.push({name,ok:!!cond,detail});assert.ok(cond,name+' '+detail);};
try{
 let page;for(let i=0;i<100&&!page;i++){page=app.windows().find(p=>p.url().startsWith('player://app/'));if(!page)await new Promise(r=>setTimeout(r,100));}
 page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept());await page.waitForFunction(()=>!!window.playerDiagnostics);
 const bw=await app.browserWindow(page);await bw.evaluate(w=>w.setContentSize(1920,1080));
 const shot=async name=>{if(!out)return;fs.mkdirSync(out,{recursive:true});const png=await bw.evaluate(async w=>(await w.webContents.capturePage()).toPNG().toString('base64'));fs.writeFileSync(path.join(out,name),Buffer.from(png,'base64'));};
 const text=id=>page.evaluate(id=>document.getElementById(id).textContent,id);
 await page.evaluate(()=>{window.playerDiagnostics.setShowMode(false);window.playerDiagnostics.faders({gains:[0,0,0,0,0,0],mutes:[false,false,false,false,false,false],master:0,masterMute:false});});
 await page.evaluate(async()=>{const p=await window.native.demo();p.layers=p.layers.map(l=>({...l,mute:true}));p.cues=p.cues.map((c,i)=>({...c,note:i===1?'배우 퇴장 후 GO':'' ,mode:i===0?'once':c.mode}));await window.playerDiagnostics.loadProject(p);});
 await page.waitForFunction(()=>document.getElementById('readyState').textContent==='READY',null,{timeout:20000});
 ok('version label',/^v\d+\.\d+\.\d+/.test(await page.evaluate(()=>document.querySelector('.app-version').textContent)));
 // NEXT memo after first GO; countdown runs for a once cue.
 await page.evaluate(()=>window.playerDiagnostics.go());await page.waitForFunction(()=>document.getElementById('programState').textContent==='ON AIR');
 await page.waitForFunction(()=>/^\d\d:\d/.test(document.getElementById('remainTime').textContent),null,{timeout:5000});
 ok('countdown',true,await text('remainTime'));ok('NEXT memo',(await text('nextNote'))==='배우 퇴장 후 GO');
 ok('ON AIR / NEXT rows',await page.evaluate(()=>document.querySelector('#cueList tr.onair')&&document.querySelector('#cueList tr.selected .ready')?.textContent==='NEXT · READY'));
 // Pause toggle.
 await page.click('#hold');ok('pause label',(await text('hold')).includes('재개'));await page.click('#hold');ok('resume label',(await text('hold')).includes('일시정지'));
 // Space with a checkbox focused still GOes (and does not toggle it).
 const before=await page.evaluate(()=>window.playerDiagnostics.getEngine().active.filter(Boolean).map(d=>d.cue.id).join());
 await page.focus('#cueAuto');const auto=await page.evaluate(()=>document.getElementById('cueAuto').checked);await page.keyboard.press('Space');
 await page.waitForFunction(b=>window.playerDiagnostics.getEngine().active.filter(Boolean).map(d=>d.cue.id).join()!==b,before,{timeout:10000});
 ok('space GO from checkbox',await page.evaluate(a=>document.getElementById('cueAuto').checked===a,auto));
 // ↑↓ selects NEXT.
 const sel=async()=>page.evaluate(()=>document.querySelector('#cueList tr.selected')?.dataset.id);const s0=await sel();await page.keyboard.press('ArrowDown');await page.waitForFunction(s=>document.querySelector('#cueList tr.selected')?.dataset.id!==s,s0);await page.keyboard.press('ArrowUp');await page.waitForFunction(s=>document.querySelector('#cueList tr.selected')?.dataset.id===s,s0);ok('arrow keys',true);
 await shot('ux-edit-1920.png');
 // Show mode: layout + edits blocked.
 await page.evaluate(()=>window.playerDiagnostics.setShowMode(true));ok('show mode class',await page.evaluate(()=>document.body.classList.contains('show-mode')&&getComputedStyle(document.querySelector('.inspector')).display==='none'));
 const count=await page.evaluate(()=>window.playerDiagnostics.getState().cues.length);await page.evaluate(()=>document.getElementById('deleteCue').click());await new Promise(r=>setTimeout(r,200));
 ok('delete blocked in show mode',await page.evaluate(n=>window.playerDiagnostics.getState().cues.length===n,count));
 await shot('ux-show-1920.png');await bw.evaluate(w=>w.setContentSize(1366,768));await new Promise(r=>setTimeout(r,500));await shot('ux-show-1366.png');
 ok('show mode rows visible @1366',await page.evaluate(()=>{const box=document.getElementById('queueScroll').getBoundingClientRect();return [...document.querySelectorAll('#cueList tr')].filter(r=>{const b=r.getBoundingClientRect();return b.top>=box.top&&b.bottom<=box.bottom+1;}).length>=5;}));
 await bw.evaluate(w=>w.setContentSize(1920,1080));await page.evaluate(()=>window.playerDiagnostics.setShowMode(false));
 // Two-press BLACK.
 await page.keyboard.press('b');ok('black armed',(await page.evaluate(()=>window.playerDiagnostics.getEngine().active.some(Boolean))));
 await page.keyboard.press('Escape');await page.keyboard.press('b');await new Promise(r=>setTimeout(r,2300));ok('black disarms',await page.evaluate(()=>window.playerDiagnostics.getEngine().active.some(Boolean)));
 await page.keyboard.press('b');await page.keyboard.press('b');await page.waitForFunction(()=>document.getElementById('programState').textContent==='BLACK');ok('black twice',true);
 // Drag reorder: move the last cue to the top.
 const order=await page.evaluate(async()=>{const rows=[...document.querySelectorAll('#cueList tr')],last=rows.at(-1),first=rows[0],dt=new DataTransfer();
  last.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:dt}));const r=first.getBoundingClientRect(),o={bubbles:true,cancelable:true,dataTransfer:dt,clientX:r.left+20,clientY:r.top+2};
  first.dispatchEvent(new DragEvent('dragover',o));first.dispatchEvent(new DragEvent('drop',o));await new Promise(r=>setTimeout(r,100));return {moved:last.dataset.id,top:window.playerDiagnostics.getState().cues[0].id};});
 ok('drag reorder',order.moved===order.top);
 // Media drag → new cue at a spot.
 const added=await page.evaluate(async()=>{const n=window.playerDiagnostics.getState().cues.length,item=document.querySelector('.media-item'),row=document.querySelectorAll('#cueList tr')[1],dt=new DataTransfer();item.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:dt}));const r=row.getBoundingClientRect(),o={bubbles:true,cancelable:true,dataTransfer:dt,clientX:r.left+20,clientY:r.top+2};row.dispatchEvent(new DragEvent('dragover',o));row.dispatchEvent(new DragEvent('drop',o));await new Promise(r=>setTimeout(r,300));return window.playerDiagnostics.getState().cues.length-n;});
 ok('media drop adds cue',added===1);
 // Output windows saved in the project and restored.
 const {id}=await page.evaluate(()=>window.playerDiagnostics.openOutput('pgm'));ok('output saved',await page.evaluate(()=>window.playerDiagnostics.getState().outputs.length===1));
 const project=await page.evaluate(()=>window.playerDiagnostics.getState());await page.evaluate(id=>window.playerDiagnostics.getEngine().command('closeOutput',{id}),id);
 await page.evaluate(async p=>{await window.playerDiagnostics.loadProject(p);},project);ok('restore button',await page.evaluate(()=>!document.getElementById('restoreOutputsTop').hidden&&document.getElementById('restoreOutputsTop').textContent.includes('(1)')));
 const windows=app.windows().length;await page.click('#restoreOutputsTop');await page.waitForFunction(()=>document.getElementById('restoreOutputsTop').hidden);ok('restored',true,`${windows} windows`);
 // Live channel faders reach the audio bus.
 const f=await page.evaluate(async()=>{window.playerDiagnostics.faders({gains:[-6,0,0,-40,0,0],mutes:[false,true,false,false,false,false],master:-3,masterMute:false});await new Promise(r=>setTimeout(r,400));await window.playerDiagnostics.getEngine().command('stats');return window.playerDiagnostics.getEngine().audio?.faders;});
 ok('faders applied',f&&f.gains[0]===-6&&f.mutes[1]===true&&f.master===-3,JSON.stringify(f));
 await page.evaluate(()=>window.playerDiagnostics.faders({gains:[0,0,0,0,0,0],mutes:[false,false,false,false,false,false],master:0,masterMute:false}));
 // v0.14.1 mixer: panel height fixed while adjusting, click on the track does not jump, drag / wheel / typed dB, mute.
 const panel=()=>page.evaluate(()=>[Math.round(document.querySelector('.audio-meter').getBoundingClientRect().height),Math.round(document.getElementById('ramPinAll').getBoundingClientRect().top)]);
 const gains=()=>page.evaluate(()=>window.playerDiagnostics.faders().gains);const p0=await panel();
 const capAt=i=>page.evaluate(i=>{const b=document.querySelectorAll('.fader-cap')[i].getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};},i);
 let cp=await capAt(0);await page.mouse.move(cp.x,cp.y);await page.mouse.down();await page.mouse.move(cp.x,cp.y+30,{steps:4});await page.mouse.up();
 ok('fader drag',(await gains())[0]===-13,String((await gains())[0]));
 const tr=await page.evaluate(()=>{const b=document.querySelectorAll('.fader-track')[1].getBoundingClientRect();return {x:b.x+b.width/2,y:b.bottom-4};});await page.mouse.click(tr.x,tr.y);ok('click does not jump',(await gains())[1]===0);
 cp=await capAt(2);await page.mouse.move(cp.x,cp.y);await page.mouse.wheel(0,-100);await page.mouse.wheel(0,-100);await new Promise(r=>setTimeout(r,150));ok('fader wheel',(await gains())[2]===1,String((await gains())[2]));
 await page.fill('.strip:nth-child(5) .strip-db','-12.5');await page.keyboard.press('Enter');ok('typed dB',(await gains())[3]===-12.5);
 await page.fill('.strip:nth-child(8) .strip-db','-inf');await page.keyboard.press('Enter');ok('typed -inf master',await page.evaluate(()=>window.playerDiagnostics.faders().master===-40));
 await page.click('.strip:nth-child(6) .fader-mute');ok('strip mute',await page.evaluate(()=>window.playerDiagnostics.faders().mutes[4]===true&&document.querySelectorAll('.strip')[4].classList.contains('muted')));
 ok('mixer panel does not move',JSON.stringify(await panel())===JSON.stringify(p0),JSON.stringify([p0,await panel()]));
 await page.click('#faderReset');ok('0 dB reset',await page.evaluate(()=>{const f=window.playerDiagnostics.faders();return f.gains.every(v=>v===0)&&!f.mutes.some(Boolean)&&f.master===0;}));
 // Typed saturation / brightness.
 await page.fill('#saturationNum','140');await page.keyboard.press('Enter');await page.fill('#brightnessNum','250');await page.keyboard.press('Enter');
 ok('typed saturation / brightness',await page.evaluate(()=>{const c=window.playerDiagnostics.getState().cues.find(c=>c.id===document.querySelector('#cueList tr.selected')?.dataset.id);return c.saturation===140&&c.brightness===200&&document.getElementById('brightnessNum').value==='200'&&document.getElementById('cueSaturation').value==='140';}));
 // ±10 s on the PGM timeline.
 await page.waitForFunction(()=>document.getElementById('readyState').textContent==='READY',null,{timeout:20000});await page.evaluate(()=>window.playerDiagnostics.go());await page.waitForFunction(()=>document.getElementById('programState').textContent==='ON AIR');
 await new Promise(r=>setTimeout(r,300));await page.click('#hold');await new Promise(r=>setTimeout(r,200));
 ok('seek buttons on air',await page.evaluate(()=>!document.getElementById('seekBack').disabled&&!document.getElementById('seekFwd').disabled));
 await page.click('#seekFwd');await new Promise(r=>setTimeout(r,250));const tEnd=await page.evaluate(()=>{const d=window.playerDiagnostics.getEngine().active.filter(Boolean).at(-1);return d.out-d.time;});
 await page.click('#seekBack');await new Promise(r=>setTimeout(r,250));const tIn=await page.evaluate(()=>{const d=window.playerDiagnostics.getEngine().active.filter(Boolean).at(-1);return d.time-d.in;});
 ok('±10 s clamps to the clip',tEnd<0.5&&tIn<0.6,`end ${tEnd.toFixed(2)} · in ${tIn.toFixed(2)}`);
 await page.click('#hold');
 await shot('ux-mixer-1920.png');
 // Settings tabs.
 await page.click('#showOutputs');await page.click('#settings .tab[data-tab="audio"]');ok('tabs',await page.evaluate(()=>!document.querySelector('[data-panel="audio"]').hidden&&document.querySelector('[data-panel="outputs"]').hidden));await shot('ux-settings.png');
 ok('display label',/1번 · \d+×\d+/.test(await page.evaluate(()=>document.getElementById('displaySelect').options[0]?.text||'')));
 await page.evaluate(()=>document.getElementById('settings').close());
 assert.deepEqual(errors,[]);console.log(checks.map(c=>`✔ ${c.name}${c.detail?' · '+c.detail:''}`).join('\n'));console.log('ux v0.14 e2e: OK ('+checks.length+')');
}catch(e){console.log(checks.map(c=>`✔ ${c.name}`).join('\n'));console.log('errors',errors);throw e;}finally{await app.close();}
