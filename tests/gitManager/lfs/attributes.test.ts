import { describe, expect, it } from "vitest";
import { LfsAttributes } from "../../../src/gitManager/lfs/attributes";

function createAttributes(files: Record<string, string>) {
    return new LfsAttributes((path) => Promise.resolve(files[path]));
}

describe("LfsAttributes", () => {
    it.each([
        ["note.md", false],
        ["image.png", true],
        ["folder/deep/image.png", true],
        ["IMAGE.PNG", true],
        ["assets/any.thing", true],
        ["assets/deep/any.thing", true],
        ["other/assets/any.thing", false],
        ["assets/.gitkeep", false],
        ["with space.bin", true],
        ["root.txt", true],
        ["folder/root.txt", false],
        ["raw (1).tif", true],
    ])("decides whether %s is an LFS file", async (path, expected) => {
        const attributes = createAttributes({
            ".gitattributes": [
                "# *.md filter=lfs",
                "*.png filter=lfs diff=lfs merge=lfs -text",
                "assets/** filter=lfs diff=lfs merge=lfs -text",
                "assets/.gitkeep !filter !diff !merge",
                '"with space.bin" filter=lfs',
                "/root.txt filter=lfs",
                "raw?(1).tif filter=lfs",
                "*.md text",
            ].join("\r\n"),
        });
        await expect(attributes.isLfs(path)).resolves.toBe(expected);
    });

    it("lets the closest file win", async () => {
        const attributes = createAttributes({
            ".gitattributes": "*.png filter=lfs",
            "icons/.gitattributes": "*.png -filter\n/big/*.png filter=lfs",
        });
        await expect(attributes.isLfs("a.png")).resolves.toBe(true);
        await expect(attributes.isLfs("icons/a.png")).resolves.toBe(false);
        await expect(attributes.isLfs("icons/big/a.png")).resolves.toBe(true);
    });
});
