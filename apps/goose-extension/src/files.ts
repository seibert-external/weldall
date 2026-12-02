import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ExtensionError } from "./errors.js";
import { ATTACHED_LIST_ENV } from "./tools.js";

const ZIP = "PK\x03\x04";
const FIRST_BYTES = { docx: ZIP, xlsx: ZIP, pptx: ZIP, pdf: "%PDF-" };
export type FileType = keyof typeof FIRST_BYTES;

export class SessionFiles {
  private readonly saved = new Map<string, number>();
  private used = 0;
  private closed = false;
  constructor(private readonly maximumBytes = 100 * 1024 * 1024) {}

  save(bytes: Buffer, type: FileType, directory: string): { path: string } {
    if (this.closed) throw new ExtensionError("cancelled");
    const first = FIRST_BYTES[type];
    if (bytes.toString("latin1", 0, first.length) !== first) throw new ExtensionError("file_type");
    if (this.used + bytes.length > this.maximumBytes) throw new ExtensionError("file_quota");
    // Not in a subfolder: a command of the chat could swap that for a link.
    const file = path.join(directory, `weldall-${randomUUID()}.${type}`);
    try {
      fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
      this.saved.set(file, fs.lstatSync(file).mtimeMs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") remove(file);
      throw new ExtensionError("file_unavailable");
    }
    this.used += bytes.length;
    listFetched(file);
    return { path: file };
  }

  close(): void {
    this.closed = true;
    // A file changed since it was saved belongs to the user.
    for (const [file, mtimeMs] of this.saved) remove(file, mtimeMs);
  }
}

function remove(file: string, mtimeMs?: number): void {
  try {
    if (mtimeMs === undefined || fs.lstatSync(file).mtimeMs === mtimeMs) fs.unlinkSync(file);
  } catch {
    /* Gone, or not removable. */
  }
}

// On the host's list of attached files the fetched file can be filled as a template and
// uploaded, like a file the user attached. Without the list it is still saved for reading.
function listFetched(file: string): void {
  const list = process.env[ATTACHED_LIST_ENV];
  if (!list) return;
  try {
    fs.appendFileSync(list, `${fs.realpathSync.native(file)}\n`, { mode: 0o600 });
  } catch {
    /* Not listed: it can be read, not filled or uploaded. */
  }
}
