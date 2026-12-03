#!/usr/bin/env python3
"""Assemble Stream playback chunks saved by Playwright as JSON strings."""

import argparse
import base64
import json
import math
import re
import struct
import subprocess
import tempfile
from pathlib import Path


def box_types(data):
    offset = 0
    while offset < len(data):
        size, name = struct.unpack_from(">I4s", data, offset)
        header = 8
        if size == 1:
            size = struct.unpack_from(">Q", data, offset + 8)[0]
            header = 16
        elif size == 0:
            size = len(data) - offset
        if size < header or size > len(data) - offset:
            raise ValueError(f"Incomplete {name!r} box at byte {offset}")
        yield name
        offset += size


def assemble_track(chunks, kind, expected, output):
    pattern = re.compile(rf"{kind}-(\d+)-(\d+)\.json")
    files = []
    for path in chunks.iterdir():
        match = pattern.fullmatch(path.name)
        if match:
            files.append((int(match[1]), int(match[2]), path))

    cursor = 0
    with output.open("xb") as stream:
        for start, end, path in sorted(files):
            if start != cursor or not start < end <= expected:
                raise ValueError(f"Unexpected {kind} range in {path.name}. Expected to start at {cursor}.")
            data = base64.b64decode(json.loads(path.read_bytes()), validate=True)
            boxes = list(box_types(data))
            media = [name for name in boxes if name in (b"moof", b"mdat")]
            if media != [b"moof", b"mdat"] * (end - start):
                raise ValueError(f"Unexpected fragment count or order in {path.name}")
            initialization = [name for name in boxes if name in (b"ftyp", b"moov")]
            if initialization != ([b"ftyp", b"moov"] if start == 0 else []):
                raise ValueError(f"Unexpected MP4 initialization in {path.name}")
            stream.write(data)
            cursor = end

    if cursor != expected:
        raise ValueError(f"Found {cursor} of {expected} {kind} fragments")


def mux_and_verify(video, audio, output, duration):
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-n", "-i", str(video), "-i", str(audio),
        "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-movflags", "+faststart", str(output),
    ], check=True)
    probe = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-count_packets", "-show_entries",
        "stream=codec_type,codec_name,width,height,nb_read_packets:format=duration,size",
        "-of", "json", str(output),
    ]))
    streams = probe["streams"]
    actual_duration = float(probe["format"]["duration"])
    if [stream["codec_type"] for stream in streams] != ["video", "audio"]:
        raise ValueError("Expected one video track and one audio track")
    if any(int(stream["nb_read_packets"]) <= 0 for stream in streams):
        raise ValueError("A track in the output is empty")
    if abs(actual_duration - duration) > 0.5:
        raise ValueError(f"Expected {duration:.3f} seconds, got {actual_duration:.3f}")
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-ss", str(max(0, actual_duration - 4)),
        "-i", str(output), "-t", "3", "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-",
    ], check=True)
    return probe


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("chunks", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--video-fragments", type=int, required=True)
    parser.add_argument("--audio-fragments", type=int, required=True)
    parser.add_argument("--duration", type=float, required=True, help="Player duration in seconds")
    args = parser.parse_args()
    if not math.isfinite(args.duration) or min(args.video_fragments, args.audio_fragments, args.duration) <= 0:
        parser.error("Fragment counts and duration must be positive")
    if args.output.suffix.lower() != ".mp4":
        parser.error("Output must have an .mp4 extension")
    if args.output.exists() or args.output.is_symlink():
        parser.error(f"Output already exists at {args.output}")

    with tempfile.TemporaryDirectory(prefix=".teams-mux-", dir=args.output.parent) as temporary:
        work = Path(temporary)
        video = work / "video.mp4"
        audio = work / "audio.mp4"
        combined = work / "recording.mp4"
        assemble_track(args.chunks, "video", args.video_fragments, video)
        assemble_track(args.chunks, "audio", args.audio_fragments, audio)
        probe = mux_and_verify(video, audio, combined, args.duration)
        args.output.hardlink_to(combined)

    print(json.dumps({"output": str(args.output), **probe}, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, struct.error, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from error
