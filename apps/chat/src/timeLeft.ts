const MIN_WORKED_SECONDS = 10;
const MIN_GAINED = 0.05;
const A_FEW_SECONDS = "a few seconds left";

// Undefined until enough time has been worked and enough gained for the rate to mean anything.
export function estimateSecondsLeft(
  workedSeconds: number,
  gained: number,
  fraction: number,
): number | undefined {
  if (workedSeconds < MIN_WORKED_SECONDS || gained < MIN_GAINED) return undefined;
  return (workedSeconds * (1 - Math.min(1, fraction))) / gained;
}

function roundedSeconds(seconds: number): number {
  if (seconds < 15) return 0;
  if (seconds < 55) return Math.round(seconds / 10) * 10;
  if (seconds < 90) return 60;
  if (seconds < 600) return Math.round(seconds / 60) * 60;
  return Math.round(seconds / 300) * 300;
}

function roundingStep(seconds: number): number {
  if (seconds <= 60) return 10;
  return seconds <= 600 ? 60 : 300;
}

export function timeLeftText(seconds: number): string {
  const rounded = roundedSeconds(seconds);
  if (rounded === 0) return A_FEW_SECONDS;
  return rounded < 60 ? `about ${rounded} s left` : `about ${rounded / 60} min left`;
}

export interface TimeLeftMeter {
  read(fraction: number, now: number): string | undefined;
  // Neither the time nor the progress from here to the next read counts toward the rate.
  pause(now: number): void;
}

interface Stretch {
  at: number;
  fraction: number;
}

// Timed from the first read, so time spent queued before the work starts is never counted. The
// shown estimate moves only once the raw one is a whole rounding step away, so it holds steady.
export function timeLeftMeter(): TimeLeftMeter {
  let workedMs = 0;
  let gained = 0;
  let stretch: Stretch | undefined;
  let last = 0;
  let shown: number | undefined;
  return {
    pause: (now) => {
      if (!stretch) return;
      workedMs += now - stretch.at;
      gained += last - stretch.fraction;
      stretch = undefined;
    },
    read: (fraction, now) => {
      stretch ??= { at: now, fraction };
      last = fraction;
      const left = estimateSecondsLeft(
        (workedMs + now - stretch.at) / 1000,
        gained + fraction - stretch.fraction,
        fraction,
      );
      if (left === undefined) return shown === undefined ? undefined : timeLeftText(shown);
      if (shown === undefined || Math.abs(left - shown) >= roundingStep(shown)) {
        shown = roundedSeconds(left);
      }
      return timeLeftText(shown);
    },
  };
}
