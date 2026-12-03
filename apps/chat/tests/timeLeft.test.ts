import { describe, expect, it } from "vitest";
import { estimateSecondsLeft, timeLeftMeter, timeLeftText } from "../src/timeLeft";

describe("estimateSecondsLeft", () => {
  it("waits for 10 seconds worked and 5% gained", () => {
    expect(estimateSecondsLeft(9, 0.5, 0.5)).toBeUndefined();
    expect(estimateSecondsLeft(60, 0.04, 0.04)).toBeUndefined();
    expect(estimateSecondsLeft(10, 0.05, 0.05)).toBeCloseTo(190);
  });

  it("projects the rate of what was gained onto what is left", () => {
    expect(estimateSecondsLeft(60, 0.25, 0.5)).toBe(120);
    expect(estimateSecondsLeft(30, 1, 1)).toBe(0);
  });
});

describe("timeLeftText", () => {
  it("rounds coarsely", () => {
    expect(timeLeftText(5)).toBe("a few seconds left");
    expect(timeLeftText(38)).toBe("about 40 s left");
    expect(timeLeftText(70)).toBe("about 1 min left");
    expect(timeLeftText(170)).toBe("about 3 min left");
    expect(timeLeftText(1_000)).toBe("about 15 min left");
  });
});

describe("timeLeftMeter", () => {
  it("starts timing at its first read, so time queued before it never counts", () => {
    const meter = timeLeftMeter();
    expect(meter.read(0.1, 100_000)).toBeUndefined();
    expect(meter.read(0.2, 110_000)).toBe("about 1 min left");
  });

  it("shows nothing until the estimate is worth showing", () => {
    const meter = timeLeftMeter();
    meter.read(0, 0);
    expect(meter.read(0.5, 5_000)).toBeUndefined();
    expect(meter.read(0.04, 20_000)).toBeUndefined();
    expect(meter.read(0.1, 20_000)).toBe("about 3 min left");
  });

  it("holds steady while the raw estimate wobbles within a rounding step", () => {
    const meter = timeLeftMeter();
    meter.read(0, 0);
    expect(meter.read(0.25, 60_000)).toBe("about 3 min left");
    // 155, 205 and 130 s stay at 3 min; 116 s moves it to 2 min, where 130 s then stays.
    expect(meter.read(0.279, 60_000)).toBe("about 3 min left");
    expect(meter.read(0.2265, 60_000)).toBe("about 3 min left");
    expect(meter.read(0.3158, 60_000)).toBe("about 3 min left");
    expect(meter.read(0.34, 60_000)).toBe("about 2 min left");
    expect(meter.read(0.315, 60_000)).toBe("about 2 min left");
  });

  it("follows a real change of a whole step or more", () => {
    const meter = timeLeftMeter();
    meter.read(0, 0);
    expect(meter.read(0.25, 60_000)).toBe("about 3 min left");
    expect(meter.read(0.25, 100_000)).toBe("about 5 min left");
  });

  it("leaves out both the time and the progress made while paused", () => {
    const meter = timeLeftMeter();
    meter.read(0, 0);
    expect(meter.read(0.2, 10_000)).toBe("about 40 s left");
    meter.pause(10_000);
    expect(meter.read(0.4, 70_000)).toBe("about 30 s left");
  });
});
