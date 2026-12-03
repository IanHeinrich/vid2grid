import { describe, expect, it } from "vitest";
import type { ImageRef, ImageStore } from "../src/types";
import { runRecall, type RecallContext } from "../src/video/recallTool";
import { sheet, upload } from "./support/requestFixtures";

function recallContext(known: ImageRef[], stored = known): RecallContext {
  const blobs = new Map(stored.map((ref) => [ref.id, new Blob([ref.id])]));
  const store: ImageStore = {
    putImage: () => Promise.reject(new Error("Not used")),
    getImage: (id) => Promise.resolve(blobs.get(id)),
  };
  return { store, maxImages: 10, knownImages: () => known, fileNames: "hidden" };
}

describe("recall with file names hidden", () => {
  const beach = upload("beach");
  const dunes = upload("dunes");
  const known = [sheet("0002"), beach, dunes];

  it("finds an upload by its number and labels it so", async () => {
    const result = await runRecall(recallContext(known), { names: ["image 2", "IMAGE 1"] });
    expect(result.images.map((ref) => ref.id)).toEqual(["dunes", "beach"]);
    expect(result.text).toBe(["image 2", "image 1", "2 images follow."].join("\n"));
  });

  it("no longer finds an upload by its file name", async () => {
    const result = await runRecall(recallContext(known), { names: ["beach.jpg"] });
    expect(result.images).toEqual([]);
    expect(result.text).toBe(
      'Error: No earlier image is named "beach.jpg". Use a name exactly as its stub gives it.',
    );
  });

  it("reports a missing upload by its number", async () => {
    const result = await runRecall(recallContext(known, [dunes]), {
      names: ["image 1", "image 2"],
    });
    expect(result.text).toContain("Error: image 1 is no longer stored.");
    expect(result.text).not.toContain("beach");
  });

  it("finds uploads by file name again once names are sent", async () => {
    const ctx: RecallContext = { ...recallContext(known), fileNames: "sent" };
    const result = await runRecall(ctx, { names: ["beach.jpg"] });
    expect(result.images.map((ref) => ref.id)).toEqual(["beach"]);
    expect(result.text).toBe(["image beach.jpg", "1 image follows."].join("\n"));
  });

  it("still finds an upload by the number earlier results gave it once names are sent", async () => {
    const ctx: RecallContext = { ...recallContext(known), fileNames: "sent" };
    const result = await runRecall(ctx, { names: ["image 2"] });
    expect(result.images.map((ref) => ref.id)).toEqual(["dunes"]);
    expect(result.text).toBe(["image dunes.jpg", "1 image follows."].join("\n"));
  });
});
