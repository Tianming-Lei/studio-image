/*! 画室（studio）：后端适配层。一套归一化请求，五种后端各自翻译。
 *
 *   comfy     本机 ComfyUI 直连（任意工作流：SDXL / Flux / Qwen / MOSS / MiniMax；也可按模型现拼）
 *   sdwebui   A1111 / Forge / SD.Next（换底模就能跑任意本地 checkpoint）
 *   openai    任何 OpenAI 兼容的 /v1/images（官方、中转站、硅基流动……）
 *   gemini    Google 原生 generateContent（gemini-2.5-flash-image 等）
 *   dashscope 通义万相（异步任务接口）
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { gpuLease } from './gpu-lease.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolvePython } from './config.ts';
import { runImgtool } from './media.ts';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { BackendCfg, StudioConfig } from './config.ts';
import { ComfyClient, sleep } from './comfy.ts';
import { canvasToApi, isCanvas } from './canvas.ts';
import { buildMossEditWorkflow, buildWorkflow } from './graph.ts';
import { inventory } from './models.ts';
import {
  describeSlots,
  fillWorkflow,
  inferMapping,
  loadCachedMapping,
  readWorkflowFile,
  saveCachedMapping,
  WorkflowError,
} from './comfy-workflow.ts';
import type { BackendCaps, GenFile, GenRequest, GenResult } from './types.ts';
import {
  b64,
  decodeB64,
  describeFailure,
  extOf,
  httpJson,
  joinUrl,
  parseSize,
  safeName,
  snapSize,
  stamp,
  stripDataUri,
} from './util.ts';

export type ProviderContext = {
  beforeLocalDraw?: () => Promise<string>;
  backend: BackendCfg;
  cfg: StudioConfig;
  outDir: string;
  workflowsDir: string;
  mappingsDir: string;
  /** ComfyUI 自己的画布工作流目录（界面里「另存为」的那些） */
  canvasDir?: string;
  /** ComfyUI 的 models 目录，用来读本地模型清单 */
  modelsDir?: string;
  signal?: AbortSignal;
};

export const CAPS: Record<string, BackendCaps> = {
  comfy: { txt2img: true, img2img: true, mask: true, negative: true, size: true, model: true, loras: true, batch: false, async: true, local: true },
  sdwebui: { txt2img: true, img2img: true, mask: true, negative: true, size: true, model: true, loras: false, batch: true, async: false, local: true },
  openai: { txt2img: true, img2img: true, mask: true, negative: false, size: true, model: true, loras: false, batch: true, async: false, local: false },
  gemini: { txt2img: true, img2img: true, mask: false, negative: false, size: false, model: true, loras: false, batch: false, async: false, local: false },
  dashscope: { txt2img: true, img2img: false, mask: false, negative: true, size: true, model: true, loras: false, batch: true, async: true, local: false },
};

const randomSeed = () => Math.floor(Math.random() * 2 ** 31);

function saveBytes(bytes: Buffer, dir: string, prefix: string, ext: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${prefix}-${stamp()}-${Math.random().toString(36).slice(2, 6)}.${ext}`);
  writeFileSync(path, bytes);
  return path;
}

function imageExtFromMime(mime: string | undefined, fallback = 'png'): string {
  if (!mime) return fallback;
  if (/jpeg|jpg/.test(mime)) return 'jpg';
  if (/webp/.test(mime)) return 'webp';
  return 'png';
}

function listWorkflows(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith('.json'))
    .sort();
}

/** /object_info 单节点定义带缓存：同一台 ComfyUI 转换多份工作流时不重复问。 */
const infoCache = new Map<string, any>();

async function objectInfoCached(client: ComfyClient, type: string, signal?: AbortSignal): Promise<any | null> {
  const key = `${client.base}|${type}`;
  if (infoCache.has(key)) return infoCache.get(key);
  const info = await client.objectInfo(type, signal).catch(() => null);
  if (info) infoCache.set(key, info);
  return info;
}

export function clearInfoCache(): void {
  infoCache.clear();
}

const formatSizeOf = (size: { width: number; height: number }) => `${size.width}x${size.height}`;

/** 找工作流的路径（画布目录 + 插件目录）。 */
function locateWorkflow(name: string, workflowsDir: string, canvasDir?: string): string {
  if (isAbsolute(name) && existsSync(name)) return name;
  const candidates = [join(workflowsDir, name)];
  if (canvasDir) candidates.push(join(canvasDir, name));
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  throw new WorkflowError(
    `找不到工作流「${name}」。看过：${[workflowsDir, canvasDir].filter(Boolean).join('、')}`,
  );
}

export type LoadedWorkflow = {
  workflow: Record<string, any>;
  format: 'api' | 'canvas';
  path: string;
  notes: string[];
};

/** 读工作流：画布格式就地转换成 API 格式，转不动就带原因抛错。 */
export async function loadWorkflow(
  name: string,
  options: { workflowsDir: string; canvasDir?: string; client?: ComfyClient; signal?: AbortSignal },
): Promise<LoadedWorkflow> {
  const path = locateWorkflow(name, options.workflowsDir, options.canvasDir);
  let parsed: any;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error: any) {
    throw new WorkflowError(`这份工作流读不了（${path}）：${String(error?.message ?? error)}`);
  }
  if (!isCanvas(parsed)) return { workflow: parsed, format: 'api', path, notes: [] };

  if (!options.client) throw new WorkflowError(`「${name}」是画布格式，但没连上 ComfyUI，转换不了`);
  try {
    const conversion = await canvasToApi(parsed, (type) => objectInfoCached(options.client as ComfyClient, type, options.signal));
    const notes = [`画布格式已自动转成 API（${Object.keys(conversion.api).length} 个节点）`];
    if (conversion.guessed.length) notes.push(`这些节点用静态表映射：${conversion.guessed.join('、')}`);
    if (conversion.skipped.length) notes.push(`已跳过：${conversion.skipped.join('、')}`);
    return { workflow: conversion.api, format: 'canvas', path, notes };
  } catch (error: any) {
    throw new WorkflowError(`「${name}」画布转 API 失败：${String(error?.message ?? error)}`);
  }
}

function resolveWorkflowPath(dir: string, name: string): string {
  if (!name) throw new WorkflowError(`工作流目录里没有 json：${dir}`);
  if (isAbsolute(name)) return name;
  return join(dir, name);
}

function requestSize(req: GenRequest, backend: BackendCfg): { width: number; height: number } {
  if (req.width && req.height) return { width: req.width, height: req.height };
  return parseSize(backend.size) ?? { width: 832, height: 1216 };
}

async function downloadTo(
  url: string,
  dir: string,
  prefix: string,
  signal?: AbortSignal,
): Promise<{ path: string; bytes: number }> {
  const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : undefined });
  if (!res.ok) throw new Error(`下载图片失败（HTTP ${res.status}）`);
  const contentType = res.headers.get('content-type') ?? 'image/png';
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length) throw new Error('下载回来的图片是空的（0 字节）');
  return { path: saveBytes(bytes, dir, prefix, imageExtFromMime(contentType)), bytes: bytes.length };
}

/* ────────────────────────────── ComfyUI 直连 ────────────────────────────── */


// Use a guide only for an explicit colour edit or an unambiguous masked colour prompt.
function requestedTint(req: GenRequest): string {
  const supplied = String(req.extra?.recolor ?? '').trim().toLowerCase();
  if (supplied === 'off') return '';
  const palette: Record<string,string> = {
    yellow:'ffd218', red:'ef3834', blue:'367be7', green:'38b458', orange:'ff8a1d',
    purple:'995ae8', pink:'ff93bc', cyan:'29d8e6', brown:'a9673e', white:'ffffff', black:'202020',
    黄色:'ffd218', 红色:'ef3834', 蓝色:'367be7', 绿色:'38b458', 橙色:'ff8a1d',
    紫色:'995ae8', 粉色:'ff93bc', 青色:'29d8e6', 棕色:'a9673e', 白色:'ffffff', 黑色:'202020'
  };
  if (supplied) {
    if (/^#[a-f0-9]{6}$/.test(supplied)) return supplied.slice(1);
    if (Object.hasOwn(palette,supplied)) return palette[supplied];
    throw Error('换色参数请使用 #RRGGBB、常用颜色名或 off。');
  }
  const text = String(req.extra?.original_prompt ?? req.prompt).toLowerCase();
  if (/不要(?:改成|换成|变成|涂成)|别改成|保持原色|不改色|\b(?:without|avoid|not|keep the original)\b/.test(text)) return '';
  const explicit = text.match(/(?:换成|改成|变成|涂成|染成|调成|改为|recolou?r.*?\bto\s+|change.*?\bto\s+)(?:亮|鲜|明|bright\s+)?([红黄蓝绿橙紫粉青棕白黑]色|[a-z]+)/);
  if (explicit && Object.hasOwn(palette,explicit[1])) return palette[explicit[1]];
  if (/替换|换掉|重新设计|换一个|重画|增加|添加|移除|删除|去掉|戴着|穿着|\b(?:replace|remove|add|draw|redesign|instead|wearing|holding|erase|transform)\b/.test(text)) return '';
  const tokens = text.match(/\b(?:yellow|red|blue|green|orange|purple|pink|cyan|brown|white|black)\b|[红黄蓝绿橙紫粉青棕白黑]色/g) ?? [];
  const choices = [...new Set(tokens.map(word => palette[word]))];
  if (choices.length !== 1 || /背景|天空|灯光|色调|\b(?:background|lighting|sky|sunset|monochrome|gradient|stripes?|pattern)\b/.test(text)) return '';
  if (/\b(?:with|wearing|beside|behind|under|over|near|holding)\s+(?:a |an )?(?:bright |dark |light )?(?:yellow|red|blue|green|orange|purple|pink|cyan|brown|white|black)\b/.test(text)) return '';
  return choices[0];
}

async function runComfy(req: GenRequest, ctx: ProviderContext): Promise<GenResult> {
  const preset = String(req.workflow || ctx.backend.workflow || '').trim();
  if (!req.mask || !/^(anime-animagine|realvis)-inpaint\.json$/i.test(preset))
    return runComfyGraph(req, ctx);
  const tint = requestedTint(req);
  const refs = [req.image, ...(req.refs ?? [])].filter(Boolean);
  if (refs.length !== 1) throw Error('蒙版重绘需要一张原图。');
  if (req.strength !== undefined && (!Number.isFinite(req.strength) || req.strength < 0 || req.strength > 1))
    throw Error('重绘强度应在 0 到 1 之间。');
  if (!tint) return runComfyGraph(req, ctx);
  const python = resolvePython(ctx.cfg, ctx.cfg.comfyRoot);
  if (!python) throw Error('换色需要画室已配置的 Python。');
  mkdirSync(ctx.outDir,{recursive:true});
  const dir = await mkdtemp(join(ctx.outDir, '.recolor-'));
  try {
    const prep = await runImgtool(python, fileURLToPath(new URL('../imgtool.py',import.meta.url)), [
      'recolor','--source',String(refs[0]),'--mask',req.mask,'--color',tint,'--out-dir',dir,
      '--style',/^anime/i.test(preset) ? 'anime' : 'photo',
      '--scope',req.extra?.color_scope === 'mask' ? 'mask' : 'auto',
    ], 60000,ctx.signal);
    if (!prep.ok) throw Error(prep.error || '生成换色引导图失败。');
    ctx.signal?.throwIfAborted();
    const result = await runComfyGraph({...req, image:join(dir,'guide.png'), refs:[], mask:join(dir,'mask.png'),
      strength:req.strength ?? 0},ctx,true);
    if (result.ok) result.notes = [...(result.notes ?? []), '换色 #'+tint+' · '+(prep.filtered?'蒙版内主体估计':'按蒙版')+' · 保留原图轮廓'];
    return result;
  } finally {
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
}

async function runComfyGraph(req: GenRequest, ctx: ProviderContext, guided = false): Promise<GenResult> {
  const { backend, outDir, workflowsDir, mappingsDir, canvasDir, modelsDir, signal } = ctx;
  const client = new ComfyClient(backend.baseUrl, Math.min(backend.timeoutMs, 300_000));

  // 没指定工作流、但给了一个本地模型：现场按模型拼一份（模型清单 → 家族 → 参数默认）。
  const preferred = String(req.workflow || backend.workflow || '').trim();
  const autoBuild = Boolean(req.model || req.family || (req.loras ?? []).length) && !preferred && Boolean(ctx.modelsDir || modelsDir);
  // 给了参考图又没指定工作流：走 MOSS-Image Edit 现拼（不需要训角色 LoRA 也能锁住同一张脸）。
  const refImages = [req.image, ...(req.refs ?? [])].filter((item): item is string => Boolean(item));
  if (req.mask && (!preferred || !refImages.length)) return { ok: false, backend: 'comfy', error: '蒙版重绘需要原图和支持蒙版的工作流' };
  const forceEdit = !req.mask && refImages.length > 0 && req.extra?.face_lock === true;
  const autoEdit = refImages.length > 0 && (!preferred || forceEdit);
  let name = preferred;
  let workflow: Record<string, any> | null = null;
  let prepared = false;
  let loadNotes: string[] = [];
  let workflowMeta: { used?: Record<string, string | undefined> } | null = null;

  if (autoEdit) {
    try {
      const inv = await inventory({ baseUrl: backend.baseUrl, modelsDir: String(modelsDir ?? ctx.modelsDir), signal });
      const uploaded: string[] = [];
      for (const local of refImages.slice(0, 4)) uploaded.push(await client.upload(local, signal));
      req.width = req.width ?? 512;
      req.height = req.height ?? 768;
      req.seed = req.seed ?? randomSeed();
      const built = buildMossEditWorkflow(
        {
          prompt: req.prompt,
          negative: req.negative,
          images: uploaded,
          width: req.width,
          height: req.height,
          steps: req.steps,
          cfg: req.cfg,
          seed: req.seed,
          sampler: req.sampler,
          scheduler: req.scheduler,
          editFormat: req.extra?.edit_format ? String(req.extra.edit_format) : undefined,
          characterLora: req.loras?.[0] ? { name: req.loras[0].name, strength: req.loras[0].strength } : undefined,
          imageStrength: req.extra?.image_strength !== undefined ? Number(req.extra.image_strength) : undefined,
        },
        inv,
      );
      if (built.error) return { ok: false, error: built.error, backend: 'comfy' };
      workflow = built.api;
      prepared = true;
      workflowMeta = { used: built.used };
      name = `edit:moss:${uploaded[0]}`;
      loadNotes = [
        ...built.notes,
        `参考图锁脸：${uploaded.length} 张，尺寸 ${built.defaults.width}x${built.defaults.height}，${built.defaults.steps} 步，cfg ${built.defaults.cfg}`,
      ];
    } catch (error: any) {
      return { ok: false, error: `拼参考图工作流失败：${String(error?.message ?? error)}`, backend: 'comfy' };
    }
  } else if (autoBuild) {
    try {
      const inv = await inventory({
        baseUrl: backend.baseUrl,
        modelsDir: String(modelsDir ?? ctx.modelsDir),
        signal,
      });
      const said = req.model ? String(req.model) : '';
      const asCheckpoint = said ? inv.checkpoints.find((item) => item.name === said) : undefined;
      const built = buildWorkflow(
        {
          prompt: req.prompt,
          family: req.family,
          loras: req.loras,
          negative: req.negative,
          unet: asCheckpoint ? undefined : said,
          checkpoint: asCheckpoint ? said : undefined,
          width: req.width,
          height: req.height,
          steps: req.steps,
          cfg: req.cfg,
          sampler: req.sampler,
          scheduler: req.scheduler,
          seed: req.seed,
        },
        inv,
      );
      if (built.error) return { ok: false, error: built.error, backend: 'comfy' };
      workflow = built.api;
      workflowMeta = { used: built.used };
      name = `auto:${built.family}:${said || (req.loras ?? []).map((item) => item.name).join('+') || built.family}`;
      loadNotes = [...built.notes, `按模型现拼工作流（${built.family}）：尺寸 ${built.defaults.width}x${built.defaults.height}，${built.defaults.steps} 步，cfg ${built.defaults.cfg}，${built.defaults.sampler}/${built.defaults.scheduler}`];
    } catch (error: any) {
      return { ok: false, error: `拼工作流失败：${String(error?.message ?? error)}`, backend: 'comfy' };
    }
  } else {
    name = name || listWorkflows(workflowsDir)[0];
  }

  if (!workflow) {
    if (!name) {
      return {
        ok: false,
        error: `工作流目录是空的：${workflowsDir}。放一份 API 格式 json 进去，或者直接传 model（插件会按本地模型拼一份）`,
        backend: 'comfy',
      };
    }
    try {
      const loaded = await loadWorkflow(name, { workflowsDir, canvasDir, client, signal });
      workflow = loaded.workflow;
      loadNotes = loaded.notes;
    } catch (error: any) {
      return { ok: false, error: String(error?.message ?? error), backend: 'comfy' };
    }
  }
  let filled: { prompt: any; applied: string[]; notes: string[] };
  let mapping: ReturnType<typeof inferMapping> | null = null;
  let seed = req.seed;
  if (prepared) {
    // 现拼的整份工作流：提示词、尺寸、种子都已经写进去了，不用再走槽位那一套。
    filled = { prompt: workflow, applied: ['prompt→edit'], notes: [] };
  } else {
  const cached = loadCachedMapping(mappingsDir, name, workflow);
  mapping = cached ?? inferMapping(workflow);
  if (!cached) saveCachedMapping(mappingsDir, name, workflow, mapping);

  seed = req.seed ?? (mapping.slots.seed ? randomSeed() : undefined);
  const values: Record<string, any> = { prompt: req.prompt };
  if (req.negative !== undefined && mapping.slots.negative) {
    values.negative = req.negative;
    if (req.negativeMode && !req.image && !req.mask && !req.refs?.length) {
      // Use a per-request copy. Do not change a user's mapping, cached workflow or preserved slots.
      const targets = mapping.slots.negative;
      if (targets.some(t => t.mode === 'preserve'))
        loadNotes.push('负面输入含锁定槽位，保留该槽的工作流原值');
      mapping = {...mapping, slots:{...mapping.slots,negative:targets.map(t =>
        t.kind === 'text' && t.mode === 'append' ? {...t, mode:'replace' as const} : t)}};
    }
  } else if (req.negativeMode) {
    loadNotes.push('工作流没有可写负面词输入，未应用本次负面词设置');
  }
  if (req.width) values.width = req.width;
  if (req.height) values.height = req.height;
  if (seed !== undefined) values.seed = seed;
  if (req.steps !== undefined) values.steps = req.steps;
  if (req.cfg !== undefined) values.cfg = req.cfg;
  if (req.sampler) values.sampler_name = req.sampler;
  if (req.scheduler) values.scheduler = req.scheduler;
  if (req.mask && !mapping.slots.mask) return { ok: false, backend: 'comfy', error: '工作流没有蒙版输入，已停止重绘' };
  for (const [i, ref] of refImages.entries()) {
    const key = 'image_' + (i + 1);
    if (!mapping.slots[key]) return { ok: false, backend: 'comfy', error: '工作流缺少参考图输入 ' + key };
    values[key] = ref;
  }
  if (req.mask && mapping.slots.mask) values.mask = req.mask;
  // extra 是逃生口：工作流里认出什么槽，就允许调用方填什么（length、denoise、fps……）
  for (const [key, value] of Object.entries(req.extra ?? {})) {
    if (mapping.slots[key] && value !== undefined && value !== null) values[key] = value;
  }
  for (const [index, lora] of (req.loras ?? []).entries()) {
    if (mapping.slots[`lora_${index + 1}_name`]) values[`lora_${index + 1}_name`] = lora.name;
    if (mapping.slots[`lora_${index + 1}_strength`] && lora.strength !== undefined) {
      values[`lora_${index + 1}_strength`] = lora.strength;
    }
  }

  try {
    filled = await fillWorkflow(workflow, mapping, values, {
      uploadImage: async (path) => client.upload(path, signal),
      inlineBase64: (path) => client.inline(path),
    });
  } catch (error: any) {
    return { ok: false, error: String(error?.message ?? error), backend: 'comfy' };
  }
  }

  const notes = [...(mapping?.warnings ?? []), ...filled.notes, ...loadNotes];
  if (req.negativeMode && req.negative && filled.applied.some(item => item.startsWith('negative→')) &&
      Object.values(filled.prompt).some((node:any) => node.class_type === 'KSampler' && node.inputs?.cfg === 1))
    notes.push('采样器 CFG 为 1，ComfyUI 可能跳过负面引导。已保留原参数');
  if (!filled.applied.some((item) => item.startsWith('prompt→'))) {
    return { ok: false, error: `工作流「${name}」没有可写的提示词入口：${describeSlots(mapping!)}`, backend: 'comfy' };
  }

  if (req.mask && /^(anime-animagine|realvis)-inpaint\.json$/i.test(name)) {
    const graph = filled.prompt;
    if (graph['5']?.class_type !== 'KSampler' || graph['21']?.class_type !== 'ImageCompositeMasked')
      throw Error('重绘工作流节点不匹配，请核对所选工作流。');
    const sampler = graph['5'].inputs;
    if (req.strength !== undefined) sampler.denoise = req.strength;
    if (sampler.denoise === 0) {
      // Zero is a strict no-diffusion request. Keep the guide (or the original) unchanged.
      graph['7'].inputs.images = ['10',0];
      notes.push('强度为零，直接保留引导图，不重新生成轮廓');
    } else if (guided || (/^anime/i.test(name) && sampler.denoise <= .3)) {
      graph['22'] = { class_type:'ImageBlend', inputs:{
        image1:['10',0],image2:['6',0],blend_mode:'normal',
        blend_factor:guided ? Math.min(.45,.14+sampler.denoise*.5) : .55,
      }};
      graph['21'].inputs.source = ['22',0];
    }
    notes.push('重绘强度 '+sampler.denoise);
  }
  let taskId = '';
  try {
    taskId = await client.submit(filled.prompt, signal);
    const item = await client.waitFor(taskId, signal, backend.timeoutMs);
    const outputs = client.collectFiles(item);
    if (!outputs.length) return { ok: false, error: 'ComfyUI 跑完了但没产出文件', backend: 'comfy' };
    const files: GenFile[] = [];
    for (const [index, file] of outputs.entries()) {
      const ext = (/\.([a-z0-9]{2,5})$/i.exec(file.filename)?.[1] ?? 'png').toLowerCase();
      const target = join(outDir, `comfy-${safeName(req.prompt, 20)}-${stamp()}-${index}.${ext}`);
      const bytes = await client.download(file, target, signal);
      files.push({ path: target, bytes, kind: /mp4|webm|mov|gif|webp/.test(ext) ? 'video' : 'image' });
    }
    return {
      ok: true,
      backend: 'comfy',
      files,
      seed,
      width: req.width,
      height: req.height,
      notes: [...notes, `工作流 ${name} · 任务 ${taskId}`],
      meta: { workflow: name, applied: filled.applied, taskId },
    };
  } catch (error: any) {
    const raw = String(error?.message ?? error);
    // 现拼的工作流出错时，把实际用到的模型点出来 —— 换底模是唯一出路时别让人猜。
    const used = (workflowMeta?.used ?? {}) as Record<string, string | undefined>;
    const parts = Object.entries(used)
      .filter(([key]) => key !== 'accelLora')
      .map(([key, value]) => `${key}=${value}`);
    const context = parts.length ? `（这次用的：${parts.join('，')}）` : '';
    return { ok: false, error: raw + context, backend: 'comfy' };
  }
}

/** LoadImage / ETN_* 都直接吃 png-jpg-webp，不需要在这里转格式。 */

/* ────────────────────────────── SD-WebUI ────────────────────────────── */

async function runSdWebui(req: GenRequest, ctx: ProviderContext): Promise<GenResult> {
  const { backend, outDir, signal } = ctx;
  const wanted = requestSize(req, backend);
  const size = snapSize(wanted.width, wanted.height, [], 8);
  const common: any = {
    prompt: req.prompt,
    negative_prompt: req.negative ?? '',
    width: size.width,
    height: size.height,
    steps: req.steps,
    cfg_scale: req.cfg,
    seed: req.seed ?? -1,
    sampler_name: req.sampler,
    batch_size: Math.max(1, Math.min(8, req.n ?? 1)),
  };
  if (req.model) common.override_settings = { sd_model_checkpoint: req.model };
  const endpoint = req.image ? '/sdapi/v1/img2img' : '/sdapi/v1/txt2img';
  if (req.image) {
    common.init_images = [b64(readFileSync(req.image))];
    common.denoising_strength = req.strength ?? 0.55;
    if (req.mask) {
      common.mask = b64(readFileSync(req.mask));
      common.inpaint_full_res = true;
      common.inpaint_full_res_padding = 32;
    }
  }
  const r = await httpJson(joinUrl(backend.baseUrl, endpoint), { method: 'POST', body: common, signal, timeoutMs: backend.timeoutMs });
  if (!r.ok) {
    const hint = /refused|10061/i.test(r.error ?? '') ? '（SD-WebUI 没在跑，注意要带 --api）' : '';
    return { ok: false, error: describeFailure(r, 'SD-WebUI 出图') + hint, backend: 'sdwebui' };
  }
  const images = Array.isArray(r.json?.images) ? r.json.images : [];
  if (!images.length) return { ok: false, error: 'SD-WebUI 没有返回图片', backend: 'sdwebui' };
  const files: GenFile[] = images.map((text: string, index: number) => {
    const bytes = decodeB64(stripDataUri(text));
    const path = saveBytes(bytes, outDir, `sd-${safeName(req.prompt, 20)}`, 'png');
    return { path, bytes: bytes.length, width: size.width, height: size.height, kind: 'image' as const };
  });
  let info: any = null;
  try {
    info = r.json?.info ? JSON.parse(r.json.info) : null;
  } catch {
    info = null;
  }
  return { ok: true, backend: 'sdwebui', files, seed: info?.seed ?? req.seed, width: size.width, height: size.height, meta: { info } };
}

/* ────────────────────────────── OpenAI 兼容 ────────────────────────────── */

/* 硅基流动是 OpenAI 兼容里的特例：/images/generations 要 image_size、batch_size，
 * 返回的是 images[].url，而且没有 /images/edits（图生图靠 Qwen-Image-Edit 的 image 参数）。
 * 只按地址识别，其他中转站 / 官方接口仍走原来的 OpenAI 分支。 */
const SILICONFLOW_HOST = /(^|\.)siliconflow\.(?:cn|com)$/i;
const SF_EDIT_MODEL = 'Qwen/Qwen-Image-Edit-2509';

function isSiliconflow(baseUrl: string): boolean {
  try {
    return SILICONFLOW_HOST.test(new URL(String(baseUrl ?? '').trim()).hostname);
  } catch {
    return false;
  }
}

function dataUriOfImage(path: string): string {
  const ext = extOf(path, 'png');
  const mime = ext === 'jpg' ? 'jpeg' : ext;
  return `data:image/${mime};base64,${b64(readFileSync(path))}`;
}

/** 宽高等比收进 160 万像素以内（约 1328x1328），并对齐到 16 的倍数。 */
function fitSiliconflowSize(width: number, height: number): { width: number; height: number } {
  const MAX_PIXELS = 1_600_000;
  let w = Math.max(256, Math.round(width / 16) * 16);
  let h = Math.max(256, Math.round(height / 16) * 16);
  if (w * h > MAX_PIXELS) {
    const k = Math.sqrt(MAX_PIXELS / (w * h));
    w = Math.max(256, Math.round((w * k) / 16) * 16);
    h = Math.max(256, Math.round((h * k) / 16) * 16);
  }
  return { width: w, height: h };
}

/** 有些模型只吃固定几档尺寸（Kolors 就是），照宽高比最近的一档吸过去。 */
const SF_SIZE_TABLES: Array<{ pattern: RegExp; sizes: Array<[number, number]> }> = [
  { pattern: /kolors/i, sizes: [[1024, 1024], [960, 1280], [768, 1024], [720, 1440], [720, 1280]] },
];

function pickAllowedSize(
  width: number,
  height: number,
  allowed: Array<[number, number]>,
): { width: number; height: number } {
  const wantedAspect = Math.log(Math.max(1, width) / Math.max(1, height));
  let best: [number, number] = allowed[0];
  let score = Number.POSITIVE_INFINITY;
  for (const size of allowed) {
    const aspect = Math.log(size[0] / size[1]);
    // 先比宽高比，像素数只当同比例时的次要取舍
    const next = Math.abs(aspect - wantedAspect) * 10 + Math.abs(size[0] * size[1] - width * height) / 1e7;
    if (next < score) {
      score = next;
      best = size;
    }
  }
  return { width: best[0], height: best[1] };
}

/** 从「Supported image_size values: 1024x1024, 960x1280…」这类报错里扒出可用的档位。 */
function parseSupportedSizes(message: unknown): Array<[number, number]> {
  const text = String(message ?? '');
  const sizes: Array<[number, number]> = [];
  for (const match of text.matchAll(/(\d{3,4})\s*[x×*]\s*(\d{3,4})/g)) {
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!sizes.some(([w, h]) => w === width && h === height)) sizes.push([width, height]);
  }
  return sizes;
}

async function runSiliconflow(req: GenRequest, ctx: ProviderContext, model: string): Promise<GenResult> {
  const { backend, outDir, signal } = ctx;
  const headers = { Authorization: `Bearer ${backend.apiKey}`, 'X-Enable-Watermark': '0' };
  const notes: string[] = [];
  const n = Math.max(1, Math.min(4, req.n ?? 1));
  const body: Record<string, any> = { model, prompt: req.prompt };
  let width: number | undefined;
  let height: number | undefined;

  const refs = [req.image, ...(req.refs ?? [])].filter((item): item is string => Boolean(item));
  if (req.mask || refs.length > 1) return { ok: false, backend: 'openai', error: '当前硅基接口不支持蒙版或多张参考图，未提交' };
  if (refs.length) {
    // 硅基没有 /images/edits：换成编辑模型，把参考图放进 image。
    const edit = /(?:edit|kontext)/i.test(model) ? model : SF_EDIT_MODEL;
    if (edit !== model) notes.push(`图生图换成了 ${edit}（${model} 不吃参考图）`);
    body.model = edit;
    body.image = dataUriOfImage(refs[0]);


  } else {
    const wanted = requestSize(req, backend);
    const table = SF_SIZE_TABLES.find((item) => item.pattern.test(model));
    const fit = table
      ? pickAllowedSize(wanted.width, wanted.height, table.sizes)
      : fitSiliconflowSize(wanted.width, wanted.height);
    width = fit.width;
    height = fit.height;
    body.image_size = formatSizeOf(fit);
    body.batch_size = n;
    if (fit.width !== wanted.width || fit.height !== wanted.height)
      notes.push(
        table
          ? `该模型只吃固定几档尺寸，${wanted.width}x${wanted.height} 换成 ${fit.width}x${fit.height}`
          : `尺寸按接口上限收到 ${fit.width}x${fit.height}`,
      );
  }

  const negative = String(req.negative ?? '').trim();
  if (negative) body.negative_prompt = negative;
  if (typeof req.seed === 'number') body.seed = req.seed;
  if (typeof req.steps === 'number' && req.steps > 0)
    body.num_inference_steps = Math.max(1, Math.min(100, Math.round(req.steps)));
  if (typeof req.cfg === 'number' && req.cfg > 0) body.guidance_scale = req.cfg;

  const url = joinUrl(backend.baseUrl, '/images/generations');
  const post = () => httpJson(url, { method: 'POST', headers, signal, timeoutMs: backend.timeoutMs, body });
  let r = await post();
  // 兜底：模型报「只认这些尺寸」时，按它给的档位重发一次。
  if (!r.ok && typeof body.image_size === 'string') {
    const allowed = parseSupportedSizes(r.json?.message);
    if (allowed.length >= 2) {
      const [rawW, rawH] = String(body.image_size).split('x').map((item) => Number(item));
      const fixed = pickAllowedSize(
        Number.isFinite(rawW) && rawW > 0 ? rawW : width || 1024,
        Number.isFinite(rawH) && rawH > 0 ? rawH : height || 1024,
        allowed,
      );
      if (formatSizeOf(fixed) !== body.image_size) {
        notes.push(`接口只认 ${allowed.length} 档尺寸，已从 ${body.image_size} 改到 ${fixed.width}x${fixed.height}`);
        body.image_size = formatSizeOf(fixed);
        width = fixed.width;
        height = fixed.height;
        r = await post();
      }
    }
  }
  if (!r.ok) return { ok: false, error: describeFailure(r, '硅基流动出图'), backend: 'openai' };
  const list: any[] = Array.isArray(r.json?.images)
    ? r.json.images
    : Array.isArray(r.json?.data)
      ? r.json.data
      : [];
  const links = list.map((item) => (typeof item?.url === 'string' ? item.url : '')).filter(Boolean);
  if (!links.length) return { ok: false, error: '接口没有返回图片地址', backend: 'openai' };
  const files: GenFile[] = [];
  for (const link of links) {
    const file = await downloadTo(link, outDir, `sf-${safeName(req.prompt, 20)}`, signal);
    files.push({ path: file.path, bytes: file.bytes, kind: 'image' });
  }
  if (!files.length) return { ok: false, error: '接口返回里没有可用的图片数据', backend: 'openai' };
  return {
    ok: true,
    backend: 'openai',
    files,
    width,
    height,
    seed: typeof r.json?.seed === 'number' ? r.json.seed : req.seed,
    notes,
    meta: { model: String(body.model) },
  };
}

async function runOpenai(req: GenRequest, ctx: ProviderContext): Promise<GenResult> {
  const { backend, outDir, signal } = ctx;
  if (!backend.apiKey) return { ok: false, error: '没填 API Key', backend: 'openai' };
  const model = req.model || backend.model || 'gpt-image-1';
  if (isSiliconflow(backend.baseUrl)) return runSiliconflow(req, ctx, model);
  const dalle3 = /dall-e-3/i.test(model);
  const allowed: Array<[number, number]> = dalle3
    ? [[1024, 1024], [1792, 1024], [1024, 1792]]
    : [[1024, 1024], [1536, 1024], [1024, 1536]];
  const wanted = requestSize(req, backend);
  const snapped = snapSize(wanted.width, wanted.height, allowed);
  const headers = { Authorization: `Bearer ${backend.apiKey}` };
  const n = Math.max(1, Math.min(dalle3 ? 1 : 4, req.n ?? 1));

  let r;
  if (req.image) {
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', req.prompt);
    form.append('n', String(n));
    form.append('size', formatSizeOf(snapped));
    if (!dalle3) form.append('response_format', 'b64_json');
    form.append('image', new Blob([readFileSync(req.image)], { type: 'image/png' }), 'image.png');
    if (req.mask) form.append('mask', new Blob([readFileSync(req.mask)], { type: 'image/png' }), 'mask.png');
    r = await httpJson(joinUrl(backend.baseUrl, '/images/edits'), { method: 'POST', form, headers, signal, timeoutMs: backend.timeoutMs });
  } else {
    r = await httpJson(joinUrl(backend.baseUrl, '/images/generations'), {
      method: 'POST',
      headers,
      signal,
      timeoutMs: backend.timeoutMs,
      body: {
        model,
        prompt: req.prompt,
        n,
        size: formatSizeOf(snapped),
        response_format: dalle3 ? 'url' : 'b64_json',
        ...(req.extra?.quality ? { quality: req.extra.quality } : {}),
      },
    });
  }
  if (!r.ok) return { ok: false, error: describeFailure(r, 'OpenAI 兼容接口出图'), backend: 'openai' };
  const data = Array.isArray(r.json?.data) ? r.json.data : [];
  if (!data.length) return { ok: false, error: '接口没有返回图片', backend: 'openai' };
  const files: GenFile[] = [];
  for (const entry of data) {
    if (typeof entry?.b64_json === 'string') {
      const bytes = decodeB64(stripDataUri(entry.b64_json));
      const path = saveBytes(bytes, outDir, `oa-${safeName(req.prompt, 20)}`, 'png');
      files.push({ path, bytes: bytes.length, kind: 'image' });
    } else if (typeof entry?.url === 'string') {
      const file = await downloadTo(entry.url, outDir, `oa-${safeName(req.prompt, 20)}`, signal);
      files.push({ path: file.path, bytes: file.bytes, kind: 'image' });
    }
  }
  if (!files.length) return { ok: false, error: '接口返回里没有可用的图片数据', backend: 'openai' };
  return {
    ok: true,
    backend: 'openai',
    files,
    width: snapped.width,
    height: snapped.height,
    notes: snapped.adjusted ? [`尺寸吸到了 ${snapped.width}x${snapped.height}（该模型只接受固定档位）`] : [],
    meta: { model },
  };
}

/* ────────────────────────────── Google Gemini ────────────────────────────── */

async function runGemini(req: GenRequest, ctx: ProviderContext): Promise<GenResult> {
  const { backend, outDir, signal } = ctx;
  if (!backend.apiKey) return { ok: false, error: '没填 API Key', backend: 'gemini' };
  const model = req.model || backend.model || 'gemini-2.5-flash-image';
  const parts: any[] = [{ text: req.prompt }];
  if (req.image) {
    parts.push({ inline_data: { mime_type: 'image/png', data: b64(readFileSync(req.image)) } });
  }
  const r = await httpJson(joinUrl(backend.baseUrl, `/v1beta/models/${encodeURIComponent(model)}:generateContent`), {
    method: 'POST',
    headers: { 'x-goog-api-key': backend.apiKey },
    body: { contents: [{ role: 'user', parts }] },
    signal,
    timeoutMs: backend.timeoutMs,
  });
  if (!r.ok) return { ok: false, error: describeFailure(r, 'Gemini 出图'), backend: 'gemini' };
  const candidates = Array.isArray(r.json?.candidates) ? r.json.candidates : [];
  const replyParts = candidates[0]?.content?.parts ?? [];
  const files: GenFile[] = [];
  const texts: string[] = [];
  for (const part of replyParts) {
    const inline = part?.inlineData ?? part?.inline_data;
    if (typeof inline?.data === 'string') {
      const bytes = decodeB64(stripDataUri(inline.data));
      const path = saveBytes(bytes, outDir, `gem-${safeName(req.prompt, 20)}`, imageExtFromMime(inline.mimeType ?? inline.mime_type));
      files.push({ path, bytes: bytes.length, kind: 'image' });
    } else if (typeof part?.text === 'string' && part.text.trim()) {
      texts.push(part.text.trim());
    }
  }
  if (!files.length) {
    return { ok: false, error: `Gemini 只回了文字，没有图片：${texts.join(' ').slice(0, 300) || '（空）'}`, backend: 'gemini' };
  }
  return {
    ok: true,
    backend: 'gemini',
    files,
    notes: ['Gemini 不接受尺寸参数，出图尺寸由模型决定', ...(texts.length ? [`附言：${texts.join(' ').slice(0, 200)}`] : [])],
    meta: { model },
  };
}

/* ────────────────────────────── 通义万相 ────────────────────────────── */

async function runDashscope(req: GenRequest, ctx: ProviderContext): Promise<GenResult> {
  const { backend, outDir, signal } = ctx;
  if (!backend.apiKey) return { ok: false, error: '没填 API Key', backend: 'dashscope' };
  if (req.image || req.mask) return { ok: false, error: '万相这里只接了文生图；图生图要另配模型接口', backend: 'dashscope' };
  const model = req.model || backend.model || 'wanx2.2-t2i-flash';
  const wanted = requestSize(req, backend);
  const snapped = snapSize(wanted.width, wanted.height, [[1024, 1024], [720, 1280], [1280, 720]]);
  const headers = { Authorization: `Bearer ${backend.apiKey}`, 'X-DashScope-Async': 'enable' };
  const r = await httpJson(joinUrl(backend.baseUrl, '/api/v1/services/aigc/text2image/image-synthesis'), {
    method: 'POST',
    headers,
    body: {
      model,
      input: { prompt: req.prompt, ...(req.negative ? { negative_prompt: req.negative } : {}) },
      parameters: { size: `${snapped.width}*${snapped.height}`, n: Math.max(1, Math.min(4, req.n ?? 1)), ...(req.seed !== undefined ? { seed: req.seed } : {}) },
    },
    signal,
    timeoutMs: 60_000,
  });
  if (!r.ok) return { ok: false, error: describeFailure(r, '万相提交任务'), backend: 'dashscope' };
  const taskId = r.json?.output?.task_id;
  if (typeof taskId !== 'string' || !taskId) return { ok: false, error: '万相没返回任务编号', backend: 'dashscope' };

  const deadline = Date.now() + backend.timeoutMs;
  while (Date.now() < deadline) {
    await sleep(3000, signal);
    const poll = await httpJson(joinUrl(backend.baseUrl, `/api/v1/tasks/${encodeURIComponent(taskId)}`), {
      headers: { Authorization: `Bearer ${backend.apiKey}` },
      signal,
      timeoutMs: 30_000,
    });
    if (!poll.ok) return { ok: false, error: describeFailure(poll, '查万相任务'), backend: 'dashscope' };
    const status = String(poll.json?.output?.task_status ?? '');
    if (status === 'SUCCEEDED') {
      const results = Array.isArray(poll.json?.output?.results) ? poll.json.output.results : [];
      const urls = results.map((item: any) => item?.url).filter((url: any) => typeof url === 'string');
      if (!urls.length) return { ok: false, error: '万相成功但没给图片地址', backend: 'dashscope' };
      const files: GenFile[] = [];
      for (const url of urls) {
        const file = await downloadTo(url, outDir, `wan-${safeName(req.prompt, 20)}`, signal);
        files.push({ path: file.path, bytes: file.bytes, width: snapped.width, height: snapped.height, kind: 'image' });
      }
      return { ok: true, backend: 'dashscope', files, width: snapped.width, height: snapped.height, seed: req.seed, meta: { model, taskId } };
    }
    if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
      const message = poll.json?.output?.message ?? poll.json?.message ?? '';
      return { ok: false, error: `万相任务 ${status}：${String(message).slice(0, 200)}`, backend: 'dashscope' };
    }
  }
  return { ok: false, error: `万相任务 ${taskId} 超时（${Math.round(backend.timeoutMs / 1000)} 秒），可稍后重试`, backend: 'dashscope' };
}

/* ────────────────────────────── 分发与体检 ────────────────────────────── */

const RUNNERS: Record<string, (req: GenRequest, ctx: ProviderContext) => Promise<GenResult>> = {
  comfy: runComfy,
  sdwebui: runSdWebui,
  openai: runOpenai,
  gemini: runGemini,
  dashscope: runDashscope,
};

export function backendName(cfg: StudioConfig, requested?: string): { name: string; backend: BackendCfg } | { error: string } {
  const name = String(requested ?? cfg.defaultBackend ?? 'comfy').trim().toLowerCase();
  const backend = cfg.backends[name];
  if (!backend) return { error: `没有这个后端：${name}（可选 comfy / sdwebui / openai / gemini / dashscope）` };
  if (!backend.enabled) return { error: `后端 ${name} 没启用，去设置页打开` };
  return { name, backend };
}

export async function runBackend(
  name: string,
  req: GenRequest,
  ctx: ProviderContext,
): Promise<GenResult> {
  const runner = RUNNERS[name];
  if (!runner) return { ok: false, error: `没有这个后端：${name}`, backend: name };
  if (!req.prompt || !String(req.prompt).trim()) return { ok: false, error: 'prompt 不能为空', backend: name };
  try {
    if (name !== 'comfy' || !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?=[:/]|$)/i.test(ctx.backend.baseUrl)) {
      const result = await runner(req, ctx);
      if (result.ok && req.negative && req.negativeMode && (name === 'openai' || name === 'gemini'))
        result.notes = [...(result.notes ?? []), '此后端不支持独立负面词，已跳过'];
      return result;
    }
    const signal = ctx.signal ?? new AbortController().signal;
    const release = await gpuLease('draw', signal);
    try {
      signal.throwIfAborted();
      const note = await ctx.beforeLocalDraw?.();
      signal.throwIfAborted();
      const result = await runner(req, ctx);
      if (note && result.ok) result.notes = [note, ...(result.notes ?? [])];
      return result;
    } finally { release(); }
  } catch (error: any) {
    return { ok: false, error: String(error?.message ?? error), backend: name };
  }
}

/** 各后端的健康检查：能便宜查到的就查，查不到只报「已配置」。 */
export async function health(name: string, backend: BackendCfg, signal?: AbortSignal): Promise<any> {
  const base = { backend: name, enabled: backend.enabled, baseUrl: backend.baseUrl, local: CAPS[name]?.local ?? false };
  try {
    if (name === 'comfy') {
      const client = new ComfyClient(backend.baseUrl, 10_000);
      const stats = await client.stats(signal);
      const device = stats?.devices?.[0] ?? {};
      return {
        ...base,
        online: true,
        version: stats?.system?.comfyui_version,
        device: String(device.name ?? '').split(':')[0],
        vramFreeMiB: Math.round(Number(device.vram_free ?? 0) / 1024 / 1024),
        vramTotalMiB: Math.round(Number(device.vram_total ?? 0) / 1024 / 1024),
      };
    }
    if (name === 'sdwebui') {
      const r = await httpJson(joinUrl(backend.baseUrl, '/sdapi/v1/sd-models'), { signal, timeoutMs: 15_000 });
      const models = Array.isArray(r.json) ? r.json.map((m: any) => m.title ?? m.model_name) : [];
      return { ...base, online: r.ok, models: models.slice(0, 20) };
    }
    if (name === 'openai') {
      if (!backend.apiKey) return { ...base, online: null, reason: '没填 API Key' };
      const r = await httpJson(joinUrl(backend.baseUrl, '/models'), {
        headers: { Authorization: `Bearer ${backend.apiKey}` },
        signal,
        timeoutMs: 10_000,
      });
      return { ...base, online: r.ok, model: backend.model, reason: r.ok ? undefined : describeFailure(r, '查模型列表') };
    }
    if (name === 'gemini') {
      if (!backend.apiKey) return { ...base, online: null, reason: '没填 API Key' };
      const r = await httpJson(joinUrl(backend.baseUrl, '/v1beta/models'), {
        headers: { 'x-goog-api-key': backend.apiKey },
        signal,
        timeoutMs: 10_000,
      });
      return { ...base, online: r.ok, model: backend.model, reason: r.ok ? undefined : describeFailure(r, '查模型列表') };
    }
    if (name === 'dashscope') {
      return { ...base, online: null, model: backend.model, reason: backend.apiKey ? '异步接口，提交时才知道通不通' : '没填 API Key' };
    }
  } catch (error: any) {
    return { ...base, online: false, reason: String(error?.message ?? error) };
  }
  return { ...base, online: null };
}

export { listWorkflows };
