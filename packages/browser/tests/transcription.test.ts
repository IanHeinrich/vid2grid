import { beforeAll, describe, expect, it, vi } from "vitest";
import { transcribeInWindows, transcribeTimed } from "../src/transcribe/transcription";
import type { TranscribeRequest } from "../src/transcribe/transcriptionWorker";
import { FakeWorker } from "./fakeWorker";

const created: FakeWorker<TranscribeRequest>[] = [];

function theWorker(): FakeWorker<TranscribeRequest> {
  const [worker] = created;
  if (!worker) throw new Error("no worker was created");
  return worker;
}

function receivedCount(): number {
  return created[0]?.received.length ?? 0;
}

async function nextRequest(count: number) {
  await vi.waitFor(() => expect(receivedCount()).toBe(count));
  const entry = theWorker().received.at(-1);
  if (!entry) throw new Error("nothing was posted");
  return entry;
}

beforeAll(() => {
  vi.stubGlobal(
    "Worker",
    class extends FakeWorker<TranscribeRequest> {
      constructor() {
        super();
        created.push(this);
      }
    },
  );
});

const SPEECH_RATE = 16000;

function speechAudio(seconds: number) {
  const read = vi.fn((startIndex: number, endIndex: number) =>
    Promise.resolve(new Float32Array(endIndex - startIndex)),
  );
  return { sampleCount: seconds * SPEECH_RATE, read };
}

describe("transcribeTimed", () => {
  it("reads and sends one window at a time, then joins their tokens into cues", async () => {
    const audio = speechAudio(45);
    const onProgress = vi.fn();
    const before = receivedCount();
    const transcribing = transcribeTimed(audio, 10, onProgress);

    const first = await nextRequest(before + 1);
    expect(first.request.payload).toEqual({
      kind: "window",
      samples: new Float32Array(30 * SPEECH_RATE),
    });
    expect(first.transfer).toHaveLength(1);
    expect(audio.read).toHaveBeenCalledTimes(1);
    const firstId = first.request.id;
    theWorker().reply({
      id: firstId,
      type: "progress",
      progress: { stage: "model", done: 30, total: 100 },
    });
    theWorker().reply({ id: firstId, type: "result", result: [1, 2] });

    const second = await nextRequest(before + 2);
    expect(audio.read.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      [0, 30 * SPEECH_RATE],
      [20 * SPEECH_RATE, 45 * SPEECH_RATE],
    ]);
    theWorker().reply({ id: second.request.id, type: "result", result: [2, 3] });

    const join = await nextRequest(before + 3);
    expect(join.request.payload).toEqual({
      kind: "join",
      windows: [
        { tokens: [1, 2], stride: [30, 0, 5] },
        { tokens: [2, 3], stride: [25, 5, 0] },
      ],
    });
    expect(join.transfer).toEqual([]);
    theWorker().reply({
      id: join.request.id,
      type: "result",
      result: [
        { start: 1, end: 2, text: " hello there " },
        { start: 44, end: null, text: " bye" },
      ],
    });

    expect(await transcribing).toEqual([
      { start: 11, end: 12, text: "hello there" },
      { start: 54, end: 54, text: "bye" },
    ]);
    expect(onProgress.mock.calls.map(([progress]: unknown[]) => progress)).toEqual([
      { stage: "model", done: 30, total: 100 },
      { stage: "transcribe", done: 1, total: 2 },
      { stage: "transcribe", done: 2, total: 2 },
    ]);
  });

  it("keeps two overlapping transcriptions apart on the one worker", async () => {
    const before = receivedCount();
    const first = transcribeTimed(speechAudio(1), 0);
    const second = transcribeTimed(speechAudio(1), 100);
    await nextRequest(before + 2);
    const ids = [theWorker().idOf(before), theWorker().idOf(before + 1)];
    theWorker().reply({ id: ids[1] ?? 0, type: "result", result: [2] });
    theWorker().reply({ id: ids[0] ?? 0, type: "result", result: [1] });
    await nextRequest(before + 4);

    for (const { request } of theWorker().received.slice(before + 2)) {
      const tokens = request.payload.kind === "join" ? request.payload.windows[0]?.tokens : [];
      const text = tokens?.[0] === 1 ? "a" : "b";
      const result = [{ start: 0, end: 1, text }];
      theWorker().reply({ id: request.id, type: "result", result });
    }

    expect((await first)[0]).toEqual({ start: 0, end: 1, text: "a" });
    expect((await second)[0]).toEqual({ start: 100, end: 101, text: "b" });
    expect(created).toHaveLength(1);
  });

  it("asks nothing for audio with no samples", async () => {
    const before = receivedCount();

    expect(await transcribeTimed(speechAudio(0), 0)).toEqual([]);
    expect(receivedCount()).toBe(before);
  });

  it("stops waiting once aborted and reads no further window", async () => {
    const controller = new AbortController();
    const reason = new Error("stopped");
    const audio = speechAudio(100);
    const before = receivedCount();
    const transcribing = transcribeTimed(audio, 0, undefined, controller.signal);
    await nextRequest(before + 1);

    controller.abort(reason);

    await expect(transcribing).rejects.toBe(reason);
    expect(audio.read).toHaveBeenCalledTimes(1);
    expect(audio.read.mock.calls[0]).toEqual([0, 30 * SPEECH_RATE, controller.signal]);
  });
});

const RATE = 100;

function sound(...parts: [seconds: number, level: number][]): Float32Array {
  return Float32Array.from(
    parts.flatMap(([seconds, level]) => Array.from({ length: seconds * RATE }, () => level)),
  );
}

function samplesOf(payload: TranscribeRequest, kind: "clip" | "window"): Float32Array {
  if (payload.kind !== kind) throw new Error(`Expected a ${kind}, got a ${payload.kind}`);
  return payload.samples;
}

function progressOf(onProgress: ReturnType<typeof vi.fn>): unknown[] {
  return onProgress.mock.calls.map(([progress]: unknown[]) => progress);
}

describe("transcribeInWindows", () => {
  it("sends each window as a copy of its own and joins their tokens into cues", async () => {
    const samples = sound([45, 0.1]);
    const onProgress = vi.fn();
    const before = receivedCount();
    const transcribing = transcribeInWindows(samples, RATE, 100, onProgress);

    const first = await nextRequest(before + 1);
    const firstWindow = samplesOf(first.request.payload, "window");
    expect(firstWindow).toHaveLength(30 * RATE);
    expect(firstWindow.buffer).not.toBe(samples.buffer);
    expect(first.transfer).toEqual([firstWindow.buffer]);
    theWorker().reply({
      id: first.request.id,
      type: "progress",
      progress: { stage: "model", done: 40, total: 100 },
    });
    theWorker().reply({ id: first.request.id, type: "result", result: [1, 2] });

    const second = await nextRequest(before + 2);
    expect(samplesOf(second.request.payload, "window")).toHaveLength(25 * RATE);
    theWorker().reply({ id: second.request.id, type: "result", result: [3] });

    const join = await nextRequest(before + 3);
    expect(join.request.payload).toEqual({
      kind: "join",
      windows: [
        { tokens: [1, 2], stride: [30, 0, 5] },
        { tokens: [3], stride: [25, 5, 0] },
      ],
    });
    theWorker().reply({
      id: join.request.id,
      type: "result",
      result: [
        { start: 2, end: 4, text: " Hello" },
        { start: 30, end: null, text: " [BLANK_AUDIO] there" },
      ],
    });

    expect(await transcribing).toEqual([
      { start: 102, end: 104, text: "Hello" },
      { start: 130, end: 130, text: "there" },
    ]);
    expect(receivedCount()).toBe(before + 3);
    expect(samples).toHaveLength(45 * RATE);
    expect(progressOf(onProgress)).toEqual([
      { stage: "model", done: 40, total: 100 },
      { stage: "transcribe", done: 1, total: 2 },
      { stage: "transcribe", done: 2, total: 2 },
    ]);
  });

  it("leaves a silent window out and joins the windows after it from where they start", async () => {
    const onProgress = vi.fn();
    const before = receivedCount();
    const transcribing = transcribeInWindows(sound([30, 0], [35, 0.1]), RATE, 100, onProgress);

    const first = await nextRequest(before + 1);
    expect(onProgress).toHaveBeenCalledWith({ stage: "transcribe", done: 1, total: 3 });
    expect(samplesOf(first.request.payload, "window")).toEqual(sound([10, 0], [20, 0.1]));
    theWorker().reply({ id: first.request.id, type: "result", result: [1] });
    const second = await nextRequest(before + 2);
    theWorker().reply({ id: second.request.id, type: "result", result: [2] });

    const join = await nextRequest(before + 3);
    expect(join.request.payload).toEqual({
      kind: "join",
      windows: [
        { tokens: [1], stride: [30, 0, 5] },
        { tokens: [2], stride: [25, 5, 0] },
      ],
    });
    theWorker().reply({
      id: join.request.id,
      type: "result",
      result: [
        { start: 11, end: 13, text: " Hi." },
        { start: 30, end: null, text: " Bye." },
      ],
    });

    expect(await transcribing).toEqual([
      { start: 131, end: 133, text: "Hi." },
      { start: 150, end: 150, text: "Bye." },
    ]);
    expect(receivedCount()).toBe(before + 3);
  });

  it("joins each run of windows split by silence on its own, from where it starts", async () => {
    const before = receivedCount();
    const transcribing = transcribeInWindows(sound([15, 0.1], [45, 0], [50, 0.1]), RATE, 100);

    for (const tokens of [[1], [2], [3], [4]]) {
      const window = await nextRequest(receivedCount() + 1);
      theWorker().reply({ id: window.request.id, type: "result", result: tokens });
    }
    const firstJoin = await nextRequest(before + 5);
    expect(firstJoin.request.payload).toEqual({
      kind: "join",
      windows: [{ tokens: [1], stride: [30, 0, 0] }],
    });
    theWorker().reply({
      id: firstJoin.request.id,
      type: "result",
      result: [{ start: 2, end: 4, text: " Hello." }],
    });

    const secondJoin = await nextRequest(before + 6);
    expect(secondJoin.request.payload).toEqual({
      kind: "join",
      windows: [
        { tokens: [2], stride: [30, 0, 5] },
        { tokens: [3], stride: [30, 5, 5] },
        { tokens: [4], stride: [30, 5, 0] },
      ],
    });
    theWorker().reply({
      id: secondJoin.request.id,
      type: "result",
      result: [
        { start: 22, end: 24, text: " One." },
        { start: 30, end: 32, text: " Two." },
        { start: 50, end: 52, text: " Three." },
      ],
    });

    expect(await transcribing).toEqual([
      { start: 102, end: 104, text: "Hello." },
      { start: 162, end: 164, text: "One." },
      { start: 170, end: 172, text: "Two." },
      { start: 190, end: 192, text: "Three." },
    ]);
    expect(receivedCount()).toBe(before + 6);
  });

  it("sends nothing at all for silent audio", async () => {
    const onProgress = vi.fn();
    const before = receivedCount();

    expect(await transcribeInWindows(sound([40, 0.0001]), RATE, 0, onProgress)).toEqual([]);
    expect(receivedCount()).toBe(before);
    expect(onProgress).toHaveBeenLastCalledWith({ stage: "transcribe", done: 2, total: 2 });
  });

  it("hears the audible pieces of a wordless window's own span again as plain text", async () => {
    const samples = sound([10, 0], [5, 0.1], [15, 0], [15, 0.1]);
    const onProgress = vi.fn();
    const before = receivedCount();
    const transcribing = transcribeInWindows(samples, RATE, 100, onProgress);

    for (const tokens of [[1], [2]]) {
      const window = await nextRequest(receivedCount() + 1);
      theWorker().reply({ id: window.request.id, type: "result", result: tokens });
    }
    const join = await nextRequest(before + 3);
    theWorker().reply({
      id: join.request.id,
      type: "result",
      result: [
        { start: 3, end: 4, text: " [BLANK_AUDIO]" },
        { start: 30, end: 32, text: " Bye." },
      ],
    });

    const clip = await nextRequest(before + 4);
    const clipSamples = samplesOf(clip.request.payload, "clip");
    expect(clipSamples).toEqual(sound([5, 0.1]));
    expect(clip.transfer).toEqual([clipSamples.buffer]);
    theWorker().reply({
      id: clip.request.id,
      type: "result",
      result: [{ start: 0, end: null, text: " Hi. (noise)" }],
    });

    expect(await transcribing).toEqual([
      { start: 110, end: 115, text: "Hi." },
      { start: 130, end: 132, text: "Bye." },
    ]);
    expect(receivedCount()).toBe(before + 4);
    expect(progressOf(onProgress)).toEqual([
      { stage: "transcribe", done: 1, total: 2 },
      { stage: "transcribe", done: 2, total: 2 },
      { stage: "transcribe", done: 3, total: 3 },
    ]);
  });

  it("counts a span as heard when a cue from an earlier span runs across it", async () => {
    const before = receivedCount();
    const transcribing = transcribeInWindows(sound([50, 0.1], [15, 0]), RATE, 0);

    for (const tokens of [[1], [2], [3]]) {
      const window = await nextRequest(receivedCount() + 1);
      theWorker().reply({ id: window.request.id, type: "result", result: tokens });
    }
    const join = await nextRequest(before + 4);
    theWorker().reply({
      id: join.request.id,
      type: "result",
      result: [{ start: 10, end: 40, text: " On the way back down." }],
    });

    const clip = await nextRequest(before + 5);
    expect(samplesOf(clip.request.payload, "clip")).toEqual(sound([5, 0.1]));
    theWorker().reply({
      id: clip.request.id,
      type: "result",
      result: [{ start: 0, end: null, text: " Thanks." }],
    });

    expect(await transcribing).toEqual([
      { start: 10, end: 40, text: "On the way back down." },
      { start: 45, end: 50, text: "Thanks." },
    ]);
    expect(receivedCount()).toBe(before + 5);
  });

  it("stops before the next request once aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("stopped");
    const before = receivedCount();
    const transcribing = transcribeInWindows(
      sound([100, 0.1]),
      RATE,
      0,
      undefined,
      controller.signal,
    );

    const first = await nextRequest(before + 1);
    controller.abort(reason);
    theWorker().reply({ id: first.request.id, type: "result", result: [] });

    await expect(transcribing).rejects.toBe(reason);
    expect(receivedCount()).toBe(before + 1);
  });

  it("stops at once when already aborted, even with only silent windows", async () => {
    const controller = new AbortController();
    const reason = new Error("stopped");
    controller.abort(reason);

    await expect(
      transcribeInWindows(sound([10, 0]), RATE, 0, undefined, controller.signal),
    ).rejects.toBe(reason);
  });
});
