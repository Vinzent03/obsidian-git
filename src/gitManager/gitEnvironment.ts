import { delimiter } from "path";

/** Build a private environment for native Git without changing Obsidian's. */
export function buildGitEnvironment({
    inherited,
    additionalPaths,
    variables,
    gitDir,
    workTree,
}: {
    inherited: NodeJS.ProcessEnv;
    additionalPaths: string[];
    variables: string[];
    gitDir?: string;
    workTree: string;
}): NodeJS.ProcessEnv {
    const env = { ...inherited };
    if (additionalPaths.length > 0) {
        env.PATH = [...additionalPaths, ...(env.PATH ? [env.PATH] : [])].join(
            delimiter
        );
    }
    if (gitDir) {
        env.GIT_DIR = gitDir;
        env.GIT_WORK_TREE = workTree;
    }
    // Explicit variables retain precedence over PATH additions and repository settings.
    for (const variable of variables) {
        const separator = variable.indexOf("=");
        if (separator <= 0) continue;

        env[variable.slice(0, separator)] = variable.slice(separator + 1);
    }
    return env;
}
