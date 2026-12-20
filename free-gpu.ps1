# Free GPU VRAM before a local ComfyUI generation.
# ComfyUI has the highest priority on this 6 GB card, so it evicts:
#   - every model loaded by Ollama (keep_alive = 0)
#   - the Breeze TTS engine (WMI Terminate; Stop-Process/taskkill are denied for that exe)
# Exception: if Breeze is serving a voice request right now (ESTABLISHED connection on 8139),
# it is left alone so a playing voice reply is not cut off; Ollama is still unloaded.
# Called by the studio image plugin right before a local draw, and it is also safe to run by hand.
# ASCII-only: Windows PowerShell 5.1 reads .ps1 as ANSI.
param(
  [string]$OllamaUrl = 'http://127.0.0.1:11434',
  [string]$BreezeProcess = 'breeze-server',
  [int]$BreezePort = 8139
)

$ErrorActionPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSCommandPath
$log = Join-Path $root 'logs\gpu-free.log'
$results = @()

function Note([string]$msg) {
  $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $msg
  Add-Content -LiteralPath $log -Value $line
}

# 1) Ollama models
try {
  $ps = Invoke-RestMethod -Uri ($OllamaUrl + '/api/ps') -TimeoutSec 5 -DisableKeepAlive -ErrorAction Stop
  foreach ($m in @($ps.models)) {
    if (-not $m.model) { continue }
    $port = ([uri]$OllamaUrl).Port
    if ([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpConnections() |
        Where-Object { $_.LocalEndPoint.Port -eq $port -and $_.State -eq 'Established' }) {
      Note 'defer unload: Ollama client connected'
      break
    }
    $body = @{ model = $m.model; keep_alive = 0 } | ConvertTo-Json -Compress
    Invoke-RestMethod -Uri ($OllamaUrl + '/api/generate') -Method Post -Body $body -ContentType 'application/json' -TimeoutSec 15 -DisableKeepAlive -ErrorAction Stop | Out-Null
    $results += ('ollama unloaded: ' + $m.model)
    Note ('unloaded ollama model ' + $m.model)
  }
} catch {
  Note ('ollama probe failed: ' + $_.Exception.Message)
}

# 2) Breeze TTS engine -- only when it is not busy with a voice request.
#    An ESTABLISHED connection on 8139 means Breeze is synthesizing/serving audio at this
#    very moment; terminating it would cut the reply off mid-sentence.
$breezeBusy = $false
$active = netstat -ano | Select-String (':' + $BreezePort) | Select-String 'ESTABLISHED'
if ($active) { $breezeBusy = $true }

if ($breezeBusy) {
  Note 'breeze busy (voice playing), kept'
  $results += 'breeze kept (voice playing)'
} else {
  $breeze = @(Get-CimInstance Win32_Process -Filter ("Name='" + $BreezeProcess + ".exe'") -ErrorAction SilentlyContinue)
  foreach ($p in $breeze) {
    $stopId = [int]$p.ProcessId
        $links = @(Get-NetTCPConnection -LocalPort $BreezePort -ErrorAction SilentlyContinue)
        if (!($links | Where-Object { $_.State -eq 'Listen' -and $_.OwningProcess -eq $stopId }) -or
            ($links | Where-Object { $_.State -eq 'Established' })) { continue }
    $res = Invoke-CimMethod -InputObject $p -MethodName Terminate -ErrorAction SilentlyContinue
    if ($res -and $res.ReturnValue -eq 0) {
      $results += ('breeze stopped: pid ' + $stopId)
      Note ('stopped breeze pid ' + $stopId)
    } else {
      Note ('failed to stop breeze pid ' + $stopId)
    }
  }
}

if ($results.Count -eq 0) {
  Note 'nothing to free (no ollama models, no breeze)'
  Write-Output 'GPU already free'
} else {
  Write-Output ($results -join '; ')
}
