// v0.15.3 operator UI (hidden, PLAYER_TEST): media header pinned while the list
// scrolls, 전체 큐 추가 / 선택 큐 추가, cue move to top / bottom / number.
import {_electron as electron} from 'playwright';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import {execFileSync} from 'node:child_process';
const out=path.resolve(process.env.TEST_OUT||path.join(os.tmpdir(),'raon-batch-test'));await fs.mkdir(out,{recursive:true});
const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',make=(name,args)=>{const file=path.join(out,name);execFileSync(ffmpeg,['-y','-v','error',...args,file]);return file;};
const files=['a','b','c','d','e','f','g','h'].map((n,i)=>make(`batch-${n}.mp4`,['-f','lavfi','-i',`color=c=0x${(i*30).toString(16).padStart(2,'0')}4080:s=160x90:r=30:d=2`,'-c:v','libx264','-pix_fmt','yuv420p']));
files.push(make('batch-music.wav',['-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','2']));
const app=await electron.launch({args:[process.cwd(),`--user-data-dir=${path.join(out,'profile')}`],env:{...process.env,PLAYER_TEST:'1'},timeout:30000});
const checks=[],errors=[],wait=ms=>new Promise(r=>setTimeout(r,ms));const ok=(name,cond,detail='')=>{checks.push(name+(detail?' · '+detail:''));assert.ok(cond,name+' '+detail);};
try{
 let page;for(let i=0;i<100&&!page;i++){page=app.windows().find(p=>p.url().startsWith('player://app/'));if(!page)await wait(100);}
 page.on('pageerror',e=>errors.push(e.message));await page.waitForFunction(()=>!!window.playerDiagnostics,{timeout:20000});
 const bw=await app.browserWindow(page);await bw.evaluate(w=>w.setContentSize(1600,900));
 await page.evaluate(()=>window.playerDiagnostics.setShowMode?.(false));
 const items=await page.evaluate(p=>window.native.importPaths(p),files);await page.evaluate(i=>window.playerDiagnostics.addMedia(i),items);
 const names=()=>page.evaluate(()=>window.playerDiagnostics.getState().cues.map(c=>c.name.replace('batch-','').replace('.mp4','')).join(''));
 const before=(await page.evaluate(()=>window.playerDiagnostics.getState().cues.length));
 // Pinned header: scroll the media list, the 불러오기 button stays at the top.
 const top0=await page.evaluate(()=>document.getElementById('importMedia').getBoundingClientRect().top);
 await page.evaluate(()=>{document.querySelector('.library').scrollTop=400;});await wait(100);
 const pin=await page.evaluate(()=>({top:document.getElementById('importMedia').getBoundingClientRect().top,scrolled:document.querySelector('.library').scrollTop,pos:getComputedStyle(document.querySelector('.library-top')).position}));
 ok('media header pinned',pin.pos==='sticky'&&pin.scrolled>0&&Math.abs(pin.top-top0)<2,JSON.stringify({top0,...pin}));
 // 전체 큐 추가: 8 videos (audio skipped); a second press adds nothing.
 await page.click('#addAllCues');await wait(200);let n=await names();ok('전체 큐 추가',n.endsWith('abcdefgh')&&n.length===before+8,n);
 await page.click('#addAllCues');await wait(200);ok('again: nothing new',(await names())===n);
 // 선택 큐 추가: pick c and f.
 await page.evaluate(()=>{document.querySelector('.library').scrollTop=0;});
 const pick=async letter=>page.evaluate(l=>{const item=[...document.querySelectorAll('.media-item')].find(i=>i.textContent.includes(`batch-${l}.mp4`));item.querySelector('.media-pick').click();},letter);
 await pick('c');await pick('f');ok('button shows count',(await page.textContent('#addSelectedCues'))==='선택 큐 추가 (2)');
 await page.click('#addSelectedCues');await wait(200);n=await names();ok('선택 큐 추가',n.endsWith('abcdefghcf'),n);
 ok('selection cleared',(await page.textContent('#addSelectedCues'))==='선택 큐 추가'&&!(await page.$$eval('.media-pick',a=>a.some(x=>x.checked))));
 await page.check('#mediaSelectAll');ok('전체 선택',(await page.textContent('#addSelectedCues'))==='선택 큐 추가 (8)');await page.uncheck('#mediaSelectAll');
 // Move: the newly selected cue is 'c' (first added) → top, bottom, number.
 const sel=()=>page.evaluate(()=>{const s=window.playerDiagnostics.getState(),id=document.querySelector('#cueList tr.selected')?.dataset.id;return s.cues.findIndex(c=>c.id===id);});
 const total=before+10,idxC=total-2;await page.evaluate(i=>window.playerDiagnostics.select(window.playerDiagnostics.getState().cues[i].id),idxC);
 await page.click('#moveTop');await wait(100);ok('맨 위로',(await names()).startsWith('c')&&(await sel())===0);
 await page.click('#moveBottom');await wait(100);ok('맨 아래로',(await names()).endsWith('c')&&(await sel())===total-1);
 await page.fill('#moveTo','3');await page.press('#moveTo','Enter');await wait(100);ok('번호로 이동 (3번)',(await names())[2]==='c'&&(await sel())===2,await names());
 await page.fill('#moveTo','999');await page.press('#moveTo','Enter');await wait(100);ok('큰 번호 = 맨 아래',(await sel())===total-1);
 if(process.env.TEST_OUT){await page.evaluate(()=>{document.querySelector('.library').scrollTop=0;});await page.check('#mediaSelectAll');await wait(100);const png=await bw.evaluate(async w=>(await w.webContents.capturePage()).toPNG().toString('base64'));await fs.writeFile(path.join(out,'batch.png'),Buffer.from(png,'base64'));}
 assert.deepEqual(errors,[]);console.log(checks.map(c=>'✔ '+c).join('\n'));console.log(`media batch e2e: OK (${checks.length})`);
}catch(e){console.log(checks.map(c=>'✔ '+c).join('\n'));console.log('errors',errors);throw e;}finally{await app.close();}
