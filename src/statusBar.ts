import { setIcon, moment } from "obsidian";
import type ObsidianGit from "./main";
import { GitOperation, type GitProgress } from "./types";

interface StatusBarMessage {
    message: string;
    timeout: number;
}

export class StatusBar {
    private messages: StatusBarMessage[] = [];
    private currentMessage: StatusBarMessage | null = null;
    private lastCommitTimestamp?: Date;
    private unPushedCommits?: number;
    private progress?: GitProgress;
    public lastMessageTimestamp: number | null = null;
    private base = "obsidian-git-statusbar-";
    private iconEl!: HTMLElement;
    private conflictEl!: HTMLElement;
    private pausedEl!: HTMLElement;
    private textEl!: HTMLElement;

    constructor(
        private statusBarEl: HTMLElement,
        private readonly plugin: ObsidianGit
    ) {
        this.statusBarEl.setAttribute("data-tooltip-position", "top");

        plugin.registerEvent(
            plugin.app.workspace.on("obsidian-git:refreshed", () => {
                this.refreshCommitTimestamp().catch(console.error);
            })
        );
    }

    public displayMessage(message: string, timeout: number) {
        this.messages.push({
            message: `Git: ${message.slice(0, 100)}`,
            timeout: timeout,
        });
        this.display();
    }

    public displayProgress(progress: GitProgress) {
        this.progress = progress;
        this.display();
    }

    public clearProgress(display = true) {
        this.progress = undefined;
        if (display) this.display();
    }

    public display() {
        if (this.progress) {
            this.displayState();
        } else if (this.messages.length > 0 && !this.currentMessage) {
            this.currentMessage = this.messages.shift() as StatusBarMessage;
            this.statusBarEl.addClass(this.base + "message");
            this.statusBarEl.ariaLabel = "";
            this.statusBarEl.setText(this.currentMessage.message);
            this.lastMessageTimestamp = Date.now();
        } else if (this.currentMessage) {
            const messageAge =
                Date.now() - (this.lastMessageTimestamp as number);
            if (messageAge >= this.currentMessage.timeout) {
                this.currentMessage = null;
                this.lastMessageTimestamp = null;
            }
        } else {
            this.displayState();
        }
    }

    private displayState() {
        //Messages have to be removed before the state is set
        if (!this.statusBarEl.contains(this.iconEl)) {
            this.statusBarEl.empty();

            this.conflictEl = this.statusBarEl.createDiv({
                cls: this.base + "conflict-indicator",
            });
            this.conflictEl.setAttribute("data-tooltip-position", "top");
            this.conflictEl.setAttribute("role", "button");
            this.conflictEl.onclick = () => this.openConflictHelp();
            this.conflictEl.onkeydown = (event) => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    this.openConflictHelp();
                }
            };

            this.pausedEl = this.statusBarEl.createDiv({
                cls: this.base + "paused-indicator",
            });
            this.pausedEl.setAttribute("data-tooltip-position", "top");

            this.iconEl = this.statusBarEl.createDiv({
                cls: this.base + "icon",
            });

            this.textEl = this.statusBarEl.createDiv({
                cls: this.base + "text",
            });
        }

        const { mergeInProgress, rebaseInProgress } = this.plugin.state;
        if (mergeInProgress || rebaseInProgress) {
            this.showIcon(
                this.conflictEl,
                rebaseInProgress ? "git-branch" : "git-merge"
            );
            this.conflictEl.ariaLabel = rebaseInProgress
                ? "Rebase in progress. Select for help continuing or aborting in a terminal."
                : "Merge in progress. Select for help resolving and finishing the merge.";
            this.conflictEl.tabIndex = 0;
            this.conflictEl.addClass(this.base + "conflict");
        } else {
            this.conflictEl.empty();
            this.conflictEl.tabIndex = -1;
            this.conflictEl.removeClass(this.base + "conflict");
        }

        if (this.plugin.localStorage.getPausedAutomatics()) {
            this.showIcon(this.pausedEl, "pause-circle");
            this.pausedEl.ariaLabel =
                "Automatic routines are currently paused.";
            this.pausedEl.addClass(this.base + "paused");
        } else {
            this.pausedEl.empty();
            this.pausedEl.removeClass(this.base + "paused");
        }

        if (this.progress) {
            this.statusBarEl.ariaLabel = this.getProgressTooltip(
                "Git operation in progress..."
            );
            this.showIcon(this.iconEl, this.getProgressIcon());
            this.displayProgressText();
            this.statusBarEl.addClass(this.base + "progress");
            this.addConflictHelpToTooltip();
            return;
        }

        switch (this.plugin.state.operation) {
            case GitOperation.idle:
                this.displayFromNow();
                break;
            case GitOperation.commit:
                this.statusBarEl.ariaLabel = "Committing changes...";
                this.showIcon(this.iconEl, "git-commit");
                this.textEl.empty();
                this.statusBarEl.addClass(this.base + "commit");
                break;
            case GitOperation.push:
                this.statusBarEl.ariaLabel =
                    this.getProgressTooltip("Pushing changes...");
                this.showIcon(this.iconEl, "upload");
                this.displayProgressText();
                this.statusBarEl.addClass(this.base + "push");
                break;
            case GitOperation.pull:
                this.statusBarEl.ariaLabel =
                    this.getProgressTooltip("Pulling changes...");
                this.showIcon(this.iconEl, "download");
                this.displayProgressText();
                this.statusBarEl.addClass(this.base + "pull");
                break;
            case GitOperation.fetch:
                this.statusBarEl.ariaLabel = this.getProgressTooltip(
                    "Fetching from remote..."
                );
                this.showIcon(this.iconEl, "download");
                this.displayProgressText();
                this.statusBarEl.addClass(this.base + "fetch");
                break;
            case GitOperation.checkout:
                this.statusBarEl.ariaLabel = this.getProgressTooltip(
                    "Checking out branch..."
                );
                this.showIcon(this.iconEl, "git-branch");
                this.displayProgressText();
                this.statusBarEl.addClass(this.base + "checkout");
                break;
            default:
                this.statusBarEl.ariaLabel = "Failed on initialization!";
                this.showIcon(this.iconEl, "alert-triangle");
                this.textEl.empty();
                this.statusBarEl.addClass(this.base + "failed-init");
                break;
        }
        this.addConflictHelpToTooltip();
    }

    private openConflictHelp(): void {
        if (this.plugin.state.rebaseInProgress) {
            this.plugin.openRebaseConflictHelp();
        } else {
            this.plugin.openMergeConflictHelp();
        }
    }

    private addConflictHelpToTooltip(): void {
        const { mergeInProgress, rebaseInProgress } = this.plugin.state;
        if (!mergeInProgress && !rebaseInProgress) return;

        const help = rebaseInProgress
            ? "Rebase in progress. Select the branch icon for help continuing or aborting in a terminal."
            : "Merge in progress. Select the merge icon for help resolving and finishing it.";
        const current = this.statusBarEl.ariaLabel;
        this.statusBarEl.ariaLabel = current ? `${help}\n${current}` : help;
    }

    // `display` runs every second. Replacing an unchanged icon or text makes the
    // window repaint, so only touch them when they differ.
    private showIcon(el: HTMLElement, icon: string): void {
        if (el.dataset.icon === icon && el.hasChildNodes()) return;
        setIcon(el, icon);
        el.dataset.icon = icon;
    }

    private showText(text: string): void {
        if (this.textEl.getText() !== text) this.textEl.setText(text);
    }

    private displayProgressText(): void {
        this.showText(this.getCompactProgressText());
    }

    private getProgressTooltip(fallback: string): string {
        if (!this.progress) return fallback;

        const stage = this.progress.stage ? `${this.progress.stage}: ` : "";
        if (this.progress.progress === undefined) {
            return this.progress.stage
                ? `${this.progress.action}: ${this.progress.stage}...`
                : `${this.progress.action}...`;
        }

        const count =
            this.progress.processed !== undefined &&
            this.progress.total !== undefined
                ? ` (${this.progress.processed}/${this.progress.total})`
                : "";
        return `${this.progress.action}: ${stage}${Math.round(this.progress.progress)}%${count}`;
    }

    private getCompactProgressText(): string {
        if (!this.progress) return "";

        if (this.progress.progress === undefined) {
            return `${this.progress.action}...`;
        }

        return `${this.progress.action} ${Math.round(this.progress.progress)}%`;
    }

    private getProgressIcon(): string {
        switch (this.progress?.action) {
            case "Fetching":
            case "Pulling":
                return "download";
            case "Pushing":
                return "upload";
            case "Checking out":
                return "git-branch";
            case undefined:
            default:
                return "git-pull-request";
        }
    }

    private displayFromNow(): void {
        if (!this.plugin.gitReady) {
            this.statusBarEl.ariaLabel = "Git is not ready";
            this.showIcon(this.iconEl, "alert-triangle");
            this.textEl.empty();
            this.statusBarEl.addClass(this.base + "failed-init");
            return;
        }

        const timestamp = this.lastCommitTimestamp;
        const offlineMode = this.plugin.state.offlineMode;
        if (timestamp) {
            const fromNow = moment(timestamp).fromNow();
            this.statusBarEl.ariaLabel = `${
                offlineMode ? "Offline: " : ""
            }Last Commit: ${fromNow}`;

            if ((this.unPushedCommits ?? 0) > 0) {
                this.statusBarEl.ariaLabel += `\n(${this.unPushedCommits} unpushed commits)`;
            }
        } else {
            this.statusBarEl.ariaLabel = offlineMode
                ? "Git is offline"
                : "Git is ready";
        }

        if (offlineMode) {
            this.showIcon(this.iconEl, "globe");
        } else {
            this.showIcon(this.iconEl, "check");
        }
        if (
            this.plugin.settings.changedFilesInStatusBar &&
            this.plugin.cachedStatus
        ) {
            this.showText(this.plugin.cachedStatus.changed.length.toString());
        } else {
            this.textEl.empty();
        }
        this.statusBarEl.addClass(this.base + "idle");
    }

    private async refreshCommitTimestamp() {
        this.lastCommitTimestamp =
            await this.plugin.gitManager.getLastCommitTime();
        this.unPushedCommits = await this.plugin.getUnpushedCommits();
    }

    public remove() {
        this.statusBarEl.remove();
    }
}
