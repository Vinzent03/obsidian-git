import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { createServer } from "http";
import type { AddressInfo } from "net";
import type { RequestUrlParam } from "obsidian";

export const CREDENTIALS = { username: "user", password: "tökén" };
const AUTHORIZATION = `Basic ${Buffer.from("user:tökén").toString("base64")}`;

export interface LfsServer {
    url: string;
    objects: Map<string, Buffer>;
    /** Number of LFS requests so far. */
    requests: number;
    failUploads: boolean;
    cleanup(): void;
}

/** Serves the repositories in `root` over HTTP, with Git LFS. */
export async function startLfsServer(root: string): Promise<LfsServer> {
    const http = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            const body = Buffer.concat(chunks);
            const { pathname, search } = new URL(request.url!, server.url);
            const reply = (status: number, data?: string | Buffer) =>
                response.writeHead(status).end(data);

            if (pathname.startsWith("/objects/")) {
                server.requests++;
                const oid = pathname.slice("/objects/".length);
                // Storage behind LFS rejects a second kind of authentication.
                if (request.headers.authorization) return reply(400);
                if (request.method !== "PUT") {
                    return reply(200, server.objects.get(oid));
                }
                const hash = createHash("sha256").update(body).digest("hex");
                if (hash !== oid || server.failUploads) return reply(500);
                server.objects.set(oid, body);
                return reply(200);
            }
            if (request.headers.authorization !== AUTHORIZATION) {
                return reply(401);
            }
            if (pathname.endsWith("/info/lfs/objects/batch")) {
                server.requests++;
                const { operation, objects } = JSON.parse(body.toString()) as {
                    operation: string;
                    objects: { oid: string }[];
                };
                const oid = objects[0]!.oid;
                const isNeeded =
                    (operation === "download") === server.objects.has(oid);
                const action = { href: `${server.url}/objects/${oid}` };
                const actions = isNeeded ? { [operation]: action } : {};
                return reply(200, JSON.stringify({ objects: [{ actions }] }));
            }

            const { stdout } = spawnSync("git", ["http-backend"], {
                input: body,
                env: {
                    ...process.env,
                    GIT_PROJECT_ROOT: root,
                    GIT_HTTP_EXPORT_ALL: "1",
                    PATH_INFO: pathname,
                    QUERY_STRING: search.slice(1),
                    REQUEST_METHOD: request.method,
                    CONTENT_TYPE: request.headers["content-type"] ?? "",
                    REMOTE_USER: "user",
                },
            });
            const end = stdout.indexOf("\r\n\r\n");
            const headers = stdout.subarray(0, end).toString();
            const status = /^Status: (\d+)/m.exec(headers)?.[1] ?? "200";
            return reply(Number(status), stdout.subarray(end + 4));
        });
    });
    await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
    const server: LfsServer = {
        url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
        objects: new Map(),
        requests: 0,
        failUploads: false,
        cleanup: () => {
            http.closeAllConnections();
            http.close();
        },
    };
    return server;
}

/** Obsidian's `requestUrl` on top of Node's `fetch`. */
export async function requestUrlWithFetch(request: RequestUrlParam) {
    const response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
    });
    const arrayBuffer = await response.arrayBuffer();
    return {
        status: response.status,
        headers: {},
        arrayBuffer,
        get json(): unknown {
            const text = new TextDecoder().decode(arrayBuffer);
            return JSON.parse(text) as unknown;
        },
    };
}
