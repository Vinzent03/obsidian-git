import { spawn } from "child_process";
import { writeFileSync } from "fs";
import type { AddressInfo } from "net";
import { createServer, type Server } from "http";
import path from "path";
import { simpleGit } from "simple-git";

export type GitHttpServer = {
    url: string;
    receivePackBodySizes: number[];
    cleanup(): Promise<void>;
};

async function gitHttpBackendPath(): Promise<string> {
    const execPath = (await simpleGit().raw(["--exec-path"])).trim();
    const executable =
        process.platform === "win32"
            ? "git-http-backend.exe"
            : "git-http-backend";
    return path.join(execPath, executable);
}

function parseCgiOutput(output: Buffer): {
    status: number;
    headers: Record<string, string | string[]>;
    body: Buffer;
} {
    const separator = output.includes("\r\n\r\n") ? "\r\n\r\n" : "\n\n";
    const separatorIndex = output.indexOf(separator);
    if (separatorIndex < 0) {
        return { status: 500, headers: {}, body: output };
    }

    const head = output.subarray(0, separatorIndex).toString("latin1");
    const body = output.subarray(separatorIndex + separator.length);
    let status = 200;
    const headers: Record<string, string | string[]> = {};
    for (const line of head.replace(/\r/g, "").split("\n")) {
        const separator = line.indexOf(":");
        if (separator < 0) continue;
        const name = line.slice(0, separator).trim();
        const value = line.slice(separator + 1).trim();
        if (name.toLowerCase() === "status") {
            status = Number(value.split(/\s+/)[0]);
            continue;
        }
        const existing = headers[name];
        if (existing === undefined) {
            headers[name] = value;
        } else if (Array.isArray(existing)) {
            existing.push(value);
        } else {
            headers[name] = [existing, value];
        }
    }
    return { status, headers, body };
}

async function runGitHttpBackend({
    backend,
    projectRoot,
    requestPath,
    method,
    query,
    contentType,
    body,
}: {
    backend: string;
    projectRoot: string;
    requestPath: string;
    method: string;
    query: string;
    contentType: string;
    body: Buffer;
}): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const child = spawn(backend, [], {
            env: {
                ...process.env,
                GIT_PROJECT_ROOT: projectRoot,
                GIT_HTTP_EXPORT_ALL: "1",
                PATH_INFO: requestPath,
                REQUEST_METHOD: method,
                QUERY_STRING: query,
                CONTENT_TYPE: contentType,
                CONTENT_LENGTH: `${body.byteLength}`,
                REMOTE_ADDR: "127.0.0.1",
                SERVER_PROTOCOL: "HTTP/1.1",
                REQUEST_URI: query ? `${requestPath}?${query}` : requestPath,
            },
        });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
        child.on("error", reject);
        child.on("close", (code) => {
            if (code === 0) {
                resolve(Buffer.concat(stdout));
            } else {
                reject(
                    new Error(
                        `git-http-backend exited with ${code}: ${Buffer.concat(stderr).toString()}`
                    )
                );
            }
        });
        child.stdin.end(body);
    });
}

/** Serves a repository root through git-http-backend and records push upload sizes. */
export async function createGitHttpServer({
    projectRoot,
    bareRepository,
}: {
    projectRoot: string;
    bareRepository: string;
}): Promise<GitHttpServer> {
    await simpleGit({
        baseDir: bareRepository,
        allowConfig: ["http.receivepack"],
    }).raw(["config", "http.receivepack", "true"]);
    writeFileSync(path.join(bareRepository, "git-daemon-export-ok"), "");
    const backend = await gitHttpBackendPath();
    const receivePackBodySizes: number[] = [];

    const server: Server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            void (async () => {
                const body = Buffer.concat(chunks);
                const url = new URL(request.url ?? "/", "http://localhost");
                if (
                    request.method === "POST" &&
                    url.pathname.endsWith("/git-receive-pack")
                ) {
                    receivePackBodySizes.push(body.byteLength);
                }
                const cgiOutput = await runGitHttpBackend({
                    backend,
                    projectRoot,
                    requestPath: url.pathname,
                    method: request.method ?? "GET",
                    query: url.search.slice(1),
                    contentType: request.headers["content-type"] ?? "",
                    body,
                });
                const parsed = parseCgiOutput(cgiOutput);
                response.writeHead(parsed.status, parsed.headers);
                response.end(parsed.body);
            })().catch((error) => {
                response.writeHead(500);
                response.end(String(error));
            });
        });
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;

    return {
        url: `http://127.0.0.1:${address.port}`,
        receivePackBodySizes,
        cleanup: () =>
            new Promise((resolve) => {
                server.closeAllConnections?.();
                server.close(() => resolve());
            }),
    };
}
