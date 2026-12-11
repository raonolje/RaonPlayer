// v0.15 PAN in the real app (hidden, PLAYER_TEST, silent fixtures): a long layer video
// (left half red, right half blue, 11.9:1) on layer 04 excluded from PGM, a PAN output
// window with the show's aspect (6.62:1, like 5560×840 → 10000×840), moved by target,
// timed move, held arrow keys and mouse drag on the overview strip.
import {_electron as electron} from 'playwright';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import {execFileSync} from 'node:child_process';
const out=path.resolve(process.env.TEST_OUT||path.join(os.tmpdir(),'raon-pan-test'));await fs.mkdir(out,{recursive:true});
const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',make=(name,args)=>{const file=path.join(out,name);execFileSync(ffmpeg,['-y','-v','error',...args,file]);return file;};
const bg=make('pan-bg.mp4',['-f','lavfi','-i','color=c=green:s=556x84:r=30:d=20','-c:v','libx264','-pix_fmt','yuv420p']);
const long=make('pan-long.mp4',['-f','lavfi','-i','color=c=red:s=500x84:r=30:d=20','-f','lavfi','-i','color=c=blue:s=500x84:r=30:d=20','-filter_complex','hstack','-c:v','libx264','-pix_fmt','yuv420p']);
const app=await electron.launch({args:[process.cwd(),`--user-data-dir=${path.join(out,'profile')}`],env:{...process.env,PLAYER_TEST:'1'},timeout:30000});
const checks=[],errors=[],wait=ms=>new Promise(r=>setTimeout(r,ms));const ok=(name,cond,detail='')=>{checks.push(name+(detail?' · '+detail:''));assert.ok(cond,name+' '+detail);};
try{
 let page;for(let i=0;i<100&&!page;i++){page=app.windows().find(p=>p.url().startsWith('player://app/'));if(!page)await wait(100);}
 page.on('pageerror',e=>errors.push(e.message));await page.waitForFunction(()=>!!window.playerDiagnostics,{timeout:20000});
 const bw=await app.browserWindow(page);await bw.evaluate(w=>w.setContentSize(1920,1080));
 const media=await page.evaluate(paths=>window.native.importPaths(paths),[bg,long]);assert.equal(media.filter(m=>m.error).length,0,JSON.stringify(media));
 await page.evaluate(async media=>{const [b,l]=media;window.playerDiagnostics.setShowMode(false);
  const demo=await window.native.demo(),cue=(id,name,m,layer)=>({...demo.cues[0],id,name,mediaId:m.id,playbackMediaId:null,layer,in:0,out:20,mode:'once',auto:false,tracks:[],note:''});
  await window.playerDiagnostics.loadProject({...demo,name:'PAN 테스트',media,cues:[cue('cb','배경',b,0),cue('cp','긴 배경 PAN',l,3)],
   layers:demo.layers.map((x,i)=>({...x,mute:true,pgm:i!==3})),output:{...demo.output,auto:true},outputs:[]});},media);
 const go=async name=>{await page.waitForFunction(()=>document.getElementById('readyState').textContent==='READY',null,{timeout:20000});await page.evaluate(()=>window.playerDiagnostics.go());await page.waitForFunction(n=>[...document.querySelectorAll('#cueList tr.onair')].some(r=>r.textContent.includes(n)),name,{timeout:10000});};
 await go('배경');await go('긴 배경 PAN');
 const canvas=await page.evaluate(()=>window.playerDiagnostics.getEngine().canvas);ok('canvas stays the show size',canvas.width===556&&canvas.height===84,JSON.stringify(canvas));
 const pgm=await page.evaluate(()=>window.playerDiagnostics.getEngine().command('pixel',{x:278,y:42}));ok('PAN layer not in PGM',pgm[1]>100&&pgm[0]<60&&pgm[2]<60,JSON.stringify(pgm));
 // PAN window on layer 04.
 const {id}=await page.evaluate(()=>window.playerDiagnostics.openOutput('layer3',{fit:'pan'}));
 const win=app.windows().find(p=>new URL(p.url()).searchParams.get('id')===id);win.on('pageerror',e=>errors.push('pan: '+e.message));
 ok('window view = show canvas',new URL(win.url()).searchParams.get('view')==='556x84',win.url());
 const obw=await app.browserWindow(win);await obw.evaluate(w=>w.setContentSize(1000,200));
 const sample=async()=>{await wait(350);return obw.evaluate(async w=>{const i=await w.webContents.capturePage();const s=i.getSize(),b=i.toBitmap();const px=x=>{const o=(Math.floor(.5*s.height)*s.width+Math.floor(x*s.width))*4;return [b[o+2],b[o+1],b[o]];};return {a:px(.25),b:px(.8),c:px(.97)};});};
 const red=p=>p[0]>150&&p[2]<80,blue=p=>p[2]>150&&p[0]<80;
 const pan=payload=>page.evaluate(p=>window.playerDiagnostics.getEngine().command('pan',{layer:3,...p}),payload);
 let s=await sample();ok('starts left aligned',red(s.a)&&red(s.b)&&blue(s.c),JSON.stringify(s));
 await pan({target:1,tau:0});s=await sample();ok('right end',blue(s.a)&&blue(s.b),JSON.stringify(s));
 // Glide: with smoothing, x approaches the target over a few frames.
 await pan({target:0,tau:.3});await wait(250);const mid=(await pan({})).x;await wait(1500);const after=(await pan({})).x;ok('glides to target',mid>0.2&&mid<0.8&&after<0.01,`${mid?.toFixed(3)} → ${after.toFixed(3)}`);
 // Timed move: end to end in 1 s.
 await pan({velocity:1,until:1,tau:0});await wait(500);const half=(await pan({})).x;await wait(900);const done=await pan({});ok('timed move',half>0.2&&half<0.8&&done.x===1&&done.velocity===0,`${half.toFixed(2)} → ${done.x}`);
 // UI panel + held keys (from the left end, 30 s end to end → ~1.7%/0.5 s).
 await pan({target:0,tau:0});await page.evaluate(()=>{document.getElementById('panSeconds').value='10';document.getElementById('panSeconds').dispatchEvent(new Event('change'));document.activeElement?.blur();});
 ok('panel shown',await page.evaluate(()=>!document.getElementById('panPanel').hidden&&document.getElementById('panTitle').textContent.includes('레이어 04')));
 await page.keyboard.down('ArrowRight');await wait(1000);await page.keyboard.up('ArrowRight');await wait(500);const k=await pan({});ok('held → key moves then stops',k.x>0.05&&k.x<0.2&&k.velocity===0,k.x.toFixed(3));
 await page.keyboard.down('Shift');await page.keyboard.down('ArrowLeft');await wait(400);await page.keyboard.up('ArrowLeft');await page.keyboard.up('Shift');await wait(400);const k2=await pan({});ok('Shift ← faster back',k2.x<k.x-0.05,`${k.x.toFixed(3)} → ${k2.x.toFixed(3)}`);
 // Mouse drag on the overview: never jumps on click, moves with the hand.
 await pan({target:.2,tau:0});await wait(100);const r=await page.evaluate(()=>{const b=document.getElementById('panStrip').getBoundingClientRect();return {x:b.x,y:b.y+b.height/2,w:b.width};});
 await page.mouse.click(r.x+r.w*.9,r.y);await wait(150);ok('click does not jump',Math.abs((await pan({})).target-.2)<1e-6);
 await page.mouse.move(r.x+r.w*.3,r.y);await page.mouse.down();await page.mouse.move(r.x+r.w*.3+r.w*.444*.5,r.y,{steps:6});await page.mouse.up();await wait(300);const dg=await pan({});ok('drag moves by hand distance',Math.abs(dg.target-.7)<0.03,dg.target.toFixed(3));
 // Overview thumbnail arrives (left red, right blue).
 await page.waitForFunction(()=>{const c=document.getElementById('panThumb'),g=c.getContext('2d').getImageData(0,0,c.width,c.height).data,px=x=>{const o=(Math.floor(c.height/2)*c.width+Math.floor(x*c.width))*4;return [g[o],g[o+1],g[o+2]];};const a=px(.1),b=px(.9);return a[0]>150&&a[2]<90&&b[2]>150&&b[0]<90;},null,{timeout:5000});ok('overview thumbnail',true);
 // Saved with the project, PGM checkbox in layer details.
 ok('saved output',await page.evaluate(()=>{const o=window.playerDiagnostics.getState().outputs[0];return o.source==='layer3'&&o.fit==='pan'&&o.view.width===556&&o.view.height===84;}));
 if(process.env.TEST_OUT){const png=await bw.evaluate(async w=>(await w.webContents.capturePage()).toPNG().toString('base64'));await fs.writeFile(path.join(out,'pan-operator.png'),Buffer.from(png,'base64'));}
 assert.deepEqual(errors,[]);console.log(checks.map(c=>'✔ '+c).join('\n'));console.log(`pan e2e: OK (${checks.length})`);
}catch(e){console.log(checks.map(c=>'✔ '+c).join('\n'));console.log('errors',errors);throw e;}finally{await app.close();}
