import { requestUrl, type RequestUrlParam } from "obsidian";
import { sha256, type LfsPointer } from "./pointer";

const MEDIA_TYPE = "application/vnd.git-lfs+json";
/** The platform sets these itself, and requests fail if they are passed on. */
const FORBIDDEN_HEADER = /^(host|content-length|transfer-encoding)$/i;

type Operation = "download" | "upload";

interface LfsAction {
    href: string;
    header?: Record<string, string>;
}

interface LfsObject {
    actions?: Partial<Record<Operation | "verify", LfsAction>>;
    error?: { message: string };
}

export interface LfsEndpoint {
    url: string;
    /** Value of the `Authorization` header for the batch API. */
    authorization?: string;
}

export class LfsError extends Error {
    constructor(message: string) {
        super(`Git LFS: ${message}`);
        this.name = "LfsError";
    }
}

export class LfsClient {
    constructor(private readonly getEndpoint: () => Promise<LfsEndpoint>) {}

    async download(pointer: LfsPointer): Promise<ArrayBuffer> {
        const { download } = await this.requestActions("download", pointer);
        if (!download) {
            throw new LfsError(`the server has no object ${pointer.oid}.`);
        }
        const { arrayBuffer } = await transfer("download", download);
        if ((await sha256(arrayBuffer)) !== pointer.oid) {
            throw new LfsError(`the download of ${pointer.oid} is damaged.`);
        }
        return arrayBuffer;
    }

    async upload(pointer: LfsPointer, data: ArrayBuffer): Promise<void> {
        const actions = await this.requestActions("upload", pointer);
        // No upload action means that the server already has the object.
        if (actions.upload) {
            await transfer("upload", actions.upload, {
                method: "PUT",
                contentType: "application/octet-stream",
                body: data,
            });
        }
        if (actions.verify) {
            await transfer("upload", actions.verify, {
                method: "POST",
                contentType: MEDIA_TYPE,
                headers: { Accept: MEDIA_TYPE },
                body: JSON.stringify(pointer),
            });
        }
    }

    private async requestActions(
        operation: Operation,
        pointer: LfsPointer
    ): Promise<NonNullable<LfsObject["actions"]>> {
        const { url, authorization } = await this.getEndpoint();
        const response = await requestUrl({
            url: `${url}/objects/batch`,
            method: "POST",
            contentType: MEDIA_TYPE,
            headers: {
                Accept: MEDIA_TYPE,
                ...(authorization ? { Authorization: authorization } : {}),
            },
            body: JSON.stringify({
                operation,
                transfers: ["basic"],
                objects: [pointer],
            }),
            throw: false,
        });
        // GitHub answers 404 to hide repositories that a token can't read.
        if ([401, 403, 404].includes(response.status)) {
            throw new LfsError(
                authorization
                    ? `the server refused the username or the token (status ${response.status}). The token needs access to this repository's contents.`
                    : "not signed in. Run the Pull command and enter your username and access token, or add them under Identity in the plugin's settings."
            );
        }
        assertSuccess(operation, response.status);
        const [object] = (response.json as { objects: LfsObject[] }).objects;
        if (object?.error) throw new LfsError(object.error.message);
        return object?.actions ?? {};
    }
}

async function transfer(
    operation: Operation,
    { href, header = {} }: LfsAction,
    params: Omit<RequestUrlParam, "url"> = {}
) {
    const headers = Object.entries(header).filter(
        ([name]) => !FORBIDDEN_HEADER.test(name)
    );
    const response = await requestUrl({
        ...params,
        url: href,
        headers: { ...params.headers, ...Object.fromEntries(headers) },
        throw: false,
    });
    assertSuccess(operation, response.status);
    return response;
}

function assertSuccess(operation: Operation, status: number): void {
    if (status < 200 || status >= 300) {
        throw new LfsError(`the ${operation} failed with status ${status}.`);
    }
}
