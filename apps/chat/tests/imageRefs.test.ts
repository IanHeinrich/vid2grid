import { describe, expect, it } from "vitest";
import { imageLabel, imageStub, recallName, uploadNames } from "../src/imageRefs";
import type { ImageRef } from "../src/types";
import { sheet, overviewSheet, upload } from "./support/requestFixtures";

describe("imageLabel and imageStub", () => {
  it("labels and stubs a sheet", () => {
    const ref = sheet("0002");
    expect(imageLabel(ref)).toBe("grid_0002 from look(60, 90): 1:00 to 1:30, 16 frames");
    expect(imageStub(ref)).toBe(
      '[grid_0002 from look(60, 90): 1:00 to 1:30, 16 frames. Not attached, to stay within the image limit; call recall("grid_0002 from look(60, 90)") to see it again.]',
    );
    expect(imageStub(ref, "earlier")).toBe(
      '[grid_0002 from look(60, 90): 1:00 to 1:30, 16 frames. Sent earlier; call recall("grid_0002 from look(60, 90)") to see it again.]',
    );
  });

  it("recalls a sheet by its name and call, and an upload by its file name", () => {
    expect(recallName(sheet("0002"))).toBe("grid_0002 from look(60, 90)");
    expect(recallName(upload("beach"))).toBe("beach.jpg");
  });

  it("labels a single-frame sheet with one time", () => {
    const ref: ImageRef = {
      id: "f",
      pinned: false,
      source: {
        kind: "sheet",
        call: "frames(1:42)",
        name: "grid_0002",
        startSeconds: 102,
        endSeconds: 102,
        frameCount: 1,
      },
    };
    expect(imageStub(ref)).toBe(
      '[grid_0002 from frames(1:42): 1:42, 1 frame. Not attached, to stay within the image limit; call recall("grid_0002 from frames(1:42)") to see it again.]',
    );
  });

  it("points an overview stub at recall", () => {
    expect(imageStub(overviewSheet("grid_0001"), "earlier")).toContain(
      'Sent earlier; call recall("grid_0001 from overview") to see it again.]',
    );
  });

  it("labels and stubs an upload", () => {
    expect(imageLabel(upload("beach"))).toBe("image beach.jpg");
    const stub = '[image beach.jpg, sent earlier; call recall("beach.jpg") to see it again]';
    expect(imageStub(upload("beach"))).toBe(stub);
    expect(imageStub(upload("beach"), "earlier")).toBe(stub);
  });
});

describe("uploadNames", () => {
  const beach = upload("beach");
  const dunes = upload("dunes");
  const zoomed: ImageRef = {
    id: "z",
    pinned: false,
    source: {
      kind: "zoom",
      name: "zoom(beach.jpg, 100, 200, 300, 400)",
      target: { kind: "image", id: "beach", name: "beach.jpg" },
      area: { left: 90, top: 180, right: 310, bottom: 420 },
      width: 640,
      height: 480,
    },
  };
  const known = [sheet("0002"), beach, dunes, beach, zoomed];

  it("keeps file names unless the chat hides them", () => {
    for (const names of [uploadNames(known, undefined), uploadNames(known, "sent")]) {
      expect(imageLabel(beach, names)).toBe("image beach.jpg");
      expect(recallName(beach, names)).toBe("beach.jpg");
      expect(imageLabel(zoomed, names)).toBe(
        "zoom(beach.jpg, 100, 200, 300, 400): part of beach.jpg, 90 to 310 across and 180 to 420 down, in thousandths",
      );
    }
  });

  it("numbers uploads in the order the chat first holds them", () => {
    const names = uploadNames(known, "hidden");
    expect(imageLabel(beach, names)).toBe("image 1");
    expect(recallName(beach, names)).toBe("image 1");
    expect(imageLabel(dunes, names)).toBe("image 2");
    expect(imageStub(dunes, "earlier", names)).toBe(
      '[image 2, sent earlier; call recall("image 2") to see it again]',
    );
    expect(imageStub(beach, "noVision", names)).toBe(
      "[image 1. Not attached: this model cannot see images.]",
    );
  });

  it("names a zoom of an upload by the upload's number", () => {
    const names = uploadNames(known, "hidden");
    expect(recallName(zoomed, names)).toBe("zoom(image 1, 100, 200, 300, 400)");
    expect(imageLabel(zoomed, names)).toBe(
      "zoom(image 1, 100, 200, 300, 400): part of image 1, 90 to 310 across and 180 to 420 down, in thousandths",
    );
  });

  it("leaves sheets alone", () => {
    const names = uploadNames(known, "hidden");
    expect(imageLabel(sheet("0002"), names)).toBe(imageLabel(sheet("0002")));
  });
});
