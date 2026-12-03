import { describe, expect, it, vi } from "vitest";
import { turnAudio, type TurnAudioInput } from "../src/app/turnAudio";
import { createMemoryStore } from "../src/chat/store";
import { DEFAULT_SETTINGS } from "../src/settings";
import type { VideoAudio } from "../src/types";

function input(extra: Partial<TurnAudioInput> = {}) {
  const status = { show: vi.fn(), clear: vi.fn() };
  const store = createMemoryStore();
  const base: TurnAudioInput = {
    on: true,
    fileKey: "turn-audio-key",
    store,
    settings: DEFAULT_SETTINGS,
    status,
    signal: new AbortController().signal,
    ...extra,
  };
  return { base, status, store };
}

describe("turnAudio", () => {
  it("is off without the flag or without a loaded video", async () => {
    const off = await turnAudio(input({ on: false }).base);
    expect(off.on).toBe(false);
    const noVideo = await turnAudio(input({ fileKey: undefined }).base);
    expect(noVideo.on).toBe(false);
  });

  it("offers listen with the turn's signal and labels when audio is on", async () => {
    const { base } = input();
    const audio = await turnAudio(base);
    if (!audio.on) throw new Error("Expected audio on");
    expect(audio.coverage).toEqual({ text: "not analysed yet", canListen: true });
    expect(audio.listen).toMatchObject({
      signal: base.signal,
      labels: { labels: DEFAULT_SETTINGS.soundLabels },
    });
  });

  it("offers no listen for a video with no audio track", async () => {
    const { base, store } = input({ fileKey: "silent-key" });
    const silent: VideoAudio = {
      fileKey: "silent-key",
      labels: [],
      backgroundLabels: [],
      speechSpans: [],
      soundSpans: [],
      speech: [],
      events: [],
      noAudio: true,
      updatedAt: 1,
    };
    await store.putAudio(silent);
    const audio = await turnAudio(base);
    if (!audio.on) throw new Error("Expected audio on");
    expect(audio.coverage.canListen).toBe(false);
    expect(audio.listen).toBeUndefined();
  });

  it("gives the speech heard, even while the video's file is not loaded", async () => {
    const heard: VideoAudio = {
      fileKey: "heard-key",
      labels: [],
      backgroundLabels: [],
      speechSpans: [{ startSeconds: 0, endSeconds: 60 }],
      soundSpans: [],
      speech: [{ start: 1, end: 3, text: "Hello." }],
      events: [],
      updatedAt: 1,
    };
    const loaded = input({ fileKey: "heard-key" });
    await loaded.store.putAudio(heard);
    expect((await turnAudio(loaded.base)).speech).toEqual(heard);
    const unloaded = input({ fileKey: undefined, chatVideoKey: "heard-key" });
    await unloaded.store.putAudio(heard);
    expect(await turnAudio(unloaded.base)).toMatchObject({ on: false, speech: heard });
    const off = input({ on: false, fileKey: "heard-key" });
    await off.store.putAudio(heard);
    expect((await turnAudio(off.base)).speech).toBeUndefined();
  });

  it("clears the status line only when it showed something", async () => {
    const { base, status } = input();
    const { progress } = await turnAudio(base);
    progress.clear();
    expect(status.clear).not.toHaveBeenCalled();
  });

  it("updates the status line only when what runs changes or every 10 seconds", async () => {
    const onProgress = vi.fn();
    let now = 0;
    const { base, status } = input({ onProgress, now: () => now });
    const { progress } = await turnAudio(base);
    const report = progress.listening("c1", { startSeconds: 0, endSeconds: 600 });
    report({ activity: "both", fraction: 0.01 });
    expect(status.show).toHaveBeenLastCalledWith(
      "Listening to 0:00 to 10:00 · Analysing audio · 1%",
    );
    now = 4_000;
    report({ activity: "both", fraction: 0.2 });
    expect(status.show).toHaveBeenCalledTimes(1);
    expect(onProgress).toHaveBeenLastCalledWith("c1", {
      text: "Listening to 0:00 to 10:00 · Analysing audio · 20%",
      left: undefined,
      fraction: 0.2,
    });
    now = 5_000;
    report({ activity: "speech", fraction: 0.3 });
    expect(status.show).toHaveBeenCalledTimes(2);
    now = 15_000;
    report({ activity: "speech", fraction: 0.5 });
    expect(status.show).toHaveBeenLastCalledWith(
      "Listening to 0:00 to 10:00 · Transcribing speech · 50% · about 20 s left",
    );
    expect(onProgress).toHaveBeenCalledTimes(4);
  });

  it("lets go of a call once it has ended, but not when another call ends", async () => {
    const onProgress = vi.fn();
    const { base, status } = input({ onProgress });
    const { progress } = await turnAudio(base);
    const report = progress.listening("c1", { startSeconds: 0, endSeconds: 300 });
    report({ activity: "speech", fraction: 0.1 });
    progress.ended("c2");
    expect(status.clear).not.toHaveBeenCalled();
    progress.ended("c1");
    expect(status.clear).toHaveBeenCalledTimes(1);
    report({ activity: "speech", fraction: 0.5 });
    expect(status.show).toHaveBeenCalledTimes(1);
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it("stays quiet after the turn is stopped or over", async () => {
    const controller = new AbortController();
    const stopped = input({ signal: controller.signal });
    const { progress } = await turnAudio(stopped.base);
    const report = progress.listening("c1", { startSeconds: 0, endSeconds: 300 });
    controller.abort();
    report({ activity: "speech", fraction: 0.1 });
    expect(stopped.status.show).not.toHaveBeenCalled();
    const over = input();
    const audio = await turnAudio(over.base);
    const late = audio.progress.listening("c1", { startSeconds: 0, endSeconds: 300 });
    late({ activity: "speech", fraction: 0.1 });
    audio.progress.clear();
    expect(over.status.clear).toHaveBeenCalledTimes(1);
    late({ activity: "speech-model", fraction: 0.1, downloaded: 0.5 });
    expect(over.status.show).toHaveBeenCalledTimes(1);
  });
});
