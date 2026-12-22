import { createLogger } from "../log.js";

import { state } from "./state.js";

const log = createLogger("ingest");

/** Logs malformed GPS records added after the supplied cumulative baseline. */
export function reportSkippedGpsRecords(baseline: number): void {
    const skipped = (state.gpsLog?.skipped ?? []).slice(baseline);
    if (skipped.length === 0) return;
    const byReason = new Map<string, number>();
    for (const record of skipped) byReason.set(record.reason, (byReason.get(record.reason) ?? 0) + 1);
    log.warn("gps records skipped", {
        total: skipped.length,
        byReason: Object.fromEntries(byReason),
    });
}
