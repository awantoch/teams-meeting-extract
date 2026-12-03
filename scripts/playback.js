(() => {
  "use strict";

  if (!window.MediaSource || !window.SourceBuffer || window.teamsMeetingExtract) return;

  const tracks = new Map();
  const buffers = new WeakMap();
  const originalAdd = MediaSource.prototype.addSourceBuffer;
  const originalAppend = SourceBuffer.prototype.appendBuffer;
  let captureError;
  let job;

  function boxes(view, start = 0, end = view.byteLength) {
    const result = [];
    for (let offset = start; offset < end;) {
      if (offset + 8 > end) throw new Error("Incomplete MP4 box header");
      let size = view.getUint32(offset);
      const type = String.fromCharCode(...Array.from({ length: 4 }, (_, i) => view.getUint8(offset + 4 + i)));
      let header = 8;
      if (size === 1) {
        size = Number(view.getBigUint64(offset + 8));
        header = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < header || size > end - offset) throw new Error("Incomplete MP4 box");
      result.push({ type, start: offset + header, end: offset + size });
      offset += size;
    }
    return result;
  }

  function child(view, parent, type) {
    return parent && boxes(view, parent.start, parent.end).find(box => box.type === type);
  }

  function record(track, bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const top = boxes(view);
    const moov = top.find(box => box.type === "moov");
    if (moov) {
      const mdia = child(view, child(view, moov, "trak"), "mdia");
      const stsd = child(view, child(view, child(view, mdia, "minf"), "stbl"), "stsd");
      const entries = stsd && boxes(view, stsd.start + 8, stsd.end);
      if (entries?.some(entry => ["enca", "encv"].includes(entry.type))) {
        throw new Error("The player supplied an encrypted MP4 track");
      }
      const mdhd = child(view, mdia, "mdhd");
      if (!mdhd || !entries?.length) throw new Error("Unrecognized MP4 initialization");
      if (track.init && (track.init.length !== bytes.length || track.init.some((byte, i) => byte !== bytes[i]))) {
        throw new Error("The player changed the track initialization during capture");
      }
      track.init = bytes.slice();
      track.scale = view.getUint32(mdhd.start + (view.getUint8(mdhd.start) ? 20 : 12));
      return;
    }
    const moof = top.find(box => box.type === "moof");
    if (!moof) return;
    const tfdt = child(view, child(view, moof, "traf"), "tfdt");
    if (!tfdt) throw new Error("MP4 fragment is missing its decode timestamp");
    const time = view.getUint8(tfdt.start)
      ? Number(view.getBigUint64(tfdt.start + 4))
      : view.getUint32(tfdt.start + 4);
    if (!track.parts.has(time)) track.parts.set(time, bytes.slice());
  }

  MediaSource.prototype.addSourceBuffer = function (mime) {
    const buffer = originalAdd.call(this, mime);
    const kind = /^(audio|video)\/mp4\b/i.exec(mime)?.[1]?.toLowerCase();
    if (kind) {
      const track = { kind, init: null, scale: 0, parts: new Map() };
      tracks.set(kind, track);
      buffers.set(buffer, track);
    }
    return buffer;
  };

  SourceBuffer.prototype.appendBuffer = function (source) {
    const result = originalAppend.call(this, source);
    const track = buffers.get(this);
    if (track && !captureError) {
      try {
        const bytes = ArrayBuffer.isView(source)
          ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
          : new Uint8Array(source);
        record(track, bytes);
      } catch (error) {
        captureError = error.message;
      }
    }
    return result;
  };

  function timeline(set, track) {
    const template = set.querySelector("SegmentTemplate");
    if (!template || Number(template.getAttribute("timescale")) !== track.scale) {
      throw new Error("Playback timeline and MP4 timescale differ for " + track.kind);
    }
    const expected = [];
    let time = 0;
    for (const segment of template.querySelectorAll("SegmentTimeline > S")) {
      if (segment.hasAttribute("t")) time = Number(segment.getAttribute("t"));
      const duration = Number(segment.getAttribute("d"));
      const repeat = Number(segment.getAttribute("r") || 0);
      if (!Number.isSafeInteger(time) || !Number.isSafeInteger(duration) || duration <= 0 ||
          !Number.isSafeInteger(repeat) || repeat < 0) {
        throw new Error("Unsupported DASH timeline for " + track.kind);
      }
      for (let i = 0; i <= repeat; i++, time += duration) expected.push(time);
    }
    if (!expected.length) throw new Error("Empty DASH timeline for " + track.kind);
    return { track, expected };
  }

  function status() {
    return {
      status: captureError ? "error" : job?.status || "waiting",
      error: captureError || job?.error,
      duration: job?.duration,
      target: job?.target,
      tracks: [...tracks.values()].map(track => {
        const expected = job?.plans.find(plan => plan.track === track)?.expected;
        const missing = expected?.findIndex(time => !track.parts.has(time));
        return {
          kind: track.kind, initialized: !!track.init, captured: track.parts.size,
          total: expected?.length, prefix: missing === -1 ? expected.length : missing,
        };
      }),
    };
  }

  async function walk(video, plans) {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const pending = () => plans.flatMap(({ track, expected }) => {
      const time = expected.find(t => !track.parts.has(t));
      return time === undefined ? [] : [{ track, time, seconds: time / track.scale }];
    }).sort((a, b) => a.seconds - b.seconds)[0];
    const count = () => plans.reduce((sum, { track }) => sum + track.parts.size, 0);
    let previous;
    let retries = 0;

    video.pause();
    while (!captureError) {
      const missing = pending();
      if (!missing) {
        job.status = "finished";
        return;
      }
      const same = missing.track === previous?.track && missing.time === previous.time;
      retries = same ? retries + 1 : 0;
      if (retries >= 4) throw new Error("Playback stalled at " + missing.seconds.toFixed(2) + " seconds");
      previous = missing;
      const adjustment = [-0.2, 0.2, -2, 1][retries];
      job.target = Math.max(0, Math.min(video.duration - 0.05, missing.seconds + adjustment));
      video.currentTime = job.target;
      let total = count();
      const start = performance.now();
      let lastChange = start;
      while (!captureError && performance.now() - start < 11000) {
        await wait(220);
        const current = count();
        if (current !== total) {
          total = current;
          lastChange = performance.now();
        }
        if (missing.track.parts.has(missing.time) && performance.now() - lastChange > 650) break;
      }
    }
  }

  async function start() {
    if (captureError || job?.status === "capturing" || job?.status === "finished") return status();
    const video = document.querySelector("video");
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) throw new Error("Wait for the recording to load");
    if (video.mediaKeys) throw new Error("The player uses browser-managed DRM");
    if (!tracks.get("video")?.init || !tracks.get("audio")?.init) throw new Error("Wait for the MP4 audio and video tracks");
    const entry = performance.getEntriesByType("resource")
      .find(item => new URL(item.name).pathname === "/transform/videomanifest");
    if (!entry) throw new Error("Could not find the Stream player's DASH manifest");
    const response = await fetch(entry.name);
    if (!response.ok) throw new Error("Playback manifest returned HTTP " + response.status);
    const manifest = new DOMParser().parseFromString(await response.text(), "application/xml");
    const sets = [...manifest.querySelectorAll("AdaptationSet")];
    const plans = [...tracks.values()].map(track => {
      const set = sets.find(item => item.getAttribute("contentType") === track.kind);
      if (!set) throw new Error("Missing DASH adaptation set for " + track.kind);
      return timeline(set, track);
    });
    job = { status: "capturing", duration: video.duration, plans, target: 0 };
    walk(video, plans).catch(error => {
      job.status = "error";
      job.error = error.message;
    });
    return status();
  }

  async function exportChunk(kind, startIndex, endIndex) {
    const plan = job?.plans.find(({ track }) => track.kind === kind);
    if (!plan || !Number.isInteger(startIndex) || !Number.isInteger(endIndex) ||
        startIndex < 0 || endIndex <= startIndex || endIndex > plan.expected.length) {
      throw new Error("Invalid playback fragment range");
    }
    const parts = plan.expected.slice(startIndex, endIndex).map(time => plan.track.parts.get(time));
    if (parts.some(part => !part)) throw new Error("Requested playback fragments have not arrived");
    if (startIndex === 0) parts.unshift(plan.track.init);
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(new Blob(parts));
    });
  }

  window.teamsMeetingExtract = { start, status, exportChunk };
})();
