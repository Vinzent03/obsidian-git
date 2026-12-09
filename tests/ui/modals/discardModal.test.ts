import type { App } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { FakeElement } from "../../helpers/fakeObsidianModal";
import { DiscardModal } from "src/ui/modals/discardModal";

vi.mock("obsidian", async (importOriginal) => {
    const actual = await importOriginal<typeof import("obsidian")>();
    const { FakeModal } = await import("../../helpers/fakeObsidianModal");
    return { ...actual, Modal: FakeModal };
});

function openModal({
    filesToDeleteCount = 0,
    filesToDiscardCount = 1,
}: {
    filesToDeleteCount?: number;
    filesToDiscardCount?: number;
} = {}) {
    const modal = new DiscardModal({
        app: {} as App,
        path: "test.md",
        filesToDeleteCount,
        filesToDiscardCount,
    });
    const result = modal.openAndGetResult();
    const content = (modal as unknown as { contentEl: FakeElement }).contentEl;
    return { content, modal, result };
}

function findButton(content: FakeElement, text: string): FakeElement {
    const button = content.findByText("button", text);
    if (!button) throw new Error(`button "${text}" not found`);
    return button;
}

describe("DiscardModal", () => {
    it("resolves false when the modal is closed without a selection", async () => {
        const { modal, result } = openModal();

        modal.close();

        await expect(result).resolves.toBe(false);
    });

    it("resolves discard when the discard button is clicked", async () => {
        const { content, result } = openModal();

        findButton(content, "Discard all 1 tracked file").dispatch("click", {});

        await expect(result).resolves.toBe("discard");
    });

    it("resolves delete when the delete button is clicked", async () => {
        const { content, result } = openModal({
            filesToDeleteCount: 1,
            filesToDiscardCount: 0,
        });

        findButton(content, "Delete all 1 file").dispatch("click", {});

        await expect(result).resolves.toBe("delete");
    });

    it("resolves false when cancel is clicked", async () => {
        const { content, result } = openModal();

        findButton(content, "Cancel").dispatch("click", {});

        await expect(result).resolves.toBe(false);
    });
});
