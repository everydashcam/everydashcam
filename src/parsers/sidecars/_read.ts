// Shared abort-aware whole-file readers for sidecar handlers. Every handler
// checks the signal before paying for the read and again after resuming, so a
// cancelled ingest stops at the seam instead of parsing a file nobody is
// waiting for - the checks live here so a handler cannot forget one of them.

import { throwIfCancelled } from "../../abort-signals.js";
import type { VendorFile } from "../types.js";

/** Reads a sidecar's text, optionally limited to a prefix, with the standard abort seams. */
export async function readSidecarText(file: VendorFile, signal?: AbortSignal, maxBytes?: number): Promise<string> {
    throwIfCancelled(signal);
    const text = await (maxBytes === undefined ? file.file : file.file.slice(0, maxBytes)).text();
    throwIfCancelled(signal);
    return text;
}

/** Reads a sidecar's full bytes with the standard abort seams. */
export async function readSidecarBytes(file: VendorFile, signal?: AbortSignal): Promise<ArrayBuffer> {
    throwIfCancelled(signal);
    const buf = await file.file.arrayBuffer();
    throwIfCancelled(signal);
    return buf;
}
