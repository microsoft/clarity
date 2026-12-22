import { ToolInput, ToolOutcome, ToolRecord, ToolRule, ToolRules } from "@clarity-types/webmcp";
import { encode } from "./encode";

const enum Setting {
  Version = 1,
  MaxNameLength = 128, // Same limit as the passive WebMCP module.
  Debounce = 150,
  // Hard budgets per page, including the click re-arm window.
  MaxChecks = 10,
  MaxMutations = 5,
  MaxDuration = 50,
  Deadline = 10000,
  Rearm = 5000,
}

interface Tool {
  rule: ToolRule;
  decided: boolean;
  missing: boolean;
  closed: boolean;
  form: HTMLFormElement;
  fields: Element[];
  guard: MutationObserver;
}

const MARKER = "data-clarity-webmcp";
const PARAM = "toolparamdescription";
// Changes to these attributes, or to the form's children, re-verify an annotated form.
const GUARDED = ["name", "type", "required", "multiple", "form", "method", "action", "toolname", "tooldescription", "toolautosubmit", MARKER, PARAM];
// Attributes that change a form's structure; Clarity's own attributes only signal a conflict.
const STRUCTURAL = ["name", "type", "required", "multiple", "form", "method", "action"];
const UNLISTED = ["hidden", "button", "submit", "reset", "image"];

// Rules travel in this script's URL fragment, which is only readable while the script first executes.
const source = typeof document !== "undefined" && document.currentScript ? (document.currentScript as HTMLScriptElement).src : "";
let initialized = false;

function start(): void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return;
  }

  const clarity = (window as any).clarity;

  if (initialized || typeof clarity !== "function") {
    return;
  }

  const tools = parse(source);
  if (tools.length === 0) {
    return;
  }

  // Elements Clarity changed, each with the original value (null if absent) of every attribute it changed.
  const marked: Element[] = [];
  const originals: { [name: string]: string }[] = [];
  const onMutation = wrap(mutated);
  const onCheck = wrap(check);
  const onLoad = wrap(loaded);
  const onExpire = wrap(expired);
  const onClick = wrap(clicked);
  let measured: (fn: (value: unknown) => void, value: unknown) => void;
  let observer: MutationObserver = null;
  let debounce: number = null;
  let deadline: number = null;
  let checks = 0;
  let rearmed = false;
  // Per-page cost summary: milliseconds of module work, observers created, body mutation callbacks, and added elements inspected.
  let duration = 0;
  let observers = 0;
  let mutations = 0;
  let nodes = 0;
  let summarized = false;

  const started = performance.now();
  try {
    measured = clarity("measure", (fn: (value: unknown) => void, value: unknown): void => fn(value));
    if (typeof measured !== "function") { return; }

    clarity("register", stop);
    initialized = true;

    observe();
    check();
    if (initialized) {
      if (document.readyState === "complete") { loaded(); } else { window.addEventListener("load", onLoad); }
    }
  } catch {
    stop();
  }
  spent(performance.now() - started);

  function wrap<T>(fn: (value: T) => void): (value: T) => void {
    return (value: T): void => {
      const begin = performance.now();
      try {
        measured(fn, value);
      } catch {
        stop();
      }
      spent(performance.now() - begin);
    };
  }

  // Past the time budget the module stops entirely: observers disconnect and Clarity's attributes are removed.
  function spent(ms: number): void {
    duration += ms;
    if (duration > Setting.MaxDuration && initialized) { stop(); }
  }

  function observe(): void {
    if (document.body && checks < Setting.MaxChecks && mutations < Setting.MaxMutations) {
      observers++;
      observer = new MutationObserver(onMutation);
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  // Stops watching the page; a check already scheduled still runs.
  function unobserve(): void {
    if (observer) { observer.disconnect(); }
    observer = null;
  }

  function disconnect(): void {
    unobserve();
    window.clearTimeout(debounce);
    debounce = null;
  }

  function mutated(records: MutationRecord[]): void {
    if (++mutations >= Setting.MaxMutations) { unobserve(); }
    for (let i = 0; i < records.length; i++) {
      const added = records[i].addedNodes;
      for (let j = 0; j < added.length; j++) {
        const node = added[j];
        if (!(node instanceof Element)) { continue; }
        nodes++;
        // An element without children cannot contain a form.
        if (node.tagName === "FORM" || (node.firstElementChild && node.querySelector("form"))) {
          window.clearTimeout(debounce);
          debounce = window.setTimeout(onCheck, Setting.Debounce);
          return;
        }
      }
    }
  }

  function check(): void {
    debounce = null;
    if (checks >= Setting.MaxChecks) { return; }
    checks++;
    for (let i = 0; i < tools.length; i++) {
      evaluate(tools[i]);
    }
    if (checks >= Setting.MaxChecks) { disconnect(); }
  }

  function evaluate(tool: Tool): void {
    if (tool.closed || (tool.form && tool.form.isConnected)) { return; }

    let forms: NodeListOf<Element>;
    try {
      forms = document.querySelectorAll(tool.rule.f);
    } catch {
      return close(tool, ToolRecord.InvalidSelector);
    }

    const candidates: HTMLFormElement[] = [];
    for (let i = 0; i < forms.length; i++) {
      const form = forms[i];
      if (!(form instanceof HTMLFormElement) || claimed(tool, form)) { continue; }
      if (form.hasAttribute("toolname") && !form.hasAttribute(MARKER)) {
        return close(tool, ToolRecord.NativePresent);
      }
      candidates.push(form);
    }

    let seen = false;
    let passed = 0;
    let match: HTMLFormElement = null;
    let matchFields: Element[] = null;
    for (let i = 0; i < candidates.length; i++) {
      if (!visible(candidates[i], true)) { continue; }
      seen = true;
      const fields = verify(candidates[i], tool.rule);
      if (fields && passed++ === 0) {
        match = candidates[i];
        matchFields = fields;
      }
    }
    if (passed === 1) { return annotate(tool, match, matchFields); }

    // A tool that was annotated earlier waits for its re-mounted form instead of recording a second outcome.
    if (seen && !tool.decided) { close(tool, passed > 1 ? ToolRecord.Ambiguous : ToolRecord.Drift); }
  }

  function claimed(tool: Tool, form: HTMLFormElement): boolean {
    for (let i = 0; i < tools.length; i++) {
      if (tools[i] !== tool && tools[i].form === form) { return true; }
    }
    return false;
  }

  function annotate(tool: Tool, form: HTMLFormElement, fields: Element[]): void {
    if (tool.guard) { tool.guard.disconnect(); }
    tool.form = form;
    tool.fields = fields;
    apply(tool);
    observers++;
    tool.guard = new MutationObserver(wrap((records: MutationRecord[]): void => guarded(tool, records)));
    tool.guard.observe(form, { childList: true, subtree: true, attributes: true, attributeFilter: GUARDED });
    for (let i = 0; i < fields.length; i++) {
      // Controls associated through the form attribute live outside the form's subtree.
      if (fields[i] && !form.contains(fields[i])) { tool.guard.observe(fields[i], { attributes: true, attributeFilter: GUARDED }); }
    }
    if (!tool.decided || tool.missing) {
      tool.missing = false;
      record(tool, ToolRecord.Annotated);
    }
  }

  function apply(tool: Tool): void {
    const rule = tool.rule;
    set(tool.form, "toolname", rule.n);
    set(tool.form, "tooldescription", rule.d);
    set(tool.form, "toolautosubmit", "");
    set(tool.form, MARKER, "1");
    for (let i = 0; i < tool.fields.length; i++) {
      if (tool.fields[i]) { set(tool.fields[i], PARAM, rule.i[i][2]); }
    }
    // Mutation callbacks are asynchronous, so drop the records of our own writes here.
    if (tool.guard) { tool.guard.takeRecords(); }
  }

  function set(element: Element, name: string, value: string): void {
    if (element.getAttribute(name) !== value) {
      let index = marked.indexOf(element);
      if (index < 0) { index = marked.push(element) - 1; originals.push({}); }
      if (!originals[index].hasOwnProperty(name)) { originals[index][name] = element.getAttribute(name); }
      element.setAttribute(name, value);
    }
  }

  // Fails closed without repair: any external change that removes our attributes or breaks the fingerprint withdraws the tool.
  function guarded(tool: Tool, records: MutationRecord[]): void {
    // Text-only changes, such as validation messages or character counters, cannot change the form's structure.
    const changes = records.concat(tool.guard.takeRecords()).filter((change: MutationRecord): boolean => change.type !== "childList"
      || hasElement(change.addedNodes) || hasElement(change.removedNodes));
    if (tool.closed || changes.length === 0) { return; }

    // A hidden or detached form cannot be verified, and nothing re-verifies it later, so a structural change withdraws it.
    if (!tool.form.isConnected || !visible(tool.form, true)) {
      if (!intact(tool)) { return withdraw(tool, ToolRecord.FrameworkConflict); }
      if (changes.some((change: MutationRecord): boolean => change.type === "childList" || STRUCTURAL.indexOf(change.attributeName) >= 0)) {
        withdraw(tool, ToolRecord.Drift);
      }
      return;
    }

    if (!intact(tool)) { return withdraw(tool, ToolRecord.FrameworkConflict); }
    // A described control replaced by a new node of the same name would lose its description.
    const fields = verify(tool.form, tool.rule);
    if (!fields || fields.some((field: Element, i: number): boolean => field !== tool.fields[i])) { withdraw(tool, ToolRecord.Drift); }
  }

  function withdraw(tool: Tool, action: ToolOutcome): void {
    tool.guard.disconnect();
    clean([tool.form].concat(tool.fields));
    close(tool, action);
  }

  function intact(tool: Tool): boolean {
    const form = tool.form;
    const rule = tool.rule;
    if (form.getAttribute("toolname") !== rule.n || form.getAttribute("tooldescription") !== rule.d
      || !form.hasAttribute("toolautosubmit") || form.getAttribute(MARKER) !== "1") { return false; }
    for (let i = 0; i < tool.fields.length; i++) {
      if (tool.fields[i] && tool.fields[i].getAttribute(PARAM) !== rule.i[i][2]) { return false; }
    }
    return true;
  }

  function loaded(): void {
    window.removeEventListener("load", onLoad);
    // The module can run before document.body exists; start observing and scan once the page has loaded.
    if (!observer && checks < Setting.MaxChecks) {
      observe();
      check();
    }
    deadline = window.setTimeout(onExpire, Setting.Deadline);
  }

  function expired(): void {
    deadline = null;
    if (rearmed) {
      // The re-arm window ends with one final check, for forms revealed without adding nodes.
      window.clearTimeout(debounce);
      check();
      disconnect();
      summarize();
      return;
    }

    // A final check catches forms added just before the deadline or revealed without adding nodes.
    window.clearTimeout(debounce);
    check();
    disconnect();
    rearmed = true;
    let pending = false;
    for (let i = 0; i < tools.length; i++) {
      if (!tools[i].decided) {
        tools[i].missing = pending = true;
        record(tools[i], ToolRecord.NotFound);
      }
    }
    // A click can still reveal a form only while the check budget lasts.
    if (pending && checks < Setting.MaxChecks) {
      window.addEventListener("click", onClick, { capture: true, passive: true, once: true });
    } else {
      summarize();
    }
  }

  // Sent once, when the module settles or stops, so its cost can be measured per page.
  function summarize(): void {
    if (summarized) { return; }
    summarized = true;
    let annotated = 0;
    for (let i = 0; i < tools.length; i++) {
      if (tools[i].form && !tools[i].closed) { annotated++; }
    }
    encode(ToolRecord.Summary, Math.round(duration), checks, observers, annotated, mutations, nodes);
  }

  function clicked(): void {
    observe();
    // Check after the site's own click handlers have run, e.g. after a modal opens.
    window.clearTimeout(debounce);
    debounce = window.setTimeout(onCheck, Setting.Debounce);
    deadline = window.setTimeout(onExpire, Setting.Rearm);
  }

  function close(tool: Tool, action: ToolOutcome): void {
    tool.closed = true;
    record(tool, action);
  }

  function record(tool: Tool, action: ToolOutcome): void {
    tool.decided = true;
    encode(action, tool.rule.n);
  }

  function clean(elements: Element[]): void {
    for (let i = 0; i < elements.length; i++) {
      const index = marked.indexOf(elements[i]);
      if (index >= 0) {
        const saved = originals[index];
        marked.splice(index, 1);
        originals.splice(index, 1);
        const names = Object.keys(saved);
        for (let j = 0; j < names.length; j++) {
          if (saved[names[j]] === null) {
            elements[i].removeAttribute(names[j]);
          } else {
            elements[i].setAttribute(names[j], saved[names[j]]);
          }
        }
      }
    }
  }

  function stop(): void {
    summarize();
    disconnect();
    window.clearTimeout(deadline);
    deadline = null;
    window.removeEventListener("load", onLoad);
    window.removeEventListener("click", onClick, true);
    for (let i = 0; i < tools.length; i++) {
      if (tools[i].guard) { tools[i].guard.disconnect(); }
      tools[i].closed = true;
    }
    clean(marked.slice());
    initialized = false;
  }
}

function parse(src: string): Tool[] {
  const tools: Tool[] = [];
  try {
    const hash = src.indexOf("#");
    if (hash < 0) { return tools; }

    const binary = atob(src.slice(hash + 1).replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) { bytes[i] = binary.charCodeAt(i); }
    const rules: ToolRules = JSON.parse(new TextDecoder().decode(bytes));
    // Rules are bound to one host, so a copied or proxied page never receives them.
    if (rules.v !== Setting.Version || typeof rules.h !== "string" || !rules.h || host(location.hostname) !== rules.h
      || !Array.isArray(rules.t)) { return tools; }

    const path = normalize(location.pathname);
    const names: string[] = [];
    for (let i = 0; i < rules.t.length; i++) {
      const rule = rules.t[i];
      if (valid(rule) && names.indexOf(rule.n) < 0 && (!rule.u || rule.u.some((u: string): boolean => matches(u, path)))) {
        names.push(rule.n);
        tools.push({ rule, decided: false, missing: false, closed: false, form: null, fields: [], guard: null });
      }
    }
  } catch {
    tools.length = 0;
  }
  return tools;
}

function valid(rule: ToolRule): boolean {
  return rule !== null && typeof rule === "object"
    && typeof rule.n === "string" && rule.n.length > 0 && rule.n.length <= Setting.MaxNameLength
    && typeof rule.d === "string"
    && typeof rule.f === "string" && rule.f.length > 0
    && (rule.a === undefined || typeof rule.a === "string")
    && (rule.m === undefined || typeof rule.m === "string")
    && Array.isArray(rule.i) && rule.i.length > 0
    && rule.i.every((input: ToolInput): boolean => Array.isArray(input)
      && typeof input[0] === "string" && input[0].length > 0
      && (input[1] === 0 || input[1] === 1)
      && (input[2] === undefined || typeof input[2] === "string")
      && (input[3] === undefined || typeof input[3] === "string")
      && (input[4] === undefined || input[4] === 0 || input[4] === 1))
    && (rule.u === undefined || (Array.isArray(rule.u) && rule.u.every((u: string): boolean => typeof u === "string")));
}

function hasElement(nodes: NodeList): boolean {
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i] instanceof Element) { return true; }
  }
  return false;
}

function host(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, "");
}

function normalize(path: string): string {
  return path.toLowerCase().replace(/\/+$/, "") || "/";
}

function matches(pattern: string, path: string): boolean {
  const value = pattern.toLowerCase();
  if (value.slice(-2) === "/*") {
    const prefix = value.slice(0, -2);
    return path === (prefix || "/") || path.indexOf(prefix + "/") === 0;
  }
  return normalize(value) === path;
}

// Returns, per input, the control to describe (or null), when the form still matches its discovered structure.
function verify(form: HTMLFormElement, rule: ToolRule): Element[] {
  // The crawl's observed method and action path; attributes are read because a control named "method" or "action" shadows form.method/form.action.
  if (rule.m && method(form) !== rule.m) { return null; }
  const path = rule.a ? action(form) : null;
  if (path !== null && path !== rule.a) { return null; }

  const fields: Element[] = [];
  // form.elements also includes controls associated through their form attribute.
  const elements = form.elements;
  for (let i = 0; i < rule.i.length; i++) {
    const input = rule.i[i];
    const controls: HTMLInputElement[] = [];
    for (let j = 0; j < elements.length; j++) {
      const control = elements[j] as HTMLInputElement;
      if (control.name === input[0] && visible(control, false)) { controls.push(control); }
    }
    if (controls.length === 0
      || controls.some((control: HTMLInputElement): boolean => control.required) !== (input[1] === 1)) { return null; }
    if (controls.length > 1) {
      const type = controls[0].type;
      const group = (type === "radio" || type === "checkbox")
        && controls.every((control: HTMLInputElement): boolean => control.type === type);
      if (!group) { return null; }
    }
    if (input[3] && (kind(controls[0]) !== input[3] || !!controls[0].multiple !== (input[4] === 1))) { return null; }
    fields.push(input[2] ? controls[0] : null);
  }

  // Every other visible named input, select, or textarea must be listed; hidden inputs and buttons are not tool parameters.
  for (let i = 0; i < elements.length; i++) {
    const control = elements[i] as HTMLInputElement;
    if (control.name && /^(INPUT|SELECT|TEXTAREA)$/.test(control.tagName) && UNLISTED.indexOf(control.type) < 0 && visible(control, false)
      && !rule.i.some((input: ToolInput): boolean => input[0] === control.name)) { return null; }
  }
  return fields;
}

function method(form: HTMLFormElement): string {
  const value = (form.getAttribute("method") || "").toLowerCase();
  return value === "post" || value === "dialog" ? value : "get";
}

// The action's pathname, or null when it depends on the page: a missing, empty or relative action resolves against the current URL.
function action(form: HTMLFormElement): string {
  const value = form.getAttribute("action");
  if (!value || !/^(\/|[a-z][a-z\d+.-]*:)/i.test(value)) { return null; }
  try {
    return new URL(value, document.URL).pathname;
  } catch {
    return null;
  }
}

// The HTML type of an input, or the tag of a select or textarea.
function kind(control: Element): string {
  return control.tagName === "INPUT" ? (control as HTMLInputElement).type : control.tagName.toLowerCase();
}

// Forms must have a box; controls only need to render, since custom radios and checkboxes are often zero-sized.
function visible(element: Element, sized: boolean): boolean {
  if (element.closest("[hidden],[inert],[aria-hidden=true]") || getComputedStyle(element).visibility === "hidden") {
    return false;
  }
  if (sized) {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  return element.getClientRects().length > 0;
}

start();
