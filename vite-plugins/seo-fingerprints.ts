// Crawl-content fingerprints for incremental IndexNow submissions.
// Emits dist/seo-fingerprints.json mapping every canonical sitemap pathname to
// a short hash of its search-relevant HTML (meta, links, JSON-LD, and crawlable
// body markup). Build-only churn (hashed JS/CSS bundles, SW precache markers,
// in-app modals/player shell) is excluded so pure code releases submit nothing.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DOMParser, XMLSerializer, type Document as XmlDocument, type Element as XmlElement } from "@xmldom/xmldom";
import type { Plugin } from "vite";

export const SEO_FINGERPRINTS_FILE = "seo-fingerprints.json";

export interface SeoFingerprints {
    schema: 1;
    pages: Record<string, string>;
}

const SITEMAP_NS = "http://www.sitemaps.org/schemas/sitemap/0.9";
const SEO_META_NAMES = new Set(["description", "robots"]);
const SEO_LINK_RELS = new Set(["canonical", "alternate"]);

function elements(node: XmlDocument | XmlElement, tag: string): XmlElement[] {
    return Array.from(node.getElementsByTagName(tag));
}

function isFile(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

function resolveLocalHtml(distDir: string, pathname: string): string | null {
    const base = resolve(distDir, `.${decodeURIComponent(pathname)}`);
    if (base !== distDir && !base.startsWith(`${distDir}/`)) {
        throw new Error(`seo-fingerprints: pathname escapes dist directory: ${pathname}`);
    }
    if (isFile(base)) return base;
    if (isFile(`${base}.html`)) return `${base}.html`;
    if (isFile(join(base, "index.html"))) return join(base, "index.html");
    return null;
}

/** Hash only the crawlable SEO surface so hashed app bundles do not cause churn. */
export function computeSeoFingerprint(html: string): string {
    const doc = new DOMParser({ onError() {} }).parseFromString(html, "text/html");
    const lang = (doc.documentElement?.getAttribute("lang") ?? "").trim();
    const title = (elements(doc, "title")[0]?.textContent ?? "").trim();

    const metas: Array<[string, string]> = [];
    for (const meta of elements(doc, "meta")) {
        const name = (meta.getAttribute("name") ?? "").toLowerCase();
        const property = (meta.getAttribute("property") ?? "").toLowerCase();
        const httpEquiv = (meta.getAttribute("http-equiv") ?? "").toLowerCase();
        const content = (meta.getAttribute("content") ?? "").trim();
        if (SEO_META_NAMES.has(name) || name.startsWith("twitter:")) {
            metas.push([`name:${name}`, content]);
        } else if (property.startsWith("og:")) {
            metas.push([`property:${property}`, content]);
        } else if (httpEquiv === "content-language") {
            metas.push(["http-equiv:content-language", content]);
        }
    }
    metas.sort((a, b) => a[0].localeCompare(b[0], "en") || a[1].localeCompare(b[1], "en"));

    const links: Array<[string, string, string]> = [];
    for (const link of elements(doc, "link")) {
        const rel = (link.getAttribute("rel") ?? "").toLowerCase();
        if (!SEO_LINK_RELS.has(rel)) continue;
        links.push([
            rel,
            (link.getAttribute("hreflang") ?? "").toLowerCase(),
            (link.getAttribute("href") ?? "").trim(),
        ]);
    }
    links.sort(
        (a, b) => a[0].localeCompare(b[0], "en") || a[1].localeCompare(b[1], "en") || a[2].localeCompare(b[2], "en"),
    );

    const jsonLd = elements(doc, "script")
        .filter((script) => (script.getAttribute("type") ?? "").toLowerCase() === "application/ld+json")
        .map((script) => (script.textContent ?? "").trim())
        .sort((a, b) => a.localeCompare(b, "en"));

    // Locale homepages embed the interactive app shell outside #landing; static
    // pages carry their full crawlable content directly in <body>.
    const landing = elements(doc, "div").find((el) => el.getAttribute("id") === "landing");
    const bodyRoot = landing ?? elements(doc, "body")[0] ?? null;
    let bodyMarkup = "";
    if (bodyRoot) {
        for (const script of elements(bodyRoot, "script")) {
            script.parentNode?.removeChild(script);
        }
        bodyMarkup = new XMLSerializer().serializeToString(bodyRoot).replace(/\s+/g, " ").trim();
    }

    const payload = JSON.stringify({ lang, title, metas, links, jsonLd, bodyMarkup });
    return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function collectSeoFingerprints(distDir: string): SeoFingerprints {
    const sitemapPath = resolve(distDir, "sitemap.xml");
    if (!existsSync(sitemapPath)) {
        return { schema: 1, pages: {} };
    }
    const sitemap = new DOMParser({ onError() {} }).parseFromString(
        readFileSync(sitemapPath, "utf8"),
        "application/xml",
    );
    const pairs: Array<[string, string]> = [];
    for (const loc of Array.from(sitemap.getElementsByTagNameNS(SITEMAP_NS, "loc"))) {
        const raw = (loc.textContent ?? "").trim();
        if (!raw) continue;
        const pathname = new URL(raw).pathname;
        const file = resolveLocalHtml(distDir, pathname);
        if (!file) {
            throw new Error(`seo-fingerprints: sitemap pathname has no local HTML: ${pathname}`);
        }
        pairs.push([pathname, computeSeoFingerprint(readFileSync(file, "utf8"))]);
    }
    pairs.sort((a, b) => a[0].localeCompare(b[0], "en"));
    return { schema: 1, pages: Object.fromEntries(pairs) };
}

export function seoFingerprintsPlugin(): Plugin {
    let distDir = resolve("dist");
    return {
        name: "everydashcam-seo-fingerprints",
        apply: "build",
        configResolved(config) {
            distDir = resolve(config.root, config.build.outDir);
        },
        closeBundle() {
            const manifest = collectSeoFingerprints(distDir);
            writeFileSync(resolve(distDir, SEO_FINGERPRINTS_FILE), `${JSON.stringify(manifest)}\n`);
        },
    };
}
