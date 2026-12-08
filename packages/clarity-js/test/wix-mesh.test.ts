import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { join } from "path";
import type { Config } from "../types/core";
import type { Event, Payload, Token } from "../types/data";

const discover: Event.Discover = 5;
const mutation: Event.Mutation = 6;
const origin = "https://clarity.test/";
const mesh = "example-layout";
const arbitrary = "private-attribute";
const text = "Private text";
const image = "https://clarity.test/private-image.png";
const masked = (value: string): string => "\u2022".repeat(value.length);

type CaptureWindow = typeof window & {
    clarity: (command: "start", config: Config) => void;
    payloads: Payload[];
};

test("Strict masking preserves data-mesh-id but still masks other content", async ({ page }) => {
    await expectMeshPreserved(page, false);
});

test("explicit masking in Balanced mode also preserves data-mesh-id", async ({ page }) => {
    await expectMeshPreserved(page, true);
});

async function expectMeshPreserved(page: Page, content: boolean): Promise<void> {
    await page.route("**/*", async route => {
        if (route.request().url() !== origin) {
            await route.abort();
            return;
        }
        await route.fulfill({ contentType: "text/html", body: `<!doctype html>
            <div class="grid" data-mesh-id="${mesh}" data-example="${arbitrary}"${content ? " data-clarity-mask" : ""}>
                <section>${text}<img src="${image}"></section>
            </div>` });
    });
    await page.goto(origin);
    await page.addScriptTag({ path: join(__dirname, "..", "build", "clarity.min.js") });
    await page.evaluate(captureContent => {
        const capture = window as CaptureWindow;
        capture.payloads = [];
        capture.clarity("start", {
            projectId: "test", track: false, content: captureContent, delay: 50,
            upload: (payload: string): void => { capture.payloads.push(JSON.parse(payload)); }
        });
    }, content);

    const events = (event: Event): Promise<Token[]> => page.evaluate((type: Event) => {
        const payloads = (window as CaptureWindow).payloads;
        return payloads.flatMap(payload => (payload.p || []).filter(tokens => tokens[1] === type)).flat();
    }, event);
    await expect.poll(() => events(discover)).toContain(`data-mesh-id=${mesh}`);
    const snapshot = await events(discover);
    expect(snapshot).toEqual(expect.arrayContaining([
        `data-example=${masked(arbitrary)}`, "src="
    ]));
    expect(snapshot).not.toContain(`data-example=${arbitrary}`);
    expect(snapshot).not.toContain(text);
    expect(snapshot).not.toContain(`src=${image}`);

    const changed = "updated-layout";
    await page.locator(".grid").evaluate((element, value) => element.setAttribute("data-mesh-id", value), changed);
    await expect.poll(() => events(mutation)).toContain(`data-mesh-id=${changed}`);
}
