import { describe, expect, it } from "vitest";
import { parseGitHubRemote } from "../src/openInGitHub";

describe("parseGitHubRemote", () => {
    it.each([
        "https://github.com/user/repo.git",
        "https://github.com/user/repo",
        "git@github.com:user/repo.git",
        "git@github.com:user/repo",
    ])("parses %s", (url) => {
        expect(parseGitHubRemote(url)).toEqual({ user: "user", repo: "repo" });
    });

    it.each([
        "https://ghp_token@github.com/user/repo.git",
        "https://user:token@github.com/user/repo.git",
        "ssh://git@github.com/user/repo.git",
        "ssh://git@github.com:22/user/repo.git",
        "https://github.com/user/repo/",
        "https://github.com/user/repo.git/",
    ])("parses %s", (url) => {
        expect(parseGitHubRemote(url)).toEqual({ user: "user", repo: "repo" });
    });

    it("rejects other hosts", () => {
        expect(
            parseGitHubRemote("https://gitlab.com/user/repo.git")
        ).toBeUndefined();
        expect(
            parseGitHubRemote("git@gitlab.com:user/repo.git")
        ).toBeUndefined();
    });
});
