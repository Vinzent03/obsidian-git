import { mkdirSync } from "fs";
import path from "path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import ObsidianGit from "../src/main";
import { DEFAULT_SETTINGS } from "../src/constants";
import { GitActions } from "../src/gitActions";
import type { GitManager } from "../src/gitManager/gitManager";
import * as shellEnvironment from "../src/gitManager/shellEnvironment";
import { PromiseQueue } from "../src/promiseQueue";
import { withCleanup } from "./helpers/cleanup";
import { createFakePlugin, type FakePlugin } from "./helpers/createFakePlugin";
import { createSimpleGitTestContext } from "./helpers/simpleGit";

// Lifecycle tests do not mount the two views that import Svelte components.
vi.mock("../src/ui/sourceControl/sourceControl", () => ({ default: class {} }));
vi.mock("../src/ui/history/historyView", () => ({ default: class {} }));

function attachLifecycle(plugin: FakePlugin) {
    Object.setPrototypeOf(plugin, ObsidianGit.prototype);
    plugin.promiseQueue = new PromiseQueue();
    return plugin;
}

function host() {
    const plugin = attachLifecycle(createFakePlugin());
    const checkRequirements = vi
        .fn<GitManager["checkRequirements"]>()
        .mockResolvedValue("valid");
    const updateGitPath = vi
        .fn<GitManager["updateGitPath"]>()
        .mockResolvedValue(undefined);
    plugin.gitReady = true;
    plugin.repositoryMissing = false;
    plugin.gitManager = {
        checkRequirements,
        updateGitPath,
    } as unknown as GitManager;
    plugin.localStorage.setGitPath = vi.fn();
    return { plugin, checkRequirements, updateGitPath };
}

async function startupContext() {
    const context = withCleanup(await createSimpleGitTestContext());
    const plugin = attachLifecycle(context.plugin);
    plugin.settings = {
        ...DEFAULT_SETTINGS,
        ...plugin.settings,
        importShellEnvironment: true,
        showStatusBar: false,
        showBranchStatusBar: false,
    };
    plugin.localStorage.getPluginDisabled = () => false;
    plugin.localStorage.getPausedAutomatics = () => false;
    plugin.editorIntegration = {
        onReady: vi.fn(),
        onUnloadPlugin: vi.fn(),
    } as unknown as FakePlugin["editorIntegration"];
    plugin.automaticsManager = {
        init: vi.fn(() => Promise.resolve()),
        unload: vi.fn(),
    } as unknown as FakePlugin["automaticsManager"];
    plugin.tools = {
        hasTooBigFiles: vi.fn(() => Promise.resolve(false)),
    } as unknown as FakePlugin["tools"];
    plugin.displayMessage = vi.fn();
    plugin.gitActions = new GitActions(plugin);
    plugin.intervalsToClear = [];
    plugin.debRefresh = Object.assign(vi.fn(), {
        cancel: vi.fn(),
    }) as unknown as FakePlugin["debRefresh"];
    withCleanup({ cleanup: () => plugin.unloadPlugin() });
    return { ...context, plugin };
}

function deferredEnvironment() {
    let resolve!: (env: NodeJS.ProcessEnv) => void;
    const promise = new Promise<NodeJS.ProcessEnv>((complete) => {
        resolve = complete;
    });
    return { promise, resolve };
}

describe.skipIf(process.platform === "win32")("Git initialization", () => {
    it("shares a delayed shell import with a queued commit and other readiness checks", async () => {
        const { plugin, repo } = await startupContext();
        const environment = deferredEnvironment();
        const resolver = vi
            .spyOn(shellEnvironment, "resolveShellEnvironment")
            .mockReturnValue(environment.promise);
        onTestFinished(() => {
            environment.resolve({ ...process.env });
            resolver.mockRestore();
        });
        repo.write("note.md", "commit during startup\n");
        await repo.git.add("note.md");
        const initialHead = await repo.head();
        const startup = plugin.init({ fromReload: false });
        await vi.waitFor(() => expect(resolver).toHaveBeenCalledOnce());
        const manager = plugin.gitManager;
        const commit = vi.spyOn(manager, "commit");
        const ready = plugin.isAllInitialized();
        const secondInit = plugin.init({ fromReload: true });
        const committing = new Promise((resolve) => {
            plugin.promiseQueue.addTask(
                () =>
                    plugin.gitActions.commit({
                        fromAuto: false,
                        mode: "staged",
                        commitMessage: "commit after shell import",
                    }),
                resolve
            );
        });
        // Let the queued command reach its readiness check while import waits.
        await Promise.resolve();
        await Promise.resolve();
        expect(plugin.gitReady).toBe(false);
        expect(plugin.gitManager).toBe(manager);
        expect(resolver).toHaveBeenCalledOnce();
        expect(commit).not.toHaveBeenCalled();
        expect(await repo.head()).toBe(initialHead);

        environment.resolve({ ...process.env });
        await Promise.all([startup, secondInit]);
        expect(await ready).toBe(true);
        expect(await committing).toMatchObject({
            status: "success",
            value: { status: "committed" },
        });
        expect(plugin.gitManager).toBe(manager);
        expect(resolver).toHaveBeenCalledOnce();
        expect(commit).toHaveBeenCalledOnce();
        expect(plugin.editorIntegration.onReady).toHaveBeenCalledOnce();
        expect(plugin.automaticsManager.init).toHaveBeenCalledOnce();
        expect(await repo.headMessage()).toBe("commit after shell import");
        expect(plugin.displayError).not.toHaveBeenCalled();
    });

    it("shares a failed initialization and permits a later retry", async () => {
        const { plugin, repo } = await startupContext();
        const resolver = vi
            .spyOn(shellEnvironment, "resolveShellEnvironment")
            .mockResolvedValue({ ...process.env });
        const logError = vi
            .spyOn(console, "error")
            .mockImplementation(() => {});
        onTestFinished(() => {
            resolver.mockRestore();
            logError.mockRestore();
        });
        plugin.localStorage.getGitPath = () =>
            path.join(repo.dir, "missing-git");
        const startup = plugin.init({ fromReload: false });
        const ready = plugin.isAllInitialized();
        await startup;
        expect(await ready).toBe(false);
        expect(resolver).toHaveBeenCalledOnce();
        expect(plugin.displayError).toHaveBeenCalledOnce();
        expect(plugin.editorIntegration.onReady).not.toHaveBeenCalled();

        plugin.localStorage.getGitPath = () => null;
        expect(await plugin.isAllInitialized()).toBe(true);
        expect(resolver).toHaveBeenCalledTimes(2);
        expect(plugin.editorIntegration.onReady).toHaveBeenCalledOnce();
    });

    it("invalidates an old import on unload without disturbing a subsequent initialization", async () => {
        const { plugin } = await startupContext();
        const oldEnvironment = deferredEnvironment();
        const newEnvironment = deferredEnvironment();
        const resolver = vi
            .spyOn(shellEnvironment, "resolveShellEnvironment")
            .mockReturnValueOnce(oldEnvironment.promise)
            .mockReturnValueOnce(newEnvironment.promise);
        onTestFinished(() => {
            oldEnvironment.resolve({ ...process.env });
            newEnvironment.resolve({ ...process.env });
            resolver.mockRestore();
        });
        const oldStartup = plugin.init({ fromReload: false });
        await vi.waitFor(() => expect(resolver).toHaveBeenCalledOnce());
        const oldReady = plugin.isAllInitialized();
        const oldSignal = resolver.mock.calls[0]?.[0].signal;
        plugin.unloadPlugin();
        expect(oldSignal?.aborted).toBe(true);
        const newStartup = plugin.init({ fromReload: true });
        await vi.waitFor(() => expect(resolver).toHaveBeenCalledTimes(2));
        const manager = plugin.gitManager;

        oldEnvironment.resolve({ ...process.env });
        await oldStartup;
        expect(await oldReady).toBe(false);
        expect(plugin.gitReady).toBe(false);
        expect(plugin.editorIntegration.onReady).not.toHaveBeenCalled();
        const ready = plugin.isAllInitialized();
        await Promise.resolve();
        expect(plugin.gitManager).toBe(manager);
        expect(resolver).toHaveBeenCalledTimes(2);

        newEnvironment.resolve({ ...process.env });
        await newStartup;
        expect(await ready).toBe(true);
        expect(plugin.gitManager).toBe(manager);
        expect(plugin.editorIntegration.onReady).toHaveBeenCalledOnce();
        expect(plugin.displayError).not.toHaveBeenCalled();
    });
});

describe("Git reconfiguration", () => {
    it("waits for the update and validates requirements before restoring readiness", async () => {
        const { plugin, updateGitPath, checkRequirements } = host();
        let finish!: () => void;
        updateGitPath.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    finish = resolve;
                })
        );
        const updating = plugin.changeGitPath("git");
        await vi.waitFor(() => expect(updateGitPath).toHaveBeenCalledOnce());
        expect(plugin.gitReady).toBe(false);
        expect(checkRequirements).not.toHaveBeenCalled();
        finish();
        expect((await updating).status).toBe("success");
        expect(plugin.gitReady).toBe(true);
        expect(plugin.app.workspace.trigger).toHaveBeenCalledTimes(2);
    });

    it.each(["missing-git", "missing-repo"] as const)(
        "keeps Git unavailable when requirements report %s",
        async (result) => {
            const { plugin, checkRequirements } = host();
            checkRequirements.mockResolvedValue(result);
            expect(await plugin.changeGitPath("git")).toEqual({
                status: "failed",
            });
            expect(plugin.gitReady).toBe(false);
            expect(plugin.repositoryMissing).toBe(result === "missing-repo");
            expect(plugin.displayError).toHaveBeenCalledOnce();
            expect(plugin.app.workspace.trigger).toHaveBeenCalledTimes(2);
        }
    );

    it("keeps Git unavailable and notifies views when configuration throws", async () => {
        const { plugin, updateGitPath, checkRequirements } = host();
        const error = new Error("Failed configuration");
        updateGitPath.mockRejectedValue(error);
        expect(await plugin.changeGitPath("git")).toEqual({ status: "failed" });
        expect(plugin.gitReady).toBe(false);
        expect(checkRequirements).not.toHaveBeenCalled();
        expect(plugin.displayError).toHaveBeenCalledWith(error);
        expect(plugin.app.workspace.trigger).toHaveBeenCalledTimes(2);
    });
    it.skipIf(process.platform === "win32")(
        "invalidates a working client when disabling import makes Git unavailable and recovers on retry",
        async () => {
            const { manager, plugin, repo } = withCleanup(
                await createSimpleGitTestContext()
            );
            attachLifecycle(plugin);
            const resolver = vi
                .spyOn(shellEnvironment, "resolveShellEnvironment")
                .mockResolvedValue({ ...process.env });
            const logError = vi
                .spyOn(console, "error")
                .mockImplementation(() => {});
            onTestFinished(() => {
                resolver.mockRestore();
                logError.mockRestore();
                vi.unstubAllEnvs();
            });
            plugin.settings.importShellEnvironment = true;
            await plugin.reloadGitManager();
            expect(plugin.gitReady).toBe(true);
            const previous = manager.git;
            const commit = vi.spyOn(previous, "commit");
            const head = await repo.head();
            const emptyPath = path.join(repo.dir, "empty-bin");
            mkdirSync(emptyPath);
            vi.stubEnv("PATH", emptyPath);
            plugin.settings.importShellEnvironment = false;

            const result = await plugin.reloadGitManager();
            expect(result).toEqual({ status: "failed" });
            expect(plugin.gitReady).toBe(false);
            expect(plugin.displayError).toHaveBeenCalledOnce();
            expect(await manager.checkRequirements()).toBe("missing-git");
            expect(() => manager.git).toThrow("Git is unavailable");
            await expect(
                manager.commit({ message: "must not use stale environment" })
            ).rejects.toThrow("Git is unavailable");
            expect(commit).not.toHaveBeenCalled();
            expect(plugin.app.workspace.trigger).toHaveBeenCalledWith(
                "obsidian-git:repository-state-changed"
            );

            vi.unstubAllEnvs();
            expect(await repo.head()).toBe(head);
            const retry = await plugin.reloadGitManager();
            expect(retry.status).toBe("success");
            expect(plugin.gitReady).toBe(true);
            expect(manager.git).not.toBe(previous);
            expect(await manager.checkRequirements()).toBe("valid");
            expect(resolver).toHaveBeenCalledOnce();
        }
    );
});
