import type { ViteDevServer } from "vite";

/**
 * Registers a Vite dev-server middleware that renders static SEO pages on the
 * fly for GET/HEAD requests, keeping production URLs working under
 * `npm run dev` without crashing the server on a render error.
 */
export function registerDevHtmlMiddleware(
    server: ViteDevServer,
    pluginLabel: string,
    renderPath: (pathOnly: string) => string | null,
): void {
    server.middlewares.use((req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") return next();
        const rawUrl = req.url ?? "/";
        const pathOnly = rawUrl.split(/[?#]/, 1)[0] ?? "/";

        let body: string | null;
        try {
            body = renderPath(pathOnly);
        } catch (err) {
            // Don't crash the dev server on a render error - log and fall
            // through to SPA fallback so the developer can fix it.
            server.config.logger.error(
                `[${pluginLabel}] failed to render ${pathOnly}: ${err instanceof Error ? err.message : String(err)}`,
            );
            return next();
        }
        if (body === null) return next();

        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end(req.method === "HEAD" ? "" : body);
    });
}
