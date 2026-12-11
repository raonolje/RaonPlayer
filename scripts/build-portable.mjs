// Portable Windows build of RaonPlayer, equivalent to the npm "package" script
// (electron-packager), using only modules already in the project's node_modules.
// Usage: npm run package:portable   (or node scripts/build-portable.mjs [projectDir] [outParentDir])
// npm run package (electron-packager) exits silently on Node 26 while unzipping Electron.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
const project=path.resolve(process.argv[2]||'.');
const outParent=path.resolve(process.argv[3]||path.join(project,'..','player-windows-v'+JSON.parse(fs.readFileSync(path.join(project,'package.json'),'utf8')).version.split('.').slice(0,2).join('.')));
const mod=rel=>import(pathToFileURL(path.join(project,'node_modules',rel)).href);
const asar=await mod('@electron/asar/lib/asar.js');
const {Data,NtExecutable,NtExecutableResource,Resource}=await mod('resedit/dist/index.js');
const pkg=JSON.parse(fs.readFileSync(path.join(project,'package.json'),'utf8'));
const out=path.join(outParent,'RaonLocalPlayer-win32-x64');
fs.rmSync(out,{recursive:true,force:true});fs.mkdirSync(outParent,{recursive:true});
// 1. Electron runtime (same version the app is developed against).
fs.cpSync(path.join(project,'node_modules','electron','dist'),out,{recursive:true});
fs.renameSync(path.join(out,'electron.exe'),path.join(out,'RaonLocalPlayer.exe'));
fs.rmSync(path.join(out,'resources','default_app.asar'),{force:true});
// 2. App payload: package.json + src (no tests, no node_modules: the app has no runtime deps).
const stage=fs.mkdtempSync(path.join(os.tmpdir(),'raon-stage-'));
const {devDependencies,scripts,...runtimePkg}=pkg;
fs.writeFileSync(path.join(stage,'package.json'),JSON.stringify(runtimePkg,null,2));
fs.cpSync(path.join(project,'src'),path.join(stage,'src'),{recursive:true});
await asar.createPackageWithOptions(stage,path.join(out,'resources','app.asar'),{unpackDir:'src/demo'});
fs.rmSync(stage,{recursive:true,force:true});
// 3. Exe icon + version info (what electron-packager does with resedit).
const exePath=path.join(out,'RaonLocalPlayer.exe');
const exe=NtExecutable.from(fs.readFileSync(exePath)),res=NtExecutableResource.from(exe);
const groups=Resource.IconGroupEntry.fromEntries(res.entries);
const icon=Data.IconFile.from(fs.readFileSync(path.join(project,'src','assets','raon-player.ico')));
Resource.IconGroupEntry.replaceIconsForResource(res.entries,groups[0].id,groups[0].lang,icon.icons.map(i=>i.data));
const vi=Resource.VersionInfo.fromEntries(res.entries)[0],ver=pkg.version.split('.').map(Number);
vi.setFileVersion(...ver,0);vi.setProductVersion(...ver,0);
vi.setStringValues(vi.getAllLanguagesForStringValues()[0],{FileDescription:pkg.productName,ProductName:pkg.productName,InternalName:'RaonLocalPlayer',OriginalFilename:'RaonLocalPlayer.exe',FileVersion:pkg.version,ProductVersion:pkg.version});
vi.outputToResourceEntries(res.entries);res.outputResource(exe);fs.writeFileSync(exePath,Buffer.from(exe.generate()));
// 4. FFmpeg / FFprobe next to the app (resources/ffmpeg), so the show PC needs no separate install.
//    Source: FFMPEG_DIR (folder with ffmpeg.exe + ffprobe.exe), C:/ffmpeg/bin, or the ones on PATH.
const {execFileSync}=await import('node:child_process');
const findBin=()=>{const dirs=[process.env.FFMPEG_DIR,'C:/ffmpeg/bin'].filter(Boolean);for(const d of dirs)if(fs.existsSync(path.join(d,'ffmpeg.exe'))&&fs.existsSync(path.join(d,'ffprobe.exe')))return d;
 try{const p=execFileSync('where',['ffmpeg'],{encoding:'utf8'}).split(/\r?\n/).find(l=>l.toLowerCase().endsWith('ffmpeg.exe'));if(p&&fs.existsSync(path.join(path.dirname(p),'ffprobe.exe')))return path.dirname(p);}catch{}return null;};
const ffDir=findBin(),ffOut=path.join(out,'resources','ffmpeg');
if(ffDir){fs.mkdirSync(ffOut,{recursive:true});for(const f of ['ffmpeg.exe','ffprobe.exe'])fs.copyFileSync(path.join(ffDir,f),path.join(ffOut,f));
 for(const f of ['LICENSE','README.txt']){const src=path.join(ffDir,'..',f);if(fs.existsSync(src))fs.copyFileSync(src,path.join(ffOut,'FFmpeg-'+f+(f==='LICENSE'?'.txt':'')));}}
else console.warn('FFmpeg not found (set FFMPEG_DIR): build has no bundled FFmpeg.');
const unpacked=path.join(out,'resources','app.asar.unpacked','src','demo');
console.log(JSON.stringify({out,exe:exePath,demoUnpacked:fs.existsSync(unpacked)&&fs.readdirSync(unpacked).length,asarFiles:asar.listPackage(path.join(out,'resources','app.asar')).length,ffmpeg:ffDir?ffOut:null}));
