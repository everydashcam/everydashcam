export declare function sleep(ms: number): Promise<void>;

export interface RetryOptions {
    delayMs: number | ((attempt: number) => number);
    shouldRetry?: (err: unknown, attempt: number) => boolean;
    onRetry?: (err: unknown, attempt: number, attempts: number) => void;
}

export declare function retry<T>(
    attempts: number,
    run: (attempt: number) => Promise<T>,
    options: RetryOptions,
): Promise<T>;
