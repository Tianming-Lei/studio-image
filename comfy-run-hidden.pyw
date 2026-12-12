# ComfyUI 无窗口启动器：pythonw 属于 GUI 子系统，天生没有控制台窗口。
# 用法: pythonw.exe run-hidden.pyw [日志文件]
import os, sys, runpy, time

ROOT = os.path.dirname(os.path.abspath(__file__))
os.chdir(ROOT)
LOG_DIR = os.path.join(ROOT, "logs")
os.makedirs(LOG_DIR, exist_ok=True)
arg = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1].lower().endswith(".log") else ""
log_path = arg or os.path.join(LOG_DIR, "comfyui-" + time.strftime("%Y%m%d-%H%M%S") + ".log")
log = open(log_path, "a", encoding="utf-8", buffering=1)
sys.stdout = log
sys.stderr = log
sys.argv = ["main.py", "--listen", "127.0.0.1", "--port", "8188"]
print("[hidden-launcher] log:", log_path, flush=True)
runpy.run_path(os.path.join(ROOT, "main.py"), run_name="__main__")