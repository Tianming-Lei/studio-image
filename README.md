# 画室与蒙版换色

## 2026.12.27.4 智能负面词

画室、画画和提示词小抄现在共用一套负面词设置。升级时请先备份，等画室空闲再安装和重载。安装包更新程序，保留本机配置和词库。

在「提示词小抄」设置页填入词库里的负面词，选择模式并保存。已有共用词的安装默认使用智能匹配。下列选择只针对支持负面输入的文生图，使用参考图或蒙版时保持原流程。

| 选择 | 工具参数 negative_mode | 效果 |
| --- | --- | --- |
| 智能匹配 | smart | 从已有词中按中英文描述筛选，静物跳过手指约束，水彩、复古胶片等保留有意的质感。能识别“不要模糊”“别加水印”和“no noise”等明确要求。保留不认识的自定义词和加权词组。 |
| 全开 | all | 使用整份共用词库，内置示例为 10 项。 |
| 全关 | off | 清空可写的负面输入，包括普通 ComfyUI 工作流自带的追加词。 |
| 沿用预设 | workflow | 留给工作流或手绘预设决定。 |

- draw、paint、draw_batch 和画室公开出图接口支持按次切换。批量请求中可以逐项覆盖。非空的手动 negative 优先。小抄词库留空时，智能与全开沿用原预设。promptkit=off 单独使用会跳过小抄，需清空负面输入时请明确选 negative_mode=off。
- 只改本次内存里的请求，保留已锁定的工作流槽位。部分后端没有独立负面输入，CFG 为 1 时也可能跳过负面引导。此功能不会自动改变用户的种子、步数或 CFG。
- 智能匹配使用本机规则，不另调模型。明确要求干净线稿或赛璐璐时会保留画面质量约束，可能选中全部词。明确的颗粒、柔焦、剪影和鱼眼需求仍然优先。构图、手部和画风仍受底模和种子影响。
- 可在鲸鱼根目录用 Node 24 运行 node <解压目录>/test-negative.mjs。本测试使用隔离的模拟工作流，不连接真实出图服务。

## 2026.12.27.3 按需补词与动态表情

- 适配画室及其图片、提示词小抄、表情包工坊三个子插件。安装前先备份，关闭正在运行的画室任务，安装后重载画室。应用包只更换程序，保留用户词库、开关、私聊和图库。画室单包中的图库代码与 2026.12.27.2 的图库修复版一致。
- 在画室的提示词小抄设置中开启自动补词，勾选画图与所需词层，按需从负面分类填入共用负面词并保存。原版示例有 130 条正向词和 10 条负面词，负面词只用于排除缺陷。指定 negative 时优先使用该值。参考图与蒙版跳过自动补词。
- draw 的 promptkit 可选 auto、match、creative 或 off。auto 按设置匹配短描述。match 将单独列出的已匹配中文标签换成英文，保留正文，适合本机 SDXL。只有 creative 为未指定的词层随机补充细节。off 保留原输入并跳过共用负面词。精确复现请明确指定模型或工作流、种子和参数。
- 本机未指定工作流的普通静物优先选现有 RealVis Lightning 4 工作流。修复默认值为整数时 CFG 不接受小数的问题。运行中重复提交同一会话和参数的单图 ComfyUI 请求会返回原任务号。draw_task 查询运行中的 ComfyUI 任务每次最多等约 45 秒，取消操作只针对尚未运行的本机任务。单图完成时尝试入库一次，后续可直接读取 task.galleryId，查询不会再次入库。需要图库服务正常并允许写入。
- ComfyUI 冷启动时，进程存活且日志有进展才会从 3 分钟延至最多 6 分钟。默认等待 300 秒的本机出图，只为队列中正在执行的同一任务延长等待，最多 15 分钟。自定义时限与远程服务不延长。
- studio_meme_make 与 studio_meme_set 支持 GIF，保留帧、间隔、循环次数。PNG、JPEG、WebP 静图输出 PNG。需要能加载 Pillow 的 Python 及中文字体。动画限 400 帧、累计解码 3 亿像素、渲染 6400 万像素，超限可改用较小素材或减小宽度。输出文件仍可从工坊清理。
- studio_meme_reply 只在 QQ 私聊、当前白名单联系人和 full 权限下发送一张新表情，素材须为未归档的表情，原图访问需开启。query 按画面搜索，或传完整 sourceId。animated 可限定动图或静图。复用现有发送回执，20 秒内不连发，10 分钟内不重复相同字幕。结果不明时不自动重试。不会把成品永久收藏到图库。停用表情包工坊可关闭此功能。
- 在鲸鱼安装根目录用 Node 24 运行 node <解压目录>/test-studio-chat.mjs。需要图库的 sharp 依赖和带 Pillow 的 Python，可用 STUDIO_PYTHON 指定解释器。隔离测试使用虚拟收件人，不访问真实 QQ。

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
| studio-words.ts | plugins/studio/lib/words.ts |
| studio-promptkit-index.ts | plugins/studio/sub/promptkit/index.ts |
| studio-meme-index.ts | plugins/studio/sub/meme/index.ts |
| studio-meme-plugin.yaml | plugins/studio/sub/meme/plugin.yaml |
| render_meme.py | plugins/studio/sub/meme/tools/render_meme.py |
| studio-tasks.ts | plugins/studio/lib/tasks.ts |
| gallery-page.js | plugins/gallery/src/page.js |
| gallery-gpu-lease.ts | plugins/gallery/src/gpu-lease.ts |
| gallery-models.ts | plugins/gallery/src/models.ts |
| gallery-network.ts | plugins/gallery/src/network.ts |
| gallery-vision-fallback.ts | plugins/gallery/src/vision-fallback.ts |
| gallery-runtime.ts | plugins/gallery/src/runtime.ts |
| gallery-page.html | plugins/gallery/src/page.html |
| gallery-store.ts | plugins/gallery/src/store.ts |
| studio-index.ts | plugins/studio/index.ts |
| studio-types.ts | plugins/studio/lib/types.ts |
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
