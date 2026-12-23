import picomatch from "picomatch";
import { escapeGlobParentheses } from "../../autoCommitGlobs";

interface FilterRule {
    matches: (path: string) => boolean;
    isLfs: boolean;
}

/**
 * Parses the lines of a `.gitattributes` file that set the `filter` attribute.
 * `matches` takes a path relative to the folder of that file.
 */
export function parseFilterRules(content: string): FilterRule[] {
    const rules: FilterRule[] = [];
    for (const line of content.split(/\r?\n/)) {
        const match = /^\s*(?:"((?:\\.|[^"\\])*)"|([^\s"#]\S*))\s+(.+)$/.exec(
            line
        );
        if (!match) continue;
        const pattern = match[1]?.replace(/\\(["\\])/g, "$1") ?? match[2] ?? "";
        // Attribute macros and patterns for folders never select a file.
        if (pattern.startsWith("[attr]") || pattern.endsWith("/")) continue;

        const filter = (match[3] ?? "")
            .trim()
            .split(/\s+/)
            .filter((attribute) => /^[-!]?filter(=|$)/.test(attribute))
            .pop();
        if (filter === undefined) continue;

        // A pattern without a slash matches the file name in any folder.
        const nameOnly = !pattern.includes("/");
        const isMatch = picomatch(
            escapeGlobParentheses(pattern.replace(/^\//, "")),
            {
                dot: true,
                nobrace: true,
                noext: true,
                nonegate: true,
                posix: true,
                // Like `core.ignorecase`, which Git sets on phone storage.
                nocase: true,
            }
        );
        rules.push({
            matches: (path) =>
                isMatch(
                    nameOnly ? path.substring(path.lastIndexOf("/") + 1) : path
                ),
            isLfs: filter === "filter=lfs",
        });
    }
    return rules;
}

/** Decides from the `.gitattributes` files which paths Git LFS manages. */
export class LfsAttributes {
    private readonly rules = new Map<string, Promise<FilterRule[]>>();

    constructor(
        private readonly readFile: (
            repoPath: string
        ) => Promise<string | undefined>
    ) {}

    async isLfs(repoPath: string): Promise<boolean> {
        let isLfs = false;
        // The file closest to the path wins, and within a file the last line.
        let folder = "";
        for (const part of repoPath.split("/")) {
            for (const rule of await this.getRules(folder)) {
                if (rule.matches(repoPath.substring(folder.length))) {
                    isLfs = rule.isLfs;
                }
            }
            folder += part + "/";
        }
        return isLfs;
    }

    /** Drops the parsed files, because a pull or an edit may change them. */
    clear(): void {
        this.rules.clear();
    }

    private getRules(folder: string): Promise<FilterRule[]> {
        let rules = this.rules.get(folder);
        if (rules === undefined) {
            rules = this.loadRules(folder);
            this.rules.set(folder, rules);
        }
        return rules;
    }

    private async loadRules(folder: string): Promise<FilterRule[]> {
        const content = await this.readFile(folder + ".gitattributes");
        if (content === undefined) return [];
        return parseFilterRules(content);
    }
}
