/*! Copyright (c) 2026 WhaleLife contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// Per-install policy. Each plugin ships this module inside its own process.
import type { ModelConnection } from 'whalelife';
import { gpuLease, limitedHost } from './gpu-lease.ts';
import { Agent, fetch } from 'undici';

export const primaryId = 'model_sf_qwen35vl4b';
export const backupId = 'model_qwen35vl4b';
export const cloudMs = 150_000;
export const localMs = 100_000;
export type VisualInput = {
  system?: string;
  question: string;
  images: string[];
  tokens: number;
  json?: boolean;
};
export type LocalAnswer = {
  model: string;
  choices: { message: { role: 'assistant'; content: string }; finish_reason: 'stop' | 'length' }[];
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
};

function transient(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const err = e as Error & { code?: string; status?: number; cause?: {code?: string} };
  if (typeof err.status === 'number') return [408, 429, 500, 502, 503, 504, 520, 522, 524].includes(err.status);
  if (err.name === 'TimeoutError' || err.code === 'cloud_vision_timeout') return true;
  return ['ETIMEDOUT','EAI_AGAIN','ECONNREFUSED','ECONNRESET','EHOSTUNREACH','ENETUNREACH',
    'ENOTFOUND','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET']
    .includes(err.cause?.code ?? err.code ?? '');
}

function localValid(c: ModelConnection) {
  return c?.id === backupId && c.model === 'qwen3.5:4b' && c.protocol === 'openai-compatible'
    && ['chat', 'custom'].includes(c.type) && !c.proxy_url
    && /^http:\/\/(?:localhost|127\.0\.0\.1):11434\/v1\/?$/.test(c.base_url);
}
function resolveBackup(lookup: () => ModelConnection | Promise<ModelConnection>, signal: AbortSignal) {
  return new Promise<ModelConnection>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(lookup).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
async function runLocal(input: VisualInput, signal: AbortSignal): Promise<LocalAnswer> {
  signal.throwIfAborted();
  if (!input.images.length || input.images.length > 16 || input.images.some(x=>!x || !/^[A-Za-z0-9+/]+={0,2}$/.test(x))
      || input.images.reduce((n,x)=>n+x.length,0) > 32 * 1024 * 1024) throw Error('invalid frames');
  // Use the same system-wide GPU lease as drawing, voice and ordinary local vision.
  let release: (() => void) | undefined;
  const dispatcher = new Agent({ connect: { timeout: 8000 } });
  try {
    if (limitedHost) release = await gpuLease('4b',signal);
    const post = async (route: 'show'|'chat', data: object) => {
      signal.throwIfAborted();
      const res = await fetch('http://127.0.0.1:11434/api/'+route,{
        method:'POST', dispatcher, signal, redirect:'error',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify(data),
      });
      if (!res.ok || !res.body) { await res.body?.cancel(); throw Error('local service'); }
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of res.body) {
        signal.throwIfAborted();
        size += part.byteLength;
        if (size > 1024 * 1024) throw Error('output limit');
        parts.push(Buffer.from(part));
      }
      const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (!v || v.error || v.remote_model || v.remote_host
          || [v.model,v.name].some(x=>typeof x==='string' && /(?:^|[/:._-])cloud(?:$|[/:._-])/i.test(x)))
        throw Error('unverified local service');
      return v;
    };
    const model = 'qwen3.5:4b';
    const meta = await post('show',{model});
    if (!Array.isArray(meta.capabilities) || !meta.capabilities.includes('vision')) throw Error('local vision missing');
    const v = await post('chat',{
      model,stream:false,think:false,keep_alive:'12s',
      options:{num_predict:Math.min(Math.max(input.tokens,128),1024),temperature:0},
      ...(input.json ? {format:'json'} : {}),
      messages:[...(input.system ? [{role:'system',content:input.system}] : []),
        {role:'user',content:input.question,images:input.images}],
    });
    const text = v.message?.content;
    if (v.model !== model || v.done !== true || !['stop','length'].includes(v.done_reason)
        || v.message?.role !== 'assistant' || v.message?.tool_calls?.length || typeof text !== 'string'
        || !text.trim() || Buffer.byteLength(text)>16*1024) throw Error('no valid local result');
    const usage: LocalAnswer['usage'] = {};
    if (Number.isSafeInteger(v.prompt_eval_count) && v.prompt_eval_count>=0) usage.prompt_tokens=v.prompt_eval_count;
    if (Number.isSafeInteger(v.eval_count) && v.eval_count>=0) usage.completion_tokens=v.eval_count;
    if(usage.prompt_tokens!==undefined && usage.completion_tokens!==undefined)usage.total_tokens=usage.prompt_tokens+usage.completion_tokens;
    return {model,choices:[{message:{role:'assistant',content:text.trim()},finish_reason:v.done_reason}],usage};
  } finally { release?.(); await dispatcher.destroy().catch(()=>{}); }
}

// Only this explicit cloud binding is eligible. Caller cancellation always wins.
// No parallel inference, retries, persistent cache or credential forwarding.
export async function withVisionBackup<T>(
  c: ModelConnection, signal: AbortSignal,
  primary: (connection: ModelConnection, bounded: AbortSignal) => Promise<T>,
  lookup: () => ModelConnection | Promise<ModelConnection>,
  frames: () => VisualInput, convert: (answer: LocalAnswer) => T,
  limits?: {cloudMs:number;localMs:number},
): Promise<T> {
  signal.throwIfAborted();
  if (c.id !== primaryId) return primary(c,signal);
  if (c.model !== 'Qwen/Qwen3.5-4B' || !['chat','custom'].includes(c.type)
      || c.protocol !== 'openai-compatible' || !c.api_key?.trim() || c.proxy_url
      || !['https://api.siliconflow.cn/v1','https://api.siliconflow.cn/v1/'].includes(c.base_url))
    throw Object.assign(Error('云端识图连接或模型已变更，未发送图片。'),{code:'cloud_vision_config'});
  const ms = Math.min(limits?.cloudMs ?? cloudMs, cloudMs);
  // Reuse unused cloud time on a slow cold start without extending a batch.
  const end = performance.now() + (limits ? Math.min(230_000, limits.cloudMs + limits.localMs) : 230_000);
  const deadline=AbortSignal.timeout(ms);
  const bounded=AbortSignal.any([signal,deadline]);
  try {
    const result=await primary({...c,timeout_seconds:ms/1000},bounded);
    bounded.throwIfAborted();
    return result;
  } catch(error) {
    signal.throwIfAborted();
    if (!deadline.aborted && !transient(error)) throw error;
  }
  const left = Math.max(1, Math.floor(end - performance.now()));
  const local=AbortSignal.any([signal,AbortSignal.timeout(Math.min(left,localMs))]);
  try {
    const connection=await resolveBackup(lookup,local);
    local.throwIfAborted();
    if (!localValid(connection)) throw Error('local disabled');
    const result=await runLocal(frames(),local);
    local.throwIfAborted();
    return convert(result);
  } catch {
    signal.throwIfAborted();
    throw Object.assign(Error('云端识图暂不可用，本地 4B 也未完成。请稍后再试。'),{code:'vision_backup_failed'});
  }
}

