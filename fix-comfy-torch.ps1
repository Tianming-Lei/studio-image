# ComfyUI 新版 + torch 2.6 会崩（comfy_kitchen 的 custom op 用了 list[int] 注解）。
# 跑这个脚本把 venv 里的 torch 升到 cu126 版本即可。
param([string]$ComfyRoot = 'D:\ComfyUI')
$ErrorActionPreference = 'Stop'
$python = Join-Path $ComfyRoot 'venv\Scripts\python.exe'
if (-not (Test-Path $python)) { throw "没找到 $python" }
$env:HTTPS_PROXY = 'http://127.0.0.1:36600'
$env:HTTP_PROXY = 'http://127.0.0.1:36600'
& $python -m pip install --upgrade torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cu126
& $python -c "import torch;print('torch',torch.__version__,'cuda',torch.cuda.is_available())"