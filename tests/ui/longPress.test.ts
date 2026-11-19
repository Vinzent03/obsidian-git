import { afterEach, describe, expect, it, vi } from "vitest";
import {
    LONG_PRESS_MS,
    LongPressTracker,
    MOVE_TOLERANCE_PX,
} from "../../src/ui/longPress";

function createTracker() {
    vi.useFakeTimers();
    const onLongPress = vi.fn();
    const tracker = new LongPressTracker<string>(
        onLongPress,
        (callback, ms) => setTimeout(callback, ms) as unknown as number,
        (id) => clearTimeout(id)
    );
    return { tracker, onLongPress };
}

afterEach(() => {
    vi.useRealTimers();
});

describe("LongPressTracker", () => {
    it("reports a long press and drops the click that follows", () => {
        const { tracker, onLongPress } = createTracker();

        tracker.down("stage", 0, 0);
        vi.advanceTimersByTime(LONG_PRESS_MS);
        tracker.cancel();

        expect(onLongPress).toHaveBeenCalledWith("stage");
        expect(tracker.consumeClick("stage")).toBe(true);
        expect(tracker.consumeClick("stage")).toBe(false);
    });

    it("lets a short press through as a click", () => {
        const { tracker, onLongPress } = createTracker();

        tracker.down("stage", 0, 0);
        vi.advanceTimersByTime(LONG_PRESS_MS - 1);
        tracker.cancel();
        vi.advanceTimersByTime(LONG_PRESS_MS);

        expect(onLongPress).not.toHaveBeenCalled();
        expect(tracker.consumeClick("stage")).toBe(false);
    });

    it("cancels the press when the pointer moves, e.g. to scroll", () => {
        const { tracker, onLongPress } = createTracker();

        tracker.down("stage", 0, 0);
        tracker.move(MOVE_TOLERANCE_PX, 0);
        tracker.move(0, MOVE_TOLERANCE_PX + 1);
        vi.advanceTimersByTime(LONG_PRESS_MS);

        expect(onLongPress).not.toHaveBeenCalled();
    });

    it("drops no click on another target, and a click elsewhere ends the suppression", () => {
        const { tracker } = createTracker();

        tracker.fire("stage");

        expect(tracker.consumeClick("discard")).toBe(false);
        expect(tracker.consumeClick("stage")).toBe(false);
    });

    it("reports a press only once when the timer and the native gesture both fire", () => {
        const { tracker, onLongPress } = createTracker();

        tracker.down("row", 0, 0);
        vi.advanceTimersByTime(LONG_PRESS_MS);
        tracker.fire("row");

        expect(onLongPress).toHaveBeenCalledOnce();
    });

    it("forgets an unconsumed long press on the next press", () => {
        const { tracker } = createTracker();

        tracker.fire("stage");
        tracker.down("stage", 0, 0);
        tracker.cancel();

        expect(tracker.consumeClick("stage")).toBe(false);
    });
});
