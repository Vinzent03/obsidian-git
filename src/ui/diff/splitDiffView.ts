import type { Debouncer, ViewStateResult, WorkspaceLeaf } from "obsidian";
import { debounce, ItemView, Platform, setIcon } from "obsidian";
import { DEFAULT_SETTINGS, SPLIT_DIFF_VIEW_CONFIG } from "src/constants";
import { SimpleGit } from "src/gitManager/simpleGit";
import type ObsidianGit from "src/main";
import type { DiffViewState } from "src/types";

import { history, indentWithTab, standardKeymap } from "@codemirror/commands";
import {
    Change,
    diff,
    type DiffConfig,
    getChunks,
    MergeView,
} from "@codemirror/merge";
import { highlightSelectionMatches, search } from "@codemirror/search";
import { EditorState, Transaction } from "@codemirror/state";
import {
    drawSelection,
    EditorView,
    keymap,
    lineNumbers,
    ViewPlugin,
} from "@codemirror/view";
import { GitError } from "simple-git";
import { Hunks } from "src/editor/signs/hunks";
import { rawHunkFromChunk, rawHunksToHunks } from "src/editor/signs/diff";
import { diffContextMenu } from "src/ui/diff/contextMenu";

const readOnlyEditorTheme = EditorView.theme({
    "& .cm-content": { caretColor: "transparent !important" },
    "&.cm-focused .cm-cursor, & .cm-dropCursor": {
        display: "none !important",
    },
});

const READ_ONLY_DIFF_TIMEOUT_FACTOR = 10;
const SPLIT_DIFF_SCAN_LIMIT = 500;
// @codemirror/merge skips exact Myers diffing once a range exceeds
// (scanLimit >> 1) * 16 characters and falls back to crudeMatch, whose
// substring search can freeze on repetitive single-line files.
const SPLIT_DIFF_SINGLE_LINE_MAX_CHARS = (SPLIT_DIFF_SCAN_LIMIT >> 1) * 16;

export function getSplitDiffTimeout(
    configuredTimeout: number,
    editable: boolean
): number {
    const timeout =
        Number.isInteger(configuredTimeout) && configuredTimeout > 0
            ? configuredTimeout
            : DEFAULT_SETTINGS.diffTimeout;
    return editable ? timeout : timeout * READ_ONLY_DIFF_TIMEOUT_FACTOR;
}

function isHighSurrogate(code: number): boolean {
    return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
    return code >= 0xdc00 && code <= 0xdfff;
}

function commonPrefixLength(a: string, b: string): number {
    const limit = Math.min(a.length, b.length);
    let i = 0;
    while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) {
        i++;
    }
    if (
        i > 0 &&
        i < a.length &&
        i < b.length &&
        isHighSurrogate(a.charCodeAt(i - 1)) &&
        (isLowSurrogate(a.charCodeAt(i)) || isLowSurrogate(b.charCodeAt(i)))
    ) {
        i--;
    }
    return i;
}

function commonSuffixLength(a: string, b: string, minIndex: number): number {
    const maxSuffix = Math.min(a.length, b.length) - minIndex;
    let i = 0;
    while (
        i < maxSuffix &&
        a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)
    ) {
        i++;
    }
    if (i > 0) {
        const posA = a.length - i;
        const posB = b.length - i;
        if (
            (posA > minIndex &&
                posA < a.length &&
                isHighSurrogate(a.charCodeAt(posA - 1)) &&
                isLowSurrogate(a.charCodeAt(posA))) ||
            (posB > minIndex &&
                posB < b.length &&
                isHighSurrogate(b.charCodeAt(posB - 1)) &&
                isLowSurrogate(b.charCodeAt(posB)))
        ) {
            i--;
        }
    }
    return i;
}

function hasInternalNewline(text: string, from: number, to: number): boolean {
    if (to - from <= 1) return false;
    const index = text.indexOf("\n", from);
    return index !== -1 && index < to - 1;
}

/**
 * Computes character changes for split diff while short-circuiting oversized
 * single-line spans that would otherwise trigger quadratic fallback matching.
 */
export function computeSplitDiff(
    a: string,
    b: string,
    baseConfig: Omit<DiffConfig, "override">
): readonly Change[] {
    if (a === b) return [];

    const prefix = commonPrefixLength(a, b);
    const suffix = commonSuffixLength(a, b, prefix);
    const fromA = prefix;
    const toA = a.length - suffix;
    const fromB = prefix;
    const toB = b.length - suffix;
    const lenA = toA - fromA;
    const lenB = toB - fromB;

    if (lenA === 0 && lenB === 0) return [];
    if (lenA === 0 || lenB === 0) {
        return [new Change(fromA, toA, fromB, toB)];
    }

    if (
        Math.max(lenA, lenB) > SPLIT_DIFF_SINGLE_LINE_MAX_CHARS &&
        !hasInternalNewline(a, fromA, toA) &&
        !hasInternalNewline(b, fromB, toB)
    ) {
        return [new Change(fromA, toA, fromB, toB)];
    }

    return diff(a, b, baseConfig);
}

/**
 * Builds the `DiffConfig` passed to `@codemirror/merge`'s `MergeView`.
 */
export function getSplitDiffConfig(
    configuredTimeout: number,
    editable: boolean
): DiffConfig {
    const baseConfig: Omit<DiffConfig, "override"> = {
        scanLimit: SPLIT_DIFF_SCAN_LIMIT,
        timeout: getSplitDiffTimeout(configuredTimeout, editable),
    };
    return {
        ...baseConfig,
        override: (a, b) => computeSplitDiff(a, b, baseConfig),
    };
}

// This class is not extending `FileView', because it needs a `TFile`, which is not possible for dot files like `.gitignore`, which this editor should support as well.`
export default class SplitDiffView extends ItemView {
    refreshing = false;
    state!: DiffViewState;
    intervalRef: number;
    mergeView: MergeView | undefined;
    fileSaveDebouncer!: Debouncer<[string], void>;
    bIsEditable!: boolean;
    private indexUnmerged = false;

    /**
     * Prevent to load text from file if the modification event was caused by this instance
     */
    ignoreNextModification = false;

    constructor(
        leaf: WorkspaceLeaf,
        private plugin: ObsidianGit
    ) {
        super(leaf);
        this.navigation = true;
        this.registerEvent(
            this.app.workspace.on("obsidian-git:status-changed", () => {
                if (!this.mergeView || this.indexUnmerged) {
                    this.createMergeView().catch(console.error);
                } else {
                    this.updateRefEditors().catch(console.error);
                }
            })
        );
        this.intervalRef = window.setInterval(() => {
            if (this.mergeView) {
                this.updateRefEditors().catch(console.error);
            }
        }, 30 * 1000);

        this.registerEvent(
            this.app.vault.on("modify", (file) => {
                if (this.isWorkingTreeBFile(file.path)) {
                    if (this.ignoreNextModification) {
                        this.ignoreNextModification = false;
                    } else {
                        this.updateModifiableEditor().catch(console.error);
                    }
                }
            })
        );
        this.registerEvent(
            this.app.vault.on("delete", (file) => {
                if (this.isWorkingTreeBFile(file.path)) {
                    // If the file got deleted, we need to recreate the view to make the editor read-only
                    this.createMergeView().catch(console.error);
                }
            })
        );
        this.registerEvent(
            this.app.vault.on("create", (file) => {
                if (this.isWorkingTreeBFile(file.path)) {
                    // If the file got created, we need to recreate the view to make the editor editable
                    this.createMergeView().catch(console.error);
                }
            })
        );
        this.registerEvent(
            this.app.vault.on("rename", (file, oldPath) => {
                if (
                    this.isWorkingTreeBFile(file.path) ||
                    this.isWorkingTreeBFile(oldPath)
                ) {
                    // If the file got created, we need to recreate the view to make the editor editable
                    this.createMergeView().catch(console.error);
                }
            })
        );

        this.fileSaveDebouncer = debounce(
            (data: string) => {
                const file = this.state.bFile;
                if (file) {
                    this.ignoreNextModification = true;
                    this.plugin.fileSystem
                        .write(
                            this.plugin.gitManager.getRelativeVaultPath(file),
                            data
                        )
                        .catch((e) => this.plugin.displayError(e));
                }
            },
            1000,
            false
        );
    }

    /**
     * Whether the given vault path is the working tree file shown on the b
     * side. `bFile` is relative to the repository, which may differ from the
     * vault root.
     */
    isWorkingTreeBFile(vaultPath: string): boolean {
        if (
            this.state?.bFile == undefined ||
            this.state.bRef != undefined ||
            !this.plugin.gitManager
        ) {
            return false;
        }
        return (
            vaultPath ===
            this.plugin.gitManager.getRelativeVaultPath(this.state.bFile)
        );
    }

    getViewType(): string {
        return SPLIT_DIFF_VIEW_CONFIG.type;
    }

    getDisplayText(): string {
        if (this.state?.bFile != null) {
            let fileName = this.state.bFile.split("/").last();
            if (fileName?.endsWith(".md")) fileName = fileName.slice(0, -3);
            let suffix: string;
            if (this.state.bRef == undefined) {
                suffix = " (Working Tree)";
            } else if (this.state.bRef == "") {
                suffix = " (Index)";
            } else {
                suffix = "(" + this.state.bRef.substring(0, 7) + ")";
            }

            return `Diff: ${fileName} ${suffix}`;
        }
        return SPLIT_DIFF_VIEW_CONFIG.name;
    }

    getIcon(): string {
        return SPLIT_DIFF_VIEW_CONFIG.icon;
    }

    async setState(state: DiffViewState, _: ViewStateResult): Promise<void> {
        this.state = state;

        if (Platform.isMobile) {
            //Update view title on mobile only to show the file name of the diff
            this.leaf.view.titleEl.textContent = this.getDisplayText();
        }
        await super.setState(state, _);

        await this.createMergeView();
    }

    getState(): Record<string, unknown> {
        return this.state;
    }

    onClose(): Promise<void> {
        window.clearInterval(this.intervalRef);
        return super.onClose();
    }

    async onOpen(): Promise<void> {
        await this.createMergeView();
        return super.onOpen();
    }

    async gitShow(commitHash: string, file: string): Promise<string> {
        try {
            return await (this.plugin.gitManager as SimpleGit).show(
                commitHash,
                file,
                false
            );
        } catch (error) {
            if (error instanceof GitError) {
                if (
                    commitHash === "" &&
                    error.message.includes(
                        "is in the index, but not at stage 0"
                    )
                ) {
                    this.indexUnmerged = true;
                    // An unmerged file has no stage 0 entry. Compare with our
                    // side, or an empty file if our side deleted it.
                    try {
                        return await this.plugin.gitManager.show(
                            ":2",
                            file,
                            false
                        );
                    } catch (stageError) {
                        if (
                            stageError instanceof GitError &&
                            stageError.message.includes(
                                "is in the index, but not at stage 2"
                            )
                        ) {
                            return "";
                        }
                        throw stageError;
                    }
                }
                if (
                    error.message.includes("does not exist") ||
                    error.message.includes("unknown revision or path") ||
                    error.message.includes("exists on disk, but not in") ||
                    error.message.includes("fatal: bad object")
                ) {
                    // Occurs when trying to run diff with an object that's actually a nested respository
                    if (error.message.includes("fatal: bad object")) {
                        this.plugin.displayError(error.message);
                    }
                    // If the file does not exist in the commit, return an empty string
                    return "";
                }
            }
            throw error;
        }
    }

    async bShouldBeEditable(): Promise<boolean> {
        if (this.state.bRef != undefined) {
            return false;
        }
        const bVaultPath = this.plugin.gitManager.getRelativeVaultPath(
            this.state.bFile
        );
        return await this.plugin.fileSystem.exists(bVaultPath);
    }

    async updateModifiableEditor() {
        if (!this.mergeView || this.refreshing) return;
        const bEditor = this.mergeView.b;

        this.refreshing = true;
        try {
            const newContent = await this.plugin.fileSystem.read(
                this.plugin.gitManager.getRelativeVaultPath(this.state.bFile)
            );
            if (newContent != bEditor.state.doc.toString()) {
                const transaction = bEditor.state.update({
                    changes: {
                        from: 0,
                        to: bEditor.state.doc.length,
                        insert: newContent,
                    },
                    // The remote annotation is used to mark that change as external
                    // so the new state is not written back to the file, because it
                    // just came from the file system
                    annotations: [Transaction.remote.of(true)],
                });
                bEditor.dispatch(transaction);
            }
        } finally {
            this.refreshing = false;
        }
    }

    /**
     * Only update the editors which show a file state of some git ref ike HEAD or index and not the current working tree.
     * So only the non editable editors.
     */
    async updateRefEditors() {
        if (!this.mergeView || this.refreshing) return;
        const aEditor = this.mergeView.a;
        const bEditor = this.mergeView.b;

        this.refreshing = true;
        try {
            const aText = await this.gitShow(this.state.aRef, this.state.aFile);

            let bText: string | undefined;
            if (this.state.bRef != undefined) {
                bText = await this.gitShow(this.state.bRef, this.state.bFile);
            }
            if (this.indexUnmerged) {
                this.refreshing = false;
                await this.createMergeView();
                return;
            }
            if (aText != aEditor.state.doc.toString()) {
                const aTransaction = aEditor.state.update({
                    changes: {
                        from: 0,
                        to: aEditor.state.doc.length,
                        insert: aText,
                    },
                });
                aEditor.dispatch(aTransaction);
            }

            if (bText != undefined && bText != bEditor.state.doc.toString()) {
                const bTransaction = bEditor.state.update({
                    changes: {
                        from: 0,
                        to: bEditor.state.doc.length,
                        insert: bText,
                    },
                });
                bEditor.dispatch(bTransaction);
            }
        } finally {
            this.refreshing = false;
        }
    }

    renderButtons(container: Element): HTMLElement {
        const contentEl = container.createDiv();

        const stageButton = contentEl.createDiv();
        stageButton.addClass("clickable-icon");
        stageButton.setAttr(
            "aria-label",
            this.state.bRef == undefined ? "Stage hunk" : "Unstage hunk"
        );
        setIcon(stageButton, this.state.bRef == undefined ? "plus" : "minus");

        stageButton.onmousedown = async (_) => {
            const bEditor = this.mergeView!.b;
            const aEditor = this.mergeView!.a;
            const chunks = getChunks(bEditor.state)!;
            const index = contentEl.parentElement?.indexOf(contentEl);

            const chunk = chunks.chunks[index!]!;

            const rawHunk = rawHunkFromChunk(
                chunk,
                aEditor.state.doc,
                bEditor.state.doc
            );
            const hunk = rawHunksToHunks(
                this.mergeView!.a.state.doc.toString(),
                this.mergeView!.b.state.doc.toString(),
                [rawHunk]
            )[0]!;

            const patch =
                Hunks.createPatch(
                    this.state.bFile,
                    [hunk],
                    "100644",
                    this.state.bRef != undefined
                ).join("\n") + "\n";
            await (this.plugin.gitManager as SimpleGit).applyPatch(patch);

            this.plugin.app.workspace.trigger("obsidian-git:refresh");
        };

        if (this.state.bRef == undefined) {
            const resetButton = contentEl.createDiv();
            resetButton.addClass("clickable-icon");
            resetButton.setAttr("aria-label", "Reset hunk");
            setIcon(resetButton, "undo");
            resetButton.onmousedown = (_) => {
                const source = this.mergeView!.a;
                const dest = this.mergeView!.b;
                const chunks = getChunks(dest.state)!;
                const index = contentEl.parentElement?.indexOf(contentEl);

                const chunk = chunks.chunks[index!];

                if (chunk) {
                    const srcFrom = chunk.fromA;
                    const srcTo = chunk.toA;
                    const destFrom = chunk.fromB;
                    const destTo = chunk.toB;
                    let insert = source.state.sliceDoc(
                        srcFrom,
                        Math.max(srcFrom, srcTo - 1)
                    );
                    if (srcFrom != srcTo && destTo <= dest.state.doc.length)
                        insert += source.state.lineBreak;
                    dest.dispatch({
                        changes: {
                            from: destFrom,
                            to: Math.min(dest.state.doc.length, destTo),
                            insert,
                        },
                        userEvent: "revert",
                    });
                }
            };
        }

        // Prevent the default revert behavior by codemirror to apply
        contentEl.onmousedown = (event) => {
            event.preventDefault();
            event.stopPropagation();
        };
        return contentEl;
    }

    async createMergeView() {
        if (
            this.state?.aFile &&
            this.state?.bFile &&
            !this.refreshing &&
            this.plugin.gitManager
        ) {
            this.refreshing = true;
            try {
                // cleanup
                this.mergeView?.destroy();
                const container = this.containerEl.children[1]!;
                container.empty();

                // new

                this.contentEl.addClass("git-split-diff-view", "git-diff");
                this.bIsEditable = await this.bShouldBeEditable();
                this.indexUnmerged = false;

                const aText = await this.gitShow(
                    this.state.aRef,
                    this.state.aFile
                );

                let bText: string;
                if (this.state.bRef != undefined) {
                    bText = await this.gitShow(
                        this.state.bRef,
                        this.state.bFile
                    );
                } else {
                    const bVaultPath =
                        this.plugin.gitManager.getRelativeVaultPath(
                            this.state.bFile
                        );
                    if (await this.plugin.fileSystem.exists(bVaultPath)) {
                        bText = await this.plugin.fileSystem.read(bVaultPath);
                    } else {
                        bText = "";
                    }
                }

                const basicExtensions = [
                    lineNumbers(),
                    highlightSelectionMatches(),
                    drawSelection(),
                    keymap.of([...standardKeymap, indentWithTab]),
                    history(),
                    search(),
                    EditorView.lineWrapping,
                    diffContextMenu,
                ];

                const autoSavePlugin = ViewPlugin.define((view) => ({
                    update: (update) => {
                        if (
                            update.docChanged &&
                            !update.transactions.some((tr) =>
                                tr.annotation(Transaction.remote)
                            )
                        ) {
                            const lhsContent = view.state.doc.toString();
                            this.fileSaveDebouncer(lhsContent);
                        }
                    },
                }));

                const aState = {
                    doc: aText,
                    extensions: [
                        ...basicExtensions,
                        EditorState.readOnly.of(true),
                        readOnlyEditorTheme,
                    ],
                };

                const bExtensions = [...basicExtensions];

                // Only make the editor modifiable when viewing the working tree version
                if (!this.bIsEditable) {
                    bExtensions.push(
                        EditorState.readOnly.of(true),
                        readOnlyEditorTheme
                    );
                } else {
                    bExtensions.push(autoSavePlugin);
                }

                const bState = {
                    doc: bText,
                    extensions: bExtensions,
                };

                container.addClasses([
                    "cm-s-obsidian",
                    "mod-cm6",
                    "markdown-source-view",
                    "cm-content",
                ]);

                const showButtons =
                    this.plugin.gitManager instanceof SimpleGit &&
                    !this.indexUnmerged &&
                    (this.state.bRef === undefined || this.state.bRef === "");

                this.mergeView = new MergeView({
                    b: bState,
                    a: aState,
                    collapseUnchanged: {
                        minSize: 6,
                        margin: 4,
                    },
                    renderRevertControl: showButtons
                        ? () => this.renderButtons(container)
                        : undefined,
                    revertControls: showButtons ? "a-to-b" : undefined,
                    diffConfig: getSplitDiffConfig(
                        this.plugin.settings.diffTimeout,
                        this.bIsEditable
                    ),
                    parent: container,
                });
            } finally {
                this.refreshing = false;
            }
        }
    }
}
