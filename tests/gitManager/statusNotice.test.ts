import git from "isomorphic-git";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withCleanup } from "../helpers/cleanup";
import { createRepoWithOrigin } from "../helpers/gitRepo";
import { createIsomorphicGitManager } from "../helpers/isomorphicGit";

const { notices } = vi.hoisted(() => ({ notices: [] as string[] }));

vi.mock("obsidian", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../stubs/obsidian")>();
    class TrackedNotice extends actual.Notice {
        constructor(message?: string | DocumentFragment, timeout?: number) {
            super(message, timeout);
            if (typeof message === "string") notices.push(message);
        }
    }
    return { ...actual, Notice: TrackedNotice };
});

const SLOW_STATUS = "This takes longer: Getting status";

afterEach(() => {
    notices.length = 0;
    vi.useRealTimers();
    vi.restoreAllMocks();
});

// Runs `operation` against a repo whose `slowCall` never finishes until the
// 20 s slow-operation notice has been due.
async function runWithSlowOperation(
    disablePopups: boolean,
    slowCall: "statusMatrix" | "walk",
    operation: (
        manager: ReturnType<typeof createIsomorphicGitManager>["manager"]
    ) => Promise<unknown>
) {
    const repo = withCleanup(await createRepoWithOrigin());
    const { manager, plugin } = createIsomorphicGitManager(repo.repoPath);
    plugin.settings.disablePopups = disablePopups;

    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = git[slowCall];
    vi.spyOn(git, slowCall).mockImplementation(async (...args: unknown[]) => {
        await gate;
        return (original as (...a: unknown[]) => unknown).apply(git, args);
    });

    const pending = operation(manager);
    await vi.advanceTimersByTimeAsync(20000);
    release();
    await pending;
    vi.useRealTimers();
}

describe("slow status notices", () => {
    it("shows the getting-status notice when popups are enabled", async () => {
        await runWithSlowOperation(false, "statusMatrix", (manager) =>
            manager.status()
        );
        expect(notices).toContain(SLOW_STATUS);
    });

    it("keeps the getting-status notice out of status() when popups are disabled", async () => {
        await runWithSlowOperation(true, "statusMatrix", (manager) =>
            manager.status()
        );
        expect(notices).not.toContain(SLOW_STATUS);
    });

    it("keeps the getting-status notice out of getUnstagedFiles() when popups are disabled", async () => {
        await runWithSlowOperation(true, "walk", (manager) =>
            manager.getUnstagedFiles()
        );
        expect(notices).not.toContain(SLOW_STATUS);
    });
});
