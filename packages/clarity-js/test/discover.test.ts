import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { join } from "path";
import type { Config } from "../types/core";
import type { Payload } from "../types/data";

interface DiscoveryTest {
    callbacks: IdleRequestCallback[];
    payloads: Payload[];
    segments: number[];
    processed: string[];
    order: string[];
    encoding: boolean;
    run: () => Promise<void>;
    drain: () => Promise<void>;
}

async function setup(page: Page): Promise<string[]> {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const nodes = Array.from({ length: 180 }, (_, i) => `<button id="fixture-${i}">Text ${i}</button>`).join("");
    await page.route("https://clarity.test/**", route => route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><head></head><body><img id="encode-marker" data-clarity-mask>${nodes}`
            + "<div id='host'></div><iframe srcdoc=\"<p id='frame-child'>Frame text</p>\"></iframe></body></html>"
    }));
    await page.goto("https://clarity.test/");
    await page.evaluate(() => {
        let clock = 0;
        // Model elapsed work deterministically, without sleeping or depending on machine speed.
        Object.defineProperty(performance, "now", { value: (): number => clock += 0.25 });
        const state: DiscoveryTest = {
            callbacks: [], payloads: [], segments: [], processed: [], order: [], encoding: false,
            run: async (): Promise<void> => {
                const count = state.processed.length;
                const callback = state.callbacks.shift();
                if (!callback) { throw new Error("No pending idle callback"); }
                callback({ didTimeout: false, timeRemaining: (): number => 50 });
                await new Promise<void>(resolve => setTimeout(resolve, 0));
                state.segments.push(state.processed.length - count);
            },
            drain: async (): Promise<void> => {
                for (let i = 0; state.callbacks.length > 0; i++) {
                    if (i > 1000) { throw new Error("Discovery did not finish"); }
                    await state.run();
                }
            }
        };
        Reflect.set(window, "discoveryTest", state);
        window.requestIdleCallback = (callback: IdleRequestCallback): number => state.callbacks.push(callback);
        const attributes = Object.getOwnPropertyDescriptor(Element.prototype, "attributes");
        Object.defineProperty(Element.prototype, "attributes", {
            get(this: Element): NamedNodeMap {
                if (this.id.startsWith("fixture-")) { state.processed.push(this.id); }
                return attributes.get.call(this);
            }
        });
        const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
        Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
            get(this: HTMLElement): number {
                if (this.id === "encode-marker") { state.encoding = true; }
                return width.get.call(this);
            }
        });
        document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = "<span id='shadow-child'>Shadow text</span>";
    });
    await page.addScriptTag({ path: join(__dirname, "../build/clarity.min.js") });
    await page.evaluate(() => {
        const state = Reflect.get(window, "discoveryTest") as DiscoveryTest;
        const config: Config = {
            projectId: "discovery-test", track: false, lean: false, content: true,
            delay: 10000, restart: 0, unmask: ["body"],
            upload: (payload: string): void => { state.payloads.push(JSON.parse(payload) as Payload); }
        };
        Reflect.get(window, "clarity")("start", config);
    });
    return errors;
}

async function stop(page: Page): Promise<Payload[]> {
    return page.evaluate(() => {
        Reflect.get(window, "clarity")("stop");
        return (Reflect.get(window, "discoveryTest") as DiscoveryTest).payloads;
    });
}

test("discovery yields before traversal and keeps small batches even with a long idle deadline", async ({ page }) => {
    const errors = await setup(page);
    expect(await page.evaluate(() => (Reflect.get(window, "discoveryTest") as DiscoveryTest).processed)).toEqual([]);
    await page.evaluate(async () => {
        const state = Reflect.get(window, "discoveryTest") as DiscoveryTest;
        Reflect.get(window, "clarity")("schedule", async (): Promise<void> => { state.order.push("after-discovery"); });
        await state.run();
    });
    const first = await page.evaluate(() => {
        const state = Reflect.get(window, "discoveryTest") as DiscoveryTest;
        return { processed: state.processed.length, pending: state.callbacks.length, order: state.order };
    });
    expect(first.processed).toBeGreaterThan(0);
    expect(first.processed).toBeLessThan(180);
    expect(first.pending).toBe(1);
    expect(first.order).toEqual([]);
    await page.evaluate(() => {
        document.querySelector("#fixture-0").setAttribute("data-during-discovery", "captured");
    });
    await page.evaluate(async () => { await (Reflect.get(window, "discoveryTest") as DiscoveryTest).drain(); });
    const result = await page.evaluate(() => {
        const state = Reflect.get(window, "discoveryTest") as DiscoveryTest;
        return { processed: state.processed, segments: state.segments, order: state.order };
    });
    expect(new Set(result.processed).size).toBe(180);
    expect(Math.max(...result.segments)).toBeLessThanOrEqual(21);
    expect(result.order).toEqual(["after-discovery"]);

    await page.evaluate(() => {
        document.querySelector("#fixture-0").setAttribute("data-capture", "changed-after-discovery");
        const late = document.createElement("div");
        late.id = "late-mutation";
        document.body.appendChild(late);
    });
    await page.evaluate(async () => { await (Reflect.get(window, "discoveryTest") as DiscoveryTest).drain(); });
    const payloads = await stop(page);
    const events = payloads.flatMap(payload => [...payload.a || [], ...payload.p || []]);
    const discover = events.filter(event => event[1] === 5);
    expect(discover).toHaveLength(1);
    const encoded = JSON.stringify(discover);
    for (let i = 0; i < 180; i++) { expect(encoded).toContain(`"id=fixture-${i}"`); }
    expect(encoded).toContain("id=shadow-child");
    expect(encoded).toContain("id=frame-child");
    expect(JSON.stringify(events)).toContain("data-during-discovery=captured");
    const mutations = JSON.stringify(events.filter(event => event[1] === 6));
    expect(mutations).toContain("data-capture=changed-after-discovery");
    expect(mutations).toContain("id=late-mutation");
    expect(payloads.some(payload => payload.e[9] === 1)).toBe(true);
    expect(errors).toEqual([]);
});

test("rapid page boundaries cancel waiting discovery without releasing the newer task", async ({ page }) => {
    const errors = await setup(page);
    await page.evaluate(async () => {
        const state = Reflect.get(window, "discoveryTest") as DiscoveryTest;
        await state.run();
        history.pushState({}, "", "?page=two");
    });
    await expect.poll(() => page.evaluate(() =>
        (Reflect.get(window, "discoveryTest") as DiscoveryTest).callbacks.length)).toBe(2);
    await page.evaluate(() => { history.pushState({}, "", "?page=three"); });
    await expect.poll(() => page.evaluate(() =>
        (Reflect.get(window, "discoveryTest") as DiscoveryTest).callbacks.length)).toBe(3);

    await page.evaluate(async () => {
        const state = Reflect.get(window, "discoveryTest") as DiscoveryTest;
        Reflect.get(window, "clarity")("schedule", async (): Promise<void> => { state.order.push("current-page"); });
        await state.run();
        await state.run();
    });
    expect(await page.evaluate(() => (Reflect.get(window, "discoveryTest") as DiscoveryTest).order)).toEqual([]);
    await page.evaluate(async () => { await (Reflect.get(window, "discoveryTest") as DiscoveryTest).drain(); });
    expect(await page.evaluate(() => (Reflect.get(window, "discoveryTest") as DiscoveryTest).order)).toEqual(["current-page"]);
    const payloads = await stop(page);
    const discovers = payloads.flatMap(payload => [...payload.a || [], ...payload.p || []]).filter(event => event[1] === 5);
    expect(discovers).toHaveLength(1);
    expect(JSON.stringify(discovers)).toContain("id=fixture-179");
    expect(new Set(payloads.map(payload => JSON.stringify(payload.e.slice(0, 7)))).size).toBeGreaterThanOrEqual(3);
    expect(errors).toEqual([]);
});

test("navigation during encoding cannot queue a partial snapshot into the new page", async ({ page }) => {
    const errors = await setup(page);
    await page.evaluate(async () => {
        const state = Reflect.get(window, "discoveryTest") as DiscoveryTest;
        for (let i = 0; !state.encoding; i++) {
            if (i > 1000) { throw new Error("Encoding did not begin"); }
            await state.run();
        }
        if (state.callbacks.length === 0) { throw new Error("Encoding did not yield"); }
        history.pushState({}, "", "?page=during-encoding");
    });
    await expect.poll(() => page.evaluate(() =>
        (Reflect.get(window, "discoveryTest") as DiscoveryTest).callbacks.length)).toBe(2);
    await page.evaluate(async () => { await (Reflect.get(window, "discoveryTest") as DiscoveryTest).drain(); });
    const payloads = await stop(page);
    const snapshots = payloads.flatMap(payload => [...payload.a || [], ...payload.p || []]).filter(event => event[1] === 5);
    expect(snapshots).toHaveLength(1);
    expect(JSON.stringify(snapshots)).toContain("id=fixture-179");
    expect(errors).toEqual([]);
});

test("stopping while discovery waits cancels it and still sends the final payload", async ({ page }) => {
    const errors = await setup(page);
    const payloads = await stop(page);
    await page.evaluate(async () => { await (Reflect.get(window, "discoveryTest") as DiscoveryTest).drain(); });
    expect(await page.evaluate(() => (Reflect.get(window, "discoveryTest") as DiscoveryTest).processed)).toEqual([]);
    expect(payloads.some(payload => payload.e[9] === 1)).toBe(true);
    expect(errors).toEqual([]);
});

test("ordinary queued work still begins synchronously when idle", async ({ page }) => {
    const errors = await setup(page);
    const order = await page.evaluate(async () => {
        const state = Reflect.get(window, "discoveryTest") as DiscoveryTest;
        await state.drain();
        Reflect.get(window, "clarity")("schedule", async (): Promise<void> => { state.order.push("task"); });
        state.order.push("returned");
        return state.order;
    });
    expect(order).toEqual(["task", "returned"]);
    await stop(page);
    expect(errors).toEqual([]);
});
