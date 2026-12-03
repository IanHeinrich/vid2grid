import { plural } from "./text";
import { formatSpan, formatTimestamp } from "./time";
import type { ChatMessage, FileNames, ImageRef, ImageSource } from "./types";

export type SheetSource = Extract<ImageSource, { kind: "sheet" }>;
export type ZoomSource = Extract<ImageSource, { kind: "zoom" }>;

// What the model calls an upload in place of its file name; undefined keeps the file name.
export type UploadNames = (id: string) => string | undefined;

export const FILE_NAMES: UploadNames = () => undefined;

export function imagesOf(message: ChatMessage): readonly ImageRef[] {
  return message.role === "assistant" ? [] : message.images;
}

// Numbered in the order the chat first holds them; deleting a message renumbers later uploads.
export function uploadNames(
  images: readonly ImageRef[],
  fileNames: FileNames | undefined,
): UploadNames {
  if (fileNames !== "hidden") return FILE_NAMES;
  const numbers = new Map<string, string>();
  for (const { id, source } of images) {
    if (source.kind === "upload" && !numbers.has(id)) numbers.set(id, `image ${numbers.size + 1}`);
  }
  return (id) => numbers.get(id) ?? "an earlier image";
}

function targetName(target: ZoomSource["target"], names: UploadNames): string {
  if (target.kind === "moment") return formatTimestamp(target.seconds, true);
  return names(target.id) ?? target.name;
}

// A zoom's name begins with its target's, as zoomTool writes it.
function zoomName({ target, name }: ZoomSource, names: UploadNames): string {
  if (target.kind === "moment") return name;
  const stored = `zoom(${target.name}`;
  if (!name.startsWith(stored)) return name;
  return `zoom(${targetName(target, names)}${name.slice(stored.length)}`;
}

export function imageName(ref: ImageRef, names: UploadNames = FILE_NAMES): string {
  const { source } = ref;
  switch (source.kind) {
    case "sheet":
      return source.name;
    case "upload":
      return names(ref.id) ?? source.name;
    case "zoom":
      return zoomName(source, names);
  }
}

function sheetContents(source: SheetSource): string {
  return `${formatSpan(source.startSeconds, source.endSeconds)}, ${plural(source.frameCount, "frame")}`;
}

export function zoomContents(
  { target, area }: ZoomSource,
  names: UploadNames = FILE_NAMES,
): string {
  const across = `${area.left} to ${area.right} across`;
  const down = `${area.top} to ${area.bottom} down`;
  return `part of ${targetName(target, names)}, ${across} and ${down}, in thousandths`;
}

export function sheetLine({ source }: ImageRef): string | undefined {
  return source.kind === "sheet" ? `${source.name}: ${sheetContents(source)}` : undefined;
}

// Sheet names repeat across renders, so a sheet is recalled by its name and the call that made it.
export function recallName(ref: ImageRef, names: UploadNames = FILE_NAMES): string {
  const { source } = ref;
  return source.kind === "sheet" ? `${source.name} from ${source.call}` : imageName(ref, names);
}

export function imageLabel(ref: ImageRef, names: UploadNames = FILE_NAMES): string {
  const { source } = ref;
  switch (source.kind) {
    case "sheet":
      return `${recallName(ref)}: ${sheetContents(source)}`;
    case "upload":
      return names(ref.id) ?? `image ${source.name}`;
    case "zoom":
      return `${zoomName(source, names)}: ${zoomContents(source, names)}`;
  }
}

export type StubReason = "earlier" | "imageLimit" | "noVision";

export function imageStub(
  ref: ImageRef,
  reason: StubReason = "imageLimit",
  names: UploadNames = FILE_NAMES,
): string {
  const label = imageLabel(ref, names);
  if (reason === "noVision") return `[${label}. Not attached: this model cannot see images.]`;
  const recall = `call recall("${recallName(ref, names)}") to see it again`;
  if (ref.source.kind === "upload") return `[${label}, sent earlier; ${recall}]`;
  return reason === "earlier"
    ? `[${label}. Sent earlier; ${recall}.]`
    : `[${label}. Not attached, to stay within the image limit; ${recall}.]`;
}
