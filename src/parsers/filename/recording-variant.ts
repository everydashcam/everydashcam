import { blackvueVariantOf } from "./_patterns.js";
import type { VendorFile } from "../types.js";
import type { FilenameTechnique } from "./types.js";

/** Another file of the same recording and channel, named after its original. */
export interface RecordingVariant {
    /** Basename of the full recording this file was made from. */
    originalName: string;
    /** True for a lower-resolution copy, which never outranks another file. */
    isReducedQuality: boolean;
}

// A variant shares moment and channel with its original, so the two cannot
// both play; ingest dedup keeps one per camera (dropRecordingVariants). Its
// bytes differ from the original, so the content probe cannot find it.

// BlackVue S: low-resolution copy; L: Live Event upload file.
const blackvueVariant: FilenameTechnique<RecordingVariant> = {
    id: "blackvue-variant",
    extract(file: VendorFile): RecordingVariant | null {
        return blackvueVariantOf(file.file.name);
    },
};

export const FILENAME_RECORDING_VARIANT: readonly FilenameTechnique<RecordingVariant>[] = [blackvueVariant];
