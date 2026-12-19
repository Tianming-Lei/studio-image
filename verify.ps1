param([string]$Root='D:\whalelife',[string]$ComfyRoot='D:\ComfyUI')
$ErrorActionPreference='Stop'
& (Join-Path $PSScriptRoot 'apply.ps1') -Root $Root -ComfyRoot $ComfyRoot -VerifyOnly
