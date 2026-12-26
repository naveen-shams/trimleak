"""Makes the sample on the web page: a screen recording that starts with a password,
trimmed so it seems to start with holiday pictures. The password part is still inside.

Needs: pip install pillow, plus ffmpeg and espeak-ng on PATH.
Usage: python tools/make-sample.py src/sample.mp4
"""
import math
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

W, H, FPS, CUT, END, S = 640, 360, 15, 5, 10, 2
FONT = Path(__file__).parent.parent / "src" / "font.ttf"
SECRET = "sunflower-42"


def font(size, weight):
    f = ImageFont.truetype(str(FONT), size * S)
    f.set_variation_by_axes([weight])
    return f


F = {"title": font(17, 600), "body": font(22, 400), "code": font(36, 700), "big": font(46, 800), "sub": font(21, 500)}


def notes(t):
    img = Image.new("RGB", (W * S, H * S), "#5b7c8d")
    d = ImageDraw.Draw(img)
    box = [90 * S, 44 * S, 550 * S, 316 * S]
    d.rounded_rectangle([box[0] + 6 * S, box[1] + 9 * S, box[2] + 6 * S, box[3] + 9 * S], 12 * S, fill="#46616f")
    d.rounded_rectangle(box, 12 * S, fill="#ffffff")
    d.rounded_rectangle([box[0], box[1], box[2], box[1] + 38 * S], 12 * S, fill="#ffd23f")
    d.rectangle([box[0], box[1] + 20 * S, box[2], box[1] + 38 * S], fill="#ffd23f")
    d.text((112 * S, 63 * S), "Notes", font=F["title"], fill="#14232b", anchor="lm")
    d.text((120 * S, 124 * S), "Home Wi-Fi password", font=F["body"], fill="#46616f", anchor="lm")
    typed = SECRET[: max(0, int((t - 0.6) * 6))]
    d.text((120 * S, 176 * S), typed, font=F["code"], fill="#14232b", anchor="lm")
    if int(t * 3) % 2 == 0:
        x = 120 * S + d.textlength(typed, font=F["code"]) + 4 * S
        d.rectangle([x, 156 * S, x + 3 * S, 196 * S], fill="#c4262e")
    d.text((120 * S, 244 * S), "Do not share with anyone", font=F["body"], fill="#46616f", anchor="lm")
    return img


def sea(t):
    img = Image.new("RGB", (W * S, H * S), "#ffd9a0")
    d = ImageDraw.Draw(img)
    d.ellipse([430 * S, 84 * S, 540 * S, 194 * S], fill="#ff8a5c")
    for k, (colour, base) in enumerate([("#2f7f93", 196), ("#1f6478", 236), ("#174a5b", 284)]):
        pts = [(x * S, (base + 9 * math.sin(x / 46 + t * (1.1 + k * 0.4) + k * 2)) * S) for x in range(0, W + 8, 8)]
        d.polygon([(0, H * S), *pts, (W * S, H * S)], fill=colour)
    d.text((48 * S, 92 * S), "Our week", font=F["big"], fill="#14232b", anchor="lm")
    d.text((48 * S, 142 * S), "by the sea", font=F["big"], fill="#14232b", anchor="lm")
    return img


def main():
    out = sys.argv[1]
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        for name, words in (("a", "The wifi password is, sunflower, forty two."), ("b", "Here are the pictures from our week by the sea.")):
            subprocess.run(["espeak-ng", "-v", "en", "-s", "150", "-w", str(tmp / f"{name}.wav"), words], check=True)
        full = tmp / "full.mp4"
        ff = subprocess.Popen(
            ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
             "-i", str(tmp / "a.wav"), "-i", str(tmp / "b.wav"), "-filter_complex",
             f"[1:a]adelay=500[a];[2:a]adelay={CUT * 1000 + 400}[b];[a][b]amix=2:normalize=0,apad=whole_dur={END},aresample=44100[s]",
             "-map", "0:v", "-map", "[s]", "-c:v", "libx264", "-preset", "veryslow", "-crf", "27", "-g", str(FPS * 6), "-sc_threshold", "0",
             "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "40k", str(full)], stdin=subprocess.PIPE)
        for n in range(FPS * END):
            t = n / FPS
            img = notes(t) if t < CUT else sea(t)
            ff.stdin.write(img.resize((W, H), Image.LANCZOS).tobytes())
        ff.stdin.close()
        if ff.wait():
            sys.exit(1)
        # An everyday lossless trim. This is the whole point: it keeps the first five seconds.
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", str(CUT), "-i", str(full), "-c", "copy", "-movflags", "+faststart", out], check=True)


main()
