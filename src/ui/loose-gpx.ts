// Discovery for a user-supplied GPX whose basename does not match a video.
// Exact basename sidecars keep the normal parser path. A loose GPX stays
// unassigned until the user chooses its destination in the assignment dialog.

import { createLogger } from "../log.js";
import type { ClassifiedFile } from "../parsers/registry-light.js";
import type { GpsRecord } from "../parsers/types.js";
import { type GpxTimeRange, hasXmlHead } from "../parsers/sidecars/gpx.js";

const log = createLogger("loose-gpx");
const RX_GPX = /\.gpx$/i;

export interface LooseGpxTarget {
    mp4Filename: string;
    videoKey: string;
    label: string;
    hasGps: boolean;
    replacement?: { trackKey: string; ownerVideoKey: string; videoKeys: readonly string[] };
    timeReliable: boolean;
    footageRanges: GpxTimeRange[];
}

export interface ParsedLooseGpx {
    file: ClassifiedFile;
    records: GpsRecord[];
    timeRanges: GpxTimeRange[];
    hasExplicitTimezone: boolean;
    trackKey: string;
}

export type LooseGpxTimeMatch = "overlap" | "none" | "uncertain";

export interface LooseGpxChoice {
    target: LooseGpxTarget;
    timeMatch: LooseGpxTimeMatch;
    overlapSec: number;
}

export interface LooseGpxPlan {
    track: ParsedLooseGpx;
    choices: LooseGpxChoice[];
    recommendedVideoKey: string | null;
}

/**
 * Loose XML-GPX files that basename matching could not associate. Camera logs
 * with a `.gpx` extension are claimed by their own sidecar handler only while
 * their video is present; a DDPai NMEA log whose video was overwritten or was
 * never copied still arrives here as role=unknown. It can never become a
 * track, so the XML head check drops it. This matters beyond the dialog: any
 * loose GPX keeps every video of the ingest off full cache reuse.
 *
 * Reads at most a short prefix of each `.gpx` candidate. A file that cannot be
 * read stays loose, so its parse reports the failure as before. Cancellation
 * rejects with AbortError.
 */
export async function findLooseGpxFiles(
    classified: readonly ClassifiedFile[],
    signal?: AbortSignal,
): Promise<ClassifiedFile[]> {
    const candidates = classified.filter((item) => item.role === "unknown" && RX_GPX.test(item.file.file.name));
    const xmlHeads = await Promise.all(
        candidates.map(async (item) => {
            try {
                return await hasXmlHead(item.file, signal);
            } catch (err) {
                if (err instanceof DOMException && err.name === "AbortError") throw err;
                return true;
            }
        }),
    );
    const loose = candidates.filter((_, index) => xmlHeads[index]);
    const ignored = candidates.filter((_, index) => !xmlHeads[index]);
    if (ignored.length > 0) {
        log.info("ignored non-xml gpx files", {
            count: ignored.length,
            files: ignored.slice(0, 5).map((item) => item.file.relativePath),
        });
    }
    return loose;
}
