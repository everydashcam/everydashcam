// Shared sleep and retry helpers for deployment/CLI scripts.
// Uses globalThis.setTimeout (not node:timers/promises) so Vitest fake timers
// control retry deadlines in unit tests without waiting real wall time.

export function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function retry(attempts, run, { delayMs, shouldRetry = () => true, onRetry } = {}) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await run(attempt);
        } catch (err) {
            if (attempt >= attempts || !shouldRetry(err, attempt)) throw err;
            onRetry?.(err, attempt, attempts);
            const wait = typeof delayMs === "function" ? delayMs(attempt) : delayMs;
            if (wait > 0) await sleep(wait);
        }
    }
}
