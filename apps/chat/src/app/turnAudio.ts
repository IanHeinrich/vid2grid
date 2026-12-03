import {
  audioJobMeter,
  readingLine,
  type AudioActivity,
  type AudioReading,
} from "../audio/audioProgress";
import { audioCoverage, loadAudio, settingsLabels } from "../audio/videoAudio";
import type { HeardSpeech } from "../chat/transcript";
import type { GlobalSettings } from "../settings";
import { formatSpan } from "../time";
import type { AudioCoverage, AudioSpan, ChatStore } from "../types";
import type { StatusLine } from "../ui/shared/status";
import type { ListenContext } from "../video/tools";

export interface AudioStatus {
  listening: NonNullable<ListenContext["progressFor"]>;
  ended: (callId: string) => void;
  // The turn is over: the status line clears and every reporter goes quiet.
  clear: () => void;
}

interface TurnAudioBase {
  progress: AudioStatus;
  // What has been heard of the chat's video, loaded or not; absent when audio is off.
  speech?: HeardSpeech;
}

export type TurnAudio =
  | (TurnAudioBase & { on: false })
  | (TurnAudioBase & { on: true; coverage: AudioCoverage; listen: ListenContext | undefined });

export interface TurnAudioInput {
  // Audio was turned on for the message.
  on: boolean;
  // The loaded video's, or undefined when none is loaded to listen to.
  fileKey: string | undefined;
  // The chat's video, whose stored speech is sent even while its file is not loaded.
  chatVideoKey?: string | undefined;
  store: ChatStore;
  settings: Pick<GlobalSettings, "soundLabels" | "backgroundSoundLabels">;
  status: StatusLine;
  signal: AbortSignal;
  // Each listen call's progress, with the words the status line shows.
  onProgress?: (callId: string, reading: AudioReading) => void;
  now?: () => number;
}

const STATUS_EVERY_MS = 10_000;

interface ShownStatus {
  callId: string;
  activity: AudioActivity;
  at: number;
}

// The status line is read out, so it changes only with what is running or every 10 s, while the
// call's own row follows every report. A call that has ended, or a stopped turn, stays quiet.
function audioStatus(input: TurnAudioInput): AudioStatus {
  const now = input.now ?? Date.now;
  const ended = new Set<string>();
  let closed = false;
  let shown: ShownStatus | undefined;
  const quiet = (callId: string) => closed || input.signal.aborted || ended.has(callId);
  const clearStatus = () => {
    if (shown) input.status.clear();
    shown = undefined;
  };
  return {
    listening: (callId: string, range: AudioSpan) => {
      const meter = audioJobMeter();
      const label = `Listening to ${formatSpan(range.startSeconds, range.endSeconds)}`;
      return (progress) => {
        if (quiet(callId)) return;
        const at = now();
        const measured = meter.read(progress, at);
        const reading = { ...measured, text: `${label} · ${measured.text}` };
        input.onProgress?.(callId, reading);
        const same = shown?.callId === callId && shown.activity === progress.activity;
        if (same && shown && at - shown.at < STATUS_EVERY_MS) return;
        shown = { callId, activity: progress.activity, at };
        input.status.show(readingLine(reading));
      };
    },
    ended: (callId) => {
      ended.add(callId);
      if (shown?.callId === callId) clearStatus();
    },
    clear: () => {
      closed = true;
      clearStatus();
    },
  };
}

export async function turnAudio(input: TurnAudioInput): Promise<TurnAudio> {
  const progress = audioStatus(input);
  const fileKey = input.fileKey ?? input.chatVideoKey;
  if (!input.on || fileKey === undefined) return { on: false, progress };
  const labels = settingsLabels(input.settings);
  // Audio that cannot be read only reads as not analysed yet, so the turn goes ahead without it.
  const record = await loadAudio(input.store, fileKey).catch(() => undefined);
  const base: TurnAudioBase = { progress, ...(record ? { speech: record } : {}) };
  if (input.fileKey === undefined) return { on: false, ...base };
  const coverage = audioCoverage(record, labels);
  const listen: ListenContext | undefined = coverage.canListen
    ? { store: input.store, labels, signal: input.signal, progressFor: progress.listening }
    : undefined;
  return { on: true, coverage, listen, ...base };
}
