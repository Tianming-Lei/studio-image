/*! SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 * Run from a WhaleLife root. This test never connects to QQ or invokes a model.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {join,resolve,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {copyFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const load=f=>import(pathToFileURL(f));
const {temporaryDirectory}=await load(resolve('tests/temporary-directory.ts'));
const manifest=JSON.parse(readFileSync(new URL('./manifest.json',import.meta.url)));
const tmp=await temporaryDirectory('whale-studio-chat-');
const get=path=>new URL('./'+manifest.files.find(e=>e.path==='plugins/studio/'+path).source,import.meta.url);
writeFileSync(join(tmp,'package.json'),'{"type":"module"}');
for (const file of ['lib/words.ts','sub/meme/index.ts','sub/meme/tools/render_meme.py']){
 const to=join(tmp,file);mkdirSync(dirname(to),{recursive:true});copyFileSync(get(file),to);
}
test('prompt words, exact mode, category separation',async()=>{
 const {createWordEngine}=await load(join(tmp,'lib/words.ts'));
 const words=createWordEngine({sample:resolve('plugins/studio/sub/promptkit/assets/prompts.sample.json'),
   file:join(tmp,'words.json'),readConfig:async()=>({autoEnrich:true,enrichLayers:['composition','lighting','style'],enrichCount:3,negativePrompt:'blur'})});
 const data=await words.pageData();
 assert.equal(data.negative.count,10);
 assert.equal(await words.negativePrompt(),'blur');
 const use=(text,mode='auto')=>words.enrich({text,kind:'draw',mode});
 const a=await use('三分法，侧光，水彩，海边');
 assert.equal(a.added.length,3);
 assert.ok(a.added.every(x=>x.cat!=='negative'));
 assert.equal((await use('严格保持原样，水彩')).added.length,0);
 assert.equal((await use('黄昏暖光','off')).added.length,0);
 assert.equal((await use('一个球')).added.length,0);
 assert.equal((await use('one mug, 特写，黄昏暖光，水彩','match')).text,'one mug, close-up framing, warm dusk light, watercolor');
 assert.match((await use('门牌上写着“水彩”，窗边有个杯子','match')).text,/“水彩”/);
 assert.match((await use('用水彩画一个杯子','match')).text,/用水彩画一个杯子/);
 assert.ok((await use('一个球','creative')).added.length);
 assert.ok(!(await use('避免模糊，水彩','match')).added.some(x=>x.cat==='negative'));
});
test('ComfyUI boot window, stuck server and overlapping starts',async()=>{
 const file=join(tmp,'lib/setup.ts');
 copyFileSync(get('lib/setup.ts'),file);
 copyFileSync(resolve('plugins/studio/lib/model-catalog.ts'),join(tmp,'lib/model-catalog.ts'));
 const {bootWindow,startComfy}=await load(file);
 assert.equal(bootWindow(179000,Infinity,false),true);
 assert.equal(bootWindow(205000,24000,true),true);
 assert.equal(bootWindow(205000,121000,true),false);
 assert.equal(bootWindow(205000,10,false),false);
 assert.equal(bootWindow(360000,10,true),false);
 const original=globalThis.fetch;
 let probes=0;
 globalThis.fetch=async()=>{probes++;return Response.json({system:{comfyui_version:'test'}})};
 try{
  const x=startComfy(tmp,tmp),y=startComfy(tmp,tmp);
  assert.equal(x,y);assert.equal((await x).state,'running');assert.equal(probes,1);
 }finally{globalThis.fetch=original}
});
test('fractional CFG survives old sampler mappings, seed and steps remain integers',async()=>{
 const lib=join(tmp,'lib/comfy-workflow.ts');copyFileSync(get('lib/comfy-workflow.ts'),lib);
 const {inferMapping,fillWorkflow,loadCachedMapping,saveCachedMapping}=await load(lib);
 const wf={
   '1':{class_type:'CLIPTextEncode',inputs:{text:'test'}},
   '2':{class_type:'KSampler',inputs:{positive:['1',0],steps:4,cfg:1,seed:1}},
   '3':{class_type:'VAEDecode',inputs:{samples:['2',0]}},
   '4':{class_type:'SaveImage',inputs:{images:['3',0]}}
 };
 const orig=inferMapping(wf);
 assert.equal(orig.slots.cfg[0].kind,'float');orig.slots.cfg[0].kind='int';
 saveCachedMapping(tmp,'demo',wf,orig);
 const map=loadCachedMapping(tmp,'demo',wf);
 assert.equal(map.slots.cfg[0].kind,'float');
 assert.equal((await fillWorkflow(wf,map,{cfg:1.25},{})).prompt['2'].inputs.cfg,1.25);
 for (const k of ['steps','seed'])await assert.rejects(fillWorkflow(wf,map,{[k]:2.5},{}),/整数/);
});
test('same active request only runs once, persisted gallery ID survives reload', async()=>{
 copyFileSync(get('lib/tasks.ts'),join(tmp,'lib/tasks.ts'));
 const {TaskBox}=await load(join(tmp,'lib/tasks.ts'));
 const options={dir:join(tmp,'jobs'),signal:new AbortController().signal};
 const box=new TaskBox(options),spec={kind:'image',backend:'comfy',prompt:'test'};
 let release,calls=0;
 const result=new Promise(resolve=>{release=resolve});
 const run=()=>{calls++;return result};
 const one=box.create(spec,run,'chat-a');
 assert.equal(box.create(spec,run,'chat-a'),one);
 const two=box.create(spec,run,'chat-b');
 assert.notEqual(two.id,one.id);
 assert.equal(two.status,'queued');assert.ok(box.cancel(two.id));
 const galleryId='a'.repeat(64);
 release({ok:true,files:[],meta:{galleryId}});
 await new Promise(r=>setImmediate(r));
 assert.equal(calls,1);assert.equal(one.status,'done');
 box.dispose();
 const next=new TaskBox(options);
 assert.equal(next.get(one.id).galleryId,galleryId);
 assert.equal(next.get(two.id).status,'canceled');
 assert.notEqual(next.create(spec,run,'chat-a').id,one.id);
 await new Promise(r=>setImmediate(r));next.dispose();
});
test('only an active matching local job extends the default timeout',async t=>{
 copyFileSync(get('lib/comfy.ts'),join(tmp,'lib/comfy.ts'));
 copyFileSync(resolve('plugins/studio/lib/util.ts'),join(tmp,'lib/util.ts'));
 const {ComfyClient}=await load(join(tmp,'lib/comfy.ts'));
 let now=0,passes=0,active='wanted';
 t.mock.method(Date,'now',()=>now);
 t.mock.method(globalThis,'setTimeout',(fn,ms)=>{now+=ms;queueMicrotask(fn);return 0});
 const client=new ComfyClient('http://127.0.0.1:8188');
 client.call=async path=>{
   if(path==='/queue')return {ok:true,json:{queue_running:[[1,active]]}};
   passes++;now+=passes===1?299900:0;
   return {ok:true,json:passes>1?{wanted:{outputs:{one:{}}}}:{}};
 };
 await client.waitFor('wanted');assert.equal(passes,2);
 active='other';passes=0;await assert.rejects(client.waitFor('wanted'),/没出结果/);assert.equal(passes,1);
 active='wanted';passes=0;await assert.rejects(client.waitFor('wanted',undefined,25000),/没出结果/);
});
test('only trusted private chat, no duplicate, preserve GIF timeline and caption',async()=>{
 const sharp=createRequire(resolve('plugins/gallery/package.json'))('sharp');
 const py=process.env.STUDIO_PYTHON || 'python';
 const b=spawnSync(py,['-IB','-c',[
   'from PIL import Image','import sys',
   'frames=[Image.new("RGBA",(48,42),c) for c in ("red","blue","blue","green")]',
   'frames[2].putpixel((2,2),(255,255,255,255))',
   'frames[0].save(sys.stdout.buffer,"GIF",save_all=True,append_images=frames[1:],duration=[80,120,50,90],loop=3)'
 ].join('\n')]);assert.equal(b.status,0,b.stderr?.toString());
 const bytes=b.stdout;
 const hash=x=>createHash('sha256').update(x).digest('hex');
 const id=hash(bytes), actor='100000',account='200000';
 const tools=new Map(),records=new Map(),signal=new AbortController().signal;
 let calls=0,offered=0,allowed=false,archived=false,score=0.4,sendState='sent';
 const gallery={status:()=>({originalsAllowed:true}),describe:()=>({id,purposes:['meme'],animated:true,revision:1,archived}),
   search:()=>({candidates:[{...gallery.describe(),score}]}),
   readMedia:async()=>({base64:bytes.toString('base64')}),offerMedia:async()=>({mediaRef:String(++offered)})};
 const qq={outboundMediaApiVersion:'1.0.0',sendMedia:async(args,opts)=>{
   const img=args.parts[0],bin=Buffer.from(img.base64,'base64');
   assert.equal(img.id,hash(bin));assert.equal(args.userId,actor);assert.equal(opts.retry,false);
   const info=await sharp(bin,{animated:true}).metadata();
   assert.equal(info.pages,4);assert.equal(info.format,'gif');assert.equal(info.loop,4);
   assert.deepEqual(info.delay,[80,120,50,90]);assert.ok(info.pageHeight>448);
   calls++;return{status:sendState,confirmed:sendState==='sent'};
 }};
 const ctx={get:name=>({qq,gallery,studio:{paths:async()=>({python:py})}})[name],signal,
   config:{read:async k=>records.get(k)??{},save:async(k,v)=>records.set(k,v)},
   logger:{info(){}},web:{page(){},api(){}},tools:{
    register:t=>tools.set(t.name,t),
    call:async()=>({ok:true,result:{status:'ready',accountId:account,sendingAllowed:allowed,currentRecipient:actor,recipients:[{userId:actor}]}})
   }};
 const {apply}=await load(join(tmp,'sub/meme/index.ts'));apply(ctx);
 const run=tools.get('studio_meme_reply').run;
 const session={id:'test',permission:'full',channel:'qq',account,origin:{plugin:'qq'},peer:'direct:'+actor,sender:actor,signal};
 const request={query:'color',text:'测试',animated:true};
 for(const change of [{},{channel:'web'},{peer:'group:1'},{permission:'ask'},{account:'bad'},{origin:{plugin:'other'}}]){
   const x=await run(request,{...session,...change});assert.equal(x.confirmed,false);allowed=true;
 }
 for(const edit of [{userId:actor},{sourcePath:'private'},{text:''},{animated:false},{}])
    assert.equal((await run({...request,...edit},session)).confirmed,false);
 score=0.9;archived=true;assert.equal((await run(request,session)).confirmed,false);
 assert.equal(calls,0);assert.equal(offered,0);
 archived=false;const a=await run(request,session);assert.equal(a.confirmed,true,JSON.stringify(a));
 assert.equal(calls,1);assert.equal((await run(request,session)).confirmed,false);
 assert.equal(calls,1);
 const alt={...session,id:'other'};sendState='uncertain';
 assert.equal((await run(request,alt)).confirmed,false);
 assert.equal((await run(request,alt)).confirmed,false);assert.equal(calls,2);
 const many=await tools.get('studio_meme_set').run({sourceId:id,texts:['一','二'],width:256},session);
 assert.equal(many.items.length,2);assert.ok(many.items.every(x=>x.frames===4 && x.mime==='image/gif'));
});
