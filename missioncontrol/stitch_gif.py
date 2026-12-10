#!/usr/bin/env python3
"""Stitch /tmp/mc-gif/frame_*.svg into an animated GIF.

1. rsvg-convert each SVG frame -> PNG (scaled to WIDTH px).
2. Pillow: build a shared 256-colour adaptive palette from all frames,
   remap every frame to it (no dither), save as looping GIF.
"""

import glob
import subprocess
import sys

from PIL import Image

OUTDIR = "/tmp/mc-gif"
OUTGIF = "/tmp/mc-dashboard.gif"
WIDTH = 2214         # px = native SVG resolution (180 cols @ ~12.3px)
DURATION_MS = 450    # per frame (~2.2 fps)
COLORS = 128         # shared palette size


def main():
    svgs = sorted(glob.glob(f"{OUTDIR}/frame_*.svg"))
    if not svgs:
        sys.exit("no frames found")
    pngs = []
    for svg in svgs:
        png = svg[:-4] + ".png"
        subprocess.run(
            ["rsvg-convert", "-w", str(WIDTH), "-o", png, svg], check=True
        )
        pngs.append(png)
    print(f"{len(pngs)} PNGs at width {WIDTH}")

    frames = [Image.open(p).convert("RGB") for p in pngs]

    # shared palette from a small montage of frames
    montage_frames = frames[:: max(1, len(frames) // 6)][:6]
    w = min(f.width for f in montage_frames)
    h = min(f.height for f in montage_frames)
    montage = Image.new("RGB", (w, h * len(montage_frames)))
    for j, f in enumerate(montage_frames):
        montage.paste(f.resize((w, h)), (0, j * h))
    pal = montage.quantize(colors=COLORS)

    qframes = [f.quantize(palette=pal, dither=Image.Dither.NONE) for f in frames]
    qframes[0].save(
        OUTGIF,
        save_all=True,
        append_images=qframes[1:],
        duration=DURATION_MS,
        loop=0,
        optimize=True,
    )
    print(f"wrote {OUTGIF}")


if __name__ == "__main__":
    main()