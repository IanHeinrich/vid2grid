import { describe, expect, it } from "vitest";
import {
  audioJobMeter,
  jobFraction,
  jobProgress,
  readingLine,
  SOUNDS_SHARE,
  SPEECH_SHARE,
  type AudioJobProgress,
} from "../src/audio/audioProgress";

describe("jobFraction", () => {
  it("weighs each stage of a piece by its share", () => {
    expect(SOUNDS_SHARE + SPEECH_SHARE).toBe(1);
    expect(jobFraction([300], 0, { sounds: 1, speech: 0 })).toBe(SOUNDS_SHARE);
    expect(jobFraction([300], 0, { sounds: 0, speech: 1 })).toBe(SPEECH_SHARE);
    expect(jobFraction([300], 0, { sounds: 0.5, speech: 0.5 })).toBe(0.5);
  });

  it("places a piece within the whole job by its length", () => {
    expect(jobFraction([300, 300, 300, 300], 1, { sounds: 0, speech: 0 })).toBe(0.25);
    expect(jobFraction([300, 20], 1, { sounds: 0, speech: 0 })).toBe(0.9375);
    expect(jobFraction([300, 20], 1, { sounds: 1, speech: 1 })).toBe(1);
  });

  it("gives the whole piece to the one stage that runs", () => {
    const speechOnly = { sounds: false, speech: true };
    expect(jobFraction([300], 0, { sounds: 0, speech: 0.5 }, speechOnly)).toBe(0.5);
    expect(jobFraction([300], 0, { sounds: 0, speech: 1 }, speechOnly)).toBe(1);
  });
});

function track(pieceSeconds: number[]) {
  const reports: AudioJobProgress[] = [];
  return { reports, report: jobProgress(pieceSeconds, (progress) => reports.push(progress)) };
}

describe("jobProgress", () => {
  it("keeps each stage's latest report while both run, and names what is running", () => {
    const { reports, report } = track([300]);
    report(0, { stage: "sounds", done: 1, total: 2 });
    report(0, { stage: "speech", done: 1, total: 4 });
    report(0, { stage: "sounds", done: 2, total: 2 });
    report(0, { stage: "speech", done: 3, total: 4 });
    expect(reports).toEqual([
      { activity: "sounds", fraction: 0.125 },
      { activity: "both", fraction: 0.3125 },
      { activity: "speech", fraction: 0.4375 },
      { activity: "speech", fraction: 0.8125 },
    ]);
  });

  it("never goes backwards", () => {
    const { reports, report } = track([300, 300]);
    report(0, { stage: "speech", done: 4, total: 4 });
    report(0, { stage: "speech", done: 1, total: 4 });
    report(1, { stage: "sounds", done: 0, total: 4 });
    expect(reports.map((progress) => progress.fraction)).toEqual([0.375, 0.375, 0.5]);
  });

  it("counts a model download as no progress, and words it until it finishes", () => {
    const { reports, report } = track([300]);
    report(0, { stage: "sounds", done: 2, total: 2 });
    report(0, { stage: "speech-model", done: 37, total: 100 });
    report(0, { stage: "sounds", done: 2, total: 2 });
    report(0, { stage: "speech-model", done: 100, total: 100 });
    expect(reports).toEqual([
      { activity: "sounds", fraction: 0.25 },
      { activity: "speech-model", fraction: 0.25, downloaded: 0.37 },
      { activity: "speech-model", fraction: 0.25, downloaded: 0.37 },
      { activity: "speech", fraction: 0.25 },
    ]);
  });
});

describe("audioJobMeter", () => {
  it("words the stage and the whole job's percent, then the time left", () => {
    const meter = audioJobMeter();
    expect(meter.read({ activity: "speech", fraction: 0.43 }, 0)).toEqual({
      text: "Transcribing speech · 43%",
      left: undefined,
      fraction: 0.43,
    });
    const later = meter.read({ activity: "both", fraction: 0.5 }, 14_000);
    expect(readingLine(later)).toBe("Analysing audio · 50% · about 2 min left");
  });

  it("words a download with its own percent", () => {
    const meter = audioJobMeter();
    const download = { activity: "speech-model", fraction: 0, downloaded: 0.37 } as const;
    expect(readingLine(meter.read(download, 0))).toBe(
      "Downloading the speech model, first time only… 37%",
    );
    const unsized = meter.read({ activity: "sound-model", fraction: 0 }, 60_000);
    expect(unsized.text).toBe("Downloading the sound model, first time only…");
  });

  it("measures the rate afresh after a download, leaving out what ran meanwhile", () => {
    const meter = audioJobMeter();
    meter.read({ activity: "sounds", fraction: 0.1 }, 0);
    expect(meter.read({ activity: "sounds", fraction: 0.3 }, 20_000).left).toBe(
      "about 1 min left",
    );
    meter.read({ activity: "speech-model", fraction: 0.3 }, 20_000);
    meter.read({ activity: "speech-model", fraction: 0.6 }, 80_000);
    expect(meter.read({ activity: "speech", fraction: 0.6 }, 80_000).left).toBe(
      "about 40 s left",
    );
  });

  it("holds the shown estimate steady", () => {
    const meter = audioJobMeter();
    meter.read({ activity: "speech", fraction: 0 }, 0);
    expect(meter.read({ activity: "speech", fraction: 0.25 }, 60_000).left).toBe(
      "about 3 min left",
    );
    expect(meter.read({ activity: "speech", fraction: 0.2265 }, 60_000).left).toBe(
      "about 3 min left",
    );
  });
});
