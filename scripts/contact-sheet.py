#!/usr/bin/env python3
"""Contact sheet: N frames -> one grid image with timestamp labels."""
import sys, glob
from PIL import Image, ImageDraw

pattern = sys.argv[1]
out = sys.argv[2]
cols = int(sys.argv[3]) if len(sys.argv) > 3 else 4

files = sorted(glob.glob(pattern))
assert files, "no frames"
imgs = [Image.open(f) for f in files]
w, h = imgs[0].size
scale = 560 / w
tw, th = int(w * scale), int(h * scale)
imgs = [im.resize((tw, th)) for im in imgs]

label_h = 22
rows = (len(imgs) + cols - 1) // cols
sheet = Image.new('RGB', (cols * tw + (cols + 1) * 8,
                          rows * (th + label_h) + (rows + 1) * 8), 'white')
d = ImageDraw.Draw(sheet)
for i, im in enumerate(imgs):
    r, c = divmod(i, cols)
    x = 8 + c * (tw + 8)
    y = 8 + r * (th + label_h + 8)
    sheet.paste(im, (x, y))
    d.rectangle([x, y, x + 60, y + 18], fill='black')
    d.text((x + 4, y + 3), f"#{i+1}", fill='white')
sheet.save(out, quality=72)
print(f"sheet {out}: {sheet.size}, {len(imgs)} frames")
