import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { join } from "path";
import type { Config } from "../types/core";
import type { DimensionData, MetricData, Payload } from "../types/data";

const LanguageDimension = 9;
const PageLanguageDimension = 16;
const LanguagesDimension = 41;

async function captureDimensions(page: Page, languages: string[] | undefined): Promise<{ dimensions: DimensionData; errors: string[] }> {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("https://clarity.test/", route => route.fulfill({ body: "<html lang='it'></html>" }));
    await page.goto("https://clarity.test/");
    await page.evaluate((values: string[] | undefined) => {
        Object.defineProperty(navigator, "language", { value: "en-US", configurable: true });
        Object.defineProperty(navigator, "languages", { value: values, configurable: true });
    }, languages);
    await page.addScriptTag({ path: join(__dirname, "../build/clarity.min.js") });

    const dimensions = await page.evaluate(() => new Promise<DimensionData>((resolve) => {
        const clarity: unknown = Reflect.get(window, "clarity");
        if (typeof clarity !== "function") { throw new Error("Clarity browser API was not loaded."); }
        const config: Config = {
            projectId: "languages-test",
            track: false,
            lean: true,
            delay: 100,
            upload: (payload: string): void => {
                const event = (JSON.parse(payload) as Payload).a.find(entry => entry[1] === 1);
                const values: DimensionData = {};
                for (let i = 2; i < event.length; i += 2) { values[event[i] as number] = event[i + 1] as string[]; }
                resolve(values);
            }
        };
        clarity("start", config);
    }));

    return { dimensions, errors };
}

test("captures the first three navigator languages in order", async ({ page }): Promise<void> => {
    const result = await captureDimensions(page, ["en-US", "en", "fr", "de"]);

    expect(result.dimensions[LanguagesDimension]).toEqual(["en-US", "en", "fr"]);
});

for (const scenario of [{ name: "empty", languages: [] }, { name: "unavailable", languages: undefined }]) {
    test(`handles ${scenario.name} navigator languages`, async ({ page }): Promise<void> => {
        const result = await captureDimensions(page, scenario.languages);

        expect(result.dimensions[LanguagesDimension]).toBeUndefined();
        expect(result.dimensions[LanguageDimension]).toEqual(["en-US"]);
        expect(result.dimensions[PageLanguageDimension]).toEqual(["it"]);
        expect(result.errors).toEqual([]);
    });
}

test("does not emit AngularZone telemetry when Zone.js is present", async ({ page }): Promise<void> => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("https://clarity.test/", route => route.fulfill({ body: "<html></html>" }));
    await page.goto("https://clarity.test/");
    await page.evaluate(() => {
        Reflect.set(window, "Zone", { __symbol__(method: string): string { return method; } });
        Object.defineProperty(document, "modelContext", { value: {} });
    });
    await page.addScriptTag({ path: join(__dirname, "../build/clarity.min.js") });

    const metrics = await page.evaluate(() => new Promise<MetricData>((resolve) => {
        const clarity: unknown = Reflect.get(window, "clarity");
        if (typeof clarity !== "function") { throw new Error("Clarity browser API was not loaded."); }
        const config: Config = {
            projectId: "angular-zone-test",
            track: false,
            lean: true,
            delay: 100,
            upload: (payload: string): void => {
                const values: MetricData = {};
                for (const event of (JSON.parse(payload) as Payload).a.filter(entry => entry[1] === 0)) {
                    for (let i = 2; i < event.length; i += 2) { values[event[i] as number] = event[i + 1] as number; }
                }
                resolve(values);
            }
        };
        clarity("start", config);
    }));

    expect(metrics[39]).toBeUndefined();
    expect(metrics[40]).toBe(1);
    expect(errors).toEqual([]);
});
