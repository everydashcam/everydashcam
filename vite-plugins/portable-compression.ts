import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";
import { rolldown } from "rolldown";
import type { I18nKey } from "../src/i18n/keys.js";
import { crc32Hex, encodeBase122 } from "../src/portable/payload-codec.mjs";
import { escapeAttr, escapeText } from "./html-utils.js";

interface CompressionOptions {
    locale: string;
    version: string;
    fullVersionUrl: string;
    faviconDataUrl: string;
    csp: string;
    dictionary: Record<I18nKey, string>;
}

let cachedBootstrapPromise: Promise<string> | null = null;
let cachedBrandMarkCss: string | null = null;

function buildPortableBrandMarkCss(): string {
    if (!cachedBrandMarkCss) {
        const fontDataUrl = `data:font/woff2;base64,${readFileSync(resolve("public/fonts/chakra-petch-700-latin.woff2")).toString("base64")}`;
        const raw = readFileSync(resolve("public/brand-mark.css"), "utf8");
        const interactiveStart = raw.indexOf(".edc-mark--interactive");
        const staticPart = interactiveStart >= 0 ? raw.slice(0, interactiveStart) : raw;
        cachedBrandMarkCss = staticPart
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/url\((["']?)\/fonts\/chakra-petch-700-latin\.woff2\1\)/g, `url("${fontDataUrl}")`)
            .replace(/\s+/g, " ")
            .replace(/\s*([{}:;,])\s*/g, "$1")
            .replace(/;}/g, "}")
            .trim();
    }
    return cachedBrandMarkCss;
}

async function buildPortableBootstrap(): Promise<string> {
    if (!cachedBootstrapPromise) {
        cachedBootstrapPromise = (async () => {
            const bundle = await rolldown({
                input: resolve("src/portable/bootstrap.ts"),
            });
            try {
                const { output } = await bundle.generate({
                    format: "es",
                    minify: true,
                    codeSplitting: false,
                });
                const entry = output.find((chunk) => chunk.type === "chunk");
                if (entry?.type !== "chunk") throw new Error("portable bootstrap bundle produced no chunk");
                return entry.code.replace(/<\/script/gi, "<\\/script");
            } finally {
                await bundle.close();
            }
        })();
    }
    return cachedBootstrapPromise;
}

export async function compressPortableHtml(html: string, options: CompressionOptions): Promise<string> {
    const bootstrap = await buildPortableBootstrap();
    const hash = createHash("sha256").update(bootstrap).digest("base64");
    const csp = options.csp.replace("script-src blob:", `script-src blob: 'sha256-${hash}'`);
    const rawBytes = Buffer.from(html, "utf8");
    // 8 MiB window deduplicates shared code across inline workers and the main bundle
    // while keeping browser decompression memory bounded (~8-9 MiB output buffer).
    const compressed = zstdCompressSync(rawBytes, {
        params: {
            [zlibConstants.ZSTD_c_compressionLevel]: 19,
            [zlibConstants.ZSTD_c_windowLog]: 23,
            [zlibConstants.ZSTD_c_checksumFlag]: 1,
        },
    });
    const integrity = `${crc32Hex(compressed)}-${crc32Hex(rawBytes)}`;
    const payload = encodeBase122(compressed);
    const dict = options.dictionary;
    // Replacing documentElement can skip Chromium's favicon discovery; keep the
    // same icon in the initial shell and the restored application.
    const favicon = `<link rel="icon" href="${escapeAttr(options.faviconDataUrl)}">`;
    // Rendered without JavaScript by macOS Finder thumbnails / Quick Look and
    // Windows Preview Pane, so the startup shell doubles as a branded cover card.
    const coverSvg =
        `<svg class="dc-cover-art" viewBox="0 0 480 180" width="480" height="180" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">` +
        `<defs>` +
        `<linearGradient id="dc-r" x1="0%" y1="55%" x2="100%" y2="35%">` +
        `<stop offset="0%" stop-color="#1aa7ec"/>` +
        `<stop offset="28%" stop-color="#1fa463"/>` +
        `<stop offset="56%" stop-color="#f5c518"/>` +
        `<stop offset="82%" stop-color="#ff9000"/>` +
        `<stop offset="100%" stop-color="#e5102b"/>` +
        `</linearGradient>` +
        `<radialGradient id="dc-g" cx="50%" cy="50%" r="48%">` +
        `<stop offset="0%" stop-color="#ff9000" stop-opacity=".28"/>` +
        `<stop offset="100%" stop-color="#ff9000" stop-opacity="0"/>` +
        `</radialGradient>` +
        `</defs>` +
        `<rect width="480" height="180" fill="#12110e"/>` +
        `<path d="M0 45H480M0 90H480M0 135H480M80 0V180M160 0V180M240 0V180M320 0V180M400 0V180" stroke="#ffffff" stroke-opacity=".05" stroke-width="1"/>` +
        `<rect width="480" height="180" fill="url(#dc-g)"/>` +
        `<path d="M26 146C78 144 92 78 148 82C198 86 212 132 272 114C328 98 352 46 452 42" fill="none" stroke="#090807" stroke-width="11" stroke-linecap="round"/>` +
        `<path d="M26 146C78 144 92 78 148 82C198 86 212 132 272 114C328 98 352 46 452 42" fill="none" stroke="url(#dc-r)" stroke-width="5.5" stroke-linecap="round"/>` +
        `<circle cx="26" cy="146" r="6" fill="#1aa7ec" stroke="#12110e" stroke-width="2.5"/>` +
        `<circle cx="452" cy="42" r="6" fill="#e5102b" stroke="#12110e" stroke-width="2.5"/>` +
        `<g transform="translate(188 38)">` +
        `<rect width="104" height="104" rx="24" fill="#14120f" stroke="#3a352e" stroke-width="2"/>` +
        `<rect x="13" y="29" width="22" height="46" rx="6" fill="#2a2621"/>` +
        `<rect x="41" y="29" width="22" height="46" rx="6" fill="#2a2621"/>` +
        `<rect x="69" y="29" width="22" height="46" rx="6" fill="#ff9000"/>` +
        `</g>` +
        `</svg>`;
    const drums = ["E", "V", "E", "R", "Y"]
        .map(
            (letter) =>
                `<span class="edc-mark__drum"><span class="edc-mark__column"><span class="edc-mark__letter">${letter}</span></span></span>`,
        )
        .join("");
    const brandMarkCss = buildPortableBrandMarkCss();
    const shellStyle =
        `${brandMarkCss}` +
        `:root{color-scheme:light dark;--bg:#eae7e0;--card:#fff;--fg:#0e0e0e;--fg-dim:#5c574b;--border:#dcd8cd;--pill:#f5f4f1;--accent:#ff9000;--accent-ink:#944b00;--accent-soft:rgba(255,144,0,.14);--err:#c9182b;--shadow:0 20px 50px rgba(14,14,14,.12)}` +
        `@media(prefers-color-scheme:dark){:root{--bg:#090908;--card:#151412;--fg:#f5f4f1;--fg-dim:#9e9a90;--border:#2a2824;--pill:#211f1b;--accent-ink:#ffaa33;--accent-soft:rgba(255,144,0,.18);--err:#ff6470;--shadow:0 24px 60px rgba(0,0,0,.6)}}` +
        `*{box-sizing:border-box}` +
        `body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;padding:24px;background:radial-gradient(ellipse 80% 50% at 50% 0%,var(--accent-soft),transparent 70%),var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}` +
        `#dc-portable-startup{width:100%;max-width:30rem;overflow:hidden;border:1px solid var(--border);border-radius:16px;background:var(--card);box-shadow:var(--shadow);text-align:center}` +
        `.dc-cover-art{display:block;width:100%;height:auto;border-bottom:1px solid var(--border)}` +
        `.dc-cover-body{padding:24px 28px 28px}` +
        `.dc-pills{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px;margin:0 0 14px}` +
        `.dc-pill{display:inline-flex;align-items:center;padding:3px 9px;border-radius:999px;border:1px solid var(--border);background:var(--pill);color:var(--fg-dim);font:600 11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.03em}` +
        `.dc-pill--accent{border-color:transparent;background:var(--accent-soft);color:var(--accent-ink);font-family:inherit;letter-spacing:.02em}` +
        `#dc-portable-startup h1{margin:0 0 18px;line-height:1}` +
        `#dc-portable-status,noscript p{margin:0;color:var(--fg-dim);font-size:14px}` +
        `html[data-portable-state="error"] #dc-portable-status{color:var(--err);font-weight:600}` +
        `#dc-portable-full-version{display:inline-block;margin-top:20px;padding:9px 18px;border:1px solid var(--border);border-radius:8px;background:var(--pill);color:var(--fg);font-size:14px;font-weight:600;text-decoration:none}` +
        `#dc-portable-full-version:hover{border-color:var(--accent)}` +
        `#dc-portable-full-version:focus-visible{outline:2px solid var(--accent);outline-offset:3px}` +
        `@media(max-width:420px){body{padding:14px}.dc-cover-body{padding:20px 18px 22px}.edc-mark{--edc-drum-height:24px;--edc-drum-width:20px;--edc-letter-size:19px;--edc-word-size:21px}}`;
    return (
        `<!doctype html><html lang="${escapeAttr(options.locale)}" class="is-loading" data-edition="portable" data-portable-state="loading">` +
        `<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeAttr(csp)}">` +
        `<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">` +
        `<meta name="robots" content="noindex,nofollow"><title>everydashcam — ${escapeText(dict["portable.label"])}</title>${favicon}<style>${shellStyle}</style></head>` +
        `<body><main id="dc-portable-startup">${coverSvg}<div class="dc-cover-body">` +
        `<div class="dc-pills"><span class="dc-pill dc-pill--accent">${escapeText(dict["portable.label"])}</span>` +
        `<span class="dc-pill">${escapeText(options.version)}</span>` +
        `<span class="dc-pill">${escapeText(options.locale.toUpperCase())}</span></div>` +
        `<h1><span class="edc-mark" role="img" aria-label="everydashcam"><span class="edc-mark__drums" aria-hidden="true">${drums}</span><span class="edc-mark__word" aria-hidden="true">DASHCAM</span></span></h1>` +
        `<p id="dc-portable-status" role="status" data-unsupported="${escapeAttr(dict["portable.startupUnsupported"])}" data-failed="${escapeAttr(dict["portable.startupFailed"])}">${escapeText(dict["portable.loading"])}</p>` +
        `<noscript><style>#dc-portable-status{display:none}</style><p>${escapeText(dict["portable.javascriptRequired"])}</p></noscript>` +
        `<a id="dc-portable-full-version" href="${escapeAttr(options.fullVersionUrl)}" target="_blank" rel="noopener noreferrer">${escapeText(dict["portable.fullVersion"])}</a>` +
        `</div></main>` +
        `<script id="dc-portable-payload" type="application/zstd+base122" data-integrity="${integrity}">${payload}</script>` +
        `<script type="module">${bootstrap}</script></body></html>`
    );
}
