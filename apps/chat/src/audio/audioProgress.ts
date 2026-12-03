import type { AudioAnalysisProgress, AudioAnalysisStage } from "@vid2grid/core";
import { clamp } from "../spans";
import { timeLeftMeter } from "../timeLeft";

// How a piece's time splits between its stages, measured on a 300 s piece: sounds 8 s, speech 26 s.
export const SOUNDS_SHARE = 0.25;
export const SPEECH_SHARE = 0.75;

export type AudioActivity = "sounds" | "speech" | "both" | "sound-model" | "speech-model";

export interface AudioJobProgress {
  activity: AudioActivity;
  // Of the whole job, from 0 to 1. A model download adds nothing to it.
  fraction: number;
  // Of the model being downloaded, while activity names one and its size is known.
  downloaded?: number;
}

export interface PieceStages {
  sounds: boolean;
  speech: boolean;
}

// How far each stage of the current piece has got, from 0 to 1.
export interface PieceDone {
  sounds: number;
  speech: number;
}

const BOTH_STAGES: PieceStages = { sounds: true, speech: true };

const ACTIVITY_TEXT: Record<AudioActivity, string> = {
  "sound-model": "Downloading the sound model, first time only",
  sounds: "Listening for sounds",
  both: "Analysing audio",
  "speech-model": "Downloading the speech model, first time only",
  speech: "Transcribing speech",
};

function stageDone({ done, total }: AudioAnalysisProgress): number {
  return total > 0 ? clamp(done / total, 0, 1) : 0;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

// Pieces count by their length in seconds. A stage that never runs, such as sounds with no
// labels, leaves the whole piece to the other.
export function jobFraction(
  pieceSeconds: readonly number[],
  piece: number,
  done: PieceDone,
  stages: PieceStages = BOTH_STAGES,
): number {
  const sounds = stages.sounds ? SOUNDS_SHARE : 0;
  const speech = stages.speech ? SPEECH_SHARE : 0;
  const whole = sounds + speech;
  const withinPiece = whole > 0 ? (sounds * done.sounds + speech * done.speech) / whole : 0;
  const before = sum(pieceSeconds.slice(0, piece));
  const total = sum(pieceSeconds);
  const reached = before + withinPiece * (pieceSeconds[piece] ?? 0);
  return total > 0 ? clamp(reached / total, 0, 1) : 0;
}

type Stage = keyof PieceDone;

const STAGE_OF_MODEL: Record<AudioAnalysisStage, Stage> = {
  "sound-model": "sounds",
  sounds: "sounds",
  "speech-model": "speech",
  speech: "speech",
};

function runningActivity(started: ReadonlySet<Stage>, done: PieceDone, last: Stage): AudioActivity {
  const running = [...started].filter((stage) => done[stage] < 1);
  if (running.length > 1) return "both";
  return running[0] ?? last;
}

// Sounds and speech report in turn while both run, so each stage's latest report is kept, and
// the job's fraction is held at its highest.
export function jobProgress(
  pieceSeconds: readonly number[],
  report: (progress: AudioJobProgress) => void,
): (piece: number, progress: AudioAnalysisProgress, stages?: PieceStages) => void {
  let reached = 0;
  let current = -1;
  let done: PieceDone = { sounds: 0, speech: 0 };
  let started = new Set<Stage>();
  let download: AudioAnalysisProgress | undefined;
  return (piece, progress, stages) => {
    if (piece !== current) {
      current = piece;
      done = { sounds: 0, speech: 0 };
      started = new Set();
    }
    const { stage } = progress;
    if (stage === "sound-model" || stage === "speech-model") {
      download = progress.total > 0 && progress.done >= progress.total ? undefined : progress;
    } else {
      done[stage] = stageDone(progress);
      started.add(stage);
      if (download && STAGE_OF_MODEL[download.stage] === stage) download = undefined;
    }
    reached = Math.max(reached, jobFraction(pieceSeconds, piece, done, stages));
    if (download) {
      const downloaded = download.total > 0 ? { downloaded: stageDone(download) } : {};
      report({ activity: download.stage, fraction: reached, ...downloaded });
      return;
    }
    const activity = runningActivity(started, done, STAGE_OF_MODEL[stage]);
    report({ activity, fraction: reached });
  };
}

export interface AudioReading {
  text: string;
  // Undefined until there is an estimate worth showing.
  left: string | undefined;
  fraction: number;
}

// Rounded down, so 100% means done; the nudge keeps 0.29 from reading as 28%.
function percent(fraction: number): string {
  return `${Math.floor(fraction * 100 + 1e-9)}%`;
}

export interface AudioJobMeter {
  read(progress: AudioJobProgress, now: number): AudioReading;
  // Leaves the time until the next read out of the estimate, as between one piece and the next.
  pause(now: number): void;
}

// A download's time, and what the other stage gets done meanwhile, are left out of the rate.
export function audioJobMeter(): AudioJobMeter {
  const meter = timeLeftMeter();
  return {
    pause: (now) => meter.pause(now),
    read: ({ activity, fraction, downloaded }, now) => {
      if (activity === "sound-model" || activity === "speech-model") {
        meter.pause(now);
        const share = downloaded === undefined ? "" : ` ${percent(downloaded)}`;
        return { text: `${ACTIVITY_TEXT[activity]}…${share}`, left: undefined, fraction };
      }
      const left = meter.read(fraction, now);
      return { text: `${ACTIVITY_TEXT[activity]} · ${percent(fraction)}`, left, fraction };
    },
  };
}

export function readingLine({ text, left }: Pick<AudioReading, "text" | "left">): string {
  return left === undefined ? text : `${text} · ${left}`;
}
