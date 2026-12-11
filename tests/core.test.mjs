import test from 'node:test';
import assert from 'node:assert/strict';
import core from '../src/core.cjs';
import path from 'node:path';
const {parseRange,normalizeProject,cachePlan,loopFramePlan}=core;
test('media ranges support seeks and suffixes, reject malformed requests',()=>{
 assert.deepEqual(parseRange(null,100),{start:0,end:99,partial:false});
 assert.deepEqual(parseRange('bytes=10-19',100),{start:10,end:19,partial:true});
 assert.deepEqual(parseRange('bytes=90-',100),{start:90,end:99,partial:true});
 assert.deepEqual(parseRange('bytes=-10',100),{start:90,end:99,partial:true});
 assert.deepEqual(parseRange('bytes=90-120',100),{start:90,end:99,partial:true});
 for(const r of ['bytes=100-','bytes=20-10','bytes=0-1,3-5','bytes=-0','bytes=-','garbage'])assert.equal(parseRange(r,100),null,r);
});
test('projects resolve relative assets and enforce four layers, ten views and geometry limits',()=>{
 const p=normalizeProject({schema:'raon-player/1',name:'공연',media:[{id:'a',path:'clips/a.mp4'}],cues:[{id:'cue',mediaId:'a',layer:30,in:-2,out:5,mode:'bad'}],layers:[{opacity:Infinity,scale:900}],output:{width:999999,height:0},views:['bad']},process.cwd());
 assert.equal(p.media[0].path,path.resolve('clips/a.mp4'));assert.equal(p.layers.length,4);assert.equal(p.views.length,10);assert.equal(p.cues[0].layer,3);assert.equal(p.cues[0].in,0);assert.equal(p.cues[0].mode,'once');assert.equal(p.layers[0].opacity,1);assert.equal(p.layers[0].scale,4);assert.equal(p.output.width,16384);assert.equal(p.output.height,64);
 // Canvas follows the video by default; an explicit manual size is kept.
 assert.equal(p.output.auto,true);
 assert.equal(normalizeProject({schema:'raon-player/1',media:[],cues:[],output:{width:11120,height:1680,auto:false}},'.').output.auto,false);
});
test('malformed projects cannot reference nonexistent or duplicate assets',()=>{
 assert.throws(()=>normalizeProject({schema:'wrong'},'.'));
 assert.throws(()=>normalizeProject({schema:'raon-player/1',media:[{id:'a',path:'a'},{id:'a',path:'b'}],cues:[]},'.'));
 assert.throws(()=>normalizeProject({schema:'raon-player/1',media:[],cues:[{id:'c',mediaId:'missing'}]},'.'));
 for(const id of ['', 'x'.repeat(81), '../bad'])assert.throws(()=>normalizeProject({schema:'raon-player/1',media:[{id:'m',path:'clip.mp4'}],cues:[{id,mediaId:'m'}]},'.'));
});
test('pingpong file excludes duplicated endpoints; length is limited, not decoded memory',()=>{
 const m={kind:'video',width:1920,height:1080,fps:30,duration:10};const plan=cachePlan(m,{in:1,out:3});assert.equal(plan.frames,60);assert.equal(plan.duration,118/30);assert.equal(plan.start,1);
 // 11120×1680 LED clips: 30 s is fine now (chunked render + streaming playback).
 const led={kind:'video',width:11120,height:1680,fps:24,duration:200};assert.equal(cachePlan(led,{in:0,out:30}).frames,720);
 assert.throws(()=>cachePlan(led,{in:0,out:150}),/최대 120초/);
 assert.throws(()=>cachePlan(m,{in:3,out:2}),/3프레임/);
 assert.throws(()=>cachePlan({...m,kind:'image'},{in:0,out:2}));
});
test('decoded loops budget planar color, alpha and audio and use the complete pingpong cache',()=>{
 const m={kind:'video',width:576,height:720,fps:24,duration:4,alpha:true};
 const p=loopFramePlan(m,{in:1,out:3});assert.equal(p.frames,48);assert.equal(p.frameBytes,576*720*2.5);assert.equal(p.format,'I420A');assert.equal(p.duration,2);
 const cached=loopFramePlan({...m,duration:190/24},{in:1,out:3,playbackMediaId:'cached'});assert.equal(cached.frames,190);assert.equal(cached.start,0);
 const odd=loopFramePlan({...m,width:5,height:3,alpha:false,hasAudio:true},{in:0,out:1});assert.equal(odd.frameBytes,15+2*3*2);assert.equal(odd.audioBytes,48000*8);
 assert.throws(()=>loopFramePlan({...m,width:7680,height:4320,fps:60},{in:0,out:4}),/1 GiB/);
 for(const cue of [{in:-1,out:2},{in:1,out:1},{in:0,out:5}])assert.throws(()=>loopFramePlan(m,cue));
});
test('5.1 sources keep six PCM channels in loop caches; stereo and mono stay two',()=>{
 const m={kind:'video',width:16,height:16,fps:24,duration:4,hasAudio:true};
 const surround=loopFramePlan({...m,audioChannels:6},{in:0,out:1});assert.equal(surround.audioChannels,6);assert.equal(surround.audioBytes,48000*4*6);
 assert.equal(loopFramePlan({...m,audioChannels:8},{in:0,out:1}).audioChannels,6);
 assert.equal(loopFramePlan({...m,audioChannels:1},{in:0,out:1}).audioChannels,2);
 assert.equal(loopFramePlan({...m,hasAudio:false},{in:0,out:1}).audioBytes,0);
});
test('audio tracks, colour and dissolve are validated; v0.12 BGM fields migrate to a track',()=>{
 const base={schema:'raon-player/1',media:[{id:'v',path:'v.mp4'},{id:'a',path:'bgm.wav'},{id:'s',path:'door.wav'}]};
 const p=normalizeProject({...base,cues:[
  {id:'c1',mediaId:'v',mode:'full',saturation:250,brightness:-5,blackBefore:99,tracks:[
   {id:'b',mediaId:'a',kind:'bgm',volume:3,loop:1,offset:12.5,start:'cue',channels:[0,1,1,9,'4']},
   {id:'b',mediaId:'s',kind:'sfx',start:'bogus',delay:-1},
   {id:'x',mediaId:'missing'}]},
  {id:'c2',mediaId:'v',bgmMediaId:'a',bgmVolume:.4,bgmLoop:true,blackBefore:1.234}]},'.');
 const [c1,c2]=p.cues;
 assert.equal(c1.mode,'full');assert.deepEqual([c1.saturation,c1.brightness,c1.blackBefore],[200,0,30]);
 assert.equal(c1.tracks.length,2,'missing media track dropped');
 assert.deepEqual(c1.tracks[0],{id:'b',mediaId:'a',kind:'bgm',volume:2,loop:true,offset:12.5,start:'cue',delay:0,carry:false,keepOnFade:false,channels:[0,1,4]});
 assert.notEqual(c1.tracks[1].id,'b','duplicate track id renamed');assert.equal(c1.tracks[1].start,'manual','SFX defaults to manual');assert.equal(c1.tracks[1].delay,0);
 assert.deepEqual(c2.tracks,[{id:'bgm',mediaId:'a',kind:'bgm',volume:.4,loop:true,offset:0,start:'cue',delay:0,carry:false,keepOnFade:false,channels:[]}]);
 assert.equal(c2.blackBefore,1.23);assert.equal(c2.bgmMediaId,undefined);
 const plain=normalizeProject({...base,cues:[{id:'c',mediaId:'v'}]},'.').cues[0];
 assert.deepEqual([plain.tracks,plain.saturation,plain.brightness,plain.blackBefore],[[],100,100,0]);
});
test('output fit maps the LED canvas onto the output monitor',async()=>{
 const {outputFitRect,outputFitLayer,normalizeOutputFit,describeOutputFit}=await import('../src/ui/output-fit.js');
 const led={width:11120,height:1680},mon={width:5400,height:1080},near=(a,b)=>assert.ok(Math.abs(a-b)<1e-6,`${a} != ${b}`);
 const fit=outputFitRect(led,mon,'contain');near(fit.width,5400);near(fit.height,1680*5400/11120);near(fit.x,0);near(fit.y,(1080-fit.height)/2);
 const top=outputFitRect(led,mon,'contain-topleft');near(top.y,0);near(top.height,fit.height);
 const layer=outputFitLayer(led,mon,'contain-topleft');assert.equal(layer.fit,'contain');near(layer.x,0);near(layer.y,(top.height-1080)/2);
 const st=outputFitRect(led,mon,'stretch');assert.deepEqual([st.width,st.height],[5400,1080]);assert.equal(outputFitLayer(led,mon,'stretch').fit,'stretch');
 const cover=outputFitRect(led,mon,'cover');near(cover.height,1080);near(cover.width,11120*1080/1680);assert.ok(cover.x<0);
 assert.deepEqual(outputFitLayer(led,mon,'contain'),{enabled:true,opacity:1,fit:'contain',scale:1,x:0,y:0});
 assert.equal(normalizeOutputFit('bogus'),'contain');assert.match(describeOutputFit(led,mon,'contain'),/검은 여백 세로 264px/);
 assert.equal(normalizeProject({schema:'raon-player/1',media:[],cues:[],output:{fit:'stretch'}},'.').output.fit,'stretch');
 assert.equal(normalizeProject({schema:'raon-player/1',media:[],cues:[],output:{fit:'weird'}},'.').output.fit,'contain');
});
test('cue memos and saved output windows are normalized (v0.14)',()=>{
 const base={schema:'raon-player/1',media:[{id:'v',path:'a.mp4',kind:'video'}]};
 const p=normalizeProject({...base,cues:[{id:'c',mediaId:'v',note:'배우 퇴장\n후 GO'+'x'.repeat(400)}],outputs:[{source:'pgm',fullscreen:1,fit:'stretch',display:{id:123,x:2560,y:0,width:5400,height:1080,index:1}},{source:'bogus'},{source:'multiview',fit:'weird'}]},'.');
 assert.equal(p.cues[0].note.startsWith('배우 퇴장 후 GO'),true);assert.equal(p.cues[0].note.length,300);
 assert.equal(p.outputs.length,2);assert.deepEqual(p.outputs[0],{source:'pgm',fullscreen:true,fit:'stretch',view:null,display:{id:'123',x:2560,y:0,width:5400,height:1080,index:1}});
 assert.deepEqual([p.outputs[1].fit,p.outputs[1].display],['contain',null]);
 assert.deepEqual(normalizeProject({...base,cues:[]},'.').outputs,[]);
});
test('PAN: viewport of a long layer video, PGM exclusion and saved view (v0.15)',async()=>{
 const {panLayer,panFraction}=await import('../src/ui/output-fit.js');
 // 10000×840 video, show 5560×840, fullscreen window 5400×1080 (LED processor input).
 const src={width:10000,height:840},view={width:5560,height:840},dst={width:5400,height:1080};
 assert.ok(Math.abs(panFraction(src,view)-0.556)<1e-9);
 const left=panLayer(src,dst,{x:0,view}),right=panLayer(src,dst,{x:1,view});
 assert.equal(left.h,1080);assert.ok(Math.abs(left.w-5400/0.556)<1e-6);
 // Left edge of the video at the window's left edge; right edge at the window's right edge.
 assert.ok(Math.abs((left.x-left.w/2+dst.width/2))<1e-6);assert.ok(Math.abs((right.x+right.w/2+dst.width/2)-dst.width)<1e-6);
 assert.deepEqual(panLayer({width:4000,height:840},dst,{x:.5,view}).w,5400);// narrower than the view: whole video, no movement
 const base={schema:'raon-player/1',media:[{id:'v',path:'a.mp4',kind:'video'}],cues:[]};
 const p=normalizeProject({...base,layers:[{},{},{},{pgm:false}],output:{panView:{width:5560,height:840}},outputs:[{source:'layer3',fit:'pan',view:{width:5560,height:840}}]},'.');
 assert.deepEqual(p.layers.map(l=>l.pgm),[true,true,true,false]);assert.deepEqual(p.output.panView,{width:5560,height:840});
 assert.deepEqual([p.outputs[0].fit,p.outputs[0].view],['pan',{width:5560,height:840}]);
 assert.equal(normalizeProject(base,'.').output.panView,null);
});
test('audio track "앞 큐에서 이어서" (carry) is kept (v0.15.2)',()=>{
 const p=normalizeProject({schema:'raon-player/1',media:[{id:'v',path:'a.mp4',kind:'video'},{id:'a',path:'b.wav',kind:'audio'}],
  cues:[{id:'c',mediaId:'v',tracks:[{id:'t1',mediaId:'a',carry:1},{id:'t2',mediaId:'a'}]}]},'.');
 assert.deepEqual(p.cues[0].tracks.map(t=>t.carry),[true,false]);
});
test('cue volume, fade in / fade out and keepOnFade are validated (v0.15.3)',()=>{
 const p=normalizeProject({schema:'raon-player/1',media:[{id:'v',path:'a.mp4',kind:'video'},{id:'a',path:'b.wav',kind:'audio'}],
  cues:[{id:'c',mediaId:'v',volume:250,fadeIn:1.234,fadeOut:99,tracks:[{id:'t',mediaId:'a',keepOnFade:1}]},{id:'d',mediaId:'v'}]},'.');
 assert.deepEqual([p.cues[0].volume,p.cues[0].fadeIn,p.cues[0].fadeOut,p.cues[0].tracks[0].keepOnFade],[200,1.23,30,true]);
 assert.deepEqual([p.cues[1].volume,p.cues[1].fadeIn,p.cues[1].fadeOut],[100,0,0]);
});
test('per-cue zoom and position are validated (v0.15.4)',()=>{
 const p=normalizeProject({schema:'raon-player/1',media:[{id:'v',path:'a.mp4',kind:'video'}],cues:[{id:'c',mediaId:'v',zoom:999,x:12.6,y:-99999},{id:'d',mediaId:'v'}]},'.');
 assert.deepEqual([p.cues[0].zoom,p.cues[0].x,p.cues[0].y],[400,13,-16384]);assert.deepEqual([p.cues[1].zoom,p.cues[1].x,p.cues[1].y],[100,0,0]);
});
test('cue BGM volume and track volume up to 200 % (v0.15.5)',()=>{
 const p=normalizeProject({schema:'raon-player/1',media:[{id:'v',path:'a.mp4',kind:'video'},{id:'a',path:'b.wav',kind:'audio'}],cues:[{id:'c',mediaId:'v',trackVolume:250,tracks:[{id:'t',mediaId:'a',volume:3}]},{id:'d',mediaId:'v',tracks:[{id:'u',mediaId:'a',volume:1.5}]}]},'.');
 assert.deepEqual([p.cues[0].trackVolume,p.cues[0].tracks[0].volume,p.cues[1].trackVolume,p.cues[1].tracks[0].volume],[200,2,100,1.5]);
});
