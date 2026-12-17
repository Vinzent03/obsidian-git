import type { App } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { CloneModal } from "src/ui/modals/cloneModal";
import type { FakeElement } from "../../helpers/fakeObsidianModal";

vi.mock("obsidian", async (importOriginal) => ({
    ...(await importOriginal<typeof import("obsidian")>()),
    Modal: (await import("../../helpers/fakeObsidianModal")).FakeModal,
}));

function openModal(offerRoot = false) {
    const modal = new CloneModal(
        { vault: { configDir: ".custom" } } as App,
        offerRoot
    );
    const result = modal.openAndGetResult();
    const form = (modal.contentEl as unknown as FakeElement).find("form")!;
    const field = (name: string) =>
        form.findByText("label", name)!.find("input")!;
    const checkbox = (text: string) =>
        form.findByText("span", text)!.parentElement!.find("input")!;
    field("Remote URL").value = " git@example.com:owner/repo.git ";
    return {
        result,
        modal,
        checkbox,
        folder: field("Destination folder"),
        depth: field("Clone depth"),
        answer: form.find("select")!,
        submit: () => form.dispatch("submit", { preventDefault: vi.fn() }),
        update: () => form.dispatch("input", {}),
    };
}

describe("CloneModal", () => {
    it("keeps the form open until both the path and depth are valid", async () => {
        const { folder, depth, submit, result } = openModal();
        for (const path of ["", "../outside", "/absolute", "C:\\outside"]) {
            folder.value = path;
            submit();
        }
        folder.value = "Notes\\Work/";
        for (const value of ["0", "-1", "3.5", "2x"]) {
            depth.value = value;
            submit();
        }
        depth.value = "3";
        submit();
        await expect(result).resolves.toEqual({
            url: "git@example.com:owner/repo.git",
            dir: "Notes/Work",
            depth: 3,
            deleteConfig: false,
        });
    });

    it("requires an answer and explicit consent before deleting local configuration", async () => {
        const { checkbox, answer, submit, result } = openModal(true);
        checkbox("Clone into the vault root").checked = true;
        submit();
        answer.value = "Yes";
        submit();
        checkbox(
            "Delete my local .custom folder, including all settings and plugins, before cloning."
        ).checked = true;
        submit();
        await expect(result).resolves.toMatchObject({
            dir: ".",
            deleteConfig: true,
            depth: undefined,
        });
    });

    it("clears deletion approval when leaving the vault root", async () => {
        const { folder, checkbox, answer, update, submit, result } =
            openModal();
        folder.value = ".";
        answer.value = "Yes";
        const consent = checkbox(
            "Delete my local .custom folder, including all settings and plugins, before cloning."
        );
        consent.checked = true;
        folder.value = "Notes";
        update();
        expect(consent.checked).toBe(false);
        expect(answer.value).toBe("");
        folder.value = "/";
        answer.value = "No";
        submit();
        await expect(result).resolves.toMatchObject({
            dir: ".",
            deleteConfig: false,
        });
    });

    it("cancels on close", async () => {
        const { modal, result } = openModal();
        modal.close();
        await expect(result).resolves.toBeUndefined();
    });
});
