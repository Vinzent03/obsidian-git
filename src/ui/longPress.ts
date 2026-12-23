import type { App, Component, WorkspaceLeaf } from "obsidian";
import { displayTooltip } from "obsidian";
import { showFileMenu } from "src/utils";

/** Press duration after which a tooltip is shown instead of a click. */
export const LONG_PRESS_MS = 500;
/** Pointer movement that cancels a long press, e.g. when scrolling. */
export const MOVE_TOLERANCE_PX = 10;
/** Icon buttons whose label is shown on a long press. */
const TOOLTIP_TARGET = ".clickable-icon[aria-label]";
/** File rows whose file menu is shown on a long press. */
const FILE_TARGET = ".nav-file-title[data-path]";
/** Buttons inside a file row take precedence, as `closest` finds them first. */
const LONG_PRESS_TARGET = `${TOOLTIP_TARGET}, ${FILE_TARGET}`;

type SetTimer = (callback: () => void, ms: number) => number;
type ClearTimer = (id: number) => void;

/**
 * Tracks presses and reports when one became a long press. A long-pressed
 * target must not receive the click that follows when the pointer is
 * released. Independent of the DOM so it can be tested in Node.
 */
export class LongPressTracker<T> {
    private timer: number | undefined;
    private press: { target: T; x: number; y: number } | undefined;
    /** Target of the last long press, until its click is consumed. */
    private fired: T | undefined;

    constructor(
        private readonly onLongPress: (target: T) => void,
        private readonly setTimer: SetTimer = (callback, ms) =>
            window.setTimeout(callback, ms),
        private readonly clearTimer: ClearTimer = (id) =>
            window.clearTimeout(id)
    ) {}

    /** Starts tracking a press on `target`. */
    down(target: T, x: number, y: number): void {
        this.cancel();
        this.fired = undefined;
        this.press = { target, x, y };
        this.timer = this.setTimer(() => {
            this.timer = undefined;
            this.press = undefined;
            this.fire(target);
        }, LONG_PRESS_MS);
    }

    /** Cancels the press if the pointer moved too far, e.g. when scrolling. */
    move(x: number, y: number): void {
        if (!this.press) return;
        if (
            Math.hypot(x - this.press.x, y - this.press.y) > MOVE_TOLERANCE_PX
        ) {
            this.cancel();
        }
    }

    /** Ends a press without a long press, keeping a fired one. */
    cancel(): void {
        if (this.timer !== undefined) this.clearTimer(this.timer);
        this.timer = undefined;
        this.press = undefined;
    }

    /**
     * Treats `target` as long-pressed, e.g. on a native long-press gesture.
     * The timer and the native gesture may both fire for one press, so a
     * repeated call for the same target is ignored.
     */
    fire(target: T): void {
        this.cancel();
        if (this.fired === target) return;
        this.fired = target;
        this.onLongPress(target);
    }

    /** Whether a click on `target` follows its long press and must be dropped. */
    consumeClick(target: T): boolean {
        const suppress = this.fired === target;
        this.fired = undefined;
        return suppress;
    }
}

/** Where a long-pressed file row opens its file menu. */
export interface FileMenuContext {
    app: App;
    leaf: WorkspaceLeaf;
    /** Menu source passed to `file-menu` listeners, e.g. `git-source-control`. */
    source: string;
}

/**
 * Handles long presses on touch devices, which have no hover and no right
 * click: an icon button shows its `aria-label` as a tooltip, and a file row
 * opens its file menu, as a right click does on desktop. Listeners are
 * registered on `component`, so they are removed when it unloads.
 */
export function registerLongPress(
    component: Component,
    containerEl: HTMLElement,
    fileMenu: FileMenuContext
): void {
    const tracker = new LongPressTracker<HTMLElement>((el) => {
        if (el.matches(TOOLTIP_TARGET)) {
            const label = el.getAttribute("aria-label");
            if (label) displayTooltip(el, label);
            return;
        }
        const path = el.getAttribute("data-path");
        if (!path) return;
        const rect = el.getBoundingClientRect();
        showFileMenu(
            fileMenu.app,
            { x: rect.left, y: rect.bottom },
            path,
            fileMenu.leaf,
            fileMenu.source
        );
    });
    const targetOf = (evt: Event): HTMLElement | null =>
        evt.target instanceof Element
            ? evt.target.closest<HTMLElement>(LONG_PRESS_TARGET)
            : null;

    component.registerDomEvent(containerEl, "pointerdown", (evt) => {
        const target = targetOf(evt);
        if (target) tracker.down(target, evt.clientX, evt.clientY);
        else tracker.cancel();
    });
    component.registerDomEvent(containerEl, "pointermove", (evt) =>
        tracker.move(evt.clientX, evt.clientY)
    );
    component.registerDomEvent(containerEl, "pointerup", () =>
        tracker.cancel()
    );
    component.registerDomEvent(containerEl, "pointercancel", () =>
        tracker.cancel()
    );
    // Capture, so a long-pressed button doesn't also open its row's menu or
    // trigger its own handlers.
    component.registerDomEvent(
        containerEl,
        "contextmenu",
        (evt) => {
            const target = targetOf(evt);
            if (!target) return;
            evt.preventDefault();
            evt.stopPropagation();
            tracker.fire(target);
        },
        { capture: true }
    );
    component.registerDomEvent(
        containerEl,
        "click",
        (evt) => {
            const target = targetOf(evt);
            if (target && tracker.consumeClick(target)) {
                evt.preventDefault();
                evt.stopPropagation();
            }
        },
        { capture: true }
    );
}
