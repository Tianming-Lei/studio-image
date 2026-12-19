#!/usr/bin/env python3
"""画室（studio）：看图与画蒙版的边车脚本。

为什么要有这一层：
  模型看图只能读图上画出来的数字。先把图缩放了再看，它报的就是缩放后的坐标，
  拿去画遮罩必然偏。所以裁剪、缩放、网格刻度全部在这里一次换算好，
  刻度一律标原图像素；画蒙版时再把这些原图坐标原样还原成同尺寸的黑白图。

子命令：
  view   出「带原图像素刻度」的预览图（可选裁剪、放大、十字标记）
  mask   按矩形/多边形在原图尺寸上画蒙版（白=重画，黑=保留）
  probe  读尺寸与色彩模式

最后一行永远是 JSON：成功 {"ok": true, ...}，失败 {"ok": false, "error": "..."}。
换色另用 NumPy，不联网、不改原图。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime

try:
    from PIL import Image, ImageDraw, ImageFilter, ImageFont
except Exception as exc:  # pragma: no cover
    print(json.dumps({"ok": False, "error": f"缺少 Pillow：{exc}"}, ensure_ascii=False))
    sys.exit(0)

MAX_OUT_BYTES = 3_500_000
BAND_TOP, BAND_LEFT, BAND_RIGHT, BAND_BOTTOM = 20, 46, 6, 6


def fail(message: str) -> None:
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
    sys.exit(0)


def clean_path(raw: str) -> str:
    return os.path.abspath(os.path.expanduser((raw or "").strip().strip('"').strip("'")))


def open_image(raw: str) -> Image.Image:
    path = clean_path(raw)
    if not os.path.isfile(path):
        fail(f"文件不存在：{path}")
    try:
        image = Image.open(path)
        image.load()
        return image
    except Exception as exc:
        fail(f"打不开这张图：{exc}")


def flatten(image: Image.Image) -> Image.Image:
    """透明图先铺白底，别让透明区看起来像黑块。"""
    if image.mode in ("RGBA", "LA", "P"):
        image = image.convert("RGBA")
        background = Image.new("RGB", image.size, (255, 255, 255))
        background.paste(image, mask=image.split()[-1])
        return background
    return image.convert("RGB")


def load_font(size: int):
    for path in (
        r"C:\Windows\Fonts\arial.ttf",
        r"C:\Windows\Fonts\segoeui.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ):
        try:
            return ImageFont.truetype(path, size)
        except Exception:
            continue
    return ImageFont.load_default()


CN_FONTS = (
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\simhei.ttf",
    r"C:\Windows\Fonts\Deng.ttf",
    r"C:\Windows\Fonts\simsun.ttc",
    r"C:\Windows\Fonts\msyhbd.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
)


def load_cn_font(size: int, bold: bool = False, custom: str = ""):
    """中文字体优先：模型画不出汉字，字得靠这一手压上去。"""
    candidates = []
    if custom.strip():
        candidates.append(clean_path(custom))
    if bold:
        candidates.append(r"C:\Windows\Fonts\msyhbd.ttc")
    candidates.extend(CN_FONTS)
    for path in candidates:
        try:
            return ImageFont.truetype(path, size), path
        except Exception:
            continue
    fail("找不到可用的中文字体（试过微软雅黑、黑体、等线、宋体）")


def parse_numbers(raw: str) -> list[float]:
    return [float(v) for v in raw.replace("，", ",").split(",")]


def parse_box(raw: str) -> tuple[int, int, int, int]:
    parts = parse_numbers(raw)
    if len(parts) != 4:
        fail(f"矩形要写成 x,y,w,h，收到：{raw!r}")
    x, y, w, h = [int(round(v)) for v in parts]
    if w <= 0 or h <= 0:
        fail(f"矩形宽高必须为正：{raw!r}")
    return x, y, w, h


def parse_polygon(raw: str) -> list[tuple[int, int]]:
    points = []
    for pair in raw.replace("；", ";").replace("，", ",").split(";"):
        pair = pair.strip()
        if not pair:
            continue
        values = parse_numbers(pair)
        if len(values) != 2:
            fail(f"多边形每个点写成 x,y，用分号隔开；这一段落不对：{pair!r}")
        points.append((int(round(values[0])), int(round(values[1]))))
    if len(points) < 3:
        fail("多边形至少要三个点")
    return points


def pick_grid(span: int, want: int) -> int:
    """自动挑间距，让一个方向上大约出现 4–10 条线。"""
    if want > 0:
        return want
    for step in (10, 20, 25, 50, 100, 200, 250, 500, 1000):
        if 3 <= span / step <= 10:
            return step
    return max(1, span // 6)


def clamp_crop(raw: str, width: int, height: int):
    parts = parse_numbers(raw)
    if len(parts) != 4:
        fail(f"crop 要写成 x,y,w,h，收到：{raw!r}")
    x, y, w, h = [int(round(v)) for v in parts]
    clamped = False
    if x < 0:
        w += x
        x = 0
        clamped = True
    if y < 0:
        h += y
        y = 0
        clamped = True
    if x >= width or y >= height:
        fail(f"crop 起点在图像外：x={x} y={y}，原图 {width}x{height}")
    if x + w > width:
        w = width - x
        clamped = True
    if y + h > height:
        h = height - y
        clamped = True
    if w < 1 or h < 1:
        fail(f"crop 尺寸不合法：{w}x{h}")
    return x, y, w, h, clamped


def cmd_probe(args) -> None:
    image = open_image(args.path)
    print(json.dumps({
        "ok": True,
        "path": clean_path(args.path),
        "width": image.size[0],
        "height": image.size[1],
        "mode": image.mode,
        "format": image.format,
    }, ensure_ascii=False))


def cmd_view(args) -> None:
    image = open_image(args.path)
    source_width, source_height = image.size
    image = flatten(image)

    if args.crop.strip():
        cx, cy, cw, ch, clamped = clamp_crop(args.crop, source_width, source_height)
    else:
        cx, cy, cw, ch, clamped = 0, 0, source_width, source_height, False

    view = image.crop((cx, cy, cx + cw, cy + ch))
    max_width = max(256, min(2048, args.max_width))
    if args.scale and args.scale > 0:
        scale = max(0.1, min(12.0, args.scale))
    else:
        scale = min(1.0, max_width / float(cw))
    out_w = max(1, int(round(cw * scale)))
    out_h = max(1, int(round(ch * scale)))
    if (out_w, out_h) != (cw, ch):
        view = view.resize((out_w, out_h), Image.NEAREST if scale >= 2 else Image.LANCZOS)

    canvas = Image.new("RGB", (out_w + BAND_LEFT + BAND_RIGHT, out_h + BAND_TOP + BAND_BOTTOM), (24, 26, 30))
    canvas.paste(view, (BAND_LEFT, BAND_TOP))

    font = load_font(13)
    draw = ImageDraw.Draw(canvas)
    step = pick_grid(max(cw, ch), args.grid)
    x_ticks: list[int] = []
    y_ticks: list[int] = []

    if step > 0:
        gx = (cx // step) * step
        while gx <= cx + cw:
            if gx >= cx:
                px = BAND_LEFT + int(round((gx - cx) * scale))
                if 0 <= px < out_w + BAND_LEFT:
                    draw.line([(px, BAND_TOP), (px, BAND_TOP + out_h)], fill=(255, 0, 200), width=1)
                    if px >= BAND_LEFT:
                        draw.text((px + 2, 3), str(gx), font=font, fill=(255, 120, 220))
                        x_ticks.append(gx)
            gx += step
        gy = (cy // step) * step
        while gy <= cy + ch:
            if gy >= cy:
                py = BAND_TOP + int(round((gy - cy) * scale))
                if 0 <= py < out_h + BAND_TOP:
                    draw.line([(BAND_LEFT, py), (BAND_LEFT + out_w, py)], fill=(0, 190, 255), width=1)
                    if py >= BAND_TOP:
                        draw.text((2, py - 7), str(gy), font=font, fill=(120, 220, 255))
                        y_ticks.append(gy)
            gy += step

    marks = []
    for pair in (args.marks or "").replace("；", ";").replace("，", ",").split(";"):
        pair = pair.strip()
        if not pair:
            continue
        values = parse_numbers(pair)
        if len(values) != 2:
            fail(f"标记点写成 x,y；这一段落不对：{pair!r}")
        mx, my = int(round(values[0])), int(round(values[1]))
        px = BAND_LEFT + int(round((mx - cx) * scale))
        py = BAND_TOP + int(round((my - cy) * scale))
        if BAND_LEFT <= px <= BAND_LEFT + out_w and BAND_TOP <= py <= BAND_TOP + out_h:
            length = 26
            draw.line([(px - length, py), (px + length, py)], fill=(120, 255, 120), width=2)
            draw.line([(px, py - length), (px, py + length)], fill=(120, 255, 120), width=2)
            draw.text((px + 4, py + 4), f"{mx},{my}", font=font, fill=(160, 255, 160))
            marks.append([mx, my])

    out_path = clean_path(args.out) if args.out.strip() else os.path.join(
        clean_path(args.out_dir) if args.out_dir.strip() else os.path.dirname(clean_path(args.path)),
        f"_view_{datetime.now().strftime('%H%M%S')}.png",
    )
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    canvas.save(out_path, "PNG", optimize=True)
    size = os.path.getsize(out_path)
    compressed = False
    if size > MAX_OUT_BYTES:
        canvas.convert("P", palette=Image.ADAPTIVE, colors=256).save(out_path, "PNG", optimize=True)
        size = os.path.getsize(out_path)
        compressed = True
        if size > 4 * 1024 * 1024:
            fail(f"图太大，压到 256 色还有 {size / 1024 / 1024:.1f} MB；缩小范围再看")

    print(json.dumps({
        "ok": True,
        "path": out_path,
        "src": {"width": source_width, "height": source_height},
        "crop": {"x": cx, "y": cy, "w": cw, "h": ch, "clamped": clamped},
        "scale": round(scale, 3),
        "out": {"width": canvas.width, "height": canvas.height, "bytes": size},
        "grid": {"step": step if step > 0 else 0, "x": x_ticks, "y": y_ticks},
        "marks": marks,
        "compressed": compressed,
    }, ensure_ascii=False))


def cmd_mask(args) -> None:
    image = open_image(args.source)
    width, height = image.size

    canvas = Image.new("L", (width, height), 0)
    draw = ImageDraw.Draw(canvas)

    for raw in (args.boxes or "").replace("；", ";").split(";"):
        raw = raw.strip()
        if not raw:
            continue
        x, y, w, h = parse_box(raw)
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(width, x + w), min(height, y + h)
        if x1 <= x0 or y1 <= y0:
            fail(f"矩形完全在图外：{raw}（原图 {width}x{height}）")
        draw.rectangle([x0, y0, x1 - 1, y1 - 1], fill=255)

    if (args.poly or "").strip():
        points = parse_polygon(args.poly)
        draw.polygon(points, fill=255)

    if not (args.boxes or "").strip() and not (args.poly or "").strip():
        fail("boxes 和 poly 至少给一个")

    if args.feather and args.feather > 0:
        canvas = canvas.filter(ImageFilter.GaussianBlur(radius=float(args.feather)))

    if args.invert:
        canvas = canvas.point(lambda value: 255 - value)

    out_path = clean_path(args.out) if args.out.strip() else os.path.join(
        clean_path(args.out_dir) if args.out_dir.strip() else os.path.dirname(clean_path(args.source)),
        f"_mask_{datetime.now().strftime('%H%M%S')}.png",
    )
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    canvas.save(out_path, "PNG", optimize=True)
    white = int(canvas.histogram()[255])
    print(json.dumps({
        "ok": True,
        "path": out_path,
        "source": clean_path(args.source),
        "width": width,
        "height": height,
        "white_pixels": white,
        "coverage": round(white / float(width * height), 4),
        "feather": args.feather or 0,
        "inverted": bool(args.invert),
        "bytes": os.path.getsize(out_path),
    }, ensure_ascii=False))


def cmd_text(args) -> None:
    """在图上压中文字：表情包那种白条黑字，或者带描边的大字。"""
    image = flatten(open_image(args.path))
    width, height = image.size
    raw_text = (args.text or "").replace("\\n", "\n").strip()
    if not raw_text:
        fail("text 是空的")

    scale = max(16, min(200, args.size)) if args.size > 0 else max(18, int(min(width, height) * 0.075))
    font, font_path = load_cn_font(scale, bold=("bd" in args.weight), custom=args.font)
    max_w = max(40, int(width * (args.max_width if args.max_width > 0 else 0.88)))

    probe = ImageDraw.Draw(Image.new("RGB", (1, 1)))
    lines: list[str] = []
    current = ""
    for ch in raw_text:
        if ch == "\n":
            lines.append(current)
            current = ""
            continue
        trial = current + ch
        if probe.textlength(trial, font=font) <= max_w:
            current = trial
        else:
            if current:
                lines.append(current)
            current = ch
    if current:
        lines.append(current)
    if not lines:
        fail("text 里没有可画的字")

    line_h = int(round(scale * 1.32))
    block_h = line_h * len(lines)
    color = args.color or "#111111"

    canvas = image
    if args.style == "meme":
        pad = max(8, int(scale * 0.5))
        bar_h = block_h + pad * 2
        band = Image.new("RGB", (width, bar_h), args.band_color or "#FFFFFF")
        canvas = Image.new("RGB", (width, height + bar_h))
        if args.position == "top":
            canvas.paste(band, (0, 0))
            canvas.paste(image, (0, bar_h))
            base_y = pad
        else:
            canvas.paste(image, (0, 0))
            canvas.paste(band, (0, height))
            base_y = height + pad
        draw = ImageDraw.Draw(canvas)
        for index, line in enumerate(lines):
            line_w = probe.textlength(line, font=font)
            draw.text(((width - line_w) / 2, base_y + index * line_h), line, font=font, fill=color)
    else:
        draw = ImageDraw.Draw(canvas)
        stroke = args.stroke if args.stroke >= 0 else max(2, scale // 12)
        margin = int(scale * 0.6)
        if args.position == "top":
            base_y = margin
        elif args.position == "center":
            base_y = max(0, (height - block_h) // 2)
        else:
            base_y = max(0, height - block_h - margin)
        for index, line in enumerate(lines):
            line_w = probe.textlength(line, font=font)
            draw.text(
                ((width - line_w) / 2, base_y + index * line_h),
                line,
                font=font,
                fill=color,
                stroke_width=stroke,
                stroke_fill=args.stroke_color or "#FFFFFF",
            )

    out_path = clean_path(args.out) if args.out.strip() else os.path.join(
        clean_path(args.out_dir) if args.out_dir.strip() else os.path.dirname(clean_path(args.path)),
        f"text_{datetime.now().strftime('%H%M%S')}.png",
    )
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    canvas.save(out_path, "PNG", optimize=True)
    size_bytes = os.path.getsize(out_path)
    if size_bytes > MAX_OUT_BYTES:
        canvas.convert("P", palette=Image.ADAPTIVE, colors=256).save(out_path, "PNG", optimize=True)
        size_bytes = os.path.getsize(out_path)

    print(json.dumps({
        "ok": True,
        "path": out_path,
        "font": font_path,
        "style": args.style,
        "position": args.position,
        "size": scale,
        "lines": lines,
        "out": {"width": canvas.width, "height": canvas.height, "bytes": size_bytes},
    }, ensure_ascii=False))



def subject_map(region, np, *, border_view=False):
    """Local CPU inference only. Optional portable runtime, no model downloads."""
    runtime = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data','selection-v1')
    model = os.path.join(runtime,'u2netp.onnx')
    if not os.path.isfile(model):
        return None
    sys.path.insert(0,runtime)
    try:
        import onnxruntime as ort
        options = ort.SessionOptions()
        options.intra_op_num_threads = 3
        options.inter_op_num_threads = 1
        session = ort.InferenceSession(model, options, providers=['CPUExecutionProvider'])
        def infer(region):
            small = np.asarray(region.resize((320,320),Image.Resampling.LANCZOS),dtype=np.float32)
            small /= max(1., float(small.max()))
            small -= np.array([.485,.456,.406],dtype=np.float32)
            small /= np.array([.229,.224,.225],dtype=np.float32)
            pred = session.run([session.get_outputs()[0].name],{session.get_inputs()[0].name:small.transpose(2,0,1)[None]})[0][0,0]
            if not np.isfinite(pred).all() or pred.max()-pred.min()<.4:
                return None
            return np.asarray(Image.fromarray(pred).resize(region.size,Image.Resampling.BILINEAR))
        if border_view:
            w,h=region.size
            pad=int(max(w,h)*.18)
            x=pad+(max(w,h)-w)//2
            y=pad+(max(w,h)-h)//2
            extended=Image.fromarray(np.pad(np.asarray(region),((y,y),(x,x),(0,0)),mode="edge"))
            view=infer(extended)
            return None if view is None else view[y:y+h,x:x+w]
        result = infer(region)
        if result is None:
            return None
        edge = np.concatenate([result[0],result[-1],result[:,0],result[:,-1]])
        if (edge>.25).mean()>.04 or (result>.5).mean()<.22:
            thumb = region.copy()
            thumb.thumbnail((640,640))
            w,h=thumb.size
            pad=int(max(w,h)*.18)
            x=pad+(max(w,h)-w)//2
            y=pad+(max(w,h)-h)//2
            mirror=Image.fromarray(np.pad(np.asarray(thumb),((y,y),(x,x),(0,0)),mode="reflect"))
            second=infer(mirror)
            if second is not None:
                alt=np.asarray(Image.fromarray(second[y:y+h,x:x+w]).resize(region.size,Image.Resampling.BILINEAR))
                if (alt>.5).mean() >= (result>.5).mean()*.7:
                    result=.82*alt+.18*result
        return result
    except Exception as exc:
        print('Selection model unavailable:',type(exc).__name__,file=sys.stderr)
        return None
    finally:
        sys.path.remove(runtime)


def animal_edges(region, subject, np):
    """Refine a whole-subject auto mask only. Run on CPU, without downloading weights."""
    runtime = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data', 'selection-v1')
    model = os.path.join(runtime, 'pet.onnx')
    if not os.path.isfile(model):
        return None
    sys.path.insert(0, runtime)
    try:
        import onnxruntime as ort
        opt = ort.SessionOptions()
        opt.intra_op_num_threads = 3
        opt.inter_op_num_threads = 1
        net = ort.InferenceSession(model, opt, providers=['CPUExecutionProvider'])
        def infer(image):
            x = np.asarray(image.resize((512,512),Image.Resampling.LANCZOS),dtype=np.float32)/255
            x -= [.485,.456,.406]
            x /= [.229,.224,.225]
            return Image.fromarray(net.run(None,{net.get_inputs()[0].name:x.transpose(2,0,1)[None]})[0][0])
        small = region
        if max(region.size)>1280:
            small = region.copy()
            small.thumbnail((1280,1280))
            subject = np.asarray(Image.fromarray(subject).resize(small.size,Image.Resampling.BILINEAR))
        direct = infer(small)
        if direct.getextrema()[1]<.72:
            return None
        w,h=small.size
        z=int(max(w,h)*1.15)
        x,y=(z-w)//2,(z-h)//2
        padded=Image.new('RGB',(z,z),(124,116,104))
        padded.paste(small,(x,y))
        flip=Image.Transpose.FLIP_LEFT_RIGHT
        alt=infer(padded.transpose(flip)).transpose(flip).resize((z,z),Image.Resampling.BILINEAR)
        other=np.asarray(alt.crop((x,y,x+w,y+h)))
        raw=np.asarray(direct.resize((w,h),Image.Resampling.BILINEAR))
        yy,xx=np.ogrid[:h,:w]
        distance=np.minimum(np.minimum(yy,h-1-yy),np.minimum(xx,w-1-xx))
        # Padding weakens parts cut by a frame edge. Retain the direct view there.
        balance=np.clip(distance/60.,.08,.5).astype(np.float32)
        pet=raw+(other-raw)*balance
        if not np.isfinite(pet).all():
            return None
        matte=pet_matte(small,subject,pet,np)
        if matte is not None and small is not region:
            return np.asarray(Image.fromarray(matte).resize(region.size,Image.Resampling.BILINEAR))
        return matte
    except Exception as exc:
        print('Pet refinement unavailable:',type(exc).__name__,file=sys.stderr)
        return None
    finally:
        sys.path.remove(runtime)


def pet_matte(region, subject, pet, np):
    # The category model recovers fur outside the saliency peak. Require
    # agreement on the main object before letting it alter the selection.
    core = pet>.72
    support = subject>.5
    if core.sum() < .025*core.size or (core & support).sum() < .38*min(core.sum(),support.sum()):
        return None
    try:
        from scipy import ndimage as ndi
    except ImportError:
        return None
    # Reject unrelated animals in the same frame and preserve occluders.
    parts, count = ndi.label(pet>.28)
    overlap = np.bincount(parts[support],minlength=count+1)
    keep = overlap > max(5,.015*support.sum())
    keep[0] = False
    pet = pet*keep[parts]
    if not pet.any():
        return None
    # Preserve fine saliency edges where both maps agree. For a large
    # discrepancy only allow confident semantic pixels to expand the mask.
    prior = np.clip((subject-.32)/.42,0,1)
    if (pet>.5).sum()<support.sum()*.62 and (pet>.90).sum() < .12*pet.size:
        return None
    prob = .66*pet+.34*prior
    # Strong class evidence can recover disconnected limbs at the image border.
    prob = np.maximum(prob, np.clip((pet-.50)*1.75,0,1))
    # Retain narrow, high-confidence protrusions when both views identify
    # essentially the same object. Do not retain unrelated salient objects.
    common=(support & (pet>.5)).sum()
    if common>.91*support.sum() and common>.82*(pet>.5).sum() and support.mean()<.55:
        prob=np.maximum(prob, prior*.69)
    if support.mean()>.75:
        prob = np.minimum(prob,prior)
    # Where both detectors already agree, a weak extension often belongs to
    # a cushion or blanket. Only permit confident extensions in those areas.
    if common>.91*support.sum() and common>.78*(pet>.5).sum() and support.mean()<.7:
        extra = subject_map(region,np,border_view=True)
        if extra is not None:
            # A replicated-border view keeps clipped fur attached to the subject.
            # Admit uncertain extensions only with independent support.
            extra = np.asarray(extra,dtype=np.float32)
            ceiling = np.maximum.reduce([np.clip(subject,0,1),
                np.clip((pet-.89)*6,0,1),np.clip(extra*1.30,0,1)])
            prob = np.minimum(prob,ceiling)
            # Do not erase a detached leg where both views give support.
            prob=np.maximum(prob, np.minimum(extra,pet*1.06))
            # Protect only the narrow frame strip where inference lacks context.
            yy,xx=np.ogrid[:pet.shape[0],:pet.shape[1]]
            dist=np.minimum(np.minimum(yy,pet.shape[0]-1-yy),np.minimum(xx,pet.shape[1]-1-xx))
            prob=np.maximum(prob,np.minimum(np.clip((pet-.63)*2.8,0,1),np.clip(extra*3.1,0,1))*np.clip((24-dist)/9.,0,1).astype(np.float32))
    # Large salient accessories are often included by saliency alone.
    if common>.94*(pet>.5).sum() and .74*support.sum()<common<.9*support.sum() and support.mean()>.40:
        prob=np.minimum(prob,np.clip((pet-.41)*2.25,0,1))
    # Locally linear, colour-guided matte at the original pixel scale.
    rgb = np.asarray(region,dtype=np.float32)/255
    radius = max(3,min(12,min(region.size)//48))
    def avg(x):
        return ndi.uniform_filter(x,2*radius+1,mode='reflect')
    light=rgb @ np.array([.2126,.7152,.0722],dtype=np.float32)
    veil = None
    if support.mean()>.69:
        # Limit growth over smooth backgrounds. Strong semantic evidence
        # protects pale fur, while texture separates whiskers from the wall.
        detail=ndi.uniform_filter(abs(light-ndi.gaussian_filter(light,1.5)),11)
        smooth=(detail<.0075)&(light>.40)&(np.ptp(rgb,axis=2)<.22)&(pet<.85)
        flat=ndi.binary_propagation((pet<.56)&smooth,mask=smooth)
        if .018<flat.mean()<.42:
            flat=ndi.gaussian_filter(flat.astype(np.float32),3)
            # Follow the chromaticity of a connected wall behind thin hairs.
            # A dark-to-light change alone is not a barrier. Preserve isolated
            # strands as narrow alpha peaks instead of colouring the whole gap.
            tint = rgb - rgb.mean(axis=2,keepdims=True)
            reference = np.median(tint[(flat>.75)&(pet<.65)],axis=0) if ((flat>.75)&(pet<.65)).any() else None
            if reference is not None:
                similar = np.max(abs(tint-reference),axis=2)<.022
                sparse = ndi.uniform_filter((abs(light-ndi.gaussian_filter(light,1.5))>.014).astype(np.float32),15)<.30
                open_area = similar & (detail<.014) & sparse & (pet<.982) & (light>.49)
                wall = ndi.binary_propagation((flat>.72)&open_area,mask=open_area)
                wall = ndi.gaussian_filter(ndi.maximum_filter(wall,3).astype(np.float32),3)
                peaks = abs(light-ndi.gaussian_filter(light,1.8))
                veil = np.maximum(flat,wall) * np.clip((peaks-.010)*14,0,.84)
                flat = np.maximum(flat,wall) * (1-veil)
            prob*=1-.95*flat
        prob=np.minimum(prob,np.maximum(np.clip((pet-.375)*2.7,0,1),np.clip((.45-light)*5,0,1)))
    base = avg(prob)
    response = np.zeros_like(prob)
    variance = np.zeros_like(prob)
    for ch in np.moveaxis(rgb,2,0):
        mean = avg(ch)
        cov = avg(ch*prob)-mean*base
        var = np.maximum(avg(ch*ch)-mean*mean,0)
        response += (ch-mean)*cov
        variance += var
    alpha = base + response/(variance+.002)
    # Keep the colour transition soft on narrow fur strands.
    fine=light-ndi.gaussian_filter(light,1.15)
    direction=np.sign(avg(light*prob)-avg(light)*base)
    band=np.clip(1-abs(alpha-.5)*2,0,1)
    alpha += np.clip(direction*fine*2,-.12,.12)*band
    # Narrow strands just outside a contour get fractional coverage only
    # when luminance changes towards the foreground, not towards the backdrop.
    detail=np.clip(direction*(fine-ndi.gaussian_filter(fine,2))-.012,0,.18)
    near=ndi.maximum_filter(alpha,5)>.63
    alpha+=detail*near*np.clip((.65-alpha)*3,0,1)
    if support.mean()<.7:
        # Preserve high-confidence cropped edges unless they are texture only.
        alpha=np.maximum(alpha,np.clip((pet-.78)*2.8,0,.70))
    if veil is not None:
        alpha=np.maximum(alpha,veil*subject)
    return np.clip((alpha-.262)/.44,0,1)


def cmd_recolor(args) -> None:
    """Prepare a colour guide, keeping detail and never expanding the user's mask."""
    try:
        import numpy as np
        from PIL import ImageOps
    except ImportError:
        fail("换色需要画室 Python 环境安装 NumPy。")
    src = ImageOps.exif_transpose(open_image(args.source)).convert("RGB")
    mask = ImageOps.exif_transpose(open_image(args.mask)).convert("RGB").getchannel("R")
    if src.size != mask.size:
        fail("蒙版与原图尺寸不一致。")
    box = mask.getbbox()
    if not box:
        fail("蒙版没有可修改区域。")
    auto = args.scope == "auto" and np.mean(np.asarray(mask.crop(box)) > 127) > .90
    target = box
    if auto:
        pad = min(96,max(box[2]-box[0],box[3]-box[1])//3)
        box = (max(0,box[0]-pad),max(0,box[1]-pad),min(src.width,box[2]+pad),min(src.height,box[3]+pad))
    region = src.crop(box)
    if region.width * region.height > 12000000:
        fail("换色区域超过 1200 万像素，请使用更小的蒙版。")
    opacity = np.asarray(mask.crop(box), dtype=np.float32) / 255
    rgb = np.asarray(region, dtype=np.float32) / 255
    h, s, v = np.moveaxis(np.asarray(region.convert("HSV"), dtype=np.float32) / 255, 2, 0)
    # Loose boxes often contain the table or wall. Estimate a central chromatic
    # foreground and suppress unrelated hues. An explicit matte always wins.
    weight = opacity.copy()
    filtered = False
    checked_animal = False
    subject = subject_map(region,np) if auto and min(region.size)>=64 else None
    if subject is not None:
        solid = subject > .55
        focus = solid & (opacity>.5)
        # Reject implausible maps. Do not silently expand a small local edit to
        # the whole visible subject (e.g. a fuel tank on a motorcycle).
        if not (.025 < solid.mean() < .94) or focus.sum()<.05*opacity.sum():
            subject = None
        elif focus.sum()>.90*solid.sum() and np.mean(s[focus])<.70:
            # When an object touches the frame, check the mirrored view as
            # well. Only add support near an existing contour, never an
            # isolated object newly picked up by the second view.
            # Opposite pigments can leave a fine gap (a handle, spokes)
            # that a 320px saliency map cannot preserve by itself.
            sample = max(1,min(region.size)//256)
            def chroma(area):
                idx=area[::sample,::sample]
                hue=h[::sample,::sample][idx]
                sat=s[::sample,::sample][idx]
                return (sat*np.exp(2j*np.pi*hue)).mean() if hue.size else 0j
            fg, bg = chroma(focus), chroma(~solid)
            if (fg*bg.conjugate()).real > -.06:
                if max(solid[0].mean(),solid[-1].mean(),solid[:,0].mean(),solid[:,-1].mean())>.08:
                    flipped = subject_map(region.transpose(Image.Transpose.FLIP_LEFT_RIGHT),np)
                    if flipped is not None:
                        flipped=flipped[:,::-1]
                        radius=max(3,min(19,min(region.size)//22))
                        near=np.asarray(Image.fromarray(solid.astype("uint8")).filter(ImageFilter.MaxFilter(2*radius+1)))>0
                        if (solid & (flipped>.55)).sum()>.5*solid.sum():
                            subject=np.where(near,np.maximum(subject,flipped*.86),subject)
                checked_animal = True
                refined = animal_edges(region,subject,np)
                weight *= refined if refined is not None else np.clip((subject-.32)/.42,0,1)
                filtered = True
    if auto and not filtered:
        xx = (np.arange(region.width)[None,:]+box[0]+.5-sum(target[::2])/2)*2/(target[2]-target[0])
        yy = (np.arange(region.height)[:,None]+box[1]+.5-sum(target[1::2])/2)*2/(target[3]-target[1])
        importance = np.exp(-3*(xx*xx + yy*yy)) * opacity * s**2 * (v > .07)
        hist = np.bincount((h*36).astype(int).ravel() % 36, weights=importance.ravel(), minlength=36)
        peak = np.argmax(hist + np.roll(hist, 1) + np.roll(hist, -1))
        delta = abs((h-(peak+.5)/36+.5) % 1-.5)
        # Separate warm pigments from adjacent wood, skin and neutral metal.
        vivid = (importance[s>.55].sum() > .55*importance.sum()) and (peak<12 or peak>=32)
        if not vivid:
            diffuse_weights = np.exp(-4*(np.linspace(-1,1,region.width)[None,:]**2+np.linspace(-1,1,region.height)[:,None]**2))*opacity*s*(v>.07)
            hist = np.bincount((h*36).astype(int).ravel()%36,weights=diffuse_weights.ravel(),minlength=36)
            peak = np.argmax(hist + np.roll(hist,1)+np.roll(hist,-1))
            delta = abs((h-(peak+.5)/36+.5)%1-.5)
        if vivid:
            narrow = (delta<.055) & (s>.5)
            weights = importance[narrow]
            if weights.sum():
                offset = ((h[narrow]-(peak+.5)/36+.5)%1-.5)
                center = (peak+.5)/36 + np.average(offset,weights=weights)
                delta = abs((h-center+.5)%1-.5)
        saturated = vivid and importance[s>.8].sum() > .6*importance.sum()
        tolerance = (.018 if saturated else .03) if vivid else .105
        core = (delta < tolerance) & (s > (.42 if vivid else .08)) & (v > .045)
        if importance.sum() > opacity.sum()*.002 and importance[core].sum() > importance.sum()*.32:
            matte = Image.fromarray(core.astype('uint8')*255)
            # Fill small gaps due to highlights, keeping detached background out.
            matte = matte.filter(ImageFilter.MedianFilter(5))
            if not vivid:
                matte = matte.filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.MinFilter(9))
            try:
                from scipy import ndimage as ndi
                from scipy.spatial import ConvexHull, QhullError
            except ImportError:
                pass
            else:
                raw = np.asarray(matte)>127
                labels, count = ndi.label(raw)
                if count:
                    main = np.argmax(np.bincount(labels.ravel(),weights=importance.ravel())[1:])+1
                    select = labels == main
                    edge = select & ~ndi.binary_erosion(select)
                    pts = np.argwhere(edge)
                    hull = Image.new("L",region.size)
                    if len(pts)>4:
                        try:
                            outline = pts[ConvexHull(pts).vertices]
                            ImageDraw.Draw(hull).polygon([(int(x),int(y)) for y,x in outline],fill=255)
                        except QhullError:
                            pass
                    inside = np.asarray(hull)>0
                    if inside.any():
                        # Do not flood a textured subject's bounding box with pigment.
                        compact = select.sum() > .74*inside.sum()
                        if vivid or not compact:
                            raw = select & (core | (ndi.distance_transform_edt(~core)<2.5))
                            shadow = (v<.32) & (s>.6) & (delta<.055)
                            raw |= ndi.binary_propagation(raw,mask=shadow & inside)
                            if saturated:
                                # Highly saturated paint beside textured wood or metal.
                                sat = ndi.uniform_filter(s,7)
                                dense = (sat>.835) | ((v<.30) & (sat>.80))
                                raw &= ndi.binary_closing(dense,iterations=4)
                                raw = ndi.binary_opening(raw,iterations=2)
                            raw |= (ndi.distance_transform_edt(~raw)<3) & (delta<.07) & (s>.16) & select
                        else:
                            # Interpolate across highlights enclosed by the foreground.
                            closed = ndi.binary_fill_holes(select)
                            radius = max(3,min(24,round(min(region.size)*.10)))
                            near = ndi.distance_transform_edt(~inside) < radius
                            seeds = np.zeros(raw.shape,dtype='int32')
                            seeds[~near | ((v < .13) & ~inside)] = 2
                            seeds[~closed & (delta>.17) & (s>.22) & (v>.65)] = 2
                            seeds[closed] = 1
                            slope = np.maximum.reduce([ndi.gaussian_gradient_magnitude(ch,1.2) for ch in np.moveaxis(rgb,2,0)])
                            if (seeds==2).any():
                                zones = ndi.watershed_ift(np.minimum(255, slope*900).astype('uint8'), seeds)
                                extended = (zones==1)&near
                                raw = select | (extended & (inside | (v>.14)))
                                # Complete the outer silhouette except where the background is clearly distinct.
                                dark = (v<.19) & ~inside
                                raw = ndi.binary_closing(raw, iterations=6) & ~dark
                                raw |= select
                                raw = ndi.binary_opening(raw, iterations=2)
                                parts, _ = ndi.label(raw)
                                raw = parts == np.argmax(np.bincount(parts.ravel(),weights=importance.ravel())[1:])+1 if raw.any() else select
                            # Keep enclosed background holes with a different chromatic hue.
                            gaps, _ = ndi.label(closed & ~select)
                            for label, bounds in enumerate(ndi.find_objects(gaps), 1):
                                island = gaps[bounds] == label
                                if island.sum() > 40 and np.median(s[bounds][island]) > .14 and np.median(delta[bounds][island]) > .16:
                                    raw[bounds][island] = False
                            # Smooth small notches along glossy silhouettes and inner rims.
                            envelope = ndi.binary_fill_holes(raw)
                            # Bridge only short gaps in the local silhouette.
                            for diag in (np.eye(48,dtype=bool), np.fliplr(np.eye(48,dtype=bool))):
                                envelope |= ndi.binary_closing(envelope,structure=diag)
                            # Repair shallow edge omissions without spanning deep concavities.
                            repair = np.zeros_like(envelope)
                            pts = np.argwhere(envelope & ~ndi.binary_erosion(envelope))
                            if len(pts)>4:
                                try:
                                    boundary = pts[ConvexHull(pts).vertices]
                                    fill = Image.new("L",region.size)
                                    ImageDraw.Draw(fill).polygon([(int(x),int(y)) for y,x in boundary],fill=255)
                                    missing, _ = ndi.label((np.asarray(fill)>0) & ~envelope)
                                    depth = ndi.maximum(ndi.distance_transform_edt(~envelope),missing,np.arange(missing.max()+1))
                                    shallow = depth < min(9,min(region.size)*.02)
                                    shallow[0] = False
                                    repair = shallow[missing]
                                    envelope |= repair
                                except QhullError:
                                    pass
                            holes = ndi.binary_fill_holes(raw) & ~raw
                            holes = ndi.binary_closing(holes,iterations=5)
                            holes = ndi.binary_opening(holes,iterations=3)
                            def smooth(a, sigma):
                                return ndi.gaussian_filter(a.astype(np.float32),sigma) > .47
                            # Protect the narrow gap while smoothing a jagged inner edge.
                            soft = ndi.gaussian_filter(holes.astype(np.float32),(7,2))
                            surface = smooth(envelope,2.1)
                            # Extend across a soft, pale reflection only while the local
                            # brightness remains continuous. Never expand into handle holes.
                            reach = max(1,min(5,round(min(region.size)*.009)))
                            border = ndi.binary_dilation(surface,iterations=reach) & ~surface
                            inner = ndi.minimum_filter(v,2*reach+1)
                            surface |= border & ndi.binary_dilation(repair,iterations=reach+1) & (s>.095) & (s<.36) & (v>.55) & (v<.92) & ((v-inner)<.20) & (delta>.12)
                            raw = smooth(surface,2.5) & ~(soft>.56)
                        matte = Image.fromarray(raw.astype('uint8')*255)
            matte = matte.filter(ImageFilter.GaussianBlur(1.1))
            weight *= np.asarray(matte, dtype=np.float32)/255
            if subject is not None:
                agreement = np.sum(weight*(subject>.5))/max(1,float(weight.sum()))
                if .45<agreement<.992:
                    weight *= np.clip((subject-.24)/.45,0,1)
            filtered = True
        else:
            fail("矩形蒙版内没有明确的主体色，请缩小选区或使用精确蒙版。")
    # A colour fallback can miss most of a small or low-contrast animal.
    # Only revisit a full-frame auto selection; never grow a user's matte.
    if auto and filtered and not checked_animal and opacity.min()>.99:
        refined = animal_edges(region, weight, np)
        if refined is not None:
            weight = opacity * refined
    if not weight.any():
        fail("未识别出可换色区域，请用精确蒙版。")
    tint = np.array(list(bytes.fromhex(args.color)), dtype=np.float32)/255
    light = rgb @ np.array([.2126,.7152,.0722], dtype=np.float32)
    # Use the masked midtone as an exposure reference. Dark blue -> yellow
    # needs higher luminance than a hue rotation can supply.
    pivot = max(.025, float(np.median(light[weight >= weight.max()*.5])))
    tone = np.clip((light+.014)/(pivot+.014), .02, 12.)
    shade = np.minimum(1., .79 * tone**.43)
    spec = np.clip(.45*np.log2(np.maximum(1.,tone/1.6)),0,.96)
    spec = np.maximum(spec, np.clip((light-.54)*2.1,0,1)*(1-.65*s))
    paint = shade[...,None]*tint + spec[...,None]*(1-shade[...,None]*tint)
    if args.style == "anime":
        # Discrete local shading with an original-luminance residual keeps linework in place.
        bands = np.round(np.asarray(Image.fromarray((paint*255).astype("uint8")).filter(ImageFilter.GaussianBlur(1.3)),dtype=np.float32)/255*7)/7
        paint = .42*paint + .58*bands
        outline = np.asarray(region.convert("L").filter(ImageFilter.MinFilter(3)), dtype=np.float32)/255
        paint *= (1-.30*np.clip((light-outline-.015)*6,0,1))[...,None]
    painted = rgb + weight[...,None]*(paint-rgb)
    src.paste(Image.fromarray(np.rint(painted*255).clip(0,255).astype('uint8')), box)
    guide = Image.new("L", src.size)
    guide.paste(Image.fromarray(np.rint(weight*255).astype('uint8')), box)
    src.save(os.path.join(args.out_dir, "guide.png"))
    guide.save(os.path.join(args.out_dir, "mask.png"))
    print(json.dumps(dict(ok=True, filtered=filtered)))


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)

    probe = sub.add_parser("probe")
    probe.add_argument("--path", required=True)

    view = sub.add_parser("view")
    view.add_argument("--path", required=True)
    view.add_argument("--crop", default="")
    view.add_argument("--scale", type=float, default=0.0)
    view.add_argument("--max-width", dest="max_width", type=int, default=1024)
    view.add_argument("--grid", type=int, default=0)
    view.add_argument("--marks", default="")
    view.add_argument("--out", default="")
    view.add_argument("--out-dir", dest="out_dir", default="")

    mask = sub.add_parser("mask")
    mask.add_argument("--source", required=True)
    mask.add_argument("--boxes", default="")
    mask.add_argument("--poly", default="")
    mask.add_argument("--feather", type=int, default=0)
    mask.add_argument("--invert", action="store_true")
    mask.add_argument("--out", default="")
    mask.add_argument("--out-dir", dest="out_dir", default="")

    text = sub.add_parser("text")
    text.add_argument("--path", required=True)
    text.add_argument("--text", required=True)
    text.add_argument("--position", default="bottom", choices=["bottom", "top", "center"])
    text.add_argument("--style", default="meme", choices=["meme", "big"])
    text.add_argument("--size", type=int, default=0)
    text.add_argument("--color", default="#111111")
    text.add_argument("--band-color", dest="band_color", default="#FFFFFF")
    text.add_argument("--stroke", type=int, default=-1)
    text.add_argument("--stroke-color", dest="stroke_color", default="#FFFFFF")
    text.add_argument("--weight", default="regular")
    text.add_argument("--font", default="")
    text.add_argument("--max-width", dest="max_width", type=float, default=0.88)
    text.add_argument("--out", default="")
    text.add_argument("--out-dir", dest="out_dir", default="")

    recolor = sub.add_parser("recolor")
    recolor.add_argument("--style", choices=["photo", "anime"], default="photo")
    for key in ("source", "mask", "color", "scope", "out-dir"):
        recolor.add_argument("--" + key, required=True)
    args = parser.parse_args()
    {"recolor": cmd_recolor, "probe": cmd_probe, "view": cmd_view, "mask": cmd_mask, "text": cmd_text}[args.cmd](args)


if __name__ == "__main__":
    main()
