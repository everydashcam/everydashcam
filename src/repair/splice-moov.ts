/**
 * Builds a zero-copy patched File by splicing constant-size `patchedMoov` bytes
 * over `[moovFileStart, moovFileEnd)`. Only the moov copy (tens of KB) is
 * materialized; the surrounding mdat stays a lazy `file.slice()` reference, and
 * every byte offset outside moov remains valid.
 */
export function spliceRepairedMoov(
    file: File,
    moovFileStart: number,
    moovFileEnd: number,
    patchedMoov: Uint8Array,
): File {
    const patchedBlob = new Blob(
        [file.slice(0, moovFileStart), patchedMoov as unknown as BlobPart, file.slice(moovFileEnd)],
        { type: file.type },
    );
    return new File([patchedBlob], file.name, { type: file.type, lastModified: file.lastModified });
}
