import { Action, OutcomeAction, ToolRule, ToolRules } from "@clarity-types/webmcp";
import { encode } from "../webmcp/encode";

const enum Setting {
  Version = 1,
  MaxNameLength = 128, // Same limit as the passive WebMCP module.
  Debounce = 150,
  MaxChecks = 20,
  Deadline = 10000,
  Rearm = 5000,
  MaxReapply = 3,
}

interface Tool {
  rule: ToolRule;
  decided: boolean;
  missing: boolean;
  closed: boolean;
  form: HTMLFormElement;
  fields: Element[];
  guard: MutationObserver;
  reapplied: number;
}

const MARKER = "data-clarity-webmcp";
const PARAM = "toolparamdescription";
const FORM_ATTRIBUTES = ["toolname", "tooldescription", "toolautosubmit", MARKER];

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

  function wrap<T>(fn: (value: T) => void): (value: T) => void {
    return (value: T): void => {
      try {
        measured(fn, value);
      } catch {
        stop();
      }
    };
  }

  function observe(): void {
    if (document.body && (rearmed || checks < Setting.MaxChecks)) {
      observer = new MutationObserver(onMutation);
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  function disconnect(): void {
    if (observer) { observer.disconnect(); }
    observer = null;
    window.clearTimeout(debounce);
    debounce = null;
  }

  function mutated(records: MutationRecord[]): void {
    for (let i = 0; i < records.length; i++) {
      const added = records[i].addedNodes;
      for (let j = 0; j < added.length; j++) {
        const node = added[j];
        if (node instanceof Element && (node.tagName === "FORM" || node.querySelector("form"))) {
          window.clearTimeout(debounce);
          debounce = window.setTimeout(onCheck, Setting.Debounce);
          return;
        }
      }
    }
  }

  function check(): void {
    debounce = null;
    checks++;
    for (let i = 0; i < tools.length; i++) {
      evaluate(tools[i]);
    }
    // The click re-arm window keeps observing until it ends; the window itself is the bound.
    if (checks >= Setting.MaxChecks && !rearmed) { disconnect(); }
  }

  function evaluate(tool: Tool): void {
    if (tool.closed || (tool.form && tool.form.isConnected)) { return; }

    let forms: NodeListOf<Element>;
    try {
      forms = document.querySelectorAll(tool.rule.f);
    } catch {
      return close(tool, Action.ToolInvalidSelector);
    }

    const candidates: HTMLFormElement[] = [];
    for (let i = 0; i < forms.length; i++) {
      const form = forms[i];
      if (!(form instanceof HTMLFormElement) || claimed(tool, form)) { continue; }
      if (form.hasAttribute("toolname") && !form.hasAttribute(MARKER)) {
        return close(tool, Action.ToolNativePresent);
      }
      candidates.push(form);
    }

    let seen = false;
    for (let i = 0; i < candidates.length; i++) {
      if (!visible(candidates[i], true)) { continue; }
      seen = true;
      const fields = verify(candidates[i], tool.rule);
      if (fields) { return annotate(tool, candidates[i], fields); }
    }

    // A tool that was annotated earlier waits for its re-mounted form instead of recording a second outcome.
    if (seen && !tool.decided) { close(tool, Action.ToolDrift); }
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
    tool.guard = new MutationObserver(wrap((): void => guarded(tool)));
    tool.guard.observe(form, { attributes: true, attributeFilter: FORM_ATTRIBUTES });
    for (let i = 0; i < fields.length; i++) {
      if (fields[i]) { tool.guard.observe(fields[i], { attributes: true, attributeFilter: [PARAM] }); }
    }
    if (!tool.decided || tool.missing) {
      tool.missing = false;
      record(tool, Action.ToolAnnotated);
    }
  }

  function apply(tool: Tool): void {
    const rule = tool.rule;
    set(tool.form, "toolname", rule.n);
    set(tool.form, "tooldescription", rule.d);
    set(tool.form, "toolautosubmit", "");
    set(tool.form, MARKER, "1");
    for (let i = 0; i < tool.fields.length; i++) {
      if (tool.fields[i]) { set(tool.fields[i], PARAM, rule.i[i][1]); }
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

  function guarded(tool: Tool): void {
    if (tool.closed) { return; }
    const fields = verify(tool.form, tool.rule);
    if (fields && tool.reapplied < Setting.MaxReapply) {
      tool.reapplied++;
      tool.fields = fields;
      apply(tool);
      return;
    }

    tool.guard.disconnect();
    clean([tool.form].concat(tool.fields));
    close(tool, fields ? Action.ToolFrameworkConflict : Action.ToolDrift);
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
        record(tools[i], Action.ToolNotFound);
      }
    }
    if (pending) { window.addEventListener("click", onClick, { capture: true, passive: true, once: true }); }
  }

  function clicked(): void {
    observe();
    // Check after the site's own click handlers have run, e.g. after a modal opens.
    window.clearTimeout(debounce);
    debounce = window.setTimeout(onCheck, Setting.Debounce);
    deadline = window.setTimeout(onExpire, Setting.Rearm);
  }

  function close(tool: Tool, action: OutcomeAction): void {
    tool.closed = true;
    record(tool, action);
  }

  function record(tool: Tool, action: OutcomeAction): void {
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
    if (rules.v !== Setting.Version || !Array.isArray(rules.t)) { return tools; }

    const path = normalize(location.pathname);
    const names: string[] = [];
    for (let i = 0; i < rules.t.length; i++) {
      const rule = rules.t[i];
      if (valid(rule) && names.indexOf(rule.n) < 0 && (!rule.u || rule.u.some((u: string): boolean => matches(u, path)))) {
        names.push(rule.n);
        tools.push({ rule, decided: false, missing: false, closed: false, form: null, fields: [], guard: null, reapplied: 0 });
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
    && Array.isArray(rule.i) && rule.i.length > 0
    && rule.i.every((input: [string, string?]): boolean => Array.isArray(input)
      && typeof input[0] === "string" && input[0].length > 0
      && (input[1] === undefined || typeof input[1] === "string"))
    && (rule.u === undefined || (Array.isArray(rule.u) && rule.u.every((u: string): boolean => typeof u === "string")));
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
  const fields: Element[] = [];
  // form.elements also includes controls associated through their form attribute.
  const elements = form.elements;
  for (let i = 0; i < rule.i.length; i++) {
    const controls: Element[] = [];
    for (let j = 0; j < elements.length; j++) {
      if ((elements[j] as HTMLInputElement).name === rule.i[i][0] && visible(elements[j], false)) { controls.push(elements[j]); }
    }
    if (controls.length === 0) { return null; }
    if (controls.length > 1) {
      const type = (controls[0] as HTMLInputElement).type;
      const group = (type === "radio" || type === "checkbox")
        && controls.every((control: Element): boolean => (control as HTMLInputElement).type === type);
      if (!group) { return null; }
    }
    fields.push(rule.i[i][1] ? controls[0] : null);
  }

  for (let i = 0; i < elements.length; i++) {
    const name = (elements[i] as HTMLInputElement).name;
    if (elements[i].hasAttribute("required") && visible(elements[i], false)
      && !rule.i.some((input: [string, string?]): boolean => input[0] === name)) { return null; }
  }
  return fields;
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
