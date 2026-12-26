/*! SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 * Run with Node 24 from a WhaleLife root. No live model, credentials, chat or gallery.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve,join,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {readFileSync,writeFileSync,readdirSync,mkdirSync,copyFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
const load=p=>import(pathToFileURL(p));
const {temporaryDirectory}=await load(resolve('tests/temporary-directory.ts'));
const tmp=await temporaryDirectory('whale-negative-');
const root=join(tmp,'plugins','studio'),source=resolve('plugins/studio');
const entries=JSON.parse(readFileSync(new URL('./manifest.json',import.meta.url))).files;
writeFileSync(join(tmp,'package.json'),'{"type":"module"}');
const copy=path=>{
 const entry=entries.find(f=>f.path==='plugins/studio/'+path);
 const file=join(root,path);
 mkdirSync(dirname(file),{recursive:true});
 copyFileSync(entry ? new URL('./'+entry.source,import.meta.url) : join(source,path),file);
};
for (const base of ['lib','sub/image/lib']){
 for (const f of readdirSync(join(source,base)))if (f.endsWith('.ts'))copy(base+'/'+f);
}
for(const p of ['index.ts','sub/image/index.ts','sub/promptkit/index.ts','sub/promptkit/assets/prompts.sample.json'])copy(p);
const {createWordEngine,selectNegative,applyNegativePolicy}=await load(join(root,'lib/words.ts'));
const sample=join(root,'sub/promptkit/assets/prompts.sample.json');
const pool='low quality, blurry, deformed, extra fingers, watermark, garbled text, overexposed, underexposed, noise, distortion';
const pick=(p,mode='smart',terms=pool)=>selectNegative(p,terms,mode).text;
const create=readConfig=>createWordEngine({sample,file:join(tmp,'empty.json'),readConfig});
test('four modes, legacy setting, empty list and custom words',async()=>{
 const engine=create(async()=>({negativePrompt:pool}));
 assert.equal(await engine.negativePrompt(),pool);
 assert.equal((await engine.resolveNegative('cup')).mode,'smart');
 assert.equal(pick('cup','all'),pool);assert.equal(pick('cup','off'),'');
 assert.equal(selectNegative('cup','','smart').mode,'workflow');
 assert.equal(selectNegative('cup',pool,'workflow').mode,'workflow');
 assert.equal(pick('cup','smart','extra fingers, (no logo:1.2), my_custom_term'),'(no logo:1.2), my_custom_term');
 assert.equal(pick('cup','smart','extra fingers, (item, extra fingers, hand:1.2), my_custom_term'),'(item, extra fingers, hand:1.2), my_custom_term');
});
test('hands, objects, text, deliberate lens and texture choices',()=>{
 assert.match(pick('woman holding a mug'),/extra fingers/);
 assert.match(pick('女孩手持茶杯'),/extra fingers/);
 assert.doesNotMatch(pick('portrait of a pet cat'),/extra fingers/);
 assert.doesNotMatch(pick('少女头像，不露手'),/extra fingers/);
 assert.doesNotMatch(pick('portrait of a woman, hands out of frame'),/extra fingers/);
 for(const q of ['a teapot','一只杯子','a street without people','a still life, no humans'])
   assert.doesNotMatch(pick(q),/extra fingers|deformed/);
 assert.match(pick('poster with lettering'),/garbled text/);
 assert.doesNotMatch(pick('glitch, fisheye, garbled text'),/distortion|garbled text/);
 for(const q of ['35mm film grain, soft focus','水彩插画','复古胶片，朦胧','ink wash, textured paper'])
   assert.doesNotMatch(pick(q),/\bnoise\b|blurry|overexposed|underexposed/);
 assert.doesNotMatch(pick('low key street at night'),/underexposed/);
 assert.doesNotMatch(pick('高调过曝'),/overexposed/);
 assert.match(pick('静物，别加水印'),/watermark/);
 assert.doesNotMatch(pick('明信片，添加水印'),/watermark/);
 assert.doesNotMatch(pick('无人机在夜空，镜头不要畸变'),/underexposed|extra fingers/);
 assert.match(pick('无人机在夜空，镜头不要畸变'),/distortion/);
 const exclude=pick('成年女性手持茶杯，不要模糊、噪点和过曝，避免变形，别出现多指');
 for(const term of ['blurry','noise','overexposed','deformed','extra fingers'])assert.ok(exclude.includes(term));
 assert.equal(pick('复古胶片，不要噪点或模糊','smart','噪点，模糊，过曝'),'噪点, 模糊');
 assert.equal(pick('a woman, no blur or noise, no distortion'),pick('a woman'));
 assert.match(pick('film, no grain, avoid blur'),/noise/);
 assert.match(pick('watercolor without any blur'),/blurry/);
 assert.doesNotMatch(pick('without people, soft focus, grain'),/noise|blurry|extra fingers/);
 assert.equal(pick('少女手持茶杯，动漫，干净的线稿'),pool);
 assert.equal(pick('anime illustration of a woman, clean lineart, cel shading'),pool);
 assert.doesNotMatch(pick('动漫，赛璐璐，鱼眼镜头，夜景，胶片颗粒，柔焦'),/extra fingers|distortion|underexposed|noise|blurry/);
 assert.doesNotMatch(pick('clean linework, a cat, grain, high key'),/extra fingers|overexposed|noise/);
});
test('reference and mask protection, unavailable service and explicit overrides',async()=>{
 const shared=create(async()=>({negativePrompt:pool,negativeMode:'off'}));
 for(const patch of [{image:'source'},{refs:['face']},{mask:'mask'}]){
  const req={prompt:'a cup',negative:'base',...patch},before=structuredClone(req);
  await applyNegativePolicy(req,{negative_mode:'all'},shared);assert.deepEqual(req,before);
 }
 const req={prompt:'a cup',negative:'base'};
 await applyNegativePolicy(req,{},null);assert.equal(req.negative,'base');
 await applyNegativePolicy(req,{},shared);assert.equal(req.negative,'');
 await applyNegativePolicy(req,{negative:'custom'},shared);assert.equal(req.negative,'custom');
});
test('public studio service applies current preference on every call',async t=>{
 const {apply}=await load(join(root,'index.ts'));
 const dir=join(root,'sub/promptkit/data');mkdirSync(dir,{recursive:true});
 const configPath=join(dir,'config.json');
 const graph={
  '1':{class_type:'CLIPTextEncode',inputs:{text:'default'}},
  '2':{class_type:'CLIPTextEncode',inputs:{text:'embedded'}},
  '3':{class_type:'KSampler',inputs:{positive:['1',0],negative:['2',0],steps:4,cfg:1.5,seed:0}},
  '4':{class_type:'VAEDecode',inputs:{samples:['3',0]}},
  '5':{class_type:'SaveImage',inputs:{images:['4',0],filename_prefix:'test'}}
 };
 writeFileSync(join(tmp,'standalone.json'),JSON.stringify(graph));
 const cfg={defaultBackend:'comfy',backends:{comfy:{enabled:true,baseUrl:'http://example.invalid',workflowsDir:tmp,workflow:'standalone.json'}}};
 const services=new Map(),signal=new AbortController().signal;
 const captured=[];
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  assert.equal(new URL(url).hostname,'example.invalid');
  captured.push(JSON.parse(init.body).prompt['2'].inputs.text);
  return Response.json({error:'test'},{status:400});
 });
 await apply({provide:(k,v)=>services.set(k,v),config:{read:async()=>cfg},web:{api(){},page(){}},
     tools:{register(){}},logger:{info(){},warn(){}},signal});
 for(const negativeMode of ['all','off','smart','workflow']){
   writeFileSync(configPath,JSON.stringify({negativeMode,negativePrompt:pool}));
   const r=await services.get('studio').generate({prompt:'a cup',workflow:'standalone.json'},signal);
   assert.ok(captured.length,r.error);
 }
 assert.deepEqual(captured,[pool,'',pick('a cup'),'embedded']);
});
test('settings save and validation, no unrelated preference changes',async()=>{
 const {apply}=await load(join(root,'sub/promptkit/index.ts'));
 const api=new Map();
 let config={negativePrompt:pool,autoEnrich:false};
 const engine=create(async()=>config);
 const signal=new AbortController().signal;
 apply({get:()=>engine,signal,tools:{register(){}},logger:{info(){},warn(){}},web:{page(){},api:(k,v)=>api.set(k,v)},
  config:{save:async(k,v)=>{assert.equal(k,'config.json');config=v}}});
 const set=async mode=>{
  let code;
  await api.get('/plugins/studio/promptkit/config')([JSON.stringify({negativeMode:mode})],{setHeader(){},end(){code=this.statusCode}},{signal});
  return code;
 };
 for (const m of ['all','off','workflow','smart']){
  assert.equal(await set(m),200);assert.equal(config.negativeMode,m);assert.equal(config.negativePrompt,pool);assert.equal(config.autoEnrich,false);
 }
 assert.equal(await set('invalid'),400);assert.equal(config.negativeMode,'smart');
});
test('draw, paint, batch and cached ComfyUI mapping keep each request isolated',async t=>{
 const {apply}=await load(join(root,'sub/image/index.ts'));
 const engine=create(async()=>({negativePrompt:pool,negativeMode:'smart'}));
 const graph={
  '1':{class_type:'CLIPTextEncode',inputs:{text:'old positive'}},
  '2':{class_type:'CLIPTextEncode',inputs:{text:'workflow default'}},
  '3':{class_type:'KSampler',inputs:{steps:4,cfg:1,seed:0,positive:['1',0],negative:['2',0]}},
  '4':{class_type:'VAEDecode',inputs:{samples:['3',0]}},
  '5':{class_type:'SaveImage',inputs:{images:['4',0],filename_prefix:'test'}}
 };
 const file=join(tmp,'test.json');writeFileSync(file,JSON.stringify(graph));
 const backend={baseUrl:'http://example.invalid',enabled:true,workflow:'test.json',timeoutMs:15000};
 const config={defaultBackend:'comfy',backends:{comfy:backend}};
 const studio={paths:async()=>({dataDir:tmp,outDir:tmp,workflowsDir:tmp,mappingsDir:join(tmp,'maps')}),config:async()=>config,workflows:async()=>[]};
 const ac=new AbortController(),session={id:'test',signal:ac.signal},tools=new Map();
 t.after(()=>ac.abort());
 const received=[];
 t.mock.method(globalThis,'fetch',async(url,init)=>{
   const u=new URL(url);assert.equal(u.origin,backend.baseUrl);
   if(u.pathname==='/system_stats')return Response.json({system:{}});
   assert.equal(u.pathname,'/prompt');
   received.push(JSON.parse(init.body).prompt);
   return Response.json({error:'stop after inspecting workflow'},{status:400});
 });
 await apply({signal:ac.signal,get:()=>studio,optional:(k,hook)=>{if(k==='promptkit')hook({service:engine});},
  effect(){},logger:{info(){},warn(){}},web:{api(){},page(){}},provide(){},tools:{register:tool=>tools.set(tool.name,tool)}});
 const base={workflow:'test.json',seed:42,cfg:1.5,prompt:'still life, a single cup',wait_seconds:0,backend:'comfy'};
 const run=async(name,args,n=1)=>{
   const i=received.length;
   const r=await tools.get(name).run(args,session);
   for(let tick=0;tick<200&&received.length<i+n;tick++)await delay(10);
   assert.equal(received.length,i+n,JSON.stringify(r));
   return received.slice(i);
 };
 for(const [options,expected] of [
    [{negative_mode:'off'},''],[{negative_mode:'all'},pool],[{},pick(base.prompt)],
    [{negative_mode:'all',negative:'my custom words'},'my custom words'],
    [{negative_mode:'workflow'},'workflow default'],[{promptkit:'off'},'workflow default'],
    [{negative_mode:'off',promptkit:'off'},''],[{promptkit:'off',negative:'my words'},'my words']
 ]){
   const [r]=await run('draw',{...base,...options});
   assert.equal(r['1'].inputs.text,base.prompt);assert.equal(r['2'].inputs.text,expected);
   assert.equal(r['3'].inputs.seed,42);assert.equal(r['3'].inputs.cfg,1.5);
 }
 const batch=await run('draw_batch',{items:[base,{...base,negative_mode:'all'}],negative_mode:'off'},2);
 assert.deepEqual(batch.map(g=>g['2'].inputs.text),['',pool]);
 const [p]=await run('paint',{subject:'a red vase',style:'watercolor',wait_seconds:0});
 assert.doesNotMatch(p['2'].inputs.text,/blurry|extra fingers|noise|workflow default/);
 assert.match(p['2'].inputs.text,/watermark/);
 assert.deepEqual(JSON.parse(readFileSync(file)),graph);
});
