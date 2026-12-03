---
name: teams-meeting-extract
description: Save a completed Microsoft Teams recording and its timestamped transcript from a signed-in Teams or SharePoint Stream browser page. Use when asked to download the recording, capture the stream feeding the player, or extract the transcript shown on the page.
---

# Teams Meeting Extract

Use the user's signed-in browser to open the recording. Save the requested files locally, typically an MP4 and a UTF-8 transcript with speaker names and timestamps. Use the requested destination or a meeting-specific folder in the workspace.

- Use Stream's download command if available, unless the user asks for the playback stream specifically. For stream extraction, capture the MP4 fragments the player hands to Chrome during normal playback. Sharing availability is separate from playback access. Respect explicit video download restrictions and DRM.
- Start the video transfer first when both files are requested. Then read the transcript from the page while video capture continues. The transcript panel may virtualize its rows. Verify completeness against the panel's full list count.
- Use media and text already available to the authorized browser session. Keep the recording, transcript, and playback URLs local. Never export session credentials or media keys.

Read [Playwright workflow](references/playwright.md) when capturing a playback stream or extracting a transcript from the page. It covers running the browser helpers, saving their output, and assembling and verifying the MP4. Report the actual files and any missing portions.
