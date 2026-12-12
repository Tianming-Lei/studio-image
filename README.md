# 画室出图链路（studio-image）

出图全链路：画风分流（云端优先、失败回本地、参考图走本地并按画风挑工作流）、
本地 ComfyUI 自动拉起（单飞，不重复起）、出图前腾显存、入库到图发出 QQ、
显存仲裁（ComfyUI > 语音 > Ollama，闲置自动释放/关闭）、ComfyUI 部署修复（torch cu126）。

> 上游与依赖 ｜ 上游 WhaleLife 主库：https://github.com/iinukami/whalelife ；画室插件：https://github.com/FelixTaXk/whalelife-community-studio ；图库插件：https://github.com/iinukami/whalelife-plugin-gallery
## 文件

| 文件 | 装到 | 作用 |
|---|---|---|
| `studio-providers.ts` | `plugins\studio\lib\providers.ts` | 硅基流动生图：Kolors 分支、尺寸吸附、水印关闭、参考图自动换 Qwen-Image-Edit |
| `studio-setup.ts` | `plugins\studio\lib\setup.ts` | ComfyUI 无窗口启动（conhost --headless）、日志保留最近 10 个 |
| `studio-image-index.ts` | `plugins\studio\sub\image\index.ts` | 画风分流、本地自动拉起（单飞）、出图前腾显存（`free-gpu.ps1`）、图库入库 `ingest` |
| `gallery-index.ts` | `plugins\gallery\src\index.ts` | 图库服务：补 `ingest` / `readOffer`、`gallery_view` 多模态化 |
| `comfy-run-hidden.pyw` | `D:\ComfyUI\run-hidden.pyw` | ComfyUI 无窗口启动器 |
| `free-gpu.ps1` | 根目录 | 出图前腾显存：卸 Ollama；Breeze 只在 8139 无活动连接时才关（播报不打断） |
| `gpu-idle-watch.ps1` | 根目录 | 显存仲裁：ComfyUI 忙→踢 Ollama+关语音；Breeze 忙→踢 Ollama；ComfyUI 空闲 180s `/free`、闲置 3600s 关闭 |
| `voice-idle-watch.ps1` | 根目录 | 语音闲置 300s 关闭（下次说话自动拉起 ~12s） |
| `启动显卡守护.vbs` / `启动语音守护.vbs` / `停止*.bat` | 根目录 | 守护启停 |
| `fix-comfy-torch.ps1` | 根目录 | ComfyUI venv torch 升到 cu126（ComfyUI 0.48 才能启动） |
| `workflows\*.json` | `plugins\studio\data\workflows\` | 8 份工作流（Animagine 二次元三件套 / RealVis 写实 / inpaint / IP-Adapter 实验档） |

## 依赖权重（`D:\ComfyUI\models\`）

Animagine 三件套：`checkpoints\animagine-xl-4.0.safetensors`（6.46G）+ `loras\sdxl_lightning_4step_lora.safetensors`（0.37G）
RealVis 系列：`checkpoints\RealVisXL_V5.0_fp16.safetensors`（6.46G）+ 上面 LoRA；推荐-sdxl 只依赖 checkpoint。
IP-Adapter（实验，太慢）：另加 `ipadapter\ip-adapter-plus_sdxl_vit-h.safetensors` + `clip_vision\CLIP-ViT-H-14-…safetensors`（共 3.14G）。
最小可用集 ≈ 13.3 GB。inpaint 为实验性：6G 卡 Lightning 8–10 步时好时坏，精确编辑建议云端 Qwen-Image-Edit。

## 怎么装

1. 插件文件按上表覆盖，重载 `studio/image`、`gallery`（gallery 先）；
2. 脚本复制到 `D:\whalelife\`、pyw 复制到 `D:\ComfyUI\`；
3. 首次部署 ComfyUI：装 torch cu126（`fix-comfy-torch.ps1`），放权重，然后 `启动显卡守护.vbs` 起仲裁。

## License

MIT
