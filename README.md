# 画室与蒙版换色

## 2026.12.20.7 本地推理内存保护

针对内存不超过 24 GiB 的 Windows 电脑。建议同时更新 vision-plugin、studio-image、edge-tts-voice-monitor、whalelife-monitor 或使用八模块合集。更新后重载视觉、画室和语音插件，并重启显卡闲置守护。无需新计划任务。

- 同一 Windows 会话内，本地 Ollama 的 qwen3.5:2b / 4b 识图、画室回环 ComfyUI 绘图和回环 Breeze 常规语音合成使用同一互斥锁。排队最多 60 秒，等待计入调用超时。独立客户端和其他工作流不受该锁约束。
- 通过系统 PowerShell 检查 Windows 剩余提交额度。4B、2B、语音冷启动分别预留 7168、5120、5632 MiB，检测到已有对应服务进程时预留 2048 MiB。进程检测只是估计。余量不足最多再等 16 秒，仍不足则返回提示。识图模型空闲保留时间缩短到 12 秒，连续调用仍能复用。不会自动重发失败请求。
- 显卡守护在本地推理占用锁或 Ollama 有活动连接时延后卸载。低内存保护可降低并发压力，不能保证消除推理引擎内部的批处理断言。未修改系统分页文件、驱动或 Ollama 程序。

## 2026.12.20.3 功能实测

用 ComfyUI 完成 512×512 文生图，以及 RealVis 与 Animagine 两条蒙版重绘流程。重绘强度 0.2，杯身和杯柄变为黄色，测试图顶部背景像素保持一致。本次未修改绘图算法。

## 2026.12.20.2 更新与卸载

安装后请保留本目录和鲸鱼 backups 下的安装记录。双击本包的 **卸载补丁.bat**，按编号选择匹配的安装记录，输入大写 YES 确认。自定义目录使用 PowerShell 运行 `.\remove-module.ps1 -Root '鲸鱼目录' -ComfyRoot 'ComfyUI目录'`。先关闭对应程序和守护任务，保留脚本供校验。多个包共享文件时按安装的逆序恢复。恢复前会再次备份，发现未知修改即停止。合集按整次安装还原。没有安装记录时不能自动还原手工覆盖的文件。


用于 [Studio](https://github.com/FelixTaXk/whalelife-community-studio) 和 [Gallery](https://github.com/iinukami/whalelife-plugin-gallery)。参考图和蒙版默认走本地 ComfyUI。图库通过可选插件服务接收图片。修改脚本后重启对应守护进程。

内置 RealVis 与 Animagine 的蒙版工作流支持指定换色。白色区域可修改，黑色区域保持原图。可试用“把杯子换成黄色，保持形状”。默认强度 0 使用保形着色，调高 strength 可启用扩散采样。extra.recolor 支持 #RRGGBB 或 off，extra.color_scope 设为 mask 时直接使用手绘蒙版。矩形自动选区仍可能漏选遮挡处及细毛发，局部修改建议手绘。模型和 LoRA 需另备，文件名见 workflows。

### 可选的本地轮廓模型

用已安装 Torch、TorchVision、NumPy、Pillow 和 SciPy 的 ComfyUI Python，在可写的新目录运行下列命令。已验证环境为 Windows x64、Python 3.13、Torch 2.14.1、TorchVision 0.29.1。脚本从 PyPI 安装隔离依赖，校验本地缓存或从 [rembg](https://github.com/danielgatis/rembg) 和 [TorchVision](https://github.com/pytorch/vision) 获取权重并转换。使用者应确认模型适用条款。

```powershell
D:\ComfyUI\venv\Scripts\python.exe .\prepare-selection.py --output .\selection-v1
```

把生成的 selection-v1 目录放入 plugins/studio/data。已有同名目录时先备份并移走旧目录。此可选目录单独维护，卸载时移走即可。无模型时自动回退到颜色估计。安装器不会安装 GPU 驱动或更换 Torch。

## 安装与恢复

2026.12.20 社区修改版，源自 [WhaleLife](https://github.com/iinukami/whalelife)。请保留许可与来源说明。对照版本为 core 0.1.16、gallery 0.1.4、vision 0.5.0、QQ 0.26.0、群聊 0.6.10、Studio 0.2.26。其他版本先手工合并。旧版本可在 before-20261220 标签查看。

下载本仓库 main 或 zip 分支内的模块压缩包，完整解压。在目录中打开 Windows PowerShell。先预检，再停止受影响的程序并应用。默认目录为 D:\whalelife 和 D:\ComfyUI。可用 -Root 和 -ComfyRoot 指定目标，启动器内置路径需另行核对。

```powershell
.\apply.ps1 -DryRun
.\apply.ps1
.\verify.ps1
```

manifest.json 列出源文件、安装位置和已知版本哈希。发现未知版本会停止，不要绕过检查。脚本会备份改动文件到鲸鱼根目录下的 backups 并输出路径。需要回滚时先停止相关程序，再运行 .\apply.ps1 -Restore '对应备份目录'。多模块按安装逆序恢复。校验只能检查一致性，不能证明文件来源。安装后重新启动对应进程。

## 对应文件

| 仓库文件 | 安装位置 |
|---|---|
| comfy-run-hidden.pyw | comfy/run-hidden.pyw |
| free-gpu.ps1 | free-gpu.ps1 |
| gallery-index.ts | plugins/gallery/src/index.ts |
| gpu-idle-watch.ps1 | gpu-idle-watch.ps1 |
| studio-image-index.ts | plugins/studio/sub/image/index.ts |
| studio-providers.ts | plugins/studio/lib/providers.ts |
| studio-setup.ts | plugins/studio/lib/setup.ts |
| voice-idle-watch.ps1 | voice-idle-watch.ps1 |
| 停止显卡守护.bat | 停止显卡守护.bat |
| 停止语音引擎.bat | 停止语音引擎.bat |
| 启动显卡守护.vbs | 启动显卡守护.vbs |
| 启动语音守护.vbs | 启动语音守护.vbs |
| workflows/anime-animagine-img2img-lightning.json | plugins/studio/data/workflows/anime-animagine-img2img-lightning.json |
| workflows/anime-animagine-inpaint.json | plugins/studio/data/workflows/anime-animagine-inpaint.json |
| workflows/anime-animagine-t2i-lightning.json | plugins/studio/data/workflows/anime-animagine-t2i-lightning.json |
| workflows/optional-anime-ipadapter.json | plugins/studio/data/workflows/optional-anime-ipadapter.json |
| workflows/realvis-inpaint.json | plugins/studio/data/workflows/realvis-inpaint.json |
| workflows/sdxl-realvis-img2img-lightning.json | plugins/studio/data/workflows/sdxl-realvis-img2img-lightning.json |
| workflows/sdxl-realvis-lightning4.json | plugins/studio/data/workflows/sdxl-realvis-lightning4.json |
| workflows/推荐-sdxl-RealVisXL_V5.0_fp16.json | plugins/studio/data/workflows/推荐-sdxl-RealVisXL_V5.0_fp16.json |
| studio-comfy.ts | plugins/studio/lib/comfy.ts |
| studio-comfy-workflow.ts | plugins/studio/lib/comfy-workflow.ts |
| studio-request.ts | plugins/studio/lib/request.ts |
| imgtool.py | plugins/studio/imgtool.py |
| gpu-lease.ts | plugins/studio/lib/gpu-lease.ts |
