#!/usr/bin/env node
// Submit changed URLs to each IndexNow-participating search engine directly.
// We do NOT use the global api.indexnow.org endpoint: empirically it does not
// reliably fan out to every engine, and direct submission gives per-engine
// visibility (200/202 vs 422/429).
//
// Runs from .github/workflows/release.yml (after deploy, via --urls-file built
// by scripts/indexnow-diff.mjs) or manually from .github/workflows/indexnow.yml.
//
// Why incremental instead of full-sitemap batches: repeatedly dumping the whole
// sitemap on every release trips Bing's "IndexNow is in batch mode" warning and
// burns crawl capacity on unchanged pages. Full-sitemap submission requires an
// explicit --all flag (INDEXNOW_ALL=1) for initial indexing or recovery.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Direct per-engine endpoints. Order doesn't matter (Promise.all).
export const ENGINES = [
    { id: "bing", endpoint: "https://www.bing.com/indexnow" },
    { id: "yandex", endpoint: "https://yandex.com/indexnow" },
    { id: "naver", endpoint: "https://searchadvisor.naver.com/indexnow" },
    { id: "seznam", endpoint: "https://search.seznam.cz/indexnow" },
    { id: "yep", endpoint: "https://indexnow.yep.com/indexnow" },
];

const MAX_URLS_PER_BATCH = 10_000;
const PREFLIGHT_ATTEMPTS = 10;
const PREFLIGHT_INTERVAL_MS = 20_000;

export function parsePingArgs(argv, env = process.env) {
    const urls = [];
    let urlsFile = (env.INDEXNOW_URLS_FILE ?? "").trim() || null;
    let all = env.INDEXNOW_ALL === "1" || env.INDEXNOW_ALL === "true";

    const envUrls = (env.INDEXNOW_URLS ?? "").trim();
    if (envUrls) {
        for (const token of envUrls.split(/[\r\n,]+/)) {
            const trimmed = token.trim();
            if (trimmed) urls.push(trimmed);
        }
    }

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--all") {
            all = true;
        } else if (arg === "--urls-file") {
            const next = argv[++i];
            if (!next) throw new Error("missing value for --urls-file");
            urlsFile = next;
        } else if (arg.startsWith("--urls-file=")) {
            urlsFile = arg.slice("--urls-file=".length);
        } else if (arg === "--url") {
            const next = argv[++i];
            if (!next) throw new Error("missing value for --url");
            urls.push(next.trim());
        } else if (arg.startsWith("--url=")) {
            urls.push(arg.slice("--url=".length).trim());
        } else {
            throw new Error(`unknown argument: ${arg}`);
        }
    }

    if (all && (urlsFile || urls.length > 0)) {
        throw new Error("--all cannot be combined with --urls-file or --url");
    }
    if (!all && !urlsFile && urls.length === 0) {
        throw new Error(
            "specify --urls-file <file>, --url <url> (or INDEXNOW_URLS), or --all (explicit full-sitemap submit)",
        );
    }

    return { all, urlsFile, urls };
}

export function parseUrlLines(text) {
    return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"));
}

export function normalizeSubmissionUrls(rawUrls, origin) {
    const seen = new Set();
    const out = [];
    for (const raw of rawUrls) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        if (!trimmed.startsWith(`${origin}/`)) {
            throw new Error(`URL is not under ${origin}: ${trimmed}`);
        }
        if (!seen.has(trimmed)) {
            seen.add(trimmed);
            out.push(trimmed);
        }
    }
    return out;
}

/** Single URL uses IndexNow's streaming GET endpoint; multiple URLs use JSON POST. */
export function buildEngineRequest(engine, { host, key, keyLocation, urls }) {
    if (urls.length === 1) {
        const query = new URLSearchParams({
            url: urls[0],
            key,
            keyLocation,
        });
        return {
            url: `${engine.endpoint}?${query.toString()}`,
            init: { method: "GET" },
        };
    }
    return {
        url: engine.endpoint,
        init: {
            method: "POST",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({ host, key, keyLocation, urlList: urls }),
        },
    };
}

async function fetchSitemapUrls(origin) {
    let sitemap;
    try {
        const res = await fetch(`${origin}/sitemap.xml`);
        if (!res.ok) {
            throw new Error(`${origin}/sitemap.xml returned HTTP ${res.status}`);
        }
        sitemap = await res.text();
    } catch (err) {
        throw new Error(`cannot fetch ${origin}/sitemap.xml: ${err instanceof Error ? err.message : String(err)}`);
    }
    const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    if (urls.length === 0) {
        throw new Error("no <loc> entries found in sitemap.xml");
    }
    return urls;
}

async function waitForLiveKey(keyLocation, key) {
    for (let attempt = 1; attempt <= PREFLIGHT_ATTEMPTS; attempt++) {
        let status = "network error";
        try {
            const keyRes = await fetch(keyLocation);
            const body = keyRes.ok ? (await keyRes.text()).trim() : "";
            if (keyRes.ok && body === key) return true;
            status = `HTTP ${keyRes.status}`;
        } catch (err) {
            status = err instanceof Error ? err.message : String(err);
        }
        console.log(`indexnow: key file not live yet (${status}), attempt ${attempt}/${PREFLIGHT_ATTEMPTS}`);
        if (attempt < PREFLIGHT_ATTEMPTS) {
            await new Promise((done) => setTimeout(done, PREFLIGHT_INTERVAL_MS));
        }
    }
    return false;
}

async function submitChunkToEngine(engine, params) {
    const req = buildEngineRequest(engine, params);
    const started = Date.now();
    let res;
    try {
        res = await fetch(req.url, req.init);
    } catch (err) {
        return {
            id: engine.id,
            status: 0,
            ms: Date.now() - started,
            error: err instanceof Error ? err.message : String(err),
        };
    }
    const body = await res.text();
    return { id: engine.id, status: res.status, statusText: res.statusText, ms: Date.now() - started, body };
}

async function main() {
    const key = (process.env.INDEXNOW_KEY ?? "").trim();
    if (key.length === 0) {
        console.error("indexnow: INDEXNOW_KEY env is not set - see docs/seo.md, IndexNow");
        process.exit(1);
    }
    const origin = (process.env.INDEXNOW_ORIGIN ?? "https://everydashcam.app").replace(/\/+$/, "");
    let originUrl;
    try {
        originUrl = new URL(origin);
    } catch {
        console.error("indexnow: INDEXNOW_ORIGIN must be an absolute HTTPS origin");
        process.exit(1);
    }
    if (originUrl.protocol !== "https:" || originUrl.pathname !== "/" || originUrl.search || originUrl.hash) {
        console.error("indexnow: INDEXNOW_ORIGIN must be an HTTPS origin without a path, query or fragment");
        process.exit(1);
    }

    const args = parsePingArgs(process.argv.slice(2));
    const rawUrls = args.all
        ? await fetchSitemapUrls(origin)
        : [...args.urls, ...(args.urlsFile ? parseUrlLines(readFileSync(resolve(args.urlsFile), "utf8")) : [])];

    const urls = normalizeSubmissionUrls(rawUrls, origin);
    if (urls.length === 0) {
        console.log("indexnow: no changed URLs to submit, skipping");
        return;
    }

    const host = originUrl.host;
    const keyLocation = `${origin}/${key}.txt`;
    if (!(await waitForLiveKey(keyLocation, key))) {
        console.error(`indexnow: ${keyLocation} is not serving the current key`);
        console.error("indexnow: deploy a production build with INDEXNOW_KEY set before pinging");
        process.exit(1);
    }

    const chunks = [];
    for (let i = 0; i < urls.length; i += MAX_URLS_PER_BATCH) {
        chunks.push(urls.slice(i, i + MAX_URLS_PER_BATCH));
    }

    const mode = urls.length === 1 ? "GET" : "POST";
    console.log(`indexnow: submitting ${urls.length} URL(s) via ${mode} to ${ENGINES.length} engines`);

    let acceptedEngines = 0;
    for (const chunk of chunks) {
        const results = await Promise.all(
            ENGINES.map((engine) => submitChunkToEngine(engine, { host, key, keyLocation, urls: chunk })),
        );
        let chunkOk = 0;
        for (const r of results) {
            const tag = `[${r.id}]`.padEnd(10);
            if (r.error) {
                console.error(`${tag} network error after ${r.ms}ms: ${r.error}`);
                continue;
            }
            const line = `${tag} HTTP ${r.status} ${r.statusText ?? ""}  (${r.ms}ms)`;
            if (r.status === 200 || r.status === 202) {
                console.log(`${line} - ok`);
                chunkOk++;
            } else if (r.status === 429) {
                console.warn(`${line} - throttled, not accepted`);
            } else {
                console.error(`${line} - rejected`);
                const snippet = (r.body ?? "").slice(0, 200).replace(/\s+/g, " ").trim();
                if (snippet) console.error(`${tag} body: ${snippet}`);
            }
        }
        acceptedEngines = Math.max(acceptedEngines, chunkOk);
        console.log(`indexnow: ${chunkOk}/${ENGINES.length} engines accepted`);
    }

    if (acceptedEngines === 0) {
        process.exit(1);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch((err) => {
        console.error(`indexnow: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
}
