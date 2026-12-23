import { execFileSync } from "child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "fs";
import { tmpdir } from "os";
import path from "path";
import {
    simpleGit,
    GitPluginError,
    type SimpleGit as SimpleGitClient,
    type SimpleGitProgressEvent,
} from "simple-git";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { GitActions } from "../../src/gitActions";
import { GitOperation, type GitProgress } from "../../src/types";
import { SimpleGit } from "../../src/gitManager/simpleGit";
import * as shellEnvironment from "../../src/gitManager/shellEnvironment";
import { AskpassServer } from "../../src/gitManager/askpassServer";
import { withCleanup } from "../helpers/cleanup";
import { createFakePlugin, type FakePlugin } from "../helpers/createFakePlugin";
import { createEmptyRepo, createRepoWithOrigin } from "../helpers/gitRepo";
import { createSimpleGitTestContext } from "../helpers/simpleGit";

function createManager(
    repoPath: string,
    gitClient: SimpleGitClient,
    plugin: FakePlugin = createFakePlugin(),
    vaultPath = repoPath
): SimpleGit {
    (
        plugin.app as unknown as {
            vault: {
                getAbstractFileByPath(): null;
                adapter: {
                    getBasePath(): string;
                    exists(filePath: string): Promise<boolean>;
                };
            };
        }
    ).vault = {
        getAbstractFileByPath: () => null,
        adapter: {
            getBasePath: () => vaultPath,
            exists: (filePath: string) =>
                Promise.resolve(existsSync(path.join(vaultPath, filePath))),
        },
    };
    const manager = new SimpleGit(plugin);
    manager.git = gitClient;
    manager.absoluteRepoPath = repoPath;
    return manager;
}

function addStatusBar(plugin: FakePlugin) {
    const displayProgress = vi.fn<(progress: GitProgress) => void>();
    const clearProgress = vi.fn<(display?: boolean) => void>();
    const statusBar = {
        displayProgress,
        clearProgress,
    };
    plugin.statusBar = statusBar as unknown as FakePlugin["statusBar"];
    return statusBar;
}

async function addVaultDirectory(
    repo: Awaited<ReturnType<typeof createRepoWithOrigin>>
) {
    mkdirSync(path.join(repo.repoPath, "docs"));
    repo.write("docs/vault.md", "vault base\n");
    await repo.git.add("docs/vault.md");
    await repo.git.commit("add vault");
    await repo.git.push(["--quiet"]);
    return path.join(repo.repoPath, "docs");
}

type ProgressMapper = {
    toGitProgress(progress: SimpleGitProgressEvent): GitProgress;
};

async function createRemoteCommit(
    repo: {
        dir: string;
        remotePath: string;
    },
    files: Record<string, string> = { "remote.md": "remote\n" }
): Promise<void> {
    const remoteWorktreePath = path.join(repo.dir, "remote-worktree");
    await simpleGit(repo.dir).raw([
        "clone",
        repo.remotePath,
        remoteWorktreePath,
    ]);

    const remoteGit = simpleGit({
        baseDir: remoteWorktreePath,
        config: ["core.quotepath=off"],
    });
    await remoteGit.addConfig("user.email", "test@example.com");
    await remoteGit.addConfig("user.name", "Test User");
    for (const [filePath, content] of Object.entries(files)) {
        const absolutePath = path.join(remoteWorktreePath, filePath);
        mkdirSync(path.dirname(absolutePath), { recursive: true });
        writeFileSync(absolutePath, content);
    }
    await remoteGit.add(Object.keys(files));
    await remoteGit.commit("remote commit");
    await remoteGit.push(["--quiet"]);
}

async function createPullConflict(repo: {
    dir: string;
    remotePath: string;
    writeAndCommit(
        file: string,
        content: string,
        message: string
    ): Promise<void>;
}): Promise<void> {
    const remoteWorktreePath = path.join(repo.dir, "conflict-worktree");
    await simpleGit(repo.dir).raw([
        "clone",
        repo.remotePath,
        remoteWorktreePath,
    ]);
    const remoteGit = simpleGit({
        baseDir: remoteWorktreePath,
        config: ["core.quotepath=off"],
    });
    await remoteGit.addConfig("user.email", "test@example.com");
    await remoteGit.addConfig("user.name", "Test User");

    await repo.writeAndCommit("note.md", "local\n", "local conflict");
    writeFileSync(path.join(remoteWorktreePath, "note.md"), "remote\n");
    await remoteGit.add("note.md");
    await remoteGit.commit("remote conflict");
    await remoteGit.push(["--quiet"]);
}

describe("SimpleGit.setGitInstance", () => {
    it.skipIf(process.platform === "win32")(
        "rejects a Git executable whose version check exits unsuccessfully",
        async () => {
            const { manager, plugin, repo } = withCleanup(
                await createSimpleGitTestContext()
            );
            const gitPath = path.join(repo.dir, "broken-git");
            writeFileSync(gitPath, `#!${process.execPath}\nprocess.exit(2);`, {
                mode: 0o755,
            });
            plugin.localStorage.getGitPath = () => gitPath;
            const logError = vi
                .spyOn(console, "error")
                .mockImplementation(() => {});
            onTestFinished(() => logError.mockRestore());
            await expect(manager.setGitInstance()).rejects.toThrow(
                "Cannot run Git executable"
            );
            expect(() => manager.git).toThrow("Git is unavailable");
        }
    );

    it("invalidates a partially initialized client and cleans up a failed askpass bridge", async () => {
        const { manager, plugin, repo } = withCleanup(
            await createSimpleGitTestContext()
        );
        mkdirSync(path.join(repo.repoPath, ".obsidian/plugins/obsidian-git"), {
            recursive: true,
        });
        vi.stubEnv("SSH_ASKPASS", undefined);
        const start = vi
            .spyOn(AskpassServer.prototype, "start")
            .mockRejectedValue(new Error("Askpass startup failed"));
        const stop = vi.spyOn(AskpassServer.prototype, "stop");
        onTestFinished(() => {
            vi.unstubAllEnvs();
            start.mockRestore();
            stop.mockRestore();
        });
        plugin.localStorage.getEnvVars = () => [];
        await expect(manager.setGitInstance()).rejects.toThrow(
            "Askpass startup failed"
        );
        expect(stop).toHaveBeenCalledOnce();
        expect(() => manager.git).toThrow("Git is unavailable");
    });

    it.skipIf(process.platform === "win32")(
        "caches shell imports, preserves explicit overrides, and refreshes or disables on reload",
        async () => {
            const { manager, plugin } = withCleanup(
                await createSimpleGitTestContext()
            );
            const resolver = vi
                .spyOn(shellEnvironment, "resolveShellEnvironment")
                .mockResolvedValue({
                    ...process.env,
                    GIT_AUTHOR_NAME: "Shell Author",
                });
            onTestFinished(() => resolver.mockRestore());
            plugin.settings.importShellEnvironment = true;
            const author = async () =>
                (await manager.git.raw(["var", "GIT_AUTHOR_IDENT"])).split(
                    " <"
                )[0];
            const inheritedAuthor = await author();
            await manager.setGitInstance();
            expect(await author()).toBe("Shell Author");
            await manager.setGitInstance();
            expect(resolver).toHaveBeenCalledTimes(1);

            plugin.localStorage.getEnvVars = () => [
                "SSH_ASKPASS=test",
                "GIT_AUTHOR_NAME=Explicit Author",
            ];
            await manager.setGitInstance();
            expect(await author()).toBe("Explicit Author");

            plugin.localStorage.getEnvVars = () => ["SSH_ASKPASS=test"];
            resolver.mockResolvedValue({
                ...process.env,
                GIT_AUTHOR_NAME: "Refreshed Author",
            });
            await manager.setGitInstance(false, true);
            expect(await author()).toBe("Refreshed Author");
            expect(resolver).toHaveBeenCalledTimes(2);

            plugin.settings.importShellEnvironment = false;
            await manager.setGitInstance(false, true);
            expect(await author()).toBe(inheritedAuthor);
            expect(resolver).toHaveBeenCalledTimes(2);
        }
    );

    it.skipIf(process.platform === "win32")(
        "reports import failure once and continues using inherited settings",
        async () => {
            const { manager, plugin } = withCleanup(
                await createSimpleGitTestContext()
            );
            const resolver = vi
                .spyOn(shellEnvironment, "resolveShellEnvironment")
                .mockRejectedValue(new Error("Shell import timed out"));
            onTestFinished(() => resolver.mockRestore());
            plugin.settings.importShellEnvironment = true;
            await manager.setGitInstance();
            expect(await manager.checkRequirements()).toBe("valid");
            const error = plugin.displayError.mock.calls[0]?.[0] as Error;
            expect(error).toBeInstanceOf(Error);
            expect(error.message).toContain(
                "Using Obsidian's inherited environment"
            );
            await manager.setGitInstance();
            expect(resolver).toHaveBeenCalledTimes(1);
            expect(plugin.displayError).toHaveBeenCalledTimes(1);
        }
    );

    it.skipIf(process.platform === "win32")(
        "cancels shell import on unload without installing a new Git client",
        async () => {
            const { manager, plugin } = withCleanup(
                await createSimpleGitTestContext()
            );
            const resolver = vi
                .spyOn(shellEnvironment, "resolveShellEnvironment")
                .mockImplementation(
                    ({ signal }) =>
                        new Promise((_resolve, reject) => {
                            signal.addEventListener(
                                "abort",
                                () =>
                                    reject(
                                        new DOMException(
                                            "Cancelled",
                                            "AbortError"
                                        )
                                    ),
                                { once: true }
                            );
                        })
                );
            onTestFinished(() => resolver.mockRestore());
            plugin.settings.importShellEnvironment = true;
            const initializing = manager.setGitInstance();
            await vi.waitFor(() => expect(resolver).toHaveBeenCalledTimes(1));
            manager.unload();
            await initializing;
            expect(() => manager.git).toThrow("Git is unavailable");
            expect(plugin.displayError).not.toHaveBeenCalled();
        }
    );

    it.skipIf(process.platform === "win32").each(["paths", "variables"])(
        "uses configured %s for discovery, execution, requirement checks, and reload",
        async (source) => {
            const { manager, repo, plugin } = withCleanup(
                await createSimpleGitTestContext()
            );
            const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], {
                encoding: "utf8",
            }).trim();
            const binPath = path.join(repo.dir, "custom bin");
            const emptyPath = path.join(repo.dir, "empty bin");
            const logPath = path.join(repo.dir, "git-environment.jsonl");
            mkdirSync(binPath);
            mkdirSync(emptyPath);
            const gitPath = path.join(binPath, "git");
            writeFileSync(
                gitPath,
                [
                    `#!${process.execPath}`,
                    'const { appendFileSync } = require("node:fs");',
                    'const { spawnSync } = require("node:child_process");',
                    `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({`,
                    "    args: process.argv.slice(2),",
                    "    path: process.env.PATH,",
                    "    socket: process.env.SSH_AUTH_SOCK,",
                    "    bus: process.env.DBUS_SESSION_BUS_ADDRESS,",
                    '}) + "\\n");',
                    `const result = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: "inherit" });`,
                    "process.exit(result.status ?? 1);",
                ].join("\n")
            );
            chmodSync(gitPath, 0o755);
            vi.stubEnv("PATH", emptyPath);
            vi.stubEnv("SSH_AUTH_SOCK", "inherited.sock");
            onTestFinished(() => {
                vi.unstubAllEnvs();
            });

            plugin.localStorage.getPATHPaths = () =>
                source === "paths" ? [binPath] : [];
            const variables = [
                "SSH_ASKPASS=obsidian-git-test-askpass",
                "SSH_AUTH_SOCK=configured socket.sock",
                "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus",
            ];
            plugin.localStorage.getEnvVars = () => [
                ...variables,
                ...(source === "variables" ? [`PATH=${binPath}`] : []),
            ];
            const readCalls = () =>
                readFileSync(logPath, "utf8")
                    .trim()
                    .split("\n")
                    .map(
                        (line) =>
                            JSON.parse(line) as {
                                args: string[];
                                path: string;
                                socket: string;
                                bus: string;
                            }
                    );

            await manager.setGitInstance();
            expect(await manager.status()).toBeDefined();
            expect(await manager.checkRequirements()).toBe("valid");
            const calls = readCalls();
            expect(
                calls.filter((call) => call.args[0] === "--version")
            ).toHaveLength(2);
            expect(calls.some((call) => call.args.includes("status"))).toBe(
                true
            );
            for (const call of calls) {
                expect(call.path.split(path.delimiter)[0]).toBe(binPath);
                expect(call.socket).toBe("configured socket.sock");
                expect(call.bus).toBe("unix:path=/run/user/1000/bus");
            }
            expect(process.env.PATH).toBe(emptyPath);
            expect(process.env.SSH_AUTH_SOCK).toBe("inherited.sock");

            variables.splice(1, 2);
            await manager.setGitInstance();
            expect(await manager.checkRequirements()).toBe("valid");
            for (const call of readCalls().slice(calls.length)) {
                expect(call.socket).toBe("inherited.sock");
            }
        }
    );

    it("accepts a custom base path above the vault (#1241)", async () => {
        const { manager, repo } = withCleanup(
            await createSimpleGitTestContext({
                getVaultOptions: (repo) => {
                    repo.write("obsidian/vault/note.md", "vault\n");
                    return {
                        vaultPath: path.join(repo.repoPath, "obsidian/vault"),
                        basePath: "../..",
                    };
                },
            })
        );

        expect(manager.absoluteRepoPath).toBe(repo.repoPath);
        expect(await manager.git.revparse("--show-toplevel")).toBe(
            realpathSync(repo.repoPath)
        );
    });
});

describe("SimpleGit inactivity timeout", () => {
    async function createContext(timeout: number, script: string[]) {
        const context = withCleanup(await createSimpleGitTestContext());
        const { repo, plugin, manager } = context;
        const fakeSsh = path.join(repo.dir, "fake-ssh.mjs");
        writeFileSync(
            fakeSsh,
            [
                'import { tmpdir } from "node:os";',
                "process.chdir(tmpdir());",
                // Exit if Git closes the transport after being interrupted.
                "process.stdin.resume();",
                'process.stdin.on("end", () => process.exit(0));',
                'process.stdin.on("close", () => process.exit(0));',
                ...script,
            ].join("\n")
        );
        await repo.raw([
            "remote",
            "set-url",
            "origin",
            "ssh://example.invalid/repo",
        ]);
        plugin.localStorage.getEnvVars = () => [
            "SSH_ASKPASS=obsidian-git-test-askpass",
            "GIT_SSH_VARIANT=ssh",
            `GIT_SSH_COMMAND="${process.execPath}" "${fakeSsh}"`,
        ];
        plugin.settings.gitTimeout = timeout;
        await manager.setGitInstance();
        return context;
    }

    it.each(["pull", "fetch", "push"] as const)(
        "aborts a silent %s and allows the same client to continue",
        async (operation) => {
            const { repo, plugin, manager } = await createContext(1, [
                "setTimeout(() => process.exit(0), 5000);",
            ]);
            const statusBar = addStatusBar(plugin);
            const client = manager.git;

            const result = manager[operation]();
            await expect(result).rejects.toMatchObject({
                plugin: "timeout",
            });
            await expect(result).rejects.toThrow(
                "Git command timed out after 1 second without output."
            );

            expect(plugin.setPluginState.mock.calls).toEqual([
                [{ operation: GitOperation[operation] }],
                [{ operation: GitOperation.idle }],
            ]);
            expect(statusBar.clearProgress).toHaveBeenCalledWith(false);
            expect(manager.git).toBe(client);
            expect((await manager.status()).changed).toEqual([]);
            await repo.raw(["remote", "set-url", "origin", repo.remotePath]);
            await expect(manager.fetch()).resolves.toBeUndefined();
        },
        15000
    );

    it("keeps a command alive while stderr output resets the timer", async () => {
        const { manager } = await createContext(1, [
            'const progress = setInterval(() => process.stderr.write("progress\\n"), 200);',
            "setTimeout(() => {",
            "    clearInterval(progress);",
            '    process.stderr.write("transport finished\\n");',
            "    process.exitCode = 1;",
            "    process.stdin.destroy();",
            "}, 1600);",
        ]);

        // The deliberately invalid transport fails normally after running for
        // longer than the timeout; it must reach the final output first.
        await expect(manager.fetch()).rejects.toThrow("transport finished");
    }, 15000);

    it("disables the timeout when set to zero", async () => {
        const { manager } = await createContext(0, [
            "setTimeout(() => {",
            '    process.stderr.write("transport finished\\n");',
            "    process.exitCode = 1;",
            "    process.stdin.destroy();",
            "}, 1600);",
        ]);

        await expect(manager.fetch()).rejects.toThrow("transport finished");
        await expect(manager.git.revparse("HEAD")).resolves.toMatch(
            /^[a-f0-9]+$/
        );
    }, 15000);

    it("preserves ordinary Git errors", async () => {
        const { manager } = withCleanup(await createSimpleGitTestContext());

        const result = manager.git.revparse("refs/heads/missing");
        await expect(result).rejects.not.toBeInstanceOf(GitPluginError);
        await expect(result).rejects.toThrow("unknown revision");
    });
});

describe("SimpleGit filesystem paths in a nested vault", () => {
    async function createContext(symlinked = false) {
        return withCleanup(
            await createSimpleGitTestContext({
                getVaultOptions: (repo) => {
                    let repoPath = repo.repoPath;
                    if (symlinked) {
                        repoPath = path.join(repo.dir, "linked-worktree");
                        symlinkSync(repo.repoPath, repoPath, "junction");
                    }
                    repo.write("obsidian/vault/note.md", "vault\n");
                    mkdirSync(
                        path.join(
                            repo.repoPath,
                            "obsidian/vault/.obsidian/plugins/obsidian-git"
                        ),
                        { recursive: true }
                    );
                    return {
                        vaultPath: path.join(repoPath, "obsidian/vault"),
                    };
                },
            })
        );
    }

    it("applies a patch stored inside the vault to the repository index", async () => {
        const { repo, manager, plugin } = await createContext();
        repo.write("note.md", "changed\n");
        const patch = await repo.git.diff(["--", "note.md"]);
        await manager.applyPatch(patch);
        expect(await repo.show(":note.md")).toBe("changed");
        expect(
            await plugin.fileSystem.exists(
                ".obsidian/plugins/obsidian-git/patch"
            )
        ).toBe(false);
    });

    it("removes the temporary patch after Git rejects it", async () => {
        const { manager, plugin } = await createContext();
        await expect(manager.applyPatch("invalid patch")).rejects.toThrow();
        expect(
            await plugin.fileSystem.exists(
                ".obsidian/plugins/obsidian-git/patch"
            )
        ).toBe(false);
    });

    it("finds a submodule outside a symlinked vault using repository-relative paths", async () => {
        const { repo, manager } = await createContext(true);
        await simpleGit({
            baseDir: repo.repoPath,
            unsafe: { allowUnsafeProtocolOverride: true },
        }).raw([
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            repo.remotePath,
            "submodules/example",
        ]);
        const submodulePath = path.join(
            repo.dir,
            "linked-worktree/submodules/example"
        );
        await expect(
            manager.getSubmoduleOfFile("submodules/example/note.md")
        ).resolves.toEqual({
            submodule: submodulePath,
            relativeFilepath: "note.md",
        });
        await expect(
            manager.isTracked("submodules/example/note.md")
        ).resolves.toBe(true);
    });
});

describe("SimpleGit.commit", () => {
    it("returns the change count and triggers a head-change event", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        repo.write("staged.md", "staged\n");
        await repo.git.add("staged.md");

        const changes = await manager.commit({ message: "commit staged" });

        expect(changes).toBe(1);
        expect(plugin.setPluginState.mock.calls).toEqual([
            [{ operation: GitOperation.commit }],
            [{ operation: GitOperation.idle }],
        ]);
        expect(plugin.app.workspace.trigger).toHaveBeenCalledWith(
            "obsidian-git:head-change"
        );
    });

    it("stages vault changes and commits files already staged outside the vault", async () => {
        const repo = withCleanup(await createRepoWithOrigin());
        const vaultPath = await addVaultDirectory(repo);
        repo.write("docs/vault.md", "vault changed\n");
        repo.write("note.md", "outside unstaged\n");
        repo.write("outside-staged.md", "outside staged\n");
        await repo.git.add("outside-staged.md");
        const plugin = createFakePlugin();
        plugin.settings.limitToVault = true;
        const manager = createManager(
            repo.repoPath,
            repo.git,
            plugin,
            vaultPath
        );

        const changes = await manager.commitAll({ message: "scoped commit" });

        expect(changes).toBe(2);
        expect(await repo.show("HEAD:docs/vault.md")).toBe("vault changed");
        expect(await repo.show("HEAD:outside-staged.md")).toBe(
            "outside staged"
        );
        expect(await repo.show("HEAD:note.md")).toBe("base");
        expect(await repo.statusPorcelain()).toBe("M note.md");
    });

    it("stages many eligible files with Git exclusion pathspecs", async () => {
        const { repo, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        for (let i = 0; i < 105; i++) {
            repo.write(`batch/file-${i}.md`, "content\n");
        }
        const add = vi.spyOn(manager.git, "add");

        const changes = await manager.commitAll({
            message: "batch commit",
            selection: { mode: "exclude", globs: ["**/*.tmp"] },
        });

        expect(changes).toBe(105);
        expect(add).toHaveBeenCalledExactlyOnceWith([
            "-A",
            "--",
            ".",
            ":(exclude,glob)**/*.tmp",
        ]);
        expect(await repo.show("HEAD:batch/file-104.md")).toBe("content");
    });
});

describe("SimpleGit vault scope", () => {
    it("keeps repository-wide behavior when the setting is disabled", async () => {
        const repo = withCleanup(await createRepoWithOrigin());
        const vaultPath = await addVaultDirectory(repo);
        repo.write("docs/vault.md", "vault changed\n");
        repo.write("note.md", "outside changed\n");
        const plugin = createFakePlugin();
        plugin.settings.limitToVault = false;
        const manager = createManager(
            repo.repoPath,
            repo.git,
            plugin,
            vaultPath
        );

        const status = await manager.status();

        expect(status.changed.map((file) => file.path).sort()).toEqual([
            "docs/vault.md",
            "note.md",
        ]);
        expect(status.stagedOutsideVault).toBe(0);
    });

    it("interprets auto commit globs relative to the repository", async () => {
        const repo = withCleanup(await createRepoWithOrigin());
        const vaultPath = await addVaultDirectory(repo);
        repo.write("docs/vault.md", "vault changed\n");
        repo.write("note.md", "outside changed\n");
        const plugin = createFakePlugin();
        plugin.settings.limitToVault = false;
        const manager = createManager(
            repo.repoPath,
            repo.git,
            plugin,
            vaultPath
        );
        const add = vi.spyOn(manager.git, "add");

        const changes = await manager.commitAll({
            message: "outside included",
            selection: { mode: "include", globs: ["note.md"] },
        });

        expect(changes).toBe(1);
        expect(add).toHaveBeenCalledExactlyOnceWith([
            "-A",
            "--",
            ":(glob)note.md",
        ]);
        expect(await repo.show("HEAD:note.md")).toBe("outside changed");
        expect(await repo.show("HEAD:docs/vault.md")).toBe("vault base");
    });

    it("lets include globs override the vault scope", async () => {
        const repo = withCleanup(await createRepoWithOrigin());
        const vaultPath = await addVaultDirectory(repo);
        repo.write("docs/vault.md", "vault changed\n");
        repo.write("note.md", "outside changed\n");
        const plugin = createFakePlugin();
        plugin.settings.limitToVault = true;
        const manager = createManager(
            repo.repoPath,
            repo.git,
            plugin,
            vaultPath
        );
        const selection = { mode: "include" as const, globs: ["**/*.md"] };
        const selected = await manager.selectAutoCommitFiles(
            await manager.status(),
            selection
        );
        const add = vi.spyOn(manager.git, "add");

        expect(selected.files.map((file) => file.path).sort()).toEqual([
            "docs/vault.md",
            "note.md",
        ]);

        const changes = await manager.commitAll({
            message: "repository included",
            selection,
        });

        expect(changes).toBe(2);
        expect(add).toHaveBeenCalledExactlyOnceWith([
            "-A",
            "--",
            ":(glob)**/*.md",
        ]);
        expect(await repo.show("HEAD:docs/vault.md")).toBe("vault changed");
        expect(await repo.show("HEAD:note.md")).toBe("outside changed");
    });

    it("lets exclude globs override the vault scope", async () => {
        const repo = withCleanup(await createRepoWithOrigin());
        const vaultPath = await addVaultDirectory(repo);
        repo.write("docs/vault.md", "vault changed\n");
        repo.write("note.md", "outside changed\n");
        const plugin = createFakePlugin();
        plugin.settings.limitToVault = true;
        const manager = createManager(
            repo.repoPath,
            repo.git,
            plugin,
            vaultPath
        );
        const selection = { mode: "exclude" as const, globs: ["docs/**"] };
        const selected = await manager.selectAutoCommitFiles(
            await manager.status(),
            selection
        );

        expect(selected.files.map((file) => file.path)).toEqual(["note.md"]);

        const changes = await manager.commitAll({
            message: "repository except vault",
            selection,
        });

        expect(changes).toBe(1);
        expect(await repo.show("HEAD:docs/vault.md")).toBe("vault base");
        expect(await repo.show("HEAD:note.md")).toBe("outside changed");
    });

    it("applies repository-wide include rules in an automatic commit", async () => {
        const repo = withCleanup(await createRepoWithOrigin());
        const vaultPath = await addVaultDirectory(repo);
        repo.write("docs/vault.md", "vault changed\n");
        repo.write("note.md", "outside changed\n");
        const plugin = createFakePlugin();
        plugin.settings.limitToVault = true;
        plugin.settings.autoCommitGlobMode = "include";
        plugin.settings.autoCommitGlobs = "note.md";
        const manager = createManager(
            repo.repoPath,
            repo.git,
            plugin,
            vaultPath
        );
        plugin.gitManager = manager;
        plugin.updateCachedStatus = vi.fn(() => manager.status());
        plugin.isAllInitialized = vi.fn().mockResolvedValue(true);
        plugin.tools = {
            hasTooBigFiles: vi.fn().mockResolvedValue(false),
        } as unknown as typeof plugin.tools;
        plugin.displayMessage = vi.fn();

        const result = await new GitActions(plugin).commit({
            fromAuto: true,
            mode: "all",
            commitMessage: "outside included",
        });

        expect(result).toEqual({
            status: "success",
            value: { status: "committed", files: 1 },
        });
        expect(await repo.show("HEAD:note.md")).toBe("outside changed");
        expect(await repo.show("HEAD:docs/vault.md")).toBe("vault base");
    });

    it("limits status data while counting staged files outside the vault", async () => {
        const repo = withCleanup(await createRepoWithOrigin());
        const vaultPath = await addVaultDirectory(repo);
        repo.write("docs/vault.md", "vault changed\n");
        repo.write("docs/new.md", "new vault file\n");
        repo.write("note.md", "outside unstaged\n");
        repo.write("outside-staged.md", "outside staged\n");
        await repo.git.add("outside-staged.md");
        const plugin = createFakePlugin();
        plugin.settings.limitToVault = true;
        const manager = createManager(
            repo.repoPath,
            repo.git,
            plugin,
            vaultPath
        );

        const status = await manager.status();

        expect(status.changed.map((file) => file.path).sort()).toEqual([
            "docs/new.md",
            "docs/vault.md",
        ]);
        expect(status.staged).toEqual([]);
        expect(status.stagedOutsideVault).toBe(1);
        expect(status.conflictedOutsideVault).toBe(0);

        const tree = manager.getTreeStructure(status.changed, "vault");
        expect(tree.map((item) => item.title).sort()).toEqual([
            "new.md",
            "vault.md",
        ]);
        expect(tree.map((item) => item.path).sort()).toEqual([
            "docs/new.md",
            "docs/vault.md",
        ]);
        expect(tree.map((item) => item.vaultPath).sort()).toEqual([
            "new.md",
            "vault.md",
        ]);
    });

    it("unstages and discards only changes inside the vault", async () => {
        const repo = withCleanup(await createRepoWithOrigin());
        const vaultPath = await addVaultDirectory(repo);
        repo.write("docs/vault.md", "vault changed\n");
        repo.write("note.md", "outside changed\n");
        await repo.git.add(["docs/vault.md", "note.md"]);
        const plugin = createFakePlugin();
        plugin.settings.limitToVault = true;
        const manager = createManager(
            repo.repoPath,
            repo.git,
            plugin,
            vaultPath
        );

        await manager.unstageAll({});
        expect(await repo.cachedDiffNames()).toBe("note.md");

        await manager.discardAll({});
        expect(readFileSync(path.join(vaultPath, "vault.md"), "utf8")).toBe(
            "vault base\n"
        );
        expect(readFileSync(path.join(repo.repoPath, "note.md"), "utf8")).toBe(
            "outside changed\n"
        );
    });

    it("counts conflicts outside the vault without listing unrelated changes", async () => {
        const repo = withCleanup(await createRepoWithOrigin());
        const vaultPath = await addVaultDirectory(repo);
        await createRemoteCommit(repo, {
            "docs/vault.md": "remote vault change\n",
            "note.md": "remote change\n",
        });
        repo.write("docs/vault.md", "local vault change\n");
        repo.write("note.md", "local change\n");
        await repo.git.add(["docs/vault.md", "note.md"]);
        await repo.git.commit("local change");
        await repo.git.fetch();
        await expect(repo.git.merge(["origin/main"])).rejects.toThrow();
        const plugin = createFakePlugin();
        plugin.settings.limitToVault = true;
        const manager = createManager(
            repo.repoPath,
            repo.git,
            plugin,
            vaultPath
        );

        const status = await manager.status();

        expect(status.conflicted).toEqual(["docs/vault.md"]);
        expect(status.conflictedOutsideVault).toBe(1);
        expect(status.changed).toEqual([]);
        expect(status.all.map((file) => file.path)).toEqual(["docs/vault.md"]);
    });
});

describe("SimpleGit.pull", () => {
    it("pulls remote changes and returns changed files", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await createRemoteCommit(repo);
        plugin.settings.syncMethod = "merge";
        plugin.settings.mergeStrategy = "none";

        const changes = await manager.pull();

        expect(changes).toEqual({
            status: "updated",
            files: [
                {
                    path: "remote.md",
                    workingDir: "P",
                    vaultPath: "remote.md",
                },
            ],
            outsideVault: 0,
        });
        expect(await repo.headMessage()).toBe("remote commit");
        expect(await repo.show("HEAD:remote.md")).toBe("remote");
        expect(await repo.statusPorcelain()).toBe("");
        expect(plugin.setPluginState.mock.calls).toEqual([
            [{ operation: GitOperation.pull }],
            [{ operation: GitOperation.idle }],
        ]);
        expect(plugin.app.workspace.trigger).toHaveBeenCalledWith(
            "obsidian-git:head-change"
        );
    });

    it("reports vault and outside-vault changes separately", async () => {
        const repo = withCleanup(await createRepoWithOrigin());
        const vaultPath = await addVaultDirectory(repo);
        await createRemoteCommit(repo, {
            "docs/remote.md": "vault remote\n",
            "outside-remote.md": "outside remote\n",
        });
        const plugin = createFakePlugin();
        plugin.settings.syncMethod = "merge";
        plugin.settings.mergeStrategy = "none";
        plugin.settings.limitToVault = true;
        const manager = createManager(
            repo.repoPath,
            repo.git,
            plugin,
            vaultPath
        );

        const changes = await manager.pull();

        expect(changes).toEqual({
            status: "updated",
            files: [
                {
                    path: "docs/remote.md",
                    workingDir: "P",
                    vaultPath: "remote.md",
                },
            ],
            outsideVault: 1,
        });
    });

    it("returns an explicit result when the branch is already up to date", async () => {
        const { plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        plugin.settings.syncMethod = "merge";
        plugin.settings.mergeStrategy = "none";

        const changes = await manager.pull();

        expect(changes).toEqual({ status: "up-to-date" });
        expect(plugin.app.workspace.trigger).toHaveBeenCalledWith(
            "obsidian-git:refs-changed"
        );
        expect(plugin.app.workspace.trigger).not.toHaveBeenCalledWith(
            "obsidian-git:head-change"
        );
        expect(plugin.setPluginState.mock.calls).toEqual([
            [{ operation: GitOperation.pull }],
            [{ operation: GitOperation.idle }],
        ]);
    });

    it("returns up-to-date when the local branch is ahead of upstream", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.appendAndCommit("note.md", "local\n", "local commit");
        const headBefore = await repo.head();
        plugin.settings.syncMethod = "merge";
        plugin.settings.mergeStrategy = "none";

        const changes = await manager.pull();

        expect(changes).toEqual({ status: "up-to-date" });
        expect(await repo.head()).toBe(headBefore);
        expect(plugin.app.workspace.trigger).not.toHaveBeenCalledWith(
            "obsidian-git:head-change"
        );
    });

    it("skips invoking git rebase when the local branch is strictly ahead of upstream", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.appendAndCommit("note.md", "local\n", "local commit");
        repo.write("note.md", "base\nlocal\ndirty\n");
        const headBefore = await repo.head();
        plugin.settings.syncMethod = "rebase";
        plugin.settings.rebaseAutoStash = "enabled";
        plugin.settings.mergeStrategy = "none";
        const rebaseSpy = vi.spyOn(manager.git, "rebase");

        const changes = await manager.pull();

        expect(changes).toEqual({ status: "up-to-date" });
        expect(rebaseSpy).not.toHaveBeenCalled();
        expect(await repo.head()).toBe(headBefore);
        expect(readFileSync(path.join(repo.repoPath, "note.md"), "utf8")).toBe(
            "base\nlocal\ndirty\n"
        );
        expect(await repo.raw(["stash", "list"])).toBe("");
        expect(plugin.app.workspace.trigger).not.toHaveBeenCalledWith(
            "obsidian-git:head-change"
        );
    });

    it("rebases when the same branch loses the upstream commit before integration", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkoutLocalBranch("replacement");
        await repo.writeAndCommit(
            "local.md",
            "replacement\n",
            "replacement local commit"
        );
        await repo.git.checkout("main");
        await repo.writeAndCommit("remote.md", "remote\n", "upstream commit");
        await repo.git.push(["--quiet"]);
        await repo.writeAndCommit("local.md", "old\n", "old local commit");
        plugin.settings.syncMethod = "rebase";
        plugin.settings.rebaseAutoStash = "enabled";
        plugin.settings.mergeStrategy = "none";

        // Move the same branch right after fetch, before pull decides whether
        // it needs to integrate the upstream commit.
        plugin.app.workspace.trigger.mockImplementationOnce((event) => {
            expect(event).toBe("obsidian-git:refs-changed");
            execFileSync("git", ["reset", "--hard", "replacement"], {
                cwd: repo.repoPath,
            });
        });

        await expect(manager.pull()).resolves.toMatchObject({
            status: "updated",
            files: [{ path: "remote.md" }],
        });
        expect(await repo.show("HEAD:remote.md")).toBe("remote");
        expect(await repo.show("HEAD:local.md")).toBe("replacement");
    });

    it("pushes ahead-only commits in commitAndSync without calling git rebase", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.appendAndCommit("note.md", "ahead\n", "ahead commit");
        repo.write("extra.md", "extra\n");
        plugin.settings.syncMethod = "rebase";
        plugin.settings.rebaseAutoStash = "enabled";
        plugin.settings.mergeStrategy = "none";
        plugin.settings.pullBeforePush = true;
        plugin.settings.disablePush = false;
        plugin.settings.autoCommitGlobMode = "exclude";
        plugin.settings.autoCommitGlobs = "";
        plugin.settings.commitMessage = "vault backup";
        plugin.updateCachedStatus = vi.fn(async () => manager.status());
        plugin.isAllInitialized = vi.fn().mockResolvedValue(true);
        plugin.tools = {
            hasTooBigFiles: vi.fn().mockResolvedValue(false),
        } as unknown as typeof plugin.tools;
        plugin.displayMessage = vi.fn();
        const rebaseSpy = vi.spyOn(manager.git, "rebase");
        const actions = new GitActions(plugin);

        const result = await actions.commitAndSync({ fromAutoBackup: false });

        expect(result).toEqual({
            status: "success",
            value: {
                status: "synced",
                commit: { status: "committed", files: 1 },
            },
        });
        expect(rebaseSpy).not.toHaveBeenCalled();
        expect(await repo.unpushedCount()).toBe(0);
    });

    it("resets an ahead-only branch back to upstream when sync method is reset", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        const remoteHead = await repo.head();
        await repo.appendAndCommit("note.md", "local\n", "local commit");
        plugin.settings.syncMethod = "reset";

        const changes = await manager.pull();

        expect(changes).toMatchObject({ status: "updated" });
        expect(await repo.head()).toBe(remoteHead);
        expect(readFileSync(path.join(repo.repoPath, "note.md"), "utf8")).toBe(
            "base\nlocal\n"
        );
    });

    it("still invokes rebase when a rebase-merge directory already exists on an ahead-only branch", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.appendAndCommit("note.md", "local\n", "local commit");
        const rebaseDir = path.join(repo.repoPath, ".git", "rebase-merge");
        mkdirSync(rebaseDir, { recursive: true });
        writeFileSync(path.join(rebaseDir, "autostash"), await repo.head());
        plugin.settings.syncMethod = "rebase";
        plugin.settings.rebaseAutoStash = "enabled";
        plugin.settings.mergeStrategy = "none";
        const rebaseSpy = vi.spyOn(manager.git, "rebase");

        await expect(manager.pull()).rejects.toThrow();
        expect(rebaseSpy).toHaveBeenCalledTimes(1);
    });

    it("does not return up-to-date on an ahead-only branch when the index has unmerged entries", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        repo.write("note.md", "base\nstash-side\n");
        await repo.raw(["stash", "push"]);
        await repo.appendAndCommit("note.md", "local-side\n", "local commit");
        await repo.raw(["stash", "apply"]).catch(() => undefined);
        expect(
            (await repo.raw(["ls-files", "-u", "-z"])).length
        ).toBeGreaterThan(0);
        plugin.settings.syncMethod = "rebase";
        plugin.settings.rebaseAutoStash = "enabled";
        plugin.settings.mergeStrategy = "none";
        const rebaseSpy = vi.spyOn(manager.git, "rebase");

        await expect(manager.pull()).rejects.toMatchObject({
            name: "GitConflictError",
            files: ["note.md"],
        });
        expect(rebaseSpy).toHaveBeenCalledTimes(1);
    });

    it("does not return up-to-date on an ahead-only branch when a resolved merge is still in progress", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkoutLocalBranch("side");
        await repo.writeAndCommit("side.md", "side\n", "side commit");
        await repo.git.checkout("main");
        await repo.appendAndCommit("note.md", "ahead\n", "ahead commit");
        await repo.raw(["merge", "--no-commit", "--no-ff", "side"]);
        expect(await manager.isMergeInProgress()).toBe(true);
        expect(await repo.raw(["ls-files", "-u", "-z"])).toBe("");

        plugin.settings.syncMethod = "rebase";
        plugin.settings.rebaseAutoStash = "disabled";
        plugin.settings.mergeStrategy = "none";
        const rebaseSpy = vi.spyOn(manager.git, "rebase");

        await expect(manager.pull()).rejects.toThrow();
        expect(rebaseSpy).toHaveBeenCalledTimes(1);
    });

    it.each(["cherry-pick", "revert"] as const)(
        "does not return up-to-date on an ahead-only branch when a resolved %s is still in progress",
        async (operation) => {
            const { repo, plugin, manager } = withCleanup(
                await createSimpleGitTestContext()
            );
            if (operation === "cherry-pick") {
                await repo.git.checkoutLocalBranch("cp");
                await repo.writeAndCommit("note.md", "base\ncp\n", "cp commit");
                await repo.git.checkout("main");
                await repo.appendAndCommit("note.md", "ahead\n", "ahead");
                await repo.raw(["cherry-pick", "cp"]).catch(() => undefined);
            } else {
                await repo.appendAndCommit("note.md", "second\n", "second");
                const secondCommit = await repo.head();
                await repo.appendAndCommit("note.md", "third\n", "third");
                await repo.raw(["revert", secondCommit]).catch(() => undefined);
            }
            repo.write("note.md", "base\nresolved\n");
            await repo.git.add(["note.md"]);
            const stateHead =
                operation === "cherry-pick"
                    ? "CHERRY_PICK_HEAD"
                    : "REVERT_HEAD";
            await expect(
                repo.raw(["rev-parse", "--verify", "--quiet", stateHead])
            ).resolves.toBeTruthy();
            expect(await repo.raw(["ls-files", "-u", "-z"])).toBe("");

            plugin.settings.syncMethod = "rebase";
            plugin.settings.rebaseAutoStash = "disabled";
            plugin.settings.mergeStrategy = "none";
            const rebaseSpy = vi.spyOn(manager.git, "rebase");

            await expect(manager.pull()).rejects.toThrow();
            expect(rebaseSpy).toHaveBeenCalledTimes(1);
        }
    );

    it("does not skip rebase when ahead-only local history contains a merge commit", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkoutLocalBranch("side");
        await repo.writeAndCommit("side.md", "side\n", "side commit");
        await repo.git.checkout("main");
        await repo.writeAndCommit("main.md", "main\n", "main commit");
        await repo.raw(["merge", "--no-ff", "-m", "merge side", "side"]);

        plugin.settings.syncMethod = "rebase";
        plugin.settings.rebaseAutoStash = "disabled";
        plugin.settings.mergeStrategy = "none";
        const rebaseSpy = vi.spyOn(manager.git, "rebase");

        await expect(manager.pull()).resolves.toMatchObject({
            status: "updated",
        });
        expect(rebaseSpy).toHaveBeenCalledTimes(1);
        expect(
            Number.parseInt(
                await repo.raw([
                    "rev-list",
                    "--count",
                    "--merges",
                    "origin/main..HEAD",
                ]),
                10
            )
        ).toBe(0);
    });

    it("handles shallow clones safely when local is ahead and when shallow history truncates ancestry", async () => {
        const { repo: originRepo } = withCleanup(
            await createSimpleGitTestContext()
        );
        await originRepo.appendAndCommit("note.md", "c2\n", "commit 2");
        await originRepo.git.push(["--quiet"]);

        const shallowDir = mkdtempSync(
            path.join(tmpdir(), "obsidian-git-shallow-")
        );
        try {
            await simpleGit({
                unsafe: { allowUnsafeProtocolOverride: true },
            }).clone(`file://${originRepo.remotePath}`, shallowDir, [
                "--depth=1",
                "--no-local",
            ]);
            const shallowGit = simpleGit({ baseDir: shallowDir });
            await shallowGit.addConfig("user.name", "Test");
            await shallowGit.addConfig("user.email", "test@example.com");
            writeFileSync(path.join(shallowDir, "local.md"), "ahead\n");
            await shallowGit.add(["local.md"]);
            await shallowGit.commit("local ahead");

            const shallowManager = createManager(shallowDir, shallowGit);
            shallowManager.plugin.settings.syncMethod = "rebase";
            shallowManager.plugin.settings.rebaseAutoStash = "enabled";
            shallowManager.plugin.settings.mergeStrategy = "none";
            const rebaseSpy = vi.spyOn(shallowManager.git, "rebase");

            // Local still contains origin/main within the shallow boundary.
            await expect(shallowManager.pull()).resolves.toEqual({
                status: "up-to-date",
            });
            expect(rebaseSpy).not.toHaveBeenCalled();

            // Advance remote with an unrelated commit and fetch at depth=1 so ancestry is truncated.
            await originRepo.appendAndCommit("remote.md", "r1\n", "r1");
            await originRepo.appendAndCommit("remote.md", "r2\n", "r2");
            await originRepo.git.push(["--quiet"]);
            await shallowGit.raw(["fetch", "--depth=1", "origin", "main"]);

            // Truncated local shallow history triggers rebase, which fetches and replays local commit on top of remote.
            await expect(shallowManager.pull()).resolves.toMatchObject({
                status: "updated",
                files: [{ path: "remote.md" }],
            });
            expect(rebaseSpy).toHaveBeenCalled();
            expect((await shallowGit.show(["HEAD:local.md"])).trim()).toBe(
                "ahead"
            );
            expect((await shallowGit.show(["HEAD:remote.md"])).trim()).toBe(
                "r1\nr2"
            );
        } finally {
            rmSync(shallowDir, { recursive: true, force: true });
        }
    });

    it("throws a shared conflict error without displaying it", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await createPullConflict(repo);
        plugin.settings.syncMethod = "merge";
        plugin.settings.mergeStrategy = "none";

        await expect(manager.pull()).rejects.toMatchObject({
            name: "GitConflictError",
            files: ["note.md"],
        });

        expect((await manager.status()).conflicted).toEqual(["note.md"]);
        expect(plugin.displayError).not.toHaveBeenCalled();
        expect(plugin.setPluginState).toHaveBeenLastCalledWith({
            operation: GitOperation.idle,
        });
    });

    it("does not commit conflict markers in the automatic run after a rebase stopped", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await createPullConflict(repo);
        plugin.settings.syncMethod = "rebase";
        plugin.settings.rebaseAutoStash = "enabled";
        plugin.settings.mergeStrategy = "none";
        plugin.settings.pullBeforePush = true;
        plugin.settings.autoCommitGlobMode = "exclude";
        plugin.settings.autoCommitGlobs = "";
        plugin.settings.autoCommitMessage = "vault backup";
        plugin.updateCachedStatus = vi.fn(async () => {
            const status = await manager.status();
            plugin.state.mergeInProgress = await manager.isMergeInProgress();
            plugin.state.rebaseInProgress = await manager.isRebaseInProgress();
            return status;
        });
        plugin.isAllInitialized = vi.fn().mockResolvedValue(true);
        plugin.tools = {
            hasTooBigFiles: vi.fn().mockResolvedValue(false),
        } as unknown as typeof plugin.tools;
        plugin.displayMessage = vi.fn();
        plugin.handleConflict = vi.fn();
        const actions = new GitActions(plugin);

        // The first run pulls with a rebase, which stops on the conflict.
        expect(await actions.commitAndSync({ fromAutoBackup: true })).toEqual({
            status: "failed",
        });
        expect(plugin.handleConflict).toHaveBeenCalledWith(["note.md"]);
        expect(await manager.isRebaseInProgress()).toBe(true);
        const headBefore = await repo.head();

        // Another file changes before the next run.
        repo.write("other.md", "unrelated\n");
        const result = await actions.commitAndSync({ fromAutoBackup: true });

        expect(result).toEqual({
            status: "success",
            value: {
                status: "skipped",
                reason: "commit-skipped",
                commit: { status: "skipped", reason: "rebase-in-progress" },
            },
        });
        expect(await repo.head()).toBe(headBefore);
        expect(await repo.show("HEAD:note.md")).not.toContain("<<<<<<<");
        expect(await repo.statusPorcelain()).toBe("UU note.md\n?? other.md");
    });

    it("autostashes local changes when rebasing with autostash enabled", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await createRemoteCommit(repo);
        repo.write("note.md", "local change\n");
        await repo.git.addConfig("rebase.autoStash", "false");
        plugin.settings.syncMethod = "rebase";
        plugin.settings.mergeStrategy = "none";
        plugin.settings.rebaseAutoStash = "enabled";

        const changes = await manager.pull();

        expect(changes).toEqual({
            status: "updated",
            files: [
                {
                    path: "remote.md",
                    workingDir: "P",
                    vaultPath: "remote.md",
                },
            ],
            outsideVault: 0,
        });
        expect(await repo.show("HEAD:remote.md")).toBe("remote");
        expect(readFileSync(path.join(repo.repoPath, "note.md"), "utf8")).toBe(
            "local change\n"
        );
        expect(await repo.raw(["stash", "list"])).toBe("");
    });

    it("disables autostash when rebasing even when Git enables it", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await createRemoteCommit(repo);
        repo.write("note.md", "local change\n");
        await repo.git.addConfig("rebase.autoStash", "true");
        const headBefore = await repo.head();
        plugin.settings.syncMethod = "rebase";
        plugin.settings.mergeStrategy = "none";
        plugin.settings.rebaseAutoStash = "disabled";

        await expect(manager.pull()).rejects.toThrow();
        expect(await repo.head()).toBe(headBefore);
        expect(readFileSync(path.join(repo.repoPath, "note.md"), "utf8")).toBe(
            "local change\n"
        );
        expect(plugin.displayError).not.toHaveBeenCalled();
    });

    it("uses the Git autostash configuration when requested", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await createRemoteCommit(repo);
        repo.write("note.md", "local change\n");
        await repo.git.addConfig("rebase.autoStash", "true");
        plugin.settings.syncMethod = "rebase";
        plugin.settings.mergeStrategy = "none";
        plugin.settings.rebaseAutoStash = "git-config";

        const changes = await manager.pull();

        expect(changes).toMatchObject({
            status: "updated",
            files: [{ path: "remote.md" }],
        });
        expect(await repo.show("HEAD:remote.md")).toBe("remote");
        expect(readFileSync(path.join(repo.repoPath, "note.md"), "utf8")).toBe(
            "local change\n"
        );
        expect(await repo.raw(["stash", "list"])).toBe("");
    });

    it("clears progress when done without manually setting pull progress", async () => {
        const { plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        plugin.settings.syncMethod = "merge";
        plugin.settings.mergeStrategy = "none";
        const statusBar = addStatusBar(plugin);

        await manager.pull();

        expect(statusBar.displayProgress).not.toHaveBeenCalled();
        expect(statusBar.clearProgress).toHaveBeenCalledWith(false);
    });

    it("resets the current branch to upstream when sync method is reset", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await createRemoteCommit(repo);
        plugin.settings.syncMethod = "reset";

        const changes = await manager.pull();

        expect(changes).toEqual({
            status: "updated",
            files: [
                {
                    path: "remote.md",
                    workingDir: "P",
                    vaultPath: "remote.md",
                },
            ],
            outsideVault: 0,
        });
        expect(await repo.headMessage()).toBe("remote commit");
        expect(await repo.show("HEAD:remote.md")).toBe("remote");
        expect(plugin.app.workspace.trigger).toHaveBeenCalledWith(
            "obsidian-git:head-change"
        );
    });

    it("reports an error when no current branch is checked out", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.raw(["checkout", "--quiet", "--detach"]);
        const fetch = vi.spyOn(manager.git, "fetch");

        await expect(manager.pull()).rejects.toThrow(
            "No current branch found. Cannot pull."
        );
        expect(plugin.displayError).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(plugin.setPluginState.mock.calls).toEqual([
            [{ operation: GitOperation.pull }],
            [{ operation: GitOperation.idle }],
        ]);
    });

    it("updates submodules only when no tracking branch exists", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkoutLocalBranch("local-only");
        const headBefore = await repo.head();
        plugin.settings.updateSubmodules = true;

        const changes = await manager.pull();

        expect(changes).toEqual({
            status: "skipped",
            reason: "no-upstream",
        });
        expect(await repo.head()).toBe(headBefore);
        expect(plugin.log).toHaveBeenCalledWith(
            "No tracking branch found. Ignoring pull of main repo and updated submodules only."
        );
        expect(plugin.app.workspace.trigger).not.toHaveBeenCalled();
    });

    it("skips pulling when no tracking branch exists", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkoutLocalBranch("local-only");
        const headBefore = await repo.head();

        const changes = await manager.pull();

        expect(changes).toEqual({
            status: "skipped",
            reason: "no-upstream",
        });
        expect(await repo.head()).toBe(headBefore);
        expect(plugin.log).toHaveBeenCalledWith(
            "No tracking branch found. Ignoring pull."
        );
        expect(plugin.displayError).not.toHaveBeenCalled();
        expect(plugin.app.workspace.trigger).not.toHaveBeenCalled();
    });

    it("updates submodules via their tracking branches when refs/remotes/<remote>/HEAD is missing (#806)", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        const allowFileProtocol = {
            unsafe: { allowUnsafeProtocolOverride: true },
        };

        // Leaf submodule remote whose HEAD points to unborn master while commits live on dev
        const leafRemotePath = path.join(repo.dir, "remote-leaf.git");
        await simpleGit(repo.dir).raw([
            "init",
            "--bare",
            "-b",
            "master",
            leafRemotePath,
        ]);
        const leafAuthorPath = path.join(repo.dir, "leaf-author");
        mkdirSync(leafAuthorPath);
        const leafAuthorGit = simpleGit(leafAuthorPath);
        await leafAuthorGit.raw(["init", "-b", "dev"]);
        await leafAuthorGit.addConfig("user.email", "test@example.com");
        await leafAuthorGit.addConfig("user.name", "Test User");
        writeFileSync(path.join(leafAuthorPath, "leaf.md"), "leaf v1\n");
        await leafAuthorGit.add("leaf.md");
        await leafAuthorGit.commit("leaf v1");
        await leafAuthorGit.addRemote("origin", leafRemotePath);
        await leafAuthorGit.push(["-u", "origin", "dev", "--quiet"]);

        // Parent submodule remote whose HEAD points to unborn master while commits live on mainSub
        const midRemotePath = path.join(repo.dir, "remote-mid.git");
        await simpleGit(repo.dir).raw([
            "init",
            "--bare",
            "-b",
            "master",
            midRemotePath,
        ]);
        const midAuthorPath = path.join(repo.dir, "mid-author");
        mkdirSync(midAuthorPath);
        const midAuthorGit = simpleGit(midAuthorPath, allowFileProtocol);
        await midAuthorGit.raw(["init", "-b", "mainSub"]);
        await midAuthorGit.addConfig("user.email", "test@example.com");
        await midAuthorGit.addConfig("user.name", "Test User");
        await midAuthorGit.raw([
            "-c",
            "protocol.file.allow=always",
            "clone",
            "-b",
            "dev",
            leafRemotePath,
            path.join(midAuthorPath, "nested/leaf"),
        ]);
        await midAuthorGit.raw([
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "--name",
            "custom_leaf",
            leafRemotePath,
            "nested/leaf",
        ]);
        writeFileSync(path.join(midAuthorPath, "mid.md"), "mid v1\n");
        await midAuthorGit.add("mid.md");
        await midAuthorGit.commit("mid v1");
        await midAuthorGit.addRemote("origin", midRemotePath);
        await midAuthorGit.push(["-u", "origin", "mainSub", "--quiet"]);

        // Register parent + nested submodule in the vault repo without refs/remotes/origin/HEAD
        const subInRepoPath = path.join(repo.repoPath, "emrd113_brain");
        await simpleGit(repo.repoPath, allowFileProtocol).raw([
            "-c",
            "protocol.file.allow=always",
            "clone",
            "-b",
            "mainSub",
            midRemotePath,
            subInRepoPath,
        ]);
        const nestedInRepoPath = path.join(subInRepoPath, "nested/leaf");
        await simpleGit(subInRepoPath, allowFileProtocol).raw([
            "-c",
            "protocol.file.allow=always",
            "clone",
            "-b",
            "dev",
            leafRemotePath,
            nestedInRepoPath,
        ]);
        await simpleGit(subInRepoPath).raw(["submodule", "init"]);
        await simpleGit(repo.repoPath, allowFileProtocol).raw([
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            midRemotePath,
            "emrd113_brain",
        ]);
        await repo.git.commit("add submodule");
        await repo.git.push(["--quiet"]);

        await simpleGit(repo.repoPath, allowFileProtocol).addConfig(
            "protocol.file.allow",
            "always"
        );
        await simpleGit(subInRepoPath, allowFileProtocol).addConfig(
            "protocol.file.allow",
            "always"
        );
        await simpleGit(nestedInRepoPath, allowFileProtocol).addConfig(
            "protocol.file.allow",
            "always"
        );

        expect(
            (
                await simpleGit(subInRepoPath).raw([
                    "for-each-ref",
                    "--format=%(refname)",
                    "refs/remotes/origin/HEAD",
                ])
            ).trim()
        ).toBe("");

        // Advance both submodule remotes
        writeFileSync(path.join(leafAuthorPath, "leaf.md"), "leaf v2\n");
        await leafAuthorGit.add("leaf.md");
        await leafAuthorGit.commit("leaf v2");
        await leafAuthorGit.push(["--quiet"]);

        writeFileSync(path.join(midAuthorPath, "mid.md"), "mid v2\n");
        await midAuthorGit.add("mid.md");
        await midAuthorGit.commit("mid v2");
        await midAuthorGit.push(["--quiet"]);

        plugin.settings.updateSubmodules = true;
        await expect(manager.pull()).resolves.toEqual({ status: "up-to-date" });

        expect(readFileSync(path.join(subInRepoPath, "mid.md"), "utf8")).toBe(
            "mid v2\n"
        );
        expect(
            readFileSync(path.join(nestedInRepoPath, "leaf.md"), "utf8")
        ).toBe("leaf v2\n");
    }, 15000);

    it("falls back to the remote HEAD symref for a detached submodule without local origin/HEAD", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        const allowFileProtocol = {
            unsafe: { allowUnsafeProtocolOverride: true },
        };

        const subRemotePath = path.join(repo.dir, "remote-detached.git");
        await simpleGit(repo.dir).raw([
            "init",
            "--bare",
            "-b",
            "main",
            subRemotePath,
        ]);
        const subAuthorPath = path.join(repo.dir, "detached-author");
        mkdirSync(subAuthorPath);
        const subAuthorGit = simpleGit(subAuthorPath);
        await subAuthorGit.raw(["init", "-b", "main"]);
        await subAuthorGit.addConfig("user.email", "test@example.com");
        await subAuthorGit.addConfig("user.name", "Test User");
        writeFileSync(path.join(subAuthorPath, "sub.md"), "v1\n");
        await subAuthorGit.add("sub.md");
        await subAuthorGit.commit("v1");
        await subAuthorGit.addRemote("origin", subRemotePath);
        await subAuthorGit.push(["-u", "origin", "main", "--quiet"]);

        await simpleGit(repo.repoPath, allowFileProtocol).raw([
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            subRemotePath,
            "sub",
        ]);
        await repo.git.commit("add sub");
        await repo.git.push(["--quiet"]);

        const subInRepoPath = path.join(repo.repoPath, "sub");
        const subGit = simpleGit(subInRepoPath, {
            allowConfig: ["remote.origin.followRemoteHead"],
        });
        await subGit.raw(["checkout", "--detach", "HEAD"]);
        await subGit.raw([
            "update-ref",
            "-d",
            "--no-deref",
            "refs/remotes/origin/HEAD",
        ]);
        await subGit.addConfig("remote.origin.followRemoteHead", "never");
        await simpleGit(repo.repoPath, allowFileProtocol).addConfig(
            "protocol.file.allow",
            "always"
        );
        await simpleGit(subInRepoPath, allowFileProtocol).addConfig(
            "protocol.file.allow",
            "always"
        );

        writeFileSync(path.join(subAuthorPath, "sub.md"), "v2\n");
        await subAuthorGit.add("sub.md");
        await subAuthorGit.commit("v2");
        await subAuthorGit.push(["--quiet"]);

        plugin.settings.updateSubmodules = true;
        await expect(manager.pull()).resolves.toEqual({ status: "up-to-date" });
        expect(readFileSync(path.join(subInRepoPath, "sub.md"), "utf8")).toBe(
            "v2\n"
        );
    }, 15000);

    it("preserves explicit submodule.<name>.branch and respects limitToVault", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext({
                getVaultOptions: (r) => {
                    mkdirSync(path.join(r.repoPath, "obsidian/vault"), {
                        recursive: true,
                    });
                    r.write("obsidian/vault/note.md", "vault\n");
                    return {
                        vaultPath: path.join(r.repoPath, "obsidian/vault"),
                    };
                },
            })
        );
        const allowFileProtocol = {
            unsafe: { allowUnsafeProtocolOverride: true },
        };

        const subRemotePath = path.join(repo.dir, "remote-scoped.git");
        await simpleGit(repo.dir).raw([
            "init",
            "--bare",
            "-b",
            "master",
            subRemotePath,
        ]);
        const subAuthorPath = path.join(repo.dir, "scoped-author");
        mkdirSync(subAuthorPath);
        const subAuthorGit = simpleGit(subAuthorPath);
        await subAuthorGit.raw(["init", "-b", "main"]);
        await subAuthorGit.addConfig("user.email", "test@example.com");
        await subAuthorGit.addConfig("user.name", "Test User");
        writeFileSync(path.join(subAuthorPath, "item.md"), "base\n");
        await subAuthorGit.add("item.md");
        await subAuthorGit.commit("base");
        await subAuthorGit.addRemote("origin", subRemotePath);
        await subAuthorGit.push(["-u", "origin", "main", "--quiet"]);
        await subAuthorGit.checkoutLocalBranch("release");
        await subAuthorGit.push(["-u", "origin", "release", "--quiet"]);

        const inVaultSubPath = path.join(repo.repoPath, "obsidian/vault/sub");
        const explicitSubPath = path.join(
            repo.repoPath,
            "obsidian/vault/explicit-sub"
        );
        const outVaultSubPath = path.join(repo.repoPath, "outside-sub");
        for (const [relPath, absPath] of [
            ["obsidian/vault/sub", inVaultSubPath],
            ["obsidian/vault/explicit-sub", explicitSubPath],
            ["outside-sub", outVaultSubPath],
        ] as const) {
            await simpleGit(repo.repoPath, allowFileProtocol).raw([
                "-c",
                "protocol.file.allow=always",
                "clone",
                "-b",
                "main",
                subRemotePath,
                absPath,
            ]);
            await simpleGit(repo.repoPath, allowFileProtocol).raw([
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                subRemotePath,
                relPath,
            ]);
            await simpleGit(absPath, allowFileProtocol).addConfig(
                "protocol.file.allow",
                "always"
            );
        }
        // Configure explicit branch = release in .gitmodules only for explicit-sub
        await simpleGit(repo.repoPath, {
            allowConfig: ["submodule.*.branch"],
        }).raw([
            "config",
            "--file",
            ".gitmodules",
            "submodule.obsidian/vault/explicit-sub.branch",
            "release",
        ]);
        await repo.git.add(["-A"]);
        await repo.git.commit("add scoped submodules");
        await repo.git.push(["--quiet"]);
        await simpleGit(repo.repoPath, allowFileProtocol).addConfig(
            "protocol.file.allow",
            "always"
        );

        // Advance both main and release differently on remote
        await subAuthorGit.checkout("main");
        writeFileSync(path.join(subAuthorPath, "item.md"), "main-v2\n");
        await subAuthorGit.add("item.md");
        await subAuthorGit.commit("main v2");
        await subAuthorGit.push(["--quiet"]);

        await subAuthorGit.checkout("release");
        writeFileSync(path.join(subAuthorPath, "item.md"), "release-v2\n");
        await subAuthorGit.add("item.md");
        await subAuthorGit.commit("release v2");
        await subAuthorGit.push(["--quiet"]);

        plugin.settings.updateSubmodules = true;
        plugin.settings.limitToVault = true;

        await expect(manager.pull()).resolves.toEqual({ status: "up-to-date" });
        expect(readFileSync(path.join(inVaultSubPath, "item.md"), "utf8")).toBe(
            "main-v2\n"
        );
        expect(
            readFileSync(path.join(explicitSubPath, "item.md"), "utf8")
        ).toBe("release-v2\n");
        expect(
            readFileSync(path.join(outVaultSubPath, "item.md"), "utf8")
        ).toBe("base\n");
    }, 15000);
});

describe("SimpleGit.push", () => {
    it("notifies history after push updates remote refs without changing HEAD", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.appendAndCommit("note.md", "local\n", "local commit");
        const head = await repo.head();
        const before = await manager.log(undefined, false, 50);
        expect(before[0]!.refs).not.toContain("origin/main");

        const snapshots: ReturnType<typeof manager.log>[] = [];
        plugin.app.workspace.trigger.mockImplementation((event) => {
            if (event === "obsidian-git:refs-changed") {
                snapshots.push(manager.log(undefined, false, 50));
            }
        });
        await manager.push();

        expect(snapshots).toHaveLength(1);
        const refreshed = await snapshots[0]!;
        expect(refreshed[0]!.refs).toContain("origin/main");
        expect(await repo.head()).toBe(head);
        expect(await repo.unpushedCount()).toBe(0);
        expect(plugin.app.workspace.trigger).not.toHaveBeenCalledWith(
            "obsidian-git:head-change"
        );
    });

    it("pushes local commits and returns the changed file count", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.appendAndCommit("note.md", "local\n", "local commit");

        const result = await manager.push();

        expect(result).toEqual({ status: "pushed", files: 1 });
        expect(await repo.unpushedCount()).toBe(0);
        expect(await repo.show("origin/main:note.md")).toBe("base\nlocal");
        expect(plugin.setPluginState.mock.calls).toEqual([
            [{ operation: GitOperation.push }],
            [{ operation: GitOperation.idle }],
        ]);
    });

    it("returns null when pushing without a tracking branch", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkoutLocalBranch("local-only");
        await repo.git.addConfig("push.default", "current");
        await repo.writeAndCommit("local-only.md", "local\n", "local only");

        expect(await manager.canPush()).toBe(true);
        const result = await manager.push();

        expect(result).toEqual({ status: "pushed", files: null });
        expect(await manager.canPush()).toBe(false);
        expect(
            await repo.raw(["ls-remote", "--heads", "origin", "local-only"])
        ).toContain(await repo.head());
        expect(plugin.setPluginState.mock.calls).toEqual([
            [{ operation: GitOperation.push }],
            [{ operation: GitOperation.idle }],
        ]);
    });

    it("uses the push target when it differs from the upstream branch", async () => {
        const { repo, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkoutLocalBranch("dev");
        await repo.raw(["branch", "--set-upstream-to=origin/main", "dev"]);
        await repo.git.addConfig("push.default", "current");
        await repo.writeAndCommit(
            "dev-only.md",
            "published\n",
            "published on dev"
        );
        await repo.git.push(["--quiet"]);

        expect(await manager.getUnpushedCommits()).toBe(0);
        expect(await manager.canPush()).toBe(false);

        await repo.writeAndCommit("new.md", "new\n", "new on dev");

        expect(await manager.getUnpushedCommits()).toBe(1);
        expect(await manager.canPush()).toBe(true);
        expect(await manager.push()).toEqual({ status: "pushed", files: 1 });
        expect(await manager.getUnpushedCommits()).toBe(0);
        expect(await manager.canPush()).toBe(false);
    });

    it("clears progress when done without manually setting push progress", async () => {
        const { plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        const statusBar = addStatusBar(plugin);

        await expect(manager.push()).resolves.toEqual({
            status: "up-to-date",
        });

        expect(statusBar.displayProgress).not.toHaveBeenCalled();
        expect(statusBar.clearProgress).toHaveBeenCalledWith(false);
    });

    it("returns a blocked result when no current branch is checked out", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.raw(["checkout", "--quiet", "--detach"]);
        const push = vi.spyOn(manager.git, "push");

        const result = await manager.push();

        expect(result).toEqual({ status: "blocked", reason: "no-branch" });
        expect(plugin.displayError).not.toHaveBeenCalled();
        expect(push).not.toHaveBeenCalled();
        expect(plugin.setPluginState.mock.calls).toEqual([
            [{ operation: GitOperation.push }],
            [{ operation: GitOperation.idle }],
        ]);
    });

    it("updates submodules only when no push target exists", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkoutLocalBranch("local-only");
        await repo.writeAndCommit("local-only.md", "local\n", "local only");
        plugin.settings.updateSubmodules = true;

        const result = await manager.push();

        expect(result).toEqual({
            status: "skipped",
            reason: "no-upstream",
        });
        expect(
            await repo.raw(["ls-remote", "--heads", "origin", "local-only"])
        ).toBe("");
        expect(plugin.log).toHaveBeenCalledWith(
            "No push target found. Ignoring push of main repo and updating submodules only."
        );
    });
});

describe("SimpleGit.branchInfo", () => {
    it("returns the current branch, its upstream and all local branches", async () => {
        const { repo, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.raw(["branch", "feature"]);

        expect(await manager.branchInfo()).toEqual({
            current: "main",
            tracking: "origin/main",
            branches: ["feature", "main"],
        });
    });

    it("parses the upstream from tab-delimited branch output", async () => {
        const raw = vi.fn((args: string[]) => {
            if (args[0] === "symbolic-ref") {
                return Promise.resolve("main\n");
            }
            return Promise.resolve(
                [
                    "refs/heads/feature\torigin/feature",
                    "refs/heads/main\torigin/main",
                    "",
                ].join("\n")
            );
        });
        const { manager } = withCleanup(
            await createSimpleGitTestContext({
                gitClient: { raw } as unknown as SimpleGitClient,
            })
        );

        await expect(manager.branchInfo()).resolves.toEqual({
            current: "main",
            tracking: "origin/main",
            branches: ["feature", "main"],
        });
        expect(raw).toHaveBeenCalledWith([
            "branch",
            "--list",
            "--no-color",
            "--format=%(refname)%09%(upstream:short)",
        ]);
    });

    it("keeps the branch order from branch.sort", async () => {
        const { repo, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.raw(["branch", "feature"]);
        await repo.git.addConfig("branch.sort", "-refname");

        expect((await manager.branchInfo()).branches).toEqual([
            "main",
            "feature",
        ]);
    });

    it("returns the upstream after setting it for a non-default branch", async () => {
        const { repo, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkoutLocalBranch("feature");
        await repo.raw(["branch", "--set-upstream-to=origin/main", "feature"]);

        expect(await manager.branchInfo()).toEqual({
            current: "feature",
            tracking: "origin/main",
            branches: ["feature", "main"],
        });
    });

    it("returns no upstream for a branch without one", async () => {
        const { repo, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkoutLocalBranch("local-only");

        expect(await manager.branchInfo()).toEqual({
            current: "local-only",
            tracking: undefined,
            branches: ["local-only", "main"],
        });
    });

    it("returns no current branch when HEAD is detached", async () => {
        const { repo, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.raw(["checkout", "--quiet", "--detach"]);

        expect(await manager.branchInfo()).toEqual({
            current: undefined,
            tracking: undefined,
            branches: ["main"],
        });
    });

    it("returns the current branch before the first commit", async () => {
        const { manager } = withCleanup(
            await createSimpleGitTestContext({
                fixture: createEmptyRepo,
            })
        );

        expect(await manager.branchInfo()).toEqual({
            current: "main",
            tracking: undefined,
            branches: [],
        });
    });
});

describe("SimpleGit.fetch", () => {
    it("sets the fetch operation and clears progress when done", async () => {
        const { plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        const statusBar = addStatusBar(plugin);

        await manager.fetch();

        expect(plugin.app.workspace.trigger).toHaveBeenCalledWith(
            "obsidian-git:refs-changed"
        );
        expect(statusBar.displayProgress).not.toHaveBeenCalled();
        expect(statusBar.clearProgress).toHaveBeenCalledWith(false);
        expect(plugin.setPluginState.mock.calls).toEqual([
            [{ operation: GitOperation.fetch }],
            [{ operation: GitOperation.idle }],
        ]);
    });
});

describe("SimpleGit.checkout", () => {
    it("sets the checkout operation and clears progress when done", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkout(["--quiet", "-b", "feature"]);
        await repo.git.checkout(["--quiet", "main"]);
        const statusBar = addStatusBar(plugin);

        await manager.checkout("feature");

        expect(await repo.git.revparse(["--abbrev-ref", "HEAD"])).toBe(
            "feature"
        );
        expect(statusBar.displayProgress).not.toHaveBeenCalled();
        expect(statusBar.clearProgress).toHaveBeenCalledWith(false);
        expect(plugin.setPluginState.mock.calls).toEqual([
            [{ operation: GitOperation.checkout }],
            [{ operation: GitOperation.idle }],
        ]);
    });
});

describe("SimpleGit progress", () => {
    it("maps simple-git progress events to status bar progress", async () => {
        const { manager } = withCleanup(await createSimpleGitTestContext());
        const mapper = manager as unknown as ProgressMapper;

        expect(
            mapper.toGitProgress({
                method: "fetch",
                stage: "receiving",
                progress: 42,
                processed: 12,
                total: 28,
            })
        ).toEqual({
            action: "Fetching",
            stage: "receiving",
            progress: 42,
            processed: 12,
            total: 28,
        });

        expect(
            mapper.toGitProgress({
                method: "push",
                stage: "writing",
                progress: 75,
                processed: 3,
                total: 4,
            })
        ).toEqual({
            action: "Pushing",
            stage: "writing",
            progress: 75,
            processed: 3,
            total: 4,
        });

        expect(
            mapper.toGitProgress({
                method: "checkout",
                stage: "updating",
                progress: 25,
                processed: 1,
                total: 4,
            })
        ).toEqual({
            action: "Checking out",
            stage: "updating",
            progress: 25,
            processed: 1,
            total: 4,
        });
    });
});

describe("SimpleGit.squashAllUnpushedCommits", () => {
    it("squashes multiple unpushed commits into one commit with the previous HEAD message", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.appendAndCommit("note.md", "one\n", "commit one");
        await repo.appendAndCommit("note.md", "two\n", "commit two");

        await manager.squashAllUnpushedCommits();

        expect(await repo.unpushedCount()).toBe(1);
        expect(await repo.headMessage()).toBe("commit two");
        expect(await repo.statusPorcelain()).toBe("");
        expect(await repo.show("HEAD:note.md")).toBe("base\none\ntwo");
        expect(plugin.setPluginState.mock.calls).toEqual([
            [{ operation: GitOperation.commit }],
            [{ operation: GitOperation.idle }],
        ]);
        expect(plugin.app.workspace.trigger).toHaveBeenCalledWith(
            "obsidian-git:head-change"
        );
    });

    it("squashes against the push target when it differs from the upstream branch", async () => {
        const { repo, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkoutLocalBranch("dev");
        await repo.raw(["branch", "--set-upstream-to=origin/main", "dev"]);
        await repo.git.addConfig("push.default", "current");
        await repo.appendAndCommit(
            "note.md",
            "published\n",
            "published on dev"
        );
        await repo.git.push(["--quiet"]);
        const publishedHead = await repo.head();
        await repo.appendAndCommit("note.md", "one\n", "commit one");
        await repo.appendAndCommit("note.md", "two\n", "commit two");

        await manager.squashAllUnpushedCommits();

        expect(await repo.unpushedCount("origin/dev")).toBe(1);
        expect(await repo.raw(["rev-parse", "HEAD^"])).toBe(publishedHead);
        expect(await repo.show("HEAD:note.md")).toBe(
            "base\npublished\none\ntwo"
        );
        await expect(repo.git.push(["--quiet"])).resolves.toBeDefined();
        expect(await repo.raw(["rev-parse", "origin/dev"])).toBe(
            await repo.head()
        );
    });

    it("does nothing when there is only one unpushed commit", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.appendAndCommit("note.md", "one\n", "commit one");
        const headBefore = await repo.head();

        await manager.squashAllUnpushedCommits();

        expect(await repo.head()).toBe(headBefore);
        expect(await repo.unpushedCount()).toBe(1);
        expect(plugin.setPluginState).not.toHaveBeenCalled();
        expect(plugin.app.workspace.trigger).not.toHaveBeenCalled();
    });

    it("does nothing before the push target has been created", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkoutLocalBranch("dev");
        await repo.raw(["branch", "--set-upstream-to=origin/main", "dev"]);
        await repo.git.addConfig("push.default", "current");
        await repo.appendAndCommit("note.md", "one\n", "commit one");
        await repo.appendAndCommit("note.md", "two\n", "commit two");
        const headBefore = await repo.head();

        await manager.squashAllUnpushedCommits();

        expect(await repo.head()).toBe(headBefore);
        expect(plugin.setPluginState).not.toHaveBeenCalled();
        expect(plugin.app.workspace.trigger).not.toHaveBeenCalled();
    });

    it("does nothing when staged changes are present", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.appendAndCommit("note.md", "one\n", "commit one");
        await repo.appendAndCommit("note.md", "two\n", "commit two");
        repo.write("staged.md", "staged\n");
        await repo.git.add("staged.md");
        const headBefore = await repo.head();

        await manager.squashAllUnpushedCommits();

        expect(await repo.head()).toBe(headBefore);
        expect(await repo.unpushedCount()).toBe(2);
        expect(await repo.cachedDiffNames()).toBe("staged.md");
        expect(plugin.setPluginState).not.toHaveBeenCalled();
        expect(plugin.app.workspace.trigger).not.toHaveBeenCalled();
    });

    it("does nothing when unpushed history contains a merge commit", async () => {
        const { repo, plugin, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        await repo.git.checkout(["--quiet", "-b", "feature"]);
        await repo.writeAndCommit("feature.md", "feature\n", "feature");
        await repo.git.checkout(["--quiet", "main"]);
        await repo.writeAndCommit("main.md", "main\n", "main");
        await repo.git.raw([
            "merge",
            "--quiet",
            "--no-ff",
            "feature",
            "-m",
            "merge feature",
        ]);
        const headBefore = await repo.head();

        await manager.squashAllUnpushedCommits();

        expect(await repo.head()).toBe(headBefore);
        expect(await repo.mergeCommitCount()).toBe(1);
        expect(plugin.setPluginState).not.toHaveBeenCalled();
        expect(plugin.app.workspace.trigger).not.toHaveBeenCalled();
    });
});

describe("SimpleGit.show", () => {
    it("applies the configured textconv filter", async () => {
        const { repo, manager } = withCleanup(
            await createSimpleGitTestContext()
        );
        repo.write(".gitattributes", "*.secret diff=upper\n");
        await repo.writeAndCommit("note.secret", "hidden\n", "add secret");
        await manager.setConfig("diff.upper.textconv", "tr a-z A-Z <");

        const content = await manager.show("HEAD", "note.secret");

        expect(content).toBe("HIDDEN\n");
    });
});
