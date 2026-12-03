import {
  FILE_NAMES,
  imageLabel,
  imageName,
  recallName,
  sheetLine,
  uploadNames,
  type UploadNames,
} from "../imageRefs";
import { plural } from "../text";
import type { FileNames, ImageRef, ImageStore, ToolResult } from "../types";
import { failure, imagesFollow, namesArg, type Args, type Parsed } from "./toolArgs";

export interface RecallContext {
  store: ImageStore;
  maxImages: number;
  // The conversation's images so far, found by name; absent means none.
  knownImages?: () => readonly ImageRef[];
  // Absent means "sent".
  fileNames?: FileNames;
}

function recallKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

export interface FoundImage {
  ref: ImageRef;
  notes: string[];
}

// Most exact first: a name, a label, then a label misquoted after its name.
const FULL_NAMES: readonly ((ref: ImageRef, key: string, names: UploadNames) => boolean)[] = [
  (ref, key, names) => key === recallKey(recallName(ref, names)),
  (ref, key, names) => key === recallKey(imageLabel(ref, names)),
  (ref, key, names) =>
    ref.source.kind !== "upload" && key.startsWith(`${recallKey(recallName(ref, names))}: `),
];

function withFullName(known: readonly ImageRef[], key: string, names: UploadNames): ImageRef[] {
  for (const matches of FULL_NAMES) {
    const found = known.filter((ref) => matches(ref, key, names));
    if (found.length > 0) return found;
  }
  return [];
}

function hasShortName(ref: ImageRef, key: string, names: UploadNames): boolean {
  return [imageName(ref, names), sheetLine(ref) ?? ""].some((name) => recallKey(name) === key);
}

interface Matches {
  full: ImageRef[];
  matches: ImageRef[];
}

function matchesFor(known: readonly ImageRef[], key: string, names: UploadNames): Matches {
  const full = withFullName(known, key, names);
  const matches = full.length > 0 ? full : known.filter((ref) => hasShortName(ref, key, names));
  return { full, matches };
}

// Results kept from while file names were hidden still call uploads "image 1", so those names
// keep working once file names are sent again.
function bestMatches(known: readonly ImageRef[], key: string, names: UploadNames): Matches {
  const shown = matchesFor(known, key, names);
  if (shown.matches.length > 0) return shown;
  return matchesFor(known, key, uploadNames(known, "hidden"));
}

// A full name picks the latest image with it; a bare sheet name must belong to one image.
export function findRecalled(
  known: readonly ImageRef[],
  name: string,
  names: UploadNames = FILE_NAMES,
): Parsed<FoundImage> {
  const { full, matches } = bestMatches(known, recallKey(name), names);
  const latest = matches[matches.length - 1];
  if (latest === undefined) {
    return {
      problem: `No earlier image is named "${name}". Use a name exactly as its stub gives it.`,
    };
  }
  const distinct = new Set(matches.map((ref) => ref.id)).size;
  if (full.length === 0 && distinct > 1) {
    return {
      problem: `"${name}" names ${distinct} images. Use the full name a stub gives, such as "${recallName(latest, names)}".`,
    };
  }
  const shared = `${distinct} images share the name ${recallName(latest, names)}; this is the latest.`;
  return { value: { ref: latest, notes: distinct > 1 ? [shared] : [] } };
}

export async function runRecall(ctx: RecallContext, args: Args): Promise<ToolResult> {
  const names = namesArg(args, "names");
  if ("problem" in names) return failure(names.problem);
  const known = ctx.knownImages?.() ?? [];
  const shown = uploadNames(known, ctx.fileNames);
  const problems: string[] = [];
  const notes: string[] = [];
  const found = new Map<string, ImageRef>();
  for (const name of names.value) {
    const match = findRecalled(known, name, shown);
    if ("problem" in match) {
      problems.push(match.problem);
      continue;
    }
    notes.push(...match.value.notes);
    found.set(match.value.ref.id, { ...match.value.ref, pinned: false });
  }
  const stored: ImageRef[] = [];
  for (const ref of found.values()) {
    if ((await ctx.store.getImage(ref.id)) !== undefined) stored.push(ref);
    else problems.push(`${recallName(ref, shown)} is no longer stored.`);
  }
  const pinned = new Set(known.filter((ref) => ref.pinned).map((ref) => ref.id));
  const slots = Math.max(0, ctx.maxImages - pinned.size);
  const images = stored.slice(0, slots);
  if (stored.length > images.length) {
    problems.push(
      `Only ${plural(slots, "image")} fit in one request beside the pinned ones; recall the rest later.`,
    );
  }
  if (images.length === 0) return failure(problems.join(" "));
  const errors = problems.map((problem) => `Error: ${problem}`);
  const lines = [...images.map((image) => imageLabel(image, shown)), ...notes, ...errors];
  return { text: [...lines, imagesFollow(images.length)].join("\n"), images };
}
