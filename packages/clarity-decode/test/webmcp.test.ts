import { expect, test } from "@playwright/test";
import { decode } from "clarity-decode";

test("decodes WebMCP actions", () => {
    const result = decode(JSON.stringify({
        e: ["0.8.77", 1, 0, 100, "devtools", "user", "session", 1, 0, 0, 0, "https://test.com/"],
        a: [[70, 54, 1, 1], [80, 54, 2, "custom_tool"], [90, 54, 3]],
    }));

    expect(result.webMcp).toEqual([
        { time: 70, event: 54, data: { action: 1, name: 1 } },
        { time: 80, event: 54, data: { action: 2, name: "custom_tool" } },
        { time: 90, event: 54, data: { action: 3, name: null } },
    ]);
});

test("decodes WebMCP tools module records separately from usage", () => {
    const result = decode(JSON.stringify({
        e: ["0.8.79", 1, 0, 100, "devtools", "user", "session", 1, 0, 0, 0, "https://test.com/"],
        a: [[70, 55, 1, "search_books"], [90, 55, 8, 12, 3, 2, 1, 5, 40]],
    }));

    expect(result.webMcp).toBeUndefined();
    expect(result.webMcpTools).toEqual([
        { time: 70, event: 55, data: { record: 1, values: ["search_books"] } },
        { time: 90, event: 55, data: { record: 8, values: [12, 3, 2, 1, 5, 40] } },
    ]);
});
