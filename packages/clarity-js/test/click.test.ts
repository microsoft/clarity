import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import type { clarity, helper } from "../src/index";
import type { Event as ClarityEvent, Payload } from "../types/data";

const clickEvent: ClarityEvent.Click = 9;
const contextMenuEvent: ClarityEvent.ContextMenu = 48;
const origin = "https://clarity.test/";
const html = "<!doctype html><html><body><button id='public'>Example</button>"
    + "<button id='masked'>Private fixture text</button></body></html>";

declare global {
    interface Window {
        clickTest: {
            api: typeof clarity;
            helper: typeof helper;
            payloads: Payload[];
            release: () => void;
            released: boolean;
        };
    }
}

async function setup(page: Page): Promise<void> {
    await page.route("**/*", async (route: Route): Promise<void> => {
        if (route.request().url() === origin) {
            await route.fulfill({ contentType: "text/html", body: html });
        } else {
            await route.abort();
        }
    });
    await page.goto(origin);
    const bundle = readFileSync(join(__dirname, "../build/clarity.js"), "utf8");
    await page.addScriptTag({ content: `(function(exports) { ${bundle}\n })(window.exports = {});` });
    await page.evaluate(async () => {
        const sdk = Reflect.get(window, "exports") as { clarity: typeof clarity; helper: typeof helper };
        const state: Window["clickTest"] = window.clickTest = {
            api: sdk.clarity, helper: sdk.helper, payloads: [], release: null, released: false
        };
        state.api.start({
            projectId: "click-test",
            track: false,
            lean: false,
            content: true,
            delay: 60000,
            restart: 0,
            mask: ["#masked"],
            upload: (payload: string): void => { state.payloads.push(JSON.parse(payload)); }
        });
        await state.api.schedule((): Promise<void> => Promise.resolve());
    });
}

async function holdScheduler(page: Page): Promise<void> {
    await page.evaluate(() => {
        const state = window.clickTest;
        state.api.schedule(() => new Promise<void>(resolve => {
            state.release = resolve;
        }).then(() => { state.released = true; }));
        if (!state.release) { throw new Error("Scheduler blocker did not start."); }
    });
}

async function releaseScheduler(page: Page): Promise<void> {
    await page.evaluate(async () => {
        window.clickTest.release();
        // Let the active task and its scheduler continuation settle, even after stop resets the queue.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
    });
    expect(await page.evaluate(() => window.clickTest.released)).toBe(true);
}

async function capture(page: Page, selector: string, type: "click" | "contextmenu" = "click"): Promise<number> {
    return page.locator(selector).evaluate((element: HTMLElement, eventType: string) => {
        const event = new MouseEvent(eventType, { bubbles: true, view: window, detail: 3, clientX: 12, clientY: 24 });
        const timestamp = window.clickTest.api.time(event);
        element.dispatchEvent(event);
        return timestamp;
    }, type);
}

function clicks(payloads: Payload[]): Payload["a"] {
    return payloads.flatMap(payload => payload.a).filter(event => event[1] === clickEvent || event[1] === contextMenuEvent);
}

test.describe("pending click shutdown", () => {
    for (const shutdown of ["stop", "pagehide"] as const) {
        test(`${shutdown} flushes a blocked mixed buffer with original metadata exactly once`, async ({ page }) => {
            await setup(page);
            const target = await page.evaluate(() => window.clickTest.helper.get(document.querySelector("#public")));
            await holdScheduler(page);
            const timestamp = await capture(page, "#public");
            const maskedTimestamp = await capture(page, "#masked", "contextmenu");
            expect(clicks(await page.evaluate(() => window.clickTest.payloads))).toEqual([]);

            await page.evaluate(mode => {
                if (mode === "stop") { window.clickTest.api.stop(); }
                else { window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false })); }
            }, shutdown);
            await releaseScheduler(page);

            const payloads = await page.evaluate(() => window.clickTest.payloads);
            const events = clicks(payloads);
            expect(payloads[payloads.length - 1].e[9]).toBe(1);
            expect(events).toHaveLength(2);
            expect(events.map(event => [event[0], event[1]])).toEqual([
                [timestamp, clickEvent], [maskedTimestamp, contextMenuEvent]
            ]);
            expect(events[0][2]).toBe(target.id);
            expect(events[0].slice(3, 5)).toEqual([12, 24]);
            expect(events[0][10]).toBe("Example");
            expect(events[0][12]).toBe(target.hash.join("."));
            expect(events[0][21]).toBe(3);
            expect(events[1][10]).toMatch(/^\u2022+( \u2022+)*$/);
            expect(JSON.stringify(events)).not.toContain("Private fixture text");
        });
    }

    test("normal queued completion is not duplicated by stop", async ({ page }) => {
        await setup(page);
        await holdScheduler(page);
        const timestamp = await capture(page, "#public");
        await releaseScheduler(page);
        await page.evaluate(async () => {
            await window.clickTest.api.schedule((): Promise<void> => Promise.resolve());
            window.clickTest.api.stop();
        });
        const events = clicks(await page.evaluate(() => window.clickTest.payloads));
        expect(events).toHaveLength(1);
        expect(events[0].slice(0, 2)).toEqual([timestamp, clickEvent]);
    });

    test("SPA restart keeps the pending click on the old page", async ({ page }) => {
        await setup(page);
        await holdScheduler(page);
        const timestamp = await capture(page, "#public");
        await page.evaluate(() => history.pushState({}, "", "/next"));
        const oldPayloads = await page.evaluate(() => window.clickTest.payloads);
        expect(clicks(oldPayloads)).toHaveLength(1);
        expect(clicks(oldPayloads)[0][0]).toBe(timestamp);
        expect(oldPayloads[oldPayloads.length - 1].e[9]).toBe(1);

        await page.waitForFunction(() => window.clickTest.helper.get(document.querySelector("#public")) !== null);
        await releaseScheduler(page);
        await capture(page, "#public", "contextmenu");
        await page.evaluate(async () => {
            await window.clickTest.api.schedule((): Promise<void> => Promise.resolve());
            window.clickTest.api.stop();
        });
        const payloads = await page.evaluate(() => window.clickTest.payloads);
        const oldPage = oldPayloads[oldPayloads.length - 1].e.slice(5, 8);
        const newPayloads = payloads.slice(oldPayloads.length);
        expect(newPayloads.length).toBeGreaterThan(0);
        for (const payload of newPayloads) { expect(payload.e.slice(5, 8)).not.toEqual(oldPage); }
        expect(clicks(newPayloads).map(event => event[1])).toEqual([contextMenuEvent]);
        expect(clicks(payloads)).toHaveLength(2);
    });

    test("detached known targets retain masking and undiscovered targets use the masked fallback", async ({ page }) => {
        await setup(page);
        const target = await page.evaluate(() => window.clickTest.helper.get(document.querySelector("#masked")));
        await holdScheduler(page);
        await capture(page, "#masked");
        const timestamp = await page.evaluate(() => {
            document.querySelector("#masked").remove();
            const element = document.createElement("button");
            element.textContent = "Undiscovered fixture text";
            document.body.appendChild(element);
            const event = new MouseEvent("click", { bubbles: true, view: window });
            const time = window.clickTest.api.time(event);
            element.dispatchEvent(event);
            element.remove();
            window.clickTest.api.stop();
            return time;
        });
        await releaseScheduler(page);
        const events = clicks(await page.evaluate(() => window.clickTest.payloads));
        expect(events).toHaveLength(2);
        expect(events[0][2]).toBe(target.id);
        expect(events[0][12]).toBe(target.hash.join("."));
        expect(events[1].slice(0, 3)).toEqual([timestamp, clickEvent, 0]);
        expect(events[1][12]).toBe("");
        for (const event of events) { expect(event[10]).toMatch(/^\u2022+( \u2022+)*$/); }
    });

    test("shutdown without clicks does not manufacture an event", async ({ page }) => {
        await setup(page);
        await holdScheduler(page);
        await page.evaluate(() => window.clickTest.api.stop());
        await releaseScheduler(page);
        const payloads = await page.evaluate(() => window.clickTest.payloads);
        expect(payloads[payloads.length - 1].e[9]).toBe(1);
        expect(clicks(payloads)).toEqual([]);
    });

    for (const bundle of ["clarity.min.js", "clarity.extended.js", "clarity.insight.js"]) {
        test(`${bundle} limit-triggered shutdown drains each pending click once`, async ({ page }) => {
            const errors: string[] = [];
            page.on("pageerror", error => errors.push(error.message));
            await page.route(origin, route => route.fulfill({ contentType: "text/html", body: html }));
            await page.goto(origin);
            await page.addScriptTag({ path: join(__dirname, "../build", bundle) });
            const payloads = await page.evaluate(async () => {
                const api: unknown = Reflect.get(window, "clarity");
                if (typeof api !== "function") { throw new Error("Clarity browser API was not loaded."); }
                const output: Payload[] = [];
                api("start", {
                    projectId: "click-test", track: false, delay: 60000,
                    upload: (payload: string): void => { output.push(JSON.parse(payload)); }
                });
                await new Promise(resolve => window.setTimeout(resolve, 0));
                api("pause");
                document.querySelector("#public").dispatchEvent(new MouseEvent("click", { bubbles: true, view: window }));
                document.querySelector("#masked").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, view: window }));
                const now = performance.now.bind(performance);
                Object.defineProperty(performance, "now", { value: (): number => now() + 3 * 60 * 60 * 1000 });
                api("resume");
                await Promise.resolve();
                await Promise.resolve();
                return output;
            });
            expect(payloads[payloads.length - 1].e[9]).toBe(1);
            expect(clicks(payloads).map(event => event[1])).toEqual([clickEvent, contextMenuEvent]);
            expect(errors).toEqual([]);
        });

        test(`${bundle} flushes clicks paused through the public API`, async ({ page }) => {
            await page.setContent(html);
            await page.addScriptTag({ path: join(__dirname, "../build", bundle) });
            const payloads = await page.evaluate(() => {
                const api: unknown = Reflect.get(window, "clarity");
                if (typeof api !== "function") { throw new Error("Clarity browser API was not loaded."); }
                const output: Payload[] = [];
                api("start", {
                    projectId: "click-test", track: false, delay: 60000,
                    upload: (payload: string): void => { output.push(JSON.parse(payload)); }
                });
                api("pause");
                document.querySelector("#public").dispatchEvent(new MouseEvent("click", { bubbles: true, view: window }));
                document.querySelector("#masked").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, view: window }));
                api("stop");
                return output;
            });
            expect(clicks(payloads).map(event => event[1])).toEqual([clickEvent, contextMenuEvent]);
        });
    }
});
