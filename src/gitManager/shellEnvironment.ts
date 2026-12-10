import { spawn } from "child_process";
import { randomUUID } from "node:crypto";
import { userInfo } from "os";
import { basename } from "path";

const MAX_OUTPUT_BYTES = 1024 * 1024;

/** Capture exported variables after normal interactive login shell startup. */
export async function resolveShellEnvironment({
    inherited,
    cwd,
    signal,
    shell = inherited.SHELL || userInfo().shell || "/bin/sh",
    timeoutMs = 10_000,
}: {
    inherited: NodeJS.ProcessEnv;
    cwd: string;
    signal: AbortSignal;
    shell?: string;
    timeoutMs?: number;
}): Promise<NodeJS.ProcessEnv> {
    if (!["bash", "zsh", "fish"].includes(basename(shell))) {
        throw new Error(
            `Unsupported shell: ${shell}. Supported shells: Bash, Zsh, Fish`
        );
    }
    if (signal.aborted)
        throw new DOMException("Shell import cancelled", "AbortError");

    const marker = randomUUID();
    const boundary = `\0${marker}\0`;
    const command = `printf '\\0%s\\0' '${marker}'; /usr/bin/env -0; printf '\\0%s\\0' '${marker}'`;
    const shellEnv = {
        ...inherited,
        OBSIDIAN_GIT_RESOLVING_ENVIRONMENT: "1",
        DISABLE_AUTO_UPDATE: "true",
        ZSH_TMUX_AUTOSTARTED: "true",
        ZSH_TMUX_AUTOSTART: "false",
    };

    return new Promise((resolve, reject) => {
        const child = spawn(shell, ["-i", "-l", "-c", command], {
            cwd,
            env: shellEnv,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let settled = false;
        const buffers: Buffer[] = [];
        let outputBytes = 0;
        const cleanup = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
        };
        const fail = (error: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            // Kill this shell's process group, including startup commands that
            // may still be prompting or keeping its output pipes open.
            if (child.pid) {
                try {
                    process.kill(-child.pid, "SIGKILL");
                } catch {
                    child.kill("SIGKILL");
                }
            }
            reject(error);
        };
        const abort = () =>
            fail(new DOMException("Shell import cancelled", "AbortError"));
        const timer = setTimeout(
            () =>
                fail(
                    new Error(
                        `Shell environment import timed out after ${timeoutMs / 1000} seconds`
                    )
                ),
            timeoutMs
        );
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        child.on("error", () =>
            fail(new Error(`Could not start shell: ${shell}`))
        );
        const collect = (data: Buffer, stdout: boolean) => {
            if (settled) return;
            outputBytes += data.length;
            if (outputBytes > MAX_OUTPUT_BYTES) {
                fail(
                    new Error(
                        "Shell environment import exceeded the output limit"
                    )
                );
            } else if (stdout) {
                buffers.push(data);
            }
        };
        child.stdout.on("data", (data: Buffer) => collect(data, true));
        child.stderr.on("data", (data: Buffer) => collect(data, false));
        child.on("close", (code, exitSignal) => {
            if (settled) return;
            if (code !== 0 || exitSignal) {
                fail(
                    new Error(
                        `Shell environment import failed (${exitSignal ?? code})`
                    )
                );
                return;
            }
            const output = Buffer.concat(buffers).toString("utf8");
            const start = output.indexOf(boundary);
            const end = output.indexOf(boundary, start + boundary.length);
            if (start < 0 || end < 0) {
                fail(new Error("Shell did not return a valid environment"));
                return;
            }
            const env: NodeJS.ProcessEnv = {};
            for (const entry of output
                .slice(start + boundary.length, end)
                .split("\0")) {
                const separator = entry.indexOf("=");
                const key = entry.slice(0, separator);
                if (separator > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
                    env[key] = entry.slice(separator + 1);
                }
            }
            if (!Object.keys(env).length) {
                fail(new Error("Shell returned an empty environment"));
                return;
            }
            // Keep process/terminal bookkeeping and capture-only flags out of
            // Git's environment. In particular this shell has no usable TTY.
            for (const key of [
                "PWD",
                "OLDPWD",
                "SHLVL",
                "_",
                "GPG_TTY",
                "OBSIDIAN_GIT_RESOLVING_ENVIRONMENT",
                "DISABLE_AUTO_UPDATE",
                "ZSH_TMUX_AUTOSTARTED",
                "ZSH_TMUX_AUTOSTART",
            ]) {
                if (inherited[key] === undefined) delete env[key];
                else env[key] = inherited[key];
            }
            settled = true;
            cleanup();
            resolve(env);
        });
    });
}
