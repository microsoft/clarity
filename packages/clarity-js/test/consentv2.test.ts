import { expect, Page, test } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";

/**
 * Consent API tests - Tests the production consent functionality by loading
 * the built clarity.min.js in a browser context. This approach tests the actual
 * artifact that ships to users rather than individual source modules.
 */

// Type definitions for test results
interface ConsentState {
    source: number;
    ad_Storage: string;
    analytics_Storage: string;
}

type ConsentWindow = typeof window & { clarity: (method: string, ...args: unknown[]) => void };

/**
 * Standard result type for all consent tests.
 * Every test should capture and verify this complete state for consistent analysis.
 */
interface ConsentTestResult {
    consent: ConsentState;
    hasClskCookie: boolean;
    hasClckCookie: boolean;
    clskCookieValue: string;
    clckCookieValue: string;
    cookies: string;
}

const Constant = {
    Granted: "granted",
    Denied: "denied",
    CookieKey: "_clck",
    SessionKey: "_clsk",
    TabKey: "_cltk",
} as const;

const ConsentSource = {
    Implicit: 0,
    API: 1,
    GCM: 2,
    TCF: 3,
    APIv1: 4,
    APIv2: 5,
    Cookie: 6,
    Default: 7,
} as const;

// Maximum time to wait from when consent() is called to when its callback resolves
const CONSENT_CALLBACK_TIMEOUT = 2000;
// Delay from when cookie mock is set up to when Clarity can reliably read it
const COOKIE_SETUP_DELAY = 500;

// Use the minified browser build which properly exposes window.clarity
const clarityJsPath = join(__dirname, "../build/clarity.min.js");

/**
 * Sets up a cookie mock for data: URLs which don't support cookies natively.
 * Handles both cookie setting and deletion (via max-age or empty values).
 * @param initialCookieValue - Optional initial cookie value (e.g., "marketing_id=abc123")
 */
function setupCookieMock(initialCookieValue?: string): void {
    let cookieStore = initialCookieValue || "";
    Object.defineProperty(document, "cookie", {
        get: () => cookieStore,
        set: (value: string) => {
            if (value.includes("max-age=-") || value.includes("=;") || value.includes("=^;")) {
                const cookieName = value.split("=")[0];
                const cookies = cookieStore.split("; ").filter(c => !c.startsWith(cookieName + "="));
                cookieStore = cookies.join("; ");
            } else {
                const cookieName = value.split("=")[0];
                const cookies = cookieStore.split("; ").filter(c => !c.startsWith(cookieName + "="));
                cookies.push(value.split(";")[0]);
                cookieStore = cookies.filter(c => c).join("; ");
            }
        },
        configurable: true
    });
}

async function startWithConsentCookie(page: Page, track: boolean, options: {
    version?: number;
    analytics?: number;
    ads?: string;
    separator?: string;
    age?: number;
} = {}): Promise<string> {
    const expiry = Math.ceil((Date.now() + 31536e6) / 864e5) - (options.age ?? 0);
    const parts = ["returning-user", options.version ?? 3, expiry.toString(36), options.analytics ?? 1, 2020];
    if (options.ads !== undefined) { parts.push(options.ads); }
    const value = parts.join(options.separator ?? "^");
    await page.evaluate(setupCookieMock, `_clck=${encodeURIComponent(value)}; marketing_id=abc123`);
    await page.evaluate((trackDefault) => {
        const clarity = (window as ConsentWindow).clarity;
        clarity("start", { projectId: "test", track: trackDefault, upload: false });
    }, track);
    return value;
}

function readConsentSnapshot(): { consent: ConsentState; parts: string[]; cookie: string; hasSession: boolean } {
    const clarity = (window as ConsentWindow).clarity;
    let status: ConsentState = null;
    clarity("metadata", (_data: unknown, _upgrade: boolean, consent: ConsentState) => {
        status = { ...consent };
    }, false, false, true);
    if (!status) { throw new Error("Clarity did not report consent"); }
    const value = document.cookie.split("; ").find(entry => entry.startsWith("_clck="));
    const cookie = value ? decodeURIComponent(value.substring("_clck=".length)) : "";
    return { consent: status, parts: cookie ? cookie.split(/[\^|]/) : [], cookie, hasSession: document.cookie.includes("_clsk=") };
}

async function updateConsent(page: Page, consent: Partial<ConsentState>): Promise<void> {
    await page.evaluate((update) => {
        (window as ConsentWindow).clarity("consentv2", update);
    }, consent);
}

async function restartForRenewal(page: Page): Promise<void> {
    await page.clock.setFixedTime(new Date(await page.evaluate(() => Date.now() + 864e5)));
    await page.evaluate(() => {
        const clarity = (window as ConsentWindow).clarity;
        clarity("stop");
        clarity("start");
    });
}



test.describe("consentv2 - Production API", () => {
    test.beforeEach(async ({ page }) => {
        await page.goto("data:text/html,<!DOCTYPE html><html><head></head><body></body></html>");

        // Expose timeout constants to the page context
        await page.evaluate(({ timeout, delay }) => {
            (window as any).CONSENT_CALLBACK_TIMEOUT = timeout;
            (window as any).COOKIE_SETUP_DELAY = delay;
        }, { timeout: CONSENT_CALLBACK_TIMEOUT, delay: COOKIE_SETUP_DELAY });

        const clarityJs = readFileSync(clarityJsPath, "utf-8");
        await page.evaluate((code) => {
            eval(code);
        }, clarityJs);
    });

    test.describe("saved Ads consent", () => {
        for (const scenario of [
            { track: true, analytics: 1, ads: "0", separator: "^" },
            { track: false, analytics: 1, ads: "0", separator: "^" },
            { track: true, analytics: 0, ads: "0", separator: "^" },
            { track: false, analytics: 1, ads: "1", separator: "^" },
            { track: false, analytics: 0, ads: "1", separator: "|" }
        ]) {
            test(`restores saved Ads independently: ${JSON.stringify(scenario)}`, async ({ page }) => {
                const cookie = await startWithConsentCookie(page, scenario.track, scenario);
                const state = await page.evaluate(readConsentSnapshot);
                expect(state.consent).toEqual({
                    source: scenario.analytics || scenario.ads === "1" ? ConsentSource.Cookie : ConsentSource.Implicit,
                    analytics_Storage: scenario.analytics || scenario.track ? Constant.Granted : Constant.Denied,
                    ad_Storage: scenario.ads === "1" || scenario.track ? Constant.Granted : Constant.Denied
                });
                expect(state.cookie).toBe(cookie);
            });
        }

        for (const track of [false, true]) {
            test(`legacy v2 uses original Ads default: track=${track}`, async ({ page }) => {
                await startWithConsentCookie(page, track, { version: 2, age: 2 });
                const state = await page.evaluate(readConsentSnapshot);
                expect(state.consent).toEqual({
                    source: ConsentSource.Cookie,
                    analytics_Storage: Constant.Granted,
                    ad_Storage: track ? Constant.Granted : Constant.Denied
                });
                expect(state.parts).toHaveLength(6);
                expect(state.parts[1]).toBe("3");
                expect(state.parts[3]).toBe("1");
                expect(state.parts[5]).toBe("0");
            });
        }

        for (const scenario of [{ ads: undefined, track: false }, { ads: "1x", track: false }]) {
            test(`missing or invalid Ads falls back to original default: ${JSON.stringify(scenario)}`, async ({ page }) => {
                await startWithConsentCookie(page, scenario.track, { ads: scenario.ads, age: 2 });
                const state = await page.evaluate(readConsentSnapshot);
                expect(state.consent.analytics_Storage).toBe(Constant.Granted);
                expect(state.consent.ad_Storage).toBe(scenario.track ? Constant.Granted : Constant.Denied);
                expect(state.parts).toHaveLength(6);
                expect(state.parts[1]).toBe("3");
                expect(state.parts[5]).toBe("0");
            });
        }

        test("migrates, persists Ads transitions, renews, and restores in a fresh instance", async ({ page }) => {
            await startWithConsentCookie(page, false, { version: 2 });
            for (const ad_Storage of [Constant.Granted, Constant.Denied]) {
                await updateConsent(page, { ad_Storage, source: ConsentSource.GCM });
                const state = await page.evaluate(readConsentSnapshot);
                expect(state.consent).toEqual({
                    source: ConsentSource.GCM,
                    analytics_Storage: Constant.Granted,
                    ad_Storage
                });
                expect(state.parts).toHaveLength(6);
                expect(state.parts[0]).toBe("returning-user");
                expect(state.parts[1]).toBe("3");
                expect(state.parts[3]).toBe("1");
                expect(state.parts[4]).toBe("2020");
                expect(state.parts[5]).toBe(ad_Storage === Constant.Granted ? "1" : "0");
                await restartForRenewal(page);
                const renewed = await page.evaluate(readConsentSnapshot);
                expect(renewed.consent.ad_Storage).toBe(ad_Storage);
                expect(renewed.parts[2]).not.toBe(state.parts[2]);
                expect(renewed.parts.filter((_part, index) => index !== 2)).toEqual(
                    state.parts.filter((_part, index) => index !== 2)
                );

                await page.reload();
                await page.evaluate(setupCookieMock, `_clck=${encodeURIComponent(renewed.cookie)}`);
                await page.addScriptTag({ path: clarityJsPath });
                await page.evaluate((trackDefault) => {
                    (window as ConsentWindow).clarity("start", { projectId: "test", track: trackDefault, upload: false });
                }, ad_Storage === Constant.Denied);
                const restored = await page.evaluate(readConsentSnapshot);
                expect(restored.consent).toEqual({
                    source: ConsentSource.Cookie,
                    analytics_Storage: Constant.Granted,
                    ad_Storage: Constant.Granted
                });
                expect(restored.cookie).toBe(renewed.cookie);
            }
        });

        test("Analytics-only updates write v3 without a saved Ads grant", async ({ page }) => {
            await page.evaluate(setupCookieMock, "");
            await page.evaluate(() => {
                (window as ConsentWindow).clarity(
                    "start", { projectId: "test", track: false, upload: false }
                );
            });
            await updateConsent(page, { analytics_Storage: Constant.Granted });
            const state = await page.evaluate(readConsentSnapshot);
            expect(state.consent.ad_Storage).toBe(Constant.Denied);
            expect(state.consent.analytics_Storage).toBe(Constant.Granted);
            expect(state.parts).toHaveLength(6);
            expect(state.parts[1]).toBe("3");
            expect(state.parts[3]).toBe("1");
            expect(state.parts[5]).toBe("0");
        });

        for (const analytics of [0, 1]) {
            test(`Ads-only changes preserve the saved Analytics flag: ${analytics}`, async ({ page }) => {
                await startWithConsentCookie(page, true, { analytics, ads: "1" });
                for (const ad_Storage of [Constant.Denied, Constant.Granted]) {
                    await updateConsent(page, { ad_Storage });
                    const state = await page.evaluate(readConsentSnapshot);
                    expect(state.consent.analytics_Storage).toBe(Constant.Granted);
                    expect(state.consent.ad_Storage).toBe(ad_Storage);
                    expect(state.parts[3]).toBe("" + analytics);
                    expect(state.parts[5]).toBe(ad_Storage === Constant.Granted ? "1" : "0");
                }
                await updateConsent(page, { analytics_Storage: Constant.Granted, ad_Storage: Constant.Denied });
                expect((await page.evaluate(readConsentSnapshot)).parts[3]).toBe("1");
            });
        }

        test("initial default grants write v3 without persisting an Ads grant", async ({ page }) => {
            await page.evaluate(setupCookieMock, "");
            await page.evaluate(() => {
                (window as ConsentWindow).clarity("start", { projectId: "test", track: true, upload: false });
            });
            const state = await page.evaluate(readConsentSnapshot);
            expect(state.consent.ad_Storage).toBe(Constant.Granted);
            expect(state.parts).toHaveLength(6);
            expect(state.parts[1]).toBe("3");
            expect(state.parts[3]).toBe("0");
            expect(state.parts[5]).toBe("0");
        });

        test("identical and empty signals do not newly persist grants or change the Analytics flag", async ({ page }) => {
            const cookie = await startWithConsentCookie(page, true, { version: 2, analytics: 0 });
            await updateConsent(page, { analytics_Storage: Constant.Granted });
            expect((await page.evaluate(readConsentSnapshot)).cookie).toBe(cookie);
            await updateConsent(page, { ad_Storage: Constant.Granted });
            expect((await page.evaluate(readConsentSnapshot)).cookie).toBe(cookie);
            await updateConsent(page, {});
            const state = await page.evaluate(readConsentSnapshot);
            expect(state.cookie).toBe(cookie);
            expect(state.consent.analytics_Storage).toBe(Constant.Granted);
            expect(state.consent.ad_Storage).toBe(Constant.Granted);
            expect(state.parts[3]).toBe("0");
        });

        test("Analytics denial deletes v3 user and session cookies without changing omitted Ads", async ({ page }) => {
            await startWithConsentCookie(page, false, { ads: "1" });
            await page.evaluate(() => { document.cookie = "_clsk=session^0^1^1^test"; });
            await updateConsent(page, { analytics_Storage: Constant.Denied });
            await page.evaluate(() => new Promise<void>(resolve => {
                (window as ConsentWindow).clarity("metadata", () => resolve(), false, false, true);
            }));
            const state = await page.evaluate(readConsentSnapshot);
            expect(state.consent.ad_Storage).toBe(Constant.Granted);
            expect(state.cookie).toBe("");
            expect(state.hasSession).toBe(false);
        });
    });

    // ========================
    // track=false tests
    // ========================

    test("implicit denied: track=false results in denied consent", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        // Verify initial state (before Clarity starts) - no cookies should exist
        const initialState = await page.evaluate(({ sessionKey, cookieKey }) => {
            const cookies = document.cookie;
            return {
                cookies,
                hasClskCookie: cookies.includes(`${sessionKey}=`),
                hasClckCookie: cookies.includes(`${cookieKey}=`),
                clskCookieValue: "",
                clckCookieValue: ""
            };
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialState.cookies).toBe("");
        expect(initialState.hasClskCookie).toBe(false);
        expect(initialState.hasClckCookie).toBe(false);

        // Start clarity with track=false (cookies disabled, no network calls)
        const result = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", {
                    projectId: "test",
                    track: false,
                    upload: false
                });

                // Register metadata callback AFTER starting clarity
                // Signature: clarity('metadata', callback, wait, recall, consentInfo)
                // The callback receives (data, upgrade, consent)
                // wait=false (don't wait for data), recall=true (resend on changes), consentInfo=true (include consent)
                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) {
                        const cookies = document.cookie;
                        const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                        const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                        resolve({
                            consent,
                            hasClskCookie: cookies.includes(`${sessionKey}=`),
                            hasClckCookie: cookies.includes(`${cookieKey}=`),
                            clskCookieValue: clskMatch ? clskMatch[1] : "",
                            clckCookieValue: clckMatch ? clckMatch[1] : "",
                            clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                            cookies
                        });
                    }
                }, false, true, true);

                // Timeout fallback
                setTimeout(() => {
                    const cookies = document.cookie;
                    resolve({
                        consent: null,
                        hasClskCookie: cookies.includes(`${sessionKey}=`),
                        hasClckCookie: cookies.includes(`${cookieKey}=`),
                        clskCookieValue: "",
                        clckCookieValue: "",
                        cookies
                    });
                }, (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(result).not.toBeNull();
        const consentResult = result as ConsentTestResult;
        expect(consentResult.consent).not.toBeNull();
        expect(consentResult.consent.source).toBe(ConsentSource.Implicit);
        expect(consentResult.consent.ad_Storage).toBe(Constant.Denied);
        expect(consentResult.consent.analytics_Storage).toBe(Constant.Denied);
        // Verify cookies are not set when track=false
        expect(consentResult.hasClskCookie).toBe(false);
        expect(consentResult.hasClckCookie).toBe(false);
    });

    test("cookie consent: track=false with consent cookie results in granted", async ({ page }) => {
        // This test uses a pre-set cookie (simulating a returning user with consent)
        // so we manually mock the cookie rather than using setupCookieMock
        const result = await page.evaluate(({ sessionKey, cookieKey }) => {
            // Mock document.cookie to simulate a consent cookie
            // Format: _clck cookie with consent flag set to 1 (granted)
            // Cookie format: userId^version^expiry^consent^dob
            const userId = "testuser123";
            const version = "2";
            const expiry = Math.ceil((Date.now() + 31536e6) / 864e5).toString(36);
            const consentFlag = "1"; // 1 = granted
            const dob = "0";
            const presetCookieValue = `${userId}^${version}^${expiry}^${consentFlag}^${dob}`;

            Object.defineProperty(document, "cookie", {
                writable: true,
                value: `${cookieKey}=${presetCookieValue}`
            });

            // Capture initial state with the pre-set cookie
            const initialCookies = document.cookie;
            const initialState = {
                cookies: initialCookies,
                hasClskCookie: initialCookies.includes(`${sessionKey}=`),
                hasClckCookie: initialCookies.includes(`${cookieKey}=`),
                clckCookieValue: presetCookieValue
            };

            return new Promise((resolve) => {
                // Start clarity with track=false but with consent cookie present
                (window as any).clarity("start", {
                    projectId: "test",
                    track: false,
                    upload: false
                });

                // Register metadata callback
                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) {
                        const cookies = document.cookie;
                        const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                        const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                        resolve({
                            initialState,
                            consent,
                            hasClskCookie: cookies.includes(`${sessionKey}=`),
                            hasClckCookie: cookies.includes(`${cookieKey}=`),
                            clskCookieValue: clskMatch ? clskMatch[1] : "",
                            clckCookieValue: clckMatch ? clckMatch[1] : "",
                            clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                            cookies
                        });
                    }
                }, false, true, true);

                // Timeout fallback
                setTimeout(() => {
                    const cookies = document.cookie;
                    resolve({
                        initialState,
                        consent: null,
                        hasClskCookie: cookies.includes(`${sessionKey}=`),
                        hasClckCookie: cookies.includes(`${cookieKey}=`),
                        clskCookieValue: "",
                        clckCookieValue: "",
                        cookies
                    });
                }, (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(result).not.toBeNull();
        const consentResult = result as ConsentTestResult & { initialState: { cookies: string; hasClskCookie: boolean; hasClckCookie: boolean; clckCookieValue: string } };

        // Verify initial state had the pre-set consent cookie
        expect(consentResult.initialState.hasClckCookie).toBe(true);
        expect(consentResult.initialState.clckCookieValue).toContain("testuser123");

        // Verify consent was read from cookie
        expect(consentResult.consent).not.toBeNull();
        expect(consentResult.consent.source).toBe(ConsentSource.Cookie);
        expect(consentResult.consent.ad_Storage).toBe(Constant.Denied);
        expect(consentResult.consent.analytics_Storage).toBe(Constant.Granted);
        // Cookie should still exist
        expect(consentResult.hasClckCookie).toBe(true);
    });

    test("consentv2 explicit denial: track=false → denied/denied remains without cookies", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        // Verify initial state - no cookies before Clarity starts
        const initialState = await page.evaluate(({ sessionKey, cookieKey }) => {
            const cookies = document.cookie;
            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
            return {
                cookies,
                hasClskCookie: cookies.includes(`${sessionKey}=`),
                hasClckCookie: cookies.includes(`${cookieKey}=`),
                clskCookieValue: clskMatch ? clskMatch[1] : "",
                clckCookieValue: clckMatch ? clckMatch[1] : ""
            };
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialState.cookies).toBe("");
        expect(initialState.hasClskCookie).toBe(false);
        expect(initialState.hasClckCookie).toBe(false);

        // Start with track=false (implicit denied), then explicitly deny via consentv2
        const result = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", {
                    projectId: "test",
                    track: false,
                    upload: false
                });

                setTimeout(() => {
                    (window as any).clarity("consentv2", {
                        ad_Storage: "denied",
                        analytics_Storage: "denied"
                    });

                    (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                        if (consent) {
                            const cookies = document.cookie;
                            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                            resolve({
                                consent,
                                hasClskCookie: cookies.includes(`${sessionKey}=`),
                                hasClckCookie: cookies.includes(`${cookieKey}=`),
                                clskCookieValue: clskMatch ? clskMatch[1] : "",
                                clckCookieValue: clckMatch ? clckMatch[1] : "",
                                clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                                cookies
                            });
                        }
                    }, false, false, true);
                }, (window as any).COOKIE_SETUP_DELAY);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(result).not.toBeNull();
        const consentResult = result as ConsentTestResult;
        expect(consentResult.consent.source).toBe(ConsentSource.APIv2);
        expect(consentResult.consent.ad_Storage).toBe(Constant.Denied);
        expect(consentResult.consent.analytics_Storage).toBe(Constant.Denied);
        // Verify cookies are not set when analytics denied
        expect(consentResult.hasClskCookie).toBe(false);
        expect(consentResult.hasClckCookie).toBe(false);
        expect(consentResult.clskCookieValue).toBe("");
        expect(consentResult.clckCookieValue).toBe("");
    });

    test("consentv2 mixed consent: track=false → denied analytics, granted ads no cookies", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        // Verify initial state - no cookies before Clarity starts
        const initialState = await page.evaluate(({ sessionKey, cookieKey }) => {
            const cookies = document.cookie;
            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
            return {
                cookies,
                hasClskCookie: cookies.includes(`${sessionKey}=`),
                hasClckCookie: cookies.includes(`${cookieKey}=`),
                clskCookieValue: clskMatch ? clskMatch[1] : "",
                clckCookieValue: clckMatch ? clckMatch[1] : ""
            };
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialState.cookies).toBe("");
        expect(initialState.hasClskCookie).toBe(false);
        expect(initialState.hasClckCookie).toBe(false);

        const result = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", {
                    projectId: "test",
                    track: false,
                    upload: false
                });

                (window as any).clarity("consentv2", {
                    ad_Storage: "granted",
                    analytics_Storage: "denied"
                });

                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) {
                        const cookies = document.cookie;
                        const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                        const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                        resolve({
                            consent,
                            hasClskCookie: cookies.includes(`${sessionKey}=`),
                            hasClckCookie: cookies.includes(`${cookieKey}=`),
                            clskCookieValue: clskMatch ? clskMatch[1] : "",
                            clckCookieValue: clckMatch ? clckMatch[1] : "",
                            clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                            cookies
                        });
                    }
                }, false, false, true);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(result).not.toBeNull();
        const consentResult = result as ConsentTestResult;
        expect(consentResult.consent.source).toBe(ConsentSource.APIv2);
        expect(consentResult.consent.ad_Storage).toBe(Constant.Granted);
        expect(consentResult.consent.analytics_Storage).toBe(Constant.Denied);
        // Verify cookies are deleted when analytics is denied (regardless of ads)
        expect(consentResult.hasClskCookie).toBe(false);
        expect(consentResult.hasClckCookie).toBe(false);
        expect(consentResult.clskCookieValue).toBe("");
        expect(consentResult.clckCookieValue).toBe("");
    });

    test("consentv2 mixed consent: track=false → granted analytics, denied ads sets cookies", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        // Verify initial state - no cookies before Clarity starts
        const initialState = await page.evaluate(({ sessionKey, cookieKey }) => {
            const cookies = document.cookie;
            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
            return {
                cookies,
                hasClskCookie: cookies.includes(`${sessionKey}=`),
                hasClckCookie: cookies.includes(`${cookieKey}=`),
                clskCookieValue: clskMatch ? clskMatch[1] : "",
                clckCookieValue: clckMatch ? clckMatch[1] : ""
            };
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialState.cookies).toBe("");
        expect(initialState.hasClskCookie).toBe(false);
        expect(initialState.hasClckCookie).toBe(false);

        // Start with track=false, then grant analytics but deny ads
        const result = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", {
                    projectId: "test",
                    track: false,
                    upload: false
                });

                setTimeout(() => {
                    (window as any).clarity("consentv2", {
                        ad_Storage: "denied",
                        analytics_Storage: "granted"
                    });

                    (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                        if (consent) {
                            const cookies = document.cookie;
                            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                            resolve({
                                consent,
                                hasClskCookie: cookies.includes(`${sessionKey}=`),
                                hasClckCookie: cookies.includes(`${cookieKey}=`),
                                clskCookieValue: clskMatch ? clskMatch[1] : "",
                                clckCookieValue: clckMatch ? clckMatch[1] : "",
                                clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                                cookies
                            });
                        }
                    }, false, false, true);
                }, (window as any).COOKIE_SETUP_DELAY);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(result).not.toBeNull();
        const consentResult = result as ConsentTestResult;
        expect(consentResult.consent.source).toBe(ConsentSource.APIv2);
        expect(consentResult.consent.ad_Storage).toBe(Constant.Denied);
        expect(consentResult.consent.analytics_Storage).toBe(Constant.Granted);
        // Verify _clck cookie is set when analytics granted (even if ads denied)
        expect(consentResult.hasClckCookie).toBe(true);
        expect(consentResult.clckCookieValue).not.toBe("");
    });

    test("consentv2 grants consent: track=false → granted/granted sets cookies", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        // Verify initial state - no cookies before Clarity starts
        const initialState = await page.evaluate(({ sessionKey, cookieKey }) => {
            const cookies = document.cookie;
            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
            return {
                cookies,
                hasClskCookie: cookies.includes(`${sessionKey}=`),
                hasClckCookie: cookies.includes(`${cookieKey}=`),
                clskCookieValue: clskMatch ? clskMatch[1] : "",
                clckCookieValue: clckMatch ? clckMatch[1] : ""
            };
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialState.cookies).toBe("");
        expect(initialState.hasClskCookie).toBe(false);
        expect(initialState.hasClckCookie).toBe(false);

        // Start with track=false (implicit denied) and verify initial consent state
        const initialConsent = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", {
                    projectId: "test",
                    track: false,
                    upload: false
                });

                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) {
                        const cookies = document.cookie;
                        const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                        const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                        resolve({
                            consent,
                            hasClskCookie: cookies.includes(`${sessionKey}=`),
                            hasClckCookie: cookies.includes(`${cookieKey}=`),
                            clskCookieValue: clskMatch ? clskMatch[1] : "",
                            clckCookieValue: clckMatch ? clckMatch[1] : "",
                            clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                            cookies
                        });
                    }
                }, false, false, true);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialConsent).not.toBeNull();
        const initialResult = initialConsent as ConsentTestResult;
        expect(initialResult.consent.source).toBe(ConsentSource.Implicit);
        expect(initialResult.consent.ad_Storage).toBe(Constant.Denied);
        expect(initialResult.consent.analytics_Storage).toBe(Constant.Denied);
        // Cookies should not be set with track=false
        expect(initialResult.hasClskCookie).toBe(false);
        expect(initialResult.hasClckCookie).toBe(false);

        // Grant consent via consentv2 API
        const updatedConsent = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("consentv2", {
                    ad_Storage: "granted",
                    analytics_Storage: "granted"
                });

                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) {
                        const cookies = document.cookie;
                        const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                        const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                        resolve({
                            consent,
                            hasClskCookie: cookies.includes(`${sessionKey}=`),
                            hasClckCookie: cookies.includes(`${cookieKey}=`),
                            clskCookieValue: clskMatch ? clskMatch[1] : "",
                            clckCookieValue: clckMatch ? clckMatch[1] : "",
                            clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                            cookies
                        });
                    }
                }, false, false, true);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(updatedConsent).not.toBeNull();
        const updatedResult = updatedConsent as ConsentTestResult;
        expect(updatedResult.consent.source).toBe(ConsentSource.APIv2);
        expect(updatedResult.consent.ad_Storage).toBe(Constant.Granted);
        expect(updatedResult.consent.analytics_Storage).toBe(Constant.Granted);
        // Verify cookies are set when consent is granted
        expect(updatedResult.hasClskCookie).toBe(true);
        expect(updatedResult.hasClckCookie).toBe(true);
        expect(updatedResult.clskCookieValue).not.toBe("");
        expect(updatedResult.clckCookieValue).not.toBe("");
    });

    test("consentv2 assigns a stable tab id on consent grant: track=false → _cltk persisted", async ({ page }) => {
        // sessionStorage is disabled inside data: URLs, so serve the page from a real (https) origin
        await page.route("https://clarity.test/**", (route) => route.fulfill({
            contentType: "text/html",
            body: "<!DOCTYPE html><html><head></head><body></body></html>"
        }));
        await page.goto("https://clarity.test/");

        const clarityJs = readFileSync(clarityJsPath, "utf-8");
        await page.evaluate((code) => { eval(code); }, clarityJs);

        // Start with track=false (consent-required region, pre-consent): no tab id is assigned yet.
        const beforeConsent = await page.evaluate(({ tabKey, timeout }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", { projectId: "test", track: false, upload: false });
                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) { resolve({ tabId: sessionStorage.getItem(tabKey) }); }
                }, false, false, true);
                setTimeout(() => resolve({ tabId: sessionStorage.getItem(tabKey) }), timeout);
            });
        }, { tabKey: Constant.TabKey, timeout: CONSENT_CALLBACK_TIMEOUT });

        expect((beforeConsent as { tabId: string | null }).tabId).toBeNull();

        // Grant consent: a stable tab id is now assigned and persisted to sessionStorage.
        const afterConsent = await page.evaluate(({ tabKey, timeout }) => {
            return new Promise((resolve) => {
                (window as any).clarity("consentv2", { ad_Storage: "granted", analytics_Storage: "granted" });
                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) { resolve({ tabId: sessionStorage.getItem(tabKey) }); }
                }, false, false, true);
                setTimeout(() => resolve({ tabId: sessionStorage.getItem(tabKey) }), timeout);
            });
        }, { tabKey: Constant.TabKey, timeout: CONSENT_CALLBACK_TIMEOUT });

        const tabId = (afterConsent as { tabId: string | null }).tabId;
        expect(tabId).not.toBeNull();
        expect(tabId).not.toBe("");
    });

    // ========================
    // track=true tests
    // ========================

    test("implicit granted: track=true results in granted consent", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        // Verify initial state - no cookies before Clarity starts
        const initialState = await page.evaluate(({ sessionKey, cookieKey }) => {
            const cookies = document.cookie;
            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
            return {
                cookies,
                hasClskCookie: cookies.includes(`${sessionKey}=`),
                hasClckCookie: cookies.includes(`${cookieKey}=`),
                clskCookieValue: clskMatch ? clskMatch[1] : "",
                clckCookieValue: clckMatch ? clckMatch[1] : ""
            };
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialState.cookies).toBe("");
        expect(initialState.hasClskCookie).toBe(false);
        expect(initialState.hasClckCookie).toBe(false);

        // Start clarity with track=true (implicit granted consent)
        const result = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", {
                    projectId: "test",
                    track: true,
                    upload: false
                });

                // Register metadata callback
                // wait=false (don't wait for data), recall=true (resend on changes), consentInfo=true (include consent)
                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) {
                        const cookies = document.cookie;
                        const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                        const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                        resolve({
                            consent,
                            hasClskCookie: cookies.includes(`${sessionKey}=`),
                            hasClckCookie: cookies.includes(`${cookieKey}=`),
                            clskCookieValue: clskMatch ? clskMatch[1] : "",
                            clckCookieValue: clckMatch ? clckMatch[1] : "",
                            clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                            cookies
                        });
                    }
                }, false, true, true);

                // Timeout fallback
                setTimeout(() => {
                    const cookies = document.cookie;
                    resolve({
                        consent: null,
                        hasClskCookie: cookies.includes(`${sessionKey}=`),
                        hasClckCookie: cookies.includes(`${cookieKey}=`),
                        clskCookieValue: "",
                        clckCookieValue: "",
                        cookies
                    });
                }, (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(result).not.toBeNull();
        const consentResult = result as ConsentTestResult;
        expect(consentResult.consent).not.toBeNull();
        expect(consentResult.consent.source).toBe(ConsentSource.Implicit);
        expect(consentResult.consent.ad_Storage).toBe(Constant.Granted);
        expect(consentResult.consent.analytics_Storage).toBe(Constant.Granted);
        // With track=true, _clck cookie should be set
        expect(consentResult.hasClckCookie).toBe(true);
        expect(consentResult.clckCookieValue).not.toBe("");
    });

    test("consentv2 revokes consent: track=true → denied/denied deletes cookies", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        // Verify initial state - no cookies before Clarity starts
        const initialState = await page.evaluate(({ sessionKey, cookieKey }) => {
            const cookies = document.cookie;
            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
            return {
                cookies,
                hasClskCookie: cookies.includes(`${sessionKey}=`),
                hasClckCookie: cookies.includes(`${cookieKey}=`),
                clskCookieValue: clskMatch ? clskMatch[1] : "",
                clckCookieValue: clckMatch ? clckMatch[1] : ""
            };
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialState.cookies).toBe("");
        expect(initialState.hasClskCookie).toBe(false);
        expect(initialState.hasClckCookie).toBe(false);

        // Step 1: Start with track=true and verify initial granted state with cookies
        const initialConsent = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", {
                    projectId: "test",
                    track: true,
                    upload: false
                });

                // Get initial consent state
                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) {
                        const cookies = document.cookie;
                        const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                        const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                        resolve({
                            consent,
                            hasClskCookie: cookies.includes(`${sessionKey}=`),
                            hasClckCookie: cookies.includes(`${cookieKey}=`),
                            clskCookieValue: clskMatch ? clskMatch[1] : "",
                            clckCookieValue: clckMatch ? clckMatch[1] : "",
                            clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                            cookies
                        });
                    }
                }, false, false, true);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        // Verify initial state: implicit granted with cookies
        expect(initialConsent).not.toBeNull();
        const initialResult = initialConsent as ConsentTestResult;
        expect(initialResult.consent.source).toBe(ConsentSource.Implicit);
        expect(initialResult.consent.ad_Storage).toBe(Constant.Granted);
        expect(initialResult.consent.analytics_Storage).toBe(Constant.Granted);
        expect(initialResult.hasClckCookie).toBe(true);

        // Step 2: Call consentv2 API to deny consent and verify cookies are deleted
        const updatedConsent = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("consentv2", {
                    ad_Storage: "denied",
                    analytics_Storage: "denied"
                });

                // Get updated consent state and cookie status
                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) {
                        const cookies = document.cookie;
                        const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                        const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                        resolve({
                            consent,
                            hasClskCookie: cookies.includes(`${sessionKey}=`),
                            hasClckCookie: cookies.includes(`${cookieKey}=`),
                            clskCookieValue: clskMatch ? clskMatch[1] : "",
                            clckCookieValue: clckMatch ? clckMatch[1] : "",
                            clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                            cookies
                        });
                    }
                }, false, false, true);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        // Verify updated state: explicit denied with cookies deleted
        expect(updatedConsent).not.toBeNull();
        const updatedResult = updatedConsent as ConsentTestResult;
        expect(updatedResult.consent.source).toBe(ConsentSource.APIv2);
        expect(updatedResult.consent.ad_Storage).toBe(Constant.Denied);
        expect(updatedResult.consent.analytics_Storage).toBe(Constant.Denied);

        // Verify both cookies are deleted after consent is denied
        expect(updatedResult.hasClskCookie).toBe(false);
        expect(updatedResult.hasClckCookie).toBe(false);
    });

    test("consentv2 mixed consent: track=true → granted analytics, denied ads keeps cookies", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        // Verify initial state - no cookies before Clarity starts
        const initialState = await page.evaluate(({ sessionKey, cookieKey }) => {
            const cookies = document.cookie;
            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
            return {
                cookies,
                hasClskCookie: cookies.includes(`${sessionKey}=`),
                hasClckCookie: cookies.includes(`${cookieKey}=`),
                clskCookieValue: clskMatch ? clskMatch[1] : "",
                clckCookieValue: clckMatch ? clckMatch[1] : ""
            };
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialState.cookies).toBe("");
        expect(initialState.hasClskCookie).toBe(false);
        expect(initialState.hasClckCookie).toBe(false);

        const result = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", {
                    projectId: "test",
                    track: true,
                    upload: false
                });

                (window as any).clarity("consentv2", {
                    ad_Storage: "denied",
                    analytics_Storage: "granted"
                });

                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) {
                        const cookies = document.cookie;
                        const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                        const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                        resolve({
                            consent,
                            hasClskCookie: cookies.includes(`${sessionKey}=`),
                            hasClckCookie: cookies.includes(`${cookieKey}=`),
                            clskCookieValue: clskMatch ? clskMatch[1] : "",
                            clckCookieValue: clckMatch ? clckMatch[1] : "",
                            clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                            cookies
                        });
                    }
                }, false, false, true);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(result).not.toBeNull();
        const consentResult = result as ConsentTestResult;
        expect(consentResult.consent.source).toBe(ConsentSource.APIv2);
        expect(consentResult.consent.ad_Storage).toBe(Constant.Denied);
        expect(consentResult.consent.analytics_Storage).toBe(Constant.Granted);
        // Verify cookies remain when analytics is granted (even if ads is denied)
        expect(consentResult.hasClskCookie).toBe(true);
        expect(consentResult.hasClckCookie).toBe(true);
        expect(consentResult.clskCookieValue).not.toBe("");
        expect(consentResult.clckCookieValue).not.toBe("");
    });

    test("consentv2 mixed consent: track=true → denied analytics, granted ads deletes cookies", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        // Verify initial state - no cookies before Clarity starts
        const initialState = await page.evaluate(({ sessionKey, cookieKey }) => {
            const cookies = document.cookie;
            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
            return {
                cookies,
                hasClskCookie: cookies.includes(`${sessionKey}=`),
                hasClckCookie: cookies.includes(`${cookieKey}=`),
                clskCookieValue: clskMatch ? clskMatch[1] : "",
                clckCookieValue: clckMatch ? clckMatch[1] : ""
            };
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialState.cookies).toBe("");
        expect(initialState.hasClskCookie).toBe(false);
        expect(initialState.hasClckCookie).toBe(false);

        // Start with track=true, then deny analytics but grant ads
        const result = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", {
                    projectId: "test",
                    track: true,
                    upload: false
                });

                setTimeout(() => {
                    (window as any).clarity("consentv2", {
                        ad_Storage: "granted",
                        analytics_Storage: "denied"
                    });

                    (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                        if (consent) {
                            const cookies = document.cookie;
                            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                            resolve({
                                consent,
                                hasClskCookie: cookies.includes(`${sessionKey}=`),
                                hasClckCookie: cookies.includes(`${cookieKey}=`),
                                clskCookieValue: clskMatch ? clskMatch[1] : "",
                                clckCookieValue: clckMatch ? clckMatch[1] : "",
                                clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                                cookies
                            });
                        }
                    }, false, false, true);
                }, (window as any).COOKIE_SETUP_DELAY);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(result).not.toBeNull();
        const consentResult = result as ConsentTestResult;
        expect(consentResult.consent.source).toBe(ConsentSource.APIv2);
        expect(consentResult.consent.ad_Storage).toBe(Constant.Granted);
        expect(consentResult.consent.analytics_Storage).toBe(Constant.Denied);
        // Verify cookies are deleted when analytics denied (even if ads granted)
        expect(consentResult.hasClskCookie).toBe(false);
        expect(consentResult.hasClckCookie).toBe(false);
        expect(consentResult.clskCookieValue).toBe("");
        expect(consentResult.clckCookieValue).toBe("");
    });

    test("consentv2 maintains consent: track=true → granted/granted keeps cookies", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        // Verify initial state - no cookies before Clarity starts
        const initialState = await page.evaluate(({ sessionKey, cookieKey }) => {
            const cookies = document.cookie;
            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
            return {
                cookies,
                hasClskCookie: cookies.includes(`${sessionKey}=`),
                hasClckCookie: cookies.includes(`${cookieKey}=`),
                clskCookieValue: clskMatch ? clskMatch[1] : "",
                clckCookieValue: clckMatch ? clckMatch[1] : ""
            };
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialState.cookies).toBe("");
        expect(initialState.hasClskCookie).toBe(false);
        expect(initialState.hasClckCookie).toBe(false);

        // Start with track=true (implicit granted)
        const initialConsent = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", {
                    projectId: "test",
                    track: true,
                    upload: false
                });

                // Wait a bit for cookies to be set, then check
                setTimeout(() => {
                    (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                        if (consent) {
                            const cookies = document.cookie;
                            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                            resolve({
                                consent,
                                hasClskCookie: cookies.includes(`${sessionKey}=`),
                                hasClckCookie: cookies.includes(`${cookieKey}=`),
                                clskCookieValue: clskMatch ? clskMatch[1] : "",
                                clckCookieValue: clckMatch ? clckMatch[1] : "",
                                clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                                cookies
                            });
                        }
                    }, false, false, true);
                }, (window as any).COOKIE_SETUP_DELAY);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        // Verify initial state: implicit granted with cookies
        expect(initialConsent).not.toBeNull();
        const initialResult = initialConsent as ConsentTestResult;
        expect(initialResult.consent.source).toBe(ConsentSource.Implicit);
        expect(initialResult.consent.ad_Storage).toBe(Constant.Granted);
        expect(initialResult.consent.analytics_Storage).toBe(Constant.Granted);
        // Note: _clsk cookie is only written during upload operations (metadata.save()), not during initial setup
        // With upload: false in test config, only _clck is written by track() function during initialization
        expect(initialResult.hasClckCookie).toBe(true);
        expect(initialResult.clckCookieValue).not.toBe("");

        // Explicitly grant via consentv2 API (should maintain granted state)
        const result = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("consentv2", {
                    ad_Storage: "granted",
                    analytics_Storage: "granted"
                });

                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) {
                        const cookies = document.cookie;
                        const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                        const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                        resolve({
                            consent,
                            hasClskCookie: cookies.includes(`${sessionKey}=`),
                            hasClckCookie: cookies.includes(`${cookieKey}=`),
                            clskCookieValue: clskMatch ? clskMatch[1] : "",
                            clckCookieValue: clckMatch ? clckMatch[1] : "",
                            clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                            cookies
                        });
                    }
                }, false, false, true);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(result).not.toBeNull();
        const consentResult = result as ConsentTestResult;
        expect(consentResult.consent.source).toBe(ConsentSource.APIv2);
        expect(consentResult.consent.ad_Storage).toBe(Constant.Granted);
        expect(consentResult.consent.analytics_Storage).toBe(Constant.Granted);
        // Verify _clck cookie remains set (user ID/consent preference cookie)
        // Note: _clsk is only written during upload operations, so we only check _clck in tests with upload: false
        expect(consentResult.hasClckCookie).toBe(true);
        expect(consentResult.clckCookieValue).not.toBe("");
    });

    // ========================
    // V1 Consent API tests
    // The V1 API uses clarity("consent", boolean) where true=granted, false=denied
    // It sets both ad_Storage and analytics_Storage to the same value
    // ========================

    test("consent v1: track=false → consent(true) grants consent and sets cookies", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        // Verify initial state - no cookies before Clarity starts
        const initialState = await page.evaluate(({ sessionKey, cookieKey }) => {
            const cookies = document.cookie;
            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
            return {
                cookies,
                hasClskCookie: cookies.includes(`${sessionKey}=`),
                hasClckCookie: cookies.includes(`${cookieKey}=`),
                clskCookieValue: clskMatch ? clskMatch[1] : "",
                clckCookieValue: clckMatch ? clckMatch[1] : ""
            };
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialState.cookies).toBe("");
        expect(initialState.hasClskCookie).toBe(false);
        expect(initialState.hasClckCookie).toBe(false);

        // Start with track=false (implicit denied), then grant consent via V1 API
        const result = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", {
                    projectId: "test",
                    track: false,
                    upload: false
                });

                setTimeout(() => {
                    // V1 API: consent(true) grants both ad_Storage and analytics_Storage
                    (window as any).clarity("consent", true);

                    (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                        if (consent) {
                            const cookies = document.cookie;
                            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                            resolve({
                                consent,
                                hasClskCookie: cookies.includes(`${sessionKey}=`),
                                hasClckCookie: cookies.includes(`${cookieKey}=`),
                                clskCookieValue: clskMatch ? clskMatch[1] : "",
                                clckCookieValue: clckMatch ? clckMatch[1] : "",
                                clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                                cookies
                            });
                        }
                    }, false, false, true);
                }, (window as any).COOKIE_SETUP_DELAY);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(result).not.toBeNull();
        const consentResult = result as ConsentTestResult;
        expect(consentResult.consent.source).toBe(ConsentSource.APIv1);
        expect(consentResult.consent.ad_Storage).toBe(Constant.Granted);
        expect(consentResult.consent.analytics_Storage).toBe(Constant.Granted);
        // Verify cookies are set when consent is granted via V1 API
        expect(consentResult.hasClckCookie).toBe(true);
        expect(consentResult.clckCookieValue).not.toBe("");
    });

    test("consent v1: track=true → consent(false) revokes consent and deletes cookies", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        // Verify initial state - no cookies before Clarity starts
        const initialState = await page.evaluate(({ sessionKey, cookieKey }) => {
            const cookies = document.cookie;
            const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
            const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
            return {
                cookies,
                hasClskCookie: cookies.includes(`${sessionKey}=`),
                hasClckCookie: cookies.includes(`${cookieKey}=`),
                clskCookieValue: clskMatch ? clskMatch[1] : "",
                clckCookieValue: clckMatch ? clckMatch[1] : ""
            };
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(initialState.cookies).toBe("");
        expect(initialState.hasClskCookie).toBe(false);
        expect(initialState.hasClckCookie).toBe(false);

        // Start with track=true (implicit granted) and verify initial state
        const initialConsent = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                (window as any).clarity("start", {
                    projectId: "test",
                    track: true,
                    upload: false
                });

                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) {
                        const cookies = document.cookie;
                        const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                        const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                        resolve({
                            consent,
                            hasClskCookie: cookies.includes(`${sessionKey}=`),
                            hasClckCookie: cookies.includes(`${cookieKey}=`),
                            clskCookieValue: clskMatch ? clskMatch[1] : "",
                            clckCookieValue: clckMatch ? clckMatch[1] : "",
                            clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                            cookies
                        });
                    }
                }, false, false, true);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        // Verify initial state: implicit granted with cookies
        expect(initialConsent).not.toBeNull();
        const initialResult = initialConsent as ConsentTestResult;
        expect(initialResult.consent.source).toBe(ConsentSource.Implicit);
        expect(initialResult.consent.ad_Storage).toBe(Constant.Granted);
        expect(initialResult.consent.analytics_Storage).toBe(Constant.Granted);
        expect(initialResult.hasClckCookie).toBe(true);

        // Revoke consent via V1 API
        const result = await page.evaluate(({ sessionKey, cookieKey }) => {
            return new Promise((resolve) => {
                // V1 API: consent(false) denies both ad_Storage and analytics_Storage
                (window as any).clarity("consent", false);

                (window as any).clarity("metadata", (_data: any, _upgrade: any, consent: any) => {
                    if (consent) {
                        const cookies = document.cookie;
                        const clskMatch = cookies.match(new RegExp(`${sessionKey}=([^;]+)`));
                        const clckMatch = cookies.match(new RegExp(`${cookieKey}=([^;]+)`));
                        resolve({
                            consent,
                            hasClskCookie: cookies.includes(`${sessionKey}=`),
                            hasClckCookie: cookies.includes(`${cookieKey}=`),
                            clskCookieValue: clskMatch ? clskMatch[1] : "",
                            clckCookieValue: clckMatch ? clckMatch[1] : "",
                            clckConsentCrumb: clckMatch ? (clckMatch[1].split("^")[3] || "") : "",
                            cookies
                        });
                    }
                }, false, false, true);

                setTimeout(() => resolve(null), (window as any).CONSENT_CALLBACK_TIMEOUT);
            });
        }, { sessionKey: Constant.SessionKey, cookieKey: Constant.CookieKey });

        expect(result).not.toBeNull();
        const consentResult = result as ConsentTestResult;
        expect(consentResult.consent.source).toBe(ConsentSource.APIv1);
        expect(consentResult.consent.ad_Storage).toBe(Constant.Denied);
        expect(consentResult.consent.analytics_Storage).toBe(Constant.Denied);
        // Verify cookies are deleted when consent is revoked via V1 API
        expect(consentResult.hasClskCookie).toBe(false);
        expect(consentResult.hasClckCookie).toBe(false);
        expect(consentResult.clskCookieValue).toBe("");
        expect(consentResult.clckCookieValue).toBe("");
    });

    // ========================
    // Config cookies tests
    // ========================

    interface ConfigCookieTestOptions {
        track: boolean;
        grantConsentAfterStart?: boolean;
        denyConsentAfterStart?: boolean;
    }

    interface ConfigCookieTestResult {
        containsCookieValue: boolean;
        beforeChangeContainsCookie?: boolean;
        afterChangeContainsCookie?: boolean;
    }

    /**
     * Helper to run config cookie tests with consistent setup.
     * Sets up cookie mock with marketing_id=abc123 and returns whether the cookie value appears in payloads.
     */
    async function runConfigCookieTest(page: any, options: ConfigCookieTestOptions): Promise<ConfigCookieTestResult> {
        // Set up cookie mock with initial marketing cookie before evaluating test logic
        await page.evaluate(setupCookieMock as (initialValue: string) => void, "marketing_id=abc123");

        const result = await page.evaluate((opts: ConfigCookieTestOptions) => {

            return new Promise((resolve) => {
                const payloadsBefore: string[] = [];
                const payloadsAfter: string[] = [];
                let phase = "before";

                (window as any).clarity("start", {
                    projectId: "test",
                    track: opts.track,
                    cookies: ["marketing_id"],
                    upload: (payload: string) => {
                        if (phase === "before") {
                            payloadsBefore.push(payload);
                        } else {
                            payloadsAfter.push(payload);
                        }
                    }
                });

                const hasConsentChange = opts.grantConsentAfterStart || opts.denyConsentAfterStart;
                // For denial tests, use longer delay to ensure initial upload completes before denial
                const consentChangeDelay = opts.denyConsentAfterStart
                    ? (window as any).CONSENT_CALLBACK_TIMEOUT / 2
                    : (window as any).COOKIE_SETUP_DELAY;

                if (hasConsentChange) {
                    setTimeout(() => {
                        phase = "after";
                        const adStorage = opts.grantConsentAfterStart ? "granted" : "denied";
                        const analyticsStorage = opts.grantConsentAfterStart ? "granted" : "denied";
                        (window as any).clarity("consentv2", { ad_Storage: adStorage, analytics_Storage: analyticsStorage });
                    }, consentChangeDelay);
                }

                // For denial tests, wait longer to allow for restart
                const totalTimeout = opts.denyConsentAfterStart
                    ? consentChangeDelay + (window as any).CONSENT_CALLBACK_TIMEOUT
                    : (window as any).CONSENT_CALLBACK_TIMEOUT;

                setTimeout(() => {
                    const allPayloads = [...payloadsBefore, ...payloadsAfter].join("");
                    resolve({
                        containsCookieValue: allPayloads.includes("abc123"),
                        beforeChangeContainsCookie: payloadsBefore.join("").includes("abc123"),
                        afterChangeContainsCookie: payloadsAfter.join("").includes("abc123")
                    });
                }, totalTimeout);
            });
        }, options);

        return result as ConfigCookieTestResult;
    }

    test("config cookies: track=true logs config cookies as variables", async ({ page }) => {
        const result = await runConfigCookieTest(page, { track: true });
        expect(result.containsCookieValue).toBe(true);
    });

    test("config cookies: track=false does not log config cookies", async ({ page }) => {
        const result = await runConfigCookieTest(page, { track: false });
        expect(result.containsCookieValue).toBe(false);
    });

    test("config cookies: track=false then consentv2 grants consent logs config cookies", async ({ page }) => {
        const result = await runConfigCookieTest(page, { track: false, grantConsentAfterStart: true });
        expect(result.containsCookieValue).toBe(true);
    });

    test("config cookies: track=true then consentv2 denies consent does not log cookies after restart", async ({ page }) => {
        const result = await runConfigCookieTest(page, { track: true, denyConsentAfterStart: true });
        // Before denial, cookies should be logged (track=true, implicit granted)
        expect(result.beforeChangeContainsCookie).toBe(true);
        // After restart with denied consent, cookies should NOT be logged
        expect(result.afterChangeContainsCookie).toBe(false);
    });

    for (const scenario of [
        {
            name: "catches up missing Ads consent while preserving restored Analytics consent",
            expectedReads: ["ad_storage"], expectedSource: ConsentSource.GCM, expectedAds: Constant.Granted
        },
        {
            name: "waits for a GCM update before catching up consent",
            usedUpdate: false,
            expectedReads: [], expectedSource: ConsentSource.Cookie, expectedAds: Constant.Denied
        },
        {
            name: "preserves a newer API decision during startup catch-up",
            apiDenial: true, savedAdsGrant: true,
            expectedReads: [], expectedSource: ConsentSource.APIv2, expectedAds: Constant.Denied
        },
        {
            name: "retains cookie-restored grants without a historical GCM lookup",
            savedAdsGrant: true, historicalDenials: true,
            expectedReads: [], expectedSource: ConsentSource.Cookie, expectedAds: Constant.Granted
        },
        {
            name: "retains project-default grants without a historical GCM lookup",
            noCookie: true, defaultTrack: true, historicalDenials: true,
            expectedReads: [], expectedSource: ConsentSource.Implicit, expectedAds: Constant.Granted
        },
        {
            name: "preserves full startup catch-up when Analytics is not granted",
            noCookie: true,
            expectedReads: ["analytics_storage", "ad_storage"], expectedSource: ConsentSource.GCM, expectedAds: Constant.Granted
        }
    ]) {
        test(`GCM catch-up: ${scenario.name}`, async ({ page }) => {
            const expiry = Math.ceil((Date.now() + 31536e6) / 864e5).toString(36);
            const cookie = scenario.noCookie ? "" : `_clck=returning-user^3^${expiry}^1^0^${scenario.savedAdsGrant ? 1 : 0}`;
            await page.evaluate(setupCookieMock, cookie);
            const result = await page.evaluate((options) => new Promise<{
                consent: ConsentState; reads: string[]; cookie: string;
            }>((resolve) => {
                const reads: string[] = [];
                window.google_tag_data = {
                    ics: {
                        usedUpdate: options.usedUpdate,
                        addListener: (): void => undefined,
                        getConsentState: (key: string): number => {
                            reads.push(key);
                            return options.historicalDenials || (key === "analytics_storage" && !options.noCookie) ? 2 : 1;
                        }
                    }
                };
                const clarity = (window as ConsentWindow).clarity;
                clarity("start", {
                    projectId: "test", track: options.defaultTrack, delay: 50,
                    upload: (): void => {
                        clarity("metadata", (_data: unknown, _upgrade: boolean, consent: ConsentState): void => {
                            resolve({ consent: { ...consent }, reads: [...reads], cookie: document.cookie });
                        }, false, false, true);
                    }
                });
                if (options.apiDenial) {
                    clarity("consentv2", { ad_Storage: "denied" });
                }
            }), {
                usedUpdate: scenario.usedUpdate !== false,
                defaultTrack: scenario.defaultTrack === true,
                historicalDenials: scenario.historicalDenials === true,
                noCookie: scenario.noCookie === true,
                apiDenial: scenario.apiDenial === true
            });
            expect(result.reads).toEqual(scenario.expectedReads);
            expect(result.consent).toEqual({
                source: scenario.expectedSource,
                analytics_Storage: Constant.Granted,
                ad_Storage: scenario.expectedAds
            });
            const savedAds = scenario.apiDenial || scenario.usedUpdate === false || scenario.defaultTrack ? "0" : "1";
            expect(decodeURIComponent(result.cookie).split(";")[0].split("^")[5]).toBe(savedAds);
        });
    }

    test("GCM listener: continues applying live consent changes after startup catch-up", async ({ page }) => {
        const expiry = Math.ceil((Date.now() + 31536e6) / 864e5).toString(36);
        await page.evaluate(setupCookieMock, `_clck=returning-user^3^${expiry}^1^0^1`);
        const result = await page.evaluate(() => new Promise<{
            consent: ConsentState; readsBeforeUpdate: string[]; reads: string[]; cookie: string;
        }>((resolve) => {
            const reads: string[] = [];
            let notifyGcm: () => void;
            let notified = false;
            window.google_tag_data = {
                ics: {
                    usedUpdate: true,
                    addListener: (_keys: string[], callback: () => void): void => { notifyGcm = callback; },
                    getConsentState: (key: string): number => {
                        reads.push(key);
                        return 2;
                    }
                }
            };
            const clarity = (window as ConsentWindow).clarity;
            clarity("start", {
                projectId: "test", track: false, delay: 50,
                upload: (): void => {
                    if (notified) { return; }
                    notified = true;
                    const readsBeforeUpdate = [...reads];
                    notifyGcm();
                    clarity("metadata", (_data: unknown, _upgrade: boolean, consent: ConsentState): void => {
                        resolve({ consent: { ...consent }, readsBeforeUpdate, reads: [...reads], cookie: document.cookie });
                    }, false, false, true);
                }
            });
        }));
        expect(result.readsBeforeUpdate).toEqual([]);
        expect(result.reads).toEqual(["analytics_storage", "ad_storage"]);
        expect(result.consent).toEqual({
            source: ConsentSource.GCM,
            analytics_Storage: Constant.Denied,
            ad_Storage: Constant.Denied
        });
        expect(result.cookie).not.toContain("_clck=");
        expect(result.cookie).not.toContain("_clsk=");
    });

    test("GCM error handling: handles misconfigured GTM gracefully", async ({ page }) => {
        await page.evaluate(setupCookieMock as () => void);

        const result = await page.evaluate(({ clarityJs }) => {
            return new Promise<{ errorWasThrown: boolean }>((resolve) => {
                let errorWasThrown = false;

                // Mock GTM with misconfigured consent state
                (window as any).google_tag_data = {
                    ics: {
                        addListener: function(_events: string[], callback: () => void) {
                            setTimeout(() => callback(), 100);
                        },
                        // getConsentState throws error due to uninitialized internal state
                        getConsentState: function() {
                            errorWasThrown = true;
                            throw new TypeError("Cannot read properties of undefined (reading 'usedContainerScopedDefaults')");
                        }
                    }
                };

                // Load and execute Clarity
                eval(clarityJs);

                // Start Clarity with track=true
                (window as any).clarity("start", {
                    projectId: "test",
                    track: true,
                    upload: false
                });

                // Wait for callback to be triggered and error to be thrown
                setTimeout(() => {
                    resolve({
                        errorWasThrown
                    });
                }, 500);
            });
        }, { clarityJs: readFileSync(clarityJsPath, "utf-8") });

        // Verify error was thrown and handled gracefully (test success proves it was caught)
        expect(result.errorWasThrown).toBe(true);
    });
});
