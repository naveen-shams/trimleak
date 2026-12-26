---
name: trimleak
description: Use when trimming, cutting, clipping or splitting an MP4, MOV or M4A file, or before sharing a trimmed video, especially when the cut removes something private such as a password, face, name or voice. Fast trims (ffmpeg -c copy, passthrough export) leave the removed footage inside the file.
---

# Trim video without leaking the part you cut

`ffmpeg -ss 8.4 -i in.mp4 -c copy out.mp4` does not delete everything before 8.4 s. It keeps all pictures back to the previous keyframe and hides them with an edit list. Players skip them. `ffmpeg -ignore_editlist 1 -i out.mp4` shows them. With screen recordings this can be ten seconds or more.

## Rules

1. If the cut removes something private, re-encode the video: `ffmpeg -ss START -to END -i in.mp4 -map_metadata -1 out.mp4`. Do not use `-c copy`.
2. If quality must stay untouched, use `-c copy`, then make a clean copy with TrimLeak. It starts at the next keyframe and tells you how much later that is.
3. Check the final file, whichever way it was made. "It plays correctly" proves nothing here.

## Check

With TrimLeak (Node 20 or newer, no install):

```
node trimleak.mjs out.mp4            # exit code 1 means hidden footage was found
node trimleak.mjs out.mp4 --reveal   # saves the hidden part so it can be watched
node trimleak.mjs out.mp4 --clean    # saves out.clean.mp4 without it, original quality
```

With FFmpeg only, compare these two numbers. If the second is more than a few higher, footage is hidden:

```
ffprobe -v error -select_streams v -count_frames -show_entries stream=nb_read_frames -of csv=p=0 out.mp4
ffprobe -v error -ignore_editlist 1 -select_streams v -count_frames -show_entries stream=nb_read_frames -of csv=p=0 out.mp4
```

## Tell the user

- Say plainly whether hidden footage was found and how many seconds.
- Copies that were already sent still contain it. Checking or cleaning the file does not change those.
- The source video still has the removed part. Do not delete it without asking.
