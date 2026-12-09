import type { Editor, TFile } from "obsidian";
import { Notice } from "obsidian";
import type { GitManager } from "./gitManager/gitManager";
import { SimpleGit } from "./gitManager/simpleGit";

export async function openLineInGitHub(
    editor: Editor,
    file: TFile,
    manager: GitManager
) {
    const data = await getData(file, manager);

    if (data.result === "failure") {
        new Notice(data.reason);
        return;
    }

    const { isGitHub, branch, repo, user, filePath } = data;
    if (isGitHub) {
        const from = editor.getCursor("from").line + 1;
        const to = editor.getCursor("to").line + 1;
        if (from === to) {
            window.open(
                `https://github.com/${user}/${repo}/blob/${branch}/${filePath}?plain=1#L${from}`
            );
        } else {
            window.open(
                `https://github.com/${user}/${repo}/blob/${branch}/${filePath}?plain=1#L${from}-L${to}`
            );
        }
    } else {
        new Notice("It seems like you are not using GitHub");
    }
}

export async function openHistoryInGitHub(file: TFile, manager: GitManager) {
    const data = await getData(file, manager);

    if (data.result === "failure") {
        new Notice(data.reason);
        return;
    }

    const { isGitHub, branch, repo, user, filePath } = data;

    if (isGitHub) {
        window.open(
            `https://github.com/${user}/${repo}/commits/${branch}/${filePath}`
        );
    } else {
        new Notice("It seems like you are not using GitHub");
    }
}

/**
 * Parses the https, scp-like (`git@github.com:user/repo`) and `ssh://` forms
 * of a GitHub remote url. Credentials in the url, a port and a trailing slash
 * are accepted.
 */
export function parseGitHubRemote(
    remoteUrl: string
): { user: string; repo: string } | undefined {
    const match = remoteUrl
        .trim()
        .match(
            /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|(?:[^@/:]+@)?github\.com:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/
        );
    const user = match?.[1];
    const repo = match?.[2];
    if (user == null || repo == null) return undefined;
    return { user, repo };
}

async function getData(
    file: TFile,
    manager: GitManager
): Promise<
    | {
          result: "success";
          isGitHub: boolean;
          user: string;
          repo: string;
          branch: string;
          filePath: string;
      }
    | { result: "failure"; reason: string }
> {
    const branchInfo = await manager.branchInfo();
    let remoteBranch = branchInfo.tracking;
    let branch = branchInfo.current;
    let remoteUrl: string | undefined = undefined;
    let filePath = manager.getRelativeRepoPath(file.path);

    if (manager instanceof SimpleGit) {
        const submodule = await manager.getSubmoduleOfFile(
            manager.getRelativeRepoPath(file.path)
        );
        if (submodule) {
            filePath = submodule.relativeFilepath;
            const status = await manager.git
                .cwd({
                    path: submodule.submodule,
                    root: false,
                })
                .status();

            remoteBranch = status.tracking || undefined;
            branch = status.current || undefined;
            if (remoteBranch) {
                const remote = remoteBranch.substring(
                    0,
                    remoteBranch.indexOf("/")
                );

                const config = await manager.git
                    .cwd({
                        path: submodule.submodule,
                        root: false,
                    })
                    .getConfig(`remote.${remote}.url`, "local");

                if (config.value != null) {
                    remoteUrl = config.value;
                } else {
                    return {
                        result: "failure",
                        reason: "Failed to get remote url of submodule",
                    };
                }
            }
        }
    }

    if (remoteBranch == null) {
        return {
            result: "failure",
            reason: "Remote branch is not configured",
        };
    }

    if (branch == null) {
        return {
            result: "failure",
            reason: "Failed to get current branch name",
        };
    }

    if (remoteUrl == null) {
        const remote = remoteBranch.substring(0, remoteBranch.indexOf("/"));
        remoteUrl = await manager.getConfig(`remote.${remote}.url`);
        if (remoteUrl == null) {
            return {
                result: "failure",
                reason: "Failed to get remote url",
            };
        }
    }
    const res = parseGitHubRemote(remoteUrl);
    if (res == null) {
        return {
            result: "failure",
            reason: "Could not parse remote url",
        };
    } else {
        return {
            result: "success",
            isGitHub: true,
            repo: res.repo,
            user: res.user,
            branch: branch,
            filePath: filePath,
        };
    }
}
