/*! Copyright (c) 2026 WhaleLife contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { spawn } from 'node:child_process';
import { totalmem } from 'node:os';
import { join } from 'node:path';

export const limitedHost = process.platform === 'win32' && totalmem() <= 24 * 1024 ** 3;

// Windows releases the mutex on process exit. No model data, credentials or
// request text goes to PowerShell. Only a fixed workload identifier is passed.
const acquire = String.raw`
$ErrorActionPreference='Stop'
$m=New-Object Threading.Mutex($false,'Local\WhaleLifeLocalInference')
$held=$false
try {
  try { $held=$m.WaitOne(60000) } catch [Threading.AbandonedMutexException] { $held=$true }
  if(!$held){[Console]::WriteLine('busy');exit 1}
  if($job -in '4b','2b','voice'){
    $deadline=[DateTime]::UtcNow.AddSeconds(16)
    do {
      $free=[int]((Get-CimInstance Win32_OperatingSystem -Property FreeVirtualMemory -OperationTimeoutSec 4).FreeVirtualMemory/1024)
      $runners=@(Get-Process llama-server -ErrorAction Ignore)
      $warm=if($job -eq 'voice'){Get-Process breeze-server -ErrorAction Ignore}else{$runners}
      # On a small machine, allow a just-finished vision model to expire before loading Breeze.
      $cooling=$job -eq 'voice' -and $runners.Count -gt 0 -and $free -lt 8192
      $need=if($warm){2048}elseif($job -eq '4b'){7168}elseif($job -eq '2b'){5120}else{5632}
      if(!$cooling -and $free -ge $need){break}
      if($cooling -and [DateTime]::UtcNow -ge $deadline){[Console]::WriteLine('busy');exit 1}
      if([DateTime]::UtcNow -ge $deadline){[Console]::WriteLine("memory $free $need");exit 1}
      Start-Sleep -Milliseconds 700
    }while($true)
  }
  [Console]::WriteLine('ready')
  [void][Console]::ReadLine()
} finally {if($held){$m.ReleaseMutex()};$m.Dispose()}
`;

export async function gpuLease(job: '4b' | '2b' | 'voice' | 'draw', signal: AbortSignal): Promise<() => void> {
  signal.throwIfAborted();
  if (!limitedHost) return () => {};
  if (typeof job !== 'string' || !['4b','2b','voice','draw'].includes(job)) throw new Error('未知本地任务。');
  const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', "$job='" + job + "'\n" + acquire],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let reply = '', settled = false;
    const timeout = setTimeout(() => stop(new Error('本机计算资源等待超时。')), 82_000);
    const cancel = () => stop(signal.reason || new Error('已取消'));
    function stop(error?: unknown) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      if (error) {
        child.kill();
        reject(error);
      } else resolve(() => child.stdin.end('\n'));
    }
    signal.addEventListener('abort', cancel, { once: true });
    child.stdin.on('error', () => {});
    child.once('error', () => stop(new Error('无法启动本地资源检查。')));
    child.once('close', () => stop(new Error('本地资源检查未完成。')));
    child.stdout.on('data', chunk => {
      reply += chunk.toString();
      if (!reply.includes('\n')) return;
      if (reply.trim() === 'ready') return stop();
      const low = /^memory (\d+) (\d+)$/.exec(reply.trim());
      stop(new Error(low ? '系统可用提交额度仅 ' + low[1] + ' MiB，低于本次预留的 ' + low[2] + ' MiB，请稍后再试。'
        : '本地绘图、语音或识图仍在运行，请稍后再试。'));
    });
  });
}
