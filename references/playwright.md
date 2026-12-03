# Extracting from Stream in Chrome

Use Playwright with the user's signed-in Chrome profile. Discover the Playwright browser tools, then open the requested Stream URL in that session. Confirm the recording title and that the player can start. Use a dedicated capture tab for the stream and keep the original tab available for the transcript. Leave the original tab open when finished.

## Start the stream capture

Read [playback.js](../scripts/playback.js) from disk. Use Playwright's page initialization script to load it into the dedicated capture tab **before** navigating to the recording. The script copies the MP4 data passed to Chrome's Media Source Extensions. It leaves playback and authorization in the Stream player.

With the Playwright code tool, pass the script text as a string to the example below. The tool may provide Playwright page access without Node filesystem APIs, so read the script with the workspace tool and embed the text using JSON string encoding.

~~~javascript
async (page) => {
  const capture = await page.context().newPage();
  await capture.addInitScript({ content: playbackSource });
  await capture.goto(page.url(), { waitUntil: "domcontentloaded" });
}
~~~

Select the capture tab. Check `() => window.teamsMeetingExtract.status()` until both audio and video have an initialization fragment. If the player has not started making media requests, use its Play control. Then evaluate `() => window.teamsMeetingExtract.start()`. The helper pauses playback, reads the player's observed DASH manifest, and seeks through the recording in the background. Each seek uses the player to acquire missing fragments. It compares the MP4 decode times with the manifest's expected timeline.

The helper supports Stream's separate MP4 audio and video tracks with explicit DASH segment timelines. A DASH manifest can describe encrypted delivery even when the player supplies clear MP4 data to Chrome. Use the media already supplied by the player. If the browser supplies encrypted sample entries, requires a DRM session, or does not expose the expected MP4 tracks, use an available authorized download option or report the blocker.

## Save the transcript while capture runs

In the original tab, open **Transcript** and wait for entries. Use its export control if available. To extract the displayed transcript, pass the text of [transcript.js](../scripts/transcript.js) as the function for `browser_evaluate`, with a workspace-relative `filename` for the result. It reads the full list behind the virtualized panel and checks its count against the accessibility metadata. The file contains a JSON object with `count` and `text`. Decode it and write the text as UTF-8. For example, with paths set to the intermediate and final files:

~~~python
import json
from pathlib import Path

result = json.loads(Path("transcript-result.json").read_text(encoding="utf-8"))
with Path("transcript.txt").open("x", encoding="utf-8") as output:
    output.write(result["text"])
print(f"Saved {result['count']} entries")
~~~

If Stream changes its UI and the helper fails, collect the rows by scrolling the transcript panel. Use the row positions to deduplicate and verify coverage. Preserve the displayed order, speaker labels, and timestamps. If only part of the transcript is accessible, report the extent saved.

## Export and verify the MP4

Return to the capture tab. Poll `status()` for `total` and `prefix` on each track. `prefix` counts the contiguous fragments available from the start. Export completed ranges while the player continues fetching the remainder, or export them when the status is `finished`.

Use `browser_evaluate` with a workspace-relative `filename` to save each chunk as a JSON-encoded base64 string. This file output works even when a synthetic Chrome download produces no Playwright download event. Ranges are zero-based and the end is exclusive. Use filenames of the form `video-0-28.json` or `audio-0-96.json` in a staging folder. For example:

~~~javascript
() => window.teamsMeetingExtract.exportChunk("video", 0, 28)
~~~

Ranges of about 28 video fragments or 96 audio fragments worked in Chrome. Reduce the size if saving a large result fails. Write adjacent ranges without overlap or gaps. The helper adds the initialization data to the first chunk of each track.

When both tracks are complete, run [assemble.py](../scripts/assemble.py) with `ffmpeg` and `ffprobe` installed. Pass the counts and duration from `status()`.

~~~bash
python3 scripts/assemble.py "$staging_dir" "$output_mp4" \
  --video-fragments "$video_total" --audio-fragments "$audio_total" \
  --duration "$player_duration"
~~~

The assembler validates the fragment ranges and box counts, combines the tracks without re-encoding, checks the duration and packet counts, and decodes audio and video near the end. Keep the capture tab and staging chunks until the MP4 is verified. Then clean up the intermediate files created for the export and close the dedicated capture tab.
