import { describe, expect, it } from "vitest";
import type { ViewStateResult } from "obsidian";
import DiffView from "src/ui/diff/diffView";
import SplitDiffView from "src/ui/diff/splitDiffView";

describe("desktop diff view headers", () => {
    it.each([
        { name: "unified", View: DiffView, suffix: "" },
        { name: "split", View: SplitDiffView, suffix: " (abcdef0)" },
    ])("shows the current file in the $name diff", async ({ View, suffix }) => {
        const view = Object.create(View.prototype) as DiffView | SplitDiffView;
        const titleEl = { textContent: view.getDisplayText() };
        Object.assign(view, { leaf: { view: { titleEl } }, plugin: {} });
        const result: ViewStateResult = { history: false };

        await view.setState(
            {
                aRef: "HEAD",
                aFile: "notes/first.md",
                bFile: "notes/first.md",
                bRef: "abcdef0123",
            },
            result
        );
        expect(titleEl.textContent).toBe(`Diff: first${suffix}`);

        await view.setState(
            {
                aRef: "HEAD",
                aFile: "notes/second.md",
                bFile: "notes/second.md",
                bRef: "abcdef0123",
            },
            result
        );
        expect(titleEl.textContent).toBe(`Diff: second${suffix}`);
    });
});
