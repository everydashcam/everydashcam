#!/usr/bin/env node
// Compare the newly built dist/seo-fingerprints.json against the currently live
// <origin>/seo-fingerprints.json and write only added, modified, or removed
// URLs for IndexNow. Runs before deployment overwrites the live site.

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const FINGERPRINTS_PATH = "seo-fingerprints.json";
const MAX_ATTEMPTS = 3;
const MAX_PAGES = 10_000;

function validPathname(value) {
    return typeof value === "string" && value.startsWith("/") && !value.includes("..") && !value.includes("//");
}

export function parseSeoFingerprints(value) {
    if (!value || typeof value !== "object" || value.schema !== 1 || !value.pages || typeof value.pages !== "object") {
        throw new Error("invalid seo fingerprints manifest");
    }
    const entries = Object.entries(value.pages);
    if (entries.length > MAX_PAGES) {
        throw new Error("seo fingerprints manifest exceeds page limit");
    }
    const pages = {};
    for (const [pathname, digest] of entries) {
        if (!validPathname(pathname) || typeof digest !== "string" || !/^[a-f0-9]{16}$/.test(digest)) {
            throw new Error(`invalid seo fingerprint entry: ${pathname}`);
        }
        pages[pathname] = digest;
    }
    return { schema: 1, pages };
}

export function diffSeoFingerprints(previous, current, origin) {
    const cleanOrigin = origin.replace(/\/+$/, "");
    const added = [];
    const modified = [];
    const removed = [];

    for (const [pathname, digest] of Object.entries(current.pages)) {
        const prev = previous.pages[pathname];
        if (prev === undefined) added.push(`${cleanOrigin}${pathname}`);
        else if (prev !== digest) modified.push(`${cleanOrigin}${pathname}`);
    }
    for (const pathname of Object.keys(previous.pages)) {
        if (!Object.hasOwn(current.pages, pathname)) {
            removed.push(`${cleanOrigin}${pathname}`);
        }
    }

    const urls = [...added, ...modified, ...removed].sort((a, b) => a.localeCompare(b, "en"));
    return { urls, added: added.length, modified: modified.length, removed: removed.length };
}

export async function fetchLiveFingerprints(origin, fetchImpl = fetch) {
    const url = new URL(`/${FINGERPRINTS_PATH}`, origin);
    let lastError;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        try {
            const res = await fetchImpl(url, {
                redirect: "error",
                cache: "no-store",
                signal: AbortSignal.timeout(30_000),
            });
            const isHtml = /text\/html/i.test(res.headers.get("content-type") ?? "");
            if (res.status === 404 || (res.ok && isHtml)) {
                return { status: "missing", manifest: null };
            }
            if (res.ok) {
                const json = await res.json();
                return { status: "ok", manifest: parseSeoFingerprints(json) };
            }
            if (![408, 425, 429, 500, 502, 503, 504].includes(res.status)) {
                throw new Error(`live ${url.pathname} returned HTTP ${res.status}`);
            }
            lastError = new Error(`live ${url.pathname} returned HTTP ${res.status}`);
        } catch (err) {
            lastError = err;
        }
        if (attempt + 1 < MAX_ATTEMPTS) {
            await new Promise((done) => setTimeout(done, 250 * 2 ** attempt));
        }
    }
    return { status: "error", manifest: null, error: lastError };
}

function parseCliArgs(argv) {
    const positional = [];
    let outPath = null;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--out") {
            outPath = argv[++i] ?? null;
        } else if (arg.startsWith("--out=")) {
            outPath = arg.slice("--out=".length);
        } else {
            positional.push(arg);
        }
    }
    const [distDir, origin] = positional;
    if (!distDir || !origin) {
        throw new Error("usage: node scripts/indexnow-diff.mjs <dist-dir> <origin> [--out <file>]");
    }
    const parsedOrigin = new URL(origin);
    if (
        parsedOrigin.protocol !== "https:" ||
        parsedOrigin.pathname !== "/" ||
        parsedOrigin.search ||
        parsedOrigin.hash
    ) {
        throw new Error("origin must be an HTTPS origin without a path, query or fragment");
    }
    return { distDir: resolve(distDir), origin: parsedOrigin.origin, outPath: outPath ? resolve(outPath) : null };
}

async function main() {
    const { distDir, origin, outPath } = parseCliArgs(process.argv.slice(2));
    const current = parseSeoFingerprints(JSON.parse(readFileSync(resolve(distDir, FINGERPRINTS_PATH), "utf8")));
    const live = await fetchLiveFingerprints(origin);

    let urls = [];
    if (live.status === "missing") {
        console.log(
            "indexnow-diff: live /seo-fingerprints.json not found yet (initial bootstrap) - skipping full-sitemap batch",
        );
    } else if (live.status === "error") {
        const detail = live.error instanceof Error ? live.error.message : String(live.error);
        console.warn(`indexnow-diff: could not fetch live /seo-fingerprints.json (${detail}) - skipping ping`);
    } else {
        const diff = diffSeoFingerprints(live.manifest, current, origin);
        urls = diff.urls;
        console.log(
            `indexnow-diff: ${urls.length} changed URL(s) (${diff.added} added, ${diff.modified} modified, ${diff.removed} removed)`,
        );
    }

    const content = urls.length > 0 ? `${urls.join("\n")}\n` : "";
    if (outPath) {
        writeFileSync(outPath, content);
    } else if (content) {
        process.stdout.write(content);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch((err) => {
        console.error(`indexnow-diff: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
}
