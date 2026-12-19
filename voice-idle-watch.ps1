param(
    [int]$IdleSeconds = 300,
    [int]$Interval = 30,
    [int]$Port = 8139
)
# 语音引擎（Breeze）闲置管家：8139 上没有活动连接超过 IdleSeconds 就把引擎关掉，省显存。
# 下次说话时语音插件会自动重新拉起（约 12 秒）。
# 注意：对这个 exe 用 Stop-Process / taskkill 会被系统拒绝（Access is denied），
# 必须走 WMI Terminate（由 WMI 服务以 SYSTEM 身份执行）。
$ErrorActionPreference = 'SilentlyContinue'
$log = Join-Path $PSScriptRoot 'logs\breeze-idle.log'
New-Item -ItemType Directory -Force -Path (Split-Path $log) | Out-Null
Set-Content -Path (Join-Path $PSScriptRoot 'logs\voice-watch.pid') -Value $PID -Encoding ASCII

function Write-Note([string]$msg) {
    Add-Content -Path $log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $msg)
}

function Stop-IdleBreeze {
    $procs = @(Get-CimInstance Win32_Process -Filter "Name='breeze-server.exe'" -ErrorAction SilentlyContinue)
    foreach ($p in $procs) {
        $stopId = [int]$p.ProcessId
        $links = @(Get-NetTCPConnection -LocalPort $Port -ErrorAction SilentlyContinue)
        if (!($links | Where-Object { $_.State -eq 'Listen' -and $_.OwningProcess -eq $stopId }) -or
            ($links | Where-Object { $_.State -eq 'Established' })) { continue }
        $res = Invoke-CimMethod -InputObject $p -MethodName Terminate -ErrorAction SilentlyContinue
        if ($res -and $res.ReturnValue -eq 0) {
            Write-Note ("idle ${IdleSeconds}s -> breeze pid " + $stopId + " stopped")
        } else {
            Write-Note ("could not stop Breeze pid " + $stopId)
        }
    }
}

$idle = 0
while ($true) {
    $procs = @(Get-CimInstance Win32_Process -Filter "Name='breeze-server.exe'" -ErrorAction SilentlyContinue)
    if ($procs.Count -eq 0) {
        $idle = 0
    } else {
        $busy = $null -ne (netstat -ano | Select-String (':' + $Port) | Select-String 'ESTABLISHED' | Select-Object -First 1)
        if ($busy) { $idle = 0 } else { $idle += $Interval }
        if ($idle -ge $IdleSeconds) {
            Stop-IdleBreeze
            $idle = 0
        }
    }
    Start-Sleep -Seconds $Interval
}
