// Hidden (PLAYER_TEST) check: PGM output windows honour the output fit (FIT / FIT top-left / STRETCH / FILL).
import {_electron as electron} from 'playwright';import path from 'node:path';import os from 'node:os';import assert from 'node:assert/strict';
const profile=path.join(os.tmpdir(),'raon-output-fit-profile');
const app=await electron.launch({args:[process.cwd(),`--user-data-dir=${profile}`],env:{...process.env,PLAYER_TEST:'1'}});const errors=[];
try{
 let page;for(let i=0;i<100&&!page;i++){page=app.windows().find(p=>p.url().startsWith('player://app/'));if(!page)await new Promise(r=>setTimeout(r,100));}
 page.on('pageerror',e=>errors.push(e.message));await page.waitForFunction(()=>!!window.playerDiagnostics);
 await page.evaluate(async()=>{await window.playerDiagnostics.loadProject(await window.native.demo());await window.playerDiagnostics.go();});
 await page.waitForFunction(()=>document.getElementById('programState').textContent==='ON AIR',null,{timeout:20000});
 const canvas=await page.evaluate(()=>{const c=window.playerDiagnostics.getEngine().canvas;return {width:c.width,height:c.height};});
 const {id}=await page.evaluate(()=>window.playerDiagnostics.openOutput('pgm'));
 const out=app.windows().find(p=>new URL(p.url()).searchParams.get('id')===id);assert.ok(out,'output window');out.on('pageerror',e=>errors.push('output: '+e.message));
 const bw=await app.browserWindow(out);await bw.evaluate(w=>w.setContentSize(1000,800));
 await page.evaluate(()=>window.playerDiagnostics.getEngine().hold());
 const results={canvas};
 for(const fit of ['contain','contain-topleft','stretch','cover']){
  const before=await out.evaluate(()=>window.outputDiagnostics.updates);
  await page.evaluate(([id,fit])=>window.playerDiagnostics.getEngine().command('setOutputFit',{id,fit}),[id,fit]);
  await out.waitForFunction(n=>window.outputDiagnostics.updates>n&&window.outputDiagnostics.queued===0,before,{timeout:10000});
  const d=await out.evaluate(()=>({url:new URL(location.href).searchParams.get('fit'),failures:window.outputDiagnostics.failures,w:window.outputDiagnostics.width,h:window.outputDiagnostics.height}));
  assert.equal(d.url,fit);assert.equal(d.failures,0);
  // Sample the window: black margins only where the fit leaves them.
  const img=await bw.evaluate(async w=>{const i=await w.webContents.capturePage();const s=i.getSize(),b=i.toBitmap();const px=(x,y)=>{const o=(Math.floor(y*s.height)*s.width+Math.floor(x*s.width))*4;return b[o]+b[o+1]+b[o+2];};return {size:s,top:px(.5,.05),bottom:px(.5,.95),mid:px(.5,.5)};});
  results[fit]={...d,...img};
 }
 console.log(JSON.stringify(Object.fromEntries(Object.entries(results).map(([k,v])=>[k,v.top===undefined?v:{top:v.top,mid:v.mid,bottom:v.bottom}]))));
 // 16:9 canvas in a 1000x800 window: FIT = black top+bottom, FIT top-left = black bottom only, STRETCH/FILL = no black.
 const black=v=>v<15;
 assert.ok(black(results.contain.top)&&black(results.contain.bottom)&&!black(results.contain.mid),'FIT');
 assert.ok(!black(results['contain-topleft'].top)&&black(results['contain-topleft'].bottom),'FIT top-left');
 for(const k of ['stretch','cover'])assert.ok(!black(results[k].top)&&!black(results[k].bottom)&&!black(results[k].mid),k);
 // Settings dialog: fit selector, info line, saved into the project and used for new windows.
 const ui=await page.evaluate(async()=>{document.getElementById('showOutputs').click();for(let i=0;i<50&&!document.getElementById('outputFitInfo').textContent;i++)await new Promise(r=>setTimeout(r,100));const sel=document.getElementById('outputFit');const options=[...sel.options].map(o=>o.value);sel.value='stretch';sel.dispatchEvent(new Event('change'));const info=document.getElementById('outputFitInfo').textContent;const row=document.querySelector('#outputList select')?.value;document.getElementById('settings').close();return {options,info,fit:window.playerDiagnostics.getState().output.fit,row};});
 console.log(JSON.stringify(ui));assert.deepEqual(ui.options,['contain','contain-topleft','stretch','cover','pan']);assert.equal(ui.fit,'stretch');assert.match(ui.info,/STRETCH|가로 .*세로/);assert.equal(ui.row,'contain');
 // Switching an open window from the output list.
 await page.evaluate(async()=>{document.getElementById('showOutputs').click();await new Promise(r=>setTimeout(r,300));const sel=document.querySelector('#outputList select');sel.value='cover';sel.dispatchEvent(new Event('change'));await new Promise(r=>setTimeout(r,300));document.getElementById('settings').close();});
 await out.waitForFunction(()=>new URL(location.href).searchParams.get('fit')==='cover');
 const second=await page.evaluate(()=>window.playerDiagnostics.openOutput('pgm'));const out2=app.windows().find(p=>new URL(p.url()).searchParams.get('id')===second.id);assert.equal(new URL(out2.url()).searchParams.get('fit'),'stretch');
 assert.deepEqual(errors,[]);
 console.log('output fit e2e: OK');
 assert.deepEqual(errors,[]);
}finally{await app.close();}
