"""Build optional local masks in a separate directory. No account is required."""
import argparse
import hashlib
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path


def fetch(url, digest, cache):
    path = cache / url.rsplit("/", 1)[1]
    if not path.exists():
        with urllib.request.urlopen(url, timeout=120) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("Checksum mismatch: " + url)
        path.write_bytes(data)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError("Invalid cached model: " + path.name)
    return path


def build(folder, cache):
    source = fetch("https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx",
                   "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8", cache)
    weights = fetch("https://download.pytorch.org/models/lraspp_mobilenet_v3_large-d234d4ea.pth",
                    "d234d4eae9d55d5f76de18b77cf0dc62c66fe5c5482758209d00f950c92bb280", cache)
    subprocess.run([sys.executable, "-m", "pip", "install", "--disable-pip-version-check",
                    "--only-binary=:all:", "--no-deps", "--target", str(folder),
                    "onnxruntime==1.32.0"], check=True)
    tmp = str(cache / "export-dependencies")
    subprocess.run([sys.executable, "-m", "pip", "install", "--disable-pip-version-check",
                    "--only-binary=:all:", "--no-deps", "--upgrade", "--target", tmp,
                    "onnx==1.24.0", "protobuf==7.37.1", "ml_dtypes==0.7.0"], check=True)
    sys.path[:0] = [tmp, str(folder)]
    import torch
    import torchvision
    torch.set_num_threads(4)

    class Pet(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.net = torchvision.models.segmentation.lraspp_mobilenet_v3_large(weights_backbone=None)
            self.net.load_state_dict(torch.load(weights, weights_only=True, map_location="cpu"))

        def forward(self, x):
            y = self.net(x)["out"].softmax(1)
            return y[:, 8] + y[:, 12]

    with torch.no_grad():
        torch.onnx.export(Pet().eval(), torch.zeros(1, 3, 512, 512),
                          str(folder / "pet.onnx"), opset_version=17, dynamo=False)
    shutil.copyfile(source, folder / "u2netp.onnx")
    import onnxruntime as ort
    for file in ("pet.onnx", "u2netp.onnx"):
        ort.InferenceSession(str(folder / file), providers=["CPUExecutionProvider"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--cache", type=Path, default=Path("model-cache"))
    args = parser.parse_args()
    if args.output.exists():
        parser.error("Choose a new output directory")
    args.cache.mkdir(parents=True, exist_ok=True)
    args.output.mkdir(parents=True)
    build(args.output.resolve(), args.cache.resolve())
    print("Validated both ONNX models in", args.output)

