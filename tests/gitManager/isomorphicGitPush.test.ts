import path from "path";
import { writeFileSync } from "fs";
import { simpleGit } from "simple-git";
import { describe, expect, it, vi } from "vitest";
import { withCleanup } from "../helpers/cleanup";
import { createRepoWithOrigin } from "../helpers/gitRepo";
import { createGitHttpServer } from "../helpers/gitHttpServer";
import { createIsomorphicGitManager } from "../helpers/isomorphicGit";
import { GitActions } from "../../src/gitActions";

vi.mock("obsidian", async (importOriginal) => {
    const actual = await importOriginal<typeof import("obsidian")>();
    return {
        ...actual,
        requestUrl: async ({
            url,
            method,
            headers,
            body,
        }: {
            url: string;
            method: string;
            headers: Record<string, string>;
            body?: ArrayBuffer;
        }) => {
            const response = await fetch(url, {
                method,
                headers,
                body,
            });
            const responseHeaders: Record<string, string> = {};
            response.headers.forEach((value, key) => {
                responseHeaders[key] = value;
            });
            return {
                status: response.status,
                headers: responseHeaders,
                arrayBuffer: await response.arrayBuffer(),
            };
        },
    };
});

describe("IsomorphicGit.push transport", () => {
    it("pushes only the missing increment after merging the remote branch", async () => {
        const repo = withCleanup(await createRepoWithOrigin());

        for (let i = 0; i < 40; i++) {
            await repo.writeAndCommit(
                `notes/note-${i}.md`,
                `shared note ${i}\n`,
                `shared commit ${i}`
            );
        }
        await repo.git.push(["--quiet"]);

        const remoteWorkPath = path.join(repo.dir, "remote-work");
        await simpleGit(repo.dir).raw([
            "clone",
            repo.remotePath,
            remoteWorkPath,
        ]);
        const remoteGit = simpleGit(remoteWorkPath);
        await remoteGit.addConfig("user.email", "test@example.com");
        await remoteGit.addConfig("user.name", "Test User");
        writeFileSync(path.join(remoteWorkPath, "remote.md"), "remote\n");
        await remoteGit.add("remote.md");
        await remoteGit.commit("remote commit");
        await remoteGit.push(["--quiet", "origin", "main"]);

        repo.write("local.md", "local\n");

        const server = await createGitHttpServer({
            projectRoot: repo.dir,
            bareRepository: repo.remotePath,
        });
        try {
            await repo.git.remote([
                "set-url",
                "origin",
                `${server.url}/remote.git`,
            ]);
            const { manager, plugin } = createIsomorphicGitManager(
                repo.repoPath
            );
            plugin.settings = {
                ...plugin.settings,
                syncMethod: "merge",
                pullBeforePush: true,
                disablePush: false,
                autoCommitGlobMode: "exclude",
                autoCommitGlobs: "",
                autoCommitMessage: "vault backup",
                autoStageOnEmptyIndex: true,
            };
            plugin.updateCachedStatus = vi.fn(async () => {
                const status = await manager.status();
                plugin.state.mergeInProgress =
                    await manager.isMergeInProgress();
                plugin.state.rebaseInProgress =
                    await manager.isRebaseInProgress();
                return status;
            });
            plugin.isAllInitialized = vi.fn().mockResolvedValue(true);
            plugin.tools = {
                hasTooBigFiles: vi.fn().mockResolvedValue(false),
            } as unknown as typeof plugin.tools;
            plugin.displayMessage = vi.fn();

            const result = await new GitActions(plugin).commitAndSync({
                fromAutoBackup: true,
            });

            expect(result).toMatchObject({
                status: "success",
                value: { status: "synced" },
            });

            expect(await repo.raw(["rev-parse", "HEAD"])).toBe(
                await repo.raw([
                    "--git-dir",
                    repo.remotePath,
                    "rev-parse",
                    "main",
                ])
            );
            expect(server.receivePackBodySizes).toHaveLength(1);
            expect(server.receivePackBodySizes[0]).toBeLessThan(10_000);
        } finally {
            await server.cleanup();
        }
    }, 30000);
});
