import { expect, test } from "@playwright/test";
import { join } from "path";
import type { Config } from "../types/core";
import type { Event, Payload, Token } from "../types/data";

const discover: Event.Discover = 5;
const mutation: Event.Mutation = 6;
const origin = "https://clarity.test/";
const inline = "ContainerexampleinlineContent";
const grid = `${inline}-gridContainer`;
const unmatched = "ContaineranotherinlineContent-gridContainer";
const unmarked = "otherinlineContent";
const arbitrary = "private-attribute";
const text = "Private text";
const image = "https://clarity.test/private-image.png";
const masked = (value: string): string => "\u2022".repeat(value.length);

type CaptureWindow = typeof window & {
    clarity: (command: "start", config: Config) => void;
    payloads: Payload[];
};

test("Strict masking keeps Wix mesh IDs derived from the recorded container ID", async ({ page }) => {
    await page.route("**/*", async route => {
        if (route.request().url() !== origin) {
            await route.abort();
            return;
        }
        await route.fulfill({ contentType: "text/html", body: `<!doctype html>
            <div id="Containerexample">
                <div data-testid="inline-content" data-mesh-id="${inline}">
                    <div class="grid" data-testid="mesh-container-content" data-mesh-id="${grid}" data-example="${arbitrary}">
                        <section>${text}<img src="${image}"></section>
                    </div>
                    <div data-testid="mesh-container-content" data-mesh-id="${unmatched}"></div>
                </div>
            </div>
            <div id="other" data-mesh-id="${arbitrary}"><div data-mesh-id="${unmarked}"></div></div>` });
    });
    await page.goto(origin);
    await page.addScriptTag({ path: join(__dirname, "..", "build", "clarity.min.js") });
    await page.evaluate(() => {
        const capture = window as CaptureWindow;
        capture.payloads = [];
        capture.clarity("start", {
            projectId: "test", track: false, content: false, delay: 50,
            upload: (payload: string): void => { capture.payloads.push(JSON.parse(payload)); }
        });
    });

    const events = (event: Event): Promise<Token[]> => page.evaluate((type: Event) => {
        const payloads = (window as CaptureWindow).payloads;
        return payloads.flatMap(payload => (payload.p || []).filter(tokens => tokens[1] === type)).flat();
    }, event);
    await expect.poll(() => events(discover)).toContain(`data-mesh-id=${inline}`);
    const snapshot = await events(discover);
    expect(snapshot).toEqual(expect.arrayContaining([
        `data-mesh-id=${grid}`, `data-mesh-id=${masked(unmatched)}`, `data-mesh-id=${masked(unmarked)}`,
        `data-mesh-id=${masked(arbitrary)}`,
        `data-example=${masked(arbitrary)}`, "src="
    ]));
    expect(snapshot).not.toContain(text);
    expect(snapshot).not.toContain(`src=${image}`);

    const changed = `${grid}-private`;
    await page.locator(".grid").evaluate((element, value) => element.setAttribute("data-mesh-id", value), changed);
    await expect.poll(() => events(mutation)).toContain(`data-mesh-id=${masked(changed)}`);
    await page.locator(".grid").evaluate((element, value) => element.setAttribute("data-mesh-id", value), grid);
    await expect.poll(() => events(mutation)).toContain(`data-mesh-id=${grid}`);
});
