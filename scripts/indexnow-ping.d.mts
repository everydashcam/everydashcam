export interface IndexNowEngine {
    id: string;
    endpoint: string;
}

export interface PingArgs {
    all: boolean;
    urlsFile: string | null;
    urls: string[];
}

export interface EngineRequest {
    url: string;
    init: {
        method: "GET" | "POST";
        headers?: Record<string, string>;
        body?: string;
    };
}

export const ENGINES: readonly IndexNowEngine[];
export function parsePingArgs(argv: readonly string[], env?: Readonly<Record<string, string | undefined>>): PingArgs;
export function parseUrlLines(text: string): string[];
export function normalizeSubmissionUrls(rawUrls: readonly string[], origin: string): string[];
export function buildEngineRequest(
    engine: IndexNowEngine,
    params: { host: string; key: string; keyLocation: string; urls: readonly string[] },
): EngineRequest;
