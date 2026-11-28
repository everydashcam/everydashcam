export interface SeoFingerprintsManifest {
    schema: 1;
    pages: Record<string, string>;
}

export interface SeoFingerprintsDiff {
    urls: string[];
    added: number;
    modified: number;
    removed: number;
}

export interface LiveFingerprintsResult {
    status: "ok" | "missing" | "error";
    manifest: SeoFingerprintsManifest | null;
    error?: unknown;
}

export function parseSeoFingerprints(value: unknown): SeoFingerprintsManifest;
export function diffSeoFingerprints(
    previous: SeoFingerprintsManifest,
    current: SeoFingerprintsManifest,
    origin: string,
): SeoFingerprintsDiff;
export function fetchLiveFingerprints(origin: string, fetchImpl?: typeof fetch): Promise<LiveFingerprintsResult>;
