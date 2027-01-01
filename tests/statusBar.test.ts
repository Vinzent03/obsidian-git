import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StatusBar } from "../src/statusBar";
import { GitOperation, type Status } from "../src/types";
import { createFakePlugin, type FakePlugin } from "./helpers/createFakePlugin";

vi.mock("obsidian", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    // Like Obsidian, always replace the SVG, even if the icon is the same.
    setIcon: (el: FakeElement, icon: string) => {
        el.children = [{ icon }];
    },
}));

/** The part of Obsidian's HTMLElement that the status bar uses. */
class FakeElement {
    children: (FakeElement | { icon: string } | { text: string })[] = [];
    dataset: Record<string, string> = {};
    ariaLabel = "";
    tabIndex = 0;

    createDiv(): FakeElement {
        const child = new FakeElement();
        this.children.push(child);
        return child;
    }

    empty(): void {
        this.children = [];
    }

    setText(text: string): void {
        this.children = [{ text }];
    }

    getText(): string {
        return this.children
            .map((child) => {
                if (child instanceof FakeElement) return child.getText();
                return "text" in child ? child.text : "";
            })
            .join("");
    }

    hasChildNodes(): boolean {
        return this.children.length > 0;
    }

    contains(el?: FakeElement): boolean {
        return this.children.some(
            (child) =>
                child instanceof FakeElement &&
                (child === el || child.contains(el))
        );
    }

    setAttribute(): void {}
    addClass(): void {}
    removeClass(): void {}
}

type Leaf = { icon: string } | { text: string };

/** The rendered icons and texts, in order. */
function content(el: FakeElement): Leaf[] {
    return el.children.flatMap((child) =>
        child instanceof FakeElement ? content(child) : child
    );
}

const statusWith = (count: number) =>
    ({ changed: Array<unknown>(count) }) as Status;

describe("StatusBar", () => {
    let plugin: FakePlugin;
    let el: FakeElement;
    let statusBar: StatusBar;

    beforeEach(() => {
        vi.useFakeTimers();
        plugin = createFakePlugin();
        plugin.gitReady = true;
        plugin.registerEvent = vi.fn();
        plugin.app.workspace.on = vi.fn();
        plugin.localStorage.getPausedAutomatics = () => false;
        el = new FakeElement();
        statusBar = new StatusBar(el as unknown as HTMLElement, plugin);
        statusBar.display();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it.each([5, 1200])(
        "leaves the content alone while nothing changes (%i changed files)",
        (count) => {
            plugin.state.mergeInProgress = true;
            plugin.localStorage.getPausedAutomatics = () => true;
            plugin.settings.changedFilesInStatusBar = true;
            plugin.cachedStatus = statusWith(count);
            statusBar.display();
            const before = content(el);
            expect(before).toEqual([
                { icon: "git-merge" },
                { icon: "pause-circle" },
                { icon: "check" },
                { text: `${count}` },
            ]);

            statusBar.display();

            const after = content(el);
            expect(after).toHaveLength(before.length);
            after.forEach((leaf, i) => expect(leaf).toBe(before[i]));
        }
    );

    it("updates the number of changed files", () => {
        plugin.settings.changedFilesInStatusBar = true;
        for (const count of [1, 2, 0]) {
            plugin.cachedStatus = statusWith(count);
            statusBar.display();
            expect(content(el)).toEqual([
                { icon: "check" },
                { text: `${count}` },
            ]);
        }
    });

    it("leaves unchanged progress alone and clears it afterwards", () => {
        statusBar.displayProgress({
            action: "Pushing",
            stage: "",
            progress: 41,
        });
        const before = content(el);
        expect(before).toEqual([{ icon: "upload" }, { text: "Pushing 41%" }]);

        statusBar.display();
        const after = content(el);
        expect(after).toHaveLength(before.length);
        after.forEach((leaf, i) => expect(leaf).toBe(before[i]));

        statusBar.displayProgress({
            action: "Pushing",
            stage: "",
            progress: 42,
        });
        expect(content(el)).toContainEqual({ text: "Pushing 42%" });

        statusBar.clearProgress();
        expect(content(el)).toEqual([{ icon: "check" }]);
    });

    it("updates the icon when the state changes", () => {
        plugin.state.operation = GitOperation.commit;
        statusBar.display();
        expect(content(el)).toEqual([{ icon: "git-commit" }]);

        plugin.state.operation = GitOperation.idle;
        plugin.state.offlineMode = true;
        statusBar.display();
        expect(content(el)).toEqual([{ icon: "globe" }]);
    });

    it("shows the icon again after a message", () => {
        statusBar.displayMessage("Hi", 1000);
        expect(content(el)).toEqual([{ text: "Git: Hi" }]);

        vi.advanceTimersByTime(1000);
        statusBar.display(); // expires the message
        statusBar.display();
        expect(content(el)).toEqual([{ icon: "check" }]);
    });

    it("shows the conflict and pause icons each time they apply", () => {
        for (const active of [true, false, true]) {
            plugin.state.rebaseInProgress = active;
            plugin.localStorage.getPausedAutomatics = () => active;
            statusBar.display();
            expect(content(el)).toEqual([
                ...(active
                    ? [{ icon: "git-branch" }, { icon: "pause-circle" }]
                    : []),
                { icon: "check" },
            ]);
        }
    });
});
