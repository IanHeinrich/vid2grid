import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscribeRequest, WindowTokens } from "../src/transcribe/transcriptionWorker";

// The model is the library's to test; this asks what the worker gives each of its parts.
const { pipeline } = vi.hoisted(() => ({ pipeline: vi.fn() }));
vi.mock("@huggingface/transformers", () => ({ pipeline }));

type Handler = (event: { data: { id: number; payload: TranscribeRequest } }) => void;

const features = { features: true };
const processor = Object.assign(
  vi.fn(() => Promise.resolve({ input_features: features })),
  { feature_extractor: { config: { chunk_length: 30 } } },
);
const model = {
  config: { max_source_positions: 1500 },
  generate: vi.fn(() => Promise.resolve({ tolist: () => [[50363n, 7n, 50863n]] })),
};
const decodeAsr = vi.fn(() => [
  " Hello. Bye.",
  {
    chunks: [
      { text: " Hello.", timestamp: [0, 2.5] },
      { text: " Bye.", timestamp: [2.5, null] },
    ],
  },
]);

const whisperParts = { processor, model, tokenizer: { _decode_asr: decodeAsr } };

let postMessage: ReturnType<typeof vi.fn>;
let handler: Handler;

beforeEach(async () => {
  pipeline.mockReset();
  const transcriber = vi.fn(() => Promise.resolve({ text: " Hello." }));
  pipeline.mockResolvedValue(Object.assign(transcriber, whisperParts));
  const scope = { onmessage: undefined as unknown, postMessage: vi.fn() };
  postMessage = scope.postMessage;
  vi.stubGlobal("self", scope);
  vi.resetModules();
  await import("../src/transcribe/transcriptionWorker");
  handler = scope.onmessage as Handler;
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function withGpuAdapter(adapter: object | null): void {
  vi.stubGlobal("navigator", { gpu: { requestAdapter: () => Promise.resolve(adapter) } });
}

function loadOptions(): unknown[] {
  return pipeline.mock.calls.map((call: unknown[]) => call[2]);
}

async function repliesTo(...payloads: TranscribeRequest[]): Promise<unknown[]> {
  for (const [index, payload] of payloads.entries()) handler({ data: { id: index + 1, payload } });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(payloads.length));
  return postMessage.mock.calls.map(([reply]: unknown[]) => reply);
}

async function resultOf(payload: TranscribeRequest): Promise<unknown> {
  handler({ data: { id: 1, payload } });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
  return postMessage.mock.calls[0]?.[0];
}

describe("the transcription worker", () => {
  it("decodes a window to tokens, with Whisper's own timestamps", async () => {
    const samples = new Float32Array(8);

    expect(await resultOf({ kind: "window", samples })).toEqual({
      id: 1,
      type: "result",
      result: [50363, 7, 50863],
    });
    expect(processor).toHaveBeenCalledWith(samples);
    expect(model.generate).toHaveBeenCalledWith({ inputs: features, return_timestamps: true });
  });

  it("joins windows as the library's own long-audio call does", async () => {
    const windows: WindowTokens[] = [{ tokens: [50363, 7, 50863], stride: [30, 0, 5] }];

    expect(await resultOf({ kind: "join", windows })).toEqual({
      id: 1,
      type: "result",
      result: [
        { text: " Hello.", start: 0, end: 2.5 },
        { text: " Bye.", start: 2.5, end: null },
      ],
    });
    expect(decodeAsr).toHaveBeenCalledWith(windows, {
      time_precision: 0.02,
      return_timestamps: true,
      force_full_sequences: false,
    });
  });

  it("hears a clip as one untimed segment", async () => {
    expect(await resultOf({ kind: "clip", samples: new Float32Array(8) })).toMatchObject({
      result: [{ text: " Hello.", start: 0, end: null }],
    });
  });

  it("puts Whisper's fp32 encoder on WebGPU and its q8 decoder on WASM with an adapter", async () => {
    withGpuAdapter({});

    await resultOf({ kind: "clip", samples: new Float32Array(8) });

    expect(loadOptions()).toEqual([
      expect.objectContaining({
        device: { encoder_model: "webgpu", decoder_model_merged: "wasm" },
        dtype: { encoder_model: "fp32", decoder_model_merged: "q8" },
      }),
    ]);
  });

  it("loads Whisper with the WASM defaults when there is no adapter", async () => {
    withGpuAdapter(null);

    await resultOf({ kind: "clip", samples: new Float32Array(8) });

    expect(loadOptions()).toHaveLength(1);
    expect(loadOptions()[0]).not.toHaveProperty("device");
    expect(loadOptions()[0]).not.toHaveProperty("dtype");
  });

  it("falls back to WASM once when WebGPU fails to load, and keeps it", async () => {
    withGpuAdapter({});
    pipeline.mockRejectedValueOnce(new Error("no WebGPU session"));

    await resultOf({ kind: "clip", samples: new Float32Array(8) });
    handler({ data: { id: 2, payload: { kind: "clip", samples: new Float32Array(8) } } });
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));

    expect(postMessage.mock.calls[1]?.[0]).toMatchObject({ id: 2, type: "result" });
    expect(loadOptions()).toHaveLength(2);
    expect(loadOptions()[0]).toMatchObject({ device: { encoder_model: "webgpu" } });
    expect(loadOptions()[1]).not.toHaveProperty("device");
  });

  it("retries a request that fails on WebGPU once on WASM, and stays on WASM", async () => {
    withGpuAdapter({});
    const onWebGpu = vi.fn(() => Promise.reject(new Error("device lost")));
    pipeline.mockResolvedValueOnce(Object.assign(onWebGpu, whisperParts));
    const clip: TranscribeRequest = { kind: "clip", samples: new Float32Array(8) };

    expect(await repliesTo(clip, clip)).toEqual([
      { id: 1, type: "result", result: [{ text: " Hello.", start: 0, end: null }] },
      { id: 2, type: "result", result: [{ text: " Hello.", start: 0, end: null }] },
    ]);
    expect(onWebGpu).toHaveBeenCalledOnce();
    expect(loadOptions()).toHaveLength(2);
    expect(loadOptions()[1]).not.toHaveProperty("device");
  });

  it("passes a failure on WASM through unchanged", async () => {
    withGpuAdapter(null);
    const onWasm = vi.fn(() => Promise.reject(new Error("out of memory")));
    pipeline.mockResolvedValueOnce(Object.assign(onWasm, whisperParts));

    expect(await resultOf({ kind: "clip", samples: new Float32Array(8) })).toEqual({
      id: 1,
      type: "error",
      message: "out of memory",
    });
    expect(onWasm).toHaveBeenCalledOnce();
    expect(pipeline).toHaveBeenCalledOnce();
  });
});
