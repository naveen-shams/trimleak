"""Makes the numbered test clip people use to check their own trimming app.

20 seconds, 30 pictures a second. The big number is the second, the small one is
the picture number, and a voice says each second out loud, so anything left over
after a trim is easy to recognise. Keyframes are 5 seconds apart on purpose: a
lossless trim has to start on a keyframe, so leftovers are large and obvious.

Needs: pip install pillow, plus ffmpeg and espeak-ng on PATH.
Usage: python tools/make-test-clip.py test-clip.mp4 [extra ffmpeg video options]
"""
import array
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

W, H, FPS, SECONDS, RATE = 640, 360, 30, 20, 44100
COLOURS = ["#17456b", "#7a2e5d", "#1f5f4a", "#7d4a14", "#4b3b86"]
FONT = Path(__file__).parent.parent / "src" / "font.ttf"
WORDS = ("zero one two three four five six seven eight nine ten eleven twelve thirteen "
         "fourteen fifteen sixteen seventeen eighteen nineteen").split()


def font(size, weight):
    f = ImageFont.truetype(str(FONT), size)
    f.set_variation_by_axes([weight])
    return f


def draw(n, big, small):
    second = n // FPS
    img = Image.new("RGB", (W, H), COLOURS[second % len(COLOURS)])
    d = ImageDraw.Draw(img)
    d.text((W / 2, H / 2 - 22), str(second), font=big, fill="white", anchor="mm")
    d.text((W / 2, H - 58), f"picture {n}", font=small, fill="white", anchor="mm")
    d.rectangle((0, H - 14, W * (n + 1) / (FPS * SECONDS), H), fill="#ffd23f")
    return img


def voice(path):
    track = array.array("h", bytes(2 * RATE * SECONDS))
    with tempfile.TemporaryDirectory() as tmp:
        for second, word in enumerate(WORDS):
            wav = Path(tmp) / "w.wav"
            subprocess.run(["espeak-ng", "-v", "en", "-s", "165", "-w", str(wav), word], check=True)
            with wave.open(str(wav)) as w:
                said, rate = array.array("h", w.readframes(w.getnframes())), w.getframerate()
            start = int((second + 0.08) * RATE)
            for i in range(min(int(len(said) * RATE / rate), int(RATE * 0.9))):
                track[start + i] = said[int(i * rate / RATE)]
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1), w.setsampwidth(2), w.setframerate(RATE)
        w.writeframes(track.tobytes())


def main():
    out = sys.argv[1]
    extra = sys.argv[2:] or ["-c:v", "libx264", "-crf", "27", "-preset", "veryslow", "-g", "150",
                             "-keyint_min", "150", "-sc_threshold", "0", "-pix_fmt", "yuv420p"]
    big, small = font(230, 800), font(30, 500)
    with tempfile.TemporaryDirectory() as tmp:
        wav = Path(tmp) / "voice.wav"
        voice(wav)
        ff = subprocess.Popen(
            ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}",
             "-r", str(FPS), "-i", "-", "-i", str(wav), *extra, "-c:a", "aac", "-b:a", "48k",
             "-movflags", "+faststart", out], stdin=subprocess.PIPE)
        for n in range(FPS * SECONDS):
            ff.stdin.write(draw(n, big, small).tobytes())
        ff.stdin.close()
        sys.exit(ff.wait())


main()
