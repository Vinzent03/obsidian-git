import { mkdirSync } from "fs";
import path from "path";
import type { Chunk, DirectMergeConfig } from "@codemirror/merge";
import { Text } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";

import SplitDiffView, { getSplitDiffTimeout } from "src/ui/diff/splitDiffView";
import type { DiffViewState } from "src/types";
import { withCleanup } from "../../helpers/cleanup";
import {
    createRepoWithMergeConflict,
    createRepoWithOrigin,
} from "../../helpers/gitRepo";
import { createSimpleGitTestContext } from "../../helpers/simpleGit";

const { capturedMergeConfigs } = vi.hoisted(() => ({
    capturedMergeConfigs: [] as DirectMergeConfig[],
}));

vi.mock("@codemirror/merge", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@codemirror/merge")>();

    class MockMergeView {
        chunks: readonly Chunk[];

        constructor(config: DirectMergeConfig) {
            capturedMergeConfigs.push(config);
            const aText =
                typeof config.a.doc === "string"
                    ? config.a.doc
                    : (config.a.doc?.toString() ?? "");
            const bText =
                typeof config.b.doc === "string"
                    ? config.b.doc
                    : (config.b.doc?.toString() ?? "");
            this.chunks = actual.Chunk.build(
                Text.of(aText.split("\n")),
                Text.of(bText.split("\n")),
                config.diffConfig
            );
        }

        destroy(): void {}
    }

    return {
        ...actual,
        MergeView: MockMergeView,
    };
});

describe("getSplitDiffTimeout", () => {
    it("uses ten times the configured timeout for read-only diffs", () => {
        expect(getSplitDiffTimeout(75, true)).toBe(75);
        expect(getSplitDiffTimeout(75, false)).toBe(750);
    });

    it("falls back to the default timeout for invalid persisted values", () => {
        expect(getSplitDiffTimeout(0, true)).toBe(50);
        expect(getSplitDiffTimeout(-1, true)).toBe(50);
        expect(getSplitDiffTimeout(1.5, false)).toBe(500);
        expect(getSplitDiffTimeout(Number.NaN, true)).toBe(50);
    });
});

describe("SplitDiffView.gitShow", () => {
    it("reads our index version of an unmerged file", async () => {
        const { manager } = withCleanup(
            await createSimpleGitTestContext({
                fixture: createRepoWithMergeConflict,
            })
        );
        const view = Object.assign(Object.create(SplitDiffView.prototype), {
            plugin: { gitManager: manager },
        }) as SplitDiffView;

        await expect(view.gitShow("", "note.md")).resolves.toBe("ours\n");
        await expect(view.gitShow("HEAD", "note.md")).resolves.toBe("ours\n");
    });

    it("uses an empty comparison when our side deleted the file", async () => {
        const { manager } = withCleanup(
            await createSimpleGitTestContext({
                fixture: async () => {
                    const repo = await createRepoWithOrigin();
                    await repo.git.checkoutLocalBranch("other");
                    await repo.writeAndCommit(
                        "note.md",
                        "theirs\n",
                        "other change"
                    );
                    await repo.git.checkout("main");
                    repo.remove("note.md");
                    await repo.git.add("note.md");
                    await repo.git.commit("delete our copy");
                    await repo.git.merge(["other"]).catch(() => undefined);
                    return repo;
                },
            })
        );
        const view = Object.assign(Object.create(SplitDiffView.prototype), {
            plugin: { gitManager: manager },
        }) as SplitDiffView;

        await expect(view.gitShow("", "note.md")).resolves.toBe("");
    });

    it("reads stage 2 when it is the only conflict stage", async () => {
        const { manager, repo } = withCleanup(
            await createSimpleGitTestContext({
                fixture: async () => {
                    const repo = await createRepoWithOrigin();
                    await repo.git.checkoutLocalBranch("other");
                    mkdirSync(path.join(repo.repoPath, "folder"));
                    repo.write("folder/file.md", "theirs\n");
                    await repo.git.add("folder/file.md");
                    await repo.git.commit("add directory");
                    await repo.git.checkout("main");
                    repo.write("folder", "ours\n");
                    await repo.git.add("folder");
                    await repo.git.commit("add file");
                    await repo.git.merge(["other"]).catch(() => undefined);
                    return repo;
                },
            })
        );
        const view = Object.assign(Object.create(SplitDiffView.prototype), {
            plugin: { gitManager: manager },
        }) as SplitDiffView;

        expect(await repo.raw(["ls-files", "-u", "--", "folder~HEAD"])).toMatch(
            / 2\tfolder~HEAD$/
        );
        await expect(view.gitShow("", "folder~HEAD")).resolves.toBe("ours\n");
    });

    it("keeps reading stage 0 for a resolved file", async () => {
        const { manager, repo } = withCleanup(
            await createSimpleGitTestContext()
        );
        repo.write("note.md", "staged\n");
        await repo.git.add("note.md");
        const view = Object.assign(Object.create(SplitDiffView.prototype), {
            plugin: { gitManager: manager },
        }) as SplitDiffView;

        await expect(view.gitShow("", "note.md")).resolves.toBe("staged\n");
    });
});

function editorWithText(text: string) {
    return {
        state: {
            doc: { toString: () => text, length: text.length },
            update: vi.fn(() => ({})),
        },
        dispatch: vi.fn(),
    };
}

/**
 * Creates a view in a vault whose repository lives in the `repo` subfolder,
 * without running the constructor that registers workspace events.
 */
function createView(state: Partial<DiffViewState>) {
    const view = Object.create(SplitDiffView.prototype) as SplitDiffView;
    const read = vi.fn().mockResolvedValue("content");
    Object.assign(view, {
        refreshing: false,
        state: { aRef: "HEAD", aFile: "note.md", bFile: "note.md", ...state },
        mergeView: { a: editorWithText("a"), b: editorWithText("content") },
        app: { vault: { adapter: { read } } },
        plugin: {
            fileSystem: { read },
            gitManager: {
                getRelativeVaultPath: (path: string) => `repo/${path}`,
            },
        },
    });
    return { view, read };
}

describe("SplitDiffView", () => {
    it("reads and enables editing a working tree file outside the vault", async () => {
        const { plugin } = withCleanup(
            await createSimpleGitTestContext({
                getVaultOptions: (repo) => {
                    repo.write("obsidian/vault/vault.md", "vault\n");
                    return {
                        vaultPath: path.join(repo.repoPath, "obsidian/vault"),
                    };
                },
            })
        );
        const { view } = createView({ bRef: undefined });
        Object.assign(view, { plugin });
        await expect(view.bShouldBeEditable()).resolves.toBe(true);
        await view.updateModifiableEditor();
        expect(view.mergeView!.b.dispatch).toHaveBeenCalled();
    });
    it("matches the working tree file by its vault path", () => {
        const { view } = createView({ bRef: undefined });

        expect(view.isWorkingTreeBFile("repo/note.md")).toBe(true);
        expect(view.isWorkingTreeBFile("note.md")).toBe(false);
    });

    it("doesn't match files when b shows a git ref", () => {
        const { view } = createView({ bRef: "" });

        expect(view.isWorkingTreeBFile("repo/note.md")).toBe(false);
    });

    it("reads the working tree file by its vault path", async () => {
        const { view, read } = createView({ bRef: undefined });

        await view.updateModifiableEditor();

        expect(read).toHaveBeenCalledWith("repo/note.md");
    });

    it("keeps refreshing after reading the working tree file failed", async () => {
        const { view, read } = createView({ bRef: undefined });
        read.mockRejectedValueOnce(new Error("read failed"));

        await expect(view.updateModifiableEditor()).rejects.toThrow(
            "read failed"
        );

        expect(view.refreshing).toBe(false);
        await view.updateModifiableEditor();
        expect(read).toHaveBeenCalledTimes(2);
    });

    it("keeps refreshing after git show failed", async () => {
        const { view } = createView({ bRef: "" });
        const gitShow = vi
            .spyOn(view, "gitShow")
            .mockRejectedValueOnce(new Error("show failed"))
            .mockResolvedValue("a");

        await expect(view.updateRefEditors()).rejects.toThrow("show failed");

        expect(view.refreshing).toBe(false);
        await view.updateRefEditors();
        expect(gitShow).toHaveBeenCalledTimes(3);
    });
});

function makeSingleLineJsonFixture(marker: string, repeats: number): string {
    return JSON.stringify({
        data: (marker + "x".repeat(512)).repeat(repeats),
    });
}

function createMergeTestView(args: {
    aText: string;
    bText: string;
    bRef?: string;
    diffTimeout?: number;
}) {
    const view = Object.create(SplitDiffView.prototype) as SplitDiffView;
    const container = {
        empty: vi.fn(),
        addClasses: vi.fn(),
    };
    const show = vi.fn().mockImplementation((ref: string) => {
        if (ref === args.bRef) return Promise.resolve(args.bText);
        return Promise.resolve(args.aText);
    });
    Object.assign(view, {
        refreshing: false,
        state: {
            aRef: "HEAD",
            aFile: "model-catalog-cache.json",
            bFile: "model-catalog-cache.json",
            bRef: args.bRef,
        },
        containerEl: { children: [undefined, container] },
        contentEl: { addClass: vi.fn() },
        plugin: {
            settings: { diffTimeout: args.diffTimeout ?? 50 },
            fileSystem: {
                exists: vi.fn().mockResolvedValue(true),
                read: vi.fn().mockResolvedValue(args.bText),
            },
            gitManager: {
                getRelativeVaultPath: (filePath: string) => filePath,
                show,
            },
        },
    });
    return view;
}

describe("SplitDiffView.createMergeView single-line diff guard", () => {
    beforeEach(() => {
        capturedMergeConfigs.length = 0;
    });

    it("does not freeze on the 61,571-byte single-line JSON fixture (#1245)", async () => {
        const aText = makeSingleLineJsonFixture("a", 120);
        const bText = makeSingleLineJsonFixture("b", 120);
        expect(Buffer.byteLength(aText, "utf8")).toBe(61571);
        expect(Buffer.byteLength(bText, "utf8")).toBe(61571);

        const view = createMergeTestView({ aText, bText });
        const start = performance.now();
        await view.createMergeView();
        const elapsedMs = performance.now() - start;

        expect(elapsedMs).toBeLessThan(200);
        expect(capturedMergeConfigs).toHaveLength(1);
        expect(capturedMergeConfigs[0]?.diffConfig?.scanLimit).toBe(500);
        expect(view.mergeView?.chunks).toHaveLength(1);
        expect(view.mergeView?.chunks[0]).toMatchObject({
            fromA: 0,
            endA: aText.length,
            fromB: 0,
            endB: bText.length,
        });
    }, 20000);

    it("stays fast on the 20,531-byte small-control single-line JSON fixture", async () => {
        const aText = makeSingleLineJsonFixture("a", 40);
        const bText = makeSingleLineJsonFixture("b", 40);
        expect(Buffer.byteLength(aText, "utf8")).toBe(20531);

        const view = createMergeTestView({ aText, bText });
        const start = performance.now();
        await view.createMergeView();
        const elapsedMs = performance.now() - start;

        expect(elapsedMs).toBeLessThan(200);
        expect(view.mergeView?.chunks).toHaveLength(1);
    });

    it("avoids the crudeMatch slowdown on 15,914-byte and asymmetric single-line JSON", async () => {
        const view15k = createMergeTestView({
            aText: makeSingleLineJsonFixture("a", 31),
            bText: makeSingleLineJsonFixture("b", 31),
        });
        const start15k = performance.now();
        await view15k.createMergeView();
        expect(performance.now() - start15k).toBeLessThan(200);

        const viewAsym = createMergeTestView({
            aText: makeSingleLineJsonFixture("a", 6),
            bText: makeSingleLineJsonFixture("b", 120),
        });
        const startAsym = performance.now();
        await viewAsym.createMergeView();
        expect(performance.now() - startAsym).toBeLessThan(200);
    });

    it("stays fast in read-only mode (10x timeout) on the 61,571-byte single-line JSON", async () => {
        const view = createMergeTestView({
            aText: makeSingleLineJsonFixture("a", 120),
            bText: makeSingleLineJsonFixture("b", 120),
            bRef: "",
        });

        const start = performance.now();
        await view.createMergeView();
        const elapsedMs = performance.now() - start;

        expect(elapsedMs).toBeLessThan(200);
        expect(capturedMergeConfigs[0]?.diffConfig?.timeout).toBe(500);
    }, 20000);

    it("keeps precise inline diffing for localized edits inside large single-line JSON", async () => {
        const prefix = JSON.stringify({
            data: ("a" + "x".repeat(512)).repeat(60),
        }).slice(0, -1);
        const aText = `${prefix},"version":1}`;
        const bText = `${prefix},"version":2}`;

        const view = createMergeTestView({ aText, bText });
        await view.createMergeView();

        const chunk = view.mergeView?.chunks[0];
        expect(chunk?.changes).toHaveLength(1);
        const change = chunk!.changes[0]!;
        expect(aText.slice(change.fromA, change.toA)).toBe("1");
        expect(bText.slice(change.fromB, change.toB)).toBe("2");
    });

    it("keeps precise inline diffing for small single-line files", async () => {
        const aText = '{"name":"alpha","count":1}';
        const bText = '{"name":"alpha","count":2}';

        const view = createMergeTestView({ aText, bText });
        await view.createMergeView();

        const chunk = view.mergeView?.chunks[0];
        expect(chunk?.changes).toHaveLength(1);
        const change = chunk!.changes[0]!;
        expect(aText.slice(change.fromA, change.toA)).toBe("1");
        expect(bText.slice(change.fromB, change.toB)).toBe("2");
    });

    it("preserves separate chunks for multi-line files", async () => {
        const unchanged = Array.from(
            { length: 12 },
            (_, i) => `unchanged line ${i}`
        ).join("\n");
        const aText = `first old\n${unchanged}\nlast old\n`;
        const bText = `first new\n${unchanged}\nlast new\n`;

        const view = createMergeTestView({ aText, bText });
        await view.createMergeView();

        expect(view.mergeView?.chunks).toHaveLength(2);
    });

    it("does not split UTF-16 surrogate pairs at prefix/suffix boundaries", async () => {
        const filler = "x".repeat(5000);
        const aText = `😀${filler}`;
        const bText = `😁${filler}`;

        const view = createMergeTestView({ aText, bText });
        await view.createMergeView();

        expect(view.mergeView?.chunks[0]?.changes[0]).toMatchObject({
            fromA: 0,
            toA: 2,
            fromB: 0,
            toB: 2,
        });

        const largeFiller = `${"x".repeat(2500)}a${"x".repeat(2500)}`;
        const largeOtherFiller = `${"x".repeat(2500)}b${"x".repeat(2500)}`;
        const largeAText = `😀${largeFiller}😀`;
        const largeBText = `😁${largeOtherFiller}😁`;
        const largeView = createMergeTestView({
            aText: largeAText,
            bText: largeBText,
        });
        await largeView.createMergeView();

        expect(largeView.mergeView?.chunks[0]?.changes).toHaveLength(1);
        expect(largeView.mergeView?.chunks[0]?.changes[0]).toMatchObject({
            fromA: 0,
            toA: largeAText.length,
            fromB: 0,
            toB: largeBText.length,
        });
    });
});
