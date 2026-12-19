import debug from "debug";
import * as fsPromises from "fs/promises";
import type { FileSystemAdapter } from "obsidian";
import { Notice, Platform } from "obsidian";
import * as path from "path";
import { resolve, sep } from "path";
import type * as simple from "simple-git";
import { simpleGit, GitError, GitPluginError, CleanOptions } from "simple-git";
import {
    ASK_PASS_SCRIPT,
    ASK_PASS_SCRIPT_FILE,
    DEFAULT_WIN_GIT_PATH,
    GIT_LINE_AUTHORING_MOVEMENT_DETECTION_MINIMAL_LENGTH,
} from "src/constants";
import type { LineAuthorFollowMovement } from "src/editor/lineAuthor/model";
import type {
    AutoCommitGlobSelection,
    AutoCommitSelectedFiles,
} from "../autoCommitGlobs";
import type ObsidianGit from "../main";
import type {
    Blame,
    BlameCommit,
    BranchInfo,
    DiffFile,
    FileStatusResult,
    GitProgress,
    LogEntry,
    PullResult,
    PushResult,
    Status,
} from "../types";
import {
    GitConflictError,
    GitOperation,
    GitUnrelatedHistoriesError,
    NoNetworkError,
} from "../types";
import { impossibleBranch, spawnAsync, splitRemoteBranch } from "../utils";
import { AskpassServer } from "./askpassServer";
import { GitManager } from "./gitManager";
import { buildGitEnvironment } from "./gitEnvironment";
import { resolveShellEnvironment } from "./shellEnvironment";

export class SimpleGit extends GitManager {
    private gitClient: simple.SimpleGit | undefined;
    get git(): simple.SimpleGit {
        if (!this.gitClient) {
            throw new Error(
                "Git is unavailable. Check the Git executable and environment settings, then reload Git."
            );
        }
        return this.gitClient;
    }
    set git(client: simple.SimpleGit) {
        this.gitClient = client;
    }
    absoluteRepoPath!: string;
    private askpassServer: AskpassServer | undefined;
    private unloaded = false;
    private gitEnvironment: NodeJS.ProcessEnv = { ...process.env };
    private shellEnvironment: Promise<NodeJS.ProcessEnv> | undefined;
    private shellEnvironmentAbort: AbortController | undefined;
    private initialization = 0;
    useDefaultWindowsGitPath: boolean = false;
    constructor(plugin: ObsidianGit) {
        super(plugin);
    }

    async setGitInstance(
        ignoreError = false,
        refreshShellEnvironment = false
    ): Promise<void> {
        if (this.unloaded) return;
        const initialization = ++this.initialization;
        this.invalidateGitClient();
        try {
            await this.configureGitInstance(
                initialization,
                ignoreError,
                refreshShellEnvironment
            );
        } catch (error) {
            if (initialization === this.initialization) {
                this.invalidateGitClient();
            }
            throw error;
        }
    }

    private invalidateGitClient(): void {
        this.gitClient = undefined;
        this.askpassServer?.stop();
        this.askpassServer = undefined;
    }

    private async configureGitInstance(
        initialization: number,
        ignoreError: boolean,
        refreshShellEnvironment: boolean
    ): Promise<void> {
        const isCurrent = () =>
            !this.unloaded && initialization === this.initialization;
        if (refreshShellEnvironment) {
            this.shellEnvironmentAbort?.abort();
            this.shellEnvironment = undefined;
        }
        const adapter = this.app.vault.adapter as FileSystemAdapter;
        const vaultBasePath = adapter.getBasePath();
        let basePath = vaultBasePath;
        if (this.plugin.settings.basePath) {
            const customBasePath = path.join(
                vaultBasePath,
                this.plugin.settings.basePath
            );
            if (
                await this.plugin.fileSystem.exists(
                    this.plugin.settings.basePath
                )
            ) {
                basePath = customBasePath;
            } else if (!ignoreError) {
                new Notice("ObsidianGit: Base path does not exist");
            }
        }
        if (!isCurrent()) return;
        const inherited = await this.getShellEnvironment(vaultBasePath);
        if (!isCurrent()) return;
        const envs = buildGitEnvironment({
            inherited,
            additionalPaths: this.plugin.localStorage.getPATHPaths(),
            variables: this.plugin.localStorage.getEnvVars(),
            gitDir: this.plugin.settings.gitDir,
            workTree: basePath,
        });
        this.gitEnvironment = envs;
        const gitInstalled = await this.isGitInstalled();
        if (!isCurrent()) return;
        if (gitInstalled) {
            this.absoluteRepoPath = basePath;

            const timeoutSeconds = this.plugin.settings.gitTimeout;
            this.git = simpleGit({
                baseDir: basePath,
                binary:
                    this.plugin.localStorage.getGitPath() ||
                    (this.useDefaultWindowsGitPath
                        ? DEFAULT_WIN_GIT_PATH
                        : undefined),
                config: ["core.quotepath=off"],
                allowConfig: ["submodule.*.branch"],
                // Both output streams reset the timer, including progress updates.
                timeout: { block: timeoutSeconds * 1000 },
                errors: (error) => {
                    if (
                        error instanceof GitPluginError &&
                        error.plugin === "timeout"
                    ) {
                        error.message = `Git command timed out after ${timeoutSeconds} second${timeoutSeconds === 1 ? "" : "s"} without output. Check for pending authentication, a locked SSH agent, or an unreachable remote. Increase or disable the Git inactivity timeout in settings if needed.`;
                    }
                    return error;
                },
                // Preserve the inherited and user-configured environment
                allowEnvironment: [
                    ...Object.keys(envs),
                    "GIT_ASKPASS",
                    "SSH_ASKPASS",
                    "SSH_ASKPASS_REQUIRE",
                    "OBSIDIAN_GIT_ASKPASS_PORT",
                    "OBSIDIAN_GIT_ASKPASS_TOKEN",
                    "OBSIDIAN_GIT",
                ],
                progress: (progress) => {
                    this.plugin.statusBar?.displayProgress(
                        this.toGitProgress(progress)
                    );
                },
                unsafe: {
                    allowAbbreviatedOptions: true,
                    allowUnsafeCustomBinary: true,
                    allowUnsafeEditor: true,
                    allowUnsafeAskPass: true,
                    allowUnsafeConfigEnvCount: true,
                    allowUnsafeConfigPaths: true,
                    allowUnsafeCredentialHelper: true,
                    allowUnsafeGitProxy: true,
                    allowUnsafeGpgProgram: true,
                    allowUnsafeHooksPath: true,
                    allowUnsafeMergeDriver: true,
                    allowUnsafeSshCommand: true,
                    allowUnsafePager: true,
                    allowUnsafeDiffTextConv: true,
                    allowUnsafeCommandBinaries: true,
                    allowUnsafeExec: true,
                    allowUnsafeInclude: true,
                    allowUnsafeSubmodule: true,
                    allowUnsafeUrlRewrite: true,
                },
            });

            const SIMPLE_GIT_NAMESPACE = "simple-git";
            const NAMESPACE_SEPARATOR = ",";
            const currentDebug = (localStorage.debug ?? "") as string;
            const namespaces = currentDebug.split(NAMESPACE_SEPARATOR);

            if (
                !namespaces.includes(SIMPLE_GIT_NAMESPACE) &&
                !namespaces.includes(`-${SIMPLE_GIT_NAMESPACE}`)
            ) {
                namespaces.push(SIMPLE_GIT_NAMESPACE);
                debug.enable(namespaces.join(NAMESPACE_SEPARATOR));
            }

            if (await this.git.env(envs).checkIsRepo()) {
                // Resolve the relative root reported by git into an absolute path
                // in case git resides in a different filesystem (eg, WSL)
                const relativeRoot = await this.git.revparse("--show-cdup");
                const absoluteRoot = resolve(basePath + sep + relativeRoot);

                this.absoluteRepoPath = absoluteRoot;
                await this.git.cwd(absoluteRoot);
            }
            if (!isCurrent()) return;

            const absolutePluginConfigPath = path.join(
                vaultBasePath,
                this.app.vault.configDir,
                "plugins",
                "obsidian-git"
            );
            const askPassPath = path.join(
                absolutePluginConfigPath,
                ASK_PASS_SCRIPT_FILE
            );
            // Remove any credential files left by the previous bridge.
            const legacyInput = path.join(
                absolutePluginConfigPath,
                ".git_credentials_input"
            );
            await fsPromises.rm(legacyInput, { force: true });
            await fsPromises.rm(`${legacyInput}.response`, { force: true });
            if (!isCurrent()) return;

            if (envs["SSH_ASKPASS"] == undefined) {
                if (!(await this.startAskpass(askPassPath, envs))) return;
                envs["SSH_ASKPASS"] = askPassPath;
                if (envs["GIT_ASKPASS"] == undefined) {
                    envs["GIT_ASKPASS"] = askPassPath;
                }

                // OpenSSH uses the askpass program without DISPLAY when this
                // is forced, including on Windows.
                envs["SSH_ASKPASS_REQUIRE"] = "force";
            }
            if (!isCurrent()) return;

            envs["OBSIDIAN_GIT"] = "1";

            this.git = this.git.env(envs);
        } else {
            throw new Error(
                `Cannot run Git executable '${this.plugin.localStorage.getGitPath() || "git"}' with the configured environment. Check Git's Advanced settings and reload.`
            );
        }
    }

    private getShellEnvironment(cwd: string): Promise<NodeJS.ProcessEnv> {
        const inherited = { ...process.env };
        if (
            !["darwin", "linux"].includes(process.platform) ||
            !this.plugin.settings.importShellEnvironment
        ) {
            return Promise.resolve(inherited);
        }
        if (!this.shellEnvironment) {
            const controller = new AbortController();
            this.shellEnvironmentAbort = controller;
            this.shellEnvironment = resolveShellEnvironment({
                inherited,
                cwd,
                signal: controller.signal,
            }).catch((error: unknown) => {
                if (!controller.signal.aborted) {
                    const message =
                        error instanceof Error
                            ? error.message
                            : "Unknown shell error";
                    this.plugin.displayError(
                        new Error(
                            `${message}. Using Obsidian's inherited environment for Git. You can disable Import shell environment in Git's Advanced settings.`
                        )
                    );
                }
                return inherited;
            });
        }
        return this.shellEnvironment;
    }

    private toGitProgress(
        progress: simple.SimpleGitProgressEvent
    ): GitProgress {
        return {
            action: this.getProgressAction(progress.method),
            stage: progress.stage,
            progress: progress.progress,
            processed: progress.processed,
            total: progress.total,
        };
    }

    private getProgressAction(method: string): string {
        switch (method) {
            case "fetch":
                return "Fetching";
            case "push":
                return "Pushing";
            case "pull":
                return "Pulling";
            case "checkout":
                return "Checking out";
            default:
                return method
                    ? method.charAt(0).toUpperCase() + method.slice(1)
                    : "Working";
        }
    }

    // Constructs a path relative to the vault from a path relative to the git repository
    getRelativeVaultPath(filePath: string): string {
        const adapter = this.app.vault.adapter as FileSystemAdapter;
        const from = adapter.getBasePath();

        const to = path.join(this.absoluteRepoPath, filePath);

        let res = path.relative(from, to);
        if (Platform.isWin) {
            res = res.replace(/\\/g, "/");
        }
        return res;
    }

    // Constructs a path relative to the git repository from a path relative to the vault
    //
    // @param doConversion - If false, the path is returned as is. This is added because that parameter is often passed on to functions where this method is called.
    getRelativeRepoPath(
        filePath: string,
        doConversion: boolean = true
    ): string {
        if (doConversion) {
            const adapter = this.plugin.app.vault.adapter as FileSystemAdapter;
            const vaultPath = adapter.getBasePath();
            const from = this.absoluteRepoPath;
            const to = path.join(vaultPath, filePath);
            let res = path.relative(from, to);
            if (Platform.isWin) {
                res = res.replace(/\\/g, "/");
            }
            return res;
        }
        return filePath;
    }

    protected getVaultPathspec(): string | undefined {
        if (!this.plugin.settings.limitToVault) return undefined;

        const adapter = this.app.vault.adapter as FileSystemAdapter;
        const vaultPath = path.resolve(adapter.getBasePath());
        const repositoryPath = path.resolve(this.absoluteRepoPath);
        const relativePath = path.relative(repositoryPath, vaultPath);

        if (
            relativePath === "" ||
            relativePath === ".." ||
            relativePath.startsWith(".." + path.sep) ||
            path.isAbsolute(relativePath)
        ) {
            return undefined;
        }

        return relativePath.split(path.sep).join("/");
    }

    private async countPathsOutsideVault(args: string[]): Promise<number> {
        const output = await this.git.raw([...args, "-z"]);
        return output
            .split("\0")
            .filter((filePath) => filePath && !this.isPathInsideVault(filePath))
            .length;
    }

    private get relPluginConfigPath(): string {
        return path.join(this.app.vault.configDir, "plugins", "obsidian-git");
    }

    private async startAskpass(
        askPassPath: string,
        envs: NodeJS.ProcessEnv
    ): Promise<boolean> {
        await this.addAskPassScriptToExclude();
        if (this.unloaded) return false;
        await fsPromises.writeFile(askPassPath, ASK_PASS_SCRIPT);
        await fsPromises.chmod(askPassPath, 0o755);
        if (this.unloaded) return false;

        const server = new AskpassServer(this.plugin);
        this.askpassServer?.stop();
        this.askpassServer = server;
        let port: number;
        let token: string;
        try {
            ({ port, token } = await server.start());
        } catch (error) {
            if (this.unloaded || this.askpassServer !== server) return false;
            throw error;
        }
        if (this.unloaded || this.askpassServer !== server) {
            server.stop();
            return false;
        }
        envs["OBSIDIAN_GIT_ASKPASS_PORT"] = `${port}`;
        envs["OBSIDIAN_GIT_ASKPASS_TOKEN"] = token;
        return true;
    }

    /**
     * Adds the askpass script to the exclude file of the git repository.
     *
     * This prevents the script from being tracked by git. This should be no
     * problem as the script does not contain any sensitive data, but may
     * cause issues with file permissions on other devices.
     * See https://github.com/Vinzent03/obsidian-git/issues/903
     */
    async addAskPassScriptToExclude(): Promise<void> {
        try {
            if (!(await this.git.checkIsRepo())) {
                return;
            }
            const absoluteExcludeFilePath = await this.git.revparse([
                "--path-format=absolute",
                "--git-path",
                "info/exclude",
            ]);

            const vaultRelativeAskPassScriptFile = path.join(
                this.app.vault.configDir,
                "plugins",
                "obsidian-git",
                ASK_PASS_SCRIPT_FILE
            );
            const repoRelativeAskPassScriptFile = this.getRelativeRepoPath(
                vaultRelativeAskPassScriptFile,
                true
            );

            const content = await fsPromises.readFile(
                absoluteExcludeFilePath,
                "utf-8"
            );
            const lines = content.split("\n");
            const contains = lines.some((line) =>
                line.contains(repoRelativeAskPassScriptFile)
            );
            if (!contains) {
                await fsPromises.appendFile(
                    absoluteExcludeFilePath,
                    repoRelativeAskPassScriptFile + "\n"
                );
            }
        } catch (error) {
            // Catch any errors, because this is not critical
            console.error(
                "Error while adding askpass script to exclude file:",
                error
            );
        }
    }

    unload(): void {
        this.unloaded = true;
        this.invalidateGitClient();
        this.shellEnvironmentAbort?.abort();
        this.shellEnvironment = undefined;
    }

    async status(opts?: { path?: string }): Promise<Status> {
        const dir = opts?.path ?? this.getVaultPathspec();
        const [status, stagedOutsideVault, conflictedOutsideVault] =
            await Promise.all([
                this.git.status(dir != undefined ? ["--", dir] : []),
                this.getVaultPathspec() == undefined
                    ? 0
                    : this.countPathsOutsideVault([
                          "diff",
                          "--cached",
                          "--name-only",
                          "--diff-filter=ACDMRT",
                      ]),
                this.getVaultPathspec() == undefined
                    ? 0
                    : this.countPathsOutsideVault([
                          "diff",
                          "--name-only",
                          "--diff-filter=U",
                      ]),
            ]);

        const allFilesFormatted = status.files.map<FileStatusResult>((e) => {
            const res = this.formatPath(e);
            return {
                path: res.path,
                from: res.from,
                index: e.index === "?" ? "U" : e.index,
                workingDir: e.working_dir === "?" ? "U" : e.working_dir,
                vaultPath: this.getRelativeVaultPath(res.path),
            };
        });
        const conflicted = status.conflicted.map(
            (path) => this.formatPath({ path }).path
        );
        const conflictedPaths = new Set(conflicted);
        return {
            all: allFilesFormatted,
            changed: allFilesFormatted.filter(
                (e) => e.workingDir !== " " && !conflictedPaths.has(e.path)
            ),
            staged: allFilesFormatted.filter(
                (e) => e.index !== " " && e.index != "U"
            ),
            conflicted,
            stagedOutsideVault,
            conflictedOutsideVault,
        };
    }

    async selectAutoCommitFiles(
        status: Status,
        selection: AutoCommitGlobSelection
    ): Promise<AutoCommitSelectedFiles> {
        if (selection.mode === "exclude" && selection.globs.length === 0) {
            return { files: status.changed, selection };
        }
        if (selection.mode === "include" && selection.globs.length === 0) {
            return { files: [], selection };
        }

        const selectedStatus = async (pathspecs: string[]) => {
            const result = await this.git.status([
                "--untracked-files=all",
                "--",
                ...pathspecs,
            ]);
            const conflictedPaths = new Set(
                result.conflicted.map((path) => this.formatPath({ path }).path)
            );
            return result.files
                .map<FileStatusResult>((file) => {
                    const formatted = this.formatPath(file);
                    return {
                        path: formatted.path,
                        from: formatted.from,
                        vaultPath: this.getRelativeVaultPath(formatted.path),
                        index: file.index === "?" ? "U" : file.index,
                        workingDir:
                            file.working_dir === "?" ? "U" : file.working_dir,
                    };
                })
                .filter(
                    (file) =>
                        file.workingDir !== " " &&
                        !conflictedPaths.has(file.path)
                );
        };

        if (selection.mode === "exclude") {
            const files = await selectedStatus([
                ".",
                ...selection.globs.map((glob) => `:(exclude,glob)${glob}`),
            ]);
            return { files, selection };
        }

        // Git add rejects include pathspecs that match no files. Keep only
        // patterns with eligible changes, and use Git itself to match them.
        const files = new Map<string, FileStatusResult>();
        const activeGlobs: string[] = [];
        for (const glob of selection.globs) {
            const matches = await selectedStatus([`:(glob)${glob}`]);
            if (matches.length === 0) continue;
            activeGlobs.push(glob);
            for (const file of matches) files.set(file.path, file);
        }
        return {
            files: [...files.values()],
            selection: { mode: "include", globs: activeGlobs },
        };
    }

    async isMergeInProgress(): Promise<boolean> {
        return this.gitPathExists("MERGE_HEAD");
    }

    async isRebaseInProgress(): Promise<boolean> {
        // Git keeps the state of an unfinished rebase in one of these
        // directories, depending on the rebase backend. `git am` uses
        // rebase-apply as well.
        return (
            (await this.gitPathExists("rebase-merge")) ||
            (await this.gitPathExists("rebase-apply"))
        );
    }

    /**
     * Checks for a file or directory inside the Git directory. Git resolves
     * the location, so worktrees, submodules and a custom Git directory work.
     */
    private async gitPathExists(gitPath: string): Promise<boolean> {
        const resolved = await this.git.revparse(["--git-path", gitPath]);
        const absolutePath = path.resolve(
            this.absoluteRepoPath,
            resolved.trim()
        );
        try {
            await fsPromises.access(absolutePath);
            return true;
        } catch (error) {
            if (
                error instanceof Error &&
                "code" in error &&
                error.code === "ENOENT"
            ) {
                return false;
            }
            throw error;
        }
    }

    async submoduleAwareHeadRevisonInContainingDirectory(
        filepath: string
    ): Promise<string> {
        const repoPath = this.getRelativeRepoPath(filepath);

        const containingDirectory = path.dirname(repoPath);
        const args = ["-C", containingDirectory, "rev-parse", "HEAD"];

        const result = this.git.raw(args);
        result.catch((err) =>
            console.warn("obsidian-git: rev-parse error:", err)
        );
        return (await result).trim();
    }

    async getSubmodulePaths(): Promise<string[]> {
        return new Promise<string[]>((resolve) => {
            this.git.outputHandler((_cmd, stdout, _stderr, args) => {
                // Do not run this handler on other commands
                if (!(args.contains("submodule") && args.contains("foreach"))) {
                    return;
                }

                let body = "";
                // `submodule foreach` prints paths relative to git's cwd, which
                // is the repo root (see setGitInstance), not the vault folder.
                // The vault may live in a subfolder of the repo, in which case
                // prefixing the vault path yields a non-existent directory.
                const root = this.absoluteRepoPath;
                stdout.on("data", (chunk: Buffer) => {
                    body += chunk.toString("utf8");
                });
                stdout.on("end", () => {
                    const submods = body.split("\n");

                    // Remove words like `Entering` in front of each line and filter empty lines
                    const strippedSubmods: string[] = submods
                        .map((i) => {
                            const submod = i.match(/'([^']*)'/);
                            if (submod != undefined) {
                                return root + "/" + submod[1]! + sep;
                            }
                            return undefined;
                        })
                        .filter((i): i is string => !!i)
                        .filter((submodulePath) => {
                            if (this.getVaultPathspec() == undefined) {
                                return true;
                            }
                            const adapter = this.app.vault
                                .adapter as FileSystemAdapter;
                            const relativePath = path.relative(
                                path.resolve(adapter.getBasePath()),
                                path.resolve(submodulePath)
                            );
                            return !(
                                relativePath === ".." ||
                                relativePath.startsWith(".." + path.sep) ||
                                path.isAbsolute(relativePath)
                            );
                        });

                    strippedSubmods.reverse();
                    resolve(strippedSubmods);
                });
            });

            this.git.subModule(["foreach", "--recursive", ""]).then(
                () => {
                    this.git.outputHandler(() => {});
                },
                (e) => this.plugin.displayError(e)
            );
        });
    }

    //Remove wrong `"` like "My file.md"
    formatPath(path: { from?: string; path: string }): {
        path: string;
        from?: string;
    } {
        function format(path?: string): string | undefined {
            if (path == undefined) return undefined;

            if (path.startsWith('"') && path.endsWith('"')) {
                return path.substring(1, path.length - 1);
            } else {
                return path;
            }
        }
        if (path.from != undefined) {
            return {
                from: format(path.from),
                path: format(path.path)!,
            };
        } else {
            return {
                path: format(path.path)!,
            };
        }
    }

    async blame(
        path: string,
        trackMovement: LineAuthorFollowMovement,
        ignoreWhitespace: boolean
    ): Promise<Blame | "untracked"> {
        path = this.getRelativeRepoPath(path);

        if (!(await this.isTracked(path))) return "untracked";

        const inSubmodule = await this.getSubmoduleOfFile(path);
        const args = inSubmodule ? ["-C", inSubmodule.submodule] : [];
        const relativePath = inSubmodule ? inSubmodule.relativeFilepath : path;

        args.push("blame", "--porcelain");

        if (ignoreWhitespace) args.push("-w");

        const trackCArg = `-C${GIT_LINE_AUTHORING_MOVEMENT_DETECTION_MINIMAL_LENGTH}`;
        switch (trackMovement) {
            case "inactive":
                break;
            case "same-commit":
                args.push("-C", trackCArg);
                break;
            case "all-commits":
                args.push("-C", "-C", trackCArg);
                break;
            default:
                impossibleBranch(trackMovement);
        }

        args.push("--", relativePath);

        const rawBlame = await this.git.raw(args);
        return parseBlame(rawBlame);
    }

    async isTracked(path: string): Promise<boolean> {
        const inSubmodule = await this.getSubmoduleOfFile(path);
        const args = inSubmodule ? ["-C", inSubmodule.submodule] : [];
        const relativePath = inSubmodule ? inSubmodule.relativeFilepath : path;

        args.push("ls-files", "--", relativePath);
        return this.git.raw(args).then((x) => x.trim() !== "");
    }

    async commitAll({
        message,
        status,
        unstagedFiles,
        selection,
        amend,
    }: {
        message: string;
        status?: Status;
        unstagedFiles?: FileStatusResult[];
        selection?: AutoCommitGlobSelection;
        amend?: boolean;
    }): Promise<number> {
        return this.withGitOperation(GitOperation.commit, async () => {
            if (this.plugin.settings.updateSubmodules) {
                const submodulePaths = await this.getSubmodulePaths();
                for (const item of submodulePaths) {
                    await this.git.cwd({ path: item, root: false }).add("-A");
                    await this.git
                        .cwd({ path: item, root: false })
                        .commit(await this.formatCommitMessage(message));
                }
            }
            if (selection?.mode === "include") {
                if (unstagedFiles == undefined) {
                    selection = (
                        await this.selectAutoCommitFiles(
                            status ?? (await this.status()),
                            selection
                        )
                    ).selection;
                }
                if (selection.globs.length > 0) {
                    await this.git.add([
                        "-A",
                        "--",
                        ...selection.globs.map((glob) => `:(glob)${glob}`),
                    ]);
                }
            } else if (selection?.globs.length) {
                await this.git.add([
                    "-A",
                    "--",
                    ".",
                    ...selection.globs.map((glob) => `:(exclude,glob)${glob}`),
                ]);
            } else {
                const vaultPath = this.getVaultPathspec();
                await this.git.add(
                    vaultPath == undefined ? "-A" : ["-A", "--", vaultPath]
                );
            }

            const res = await this.git.commit(
                await this.formatCommitMessage(message),
                amend ? ["--amend"] : []
            );
            this.app.workspace.trigger("obsidian-git:head-change");
            this.app.workspace.trigger("obsidian-git:refs-changed");
            return this.getCommittedFilesCount(res.summary.changes);
        });
    }

    async commit({
        message,
        amend,
    }: {
        message: string;
        amend?: boolean;
    }): Promise<number> {
        return this.withGitOperation(GitOperation.commit, async () => {
            try {
                const res = await this.git.commit(
                    await this.formatCommitMessage(message),
                    amend ? ["--amend"] : []
                );
                this.app.workspace.trigger("obsidian-git:head-change");
                this.app.workspace.trigger("obsidian-git:refs-changed");
                return this.getCommittedFilesCount(res.summary.changes);
            } catch (error) {
                return this.throwConflictError(error);
            }
        });
    }

    private async getCommittedFilesCount(
        summaryChanges: number
    ): Promise<number> {
        if (summaryChanges !== 0) return summaryChanges;
        // In case of a merge commit, the summary emitted by the commit command is empty.

        return (await this.git.diffSummary(["HEAD^1", "HEAD"])).changed;
    }

    async stage(path: string, relativeToVault: boolean): Promise<void> {
        path = this.getRelativeRepoPath(path, relativeToVault);
        await this.git.add(["--", path]);
    }

    async stageAll({ dir }: { dir?: string }): Promise<void> {
        const scopedDir = dir ?? this.getVaultPathspec();
        await this.git.add(
            scopedDir == undefined ? "-A" : ["-A", "--", scopedDir]
        );
    }

    async unstageAll({ dir }: { dir?: string }): Promise<void> {
        const scopedDir = dir ?? this.getVaultPathspec();
        await this.git.reset(scopedDir != undefined ? ["--", scopedDir] : []);
    }

    async unstage(path: string, relativeToVault: boolean): Promise<void> {
        path = this.getRelativeRepoPath(path, relativeToVault);
        await this.git.reset(["--", path]);
    }

    async discard(filepath: string): Promise<void> {
        if (await this.isTracked(filepath)) {
            await this.git.checkout(["--progress", "--", filepath]);
        }
    }

    async applyPatch(patch: string): Promise<void> {
        const patchPath = path.join(this.relPluginConfigPath, "patch");
        await this.plugin.fileSystem.write(patchPath, patch);
        try {
            await this.git.applyPatch(this.getRelativeRepoPath(patchPath), {
                "--cached": null,
                "--unidiff-zero": null,
                "--whitespace": "nowarn",
            });
        } finally {
            await this.plugin.fileSystem.remove(patchPath);
        }
    }

    async getUntrackedPaths(opts: { path?: string }): Promise<string[]> {
        const dir = opts?.path ?? this.getVaultPathspec();
        const args = [];
        if (dir != undefined) {
            args.push("--", dir);
        }
        const untrackedFiles = await this.git.clean(
            CleanOptions.RECURSIVE + CleanOptions.DRY_RUN,
            args
        );

        return untrackedFiles.paths;
    }

    async hashObject(filepath: string): Promise<string> {
        // Need to use raw command here to ensure filenames are literally used.
        // Perhaps we could file a PR? https://github.com/steveukx/git-js/blob/main/simple-git/src/lib/tasks/hash-object.ts
        filepath = this.getRelativeRepoPath(filepath);
        const inSubmodule = await this.getSubmoduleOfFile(filepath);
        const args = inSubmodule ? ["-C", inSubmodule.submodule] : [];
        const relativeFilepath = inSubmodule
            ? inSubmodule.relativeFilepath
            : filepath;

        args.push("hash-object", "--", relativeFilepath);

        const revision = this.git.raw(args);
        return revision;
    }

    async discardAll({ dir }: { dir?: string }): Promise<void> {
        return this.discard(dir ?? this.getVaultPathspec() ?? ".");
    }

    async pull(): Promise<PullResult> {
        return this.withGitOperation(GitOperation.pull, async () => {
            try {
                if (this.plugin.settings.updateSubmodules) {
                    await this.updateSubmodules(
                        this.absoluteRepoPath,
                        this.getVaultPathspec()
                    );
                }

                const branchInfo = await this.branchInfo();
                if (!branchInfo.current) {
                    throw new Error("No current branch found. Cannot pull.");
                }
                if (!branchInfo.tracking) {
                    this.plugin.log(
                        this.plugin.settings.updateSubmodules
                            ? "No tracking branch found. Ignoring pull of main repo and updated submodules only."
                            : "No tracking branch found. Ignoring pull."
                    );
                    return { status: "skipped", reason: "no-upstream" };
                }

                await this.git.fetch();
                this.app.workspace.trigger("obsidian-git:refs-changed");
                const upstreamCommit = await this.git.revparse([
                    branchInfo.tracking,
                ]);
                const localCommit = await this.git.revparse([
                    branchInfo.current,
                ]);

                if (localCommit !== upstreamCommit) {
                    if (await this.canSkipRebase(localCommit, upstreamCommit)) {
                        return { status: "up-to-date" };
                    }
                    if (
                        this.plugin.settings.syncMethod === "merge" ||
                        this.plugin.settings.syncMethod === "rebase"
                    ) {
                        try {
                            const args = [branchInfo.tracking];

                            if (this.plugin.settings.mergeStrategy !== "none") {
                                args.push(
                                    `--strategy-option=${this.plugin.settings.mergeStrategy}`
                                );
                            }

                            switch (this.plugin.settings.syncMethod) {
                                case "merge":
                                    await this.git.merge(args);
                                    break;
                                case "rebase": {
                                    if (
                                        this.plugin.settings.rebaseAutoStash ===
                                        "enabled"
                                    ) {
                                        args.push("--autostash");
                                    } else if (
                                        this.plugin.settings.rebaseAutoStash ===
                                        "disabled"
                                    ) {
                                        args.push("--no-autostash");
                                    }
                                    await this.git.rebase(args);
                                    break;
                                }
                            }
                        } catch (error) {
                            if (
                                error instanceof GitError &&
                                error.message.includes(
                                    "refusing to merge unrelated histories"
                                )
                            ) {
                                throw new GitUnrelatedHistoriesError(error);
                            }
                            await this.throwConflictError(error);
                        }
                    } else if (this.plugin.settings.syncMethod === "reset") {
                        await this.git.raw([
                            "update-ref",
                            `refs/heads/${branchInfo.current}`,
                            upstreamCommit,
                        ]);
                        await this.git.reset([]);
                    }
                    const afterMergeCommit = await this.git.revparse([
                        branchInfo.current,
                    ]);

                    if (afterMergeCommit === localCommit) {
                        return { status: "up-to-date" };
                    }

                    this.app.workspace.trigger("obsidian-git:head-change");
                    this.app.workspace.trigger("obsidian-git:refs-changed");

                    const filesChanged = await this.git.diff([
                        `${localCommit}..${afterMergeCommit}`,
                        "--name-only",
                    ]);

                    const changedPaths = filesChanged
                        .split(/\r\n|\r|\n/)
                        .filter((value) => value.length > 0);
                    const vaultFiles = changedPaths.filter((filePath) =>
                        this.isPathInsideVault(filePath)
                    );
                    return {
                        status: "updated",
                        outsideVault: changedPaths.length - vaultFiles.length,
                        files: vaultFiles.map(
                            (e) =>
                                <FileStatusResult>{
                                    path: e,
                                    workingDir: "P",
                                    vaultPath: this.getRelativeVaultPath(e),
                                }
                        ),
                    };
                } else {
                    return { status: "up-to-date" };
                }
            } catch (e) {
                this.convertErrors(e);
            }
        });
    }

    private async throwConflictError(error: unknown): Promise<never> {
        try {
            const status = await this.git.status();
            if (status.conflicted.length > 0) {
                throw new GitConflictError(status.conflicted, error);
            }
        } catch (statusError) {
            if (statusError instanceof GitConflictError) {
                throw statusError;
            }
        }
        throw error;
    }

    /**
     * Updates initialized submodules recursively via `git submodule update --remote --merge`.
     * When neither `submodule.<name>.branch` nor `refs/remotes/<remote>/HEAD` is present,
     * falls back to the submodule's configured tracking branch (or remote HEAD symref)
     * so `submodule update --remote` does not fail with missing `origin/HEAD` (#806).
     */
    private async updateSubmodules(
        repoPath: string,
        pathspec?: string
    ): Promise<void> {
        const repoGit =
            repoPath === this.absoluteRepoPath
                ? this.git
                : this.git.cwd({ path: repoPath, root: false });

        if (!(await this.pathExists(path.join(repoPath, ".gitmodules")))) {
            if (repoPath === this.absoluteRepoPath) {
                const args = ["update", "--remote", "--merge", "--recursive"];
                if (pathspec != undefined) {
                    args.push("--", pathspec);
                }
                await repoGit.subModule(args);
            }
            return;
        }

        const { paths, urls, active, branches } =
            await this.getSubmoduleConfigs(repoGit);
        if (paths.size === 0) {
            if (repoPath === this.absoluteRepoPath) {
                const args = ["update", "--remote", "--merge", "--recursive"];
                if (pathspec != undefined) {
                    args.push("--", pathspec);
                }
                await repoGit.subModule(args);
            }
            return;
        }

        const scopedEntries = [...paths.entries()].filter(([_, subPath]) => {
            if (pathspec == undefined) return true;
            const normalized = subPath.replace(/\\/g, "/").replace(/\/+$/, "");
            return (
                normalized === pathspec || normalized.startsWith(`${pathspec}/`)
            );
        });
        if (scopedEntries.length === 0) {
            return;
        }

        const initializedSubmodules: {
            name: string;
            absSubPath: string;
            fallbackBranch: string | undefined;
        }[] = [];
        for (const [name, subPath] of scopedEntries) {
            const absSubPath = path.join(repoPath, subPath);
            if (
                active.get(name) === "false" ||
                !urls.get(name) ||
                !(await this.pathExists(path.join(absSubPath, ".git")))
            ) {
                continue;
            }
            const fallbackBranch = branches.get(name)
                ? undefined
                : await this.resolveSubmoduleFallbackBranch(absSubPath);
            initializedSubmodules.push({ name, absSubPath, fallbackBranch });
        }

        if (initializedSubmodules.length === 0) {
            return;
        }

        const configArgs: string[] = [];
        for (const { name, fallbackBranch } of initializedSubmodules) {
            if (fallbackBranch) {
                configArgs.push(
                    "-c",
                    `submodule.${name}.branch=${fallbackBranch}`
                );
            }
        }
        const updateArgs = [
            ...configArgs,
            "submodule",
            "update",
            "--remote",
            "--merge",
        ];
        if (pathspec != undefined) {
            updateArgs.push("--", pathspec);
        }
        await repoGit.raw(updateArgs);

        for (const { absSubPath } of initializedSubmodules) {
            await this.updateSubmodules(absSubPath);
        }
    }

    private async pathExists(targetPath: string): Promise<boolean> {
        try {
            await fsPromises.access(targetPath);
            return true;
        } catch (error) {
            if (
                error instanceof Error &&
                "code" in error &&
                (error.code === "ENOENT" || error.code === "ENOTDIR")
            ) {
                return false;
            }
            throw error;
        }
    }

    private async getNullConfigEntries(
        gitClient: simple.SimpleGit,
        scopeArgs: string[],
        pattern: string
    ): Promise<{ key: string; value: string }[]> {
        let output: string;
        try {
            output = await gitClient.raw([
                "config",
                ...scopeArgs,
                "--null",
                "--get-regexp",
                pattern,
            ]);
        } catch {
            return [];
        }
        const entries: { key: string; value: string }[] = [];
        for (const record of output.split("\0")) {
            const newlineIndex = record.indexOf("\n");
            if (newlineIndex === -1) continue;
            entries.push({
                key: record.slice(0, newlineIndex),
                value: record.slice(newlineIndex + 1).trim(),
            });
        }
        return entries;
    }

    private async getSubmoduleConfigs(repoGit: simple.SimpleGit): Promise<{
        paths: Map<string, string>;
        urls: Map<string, string>;
        active: Map<string, string>;
        branches: Map<string, string>;
    }> {
        const [gitmodulesEntries, localEntries] = await Promise.all([
            this.getNullConfigEntries(
                repoGit,
                ["--file", ".gitmodules"],
                "^submodule\\..*\\.(path|branch)$"
            ),
            this.getNullConfigEntries(
                repoGit,
                ["--local"],
                "^submodule\\..*\\.(url|active|branch)$"
            ),
        ]);
        const paths = new Map<string, string>();
        const urls = new Map<string, string>();
        const active = new Map<string, string>();
        const branches = new Map<string, string>();

        const extractName = (
            key: string,
            suffix: string
        ): string | undefined =>
            key.startsWith("submodule.") && key.endsWith(suffix)
                ? key.slice("submodule.".length, -suffix.length) || undefined
                : undefined;

        for (const { key, value } of gitmodulesEntries) {
            if (!value) continue;
            const pathName = extractName(key, ".path");
            if (pathName) paths.set(pathName, value);
            const branchName = extractName(key, ".branch");
            if (branchName) branches.set(branchName, value);
        }
        for (const { key, value } of localEntries) {
            if (!value) continue;
            const urlName = extractName(key, ".url");
            if (urlName) urls.set(urlName, value);
            const activeName = extractName(key, ".active");
            if (activeName) active.set(activeName, value);
            const branchName = extractName(key, ".branch");
            if (branchName) branches.set(branchName, value);
        }
        return { paths, urls, active, branches };
    }

    private async resolveSubmoduleFallbackBranch(
        absSubPath: string
    ): Promise<string | undefined> {
        const subGit = this.git.cwd({ path: absSubPath, root: false });
        const [rawBranch, branchConfigs] = await Promise.all([
            subGit.raw(["symbolic-ref", "--quiet", "--short", "HEAD"]),
            this.getNullConfigEntries(
                subGit,
                ["--local"],
                "^branch\\..*\\.(remote|merge)$"
            ),
        ]);
        const currentBranch = rawBranch.trim();

        let remote = "origin";
        let mergeRef: string | undefined;
        if (currentBranch) {
            const remoteKey = `branch.${currentBranch}.remote`;
            const mergeKey = `branch.${currentBranch}.merge`;
            for (const { key, value } of branchConfigs) {
                if (key === remoteKey && value && value !== ".") {
                    remote = value;
                } else if (key === mergeKey && value) {
                    mergeRef = value;
                }
            }
        }

        const remoteHeadRef = `refs/remotes/${remote}/HEAD`;
        const existingRemoteHead = (
            await subGit.raw([
                "for-each-ref",
                "--format=%(refname)",
                remoteHeadRef,
            ])
        ).trim();
        if (existingRemoteHead === remoteHeadRef) {
            return undefined;
        }

        if (mergeRef?.startsWith("refs/heads/")) {
            const upstreamBranch = mergeRef.slice("refs/heads/".length);
            if (upstreamBranch) {
                return upstreamBranch;
            }
        }

        const lsRemote = await subGit.raw([
            "ls-remote",
            "--symref",
            remote,
            "HEAD",
        ]);
        const symrefMatch = lsRemote.match(/^ref: refs\/heads\/(.+)\tHEAD$/m);
        const oidMatch = lsRemote.match(/^[0-9a-f]{40,64}\tHEAD$/m);
        if (symrefMatch?.[1] && oidMatch) {
            return symrefMatch[1];
        }
        return undefined;
    }

    async push(): Promise<PushResult> {
        return this.withGitOperation(GitOperation.push, async () => {
            try {
                if (this.plugin.settings.updateSubmodules) {
                    if (this.getVaultPathspec() == undefined) {
                        await this.git.subModule([
                            "foreach",
                            "--recursive",
                            `tracking=$(git for-each-ref --format='%(upstream:short)' "$(git symbolic-ref -q HEAD)"); echo $tracking; if [ ! -z "$(git diff --shortstat $tracking)" ]; then git push; fi`,
                        ]);
                    } else {
                        const submodulePaths = await this.getSubmodulePaths();
                        for (const submodulePath of submodulePaths) {
                            const submoduleGit = this.git.cwd({
                                path: submodulePath,
                                root: false,
                            });
                            const submoduleStatus = await submoduleGit.status();
                            if (
                                submoduleStatus.tracking &&
                                submoduleStatus.ahead > 0
                            ) {
                                await submoduleGit.push();
                            }
                        }
                    }
                }
                const currentBranch = await this.getCurrentBranch();

                if (!currentBranch) {
                    return { status: "blocked", reason: "no-branch" };
                }

                const pushTarget = await this.getPushTarget(currentBranch);

                if (!pushTarget && this.plugin.settings.updateSubmodules) {
                    this.plugin.log(
                        "No push target found. Ignoring push of main repo and updating submodules only."
                    );
                    return { status: "skipped", reason: "no-upstream" };
                }
                let remoteChangedFiles: number | null = null;
                if (pushTarget?.exists) {
                    remoteChangedFiles = (
                        await this.git.diffSummary([
                            currentBranch,
                            pushTarget.ref,
                            "--",
                        ])
                    ).changed;
                }

                await this.git.push();
                this.app.workspace.trigger("obsidian-git:refs-changed");

                return remoteChangedFiles === 0
                    ? { status: "up-to-date" }
                    : { status: "pushed", files: remoteChangedFiles };
            } catch (e) {
                this.convertErrors(e);
            }
        });
    }

    /**
     * Returns the remote-tracking ref that represents where an argument-less
     * `git push` sends the current branch. Unlike the upstream ref, this takes
     * push.default, branch.<name>.pushRemote and remote.pushDefault into
     * account. The ref can be configured even when the remote branch has not
     * been created yet.
     */
    private async getPushTarget(
        currentBranch: string
    ): Promise<{ ref: string; exists: boolean } | undefined> {
        const ref = (
            await this.git.raw([
                "for-each-ref",
                "--format=%(push)",
                `refs/heads/${currentBranch}`,
            ])
        ).trim();
        if (!ref) {
            return undefined;
        }

        const existingRef = (
            await this.git.raw(["for-each-ref", "--format=%(refname)", ref])
        ).trim();
        return { ref, exists: existingRef === ref };
    }

    /**
     * Squashes all local commits that have not been pushed yet into a single
     * commit. Only unpushed history is rewritten (HEAD is soft-reset onto the
     * push target), so this never requires a force-push and is safe across
     * multiple devices. The squash commit reuses the message of the most recent
     * unpushed commit, so a custom, modal or script-derived commit message is
     * preserved instead of being overwritten by the auto-commit template.
     * No-op if there is no push target, the push target does not exist yet,
     * there are fewer than two unpushed commits, a merge commit is present in
     * the unpushed range, or there are staged but uncommitted changes.
     */
    async squashAllUnpushedCommits(): Promise<void> {
        const status = await this.git.status();
        if (!status.current) {
            return;
        }
        // There is no safe remote base to reset onto before the push target has
        // been created, or when Git cannot determine an argument-less push
        // destination. Let the normal push publish the existing history.
        const pushTarget = await this.getPushTarget(status.current);
        if (!pushTarget?.exists) {
            return;
        }
        // A soft reset keeps the index, so any staged but uncommitted changes
        // would be folded into the squash commit, silently committing work the
        // user did not intend to. Abort the squash and let the push proceed
        // with the existing history untouched.
        const staged = (
            await this.git.raw(["diff", "--cached", "--name-only"])
        ).trim();
        if (staged.length > 0) {
            return;
        }
        const range = `${pushTarget.ref}..HEAD`;
        const unpushed = await this.countCommits(range);
        if (unpushed < 2) {
            return;
        }
        // Flattening a merge commit would lose its structure, so skip those.
        if ((await this.countCommits(range, 1, ["--merges"])) > 0) {
            return;
        }
        // Capture the current tip before rewriting so the squash commit can
        // reuse its message (commit -C) rather than the auto-commit template.
        const oldHead = (await this.git.raw(["rev-parse", "HEAD"])).trim();
        await this.withGitOperation(GitOperation.commit, async () => {
            // Soft reset keeps the index and working tree, so all unpushed
            // changes stay staged and are re-committed as a single commit.
            await this.git.reset(["--soft", pushTarget.ref]);
            await this.git.raw(["commit", "-C", oldHead]);
            this.app.workspace.trigger("obsidian-git:head-change");
            this.app.workspace.trigger("obsidian-git:refs-changed");
        });
    }

    async getUnpushedCommits(): Promise<number> {
        const currentBranch = await this.getCurrentBranch();

        if (currentBranch == null) {
            return 0;
        }

        const pushTarget = await this.getPushTarget(currentBranch);
        if (!pushTarget) {
            return 0;
        }
        if (!pushTarget.exists) {
            this.plugin.log(
                `Push target ${pushTarget.ref} does not exist on the remote yet.`
            );
            return 0;
        }

        const remoteChangedFiles = (
            await this.git.diffSummary([currentBranch, pushTarget.ref, "--"])
        ).changed;

        return remoteChangedFiles;
    }

    async canPush(): Promise<boolean> {
        // allow pushing in submodules even if the root has no changes.
        if (this.plugin.settings.updateSubmodules === true) {
            return true;
        }
        const currentBranch = await this.getCurrentBranch();
        if (!currentBranch) {
            this.plugin.log("During canPush check, no current branch found.");
            return false;
        }

        const pushTarget = await this.getPushTarget(currentBranch);
        if (!pushTarget) {
            return false;
        }
        if (!pushTarget.exists) {
            return true;
        }

        const [currentCommit, pushedCommit] = await Promise.all([
            this.git.revparse([currentBranch]),
            this.git.revparse([pushTarget.ref]),
        ]);

        return currentCommit !== pushedCommit;
    }

    private async canSkipRebase(
        localCommit: string,
        upstreamCommit: string
    ): Promise<boolean> {
        if (this.plugin.settings.syncMethod !== "rebase") {
            return false;
        }
        if (
            (await this.isRebaseInProgress()) ||
            (await this.isMergeInProgress()) ||
            (await this.gitPathExists("CHERRY_PICK_HEAD")) ||
            (await this.gitPathExists("REVERT_HEAD")) ||
            (await this.hasUnmergedIndex())
        ) {
            return false;
        }
        if (
            (await this.countCommits(
                `${localCommit}..${upstreamCommit}`,
                1
            )) !== 0
        ) {
            return false;
        }
        // Without --rebase-merges, rebase flattens local merge commits.
        return (
            (await this.countCommits(`${upstreamCommit}..${localCommit}`, 1, [
                "--merges",
            ])) === 0
        );
    }

    /**
     * Checks whether the Git index has any unmerged entries (e.g. unresolved
     * merge or rebase conflicts) via `git ls-files -u -z`.
     */
    private async hasUnmergedIndex(): Promise<boolean> {
        return (await this.git.raw(["ls-files", "-u", "-z"])).length > 0;
    }

    /**
     * Counts commits in `range` via `git rev-list --count`, validating parsed output.
     * Avoids `git merge-base --is-ancestor`, whose exit 1 has empty stderr and is
     * indistinguishable from exit 0 in simple-git `raw()`.
     */
    private async countCommits(
        range: string,
        maxCount?: number,
        extraArgs: string[] = []
    ): Promise<number> {
        const args = ["rev-list", "--count", ...extraArgs];
        if (maxCount !== undefined) {
            args.push(`--max-count=${maxCount}`);
        }
        args.push(range, "--");
        const raw = (await this.git.raw(args)).trim();
        const count = Number.parseInt(raw, 10);
        if (
            !Number.isSafeInteger(count) ||
            count < 0 ||
            String(count) !== raw
        ) {
            throw new Error(`Unexpected git rev-list count output: ${raw}`);
        }
        return count;
    }

    async checkRequirements(): Promise<
        "valid" | "missing-repo" | "missing-git"
    > {
        if (!this.gitClient || !(await this.isGitInstalled())) {
            return "missing-git";
        }
        if (!(await this.git.checkIsRepo())) {
            return "missing-repo";
        }
        return "valid";
    }

    /**
     * Returns the checked out branch, or undefined if HEAD is detached. Unlike
     * `git status`, this doesn't scan the working tree.
     */
    private async getCurrentBranch(): Promise<string | undefined> {
        const branch = await this.git.raw([
            "symbolic-ref",
            "--quiet",
            "--short",
            "HEAD",
        ]);
        return branch.trim() || undefined;
    }

    async branchInfo(): Promise<BranchInfo> {
        const [current, refs] = await Promise.all([
            this.getCurrentBranch(),
            this.git.raw([
                "branch",
                "--list",
                "--no-color",
                "--format=%(refname)%09%(upstream:short)",
            ]),
        ]);

        let tracking: string | undefined;
        const branches: string[] = [];
        for (const line of refs.split("\n")) {
            const [ref, upstream] = line.split("\t");
            if (!ref?.startsWith("refs/heads/")) continue;
            const branch = ref.slice("refs/heads/".length);
            branches.push(branch);
            if (branch === current) {
                tracking = upstream || undefined;
            }
        }

        return { current, tracking, branches };
    }

    async getRemoteUrl(remote: string): Promise<string | undefined> {
        try {
            return (await this.git.remote(["get-url", remote])) || undefined;
        } catch (error) {
            // Verify the error is at least not about git is not found or similar. Checks if the remote exists or not
            if (String(error).contains(remote)) {
                return undefined;
            } else {
                throw error;
            }
        }
    }

    // https://github.com/kometenstaub/obsidian-version-history-diff/issues/3
    async log(
        file: string | undefined,
        relativeToVault = true,
        limit?: number,
        ref?: string
    ): Promise<(LogEntry & { fileName?: string })[]> {
        let path: string | undefined;
        if (file) {
            path = this.getRelativeRepoPath(file, relativeToVault);
        }
        const opts: Record<string, unknown> = {
            file: path,
            maxCount: limit,
            // Ensures that the changed files are listed for merge commits as well and the commit is not repeated for each parent.
            // This only lists the changed files for the first parent.
            "--diff-merges": "first-parent",
            "--name-status": null,
        };
        if (ref) {
            opts[ref] = null;
        }
        const res = await this.git.log(opts);

        return res.all.map<LogEntry>((e) => ({
            ...e,
            author: {
                name: e.author_name,
                email: e.author_email,
            },
            refs: e.refs.split(", ").filter((e) => e.length > 0),
            diff: {
                ...e.diff!,
                files:
                    e.diff?.files.map<DiffFile>((f) => {
                        const from = "from" in f ? f.from : undefined;
                        return {
                            ...f,
                            status: "status" in f ? f.status! : "M",
                            path: f.file,
                            hash: e.hash,
                            vaultPath: this.getRelativeVaultPath(f.file),
                            fromPath: from,
                            fromVaultPath:
                                from != undefined
                                    ? this.getRelativeVaultPath(from)
                                    : undefined,
                            binary: f.binary,
                        };
                    }) ?? [],
            },
            fileName: e.diff?.files.first()?.file,
        }));
    }

    async show(
        commitHash: string,
        file: string,
        relativeToVault = true
    ): Promise<string> {
        const path = this.getRelativeRepoPath(file, relativeToVault);

        // `--textconv` applies a configured diff.*.textconv filter (e.g.
        // git-crypt, git-secret), matching what `git diff` shows.
        return this.git.show(["--textconv", commitHash + ":" + path]);
    }

    private async getLocalBranchUpstream(
        localBranchName: string
    ): Promise<string | undefined> {
        // Returns the configured upstream ref for a local branch (e.g. `origin/main`), using
        // Return undefined when no upstream exists or if git throws an error.
        try {
            const upstream = await this.git.raw([
                "rev-parse",
                "--abbrev-ref",
                `${localBranchName}@{upstream}`,
            ]);
            const trimmed = upstream.trim();
            return trimmed.length > 0 ? trimmed : undefined;
        } catch {
            return undefined;
        }
    }

    private getAvailableLocalBranchName(
        remoteBranchName: string,
        remote: string,
        existingBranchNames: string[]
    ): string {
        // Chooses a local branch name that does not collide with `existingBranchNames`.
        // Prefers `remoteBranchName`, then `<remoteBranchName>-<remote>`, then that base with `-1`, `-2`, …
        //
        // Ex.: for a remote branch `origin/my-branch`
        // - `my-branch` is preferred
        // - `my-branch-origin` is next
        // - `my-branch-origin-1` is next
        // - `my-branch-origin-2` is next
        // - etc.

        const preferred = remoteBranchName;
        if (!existingBranchNames.includes(preferred)) {
            return preferred;
        }
        const base = `${remoteBranchName}-${remote}`;
        let candidate = base;
        let n = 0;
        while (existingBranchNames.includes(candidate)) {
            n += 1;
            candidate = `${base}-${n}`;
        }
        return candidate;
    }

    async checkout(branch: string, remote?: string): Promise<void> {
        return this.withGitOperation(GitOperation.checkout, async () => {
            if (remote) {
                // If we're trying to checkout a remote branch we'll either switch to an existing local branch that
                // already tracks it, or create a new local branch from the remote tip (name may be disambiguated).
                const remoteBranch = `${remote}/${branch}`;
                const branchInfo = await this.branchInfo();
                const localBranchExists = branchInfo.branches.includes(branch);

                // We found a local branch with the "correct" name, but it might track
                // a different remote, so we'll double check before proceeding.
                const existingBranchTracksRemote =
                    localBranchExists &&
                    (await this.getLocalBranchUpstream(branch)) ===
                        remoteBranch;

                if (existingBranchTracksRemote) {
                    // The local branch already exists AND it tracked the correct remote, so we can simply switch to it.
                    await this.git.checkout(branch);
                } else {
                    // The local branch doesn't exist or it tracks a different remote, so we'll need to create a new local branch.
                    // First we need to find a suitable name for the new local branch.
                    const localBranchName = this.getAvailableLocalBranchName(
                        branch,
                        remote,
                        branchInfo.branches
                    );

                    // Finally, we can use `git checkout -b` to create the new local branch and set it to track the remote branch.
                    await this.git.checkout([
                        "-b",
                        localBranchName,
                        remoteBranch,
                    ]);
                }
            } else {
                // Checkout an existing local branch (no remote specified).
                await this.git.checkout(branch);
            }

            if (this.plugin.settings.submoduleRecurseCheckout) {
                const submodulePaths = await this.getSubmodulePaths();
                for (const submodulePath of submodulePaths) {
                    const branchSummary = await this.git
                        .cwd({ path: submodulePath, root: false })
                        .branch();
                    if (Object.keys(branchSummary.branches).includes(branch)) {
                        await this.git
                            .cwd({ path: submodulePath, root: false })
                            .checkout(branch);
                    }
                }
            }
            this.app.workspace.trigger("obsidian-git:refs-changed");
        });
    }

    async createBranch(branch: string): Promise<void> {
        await this.git.checkout(["-b", branch]);
        this.app.workspace.trigger("obsidian-git:refs-changed");
    }

    async deleteBranch(branch: string, force: boolean): Promise<void> {
        await this.git.branch([force ? "-D" : "-d", branch]);
        this.app.workspace.trigger("obsidian-git:refs-changed");
    }

    async branchIsMerged(branch: string): Promise<boolean> {
        const notMergedBranches = await this.git.branch(["--no-merged"]);
        return !notMergedBranches.all.contains(branch);
    }

    async init(): Promise<void> {
        await this.git.init(false);
    }

    async clone(url: string, dir: string, depth?: number): Promise<void> {
        await this.git.clone(
            url,
            path.join(
                (this.app.vault.adapter as FileSystemAdapter).getBasePath(),
                dir
            ),
            depth ? ["--depth", `${depth}`] : []
        );

        // Set required attributes like `absoluteRepoPath` and add the script to the exclude file if needed.
        await this.setGitInstance();
    }

    async setConfig(path: string, value: string | undefined): Promise<void> {
        if (value == undefined) {
            if ((await this.getConfig(path, "local")) !== undefined) {
                await this.git.raw(["config", "--local", "--unset-all", path]);
            }
        } else {
            await this.git.addConfig(path, value, false, "local");
        }
    }

    async getConfig(
        path: string,
        scope: "local" | "global" | "all" = "local"
    ): Promise<string | undefined> {
        const res = await this.git.getConfig(
            path.toLowerCase(),
            scope == "all" ? undefined : scope
        );
        return res.value ?? undefined;
    }

    async fetch(remote?: string): Promise<void> {
        return this.withGitOperation(GitOperation.fetch, async () => {
            await this.git.fetch(remote != undefined ? [remote] : []);
            this.app.workspace.trigger("obsidian-git:refs-changed");
        });
    }

    async setRemote(name: string, url: string): Promise<void> {
        if ((await this.getRemotes()).includes(name))
            await this.git.remote(["set-url", name, url]);
        else {
            await this.git.remote(["add", name, url]);
        }
    }

    async getRemoteBranches(remote: string): Promise<string[]> {
        const res = await this.git.branch(["-r", "--list", `${remote}*`]);

        const list = [];
        for (const item in res.branches) {
            list.push(res.branches[item]!.name);
        }
        return list;
    }

    async getRemotes() {
        const res = await this.git.remote([]);
        if (res) {
            return res.trim().split("\n");
        } else {
            return [];
        }
    }

    async removeRemote(remoteName: string) {
        await this.git.removeRemote(remoteName);
        this.app.workspace.trigger("obsidian-git:refs-changed");
    }

    /**
     * @param remoteBranch - The remote branch to set as upstream, in the format "remote/branch"
     */
    async updateUpstreamBranch(remoteBranch: string) {
        try {
            // git 1.8+
            await this.git.branch(["--set-upstream-to", remoteBranch]);
        } catch {
            try {
                // git 1.7 - 1.8
                await this.git.branch(["--set-upstream", remoteBranch]);
            } catch {
                // fallback for when setting upstream branch to a branch that does not exist on the remote yet. Setting it with push instead.
                const [remote, remoteBranchName] =
                    splitRemoteBranch(remoteBranch);
                const branchInfo = await this.branchInfo();
                await this.git.push([
                    "--set-upstream",
                    remote,
                    `${branchInfo.current}:${remoteBranchName}`,
                ]);
                this.app.workspace.trigger("obsidian-git:refs-changed");
            }
        }
    }

    updateGitPath(_: string): Promise<void> {
        return this.setGitInstance();
    }

    updateBasePath(_: string): Promise<void> {
        return this.setGitInstance(true);
    }

    async getDiffString(
        filePath: string,
        stagedChanges = false,
        hash?: string
    ): Promise<string> {
        if (stagedChanges)
            return await this.git.diff(["--cached", "--", filePath]);
        if (hash) return await this.git.show([`${hash}`, "--", filePath]);
        else return await this.git.diff(["--", filePath]);
    }

    async diff(
        file: string,
        commit1: string,
        commit2: string
    ): Promise<string> {
        return await this.git.diff([`${commit1}..${commit2}`, "--", file]);
    }

    async rawCommand(command: string): Promise<string> {
        const parts = command.split(" "); // Very simple parsing, may need string-argv
        const firstPart = parts[0];
        if (firstPart === undefined) return "";
        const res = await this.git.raw(firstPart, ...parts.slice(1));
        this.app.workspace.trigger("obsidian-git:refs-changed");
        return res;
    }

    async getSubmoduleOfFile(
        repositoryRelativeFile: string
    ): Promise<{ submodule: string; relativeFilepath: string } | undefined> {
        // Documentation: https://git-scm.com/docs/git-rev-parse

        if (
            !(await this.plugin.fileSystem.exists(
                this.getRelativeVaultPath(path.dirname(repositoryRelativeFile))
            ))
        ) {
            return undefined;
        }

        // Resolve Git's relative root against our repository path, as in
        // setGitInstance, so symlinks and WSL paths keep the same spelling.
        const relativeRoot = await this.git.raw(
            [
                "-C",
                path.dirname(repositoryRelativeFile),
                "rev-parse",
                "--show-cdup",
            ],
            (err) => err && console.warn("get-submodule-of-file", err?.message)
        );

        // git -C <dir-of-file> rev-parse --show-superproject-working-tree
        // returns the parent git repository, if the file is in a submodule - otherwise empty.
        const superProject = await this.git.raw(
            [
                "-C",
                path.dirname(repositoryRelativeFile),
                "rev-parse",
                "--show-superproject-working-tree",
            ],
            (err) => err && console.warn("get-submodule-of-file", err?.message)
        );

        if (superProject.trim() === "") {
            return undefined; // not in submodule
        }

        const submoduleRoot = path.resolve(
            this.absoluteRepoPath,
            path.dirname(repositoryRelativeFile),
            relativeRoot.trim()
        );
        const absolutePath = path.join(
            this.absoluteRepoPath,
            repositoryRelativeFile
        );
        const newRelativePath = path.relative(submoduleRoot, absolutePath);

        return { submodule: submoduleRoot, relativeFilepath: newRelativePath };
    }

    async getLastCommitTime(): Promise<Date | undefined> {
        try {
            const res = await this.git.log({ n: 1 });
            if (res != null && res.latest != null) {
                return new Date(res.latest.date);
            }
        } catch (error) {
            if (error instanceof GitError) {
                if (error.message.contains("does not have any commits yet")) {
                    return undefined;
                }
            } else {
                throw error;
            }
        }
        return undefined;
    }

    private async isGitInstalled(): Promise<boolean> {
        // https://github.com/steveukx/git-js/issues/402
        const gitPath = this.plugin.localStorage.getGitPath();
        const command = await spawnAsync(gitPath || "git", ["--version"], {
            env: this.gitEnvironment,
        });

        if (command.error || command.code !== 0) {
            if (Platform.isWin && !gitPath) {
                this.plugin.log(
                    `Git not found in PATH. Checking standard installation path(${DEFAULT_WIN_GIT_PATH}) of Git for Windows.`
                );
                const command = await spawnAsync(
                    DEFAULT_WIN_GIT_PATH,
                    ["--version"],
                    { env: this.gitEnvironment }
                );
                if (command.error || command.code !== 0) {
                    console.error(
                        command.error ??
                            new Error(
                                `Git version check exited with code ${command.code}`
                            )
                    );
                    return false;
                } else {
                    this.useDefaultWindowsGitPath = true;
                }
            } else {
                console.error(
                    command.error ??
                        new Error(
                            `Git version check exited with code ${command.code}`
                        )
                );
                return false;
            }
        } else {
            this.useDefaultWindowsGitPath = false;
        }
        return true;
    }

    private convertErrors(error: unknown): never {
        if (error instanceof GitError) {
            const message = String(error.message);
            const networkFailure =
                message.includes("Could not resolve host") ||
                message.includes("Unable to resolve host") ||
                message.includes("Unable to open connection") ||
                message.match(
                    /ssh: connect to host .*? port .*?: Operation timed out/
                ) != null ||
                message.match(
                    /ssh: connect to host .*? port .*?: Network is unreachable/
                ) != null ||
                message.match(
                    /ssh: connect to host .*? port .*?: Undefined error: 0/
                ) != null;
            if (networkFailure) {
                throw new NoNetworkError(message);
            }
        }
        throw error;
    }

    async isFileTrackedByLFS(filePath: string): Promise<boolean> {
        try {
            // Checks if Gits filter attribute is set to lfs for the file, which means it is (or will be) tracked by LFS.
            const result = await this.git.raw([
                "check-attr",
                "filter",
                filePath,
            ]);
            return result.includes("filter: lfs");
        } catch (error) {
            const errorMessage =
                error instanceof Error ? error.message : String(error);
            // eslint-disable-next-line preserve-caught-error -- Error.cause is unavailable with the project's ES2021 target.
            throw new Error(`Error checking LFS status: ${errorMessage}`);
        }
    }
}

export const zeroCommit: BlameCommit = {
    hash: "000000",
    isZeroCommit: true,
    summary: "",
};

// Parse git blame porcelain format: https://git-scm.com/docs/git-blame#_the_porcelain_format
function parseBlame(blameOutputUnnormalized: string): Blame {
    const blameOutput = blameOutputUnnormalized.replaceAll("\r\n", "\n");

    const blameLines = blameOutput.split("\n");

    const result: Blame = {
        commits: new Map(),
        hashPerLine: [undefined!], // one-based indices
        originalFileLineNrPerLine: [undefined!],
        finalFileLineNrPerLine: [undefined!],
        groupSizePerStartingLine: new Map(),
    };

    let line = 1;
    for (let bi = 0; bi < blameLines.length;) {
        const blameLine = blameLines[bi];
        if (startsWithNonWhitespace(blameLine)) {
            const lineInfo = blameLine.split(" ");

            const commitHash = parseLineInfoInto(lineInfo, line, result);
            bi++;

            // parse header values until a tab is encountered
            for (; startsWithNonWhitespace(blameLines[bi]); bi++) {
                const spaceSeparatedHeaderValues = blameLines[bi]!.split(" ");
                parseHeaderInto(spaceSeparatedHeaderValues, result, line);
            }
            finalizeBlameCommitInfo(result.commits.get(commitHash)!);

            // skip tab prefixed line
            line += 1;
        } else if (blameLine === "" && bi === blameLines.length - 1) {
            // EOF
        } else {
            throw Error(
                `Expected non-whitespace line or EOF, but found: ${blameLine}`
            );
        }
        bi++;
    }
    return result;
}

function parseLineInfoInto(lineInfo: string[], line: number, result: Blame) {
    const hash = lineInfo[0];
    const originalLine = lineInfo[1];
    const finalLine = lineInfo[2];
    if (
        hash === undefined ||
        originalLine === undefined ||
        finalLine === undefined
    ) {
        throw Error(`Invalid git-blame line info: ${lineInfo.join(" ")}`);
    }
    result.hashPerLine.push(hash);
    result.originalFileLineNrPerLine.push(parseInt(originalLine));
    result.finalFileLineNrPerLine.push(parseInt(finalLine));
    if (lineInfo.length >= 4)
        result.groupSizePerStartingLine.set(line, parseInt(lineInfo[3]!));

    if (parseInt(finalLine) !== line) {
        throw Error(
            `git-blame output is out of order: ${line} vs ${finalLine}`
        );
    }

    return hash;
}

function parseHeaderInto(header: string[], out: Blame, line: number) {
    const key = header[0];
    const value = header.slice(1).join(" ");
    const commitHash = out.hashPerLine[line];
    if (commitHash === undefined) {
        throw Error(`No commit hash found for git-blame line ${line}`);
    }
    const commit =
        out.commits.get(commitHash) ||
        <BlameCommit>{
            hash: commitHash,
            author: {},
            committer: {},
            previous: {},
        };

    switch (key) {
        case "summary":
            commit.summary = value;
            break;

        case "author":
            commit.author!.name = value;
            break;
        case "author-mail":
            commit.author!.email = removeEmailBrackets(value);
            break;
        case "author-time":
            commit.author!.epochSeconds = parseInt(value);
            break;
        case "author-tz":
            commit.author!.tz = value;
            break;

        case "committer":
            commit.committer!.name = value;
            break;
        case "committer-mail":
            commit.committer!.email = removeEmailBrackets(value);
            break;
        case "committer-time":
            commit.committer!.epochSeconds = parseInt(value);
            break;
        case "committer-tz":
            commit.committer!.tz = value;
            break;

        case "previous":
            commit.previous!.commitHash = value;
            break;
        case "filename":
            commit.previous!.filename = value;
            break;
        case undefined:
            break;
    }
    out.commits.set(commitHash, commit);
}

function finalizeBlameCommitInfo(commit: BlameCommit) {
    if (commit.summary === undefined) {
        throw Error(`Summary not provided for commit: ${commit.hash}`);
    }

    if (isUndefinedOrEmptyObject(commit.author)) {
        commit.author = undefined;
    }
    if (isUndefinedOrEmptyObject(commit.committer)) {
        commit.committer = undefined;
    }
    if (isUndefinedOrEmptyObject(commit.previous)) {
        commit.previous = undefined;
    }

    commit.isZeroCommit = Boolean(commit.hash.match(/^0*$/));
}

function isUndefinedOrEmptyObject(obj: object | undefined | null): boolean {
    return !obj || Object.keys(obj).length === 0;
}

function startsWithNonWhitespace(str: string | undefined): str is string {
    if (str === undefined) return false;
    return str.length > 0 && str[0]!.trim() === str[0];
}

function removeEmailBrackets(gitEmail: string) {
    const prefixCleaned = gitEmail.startsWith("<")
        ? gitEmail.substring(1)
        : gitEmail;
    return prefixCleaned.endsWith(">")
        ? prefixCleaned.substring(0, prefixCleaned.length - 1)
        : prefixCleaned;
}
