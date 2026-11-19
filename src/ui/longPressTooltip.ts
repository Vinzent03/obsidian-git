import type { Component } from "obsidian";
import { displayTooltip } from "obsidian";

/** Press duration after which a tooltip is shown instead of a click. */
export const LONG_PRESS_MS = 500;
/** Pointer movement that cancels a long press, e.g. when scrolling. */
export const MOVE_TOLERANCE_PX = 10;
/** Icon buttons whose label is shown on a long press. */
const TOOLTIP_TARGET = ".clickable-icon[aria-label]";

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

    /** Treats `target` as long-pressed, e.g. on a native long-press gesture. */
    fire(target: T): void {
        this.cancel();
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

/**
 * Shows the label of an icon button as a tooltip when it is pressed for a
 * while. Touch devices have no hover, so the `aria-label` tooltips that
 * desktop shows are otherwise unreachable. Listeners are registered on
 * `component`, so they are removed when it unloads.
 */
export function registerLongPressTooltips(
    component: Component,
    containerEl: HTMLElement
): void {
    const tracker = new LongPressTracker<HTMLElement>((el) => {
        const label = el.getAttribute("aria-label");
        if (label) displayTooltip(el, label);
    });
    const buttonOf = (evt: Event): HTMLElement | null =>
        evt.target instanceof Element
            ? evt.target.closest<HTMLElement>(TOOLTIP_TARGET)
            : null;

    component.registerDomEvent(containerEl, "pointerdown", (evt) => {
        const button = buttonOf(evt);
        if (button) tracker.down(button, evt.clientX, evt.clientY);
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
    // Capture, so the long press doesn't also open a file row's menu or
    // trigger the button's own handlers.
    component.registerDomEvent(
        containerEl,
        "contextmenu",
        (evt) => {
            const button = buttonOf(evt);
            if (!button) return;
            evt.preventDefault();
            evt.stopPropagation();
            tracker.fire(button);
        },
        { capture: true }
    );
    component.registerDomEvent(
        containerEl,
        "click",
        (evt) => {
            const button = buttonOf(evt);
            if (button && tracker.consumeClick(button)) {
                evt.preventDefault();
                evt.stopPropagation();
            }
        },
        { capture: true }
    );
}
