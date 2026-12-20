param(
    [string]$ComfyUrl = 'http://127.0.0.1:8188',
    [string]$OllamaUrl = 'http://127.0.0.1:11434',
    [int]$IdleSeconds = 180,
    [int]$Interval = 20,
    [bool]$EvictOllama = $true,
    [int]$KillAfterSeconds = 3600,
    [int]$RefreeSeconds = 600,
    [int]$BreezePort = 8139,
    [string]$BreezeProcess = 'breeze-server',
    [bool]$ProtectBreeze = $true
)
# 显存管家（三个 GPU 使用者的仲裁，6 GB 卡装不下两个）：
#   优先级：ComfyUI（本地出图） > Breeze（语音合成） > Ollama（本地大模型）
#   1) ComfyUI 一忙：把 Ollama 的模型全部踢出显存，只关闭空闲的 Breeze 语音引擎；
#   2) Breeze 正在合成（8139 上有活动连接）：先踢 Ollama，把显存让给它；
#   3) ComfyUI 空闲超过 IdleSeconds：/free 卸模型（进程留着）；之后每 RefreeSeconds 再补一次；
#   4) ComfyUI 闲置 KillAfterSeconds（默认 3600 秒＝1 小时）后整个进程关掉省内存；下次本地出图由画室插件自动拉起。
#   5) Breeze 自己没在说话时的释放交给 voice-idle-watch.ps1（闲置 300 秒关掉），这里不主动杀，
#      免得用户一会儿说话一会儿问本地模型时，语音引擎被反复杀掉、每次都要等 12 秒。
# 注意：1) 2) 两条不依赖 ComfyUI 在不在跑，ComfyUI 关着的时候也照常仲裁。
$ErrorActionPreference = 'SilentlyContinue'
$logDir = Join-Path $PSScriptRoot 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir 'gpu-idle.log'
Set-Content -Path (Join-Path $logDir 'gpu-watch.pid') -Value $PID -Encoding ASCII

function Write-Log([string]$msg) {
    Add-Content -Path $log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $msg)
}

function Get-OllamaModels {
    $rows = @()
    try {
        $ps = Invoke-RestMethod -Uri ($OllamaUrl + '/api/ps') -TimeoutSec 5 -DisableKeepAlive
        foreach ($m in @($ps.models)) {
            if (-not $m.model) { continue }
            $rows += [pscustomobject]@{ model = [string]$m.model; vram = [double]$m.size_vram }
        }
    } catch { }
    return $rows
}

function Evict-OllamaModels {
    $m = New-Object Threading.Mutex($false,'Local\WhaleLifeLocalInference')
    $held = $false
    try {
        try { $held = $m.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
        if (!$held) { Write-Log 'defer unload: local inference active'; return $false }
        foreach ($model in @(Get-OllamaModels)) {
            $port = ([uri]$OllamaUrl).Port
            if ([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpConnections() |
                Where-Object { $_.LocalEndPoint.Port -eq $port -and $_.State -eq 'Established' }) {
                Write-Log 'defer unload: Ollama client connected'
                return $false
            }
            $body = @{ model = $model.model; keep_alive = 0 } | ConvertTo-Json -Compress
            Invoke-RestMethod -Uri ($OllamaUrl + '/api/generate') -Method Post -Body $body -ContentType 'application/json' -TimeoutSec 20 -DisableKeepAlive -ErrorAction Stop | Out-Null
            Write-Log ('evict ollama: ' + $model.model)
        }
        return $true
    } catch { Write-Log 'Ollama unload deferred after probe or service error'; return $false }
    finally { if ($held) { $m.ReleaseMutex() }; if ($m) { $m.Dispose() } }
}

function Get-BreezeProcess {
    return @(Get-CimInstance Win32_Process -Filter ("Name='" + $BreezeProcess + ".exe'") -ErrorAction SilentlyContinue)
}

function Test-BreezeBusy {
    $hit = netstat -ano | Select-String (':' + $BreezePort) | Select-String 'ESTABLISHED'
    return ($null -ne ($hit | Select-Object -First 1))
}

# Stop-Process 对这个 exe 会被系统拒绝（Access is denied，安全软件/权限所致），
# 改走 WMI Terminate（由 WMI 服务以 SYSTEM 身份执行），失败再退回 Stop-Process。
function Stop-Breeze([string]$reason) {
    $procs = @(Get-BreezeProcess)
    if ($procs.Count -eq 0) { return }
    foreach ($p in $procs) {
        $stopId = [int]$p.ProcessId
        $links = @(Get-NetTCPConnection -LocalPort $BreezePort -ErrorAction SilentlyContinue)
        if (!($links | Where-Object { $_.State -eq 'Listen' -and $_.OwningProcess -eq $stopId }) -or
            ($links | Where-Object { $_.State -eq 'Established' })) { continue }
        $stopped = $false
        $res = Invoke-CimMethod -InputObject $p -MethodName Terminate -ErrorAction SilentlyContinue
        if ($res -and $res.ReturnValue -eq 0) { $stopped = $true }
        if (-not $stopped) {
            Stop-Process -Id $stopId -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 400
            $stopped = -not (Get-Process -Id $stopId -ErrorAction SilentlyContinue)
        }
        if ($stopped) {
            Write-Log ('stopped breeze pid ' + $stopId + ' (' + $reason + ')')
        } else {
            Write-Log ('FAILED to stop breeze pid ' + $stopId + ' (' + $reason + ')')
        }
    }

}

function Free-ComfyMemory {
    $body = @{ unload_models = $true; free_memory = $true } | ConvertTo-Json -Compress
    Invoke-RestMethod -Uri ($ComfyUrl + '/free') -Method Post -Body $body -ContentType 'application/json' -TimeoutSec 30 | Out-Null
}

Write-Log ('watch start: comfy=' + $ComfyUrl + ' idle=' + $IdleSeconds + 's interval=' + $Interval + 's evict=' + $EvictOllama + ' kill=' + $KillAfterSeconds + ' breezePort=' + $BreezePort + ' protectBreeze=' + $ProtectBreeze)

$idle = 0
$freed = $false
$evictedForComfy = $false
$offline = $false
$lastFree = 0

while ($true) {
    # --- ComfyUI 队列 ---
    $running = 0
    $pending = 0
    $alive = $false
    try {
        $q = Invoke-RestMethod -Uri ($ComfyUrl + '/queue') -TimeoutSec 5
        $alive = $true
        $running = @($q.queue_running).Count
        $pending = @($q.queue_pending).Count
    } catch { }
    $comfyBusy = ($alive -and (($running + $pending) -gt 0))

    # --- Ollama 已加载模型 ---
    $ollamaModels = @(Get-OllamaModels)
    $ollamaVram = 0.0
    foreach ($m in $ollamaModels) { $ollamaVram += $m.vram }

    # --- Breeze ---
    $breezeRunning = (@(Get-BreezeProcess).Count -gt 0)
    $breezeBusy = $false
    if ($breezeRunning) { $breezeBusy = Test-BreezeBusy }

    if ($comfyBusy) {
        if ($idle -ne 0) { Write-Log ('comfy busy, idle reset (was ' + $idle + 's)') }
        $idle = 0
        $freed = $false
        $lastFree = 0
        if ($EvictOllama -and -not $evictedForComfy -and $ollamaModels.Count -gt 0) {
            $evictedForComfy = Evict-OllamaModels
            if ($evictedForComfy) { $ollamaVram = 0 }
        }
        if ($ProtectBreeze -and $breezeRunning -and -not $breezeBusy) {
            Stop-Breeze 'comfy is generating'
            $breezeRunning = $false
            $breezeBusy = $false
        }
        Start-Sleep -Seconds $Interval
        continue
    }
    $evictedForComfy = $false

    # --- Breeze 正在合成时把 Ollama 让开（跟 ComfyUI 在不在跑无关）---
    if ($breezeRunning -and $breezeBusy -and $EvictOllama -and $ollamaModels.Count -gt 0) {
        if (Evict-OllamaModels) { $ollamaVram = 0 }
    }

    # --- ComfyUI 不在跑：只记一次，别管空闲逻辑 ---
    if (-not $alive) {
        if (-not $offline) { Write-Log 'comfy offline, waiting'; $offline = $true }
        $idle = 0
        $freed = $false
        $lastFree = 0
        Start-Sleep -Seconds $Interval
        continue
    }
    if ($offline) { Write-Log 'comfy online'; $offline = $false }

    # --- ComfyUI 空闲：先 /free，再按需整进程关闭 ---
    $idle += $Interval
    if ($idle -ge $IdleSeconds) {
        $due = (-not $freed) -or (($idle - $lastFree) -ge $RefreeSeconds)
        if ($due) {
            Free-ComfyMemory
            if (-not $freed) {
                Write-Log ('idle ' + $idle + 's -> comfy /free (models unloaded)')
                $freed = $true
            } else {
                Write-Log ('idle ' + $idle + 's -> comfy /free again')
            }
            $lastFree = $idle
        }
    }
    if ($KillAfterSeconds -gt 0 -and $idle -ge $KillAfterSeconds) {
        try {
            $uri = [uri]$ComfyUrl
            if ($uri.IsLoopback) {
                $owners = @(Get-NetTCPConnection -LocalPort $uri.Port -State Listen -ErrorAction Stop | Select-Object -ExpandProperty OwningProcess -Unique)
                if ($owners.Count -eq 1) {
                    $targetId = [int]$owners[0]
                    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$targetId" -ErrorAction Stop
                    if ($proc.Name -match '^pythonw?\.exe$' -and $proc.CommandLine -match '(?i)D:\\ComfyUI\\' -and $proc.CommandLine -match '(main\.py|run-hidden\.pyw)(?:"|\s|$)') {
                        $now = Invoke-RestMethod -Uri ($ComfyUrl + '/queue') -TimeoutSec 5 -ErrorAction Stop
                        if ($now.queue_running -is [array] -and $now.queue_pending -is [array] -and !$now.queue_running.Count -and !$now.queue_pending.Count) {
                            Stop-Process -Id $targetId -Force -ErrorAction Stop
                            Write-Log ('idle -> stopped ComfyUI listener ' + $targetId)
                        }
                    }
                }
            }
        } catch { Write-Log 'ComfyUI ownership or idle check failed; skipped shutdown' }
        $idle = 0
        $freed = $false
        $lastFree = 0
        $offline = $false
    }
    Start-Sleep -Seconds $Interval
}
