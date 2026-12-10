// One AudioContext for the playback process. Every source (loop PCM, once-mode
// video audio, BGM, channel test) goes through it so a single device selection
// and a single channel configuration apply to everything.
//
// 5.1: the destination is opened with min(6, device max) discrete channels
// using the "speakers" interpretation. A 5.1 source passes through 1:1
// (L R C LFE SL SR); stereo sources stay on L/R only. If Windows has the
// device configured as stereo, maxChannelCount is 2 and 5.1 is downmixed —
// the operator UI shows that as a warning.
let context=null,sinkError=null;
const listeners=new Set();
function configure(){
 const d=context.destination,n=Math.max(1,Math.min(6,d.maxChannelCount||2));
 d.channelCount=n;d.channelCountMode='explicit';d.channelInterpretation='speakers';
}
export function audioContext(){
 if(!context){
  context=new AudioContext({sampleRate:48000});configure();
  context.addEventListener?.('sinkchange',()=>{configure();for(const f of listeners)f();});
 }
 return context;
}
export const onAudioChange=f=>{listeners.add(f);return ()=>listeners.delete(f);};
export async function setAudioSink(id){
 const c=audioContext();
 if(typeof c.setSinkId!=='function')throw new Error('이 실행 환경은 오디오 장치 선택을 지원하지 않습니다.');
 try{await c.setSinkId(id||'');sinkError=null;}catch(e){sinkError=e.message;throw new Error('오디오 장치를 열지 못했습니다: '+e.message);}
 configure();for(const f of listeners)f();
 return audioInfo();
}
export async function audioDevices(){
 const list=await navigator.mediaDevices.enumerateDevices();
 return list.filter(d=>d.kind==='audiooutput'&&d.deviceId!=='default'&&d.deviceId!=='communications').map((d,i)=>({id:d.deviceId,label:d.label||`출력 장치 ${i+1}`}));
}
export function audioInfo(){
 if(!context)return null;const d=context.destination;
 return {maxChannelCount:d.maxChannelCount,channelCount:d.channelCount,sampleRate:context.sampleRate,state:context.state,sinkId:typeof context.sinkId==='string'?context.sinkId:'',sinkError,baseLatency:context.baseLatency,outputLatency:context.outputLatency};
}
// Short tone per speaker in 5.1 order so the operator can verify routing.
// LFE gets a low tone; the rest a 1 kHz-ish beep at moderate level.
export const CHANNEL_NAMES=['L · 왼쪽','R · 오른쪽','C · 센터','LFE · 우퍼','SL · 왼쪽 서라운드','SR · 오른쪽 서라운드'];
let testing=null;
export async function channelTest(onChannel=()=>{}){
 const c=audioContext();await c.resume();
 if(testing)testing.cancel();
 const n=c.destination.channelCount,merger=c.createChannelMerger(6);merger.channelInterpretation='discrete';
 merger.connect(c.destination);
 let cancelled=false;const nodes=[];
 testing={cancel(){cancelled=true;for(const o of nodes){try{o.stop();}catch{}}}};
 try{
  for(let ch=0;ch<6;ch++){
   if(cancelled)break;onChannel(ch,n);
   const osc=c.createOscillator(),g=c.createGain(),t=c.currentTime+.05;nodes.push(osc);
   osc.frequency.value=ch===3?60:ch<2?880:ch===2?660:ch===4?520:440;
   g.gain.setValueAtTime(0,t);g.gain.linearRampToValueAtTime(ch===3?.5:.25,t+.03);g.gain.setValueAtTime(ch===3?.5:.25,t+.9);g.gain.linearRampToValueAtTime(0,t+1);
   osc.connect(g).connect(merger,0,ch);osc.start(t);osc.stop(t+1.05);
   await new Promise(r=>setTimeout(r,1250));
  }
 }finally{merger.disconnect();testing=null;}
 return !cancelled;
}
