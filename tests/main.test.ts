import { mkdirSync } from "fs";
import path from "path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import ObsidianGit from "../src/main";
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
