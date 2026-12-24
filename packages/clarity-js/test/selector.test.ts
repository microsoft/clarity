import { expect, test } from "@playwright/test";
import { SelectorInput } from "../types/layout";

// The clarity-js bundle reads window at load time
(globalThis as any).window = globalThis;
const { get, reset } = require("clarity-js").helper.selector;
const Alpha = 0;
const Beta = 1;

function input(id: number, position: number): SelectorInput {
    return { id, tag: "DIV", prefix: ["body~0", "body"], position, attributes: { class: "card" } };
}

test.describe("selector", () => {
    test.beforeEach(() => reset());

    test("defaults to the Beta selector when type is omitted", () => {
        expect(get(input(1, 2))).toBe(get(input(1, 2), Beta));
        expect(get(input(1, 2))).toBe("body>DIV.card:nth-of-type(2)");
    });

    test("assigns stable Alpha ordinals in first-seen order", () => {
        expect(get(input(5, 1), Alpha)).toBe("body>DIV.card~0");
        expect(get(input(3, 2), Alpha)).toBe("body>DIV.card~1");
        expect(get(input(5, 1), Alpha)).toBe("body>DIV.card~0");
        expect(get(input(9, 3), Alpha)).toBe("body>DIV.card~2");
        expect(get(input(3, 2), Alpha)).toBe("body>DIV.card~1");
    });
});
