import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SoundScoreRequest } from "../src/audio/soundClassificationWorker";

// The models are the library's to test; this asks what the worker gives each of them.
const clap = vi.hoisted(() => ({
  loadTokenizer: vi.fn(),
  loadTextModel: vi.fn(),
  loadProcessor: vi.fn(),
  loadAudioModel: vi.fn(),
  cat: vi.fn((tensors: unknown[], dim: number) => ({ batch: tensors, dim })),
}));
vi.mock("@huggingface/transformers", () => ({
  AutoTokenizer: { from_pretrained: clap.loadTokenizer },
  ClapTextModelWithProjection: { from_pretrained: clap.loadTextModel },
  AutoProcessor: { from_pretrained: clap.loadProcessor },
  ClapAudioModelWithProjection: { from_pretrained: clap.loadAudioModel },
  cat: clap.cat,
}));

type ScoreHandler = (event: { data: { id: number; payload: SoundScoreRequest } }) => void;
interface FakeFeatures {
  window: Float32Array;
}

function fakeTensor(rows: number[][]) {
  return { dims: [rows.length, rows[0]?.length ?? 0], data: Float32Array.from(rows.flat()) };
}

describe("the sound classification worker", () => {
  // Each window's first two samples stand in for its embedding; music points one way, speech
  // the other.
  const processor = vi.fn((window: Float32Array) =>
    Promise.resolve({ input_features: { window } }),
  );
  const audioModel = vi.fn(({ input_features }: { input_features: { batch: FakeFeatures[] } }) =>
    Promise.resolve({
      audio_embeds: fakeTensor(input_features.batch.map(({ window }) => [...window.slice(0, 2)])),
    }),
  );
  const tokenizer = vi.fn((prompts: string[]) => ({ prompts }));
  const textModel = vi.fn(({ prompts }: { prompts: string[] }) =>
    Promise.resolve({
      text_embeds: fakeTensor(
        prompts.map((prompt) => (prompt.includes("music") ? [1, 0] : [0, 1])),
      ),
    }),
  );

  let postMessage: ReturnType<typeof vi.fn>;
  let handler: ScoreHandler;

  beforeEach(async () => {
    vi.clearAllMocks();
    clap.loadTokenizer.mockResolvedValue(tokenizer);
    clap.loadTextModel.mockResolvedValue(textModel);
    clap.loadProcessor.mockResolvedValue(processor);
    clap.loadAudioModel.mockResolvedValue(audioModel);
    const scope = { onmessage: undefined as unknown, postMessage: vi.fn() };
    postMessage = scope.postMessage;
    vi.stubGlobal("self", scope);
    vi.resetModules();
    await import("../src/audio/soundClassificationWorker");
    handler = scope.onmessage as ScoreHandler;
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function withGpuAdapter(adapter: object | null): void {
    vi.stubGlobal("navigator", { gpu: { requestAdapter: () => Promise.resolve(adapter) } });
  }

  async function scoresOf(payload: SoundScoreRequest): Promise<unknown> {
    handler({ data: { id: 1, payload } });
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
    return postMessage.mock.calls[0]?.[0];
  }

  async function repliesTo(...payloads: SoundScoreRequest[]): Promise<unknown[]> {
    for (const [index, payload] of payloads.entries()) {
      handler({ data: { id: index + 1, payload } });
    }
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(payloads.length));
    return postMessage.mock.calls.map(([reply]: unknown[]) => reply);
  }

  function loadOptions(load: ReturnType<typeof vi.fn>): unknown[] {
    return load.mock.calls.map((call: unknown[]) => call[1]);
  }

  const labels = [["music"], ["speech"]];
  const windows = () => [Float32Array.of(1, 0), Float32Array.of(0, 1), Float32Array.of(1, 0)];

  it("embeds a request's windows in one batch and scores them in window order", async () => {
    const sent = windows();

    expect(await scoresOf({ labels, windows: sent })).toEqual({
      id: 1,
      type: "result",
      result: [
        [18.66, 0],
        [0, 18.66],
        [18.66, 0],
      ],
    });
    expect(processor.mock.calls.map(([window]) => window)).toEqual(sent);
    expect(clap.cat).toHaveBeenCalledOnce();
    expect(clap.cat).toHaveBeenCalledWith(
      sent.map((window) => ({ window })),
      0,
    );
    expect(audioModel).toHaveBeenCalledOnce();
  });

  it("loads only the audio model on WebGPU, in fp32, when an adapter is there", async () => {
    withGpuAdapter({});

    await scoresOf({ labels, windows: windows() });

    expect(loadOptions(clap.loadAudioModel)).toEqual([
      expect.objectContaining({ device: "webgpu", dtype: "fp32" }),
    ]);
    for (const load of [clap.loadTokenizer, clap.loadTextModel, clap.loadProcessor]) {
      expect(loadOptions(load)[0]).not.toHaveProperty("device");
    }
  });

  it("loads the audio model with the WASM defaults when there is no adapter", async () => {
    withGpuAdapter(null);

    await scoresOf({ labels, windows: windows() });

    expect(loadOptions(clap.loadAudioModel)).toHaveLength(1);
    expect(loadOptions(clap.loadAudioModel)[0]).not.toHaveProperty("device");
    expect(loadOptions(clap.loadAudioModel)[0]).not.toHaveProperty("dtype");
  });

  it("falls back to WASM when the audio model fails to load on WebGPU", async () => {
    withGpuAdapter({});
    clap.loadAudioModel.mockRejectedValueOnce(new Error("no WebGPU session"));

    expect(await scoresOf({ labels, windows: windows() })).toMatchObject({ type: "result" });
    expect(loadOptions(clap.loadAudioModel)).toHaveLength(2);
    expect(loadOptions(clap.loadAudioModel)[0]).toMatchObject({ device: "webgpu" });
    expect(loadOptions(clap.loadAudioModel)[1]).not.toHaveProperty("device");
  });

  it("retries a batch that fails on WebGPU once on WASM, and stays on WASM", async () => {
    withGpuAdapter({});
    const onWebGpu = vi.fn(() => Promise.reject(new Error("device lost")));
    clap.loadAudioModel.mockResolvedValueOnce(onWebGpu);
    const request = { labels, windows: windows() };

    const scores = [
      [18.66, 0],
      [0, 18.66],
      [18.66, 0],
    ];

    expect(await repliesTo(request, request)).toEqual([
      { id: 1, type: "result", result: scores },
      { id: 2, type: "result", result: scores },
    ]);
    expect(onWebGpu).toHaveBeenCalledOnce();
    expect(audioModel).toHaveBeenCalledTimes(2);
    expect(loadOptions(clap.loadAudioModel)).toHaveLength(2);
    expect(loadOptions(clap.loadAudioModel)[1]).not.toHaveProperty("device");
  });

  it("passes a failure on WASM through unchanged", async () => {
    withGpuAdapter(null);
    const onWasm = vi.fn(() => Promise.reject(new Error("out of memory")));
    clap.loadAudioModel.mockResolvedValueOnce(onWasm);

    expect(await scoresOf({ labels, windows: windows() })).toEqual({
      id: 1,
      type: "error",
      message: "out of memory",
    });
    expect(onWasm).toHaveBeenCalledOnce();
    expect(clap.loadAudioModel).toHaveBeenCalledOnce();
  });
});
