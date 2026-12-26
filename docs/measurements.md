# How the tools were measured

Measured on 26 December 2026 on Windows 11 Pro (26300).

## The clip

`test-clip.mp4` is 20 seconds of H.264 at 30 pictures a second, with a key picture every 5 seconds. It is made by `tools/make-test-clip.py`.

Every tool was asked for 8.4 to 12.4 seconds. That is 120 pictures. The nearest key picture before 8.4 s is at 5.0 s, so a tool that keeps the whole group stores 102 pictures too many (3.4 s).

## Counting

These two FFprobe commands count pictures with and without obeying the edit list. The difference is what players hide.

```
ffprobe -v error -select_streams v -count_frames -show_entries stream=nb_read_frames -of csv=p=0 FILE
ffprobe -v error -ignore_editlist 1 -select_streams v -count_frames -show_entries stream=nb_read_frames -of csv=p=0 FILE
```

## Results

| Tool and command | Shown | Stored | First picture shown |
|---|---|---|---|
| FFmpeg N-126374 (2026-08-31)<br>`ffmpeg -ss 8.4 -to 12.4 -i test-clip.mp4 -c copy out.mp4` | 122 | **224** | 8.4 s |
| Same, `out.mov` | 122 | **224** | 8.4 s |
| Mediabunny 1.66.8<br>`Conversion.init({ input, output, trim: { start: 8.4, end: 12.4 } })` | 121 | **223** | 8.4 s |
| Same, with `copy: { boundaryPolicy: "shrink" }` | 66 | 66 | 10.0 s |
| `ffmpeg -i test-clip.mp4 -ss 8.4 -to 12.4 -c copy out.mp4` | 74 | 74 | 10.0 s, after 1.6 s without a picture |
| `ffmpeg -ss 8.4 -to 12.4 -i test-clip.mp4 out.mp4` (re-encodes) | 120 | 120 | 8.4 s |
| Windows `MediaTranscoder`, `AlwaysReencode` off and on | 120 | 120 | 8.3 s |
| MP4Box 26.07 `-splitx 8.4:12.4` | 72 | 73 | 10.0 s |
| MP4Box 26.07 `-splitz 8.4:12.4` | 150 | 150 | 10.0 s |

LosslessCut 3.70.2 was run with a fresh profile. The file measured is the piece from 12.4 s to the end, because that is what its first export produced. It stored 300 pictures and showed 300, starting at 10.0 s. Nothing is hidden: the 2.4 s before the cut are visible when you play the file.

FFmpeg's MKV output also stored 224 pictures, and FFprobe showed all of them. MKV has no edit list to hide them with.

## Not measured

Phone apps, QuickTime Player, Clipchamp, and the trim button in Windows Photos. The Windows row above is the programming interface that Windows gives to apps, not a particular app.
