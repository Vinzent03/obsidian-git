import { TFile, type Vault } from "obsidian";
import type ObsidianGit from "../../main";
import { LfsAttributes } from "./attributes";
import { LfsClient, type LfsEndpoint } from "./client";
import {
    formatPointer,
    MAX_POINTER_BYTES,
    parsePointer,
    sha256,
    type LfsPointer,
} from "./pointer";

interface CleanedFile {
    mtime: number;
    pointer: LfsPointer;
    /** Whether the content is on the server or waiting for the next push. */
    isStored: boolean;
}

/**
 * Git LFS for isomorphic-git, which has no filters. The file adapter passes
 * working tree reads through `clean`, so that Git only ever sees pointers.
 * Paths are relative to the vault.
 */
export class Lfs {
    private readonly attributes: LfsAttributes;
    private readonly client: LfsClient;
    /** Saves reading and hashing large files again while they don't change. */
    private readonly cleaned = new Map<string, CleanedFile>();
    private lastRead: Promise<unknown> = Promise.resolve();
    private isStaging = false;
    private recovery: Promise<void> | undefined;

    constructor(
        private readonly vault: Vault,
        private readonly plugin: ObsidianGit,
        getEndpoint: () => Promise<LfsEndpoint>
    ) {
        this.client = new LfsClient(getEndpoint);
        this.attributes = new LfsAttributes(async (repoPath) => {
            const path = this.plugin.gitManager.getRelativeVaultPath(repoPath);
            return (await this.vault.adapter.exists(path))
                ? this.vault.adapter.read(path)
                : undefined;
        });
    }

    clearAttributes(): void {
        this.attributes.clear();
    }

    /** Keeps the content of files that `action` stages for the next push. */
    async whileStaging<T>(action: () => Promise<T>): Promise<T> {
        this.isStaging = true;
        try {
            return await action();
        } finally {
            this.isStaging = false;
        }
    }

    /** Returns what Git should store for a working tree file. */
    async clean(
        path: string,
        read: () => Promise<ArrayBuffer>
    ): Promise<ArrayBuffer> {
        if (!(await this.isLfs(path))) return read();
        // Git walks the tree in parallel. Large files have to take turns, or
        // they would all be in memory at the same time.
        const result = this.lastRead.then(() => this.cleanNow(path, read));
        this.lastRead = result.catch(() => {});
        return result;
    }

    private async cleanNow(
        path: string,
        read: () => Promise<ArrayBuffer>
    ): Promise<ArrayBuffer> {
        await this.recoverOnce();
        const isStaging = this.isStaging;
        const mtime = (await this.vault.adapter.stat(path))?.mtime ?? 0;
        const known = this.cleaned.get(path);
        if (known?.mtime === mtime && (known.isStored || !isStaging)) {
            return formatPointer(known.pointer);
        }

        const data = await read();
        // Git LFS stores empty files as they are, and a pointer in the working
        // tree is a file that hasn't been downloaded.
        if (data.byteLength === 0 || parsePointer(data)) return data;

        const pointer = { oid: await sha256(data), size: data.byteLength };
        if (isStaging) {
            await this.createDir(this.getLfsPath());
            await this.createDir(this.getLfsPath("pending"));
            await this.vault.adapter.writeBinary(
                this.getLfsPath(`pending/${pointer.oid}`),
                data
            );
        }
        this.cleaned.set(path, { mtime, pointer, isStored: isStaging });
        return formatPointer(pointer);
    }

    /** Uploads the content of staged files. Has to run before each push. */
    async uploadPending(): Promise<void> {
        const { adapter } = this.vault;
        const dir = this.getLfsPath("pending");
        if (!(await adapter.exists(dir))) return;
        for (const file of (await adapter.list(dir)).files) {
            const data = await adapter.readBinary(file);
            const oid = await sha256(data);
            // A save that was cut short was never committed.
            if (file.endsWith(`/${oid}`)) {
                await this.client.upload({ oid, size: data.byteLength }, data);
            }
            await adapter.remove(file);
        }
    }

    /**
     * Replaces those of `paths` that are pointers with their content.
     * @returns the number of files replaced
     */
    async download(paths: string[]): Promise<number> {
        await this.recoverOnce();
        this.clearAttributes();
        const { adapter } = this.vault;
        let count = 0;
        for (const path of paths) {
            const pointer = await this.readPointer(path);
            if (!pointer) continue;
            // Content that isn't pushed yet doesn't exist on the server.
            const pending = this.getLfsPath(`pending/${pointer.oid}`);
            const data = (await adapter.exists(pending))
                ? await adapter.readBinary(pending)
                : await this.client.download(pointer);
            // The file may have been edited or pulled during the download.
            if ((await this.readPointer(path))?.oid !== pointer.oid) continue;
            await this.writeDownload(path, pointer, data);
            count++;
        }
        return count;
    }

    /**
     * Obsidian can't replace a file atomically. A note of the file being
     * written lets a later run undo a write that was cut short, which would
     * otherwise look like an edit and could be committed.
     */
    private async writeDownload(
        path: string,
        pointer: LfsPointer,
        data: ArrayBuffer
    ): Promise<void> {
        const { adapter } = this.vault;
        const marker = this.getLfsPath("downloading.json");
        await this.createDir(this.getLfsPath());
        await adapter.write(marker, JSON.stringify({ path, pointer }));
        try {
            await this.write(path, data);
        } catch (error) {
            this.recovery = undefined;
            throw error;
        }
        await adapter.remove(marker);
        const mtime = (await adapter.stat(path))?.mtime ?? 0;
        this.cleaned.set(path, { mtime, pointer, isStored: true });
    }

    private recoverOnce(): Promise<void> {
        this.recovery ??= this.undoInterruptedDownload().catch((error) => {
            this.recovery = undefined;
            throw error;
        });
        return this.recovery;
    }

    private async undoInterruptedDownload(): Promise<void> {
        const { adapter } = this.vault;
        const marker = this.getLfsPath("downloading.json");
        if (!(await adapter.exists(marker))) return;
        const content = await adapter.read(marker);
        // An incomplete note means that the file itself wasn't touched yet.
        if (content.endsWith("}}")) {
            const { path, pointer } = JSON.parse(content) as {
                path: string;
                pointer: LfsPointer;
            };
            if (
                (await adapter.exists(path)) &&
                (await sha256(await adapter.readBinary(path))) !== pointer.oid
            ) {
                await this.write(path, formatPointer(pointer));
            }
        }
        await adapter.remove(marker);
    }

    private async write(path: string, data: ArrayBuffer): Promise<void> {
        const file = this.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) {
            await this.vault.modifyBinary(file, data);
        } else {
            await this.vault.adapter.writeBinary(path, data);
        }
    }

    private async readPointer(path: string): Promise<LfsPointer | undefined> {
        const stat = await this.vault.adapter.stat(path);
        // Larger files can't be pointers, so there is no need to read them.
        if (stat?.type !== "file" || stat.size >= MAX_POINTER_BYTES) return;
        if (!(await this.isLfs(path))) return;
        return parsePointer(await this.vault.adapter.readBinary(path));
    }

    private isLfs(path: string): Promise<boolean> {
        const { basePath } = this.plugin.settings;
        const isInRepo = !basePath || path.startsWith(basePath + "/");
        if (!isInRepo || path.split("/").includes(".git")) {
            return Promise.resolve(false);
        }
        return this.attributes.isLfs(
            this.plugin.gitManager.getRelativeRepoPath(path)
        );
    }

    private getLfsPath(name = ""): string {
        const gitDir = this.plugin.settings.gitDir || ".git";
        return this.plugin.gitManager
            .getRelativeVaultPath(`${gitDir}/lfs/${name}`)
            .replace(/\/$/, "");
    }

    private async createDir(dir: string): Promise<void> {
        if (!(await this.vault.adapter.exists(dir))) {
            await this.vault.adapter.mkdir(dir);
        }
    }
}
