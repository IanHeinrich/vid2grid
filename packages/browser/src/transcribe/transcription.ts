import {
  cuesFromSegments,
  type AbortSignalLike,
  type PortProgress,
  type PortProgressCallback,
  type TranscriptCue,
  type TranscriptSegment,
} from "@vid2grid/core";
import { DECODED_SAMPLE_RATE, type SpeechAudio } from "../capture/audioExtraction";
import { abortError, requestFromWorker, type WorkerRequestOptions } from "../shared/workerRequest";
import { speechPieces, spokenText, type SpeechPiece } from "./speechPieces";
import { speechWindows, type SpeechWindow } from "./speechWindows";
import type { TranscribeRequest, WindowTokens } from "./transcriptionWorker";

type RequestOptions = WorkerRequestOptions<PortProgress>;

let sharedWorker: Worker | null = null;

function getWorker(): Worker {
  if (!sharedWorker) {
    sharedWorker = new Worker(new URL("./transcriptionWorker.ts", import.meta.url), {
      type: "module",
    });
  }
  return sharedWorker;
}

function requestTranscription<TResult>(
  request: TranscribeRequest,
  options: RequestOptions,
): Promise<TResult> {
  const transfer = request.kind === "join" ? [] : [request.samples.buffer];
  return requestFromWorker(getWorker(), request, transfer, options);
}

// The worker times only its model download; the work itself is counted here.
function modelProgressOnly(onProgress: PortProgressCallback | undefined): PortProgressCallback {
  return (progress) => {
    if (progress.stage === "model") onProgress?.(progress);
  };
}

function transcribeSteps(onProgress: PortProgressCallback | undefined, total: number) {
  let done = 0;
  return {
    add: (more: number): void => {
      total += more;
    },
    step: (): void => {
      done += 1;
      onProgress?.({ stage: "transcribe", done, total });
    },
  };
}

interface WindowRun {
  startSeconds: number;
  heard: WindowTokens[];
}

// The join's first and last windows keep their outer edge, as for audio of its own.
function standAlone(heard: readonly WindowTokens[]): WindowTokens[] {
  return heard.map(({ tokens, stride: [length, left, right] }, index) => ({
    tokens,
    stride: [length, index === 0 ? 0 : left, index === heard.length - 1 ? 0 : right],
  }));
}

// The join carries an unfinished chunk from one window into the next, and a window left out
// cannot close it, so each run of windows sent together is joined as audio of its own.
async function joinedWindows(
  audio: SpeechAudio,
  sampleRate: number,
  windows: readonly SpeechWindow[],
  isAudible: (window: SpeechWindow) => boolean,
  options: RequestOptions,
  onWindowDone: () => void,
): Promise<TranscriptSegment[]> {
  const { signal } = options;
  const runs: WindowRun[] = [];
  let run: WindowRun | undefined;
  for (const window of windows) {
    if (signal?.aborted) throw abortError(signal);
    if (isAudible(window)) {
      const samples = await audio.read(window.startIndex, window.endIndex, signal);
      const tokens = await requestTranscription<number[]>({ kind: "window", samples }, options);
      if (!run) {
        run = { startSeconds: window.startIndex / sampleRate, heard: [] };
        runs.push(run);
      }
      run.heard.push({ tokens, stride: window.strideSeconds });
    } else {
      run = undefined;
    }
    onWindowDone();
  }
  const segments: TranscriptSegment[] = [];
  for (const { startSeconds, heard } of runs) {
    const joined = await requestTranscription<TranscriptSegment[]>(
      { kind: "join", windows: standAlone(heard) },
      options,
    );
    for (const { start, end, text } of joined) {
      segments.push({
        start: start + startSeconds,
        end: end === null ? null : end + startSeconds,
        text,
      });
    }
  }
  return segments;
}

// Whisper's timestamp mode often returns nothing for brief speech on its own, so each piece is
// decoded as plain text and stamped with the piece's own start and end.
async function transcribePieces(
  samples: Float32Array,
  pieces: readonly SpeechPiece[],
  offsetSeconds: number,
  options: RequestOptions,
  onPieceDone: () => void,
): Promise<TranscriptCue[]> {
  const { signal } = options;
  const cues: TranscriptCue[] = [];
  for (const piece of pieces) {
    if (signal?.aborted) throw abortError(signal);
    const clip = samples.slice(piece.startIndex, piece.endIndex);
    const segments = await requestTranscription<TranscriptSegment[]>(
      { kind: "clip", samples: clip },
      options,
    );
    const text = spokenText(segments);
    if (text !== "") {
      cues.push({
        start: piece.startSeconds + offsetSeconds,
        end: piece.endSeconds + offsetSeconds,
        text,
      });
    }
    onPieceDone();
  }
  return cues;
}

/** Timed cues for the whole of `audio`, holding one window of it at a time. `offsetSeconds` puts
 * the cues back on the absolute video timeline. */
export async function transcribeTimed(
  audio: SpeechAudio,
  offsetSeconds: number,
  onProgress?: PortProgressCallback,
  signal?: AbortSignalLike,
): Promise<TranscriptCue[]> {
  const windows = [...speechWindows(audio.sampleCount, DECODED_SAMPLE_RATE)];
  if (windows.length === 0) return [];
  const options = { onProgress: modelProgressOnly(onProgress), signal };
  const steps = transcribeSteps(onProgress, windows.length);
  const segments = await joinedWindows(
    audio,
    DECODED_SAMPLE_RATE,
    windows,
    () => true,
    options,
    steps.step,
  );
  return cuesFromSegments(segments, offsetSeconds);
}

// The part of a window the join keeps: each overlap with a neighbour is split down the middle.
// The last window keeps anything Whisper stamps past the end of the audio.
function ownSpan(
  { startIndex, endIndex, strideSeconds: [, left, right] }: SpeechWindow,
  sampleRate: number,
): { startSeconds: number; endSeconds: number } {
  return {
    startSeconds: startIndex / sampleRate + left,
    endSeconds: right === 0 ? Number.POSITIVE_INFINITY : endIndex / sampleRate - right,
  };
}

// Silent windows are not sent at all, and an audible window whose own span comes back without
// words is heard again in pieces.
export async function transcribeInWindows(
  samples: Float32Array,
  sampleRate: number,
  offsetSeconds: number,
  onProgress?: PortProgressCallback,
  signal?: AbortSignalLike,
): Promise<TranscriptCue[]> {
  const options = { onProgress: modelProgressOnly(onProgress), signal };
  const windows = [...speechWindows(samples.length, sampleRate)];
  const pieces = speechPieces(samples, sampleRate);
  const isAudible = ({ startIndex, endIndex }: SpeechWindow): boolean =>
    pieces.some(
      (piece) => piece.audible && piece.startIndex < endIndex && piece.endIndex > startIndex,
    );
  const audio: SpeechAudio = {
    sampleCount: samples.length,
    read: (startIndex, endIndex) => Promise.resolve(samples.slice(startIndex, endIndex)),
  };
  const steps = transcribeSteps(onProgress, windows.length);

  const segments = await joinedWindows(audio, sampleRate, windows, isAudible, options, steps.step);
  const spoken = segments
    .map((segment) => ({ ...segment, text: spokenText([segment]) }))
    .filter((segment) => segment.text !== "");
  const within = (seconds: number, span: ReturnType<typeof ownSpan>): boolean =>
    seconds >= span.startSeconds && seconds < span.endSeconds;
  // A cue the join ran across a pause covers the spans it overlaps, even those it starts before.
  const covers = ({ start, end }: TranscriptSegment, span: ReturnType<typeof ownSpan>): boolean =>
    within(start, span) || (start < span.startSeconds && (end ?? start) > span.startSeconds);
  const wordless = windows
    .filter(isAudible)
    .map((window) => ownSpan(window, sampleRate))
    .filter((span) => !spoken.some((segment) => covers(segment, span)));
  const unheard = pieces.filter(
    (piece) => piece.audible && wordless.some((span) => within(piece.startSeconds, span)),
  );
  steps.add(unheard.length);

  const pieceCues = await transcribePieces(samples, unheard, offsetSeconds, options, steps.step);
  return [...cuesFromSegments(spoken, offsetSeconds), ...pieceCues].sort(
    (a, b) => a.start - b.start,
  );
}
