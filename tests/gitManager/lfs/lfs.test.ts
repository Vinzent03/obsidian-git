import { randomBytes, createHash } from "crypto";
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    writeFileSync,
} from "fs";
import path from "path";
import { describe, expect, it, vi } from "vitest";
import type { FakePlugin } from "../../helpers/createFakePlugin";
import { withCleanup } from "../../helpers/cleanup";
import { createRepoWithOrigin } from "../../helpers/gitRepo";
import { createIsomorphicGitManager } from "../../helpers/isomorphicGit";
import { CREDENTIALS, startLfsServer } from "../../helpers/lfsServer";

vi.mock("obsidian", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    requestUrl: (await import("../../helpers/lfsServer")).requestUrlWithFetch,
}));

const sha256 = (data: Buffer) =>
    createHash("sha256").update(data).digest("hex");
const pointerOf = (data: Buffer) =>
    `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256(data)}\nsize ${data.length}`;

/** A mobile clone of a repository whose PNG files are in LFS. */
async function setup(password = CREDENTIALS.password) {
    const repo = withCleanup(await createRepoWithOrigin());
    await repo.writeAndCommit(
        ".gitattributes",
        "*.png filter=lfs diff=lfs merge=lfs -text\n",
        "Track PNG files"
    );
    await repo.raw(["push"]);
    // Native Git must not run a real git-lfs on the fixtures.
    appendFileSync(
        path.join(repo.repoPath, ".git/config"),
        '[filter "lfs"]\n\tclean =\n\tsmudge =\n\tprocess =\n\trequired = false\n'
    );

    const server = withCleanup(await startLfsServer(repo.dir));
    await repo.raw([
        "--git-dir",
        repo.remotePath,
        "config",
        "http.receivepack",
        "true",
    ]);
    await repo.raw(["remote", "set-url", "origin", `${server.url}/remote.git`]);

    const { manager, plugin } = createIsomorphicGitManager(repo.repoPath);
    Object.assign(plugin.localStorage, {
        getUsername: () => CREDENTIALS.username,
    });
    plugin.gitServerPassword = {
        get: () => password,
    } as FakePlugin["gitServerPassword"];

    const file = (name: string) => path.join(repo.repoPath, name);
    return {
        repo,
        server,
        manager,
        plugin,
        file,
        commit: async (name: string, data: Buffer) => {
            writeFileSync(file(name), data);
            await manager.stage(name, false);
            await manager.commit({ message: `Change ${name}` });
        },
        pending: () => {
            const dir = file(".git/lfs/pending");
            return existsSync(dir) ? readdirSync(dir) : [];
        },
    };
}

describe("Git LFS on mobile", () => {
    it("commits a pointer and uploads the content before pushing", async () => {
        const { repo, server, manager, file, commit, pending } = await setup();
        const image = randomBytes(5000);

        await commit("image.png", image);
        expect(await repo.show("HEAD:image.png")).toBe(pointerOf(image));
        expect(readFileSync(file("image.png"))).toEqual(image);
        expect((await manager.status()).all).toEqual([]);

        await manager.push();
        expect(server.objects.get(sha256(image))).toEqual(image);
        expect(pending()).toEqual([]);
        expect(await repo.unpushedCount()).toBe(0);
    });

    it("uploads the content when a new branch is pushed", async () => {
        const { repo, server, manager, commit } = await setup();
        const image = randomBytes(2000);
        await manager.createBranch("new");
        await commit("image.png", image);

        await manager.updateUpstreamBranch("origin/new");
        expect(server.objects.get(sha256(image))).toEqual(image);
        expect(await repo.unpushedCount("origin/new")).toBe(0);
    });

    it("uploads every committed version of a file", async () => {
        const { server, manager, commit } = await setup();
        const versions = [randomBytes(2000), randomBytes(3000)];
        for (const version of versions) await commit("image.png", version);

        await manager.push();
        for (const version of versions) {
            expect(server.objects.get(sha256(version))).toEqual(version);
        }
    });

    it("doesn't push when an upload fails, and succeeds later", async () => {
        const { repo, server, manager, commit } = await setup();
        const image = randomBytes(2000);
        await commit("image.png", image);

        server.failUploads = true;
        await expect(manager.push()).rejects.toThrow(
            "Git LFS: the upload failed with status 500."
        );
        expect(await repo.unpushedCount()).toBe(1);

        server.failUploads = false;
        await manager.push();
        expect(server.objects.get(sha256(image))).toEqual(image);
        expect(await repo.unpushedCount()).toBe(0);
    });

    it("downloads pointers on request and keeps the file unmodified", async () => {
        const { repo, server, manager, file } = await setup();
        const image = randomBytes(4000);
        server.objects.set(sha256(image), image);
        const pointer = pointerOf(image) + "\n";
        await repo.writeAndCommit("image.png", pointer, "Add image");
        await repo.writeAndCommit("copy.png", pointer, "Add copy");
        await repo.writeAndCommit("text.md", pointer, "Not an LFS file");

        expect((await manager.status()).all).toEqual([]);
        await expect(
            manager.downloadLfsFiles(["image.png", "copy.png", "text.md"])
        ).resolves.toBe(2);
        expect(readFileSync(file("image.png"))).toEqual(image);
        expect(readFileSync(file("copy.png"))).toEqual(image);
        expect(readFileSync(file("text.md"), "utf8")).toBe(pointer);
        expect((await manager.status()).all).toEqual([]);

        const { requests } = server;
        await expect(
            manager.downloadLfsFiles(["image.png", "note.md"])
        ).resolves.toBe(0);
        expect(server.requests).toBe(requests);
    });

    it("undoes a download that was cut short by closing the app", async () => {
        const { repo, server, manager, file } = await setup();
        const image = randomBytes(4000);
        server.objects.set(sha256(image), image);
        await repo.writeAndCommit(
            "image.png",
            pointerOf(image) + "\n",
            "Add image"
        );
        mkdirSync(file(".git/lfs"), { recursive: true });
        writeFileSync(
            file(".git/lfs/downloading.json"),
            JSON.stringify({
                path: "image.png",
                pointer: { oid: sha256(image), size: 4000 },
            })
        );
        writeFileSync(file("image.png"), image.subarray(0, 1500));

        expect((await manager.status()).all).toEqual([]);
        expect(existsSync(file(".git/lfs/downloading.json"))).toBe(false);
        await expect(
            manager.downloadLfsFiles(["image.png", "copy.png", "text.md"])
        ).resolves.toBe(1);
        expect(readFileSync(file("image.png"))).toEqual(image);
        expect(existsSync(file(".git/lfs/downloading.json"))).toBe(false);
    });

    it("restores the pointer when a download can't be written", async () => {
        const { repo, server, manager, plugin, file } = await setup();
        const image = randomBytes(4000);
        server.objects.set(sha256(image), image);
        const pointer = pointerOf(image) + "\n";
        await repo.writeAndCommit("image.png", pointer, "Add image");
        const { adapter } = plugin.app.vault;
        const write = adapter.writeBinary.bind(adapter);
        vi.spyOn(adapter, "writeBinary").mockImplementationOnce(
            async (path, data) => {
                await write(path, data.slice(0, 1500));
                throw new Error("The disk is full");
            }
        );

        await expect(
            manager.downloadLfsFiles(["image.png", "copy.png", "text.md"])
        ).rejects.toThrow("disk is full");
        expect((await manager.status()).all).toEqual([]);
        expect(readFileSync(file("image.png"), "utf8")).toBe(pointer);
    });

    it("rejects damaged downloads and keeps the pointer", async () => {
        const { repo, server, manager, file } = await setup();
        const image = randomBytes(4000);
        server.objects.set(sha256(image), randomBytes(4000));
        const pointer = pointerOf(image) + "\n";
        await repo.writeAndCommit("image.png", pointer, "Add image");

        await expect(
            manager.downloadLfsFiles(["image.png", "copy.png", "text.md"])
        ).rejects.toThrow("is damaged");
        expect(readFileSync(file("image.png"), "utf8")).toBe(pointer);
    });

    it("restores unpushed content without the server", async () => {
        const { server, manager, file, commit } = await setup();
        const first = randomBytes(2000);
        await commit("image.png", first);
        writeFileSync(file("image.png"), randomBytes(2500));

        await manager.discard("image.png");
        await expect(
            manager.downloadLfsFiles(["image.png", "copy.png", "text.md"])
        ).resolves.toBe(1);
        expect(readFileSync(file("image.png"))).toEqual(first);
        expect(server.requests).toBe(0);
    });

    it("reports modified files and leaves empty files alone", async () => {
        const { repo, manager, file, commit } = await setup();
        await commit("empty.png", Buffer.alloc(0));
        expect(await repo.show("HEAD:empty.png")).toBe("");

        await commit("image.png", randomBytes(2000));
        writeFileSync(file("image.png"), randomBytes(2000));
        expect((await manager.status()).changed).toMatchObject([
            { path: "image.png", workingDir: "M" },
        ]);
    });

    it("explains rejected credentials", async () => {
        const { manager, commit } = await setup("wrong");
        await commit("image.png", randomBytes(2000));
        await expect(manager.push()).rejects.toThrow(
            "the server refused the username or the token"
        );
    });

    it("asks to sign in when there is no token", async () => {
        const { manager, commit } = await setup("");
        await commit("image.png", randomBytes(2000));
        await expect(manager.push()).rejects.toThrow("not signed in");
    });
});
