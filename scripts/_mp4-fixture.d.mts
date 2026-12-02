export declare function fourCC(value: string): Buffer;
export declare function u32be(value: number): Buffer;
export declare function box(type: string, payload: Uint8Array): Buffer;
export declare function readBoxHeader(
    fd: number,
    offset: number,
    fileSize: number,
): {
    type: string;
    size: number;
    headerSize: number;
} | null;
export declare function u32le(value: number): Buffer;
export declare function findByteOffsets(bytes: Buffer, marker: Uint8Array, end?: number): number[];
export declare function readBoxBytes(fd: number, header: { offset: number; size: number }): Buffer;
export interface BufferBox {
    type: string;
    start: number;
    end: number;
    payloadStart: number;
}
export declare function iterBoxes(buf: Buffer, start: number, end: number): Generator<BufferBox>;
export declare function findBox(buf: Buffer, start: number, end: number, type: string): BufferBox | null;
export declare function walkPath(buf: Buffer, root: BufferBox | null, ...types: string[]): BufferBox | null;
export declare function ensureBinary(name: string): void;
export declare function findFirstChild(
    fd: number,
    parent: { offset: number; size: number; headerSize: number },
    fileSize: number,
    type: string,
): { offset: number; type: string; size: number; headerSize: number } | null;
