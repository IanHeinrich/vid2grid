// The DOM lib has no WebGPU types; this is the one call the check needs.
interface GpuNavigator {
  gpu?: { requestAdapter(): Promise<unknown> };
}

let usablePromise: Promise<boolean> | null = null;

// navigator.gpu exists even where the GPU is blocklisted; only an adapter says WebGPU will run.
async function adapterAvailable(): Promise<boolean> {
  const { gpu } = navigator as Navigator & GpuNavigator;
  if (!gpu) return false;
  try {
    return (await gpu.requestAdapter()) !== null;
  } catch {
    return false;
  }
}

function isWebGpuUsable(): Promise<boolean> {
  if (!usablePromise) usablePromise = adapterAvailable();
  return usablePromise;
}

interface LoadedModel<T> {
  model: T;
  onWebGpu: boolean;
}

export interface ModelPreferringWebGpu<T> {
  load(): Promise<void>;
  run<R>(use: (model: T) => Promise<R>): Promise<R>;
}

// WebGPU can fail after loading too (a lost device, a batch too big for its memory), so a failed
// run on WebGPU moves to WASM for good and is tried once more there.
export function modelPreferringWebGpu<T>(
  loadModel: (onWebGpu: boolean) => Promise<T>,
): ModelPreferringWebGpu<T> {
  let loaded: Promise<LoadedModel<T>> | null = null;

  const loadOnWasm = async (): Promise<LoadedModel<T>> => ({
    model: await loadModel(false),
    onWebGpu: false,
  });

  const loadFirst = async (): Promise<LoadedModel<T>> => {
    if (!(await isWebGpuUsable())) return loadOnWasm();
    try {
      return { model: await loadModel(true), onWebGpu: true };
    } catch {
      return loadOnWasm();
    }
  };

  const current = (): Promise<LoadedModel<T>> => {
    if (!loaded) loaded = loadFirst();
    return loaded;
  };

  return {
    async load() {
      await current();
    },
    async run(use) {
      const inUse = current();
      const { model, onWebGpu } = await inUse;
      if (!onWebGpu) return use(model);
      try {
        return await use(model);
      } catch {
        if (loaded === inUse) loaded = loadOnWasm();
        return use((await current()).model);
      }
    },
  };
}
