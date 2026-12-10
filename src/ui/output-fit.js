// How the PGM canvas is mapped onto a standalone output window / monitor
// (for the LED wall: the LED processor's input). Pure functions, unit-tested.
export const OUTPUT_FITS=[
 ['contain','FIT · 가운데 (검은 여백)'],
 ['contain-topleft','FIT · 왼쪽 위 붙임 (검은 여백은 오른쪽·아래)'],
 ['stretch','STRETCH · 늘려 채움 (비율 무시)'],
 ['cover','FILL · 잘라 채움 (넘치는 부분 잘림)'],
];
export const OUTPUT_FIT_LABELS=Object.fromEntries(OUTPUT_FITS.map(([v,l])=>[v,l.split(' (')[0]]));
export const normalizeOutputFit=fit=>OUTPUT_FITS.some(([v])=>v===fit)?fit:'contain';

// Where the canvas (src) lands inside the output (dst), in output pixels.
export function outputFitRect(src,dst,fit){
 fit=normalizeOutputFit(fit);const sw=Math.max(1,src.width),sh=Math.max(1,src.height),dw=Math.max(1,dst.width),dh=Math.max(1,dst.height);
 if(fit==='stretch')return {x:0,y:0,width:dw,height:dh,scaleX:dw/sw,scaleY:dh/sh};
 const s=fit==='cover'?Math.max(dw/sw,dh/sh):Math.min(dw/sw,dh/sh),width=sw*s,height=sh*s;
 return fit==='contain-topleft'?{x:0,y:0,width,height,scaleX:s,scaleY:s}:{x:(dw-width)/2,y:(dh-height)/2,width,height,scaleX:s,scaleY:s};
}

// Compositor layer (centre-relative offset, see Compositor.render) for one output.
export function outputFitLayer(src,dst,fit){
 fit=normalizeOutputFit(fit);const r=outputFitRect(src,dst,fit);
 return {enabled:true,opacity:1,fit:fit==='contain-topleft'?'contain':fit,scale:1,x:r.x+r.width/2-dst.width/2,y:r.y+r.height/2-dst.height/2};
}

// One-line Korean summary for the settings dialog.
export function describeOutputFit(src,dst,fit){
 const r=outputFitRect(src,dst,fit),pct=v=>(v*100).toFixed(1)+'%',ratio=(w,h)=>(w/h).toFixed(2)+':1';
 const head=`캔버스 ${src.width}×${src.height} (${ratio(src.width,src.height)}) → 출력 ${dst.width}×${dst.height} (${ratio(dst.width,dst.height)})`;
 if(normalizeOutputFit(fit)==='stretch')return `${head} · 가로 ${pct(r.scaleX)} / 세로 ${pct(r.scaleY)} ${Math.abs(r.scaleX-r.scaleY)<1e-9?'(비율 같음)':'(비율 바뀜)'}`;
 const used=`${Math.round(r.width)}×${Math.round(r.height)} (${pct(r.scaleX)})`;
 if(normalizeOutputFit(fit)==='cover'){const cw=Math.max(0,(r.width-dst.width)/r.scaleX),ch=Math.max(0,(r.height-dst.height)/r.scaleY);return `${head} · ${used} · 잘림: 캔버스 ${cw?`가로 ${Math.round(cw)}px`:`세로 ${Math.round(ch)}px`}`;}
 const bx=Math.round(dst.width-r.width),by=Math.round(dst.height-r.height);
 return `${head} · ${used} · 검은 여백 ${bx>0?`가로 ${bx}px`:by>0?`세로 ${by}px`:'없음'}`;
}
