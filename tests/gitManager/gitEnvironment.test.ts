import { delimiter } from "path";
import { describe, expect, it } from "vitest";
import { buildGitEnvironment } from "../../src/gitManager/gitEnvironment";

describe("buildGitEnvironment", () => {
    it("preserves inherited values and explicit overrides without mutating the source", () => {
        const inherited = {
            PATH: "/system/bin",
            SSH_AUTH_SOCK: "/system/agent.sock",
            GNUPGHOME: "/config/gnupg",
        };
        const env = buildGitEnvironment({
            inherited,
            additionalPaths: ["/custom/bin", "/custom/sbin"],
            variables: [
                "SSH_AUTH_SOCK=/custom/agent with spaces.sock",
                "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus",
                "EMPTY=",
                "invalid",
                "=invalid",
            ],
            gitDir: "/repo/git-dir",
            workTree: "/repo/worktree",
        });

        expect(env).toEqual({
            PATH: ["/custom/bin", "/custom/sbin", "/system/bin"].join(
                delimiter
            ),
            SSH_AUTH_SOCK: "/custom/agent with spaces.sock",
            GNUPGHOME: "/config/gnupg",
            DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
            EMPTY: "",
            GIT_DIR: "/repo/git-dir",
            GIT_WORK_TREE: "/repo/worktree",
        });
        expect(inherited).toEqual({
            PATH: "/system/bin",
            SSH_AUTH_SOCK: "/system/agent.sock",
            GNUPGHOME: "/config/gnupg",
        });
    });

    it("retains explicit PATH and repository variable precedence", () => {
        expect(
            buildGitEnvironment({
                inherited: { PATH: "/system/bin" },
                additionalPaths: ["/custom/bin"],
                variables: [
                    "PATH=/explicit/bin",
                    "GIT_DIR=/explicit/git-dir",
                    "GIT_WORK_TREE=/explicit/worktree",
                ],
                gitDir: "/repo/git-dir",
                workTree: "/repo/worktree",
            })
        ).toEqual({
            PATH: "/explicit/bin",
            GIT_DIR: "/explicit/git-dir",
            GIT_WORK_TREE: "/explicit/worktree",
        });
    });

    it.each([undefined, ""])(
        "does not append an empty or undefined inherited PATH (%s)",
        (PATH) => {
            expect(
                buildGitEnvironment({
                    inherited: { PATH },
                    additionalPaths: ["/custom/bin"],
                    variables: [],
                    workTree: "/repo/worktree",
                })
            ).toEqual({ PATH: "/custom/bin" });
        }
    );
});
