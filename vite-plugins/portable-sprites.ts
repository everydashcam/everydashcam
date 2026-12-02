import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAP_STYLE_NAMES = ["light", "dark", "la-92", "miami-86", "tuner-04", "neon"] as const;

interface SpriteEntry {
    width: number;
    height: number;
    x: number;
    y: number;
    pixelRatio: number;
    sdf?: boolean;
    content?: number[];
    stretchX?: [number, number][];
    stretchY?: [number, number][];
}

type SpriteAtlas = Record<string, SpriteEntry>;

interface DecodedRgbaPng {
    width: number;
    height: number;
    data: Uint8Array;
}

function paethPredictor(a: number, b: number, c: number): number {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
}

/** Decodes an 8-bit RGBA non-interlaced PNG into raw scanline-free RGBA pixels. */
export function decodeRgbaPng(bytes: Uint8Array): DecodedRgbaPng {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
        throw new Error("invalid PNG signature");
    }
    let width = 0;
    let height = 0;
    let seenIhdr = false;
    let seenIend = false;
    const idatChunks: Buffer[] = [];
    let offset = 8;
    while (offset + 12 <= buf.length) {
        const length = buf.readUInt32BE(offset);
        const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > buf.length) throw new Error(`truncated PNG chunk: ${type}`);
        const expectedCrc = buf.readUInt32BE(dataEnd);
        const actualCrc = crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
        if (actualCrc !== expectedCrc) throw new Error(`PNG CRC mismatch in ${type}`);
        const chunkData = buf.subarray(dataStart, dataEnd);
        if (type === "IHDR") {
            if (length !== 13) throw new Error("invalid IHDR length");
            width = chunkData.readUInt32BE(0);
            height = chunkData.readUInt32BE(4);
            const bitDepth = chunkData[8];
            const colorType = chunkData[9];
            const compression = chunkData[10];
            const filter = chunkData[11];
            const interlace = chunkData[12];
            if (bitDepth !== 8 || colorType !== 6 || compression !== 0 || filter !== 0 || interlace !== 0) {
                throw new Error(`unsupported PNG format: depth=${bitDepth} color=${colorType} interlace=${interlace}`);
            }
            seenIhdr = true;
        } else if (type === "IDAT") {
            idatChunks.push(chunkData);
        } else if (type === "IEND") {
            seenIend = true;
            break;
        }
        offset = dataEnd + 4;
    }
    if (!seenIhdr || !seenIend || width <= 0 || height <= 0) {
        throw new Error("incomplete PNG image");
    }
    const stride = width * 4;
    const raw = inflateSync(Buffer.concat(idatChunks));
    if (raw.length !== height * (stride + 1)) {
        throw new Error("unexpected PNG decompressed byte length");
    }
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        const filterType = raw[y * (stride + 1)]!;
        const srcRow = y * (stride + 1) + 1;
        const dstRow = y * stride;
        const prevRow = (y - 1) * stride;
        for (let i = 0; i < stride; i++) {
            const x = raw[srcRow + i]!;
            const a = i >= 4 ? data[dstRow + i - 4]! : 0;
            const b = y > 0 ? data[prevRow + i]! : 0;
            const c = y > 0 && i >= 4 ? data[prevRow + i - 4]! : 0;
            let value: number;
            switch (filterType) {
                case 0:
                    value = x;
                    break;
                case 1:
                    value = x + a;
                    break;
                case 2:
                    value = x + b;
                    break;
                case 3:
                    value = x + ((a + b) >> 1);
                    break;
                case 4:
                    value = x + paethPredictor(a, b, c);
                    break;
                default:
                    throw new Error(`unknown PNG filter type: ${filterType}`);
            }
            data[dstRow + i] = value & 0xff;
        }
    }
    return { width, height, data };
}

function pngChunk(type: string, data: Buffer): Buffer {
    const typeBuf = Buffer.from(type, "ascii");
    const lengthBuf = Buffer.alloc(4);
    lengthBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([lengthBuf, typeBuf, data, crcBuf]);
}

/** Encodes raw 8-bit RGBA pixels as a lossless PNG using per-row adaptive filtering. */
export function encodeRgbaPng(image: DecodedRgbaPng): Buffer {
    const { width, height, data } = image;
    const stride = width * 4;
    if (data.length !== width * height * 4) throw new Error("RGBA buffer size mismatch");
    const filtered = Buffer.alloc(height * (stride + 1));
    const candidates = Array.from({ length: 5 }, () => new Uint8Array(stride));
    for (let y = 0; y < height; y++) {
        const row = y * stride;
        const prev = (y - 1) * stride;
        let bestType = 0;
        let bestScore = Number.POSITIVE_INFINITY;
        for (let type = 0; type < 5; type++) {
            const candidate = candidates[type]!;
            let score = 0;
            for (let i = 0; i < stride; i++) {
                const x = data[row + i]!;
                const a = i >= 4 ? data[row + i - 4]! : 0;
                const b = y > 0 ? data[prev + i]! : 0;
                const c = y > 0 && i >= 4 ? data[prev + i - 4]! : 0;
                let diff: number;
                switch (type) {
                    case 0:
                        diff = x;
                        break;
                    case 1:
                        diff = (x - a) & 0xff;
                        break;
                    case 2:
                        diff = (x - b) & 0xff;
                        break;
                    case 3:
                        diff = (x - ((a + b) >> 1)) & 0xff;
                        break;
                    default:
                        diff = (x - paethPredictor(a, b, c)) & 0xff;
                        break;
                }
                candidate[i] = diff;
                score += diff < 128 ? diff : 256 - diff;
            }
            if (score < bestScore) {
                bestScore = score;
                bestType = type;
            }
        }
        const dst = y * (stride + 1);
        filtered[dst] = bestType;
        filtered.set(candidates[bestType]!, dst + 1);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // 8-bit depth
    ihdr[9] = 6; // RGBA
    const compressed = deflateSync(filtered, { level: 9 });
    return Buffer.concat([
        PNG_SIGNATURE,
        pngChunk("IHDR", ihdr),
        pngChunk("IDAT", compressed),
        pngChunk("IEND", Buffer.alloc(0)),
    ]);
}

function collectExpressionStrings(value: unknown, out: Set<string>): void {
    if (typeof value === "string") {
        if (value.length > 0) out.add(value);
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value) collectExpressionStrings(item, out);
    }
}

/**
 * Collects every sprite key from `atlas` that any bundled map style can request:
 * literal icon-image / *-pattern names plus dynamic road-shield keys (`<prefix>_<digit>`).
 */
export function collectUsedSpriteKeys(atlas: Readonly<SpriteAtlas>, styles: readonly unknown[]): string[] {
    const literalNames = new Set<string>();
    let hasDynamicShieldExpression = false;
    for (const style of styles) {
        if (!style || typeof style !== "object") continue;
        const layers = (style as { layers?: unknown }).layers;
        if (!Array.isArray(layers)) continue;
        for (const layer of layers) {
            if (!layer || typeof layer !== "object") continue;
            const layout = (layer as { layout?: Record<string, unknown> }).layout;
            const paint = (layer as { paint?: Record<string, unknown> }).paint;
            if (layout && "icon-image" in layout) {
                const expr = layout["icon-image"];
                collectExpressionStrings(expr, literalNames);
                if (JSON.stringify(expr).includes("ref_length")) hasDynamicShieldExpression = true;
            }
            for (const props of [layout, paint]) {
                if (!props) continue;
                for (const [key, val] of Object.entries(props)) {
                    if (key.endsWith("-pattern")) collectExpressionStrings(val, literalNames);
                }
            }
        }
    }
    const keys = Object.keys(atlas)
        .filter((key) => literalNames.has(key) || (hasDynamicShieldExpression && /_[1-9]$/.test(key)))
        .sort();
    if (!keys.length) throw new Error("no map sprite keys matched bundled styles");
    return keys;
}

/** Repacks only `selectedKeys` from an atlas + PNG into a compact, pixel-identical sprite pair. */
export function trimSpriteSheet(
    atlas: Readonly<SpriteAtlas>,
    pngBytes: Uint8Array,
    selectedKeys: readonly string[],
): { atlas: SpriteAtlas; png: Buffer } {
    const source = decodeRgbaPng(pngBytes);
    const items = selectedKeys.map((key) => {
        const entry = atlas[key];
        if (!entry) throw new Error(`missing sprite key: ${key}`);
        return { key, entry };
    });
    // Sort tallest-first for tight shelf packing.
    items.sort(
        (a, b) => b.entry.height - a.entry.height || b.entry.width - a.entry.width || a.key.localeCompare(b.key),
    );
    const totalArea = items.reduce((sum, item) => sum + item.entry.width * item.entry.height, 0);
    const maxItemWidth = Math.max(...items.map((item) => item.entry.width));
    const targetWidth = Math.max(maxItemWidth, Math.ceil(Math.sqrt(totalArea) * 1.15));

    const placements: Array<{ key: string; entry: SpriteEntry; x: number; y: number }> = [];
    let cursorX = 0;
    let cursorY = 0;
    let shelfHeight = 0;
    let usedWidth = 0;
    for (const { key, entry } of items) {
        if (cursorX > 0 && cursorX + entry.width > targetWidth) {
            cursorX = 0;
            cursorY += shelfHeight;
            shelfHeight = 0;
        }
        placements.push({ key, entry, x: cursorX, y: cursorY });
        cursorX += entry.width;
        if (cursorX > usedWidth) usedWidth = cursorX;
        if (entry.height > shelfHeight) shelfHeight = entry.height;
    }
    const outWidth = usedWidth;
    const outHeight = cursorY + shelfHeight;
    const outData = new Uint8Array(outWidth * outHeight * 4);
    const nextAtlas: SpriteAtlas = {};

    for (const { key, entry, x, y } of placements) {
        for (let row = 0; row < entry.height; row++) {
            const srcStart = ((entry.y + row) * source.width + entry.x) * 4;
            const dstStart = ((y + row) * outWidth + x) * 4;
            outData.set(source.data.subarray(srcStart, srcStart + entry.width * 4), dstStart);
        }
        nextAtlas[key] = { ...entry, x, y };
    }
    // Keep JSON keys deterministic.
    const sortedAtlas: SpriteAtlas = {};
    for (const key of Object.keys(nextAtlas).sort()) sortedAtlas[key] = nextAtlas[key]!;
    return { atlas: sortedAtlas, png: encodeRgbaPng({ width: outWidth, height: outHeight, data: outData }) };
}

/** Builds trimmed 1x and @2x sprite assets for portable builds from public/styles/. */
export function buildPortableMapAssets(publicDir = resolve("public")): Record<string, string> {
    const styles = MAP_STYLE_NAMES.map((name) =>
        JSON.parse(readFileSync(resolve(publicDir, `styles/${name}.json`), "utf8")),
    );
    const assets: Record<string, string> = {};
    for (const scale of ["", "@2x"] as const) {
        const atlas = JSON.parse(
            readFileSync(resolve(publicDir, `styles/sprite/sprite${scale}.json`), "utf8"),
        ) as SpriteAtlas;
        const png = readFileSync(resolve(publicDir, `styles/sprite/sprite${scale}.png`));
        const usedKeys = collectUsedSpriteKeys(atlas, styles);
        const trimmed = trimSpriteSheet(atlas, png, usedKeys);
        const jsonBytes = Buffer.from(JSON.stringify(trimmed.atlas), "utf8");
        assets[`dcasset://assets/sprite${scale}.json`] = `data:application/json;base64,${jsonBytes.toString("base64")}`;
        assets[`dcasset://assets/sprite${scale}.png`] = `data:image/png;base64,${trimmed.png.toString("base64")}`;
    }
    return assets;
}
