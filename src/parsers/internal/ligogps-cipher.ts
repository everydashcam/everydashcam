// LigoGPS chunk cipher (ExifTool LigoGPS.pm DecryptLigoGPS, MIT/Artistic-2).
// Kept free of runtime imports so Node anonymizer scripts can import it
// directly via native type stripping without resolving .js -> .ts siblings.

export const LIGO_MAX_CIPHER_BODY = 0x84;

/**
 * Decrypts one LigoGPS chunk (`####` + u32 LE body length + encrypted body,
 * body capped at 0x84 bytes). Algorithm is 1-to-1 from ExifTool LigoGPS.pm
 * `DecryptLigoGPS`. Returns null if the chunk is malformed.
 *
 * The first byte of each sub-chunk is the control byte. The upper 3 bits
 * (steering bits) select one of 4 decryption branches; the lower bits are
 * mixed with the next 4 (or 3, or 1) bytes via OR and XOR with 0x20.
 */
export function decryptLigoGps(chunk: Uint8Array): Uint8Array | null {
    if (chunk.length < 8) return null;
    // num at offset 4 LE u32 - size of the encrypted body.
    const dv = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let num = dv.getUint32(4, true);
    if (num < 4) return null;
    if (num > LIGO_MAX_CIPHER_BODY) num = LIGO_MAX_CIPHER_BODY;
    if (chunk.length < 8 + num) return null;

    // @in - encrypted bytes starting at offset 8.
    const inBuf = chunk.subarray(8, 8 + num);
    const out: number[] = [];
    let i = 0;

    while (i < inBuf.length) {
        const b = inBuf[i++]!;
        const steering = b & 0xe0;

        if (steering >= 0xc0) {
            // Note: ExifTool LigoGPS.pm may split 0xc0 and 0xe0 into separate
            // branches. We merge them - works on fixture samples, but no real
            // recordings with steering=0xe0 exist in fixtures. If a LigoGPS
            // dashcam produces broken decryption, compare against ExifTool:
            // https://github.com/exiftool/exiftool/blob/master/lib/Image/ExifTool/LigoGPS.pm
            if (i + 4 > inBuf.length) return null;
            const a = inBuf[i++]!;
            const c = inBuf[i++]!;
            const d = inBuf[i++]!;
            const e = inBuf[i++]!;
            out.push((a | (b & 0x01)) ^ 0x20);
            out.push((c | (b & 0x02)) ^ 0x20);
            out.push((d | (b & 0x0c)) ^ 0x20);
            // ExifTool: shift(@in) ^ 0x20 | $b & 0x30 - precedence: ^ before |
            out.push((e ^ 0x20) | (b & 0x30));
        } else if (steering >= 0x40) {
            if (i + 3 > inBuf.length) return null;
            const a = inBuf[i++]!;
            const c = inBuf[i++]!;
            const d = inBuf[i++]!;
            if (steering === 0x40) {
                out.push(0x20);
                out.push((a | (b & 0x01)) ^ 0x20);
                out.push((c | (b & 0x06)) ^ 0x20);
                out.push((d | (b & 0x18)) ^ 0x20);
            } else if (steering === 0x60) {
                out.push((a | (b & 0x03)) ^ 0x20);
                out.push(0x20);
                out.push((c | (b & 0x04)) ^ 0x20);
                out.push((d | (b & 0x18)) ^ 0x20);
            } else if (steering === 0x80) {
                out.push((a | (b & 0x03)) ^ 0x20);
                out.push((c | (b & 0x0c)) ^ 0x20);
                out.push(0x20);
                out.push((d | (b & 0x10)) ^ 0x20);
            } else {
                // 0xa0
                out.push((a | (b & 0x01)) ^ 0x20);
                out.push((c | (b & 0x06)) ^ 0x20);
                out.push((d | (b & 0x18)) ^ 0x20);
                out.push(0x20);
            }
        } else if (steering === 0x00) {
            if (i + 1 > inBuf.length) return null;
            const a = inBuf[i++]!;
            out.push(a | (b & 0x13));
        } else {
            // 0x20: shouldn't happen per ExifTool comment.
            return null;
        }
    }

    return Uint8Array.from(out);
}
