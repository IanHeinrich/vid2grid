import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as WebGpu from "../src/shared/webGpu";

let webGpu: typeof WebGpu;

beforeEach(async () => {
  vi.resetModules();
  webGpu = await import("../src/shared/webGpu");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function withGpu(requestAdapter: () => Promise<unknown>): typeof requestAdapter {
  const spy = vi.fn(requestAdapter);
  vi.stubGlobal("navigator", { gpu: { requestAdapter: spy } });
  return spy;
}

function deviceLoader() {
  return vi.fn((onWebGpu: boolean) => Promise.resolve(onWebGpu ? "webgpu" : "wasm"));
}

function deviceRun(model: string): Promise<string> {
  return Promise.resolve(model);
}

describe("modelPreferringWebGpu loading", () => {
  it("loads on WebGPU when the browser hands out an adapter", async () => {
    withGpu(() => Promise.resolve({}));
    const load = deviceLoader();

    expect(await webGpu.modelPreferringWebGpu(load).run(deviceRun)).toBe("webgpu");
    expect(load.mock.calls).toEqual([[true]]);
  });

  it("loads on WASM when WebGPU is there but no adapter is", async () => {
    withGpu(() => Promise.resolve(null));

    expect(await webGpu.modelPreferringWebGpu(deviceLoader()).run(deviceRun)).toBe("wasm");
  });

  it("loads on WASM when asking for an adapter fails", async () => {
    withGpu(() => Promise.reject(new Error("blocked")));

    expect(await webGpu.modelPreferringWebGpu(deviceLoader()).run(deviceRun)).toBe("wasm");
  });

  it("loads on WASM without WebGPU", async () => {
    vi.stubGlobal("navigator", {});

    expect(await webGpu.modelPreferringWebGpu(deviceLoader()).run(deviceRun)).toBe("wasm");
  });

  it("loads once, and asks for an adapter once for every model in the worker", async () => {
    const requestAdapter = withGpu(() => Promise.resolve({}));
    const load = deviceLoader();
    const model = webGpu.modelPreferringWebGpu(load);

    await Promise.all([model.load(), model.run(deviceRun)]);
    await model.run(deviceRun);
    await webGpu.modelPreferringWebGpu(deviceLoader()).load();

    expect(load).toHaveBeenCalledOnce();
    expect(requestAdapter).toHaveBeenCalledOnce();
  });

  it("falls back to WASM when loading on WebGPU fails", async () => {
    withGpu(() => Promise.resolve({}));
    const load = vi.fn((onWebGpu: boolean) =>
      onWebGpu ? Promise.reject(new Error("no session")) : Promise.resolve("wasm"),
    );

    expect(await webGpu.modelPreferringWebGpu(load).run(deviceRun)).toBe("wasm");
    expect(load.mock.calls).toEqual([[true], [false]]);
  });
});

describe("modelPreferringWebGpu running", () => {
  it("retries a run that fails on WebGPU once on WASM, and stays there", async () => {
    withGpu(() => Promise.resolve({}));
    const load = deviceLoader();
    const model = webGpu.modelPreferringWebGpu(load);
    const use = vi.fn((device: string) =>
      device === "webgpu" ? Promise.reject(new Error("device lost")) : Promise.resolve(device),
    );

    expect(await model.run(use)).toBe("wasm");
    expect(await model.run(use)).toBe("wasm");

    expect(use.mock.calls).toEqual([["webgpu"], ["wasm"], ["wasm"]]);
    expect(load.mock.calls).toEqual([[true], [false]]);
  });

  it("passes a failed run on WASM through without retrying", async () => {
    vi.stubGlobal("navigator", {});
    const failure = new Error("out of memory");
    const use = vi.fn(() => Promise.reject(failure));

    await expect(webGpu.modelPreferringWebGpu(deviceLoader()).run(use)).rejects.toBe(failure);
    expect(use).toHaveBeenCalledOnce();
  });
});
