param([string]$ComfyRoot='D:\ComfyUI',[switch]$Upgrade)
$ErrorActionPreference='Stop'
$python=Join-Path $ComfyRoot 'venv\Scripts\python.exe'
if($Upgrade){
 & $python -m pip install --upgrade torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cu126
 if($LASTEXITCODE){throw 'Torch update failed'}
}
& $python -c "import torch; print(torch.__version__,torch.cuda.is_available())"
if($LASTEXITCODE){throw 'Torch check failed'}
