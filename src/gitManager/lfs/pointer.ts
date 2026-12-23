/** Identifies one object in a Git LFS store. */
export interface LfsPointer {
    oid: string;
    size: number;
}

/** The LFS specification requires pointer files to be smaller than this. */
export const MAX_POINTER_BYTES = 1024;
const VERSION_LINE = "version https://git-lfs.github.com/spec/v1\n";
const POINTER =
    /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n(?:ext-.*\n)*oid sha256:([0-9a-f]{64})\nsize (\d+)\n?$/;

/** Returns the pointer stored in `data`, or undefined for any other content. */
export function parsePointer(data: ArrayBuffer): LfsPointer | undefined {
    if (data.byteLength >= MAX_POINTER_BYTES) return undefined;
    const [, oid, size] = POINTER.exec(new TextDecoder().decode(data)) ?? [];
    if (oid === undefined || size === undefined) return undefined;
    return { oid, size: Number(size) };
}

/** Formats a pointer byte for byte as `git lfs clean` does. */
export function formatPointer({ oid, size }: LfsPointer): ArrayBuffer {
    return new TextEncoder().encode(
        `${VERSION_LINE}oid sha256:${oid}\nsize ${size}\n`
    ).buffer;
}

export async function sha256(data: ArrayBuffer): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    return Array.from(digest, (byte) =>
        byte.toString(16).padStart(2, "0")
    ).join("");
}
