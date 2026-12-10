import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveShellEnvironment } from "../../src/gitManager/shellEnvironment";
import { withCleanup } from "../helpers/cleanup";
import { createTempDirectory, cleanupTempDirectory } from "../helpers/gitRepo";

function fixture() {
    const cwd = createTempDirectory("shell-environment-");
    withCleanup({ cleanup: () => cleanupTempDirectory(cwd) });
    const controller = new AbortController();
    onTestFinished(() => controller.abort());
    return { cwd, signal: controller.signal, controller };
}

function findShell(name: string): string | undefined {
    if (process.platform === "win32") return undefined;
    return (
        spawnSync("/bin/sh", ["-c", `command -v ${name}`], {
            encoding: "utf8",
        }).stdout?.trim() || undefined
    );
}

function fakeShell(cwd: string, script: string): string {
    const shell = path.join(cwd, "bash");
    writeFileSync(shell, `#!${process.execPath}\n${script}`, { mode: 0o755 });
    return shell;
}

describe.skipIf(process.platform === "win32")("resolveShellEnvironment", () => {
    const bash = findShell("bash");
    const zsh = findShell("zsh");
    const fish = findShell("fish");

    it.skipIf(!bash)(
        "reads Bash's login profile and only reads rc when the profile sources it",
        async () => {
            const options = fixture();
            writeFileSync(
                path.join(options.cwd, ".bash_profile"),
                'export IMPORT_PROFILE=profile\nprintf "startup noise\\n"\n'
            );
            writeFileSync(
                path.join(options.cwd, ".bashrc"),
                "export IMPORT_RC='spaces = and\nmultiple lines ✓'\n"
            );
            const inherited = {
                ...process.env,
                HOME: options.cwd,
                IMPORT_RC: undefined,
            };
            const env = await resolveShellEnvironment({
                ...options,
                inherited,
                shell: bash,
            });
            expect(env.IMPORT_PROFILE).toBe("profile");
            expect(env.IMPORT_RC).toBeUndefined();
            writeFileSync(
                path.join(options.cwd, ".bash_profile"),
                'export IMPORT_PROFILE=profile\n. "$HOME/.bashrc"\n'
            );
            expect(
                (
                    await resolveShellEnvironment({
                        ...options,
                        inherited,
                        shell: bash,
                    })
                ).IMPORT_RC
            ).toBe("spaces = and\nmultiple lines ✓");
        }
    );

    it.skipIf(!zsh)("reads both Zsh's profile and rc", async () => {
        const options = fixture();
        writeFileSync(
            path.join(options.cwd, ".zprofile"),
            "export IMPORT_PROFILE=profile\n"
        );
        writeFileSync(
            path.join(options.cwd, ".zshrc"),
            "export IMPORT_RC=rc\n"
        );
        const env = await resolveShellEnvironment({
            ...options,
            inherited: {
                ...process.env,
                HOME: options.cwd,
                ZDOTDIR: options.cwd,
            },
            shell: zsh,
        });
        expect(env.IMPORT_PROFILE).toBe("profile");
        expect(env.IMPORT_RC).toBe("rc");
    });

    it.skipIf(!fish)(
        "reads Fish's config and supports interactive/login guards",
        async () => {
            const options = fixture();
            const config = path.join(options.cwd, "fish");
            mkdirSync(config);
            writeFileSync(
                path.join(config, "config.fish"),
                "if status is-interactive; and status is-login\nset -gx IMPORT_RC rc\nend\n"
            );
            const env = await resolveShellEnvironment({
                ...options,
                inherited: {
                    ...process.env,
                    HOME: options.cwd,
                    XDG_CONFIG_HOME: options.cwd,
                },
                shell: fish,
            });
            expect(env.IMPORT_RC).toBe("rc");
        }
    );

    it("restores capture flags and terminal bookkeeping without changing the source", async () => {
        const options = fixture();
        const shell = fakeShell(
            options.cwd,
            `
const marker = process.argv.at(-1).match(/'([a-f0-9-]{36})'/)[1];
process.stdout.write("noise\\n\\0" + marker + "\\0");
process.stdout.write("SSH_AUTH_SOCK=custom socket\\0VALUE=a=b\\nc\\0GPG_TTY=not a tty\\0SHLVL=9\\0OBSIDIAN_GIT_RESOLVING_ENVIRONMENT=1\\0DISABLE_AUTO_UPDATE=true\\0ZSH_TMUX_AUTOSTART=false\\0");
process.stdout.write("\\0" + marker + "\\0trailing noise");
`
        );
        const inherited = {
            GPG_TTY: "/dev/pts/1",
            SHLVL: "2",
            DISABLE_AUTO_UPDATE: "original",
        };
        const env = await resolveShellEnvironment({
            ...options,
            inherited,
            shell,
        });
        expect(env).toEqual({
            SSH_AUTH_SOCK: "custom socket",
            VALUE: "a=b\nc",
            ...inherited,
        });
        expect(inherited).toEqual({
            GPG_TTY: "/dev/pts/1",
            SHLVL: "2",
            DISABLE_AUTO_UPDATE: "original",
        });
    });

    it("rejects unsupported shells and spawn failures", async () => {
        const options = { ...fixture(), inherited: {} };
        await expect(
            resolveShellEnvironment({ ...options, shell: "/bin/nu" })
        ).rejects.toThrow("Unsupported shell");
        await expect(
            resolveShellEnvironment({
                ...options,
                shell: path.join(options.cwd, "missing/bash"),
            })
        ).rejects.toThrow("Could not start shell");
    });

    it.each([
        [
            'process.stdout.write("private startup output");',
            "valid environment",
        ],
        ["process.exit(7);", "failed (7)"],
        ['process.stdout.write("x".repeat(2 * 1024 * 1024));', "output limit"],
    ])(
        "rejects invalid output without exposing it (%s)",
        async (script, message) => {
            const options = { ...fixture(), inherited: {} };
            const shell = fakeShell(options.cwd, script);
            await expect(
                resolveShellEnvironment({ ...options, shell })
            ).rejects.toThrow(message);
        }
    );

    it("times out and terminates the shell", async () => {
        const options = { ...fixture(), inherited: {} };
        const pidFile = path.join(options.cwd, "pid");
        const shell = fakeShell(
            options.cwd,
            `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`
        );
        await expect(
            resolveShellEnvironment({ ...options, shell, timeoutMs: 200 })
        ).rejects.toThrow("timed out");
        if (existsSync(pidFile)) {
            const pid = Number(readFileSync(pidFile, "utf8"));
            await vi.waitFor(() =>
                expect(() => process.kill(pid, 0)).toThrow()
            );
        }
    });

    it("cancels a running import and an already aborted request", async () => {
        const options = { ...fixture(), inherited: {} };
        const pidFile = path.join(options.cwd, "pid");
        const shell = fakeShell(
            options.cwd,
            `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`
        );
        const result = expect(
            resolveShellEnvironment({ ...options, shell })
        ).rejects.toMatchObject({ name: "AbortError" });
        await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
        options.controller.abort();
        await result;
        const pid = Number(readFileSync(pidFile, "utf8"));
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
        await expect(
            resolveShellEnvironment({ ...options, shell })
        ).rejects.toMatchObject({ name: "AbortError" });
    });
});
