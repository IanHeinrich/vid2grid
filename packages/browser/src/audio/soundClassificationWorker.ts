// One reused worker like transcriptionWorker.ts: the models load once, and each wording's
// text embedding is computed once and reused for every window scored against it.
import {
  AutoProcessor,
  AutoTokenizer,
  ClapAudioModelWithProjection,
  ClapTextModelWithProjection,
  cat,
  type PreTrainedModel,
  type PreTrainedTokenizer,
  type Processor,
  type Tensor,
} from "@huggingface/transformers";
import type { LabelWordings, PortProgress } from "@vid2grid/core";
import { modelDownloadProgress } from "../shared/modelDownloadProgress";
import { serveWorkerRequests } from "../shared/serveWorkerRequests";
import { modelPreferringWebGpu } from "../shared/webGpu";
import { clapPrompt } from "./clapPrompt";
import { meanDirection, similarityLogits, unitVector } from "./similarity";

const MODEL_ID = "Xenova/clap-htsat-unfused";
// Measured: the joint ClapModel's logits_per_audio divided by the projection embeddings' cosine.
const CLAP_LOGIT_SCALE = 18.66;
const PERCENT_TOTAL = 100;

export interface SoundScoreRequest {
  labels: readonly LabelWordings[];
  windows: Float32Array[];
}

interface ClapModels {
  tokenizer: PreTrainedTokenizer;
  textModel: PreTrainedModel;
  processor: Processor;
}

const reportProgress = serveWorkerRequests<SoundScoreRequest, PortProgress, number[][]>(
  scoreWindows,
);

const progress_callback = modelDownloadProgress((percent) =>
  reportProgress({ done: percent, total: PERCENT_TOTAL }),
);
let modelsPromise: Promise<ClapModels> | null = null;
const wordingEmbeddings = new Map<string, Float32Array>();

// Only the audio model runs per window; the fp32 text model is 500 MB and runs once per wording,
// so it stays on WASM.
const audioModel = modelPreferringWebGpu((onWebGpu) =>
  ClapAudioModelWithProjection.from_pretrained(MODEL_ID, {
    progress_callback,
    ...(onWebGpu ? { device: "webgpu", dtype: "fp32" } : {}),
  }),
);

function getModels(): Promise<ClapModels> {
  if (!modelsPromise) {
    modelsPromise = Promise.all([
      AutoTokenizer.from_pretrained(MODEL_ID, { progress_callback }),
      ClapTextModelWithProjection.from_pretrained(MODEL_ID, { progress_callback }),
      AutoProcessor.from_pretrained(MODEL_ID, { progress_callback }),
      audioModel.load(),
    ]).then(([tokenizer, textModel, processor]) => ({ tokenizer, textModel, processor }));
  }
  return modelsPromise;
}

function tensorRows(tensor: Tensor): Float32Array[] {
  const [rows = 0, width = 0] = tensor.dims;
  const data = Float32Array.from(tensor.data as ArrayLike<number>);
  return Array.from({ length: rows }, (_, row) => data.subarray(row * width, (row + 1) * width));
}

async function embedWordings(models: ClapModels, wordings: readonly string[]): Promise<void> {
  const missing = [...new Set(wordings)].filter((wording) => !wordingEmbeddings.has(wording));
  if (missing.length === 0) return;
  const textInputs: unknown = models.tokenizer(missing.map(clapPrompt), {
    padding: true,
    truncation: true,
  });
  const { text_embeds } = (await models.textModel(textInputs)) as { text_embeds: Tensor };
  tensorRows(text_embeds).forEach((embedding, index) => {
    const wording = missing[index];
    if (wording !== undefined) wordingEmbeddings.set(wording, unitVector(embedding));
  });
}

async function labelEmbeddings(
  models: ClapModels,
  labels: readonly LabelWordings[],
): Promise<Float32Array[]> {
  await embedWordings(models, labels.flat());
  return labels.map((wordings) =>
    meanDirection(
      wordings
        .map((wording) => wordingEmbeddings.get(wording))
        .filter((embedding) => embedding !== undefined),
    ),
  );
}

// The processor takes one clip at a time; each comes back as a batch of one, [1, 1, frames, mels].
async function audioEmbeddings(
  models: ClapModels,
  windows: Float32Array[],
): Promise<Float32Array[]> {
  if (windows.length === 0) return [];
  const features: Tensor[] = [];
  for (const window of windows) {
    const { input_features } = (await models.processor(window)) as { input_features: Tensor };
    features.push(input_features);
  }
  const batch = { input_features: cat(features, 0) };
  const { audio_embeds } = await audioModel.run(
    async (model) => (await model(batch)) as { audio_embeds: Tensor },
  );
  const embeddings = tensorRows(audio_embeds);
  if (embeddings.length !== windows.length) {
    throw new Error("CLAP returned a different number of audio embeddings than windows");
  }
  return embeddings;
}

async function scoreWindows({ labels, windows }: SoundScoreRequest): Promise<number[][]> {
  const models = await getModels();
  const labelVectors = await labelEmbeddings(models, labels);
  const embeddings = await audioEmbeddings(models, windows);
  return embeddings.map((embedding) => similarityLogits(embedding, labelVectors, CLAP_LOGIT_SCALE));
}
