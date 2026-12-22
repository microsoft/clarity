import { expect, Page, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Token } from "../types/data";

const source = readFileSync(resolve(__dirname, "../build/dynamic/clarity.webmcptools.js"), "utf8");
const origin = "https://webmcp.test";
const ATTRIBUTES = "[toolname],[tooldescription],[toolautosubmit],[data-clarity-webmcp],[toolparamdescription]";
const HOST = "webmcp.test";
const SEARCH = { n: "search_books", d: "Search the book catalog.", f: "form.search", i: [["q", 0, "Search keywords"]] };
const SEARCH_FORM = `<form class="search"><input name="q"><button>Go</button></form>`;

interface Fixture {
  records: Token[][];
  stops: (() => void)[];
  queries: number;
  observers: Map<MutationObserver, Node[]>;
}

declare global {
  interface Window {
    fixture: Fixture;
  }
}

function encodeRules(rules: unknown): string {
  return Buffer.from(JSON.stringify(rules)).toString("base64url");
}

async function setup(page: Page, body: string, path: string = "/contact", head: string = ""): Promise<void> {
  await page.clock.install();
  await page.route(`${origin}/**`, route => new URL(route.request().url()).pathname === "/clarity.webmcptools.js"
    ? route.fulfill({ contentType: "text/javascript", body: source })
    : route.fulfill({ contentType: "text/html", body: `<!doctype html><html><head>${head}</head><body>${body}</body></html>` }));
  await page.addInitScript(() => {
    const fixture: Fixture = window.fixture = { records: [], stops: [], queries: 0, observers: new Map() };
    for (const prototype of [Document.prototype, Element.prototype]) {
      const query = prototype.querySelectorAll;
      prototype.querySelectorAll = function (this: ParentNode, selectors: string): NodeListOf<Element> {
        fixture.queries++;
        return query.call(this, selectors);
      } as typeof query;
    }
    const observe = MutationObserver.prototype.observe;
    const disconnect = MutationObserver.prototype.disconnect;
    MutationObserver.prototype.observe = function (this: MutationObserver, target: Node, options?: MutationObserverInit): void {
      // Playwright's injected script observes the document itself; the module only observes elements.
      if (target !== document) { fixture.observers.set(this, (fixture.observers.get(this) || []).concat(target)); }
      observe.call(this, target, options);
    };
    MutationObserver.prototype.disconnect = function (this: MutationObserver): void {
      fixture.observers.delete(this);
      disconnect.call(this);
    };
    Object.defineProperty(window, "clarity", {
      value(command: string, argument: Token[] | ((...args: unknown[]) => void)): number | ((...args: unknown[]) => void) | undefined {
        if (command === "time") { return 250; }
        if (command === "register" && typeof argument === "function") { fixture.stops.push(argument); return undefined; }
        if (command === "measure" && typeof argument === "function") { return argument; }
        if (command === "queue" && Array.isArray(argument)) {
          fixture.records.push(JSON.parse(JSON.stringify(argument)));
          return undefined;
        }
        throw new Error(`Unsupported fixture Clarity command: ${command}`);
      },
    });
  });
  await page.goto(`${origin}${path}`);
}

async function load(page: Page, rules?: unknown, fragment?: string): Promise<void> {
  const hash = fragment !== undefined ? `#${fragment}` : rules !== undefined ? `#${encodeRules(rules)}` : "";
  await page.addScriptTag({ url: `${origin}/clarity.webmcptools.js${hash}` });
}

// Outcome records and per-page summary records (record kind 8) are returned separately.
interface State { records: Token[][]; summaries: Token[][]; queries: number; observers: number; body: number; stops: number }

function state(page: Page): Promise<State> {
  return page.evaluate(() => {
    const f = window.fixture;
    const targets = Array.from(f.observers.values());
    return {
      records: f.records.filter(r => r[2] !== 8),
      summaries: f.records.filter(r => r[2] === 8),
      queries: f.queries,
      observers: f.observers.size,
      body: targets.filter(list => list.indexOf(document.body) >= 0).length,
      stops: f.stops.length,
    };
  });
}

function annotated(page: Page): Promise<string[]> {
  return page.evaluate(() => Array.from(document.querySelectorAll("form[data-clarity-webmcp]")).map(form => form.id));
}

let browserOutput: string[];
test.beforeEach(({ page }) => {
  browserOutput = [];
  page.on("console", message => browserOutput.push(message.text()));
  page.on("pageerror", error => browserOutput.push(error.message));
});
test.afterEach(() => {
  expect(browserOutput).toEqual([]);
});

test("(a) a non-matching URL does no DOM work", async ({ page }) => {
  await setup(page, SEARCH_FORM, "/about/");
  await load(page, { v: 1, h: HOST, t: [{ ...SEARCH, u: ["/contact", "/support/*"] }] });

  expect(await state(page)).toEqual({ records: [], summaries: [], queries: 0, observers: 0, body: 0, stops: 0 });
});

for (const [name, fragment] of [["missing", undefined], ["empty", ""], ["invalid base64", "%%%"], ["non-JSON", "bm90IGpzb24"],
  ["unknown version", encodeRules({ v: 2, h: HOST, t: [SEARCH] })],
  ["invalid rule", encodeRules({ v: 1, h: HOST, t: [{ ...SEARCH, i: [] }] })],
  ["invalid required flag", encodeRules({ v: 1, h: HOST, t: [{ ...SEARCH, i: [["q", 2]] }] })],
  ["missing host", encodeRules({ v: 1, t: [SEARCH] })], ["other host", encodeRules({ v: 1, h: "shop.webmcp.test", t: [SEARCH] })]]) {
  test(`(b) a ${name} fragment does no DOM work and records nothing`, async ({ page }) => {
    await setup(page, SEARCH_FORM);
    await load(page, undefined, fragment);

    expect(await state(page)).toEqual({ records: [], summaries: [], queries: 0, observers: 0, body: 0, stops: 0 });
    expect(await page.evaluate(selector => document.querySelectorAll(selector).length, ATTRIBUTES)).toBe(0);
  });
}

test("annotates a matching form with every WebMCP attribute", async ({ page }) => {
  await setup(page, `<form id="s" class="search"><input name="q"><label><input type="radio" name="t" value="a">a</label>`
    + `<input type="radio" name="t" value="b"></form>`, "/Support/Help/");
  await load(page, { v: 1, h: HOST, t: [{ ...SEARCH, u: ["/support/*"], i: [["q", 0, "Search keywords"], ["t", 0, "Type"]] }] });

  const form = await page.evaluate(() => {
    const element = document.getElementById("s");
    const radios = element.querySelectorAll("[name=t]");
    return {
      attributes: ["toolname", "tooldescription", "toolautosubmit", "data-clarity-webmcp"].map(name => element.getAttribute(name)),
      query: element.querySelector("[name=q]").getAttribute("toolparamdescription"),
      radios: [radios[0].getAttribute("toolparamdescription"), radios[1].getAttribute("toolparamdescription")],
    };
  });
  expect(form).toEqual({
    attributes: ["search_books", "Search the book catalog.", "", "1"],
    query: "Search keywords",
    radios: ["Type", null],
  });
  expect((await state(page)).records).toEqual([[250, 55, 1, "search_books"]]);
});

test("(c) a form inserted at +2s is annotated and the observer disconnects at the deadline", async ({ page }) => {
  await setup(page, "<main></main>");
  await load(page, { v: 1, h: HOST, t: [SEARCH] });
  expect((await state(page)).body).toBe(1);

  await page.clock.runFor(2000);
  await page.evaluate(form => document.querySelector("main").insertAdjacentHTML("beforeend", form), SEARCH_FORM.replace("<form", `<form id="late"`));
  await page.clock.runFor(200);
  expect(await annotated(page)).toEqual(["late"]);
  expect((await state(page)).records).toEqual([[250, 55, 1, "search_books"]]);

  await page.clock.runFor(10000);
  const after = await state(page);
  expect(after.body).toBe(0);
  expect(after.records).toEqual([[250, 55, 1, "search_books"]]);
});

test("a missing form records ToolNotFound at the deadline, without waiting for a click", async ({ page }) => {
  await setup(page, "<main></main>");
  await load(page, { v: 1, h: HOST, t: [SEARCH] });

  await page.clock.runFor(10100);
  expect(await state(page)).toMatchObject({ records: [[250, 55, 3, "search_books"]], body: 0 });
  await page.mouse.click(1, 1);
  expect((await state(page)).body).toBe(1);
  await page.clock.runFor(5100);
  expect(await state(page)).toMatchObject({ records: [[250, 55, 3, "search_books"]], body: 0 });
});

for (const delay of [0, 1000]) {
  test(`a hidden modal form revealed ${delay} ms after a click records ToolNotFound then ToolAnnotated`, async ({ page }) => {
    await setup(page, `<div id="modal" hidden>${SEARCH_FORM.replace("<form", `<form id="modal-form"`)}</div>`);
    await page.evaluate(wait => document.addEventListener("click", () => {
      const reveal = (): void => document.getElementById("modal").removeAttribute("hidden");
      if (wait) { setTimeout(reveal, wait); } else { reveal(); }
    }), delay);
    await load(page, { v: 1, h: HOST, t: [SEARCH] });

    await page.clock.runFor(10100);
    expect(await annotated(page)).toEqual([]);
    await page.mouse.click(1, 1);
    await page.clock.runFor(5100);

    expect(await annotated(page)).toEqual(["modal-form"]);
    expect(await state(page)).toMatchObject({ records: [[250, 55, 3, "search_books"], [250, 55, 1, "search_books"]], body: 0 });
  });
}

test("(d) a form replaced by a framework re-mount is annotated again", async ({ page }) => {
  await setup(page, SEARCH_FORM.replace("<form", `<form id="first"`));
  await load(page, { v: 1, h: HOST, t: [SEARCH] });
  expect(await annotated(page)).toEqual(["first"]);

  await page.evaluate(form => {
    const container = document.createElement("div");
    container.innerHTML = form;
    document.getElementById("first").replaceWith(container.firstElementChild);
  }, SEARCH_FORM.replace("<form", `<form id="second"`));
  await page.clock.runFor(200);

  expect(await annotated(page)).toEqual(["second"]);
  expect((await state(page)).records).toEqual([[250, 55, 1, "search_books"]]);
});

for (const [name, change, expected] of [
  ["stripped attribute withdraws the tool with ToolFrameworkConflict", `form.removeAttribute("toolname")`, 5],
  ["added unlisted control withdraws the tool with ToolDrift", `form.insertAdjacentHTML("afterbegin", "<input name=extra>")`, 4],
  ["changed required flag withdraws the tool with ToolDrift", `form.querySelector("[name=q]").required = true`, 4],
]) {
  test(`(e) an annotated form's ${name}, without repair`, async ({ page }) => {
    await setup(page, SEARCH_FORM.replace("<form", `<form id="s"`));
    await load(page, { v: 1, h: HOST, t: [SEARCH] });

    await page.evaluate(script => new Function("form", script)(document.getElementById("s")), change);

    expect(await page.evaluate(selector => document.querySelectorAll(selector).length, ATTRIBUTES)).toBe(0);
    expect(await state(page)).toMatchObject({ records: [[250, 55, 1, "search_books"], [250, 55, expected, "search_books"]], observers: 1 });
  });
}

test("(e) an unrelated change inside an annotated form keeps the tool", async ({ page }) => {
  await setup(page, SEARCH_FORM.replace("<form", `<form id="s"`));
  await load(page, { v: 1, h: HOST, t: [SEARCH] });

  await page.evaluate(() => document.getElementById("s").insertAdjacentHTML("beforeend", "<span>No results</span>"));

  expect(await annotated(page)).toEqual(["s"]);
  expect((await state(page)).records).toEqual([[250, 55, 1, "search_books"]]);
});

test("(f) a form with a native toolname is left untouched", async ({ page }) => {
  await setup(page, SEARCH_FORM.replace("<form", `<form id="s" toolname="site_search"`));
  await load(page, { v: 1, h: HOST, t: [SEARCH] });

  expect(await page.evaluate(() => document.getElementById("s").outerHTML)).toBe(
    `<form id="s" toolname="site_search" class="search"><input name="q"><button>Go</button></form>`);
  expect((await state(page)).records).toEqual([[250, 55, 2, "search_books"]]);
});

test("(g) several verified forms annotate none and record ToolAmbiguous", async ({ page }) => {
  await setup(page, ["header", "mobile", "sidebar"].map(id => SEARCH_FORM.replace("<form", `<form id="${id}"`)).join(""));
  await load(page, { v: 1, h: HOST, t: [SEARCH] });

  expect(await annotated(page)).toEqual([]);
  expect((await state(page)).records).toEqual([[250, 55, 7, "search_books"]]);
});

test("(g) hidden inputs and buttons need not be listed", async ({ page }) => {
  await setup(page, `<form id="s" class="search"><input type="hidden" name="token" value="1"><input name="q">`
    + `<button name="go">Go</button><input type="submit" name="send"></form>`);
  await load(page, { v: 1, h: HOST, t: [SEARCH] });

  expect(await annotated(page)).toEqual(["s"]);
});

for (const [name, body] of [
  ["missing input", `<form class="search"><input name="query"></form>`],
  ["unlisted required field", `<form class="search"><input name="q"><input name="company" required></form>`],
  ["duplicate non-group input", `<form class="search"><input name="q"><input name="q"></form>`],
  ["unlisted optional control", `<form class="search"><input name="q"><input name="extra"></form>`],
  ["required flag mismatch", `<form class="search"><input name="q" required></form>`],
]) {
  test(`(h) a drifted form (${name}) is not annotated and records ToolDrift`, async ({ page }) => {
    await setup(page, body);
    await load(page, { v: 1, h: HOST, t: [SEARCH] });

    expect(await page.evaluate(selector => document.querySelectorAll(selector).length, ATTRIBUTES)).toBe(0);
    expect((await state(page)).records).toEqual([[250, 55, 4, "search_books"]]);
  });
}

test("an invalid selector records ToolInvalidSelector", async ({ page }) => {
  await setup(page, SEARCH_FORM);
  await load(page, { v: 1, h: HOST, t: [{ ...SEARCH, f: "form[role=search]]" }] });

  expect((await state(page)).records).toEqual([[250, 55, 6, "search_books"]]);
});

test("(i) stop disconnects every observer and removes every attribute Clarity added", async ({ page }) => {
  await setup(page, SEARCH_FORM + `<form toolname="site_tool"></form>`);
  await load(page, { v: 1, h: HOST, t: [SEARCH] });
  expect(await page.evaluate(selector => document.querySelectorAll(selector).length, ATTRIBUTES)).toBe(3);
  expect((await state(page)).observers).toBe(2);

  await page.evaluate(() => window.fixture.stops.splice(0).forEach(stop => stop()));

  expect((await state(page)).observers).toBe(0);
  expect(await page.evaluate(selector => Array.from(document.querySelectorAll(selector)).map(e => e.outerHTML), ATTRIBUTES))
    .toEqual([`<form toolname="site_tool"></form>`]);
  await page.clock.runFor(20000);
  expect((await state(page)).records).toEqual([[250, 55, 1, "search_books"]]);
});

test("(j) a second execution after restart reaches the same end state", async ({ page }) => {
  await setup(page, SEARCH_FORM);
  const rules = { v: 1, h: HOST, t: [SEARCH] };
  await load(page, rules);
  const first = await page.evaluate(() => document.body.innerHTML);
  const firstState = await state(page);

  await page.evaluate(() => window.fixture.stops.splice(0).forEach(stop => stop()));
  await load(page, rules);

  expect(await page.evaluate(() => document.body.innerHTML)).toBe(first);
  const secondState = await state(page);
  expect(secondState.observers).toBe(firstState.observers);
  expect(secondState.stops).toBe(1);
  expect(secondState.records).toEqual([[250, 55, 1, "search_books"], [250, 55, 1, "search_books"]]);
});

test("a module that runs before document.body exists annotates once the page loads", async ({ page }) => {
  await setup(page, SEARCH_FORM.replace("<form", `<form id="s"`), "/contact",
    `<script src="${origin}/clarity.webmcptools.js#${encodeRules({ v: 1, h: HOST, t: [SEARCH] })}"></script>`);

  expect(await annotated(page)).toEqual(["s"]);
  expect(await state(page)).toMatchObject({ records: [[250, 55, 1, "search_books"]], body: 1 });
});

test("a form revealed without node insertion before the deadline is annotated at the deadline", async ({ page }) => {
  await setup(page, `<div id="panel" hidden>${SEARCH_FORM.replace("<form", `<form id="s"`)}</div>`);
  await load(page, { v: 1, h: HOST, t: [SEARCH] });

  await page.clock.runFor(5000);
  await page.evaluate(() => document.getElementById("panel").removeAttribute("hidden"));
  await page.clock.runFor(5100);

  expect(await annotated(page)).toEqual(["s"]);
  expect((await state(page)).records).toEqual([[250, 55, 1, "search_books"]]);
});

test("stop restores site-owned attribute values and leaves untouched attributes in place", async ({ page }) => {
  const form = `<form id="s" class="search" tooldescription="Site description" toolautosubmit="">`
    + `<input name="q" toolparamdescription="Site keywords"><button>Go</button></form>`;
  await setup(page, form);
  await load(page, { v: 1, h: HOST, t: [SEARCH] });
  expect(await page.evaluate(() => document.getElementById("s").getAttribute("tooldescription"))).toBe("Search the book catalog.");

  await page.evaluate(() => window.fixture.stops.splice(0).forEach(stop => stop()));

  expect(await page.evaluate(() => document.getElementById("s").outerHTML)).toBe(form);
});

for (const [name, outside, expected] of [
  ["annotates a form whose input is associated through the form attribute", `<input name="q" form="s">`, 1],
  ["records ToolDrift for an unlisted required control associated through the form attribute",
    `<input name="q" form="s"><input name="company" form="s" required>`, 4],
]) {
  test(`${name}`, async ({ page }) => {
    await setup(page, `<form id="s" class="search"><button>Go</button></form>${outside}`);
    await load(page, { v: 1, h: HOST, t: [SEARCH] });

    expect((await state(page)).records).toEqual([[250, 55, expected, "search_books"]]);
    expect(await page.evaluate(() => document.querySelector("input[name=q]").getAttribute("toolparamdescription")))
      .toBe(expected === 1 ? "Search keywords" : null);
  });
}

const CONTRACT = { ...SEARCH, a: "/find", m: "post", i: [["q", 0, "Search keywords", "search", 0]] };
const CONTRACT_FORM = `<form id="s" class="search" method="post" action="/find?x=1"><input name="q" type="search"><button>Go</button></form>`;

for (const [name, form, rule, expected] of [
  ["annotates a form matching the observed method, action, type and multiple", CONTRACT_FORM, CONTRACT, 1],
  ["ignores controls named method or action when reading the form's own attributes",
    CONTRACT_FORM.replace("<button>", `<input type="hidden" name="method"><input type="hidden" name="action"><button>`), CONTRACT, 1],
  ["records ToolDrift for a different method", CONTRACT_FORM.replace(`method="post"`, ""), CONTRACT, 4],
  ["records ToolDrift for a different action path", CONTRACT_FORM.replace("/find", "/other"), CONTRACT, 4],
  ["skips the action check for a form without an action, which posts to the current page",
    CONTRACT_FORM.replace(` action="/find?x=1"`, ""), CONTRACT, 1],
  ["skips the action check for a relative action, which resolves against the current page",
    CONTRACT_FORM.replace("/find?x=1", "other"), CONTRACT, 1],
  ["records ToolDrift for a different input type", CONTRACT_FORM.replace(`type="search"`, `type="email"`), CONTRACT, 4],
  ["records ToolDrift for a different multiple state", CONTRACT_FORM.replace("<input name=\"q\" type=\"search\">", `<select name="q"></select>`),
    { ...CONTRACT, i: [["q", 0, "", "select", 1]] }, 4],
  ["annotates a select whose multiple state matches", CONTRACT_FORM.replace("<input name=\"q\" type=\"search\">", `<select name="q" multiple></select>`),
    { ...CONTRACT, i: [["q", 0, "", "select", 1]] }, 1],
] as [string, string, unknown, number][]) {
  test(`${name}`, async ({ page }) => {
    await setup(page, form);
    await load(page, { v: 1, h: HOST, t: [rule] });

    expect((await state(page)).records).toEqual([[250, 55, expected, "search_books"]]);
  });
}

for (const [name, change] of [
  ["changed method", `form.setAttribute("method", "get")`],
  ["changed action", `form.setAttribute("action", "/other")`],
  ["changed multiple state", `form.querySelector("[name=q]").multiple = true`],
]) {
  test(`an annotated form's ${name} withdraws the tool with ToolDrift`, async ({ page }) => {
    await setup(page, CONTRACT_FORM);
    await load(page, { v: 1, h: HOST, t: [CONTRACT] });

    await page.evaluate(script => new Function("form", script)(document.getElementById("s")), change);

    expect(await annotated(page)).toEqual([]);
    expect((await state(page)).records).toEqual([[250, 55, 1, "search_books"], [250, 55, 4, "search_books"]]);
  });
}

test("a structural change while the annotated form is hidden withdraws the tool with ToolDrift", async ({ page }) => {
  await setup(page, `<div id="modal">${SEARCH_FORM.replace("<form", `<form id="s"`)}</div>`);
  await load(page, { v: 1, h: HOST, t: [SEARCH] });
  expect(await annotated(page)).toEqual(["s"]);

  await page.evaluate(() => document.getElementById("modal").setAttribute("hidden", ""));
  await page.evaluate(() => document.getElementById("s").insertAdjacentHTML("afterbegin", "<input name=company required>"));
  await page.evaluate(() => document.getElementById("modal").removeAttribute("hidden"));
  await page.clock.runFor(200);

  expect(await annotated(page)).toEqual([]);
  expect((await state(page)).records).toEqual([[250, 55, 1, "search_books"], [250, 55, 4, "search_books"]]);
});

test("a Clarity attribute rewritten while the form is hidden withdraws the tool with ToolFrameworkConflict", async ({ page }) => {
  await setup(page, `<div id="modal">${SEARCH_FORM.replace("<form", `<form id="s"`)}</div>`);
  await load(page, { v: 1, h: HOST, t: [SEARCH] });
  expect(await annotated(page)).toEqual(["s"]);

  await page.evaluate(() => document.getElementById("modal").setAttribute("hidden", ""));
  await page.evaluate(() => document.getElementById("s").setAttribute("tooldescription", "site value"));
  await page.evaluate(() => document.getElementById("modal").removeAttribute("hidden"));
  await page.clock.runFor(200);

  expect(await annotated(page)).toEqual([]);
  expect((await state(page)).records).toEqual([[250, 55, 1, "search_books"], [250, 55, 5, "search_books"]]);
});

test("a named fieldset need not be listed", async ({ page }) => {
  await setup(page, `<form id="s" class="search"><fieldset name="group"><input name="q"></fieldset><button>Go</button></form>`);
  await load(page, { v: 1, h: HOST, t: [SEARCH] });

  expect(await annotated(page)).toEqual(["s"]);
});

test("a described control replaced by a new node of the same name withdraws the tool with ToolDrift", async ({ page }) => {
  await setup(page, SEARCH_FORM.replace("<form", `<form id="s"`));
  await load(page, { v: 1, h: HOST, t: [SEARCH] });

  await page.evaluate(() => {
    const input = document.createElement("input");
    input.name = "q";
    document.querySelector("#s [name=q]").replaceWith(input);
  });

  expect(await annotated(page)).toEqual([]);
  expect((await state(page)).records).toEqual([[250, 55, 1, "search_books"], [250, 55, 4, "search_books"]]);
});

test("a text-only change inside an annotated form does not re-verify it", async ({ page }) => {
  // The unlisted input becomes visible through a style change, which the guard does not observe, so only a re-verify would see it.
  await setup(page, `<form id="s" class="search"><input name="q"><input name="extra" style="display:none"><span id="hint"></span>`
    + `<button>Go</button></form>`);
  await load(page, { v: 1, h: HOST, t: [SEARCH] });

  await page.evaluate(() => (document.querySelector("[name=extra]") as HTMLElement).style.display = "");
  await page.evaluate(() => document.getElementById("hint").textContent = "3 characters left");

  expect(await annotated(page)).toEqual(["s"]);
  expect((await state(page)).records).toEqual([[250, 55, 1, "search_books"]]);
});

test("sends one cost summary when the module settles at the deadline", async ({ page }) => {
  await setup(page, SEARCH_FORM);
  await load(page, { v: 1, h: HOST, t: [SEARCH] });
  expect((await state(page)).summaries).toEqual([]);

  await page.clock.runFor(10100);
  await page.evaluate(() => window.fixture.stops.splice(0).forEach(stop => stop()));

  const summaries = (await state(page)).summaries;
  expect(summaries).toHaveLength(1);
  const summary = summaries[0];
  // [time, Event.WebMcpTools, Summary, duration, checks (load + deadline), observers (body + guard), annotated, mutations, nodes]
  expect(summary.slice(0, 3)).toEqual([250, 55, 8]);
  expect(summary[3]).toBeGreaterThanOrEqual(0);
  expect(summary.slice(4)).toEqual([2, 2, 1, 0, 0]);
});

test("waits for the click re-arm window before summarizing, and summarizes on stop", async ({ page }) => {
  await setup(page, "<main></main>");
  await load(page, { v: 1, h: HOST, t: [SEARCH] });

  await page.clock.runFor(10100);
  expect(await state(page)).toMatchObject({ records: [[250, 55, 3, "search_books"]], summaries: [] });

  await page.evaluate(() => window.fixture.stops.splice(0).forEach(stop => stop()));
  const summaries = (await state(page)).summaries;
  expect(summaries).toHaveLength(1);
  expect(summaries[0].slice(4)).toEqual([2, 1, 0, 0, 0]);
});

test("the page observer disconnects after five mutation callbacks and the deadline check still runs", async ({ page }) => {
  await setup(page, "<main></main>");
  await load(page, { v: 1, h: HOST, t: [SEARCH] });

  for (let i = 0; i < 5; i++) {
    await page.evaluate(() => document.querySelector("main").appendChild(document.createElement("p")));
  }
  expect((await state(page)).body).toBe(0);

  await page.evaluate(form => document.querySelector("main").insertAdjacentHTML("beforeend", form), SEARCH_FORM.replace("<form", `<form id="late"`));
  await page.clock.runFor(200);
  expect(await annotated(page)).toEqual([]);

  await page.clock.runFor(10000);
  expect(await annotated(page)).toEqual(["late"]);
  const after = await state(page);
  expect(after.records).toEqual([[250, 55, 1, "search_books"]]);
  // checks (start + deadline), observers (body + guard), annotated, mutations, nodes
  expect(after.summaries[0].slice(4)).toEqual([2, 2, 1, 5, 5]);
});

test("the module stops and removes its attributes once its work exceeds the time budget", async ({ page }) => {
  await setup(page, SEARCH_FORM.replace("<form", `<form id="s"`));
  await load(page, { v: 1, h: HOST, t: [SEARCH] });
  expect(await annotated(page)).toEqual(["s"]);

  // Each wrapped callback now appears to take 30 ms; the second one passes the 50 ms budget.
  await page.evaluate(() => { let now = 0; performance.now = (): number => (now += 30); });
  await page.evaluate(() => document.body.appendChild(document.createElement("p")));
  expect(await annotated(page)).toEqual(["s"]);
  await page.evaluate(() => document.body.appendChild(document.createElement("p")));

  expect(await annotated(page)).toEqual([]);
  expect(await page.evaluate(selector => document.querySelectorAll(selector).length, ATTRIBUTES)).toBe(0);
  const after = await state(page);
  expect(after.observers).toBe(0);
  expect(after.summaries).toHaveLength(1);
  expect(after.summaries[0][3]).toBeGreaterThan(50);
});

test("the summary counts only tools still annotated when it is sent", async ({ page }) => {
  await setup(page, SEARCH_FORM.replace("<form", `<form id="s"`));
  await load(page, { v: 1, h: HOST, t: [SEARCH] });

  await page.evaluate(() => document.getElementById("s").removeAttribute("toolname"));
  await page.clock.runFor(10100);

  const summaries = (await state(page)).summaries;
  expect(summaries).toHaveLength(1);
  expect(summaries[0][6]).toBe(0);
});