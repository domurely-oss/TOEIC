// Browser-only speech-to-text: no API key or server-side secret.
// Local, browser-side EN -> ZH translation. No transcript text is sent to a translation API.
const AUTO_TRANSLATE_KEY='toeic_auto_translate_zh_v1';
try{$('autoTranslateChinese').checked=localStorage.getItem(AUTO_TRANSLATE_KEY)!=='false'}catch{$('autoTranslateChinese').checked=true}
$('autoTranslateChinese').onchange=()=>{try{localStorage.setItem(AUTO_TRANSLATE_KEY,String($('autoTranslateChinese').checked))}catch{}};
let translator=null,translationLoading=null,translationBusy=false,zhConverter=null,converterAttempted=false;
function translateNote(message){$('translateStatus').textContent=message;console.info('[TOEIC Translate]',message)}
async function loadTranslator(){
 if(translator)return translator;
 if(!translationLoading)translationLoading=(async()=>{
  translateNote('正在準備英文→中文翻譯模型，初次使用須下載模型，請保持網路連線…');
  // MarianMT/OPUS model uses the proven Transformers.js v2 translation pipeline.
  const {pipeline,env}=await import('https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/+esm');
  env.allowLocalModels=false;
  return pipeline('translation','Xenova/opus-mt-en-zh',{progress_callback:p=>{
   if(p.status==='progress'&&Number.isFinite(p.progress))translateNote('正在下載翻譯模型：'+Math.round(p.progress)+'%');
  }});
 })().catch(err=>{translationLoading=null;throw err});
 translator=await translationLoading;
 return translator;
}
async function getTraditionalConverter(){
 if(converterAttempted)return zhConverter;
 converterAttempted=true;
 try{
  const lib=await import('https://cdn.jsdelivr.net/npm/opencc-js@1.0.5/+esm');
  const factory=lib.Converter||lib.default?.Converter;
  if(typeof factory==='function')zhConverter=factory({from:'cn',to:'tw'});
 }catch(e){console.warn('[TOEIC Translate] 繁體轉換程式載入失敗',e)}
 return zhConverter;
}
function translationChunks(source){
 // Small chunks avoid exceeding Marian's input token limit on long transcripts.
 const normalized=String(source||'').replace(/\r\n?/g,'\n').trim();
 const sentences=normalized.match(/[^.!?\n]+(?:[.!?]+|\n|$)/g)||[normalized];
 const chunks=[];let pending='';
 const push=()=>{if(pending.trim())chunks.push(pending.trim());pending=''};
 for(const sentence of sentences){
  const words=sentence.trim().split(/\s+/).filter(Boolean);
  if(!words.length)continue;
  for(let i=0;i<words.length;i+=65){
   let part=words.slice(i,i+65).join(' ');
   if(pending&&(pending+' '+part).length>350)push();
   pending+=(pending?' ':'')+part;
   if(pending.length>=300)push();
  }
 }
 push();return chunks;
}
async function translateTrack(t,{automatic=false}={}){
 if(translationBusy){translateNote('翻譯正在進行，請完成後再試。');return false}
 const english=String(t?.englishText||'').trim();
 if(!english){translateNote('沒有英文逐字稿，請先辨識或輸入英文文字。');return false}
 if(automatic&&String(t.chineseText||'').trim()){
  translateNote('已有中文翻譯，為避免覆蓋已編輯內容，本次保留原文。可按「重新翻譯成中文」更新。');
  return false;
 }
 if(!automatic&&String(t.chineseText||'').trim()&&!confirm('重新翻譯會取代這份教材原有的中文翻譯，確定繼續？'))return false;
 translationBusy=true;$('translateEnglish').disabled=true;
 const prior=$('translateEnglish').textContent;$('translateEnglish').textContent='⏳ 翻譯中…';
 try{
  const model=await loadTranslator();
  const chunks=translationChunks(english);
  if(!chunks.length)throw Error('沒有可翻譯的英文內容');
  const translated=[];
  for(let i=0;i<chunks.length;i++){
   translateNote('正在翻譯英文逐字稿：'+(i+1)+' / '+chunks.length+' 段…');
   const output=await model(chunks[i],{max_new_tokens:256});
   const value=String((Array.isArray(output)?output[0]:output)?.translation_text||'').trim();
   if(!value)throw Error('第 '+(i+1)+' 段翻譯結果為空白');
   translated.push(value);
  }
  let chinese=translated.join('\n');
  const convert=await getTraditionalConverter();
  if(convert)chinese=convert(chinese);
  t.chineseText=chinese;
  if(currentId===t.id)$('chineseText').value=chinese;
  save();
  translateNote(convert?'✅ 已完成繁體中文翻譯並儲存至瀏覽器。請核對內容。':'⚠ 中文翻譯已完成，但繁體字轉換元件載入失敗，可能包含簡體字；請檢查網路後再翻譯。');
  return true;
 }catch(e){translateNote('❌ 自動翻譯失敗：'+(e?.message||String(e))+'。英文逐字稿仍已保留，可稍後按「重新翻譯成中文」。');return false}
 finally{translationBusy=false;$('translateEnglish').disabled=false;$('translateEnglish').textContent=prior}
}
$('translateEnglish').onclick=async()=>{
 const t=get();if(!t){translateNote('請先選擇教材。');return}
 t.englishText=$('englishText').value;t.chineseText=$('chineseText').value;save();
 const translated=await translateTrack(t);
 if(translated&&t.type==='cloud'&&$('autoUploadTranscript').checked){
  $('transcriptStatus').textContent='翻譯完成，正在嘗試儲存至 Google Drive…';
  await saveTranscriptToDrive({automatic:true,target:t});
 }
};


// ===== 英文語音辨識（瀏覽器端 Whisper） =====
// 強化項目：WebGPU 加速（自動退回 CPU）、靜音點分段＋逐段進度與取消、音量正規化、
// 靜音段跳過、重複幻覺清理、時間軸（點選跳播）、SRT 匯出、音檔解碼快取、A–B 區間帶入。
const ASR_PREF_KEY='toeic_asr_pref_v2';
const SR=16000,CHUNK_MAX=29,CHUNK_MIN=18,FRAME=SR/10;
const asrReview=document.createElement('div');asrReview.id='asrReview';
asrReview.innerHTML=`<div class="asr-opts"><div><label for="asrModel">辨識模型</label><select id="asrModel"><option value="tiny.en">快速：Whisper Tiny（約 40 MB）</option><option value="base.en" selected>標準：Whisper Base（約 80 MB，預設）</option><option value="small.en">高準確：Whisper Small（約 250 MB，較慢）</option></select></div><div><label for="asrDevice">運算方式</label><select id="asrDevice"><option value="auto" selected>自動（支援時使用 WebGPU 加速）</option><option value="wasm">僅 CPU（相容性最佳）</option></select></div></div>
<div class="asr-progress hidden" id="asrProgressWrap"><div class="progress"><span id="asrProgressBar"></span></div><button type="button" class="danger smallbtn" id="asrCancel">✕ 取消辨識</button></div>
<details><summary>指定時間區間重新辨識</summary><p>區間結果獨立顯示，不會直接覆蓋原稿。可先播放原音，再人工比對。</p><div class="asr-range"><label>開始（分:秒）<input id="asrStart" value="00:00" inputmode="numeric"></label><label>結束（分:秒）<input id="asrEnd" value="00:30" inputmode="numeric"></label></div><div class="row"><button class="secondary smallbtn" id="asrUseAB" type="button">帶入 A–B 區間</button><button class="secondary smallbtn" id="asrUseNow" type="button">從目前播放位置起 30 秒</button></div><button id="asrRange" type="button">辨識指定區間</button></details>
<details id="asrTimelinePanel"><summary>🕒 時間軸（點選句子跳至該處播放）</summary><p id="asrTimelineInfo">完成辨識後，會在此列出每句的時間點。</p><div id="asrTimeline" class="asr-timeline" role="list"></div><div class="row"><button class="secondary smallbtn" id="asrSrt" type="button">下載 SRT 字幕</button></div></details>
<details id="asrResultPanel" class="hidden"><summary>辨識結果／原稿備份</summary><p id="asrResultInfo"></p><label for="asrCandidate">本次辨識結果（可編輯後複製）</label><textarea id="asrCandidate" rows="8"></textarea><div class="row"><button class="secondary" id="asrApply" type="button">以此結果取代英文逐字稿</button><button id="asrDownload" type="button">下載本次辨識 TXT</button></div><label for="asrBackup">辨識前的原稿</label><textarea id="asrBackup" rows="5" readonly></textarea><p>備份僅保留到下一次辨識或關閉此頁；重要內容請先複製保存。辨識結果仍需對照原音核對。</p></details>`;
$('asrStatus').after(asrReview);

try{const p=JSON.parse(localStorage.getItem(ASR_PREF_KEY)||'{}');
 if([...$('asrModel').options].some(o=>o.value===p.model))$('asrModel').value=p.model;
 if(p.device==='wasm'||p.device==='auto')$('asrDevice').value=p.device;}catch{}
function saveAsrPref(){try{localStorage.setItem(ASR_PREF_KEY,JSON.stringify({model:$('asrModel').value,device:$('asrDevice').value}))}catch{}}
$('asrModel').onchange=saveAsrPref;$('asrDevice').onchange=saveAsrPref;

// ---------- 小工具 ----------
function asrNote(msg){$('asrStatus').textContent=msg;console.info('[TOEIC ASR]',msg)}
function clock(sec,ms=false){sec=Math.max(0,sec||0);const h=Math.floor(sec/3600),m=Math.floor(sec%3600/60),s=Math.floor(sec%60);const base=(h?String(h).padStart(2,'0')+':':'')+String(m).padStart(2,'0')+':'+String(s).padStart(2,'0');return ms?base+','+String(Math.round(sec%1*1000)%1000).padStart(3,'0'):base}
function asrTime(value){
 const parts=String(value).trim().split(':');
 if(!parts.length||parts.length>3||parts.some(x=>!/^\d+(?:\.\d+)?$/.test(x)))throw Error('時間請輸入秒數或分:秒，例如 00:26');
 if(parts.length>1&&parts.slice(1).some(x=>Number(x)>=60))throw Error('分:秒格式中的秒數須小於 60');
 return parts.reduce((total,n)=>total*60+Number(n),0);
}
function asrBounds(length,start,end){
 const duration=length/SR;
 if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<=start||start>=duration||end>duration+0.1)throw Error('請輸入音檔長度內的有效起迄時間（音檔長 '+clock(duration)+'）');
 return [Math.floor(start*SR),Math.min(length,Math.ceil(end*SR))];
}
function lockASR(locked){for(const id of ['transcribeAudio','prepareWhisper','asrRange','asrModel','asrDevice','asrUseAB','asrUseNow'])$(id).disabled=locked}
function showProgress(on,pct=0){$('asrProgressWrap').classList.toggle('hidden',!on);$('asrProgressBar').style.width=Math.round(pct)+'%'}
// 辨識結果／原稿備份依教材分開保存（僅存於記憶體），切換教材時只顯示該教材自己的結果
const asrResults=new Map();
function syncASRResultPanel(){
 const r=asrResults.get(currentId),panel=$('asrResultPanel');
 panel.classList.toggle('hidden',!r);
 $('asrCandidate').value=r?.candidate||'';$('asrBackup').value=r?.backup||'';$('asrResultInfo').textContent=r?.info||'';
 if(!r)panel.open=false;
}
function setASRResult(t,patch,open=false){
 const r=Object.assign(asrResults.get(t.id)||{candidate:'',backup:'',info:t.title},patch);asrResults.set(t.id,r);
 if(currentId===t.id){syncASRResultPanel();if(open)$('asrResultPanel').open=true}
}
function showASRResult(t,value,description){setASRResult(t,{candidate:value,info:t.title+' · '+description},true)}
$('asrCandidate').addEventListener('input',()=>{const r=asrResults.get(currentId);if(r)r.candidate=$('asrCandidate').value});
function downloadText(name,text){const url=URL.createObjectURL(new Blob(['﻿'+text],{type:'text/plain;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),2000)}
function safeName(t){return String(t?.title||'ASR').replace(/\.[a-z0-9]{2,4}$/i,'').replace(/[\\/:*?"<>|]+/g,'_').slice(0,80)||'ASR'}
let wakeLock=null;
async function holdScreen(on){try{if(on&&!wakeLock&&navigator.wakeLock)wakeLock=await navigator.wakeLock.request('screen');else if(!on&&wakeLock){await wakeLock.release();wakeLock=null}}catch{wakeLock=null}}

// ---------- 模型載入（WebGPU 優先，失敗自動退回 CPU） ----------
let whisperPipeline=null,whisperKey='',whisperLoading=null,whisperDevice='',asrBusy=false,asrCancel=false;
async function hasWebGPU(){try{return !!(navigator.gpu&&await navigator.gpu.requestAdapter())}catch{return false}}
async function loadPipeline(name,device){
 const {pipeline,env}=await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/+esm');
 env.allowLocalModels=false;
 const files=new Map();
 return pipeline('automatic-speech-recognition','onnx-community/whisper-'+name,{
  device,
  dtype:device==='webgpu'?{encoder_model:'fp32',decoder_model_merged:'q4'}:'q8',
  progress_callback:p=>{
   if(p.status==='progress'&&p.file&&Number.isFinite(p.total)){files.set(p.file,[p.loaded||0,p.total]);let l=0,tot=0;for(const [a,b] of files.values()){l+=a;tot+=b}asrNote('正在下載語音模型（'+name+'）：'+(tot?Math.round(l/tot*100):0)+'%，共 '+(tot/1048576).toFixed(0)+' MB');}
   else if(p.status==='ready')asrNote('模型下載完成，正在初始化（'+(device==='webgpu'?'WebGPU 加速':'CPU')+'）…');
  }});
}
async function getWhisper(){
 const name=$('asrModel').value,pref=$('asrDevice').value;
 const device=pref==='wasm'?'wasm':(await hasWebGPU()?'webgpu':'wasm');
 const key=name+'|'+device;
 if(whisperPipeline&&whisperKey===key)return whisperPipeline;
 if(whisperLoading&&whisperKey===key)return whisperLoading;
 if(whisperPipeline){try{await whisperPipeline.dispose()}catch{}whisperPipeline=null}
 whisperKey=key;
 asrNote('正在下載／初始化英文 Whisper 模型；第一次使用需要網路及較長時間…');
 whisperLoading=(async()=>{
  try{const p=await loadPipeline(name,device);whisperDevice=device;return p}
  catch(e){
   if(device!=='webgpu')throw e;
   console.warn('[TOEIC ASR] WebGPU 初始化失敗，改用 CPU',e);
   asrNote('此裝置的 WebGPU 無法使用，改用 CPU 模式…');
   whisperKey=name+'|wasm';const p=await loadPipeline(name,'wasm');whisperDevice='wasm';return p;
  }
 })();
 try{whisperPipeline=await whisperLoading;return whisperPipeline}
 catch(e){whisperKey='';throw e}
 finally{whisperLoading=null}
}
function engineLabel(){return whisperKey.split('|')[0]+'／'+(whisperDevice==='webgpu'?'WebGPU':'CPU')}

// ---------- 音檔取得、解碼、前處理 ----------
let audioCache={id:null,samples:null};
async function transcriptionBytes(t){
 if(t.type==='cloud'){
  // 目前播放中的雲端音檔已下載過，直接重用，免重複下載。
  if(currentId===t.id&&typeof cloudBlobUrl==='string'&&cloudBlobUrl){try{const r=await fetch(cloudBlobUrl);if(r.ok)return await r.arrayBuffer()}catch{}}
  if(!accessToken)throw Error('請先登入 Google，取得讀取音檔的授權。');
  const res=await driveFetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(t.fileId)+'?alt=media');
  return await res.arrayBuffer();
 }
 if(t.type==='local'){const res=await fetch(t.src);if(!res.ok)throw Error('無法讀取本機音檔');return await res.arrayBuffer()}
 throw Error('Google Drive 分享連結無法直接辨識；請使用 API 同步的音檔或本機音檔。');
}
function toMono(buf){
 const n=buf.numberOfChannels,len=buf.length;if(n===1)return buf.getChannelData(0).slice();
 const out=new Float32Array(len);for(let c=0;c<n;c++){const d=buf.getChannelData(c);for(let i=0;i<len;i++)out[i]+=d[i]/n}return out;
}
async function decode16k(buffer){
 let decoded;
 try{decoded=await new OfflineAudioContext(1,1,SR).decodeAudioData(buffer.slice(0))}// 直接解碼成 16 kHz，較省記憶體
 catch{
  const ctx=new (window.AudioContext||window.webkitAudioContext)();
  try{const raw=await ctx.decodeAudioData(buffer);const off=new OfflineAudioContext(1,Math.ceil(raw.duration*SR),SR);const s=off.createBufferSource();s.buffer=raw;s.connect(off.destination);s.start(0);decoded=await off.startRendering()}
  finally{await ctx.close()}
 }
 if(decoded.duration>1800)throw Error('為避免瀏覽器記憶體不足，目前每次支援最長 30 分鐘的音檔。');
 return normalize(decoded.sampleRate===SR?toMono(decoded):await resample(decoded));
}
async function resample(buf){const off=new OfflineAudioContext(1,Math.ceil(buf.duration*SR),SR);const s=off.createBufferSource();s.buffer=buf;s.connect(off.destination);s.start(0);return (await off.startRendering()).getChannelData(0).slice()}
function normalize(x){
 // 去除直流偏移並將音量拉到接近滿刻度（最多放大 8 倍），改善小聲錄音的辨識率。
 let mean=0;for(let i=0;i<x.length;i++)mean+=x[i];mean/=x.length||1;
 let peak=0;for(let i=0;i<x.length;i++){x[i]-=mean;const a=Math.abs(x[i]);if(a>peak)peak=a}
 const gain=peak>0?Math.min(8,0.95/peak):1;if(gain!==1)for(let i=0;i<x.length;i++)x[i]*=gain;
 return x;
}
async function getSamples(t){
 if(audioCache.id===t.id&&audioCache.samples)return audioCache.samples;
 asrNote('正在取得並解碼音檔…');
 const samples=await decode16k(await transcriptionBytes(t));
 audioCache={id:t.id,samples};return samples;
}
function frameEnergy(x){const n=Math.ceil(x.length/FRAME),e=new Float32Array(n);for(let f=0;f<n;f++){let s=0;const a=f*FRAME,b=Math.min(x.length,a+FRAME);for(let i=a;i<b;i++)s+=x[i]*x[i];e[f]=Math.sqrt(s/Math.max(1,b-a))}return e}
function splitAtSilence(x){
 // 在 18～29 秒之間找最安靜的位置切段，避免把單字切斷；並標記幾乎無聲的段落以跳過（減少幻覺）。
 const e=frameEnergy(x),chunks=[];let pos=0;
 while(pos<x.length){
  let end=x.length;
  if(x.length-pos>CHUNK_MAX*SR){
   const f0=Math.floor((pos+CHUNK_MIN*SR)/FRAME),f1=Math.floor((pos+CHUNK_MAX*SR)/FRAME);
   let best=f1,bv=Infinity;for(let f=f0;f<=f1&&f<e.length;f++){const v=e[f]+(e[f-1]||0)+(e[f+1]||0);if(v<bv){bv=v;best=f}}
   end=Math.min(x.length,best*FRAME+FRAME/2);
  }
  const fa=Math.floor(pos/FRAME),fb=Math.ceil(end/FRAME);let loud=0;for(let f=fa;f<fb;f++)if(e[f]>0.02)loud++;
  chunks.push({start:pos,end,silent:loud<3});pos=end;
 }
 return chunks;
}

// ---------- 文字清理 ----------
function cleanText(s){
 return String(s||'')
  .replace(/\[(?:music|blank_audio|silence|applause|laughter|noise|inaudible)[^\]]*\]|\((?:music|applause|laughter|silence|inaudible)[^)]*\)|[♪♫]+/gi,' ')
  .replace(/\b(.{3,60}?)(?:[\s,.]+\1\b){2,}/gi,'$1')   // 同一片語連續重複 3 次以上 → 保留一次
  .replace(/\s+([,.!?;:])/g,'$1').replace(/\s{2,}/g,' ').trim();
}
function mergeSegments(segs){
 const out=[];
 for(const s of segs){
  const text=cleanText(s.text);if(!text)continue;
  const prev=out[out.length-1];
  if(prev&&prev.text.toLowerCase()===text.toLowerCase())continue; // 跨段重複
  // 句子未結束且間隔很短 → 併入上一句，讓每行較完整
  if(prev&&!/[.!?]["']?$/.test(prev.text)&&s.s-prev.e<0.8&&(prev.text+' '+text).length<220){prev.text+=' '+text;prev.e=s.e;continue}
  out.push({s:+s.s.toFixed(2),e:+s.e.toFixed(2),text});
 }
 return out;
}

// ---------- 核心辨識流程 ----------
async function recognize(t,samples,offsetSec=0){
 const model=await getWhisper();
 const chunks=splitAtSilence(samples),segs=[],t0=performance.now();
 const total=chunks.length;let doneAudio=0;const totalAudio=samples.length/SR;
 showProgress(true,0);
 for(let i=0;i<total;i++){
  if(asrCancel)throw Error('已取消辨識');
  const c=chunks[i],cs=c.start/SR,ce=c.end/SR;
  if(!c.silent){
   const elapsed=(performance.now()-t0)/1000;
   const eta=doneAudio>0?elapsed/doneAudio*(totalAudio-doneAudio):NaN;
   asrNote('辨識中（'+engineLabel()+'）：第 '+(i+1)+' / '+total+' 段，已用 '+clock(elapsed)+(Number.isFinite(eta)?'，預估剩餘 '+clock(eta):'')+'。請保持頁面開啟。');
   const r=await model(samples.subarray(c.start,c.end),{return_timestamps:true});
   const parts=Array.isArray(r?.chunks)&&r.chunks.length?r.chunks:[{timestamp:[0,ce-cs],text:r?.text||''}];
   for(const p of parts){
    const a=Number(p.timestamp?.[0]),b=Number(p.timestamp?.[1]);
    const s=cs+(Number.isFinite(a)?a:0),e=cs+(Number.isFinite(b)?Math.min(b,ce-cs):ce-cs);
    segs.push({s:s+offsetSec,e:Math.max(s,e)+offsetSec,text:p.text});
   }
   setASRResult(t,{candidate:mergeSegments(segs).map(x=>x.text).join('\n')});
  }
  doneAudio=ce;showProgress(true,(i+1)/total*100);
 }
 const merged=mergeSegments(segs);
 if(!merged.length)throw Error('辨識結果為空白，請檢查音檔是否有人聲。');
 return {segments:merged,text:merged.map(x=>x.text).join('\n'),seconds:(performance.now()-t0)/1000};
}
async function runASR(task){
 if(asrBusy)return;
 asrBusy=true;asrCancel=false;lockASR(true);await holdScreen(true);
 try{await task()}
 catch(e){asrNote((asrCancel?'⏹ ':'❌ ')+(e?.message||String(e))+(asrCancel?'。原稿未變更。':'。原稿未變更，可改用 TXT / SRT 字幕匯入。'))}
 finally{asrBusy=false;asrCancel=false;lockASR(false);showProgress(false);await holdScreen(false)}
}
$('asrCancel').onclick=()=>{if(asrBusy){asrCancel=true;asrNote('正在取消，目前這一段完成後停止…')}};
window.addEventListener('error',e=>{if(asrBusy)asrNote('語音辨識發生錯誤：'+e.message)});

$('prepareWhisper').onclick=()=>runASR(async()=>{
 const btn=$('prepareWhisper'),label=btn.textContent;btn.textContent='⏳ 正在準備模型…';
 try{asrNote('正在連線至 jsDelivr / Hugging Face 下載模型…');await getWhisper();asrNote('✅ 模型已準備完成（'+engineLabel()+'），可以開始產生逐字稿。')}
 catch(e){throw Error('模型載入失敗：'+(e?.message||String(e))+'。請檢查網路是否可連線 jsDelivr / Hugging Face')}
 finally{btn.textContent=label}
});

$('transcribeAudio').onclick=()=>{
 const t=get();if(!t){asrNote('請先在教材清單選擇音檔。');return}
 if(asrBusy)return;
 if(t.englishText&&!confirm('已有英文逐字稿。確定以語音辨識結果覆蓋原有內容？（原稿會備份在下方「辨識結果／原稿備份」）'))return;
 const originalText=String(t.englishText||'');setASRResult(t,{candidate:'',backup:originalText,info:t.title+' · 辨識中…'});
 const btn=$('transcribeAudio'),label=btn.textContent;
 runASR(async()=>{
  btn.textContent='⏳ 正在產生逐字稿…';
  try{
   const samples=await getSamples(t);
   const {segments,text,seconds}=await recognize(t,samples);
   showASRResult(t,text,'完整音檔辨識／'+engineLabel()+'／耗時 '+clock(seconds));
   if(String(t.englishText||'')!==originalText){asrNote('辨識期間原稿已有修改，已保留原稿；新結果顯示在下方供比對。');return}
   t.englishText=text;t.asrSegments=segments;save();
   if(currentId===t.id){$('englishText').value=text;renderTimeline()}
   asrNote('✅ 辨識完成（'+segments.length+' 句，耗時 '+clock(seconds)+'）：已保存至瀏覽器，可在「時間軸」點句跳播核對。');
   if($('autoTranslateChinese').checked)await translateTrack(t,{automatic:true});
   else translateNote('已完成英文辨識；自動翻譯已關閉，可隨時按「重新翻譯成中文」。');
   if(t.type==='cloud'&&$('autoUploadTranscript').checked){
    $('transcriptStatus').textContent='辨識完成，正在自動上傳逐字稿至 Google Drive…';
    const uploaded=await saveTranscriptToDrive({automatic:true,target:t});
    asrNote(uploaded?'✅ 英文辨識完成，並已上傳逐字稿至 Google Drive。請核對中英文內容。':'辨識完成，但尚未自動存回 Google Drive。請查看逐字稿上方提示，必要時手動儲存。');
   }
  }finally{btn.textContent=label}
 });
};

$('asrRange').onclick=()=>{
 const t=get();if(!t){asrNote('請先選擇音檔教材。');return}
 runASR(async()=>{
  setASRResult(t,{candidate:'',backup:String(t.englishText||''),info:t.title+' · 區間辨識中…'});
  const start=asrTime($('asrStart').value),end=asrTime($('asrEnd').value);
  const samples=await getSamples(t);
  const [first,last]=asrBounds(samples.length,start,end);
  const {text,seconds}=await recognize(t,samples.subarray(first,last),first/SR);
  showASRResult(t,text,clock(start)+'～'+clock(end)+'／'+engineLabel()+'／耗時 '+clock(seconds));
  asrNote('區間辨識完成，請比對下方結果與原稿；未自動覆寫或上傳。');
 });
};
$('asrUseAB').onclick=()=>{
 if(typeof A!=='number'||A===null){asrNote('尚未設定 A 點；請在播放器按「設 A 點」「設 B 點」。');return}
 const end=typeof B==='number'&&B!==null?B:A+30;
 $('asrStart').value=clock(A);$('asrEnd').value=clock(Math.ceil(end));
};
$('asrUseNow').onclick=()=>{const now=audio.currentTime||0;$('asrStart').value=clock(now);$('asrEnd').value=clock(Math.ceil(now+30))};

$('asrApply').onclick=()=>{
 const t=get(),value=$('asrCandidate').value.trim();if(!t||!value){asrNote('沒有可套用的辨識結果。');return}
 if(t.englishText&&!confirm('以下方結果取代目前的英文逐字稿？'))return;
 setASRResult(t,{candidate:$('asrCandidate').value,backup:String(t.englishText||'')});t.englishText=value;$('englishText').value=value;save();
 asrNote('已套用辨識結果至英文逐字稿（原稿備份在下方）。');
};
$('asrDownload').onclick=()=>{const value=$('asrCandidate').value;if(!value){asrNote('尚無辨識結果。');return}downloadText(safeName(get())+'.asr.txt',value)};

// ---------- 時間軸與 SRT ----------
let timelineFor=undefined,timelineRows=[];
function renderTimeline(){
 const t=get(),box=$('asrTimeline');timelineFor=t?.id;timelineRows=[];box.replaceChildren();
 const segs=Array.isArray(t?.asrSegments)?t.asrSegments:[];
 $('asrSrt').disabled=!segs.length;
 $('asrTimelineInfo').textContent=segs.length?'共 '+segs.length+' 句（依最近一次完整辨識；手動修改逐字稿不會更新時間軸）。':'完成整份音檔辨識後，會在此列出每句的時間點。';
 for(const s of segs){
  const row=document.createElement('button');row.type='button';row.className='asr-line';row.setAttribute('role','listitem');
  const time=document.createElement('span');time.className='asr-time';time.textContent=clock(s.s);
  const text=document.createElement('span');text.textContent=s.text;
  row.append(time,text);
  row.onclick=()=>{if($('localPlayer').classList.contains('hidden')||!audio.src){asrNote('請先載入可播放的音檔（雲端教材請先按播放載入）。');return}audio.currentTime=s.s;audio.play().catch(()=>{})};
  box.append(row);timelineRows.push([s,row]);
 }
}
function highlightTimeline(){
 if(timelineFor!==currentId)renderTimeline();
 const now=audio.currentTime;let active=null;
 for(const [s,row] of timelineRows){const on=now>=s.s&&now<s.e+0.3;row.classList.toggle('active',on);if(on)active=row}
 if(active&&$('asrTimelinePanel').open&&!audio.paused){const box=$('asrTimeline');const top=active.offsetTop-box.offsetTop;if(top<box.scrollTop||top>box.scrollTop+box.clientHeight-active.offsetHeight)box.scrollTop=top-box.clientHeight/3}
}
audio.addEventListener('timeupdate',highlightTimeline);
new MutationObserver(()=>{if(timelineFor!==currentId)renderTimeline();syncASRResultPanel()}).observe($('now'),{childList:true,characterData:true,subtree:true});
$('asrSrt').onclick=()=>{
 const t=get(),segs=t?.asrSegments||[];if(!segs.length){asrNote('尚無時間軸資料。');return}
 const srt=segs.map((s,i)=>(i+1)+'\n'+clock(s.s,true).padStart(12,'00:')+' --> '+clock(Math.max(s.e,s.s+0.5),true).padStart(12,'00:')+'\n'+s.text+'\n').join('\n');
 downloadText(safeName(t)+'.en.srt',srt);
};
renderTimeline();
console.info('[TOEIC ASR] 語音辨識已就緒（WebGPU 優先、分段進度、時間軸）。');
