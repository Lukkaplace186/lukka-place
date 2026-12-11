"""Cover of the guide « Pourquoi les loyers montent-ils si vite à Kinshasa ? » (RDC expliquée ep. 2, 2026-12-11).
Same idea as ep01-cover.html: the Short's own frames on the video's paper colour, with a play button.
Left: the question (ep02-frame-question.png, 2.0 s of rdc-loyer-garantie-short-long.mp4);
right: Ngaliema 3 chambres, ≈ 800 $ → ≈ 1 350 $ (ep02-frame-ngaliema.png, 41.6 s).
Run: uv run --with pillow python ep02-cover.py  → ../../pourquoi-loyers-montent-kinshasa.jpg (3840×2160, JPEG q92 4:4:4)"""
import os
from PIL import Image, ImageDraw
HERE = os.path.dirname(os.path.abspath(__file__))
PAPER = (234, 230, 211)            # the frames' paper, sampled
W, H = 3840, 2160
img = Image.new("RGB", (W, H), PAPER)
def put(name, box, scale, at):
    im = Image.open(os.path.join(HERE, name)).convert("RGB").crop(box)
    im = im.resize((round(im.width * scale), round(im.height * scale)), Image.LANCZOS)
    img.paste(im, at); return at, im.size
put("ep02-frame-question.png", (110, 250, 900, 905), 2.15, (220, 230))
(rx, ry), (rw, rh) = put("ep02-frame-ngaliema.png", (110, 350, 1040, 1204), 2.0, (1960, 260))
# play button over the empty paper under the question
d = ImageDraw.Draw(img)
cx, cy, bw, bh = 1000, 1870, 330, 232
d.rounded_rectangle((cx - bw // 2 + 6, cy - bh // 2 + 18, cx + bw // 2 + 6, cy + bh // 2 + 18), 64, fill=(196, 190, 170))
d.rounded_rectangle((cx - bw // 2, cy - bh // 2, cx + bw // 2, cy + bh // 2), 64, fill=(255, 0, 51))
d.polygon([(cx - 33, cy - 50), (cx - 33, cy + 50), (cx + 53, cy)], fill=(255, 255, 255))
out = os.path.join(HERE, "..", "..", "pourquoi-loyers-montent-kinshasa.jpg")
img.save(out, quality=92, subsampling=0)
print(os.path.normpath(out), img.size)
