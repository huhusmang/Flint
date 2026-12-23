/**
 * Pure TypeScript Stored-ZIP builder (IEEE CRC32, UTF-8 filenames) + browser
 * directory reader so users can upload a local folder from their browser
 * without exposing the backend host filesystem.
 */

export interface FolderEntryFile {
  relPath: string;
  file: File;
}

export interface FolderSelection {
  rootName: string;
  entries: FolderEntryFile[];
  totalBytes: number;
  skippedCount: number;
}

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "target",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".cache",
  ".idea",
  ".vscode",
  "coverage",
  ".turbo",
  ".parcel-cache",
]);

const IGNORED_FILES = new Set([".DS_Store", "Thumbs.db"]);

function shouldSkipPath(relPath: string): boolean {
  const segments = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (segments.length === 0) return true;
  if (IGNORED_FILES.has(segments[segments.length - 1])) return true;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (IGNORED_DIRS.has(segments[i])) return true;
  }
  return false;
}

/** Filters files coming from `<input type="file" webkitdirectory multiple />`. */
export function collectFolderFromFileList(files: FileList | File[]): FolderSelection {
  const list = Array.from(files);
  const entries: FolderEntryFile[] = [];
  let totalBytes = 0;
  let skippedCount = 0;
  let rootName = "";

  for (const file of list) {
    const rawRel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const normalized = rawRel.replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = normalized.split("/").filter(Boolean);
    if (!rootName && parts.length > 1) {
      rootName = parts[0];
    }
    if (shouldSkipPath(normalized)) {
      skippedCount += 1;
      continue;
    }
    entries.push({ relPath: normalized, file });
    totalBytes += file.size;
  }

  return {
    rootName: rootName || "uploaded-project",
    entries,
    totalBytes,
    skippedCount,
  };
}

interface FsEntry {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
}

interface FsFileEntry extends FsEntry {
  file(success: (file: File) => void, error?: (err: DOMException) => void): void;
}

interface FsDirReader {
  readEntries(success: (entries: FsEntry[]) => void, error?: (err: DOMException) => void): void;
}

interface FsDirEntry extends FsEntry {
  createReader(): FsDirReader;
}

async function readAllDirEntries(dir: FsDirEntry): Promise<FsEntry[]> {
  const reader = dir.createReader();
  const all: FsEntry[] = [];
  for (;;) {
    const batch = await new Promise<FsEntry[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

/** Recursively reads a dropped folder from a drag-and-drop `DataTransfer`. */
export async function collectFolderFromDataTransfer(dt: DataTransfer): Promise<FolderSelection | null> {
  const items = Array.from(dt.items ?? []);
  const rootEntries: FsEntry[] = [];
  for (const item of items) {
    const getter = (item as DataTransferItem & { webkitGetAsEntry?: () => FsEntry | null }).webkitGetAsEntry;
    const entry = typeof getter === "function" ? getter.call(item) : null;
    if (entry) rootEntries.push(entry);
  }
  if (rootEntries.length === 0) return null;

  const entries: FolderEntryFile[] = [];
  let totalBytes = 0;
  let skippedCount = 0;
  const firstDir = rootEntries.find((e) => e.isDirectory);
  const rootName = firstDir?.name || "uploaded-project";

  async function walk(entry: FsEntry, prefix: string): Promise<void> {
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory) {
      if (IGNORED_DIRS.has(entry.name)) {
        skippedCount += 1;
        return;
      }
      const children = await readAllDirEntries(entry as FsDirEntry);
      for (const child of children) {
        await walk(child, relPath);
      }
      return;
    }
    if (!entry.isFile) return;
    if (shouldSkipPath(relPath)) {
      skippedCount += 1;
      return;
    }
    const file = await new Promise<File>((resolve, reject) => {
      (entry as FsFileEntry).file(resolve, reject);
    });
    entries.push({ relPath, file });
    totalBytes += file.size;
  }

  for (const entry of rootEntries) {
    await walk(entry, "");
  }

  return { rootName, entries, totalBytes, skippedCount };
}

/* ----------------------------- Stored ZIP writer ----------------------------- */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const textEncoder = new TextEncoder();

/** Packages selected browser files into a standard UTF-8 ZIP Blob (Stored method 0). */
export async function buildZipFromEntries(entries: FolderEntryFile[]): Promise<Blob> {
  const localParts: Uint8Array<ArrayBuffer>[] = [];
  const centralParts: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.relPath.replace(/\\/g, "/"));
    const data = new Uint8Array(await entry.file.arrayBuffer());
    const checksum = crc32(data);

    // Local file header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // local file header signature
    lv.setUint16(4, 20, true); // version needed (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // compression: stored
    lv.setUint16(10, 0, true); // mod time
    lv.setUint16(12, 0, true); // mod date
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, data.length, true); // compressed size
    lv.setUint32(22, data.length, true); // uncompressed size
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // extra length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    // Central directory header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // central file header signature
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // stored
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // extra length
    cv.setUint16(32, 0, true); // comment length
    cv.setUint16(34, 0, true); // disk start
    cv.setUint16(36, 0, true); // internal attrs
    cv.setUint32(38, 0, true); // external attrs
    cv.setUint32(42, offset, true); // relative offset of local header
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.length;

  // End of central directory record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd], { type: "application/zip" });
}
