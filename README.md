# TrimLeak

**You cut something out of a video. Is it still in the file?**

Many apps don't delete the part you trim. They hide it and tell players to skip it. The hidden part travels with the file to everyone you send it to, and it takes one command to watch it.

TrimLeak shows you what is still inside, plays it, and saves a copy where it is really gone.

![The sample video. It seems to start with holiday pictures, but five seconds of a Wi-Fi password are still inside.](docs/screenshot.png)

## Use it

Open [`index.html`](index.html) in a browser and drop in a video. That one file is the whole app.

- Nothing is uploaded. The page is blocked from using the network, and it works offline.
- Press **Try the sample** to see a real leak.
- It reads MP4, MOV and M4A files. It has been tried in Chrome and Firefox on Windows, and Chrome on Linux. Safari has not been tested.

To put it online for others, turn on GitHub Pages for your copy: **Settings > Pages > Deploy from a branch > main**.

## What it finds

| | |
|---|---|
| **Hidden by the trim** | Pictures and sound before the start, after the end, or cut from the middle, that players are told to skip |
| **Forgotten footage** | Pictures still in the file that its index no longer lists at all (H.264 and HEVC) |
| **Other details** | Location, device, app and date |

It has two ways to clean a video:

- **Original quality.** Nothing is compressed again. Video can only start at certain pictures, so the copy may start a little later than your trim. TrimLeak tells you how much.
- **Exact cut.** Starts and ends where you trimmed. The picture is compressed again. Needs H.264 or HEVC, and is not offered for HDR.

On the web page, every clean copy is checked again before you get it. Your original is never changed.

When something in a file can't be explained, such as a switched-off sound track or old data in an unknown format, TrimLeak says it isn't sure. It doesn't call that file clean.

## Why this happens

Video is stored in groups. Only the first picture of a group is complete, and the rest describe what changed. If you cut in the middle of a group, a fast trim keeps the beginning of that group, because your first picture can't be drawn without it. It then adds a note, called an edit list, that says "start playing here".

How much stays behind depends on the length of a group. Phones usually start one about every second. Screen recordings made with x264's default settings start one every 250 pictures, which is about 8 seconds at 30 pictures a second and 25 seconds at 10.

## What common tools leave behind

Each tool trimmed the test clip from 8.4 to 12.4 seconds, which should give 120 pictures. FFprobe counted them, not TrimLeak. The commands are in [docs/measurements.md](docs/measurements.md).

| Tool | Hidden in the file |
|---|---|
| FFmpeg, `-ss` before `-i`, `-c copy` | **102 pictures, 3.4 s** |
| Mediabunny 1.66.8, default trim | **102 pictures, 3.4 s** |
| Mediabunny 1.66.8, `boundaryPolicy: "shrink"` | Nothing |
| FFmpeg, re-encoding | Nothing |
| Windows 11 MediaTranscoder | Nothing |
| MP4Box 26.07, `-splitx` | 1 picture |
| LosslessCut 3.70.2, default settings | Nothing hidden. It starts early instead, so you can see the extra part. |

None of this is a secret or a bug in those tools. FFmpeg and Mediabunny document that a copy may start earlier than you asked. The trouble is that the person trimming a video rarely finds out.

Phone apps have not been measured here yet. Others have looked:

- Researchers at Korea University recovered between 1 and 245 leftover pictures from videos edited with Apple Photos. Kim, Lee and Park, [*An in-depth forensic examination of video files edited by Apple Photos*](https://doi.org/10.1007/s00530-025-01982-4), Multimedia Systems, 2025 (figures from the abstract).
- Google offers this way of trimming to Android apps as an option, [`experimentalSetMp4EditListTrimEnabled`](https://developer.android.com/reference/androidx/media3/transformer/Transformer.Builder) in Media3.

**You can help.** Trim [`test-clip.mp4`](test-clip.mp4) with the app on your phone, check the result, and open an issue with the "Result for a trimming app" form. The clip counts the seconds on screen and out loud, so a leak is easy to see.

## Command line

Needs [Node.js](https://nodejs.org) 20 or newer. There is nothing to install.

```
node trimleak.mjs video.mp4             check one video
node trimleak.mjs ~/Videos              check a whole folder
node trimleak.mjs video.mp4 --reveal    save the hidden part, so you can watch it
node trimleak.mjs video.mp4 --clean     save a clean copy in original quality
node trimleak.mjs video.mp4 --json      results for scripts
```

The exit code is 0 when nothing is hidden, 1 when something is, and 2 when a file could not be fully checked.

## For AI coding agents

Agents often trim video with `ffmpeg -c copy`, which is the case that leaks. [`skills/trimleak`](skills/trimleak/SKILL.md) teaches an agent to avoid it and to check the result. For Claude Code, copy that folder into `~/.claude/skills/`.

## What it can't do

- It can't take back a file you have already sent.
- It doesn't find things covered by a blur, a sticker or a crop.
- It doesn't read MKV or WebM files.
- It ignores less than 0.1 seconds of picture and 0.25 seconds of sound, because normal encoders leave that much.
- Clean copies keep one video track and one sound track. Subtitles and other extra tracks are left out, and you are told which.

If an app compressed your video again before sending it, the hidden part is usually gone. If it sent the file itself, by email, cloud link or "send as file", the hidden part went too.

## How it is tested

`npm test` makes videos with FFmpeg, trims them in different ways, and compares TrimLeak's answer with FFprobe's. It covers H.264, HEVC, VP9 and AV1, live-written files, sound recordings, and damaged or hostile files. For clean copies it checks that every kept picture is identical to the original and that sound stays in step. The page is tested in Chrome, including that it can't reach the network.

`src/` holds the code and `npm run build` packs it into `index.html`.

## Licence

MIT. The font is Atkinson Hyperlegible Next by the Braille Institute, under the [SIL Open Font License](src/font-LICENSE.txt).
