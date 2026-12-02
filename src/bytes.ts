// Tiny byte-buffer helpers shared across the write paths (ISOBMFF box writer
// in src/export/iso-write.ts and the GPMF packer in src/parsers/internal).
// Kept dependency-free so either layer can import it without a cycle.

/** Concatenates Uint8Array parts into a single buffer, preserving order. */
export function concat(parts: Uint8Array[]): Uint8Array {
    let total = 0;
    for (const p of parts) total += p.byteLength;
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
    }
    return out;
}

/** Single unsigned byte. */
export function u8(v: number): Uint8Array {
    return new Uint8Array([v & 0xff]);
}

/** Big-endian 16-bit unsigned integer. */
export function u16(v: number): Uint8Array {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, false);
    return b;
}

/** Big-endian 32-bit unsigned integer. */
export function u32(v: number): Uint8Array {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, false);
    return b;
}
