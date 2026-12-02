import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { diffSeoFingerprints, fetchLiveFingerprints, parseSeoFingerprints } from "../../scripts/indexnow-diff.mjs";
import { buildEngineRequest, normalizeSubmissionUrls, parsePingArgs, parseUrlLines } from "../../scripts/indexnow-ping.mjs";
import { collectSeoFingerprints, computeSeoFingerprint } from "../../vite-plugins/seo-fingerprints.js";

const dirs: string[] = [];

function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "everydashcam-indexnow-"));
    dirs.push(dir);
    return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
        const target = join(root, rel);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
    }
}

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("computeSeoFingerprint", () => {
    const baseHome = `<!doctype html><html lang="en"><head>
<title>Free Dashcam Player &amp; Editor | everydashcam</title>
<meta name="description" content="Watch recordings with a GPS map.">
<meta name="dc-precache-revision" content="1111111111111111">
<link rel="canonical" href="https://everydashcam.app/en/">
<link rel="alternate" hreflang="en" href="https://everydashcam.app/en/">
<script type="application/ld+json">{"@type":"WebSite","url":"https://everydashcam.app/"}</script>
<link rel="stylesheet" href="/assets/index-AAA111.css">
</head><body>
<div class="landing" id="landing"><h1>Free dashcam player</h1><p>Open your SD card.</p></div>
<div id="player-shell"><button>Old button</button></div>
<script type="application/json" id="dc-i18n">{"topbar.more":"More"}</script>
<script type="module" src="/assets/index-AAA111.js"></script>
</body></html>`;

    it("ignores build asset hashes, precache revision, and in-app shell changes on homepages", () => {
        const rebuiltHome = baseHome.replace("1111111111111111", "2222222222222222").replaceAll("AAA111", "BBB222").replace("Old button", "Renamed player control").replace('"topbar.more":"More"', '"topbar.more":"Extra"');
        expect(computeSeoFingerprint(rebuiltHome)).toBe(computeSeoFingerprint(baseHome));
    });

    it("detects title, meta description, hreflang, JSON-LD, and landing copy changes", () => {
        const base = computeSeoFingerprint(baseHome);
        expect(computeSeoFingerprint(baseHome.replace("Free Dashcam Player", "Dashcam Player")), "title").not.toBe(base);
        expect(computeSeoFingerprint(baseHome.replace("GPS map.", "GPS map and chart.")), "meta description").not.toBe(base);
        expect(computeSeoFingerprint(baseHome.replace('hreflang="en"', 'hreflang="x-default"')), "hreflang").not.toBe(base);
        expect(computeSeoFingerprint(baseHome.replace('"WebSite"', '"WebApplication"')), "json-ld").not.toBe(base);
        expect(computeSeoFingerprint(baseHome.replace("Open your SD card.", "Choose a folder.")), "landing body").not.toBe(base);
    });

    it("hashes full body minus scripts on static marketing pages", () => {
        const staticPage = `<!doctype html><html lang="en"><head>
<title>70mai Dashcam Player | everydashcam</title>
<meta name="description" content="Open 70mai recordings.">
</head><body>
<main><h1>70mai</h1><p>Works locally.</p></main>
<script src="/doc-lang.1111.js"></script>
</body></html>`;
        const rebuiltScript = staticPage.replace("doc-lang.1111.js", "doc-lang.2222.js");
        const editedCopy = staticPage.replace("Works locally.", "Works offline too.");
        expect(computeSeoFingerprint(rebuiltScript)).toBe(computeSeoFingerprint(staticPage));
        expect(computeSeoFingerprint(editedCopy)).not.toBe(computeSeoFingerprint(staticPage));
    });
});

describe("collectSeoFingerprints and diffSeoFingerprints", () => {
    it("collects canonical sitemap pages and reports added, modified, and removed URLs", () => {
        const dirA = makeTempDir();
        writeFiles(dirA, {
            "sitemap.xml": `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>https://example.test/en/</loc></url>
<url><loc>https://example.test/en/cameras/70mai/</loc></url>
<url><loc>https://example.test/en/retired/</loc></url>
</urlset>`,
            "en/index.html": '<!doctype html><html lang="en"><head><title>Home</title></head><body><div id="landing">Hi</div></body></html>',
            "en/cameras/70mai/index.html": '<!doctype html><html lang="en"><head><title>70mai</title></head><body><main>Old</main></body></html>',
            "en/retired/index.html": '<!doctype html><html lang="en"><head><title>Old</title></head><body><main>Gone</main></body></html>',
        });

        const dirB = makeTempDir();
        writeFiles(dirB, {
            "sitemap.xml": `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>https://example.test/en/</loc></url>
<url><loc>https://example.test/en/cameras/70mai/</loc></url>
<url><loc>https://example.test/en/cameras/viofo/</loc></url>
</urlset>`,
            "en/index.html": '<!doctype html><html lang="en"><head><title>Home</title></head><body><div id="landing">Hi</div></body></html>',
            "en/cameras/70mai/index.html": '<!doctype html><html lang="en"><head><title>70mai</title></head><body><main>Updated</main></body></html>',
            "en/cameras/viofo/index.html": '<!doctype html><html lang="en"><head><title>Viofo</title></head><body><main>New</main></body></html>',
        });

        const prev = parseSeoFingerprints(collectSeoFingerprints(dirA));
        const curr = parseSeoFingerprints(collectSeoFingerprints(dirB));
        const diff = diffSeoFingerprints(prev, curr, "https://example.test");
        expect(diff).toEqual({
            urls: ["https://example.test/en/cameras/70mai/", "https://example.test/en/cameras/viofo/", "https://example.test/en/retired/"],
            added: 1,
            modified: 1,
            removed: 1,
        });
    });

    it("treats missing live fingerprints (404 or HTML fallback) as initial bootstrap", async () => {
        const res404 = await fetchLiveFingerprints("https://example.test", async () => new Response("not found", { status: 404 }));
        expect(res404).toEqual({ status: "missing", manifest: null });

        const resHtml = await fetchLiveFingerprints("https://example.test", async () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }));
        expect(resHtml).toEqual({ status: "missing", manifest: null });
    });
});

describe("indexnow-ping helpers", () => {
    it("requires explicit URLs, a URLs file, or --all", () => {
        expect(() => parsePingArgs([], {})).toThrow("--all");
        expect(() => parsePingArgs(["--url", ""], {})).toThrow("missing value for --url");
        expect(() => parsePingArgs(["--url=   "], {})).toThrow("missing value for --url");
        expect(() => parsePingArgs(["--urls-file", ""], {})).toThrow("missing value for --urls-file");
        expect(() => parsePingArgs(["--all", "--url", "https://example.test/en/"], {})).toThrow("cannot be combined");
        expect(parsePingArgs(["--all"], {})).toEqual({ all: true, urlsFile: null, urls: [] });
        expect(parsePingArgs(["--urls-file", "urls.txt"], {})).toEqual({
            all: false,
            urlsFile: "urls.txt",
            urls: [],
        });
        expect(parsePingArgs([], { INDEXNOW_URLS: "https://example.test/a/\nhttps://example.test/b/" })).toEqual({
            all: false,
            urlsFile: null,
            urls: ["https://example.test/a/", "https://example.test/b/"],
        });
    });

    it("parses URL files, deduplicates, and rejects off-origin URLs", () => {
        const lines = parseUrlLines("# comment\nhttps://example.test/en/\n\nhttps://example.test/en/\n");
        expect(normalizeSubmissionUrls(lines, "https://example.test")).toEqual(["https://example.test/en/"]);
        expect(() => normalizeSubmissionUrls(["https://other.test/en/"], "https://example.test")).toThrow("URL is not under https://example.test");
    });

    it("uses streaming GET for a single URL and JSON POST for multiple URLs", () => {
        const engine = { id: "bing", endpoint: "https://www.bing.com/indexnow" };
        const single = buildEngineRequest(engine, {
            host: "example.test",
            key: "abc123",
            keyLocation: "https://example.test/abc123.txt",
            urls: ["https://example.test/en/"],
        });
        expect(single.init.method).toBe("GET");
        expect(single.url).toBe("https://www.bing.com/indexnow?url=https%3A%2F%2Fexample.test%2Fen%2F&key=abc123&keyLocation=https%3A%2F%2Fexample.test%2Fabc123.txt");

        const multi = buildEngineRequest(engine, {
            host: "example.test",
            key: "abc123",
            keyLocation: "https://example.test/abc123.txt",
            urls: ["https://example.test/en/", "https://example.test/ru/"],
        });
        expect(multi.init.method).toBe("POST");
        expect(multi.url).toBe("https://www.bing.com/indexnow");
        expect(multi.init.body).toBeDefined();
        expect(JSON.parse(multi.init.body!)).toEqual({
            host: "example.test",
            key: "abc123",
            keyLocation: "https://example.test/abc123.txt",
            urlList: ["https://example.test/en/", "https://example.test/ru/"],
        });
    });
});
