param([string]$Root='D:\whalelife',[string]$ComfyRoot='D:\ComfyUI')
$ErrorActionPreference='Stop'
$mods=@{}
$manifest=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Raw -Encoding UTF8|ConvertFrom-Json
$mods[$manifest.module]=@{path=$PSScriptRoot;files=$manifest.files}
$choices=@()
$dir=Join-Path $Root 'backups'
if(Test-Path -LiteralPath $dir){
 foreach($d in Get-ChildItem -LiteralPath $dir -Directory -Filter 'module-*'|Sort-Object LastWriteTime -Descending){
  if($d.Attributes -band [IO.FileAttributes]::ReparsePoint){continue}
  $r=Join-Path $d.FullName 'restore.json'
  if(!(Test-Path -LiteralPath $r)){continue}
  try{$record=Get-Content -LiteralPath $r -Raw -Encoding UTF8|ConvertFrom-Json}catch{continue}
  if(!$record.module -or !$mods.ContainsKey($record.module) -or !$record.changes){continue}
  $mod=$mods[$record.module]
  $valid=$true
  foreach($item in $record.changes){
   $entry=@($mod.files|Where-Object path -eq $item.path)
   if($entry.Count -ne 1 -or $entry[0].sha256 -eq $item.old){$valid=$false;break}
  }
  if(!$valid){continue}
  $choices+=@(@{path=$d.FullName;script=(Join-Path $mod.path 'apply.ps1');module=$record.module})
  Write-Host "$($choices.Count)  $($record.module)  $($d.LastWriteTime.ToString('yyyy-MM-dd HH:mm'))  $($record.changes.Count) 个文件  $($d.Name)"
 }
}
if(!$choices.Count){Write-Host '未找到匹配的安装备份。为保护原文件，不执行删除。';return}
Write-Host '按安装记录恢复。合集安装会整体还原。请先退出相关程序，并先关闭相关守护任务，保留脚本以便校验。'
$n=Read-Host '选择记录编号，0 退出'
if($n -notmatch '^[1-9]\d*$' -or [int]$n -gt $choices.Count){return}
$p=$choices[([int]$n-1)]
if((Read-Host "确认恢复 $($p.module) 安装前的文件？输入 YES 继续") -cne 'YES'){return}
& $p.script -Root $Root -ComfyRoot $ComfyRoot -Restore $p.path
Write-Host '文件还原完成。'
