// v0.15.4 per-cue zoom / position in the real app (hidden, PLAYER_TEST, silent fixtures):
// a red|blue split clip, moved by cue X, shrunk by cue zoom, zoom typed live on air, saved.
import {_electron as electron} from 'playwright';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import {execFileSync} from 'node:child_process';
const out=path.resolve(process.env.TEST_OUT||path.join(os.tmpdir(),'raon-transform-test'));await fs.mkdir(out,{recursive:true});
const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',file=path.join(out,'split.mp4');
execFileSync(ffmpeg,['-y','-v','error','-f','lavfi','-i','color=c=red:s=160x180:r=30:d=20','-f','lavfi','-i','color=c=blue:s=160x180:r=30:d=20','-filter_complex','hstack','-c:v','libx264','-pix_fmt','yuv420p',file]);
const app=await electron.launch({args:[process.cwd(),`--user-data-dir=${path.join(out,'profile')}`],env:{...process.env,PLAYER_TEST:'1'},timeout:30000});
const checks=[],errors=[],wait=ms=>new Promise(r=>setTimeout(r,ms));const ok=(name,cond,detail='')=>{checks.push(name+(detail?' · '+detail:''));assert.ok(cond,name+' '+detail);};
try{
 let page;for(let i=0;i<100&&!page;i++){page=app.windows().find(p=>p.url().startsWith('player://app/'));if(!page)await wait(100);}
 page.on('pageerror',e=>errors.push(e.message));await page.waitForFunction(()=>!!window.playerDiagnostics,{timeout:20000});
 const bw=await app.browserWindow(page);await bw.evaluate(w=>w.setContentSize(1600,1000));
 const media=await page.evaluate(p=>window.native.importPaths(p),[file]);
 await page.evaluate(async media=>{const [m]=media;window.playerDiagnostics.setShowMode?.(false);const demo=await window.native.demo();
  const cue=(id,extra)=>({...demo.cues[0],id,name:id,mediaId:m.id,playbackMediaId:null,layer:0,in:0,out:20,mode:'once',auto:false,note:'',blackBefore:0,tracks:[],...extra});
  await window.playerDiagnostics.loadProject({...demo,name:'큐 확대',media,cues:[cue('c1',{x:-160}),cue('c2',{zoom:50})],layers:demo.layers.map(x=>({...x,mute:true,x:0,y:0,scale:1,fit:'contain'})),outputs:[]});},media);
 const go=async()=>{await page.waitForFunction(()=>document.getElementById('readyState').textContent==='READY',null,{timeout:20000});return page.evaluate(()=>window.playerDiagnostics.go().then(()=>'ok',e=>'error: '+e.message));};
 const px=(x,y)=>page.evaluate(([x,y])=>window.playerDiagnostics.readPixel(x,y),[x,y]);
 const red=p=>p[0]>200&&p[2]<60,blue=p=>p[2]>200&&p[0]<60,black=p=>p[0]<20&&p[1]<20&&p[2]<20;
 assert.equal(await go(),'ok');await wait(500);let a=await px(80,90),b=await px(240,90);ok('cue X -160 moves picture left',blue(a)&&black(b),JSON.stringify([a,b]));
 assert.equal(await go(),'ok');await wait(500);a=await px(20,20);b=await px(140,90);let c=await px(180,90);ok('cue zoom 50%',black(a)&&red(b)&&blue(c),JSON.stringify([a,b,c]));
 await page.evaluate(()=>window.playerDiagnostics.select('c2'));await page.fill('#zoomNum','200');await page.press('#zoomNum','Enter');await wait(500);
 a=await px(20,90);b=await px(300,90);ok('zoom typed live on air (200%)',red(a)&&blue(b),JSON.stringify([a,b]));
 await page.fill('#zoomNum','50');await page.press('#zoomNum','Enter');await wait(400);const y0=await px(140,120);
 await page.fill('#cueY','45');await page.press('#cueY','Enter');await wait(400);a=await px(140,120);b=await px(140,20);ok('cue Y live (down 45)',red(y0)&&black(a)&&red(b),JSON.stringify([y0,a,b]));
 await page.click('#resetTransform');await wait(400);a=await px(80,90);b=await px(240,90);ok('reset',red(a)&&blue(b),JSON.stringify([a,b]));
 await page.fill('#zoomNum','150');await page.press('#zoomNum','Enter');
 const saved=await page.evaluate(()=>window.playerDiagnostics.getState().cues.map(c=>[c.zoom??100,c.x||0,c.y||0]));ok('saved',JSON.stringify(saved)==='[[100,-160,0],[150,0,0]]',JSON.stringify(saved));
 ok('cue list shows zoom',(await page.$$eval('#cueList tr',rows=>rows.map(r=>r.children[5]?.textContent))).some(t=>t?.includes('⤢150%')));
 if(process.env.TEST_OUT){const png=await bw.evaluate(async w=>(await w.webContents.capturePage()).toPNG().toString('base64'));await fs.writeFile(path.join(out,'transform.png'),Buffer.from(png,'base64'));}
 assert.deepEqual(errors,[]);console.log(checks.map(c=>'✔ '+c).join('\n'));console.log(`cue transform e2e: OK (${checks.length})`);
}catch(e){console.log(checks.map(c=>'✔ '+c).join('\n'));console.log('errors',errors);throw e;}finally{await app.close();}
