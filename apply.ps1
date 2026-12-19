# WhaleLife community module installer, 2026-12-20
[CmdletBinding(DefaultParameterSetName='Install')]
param(
 [string]$Root='D:\whalelife',[string]$ComfyRoot='D:\ComfyUI',
 [Parameter(ParameterSetName='Install')][switch]$DryRun,
 [Parameter(ParameterSetName='Verify')][switch]$VerifyOnly,
 [Parameter(Mandatory,ParameterSetName='Restore')][string]$Restore
)
$ErrorActionPreference='Stop'
function Read-JsonFile($file){ Get-Content -Raw -Encoding UTF8 -LiteralPath $file | ConvertFrom-Json }
function Digest($file){
 if(!(Test-Path -LiteralPath $file)){return '-'}
 if(!(Test-Path -LiteralPath $file -PathType Leaf)){throw "Not a file: $file"}
 $hash=[Security.Cryptography.SHA256]::Create()
 $stream=[IO.File]::OpenRead($file)
 try {return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-','').ToLowerInvariant()}
 finally {$stream.Dispose();$hash.Dispose()}
}
function Resolve-Child($base,$name){
 if($name -notmatch '^[^:\\/]+(/[^:\\/]+)*$' -or $name -match '(^|/)\.\.?(/|$)'){throw "Invalid path $name"}
 $p=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($base)
 foreach($part in $name.Split('/')){
   $p=Join-Path $p $part
   if((Test-Path -LiteralPath $p) -and ((Get-Item -Force -LiteralPath $p).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw "Linked path $p"}
 }
 return $p
}
$m=Read-JsonFile (Join-Path $PSScriptRoot 'manifest.json')
if(!$m.files.Count){throw 'Missing module entries'}
$todo=@()
if($Restore){
 $record=Read-JsonFile (Resolve-Child $Restore 'restore.json')
 if($record.module -ne $m.module){throw 'Wrong module backup'}
}
foreach($e in $m.files){
 $path=$e.path
 $src=Resolve-Child $PSScriptRoot $e.source
 if((Digest $src) -ne $e.sha256){throw "Damaged package: $path"}
 if($path.StartsWith('comfy/')){$dst=Resolve-Child $ComfyRoot $path.Substring(6)}
 else{$dst=Resolve-Child $Root $path}
 $old=Digest $dst
 $wanted=$e.sha256
 if($VerifyOnly){
   if($old -ne $wanted){throw "Verification failed: $path"}
   continue
 }
 if($Restore){
   $match=@($record.changes | Where-Object { $_.path -eq $path })
   if(!$match.Count){continue}
   if($match.Count -ne 1){throw "Duplicate record: $path"}
   $wanted=$match[0].old
   $src=Resolve-Child $Restore ('files/'+$path)
   if(!$wanted -or (Digest $src) -ne $wanted -or ($wanted -ne '-' -and $e.accept -notcontains $wanted)){throw "Bad backup: $path"}
   if($old -eq $wanted){continue}
   if($old -ne $e.sha256){throw "Modified since installation: $path"}
 }else{
   if($old -eq $wanted){continue}
   if(($old -eq '-' -and !$e.create) -or ($old -ne '-' -and $e.accept -notcontains $old)){throw "Unknown version: $path"}
 }
 $todo+=@{path=$path;src=$src;dst=$dst;old=$old;wanted=$wanted}
}
if($VerifyOnly){Write-Output "Verified $($m.files.Count) files";return}
Write-Output "Pending changes: $($todo.Count)"
if(!$todo.Count -or $DryRun){return}
$backup=Resolve-Child $Root ('backups/module-'+[guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($backup) | Out-Null
$changes=@()
foreach($t in $todo){
 $t.bak=Resolve-Child $backup ('files/'+$t.path)
 if($t.old -ne '-'){
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($t.bak)) | Out-Null
  [IO.File]::Copy($t.dst,$t.bak)
  if((Digest $t.bak) -ne $t.old){throw "Failed backup: $($t.path)"}
 }
 $changes+=@{path=$t.path;old=$t.old}
}
@{module=$m.module;changes=$changes}|ConvertTo-Json -Depth 5|Set-Content -LiteralPath (Join-Path $backup 'restore.json') -Encoding UTF8
Write-Output "Backup: $backup"
$done=@()
try {
 foreach($t in $todo){
  if((Digest $t.dst) -ne $t.old){throw "Changed during installation: $($t.path)"}
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($t.dst)) | Out-Null
  $done+=@($t)
  if($t.wanted -eq '-'){Remove-Item -LiteralPath $t.dst}
  else{[IO.File]::Copy($t.src,$t.dst,$true)}
  if((Digest $t.dst) -ne $t.wanted){throw "Write failed: $($t.path)"}
 }
}catch{
 foreach($t in $done){
  try{
   if($t.old -eq '-'){if((Digest $t.dst) -eq $t.wanted){Remove-Item -LiteralPath $t.dst}}
   else{[IO.File]::Copy($t.bak,$t.dst,$true)}
  }catch{Write-Warning "Manual recovery required: $($t.path) in $backup"}
 }
 throw
}
