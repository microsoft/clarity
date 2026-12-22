export const enum ToolEventName {
  Activated = "toolactivated",
  Cancel = "toolcancel",
}

export const enum Action {
  ToolActivated = 1,
  ToolCancel = 2,
  UsageCapped = 3,
}

// Shopify WebMCP reference: https://shopify.dev/docs/api/web-mcp
// Wire IDs are permanent; reserve 0 for unknown and append without renumbering.
export const WebMCPToolIds = {
  __proto__: null, // Never resolve inherited names as IDs.
  add_to_cart: 1,
  browse_store: 2,
  cancel_cart: 3,
  get_cart: 4,
  get_product: 5,
  get_ucp_profile: 6,
  manage_orders: 7,
  proceed_to_checkout: 8,
  search_catalog: 9,
  search_shop_policies_and_faqs: 10,
  show_variant: 11,
  update_cart_lines: 12,
} as const;

export type WebMcpRecord =
  | [action: Action.ToolActivated | Action.ToolCancel, name: string | number]
  | [action: Action.UsageCapped];

// Records of the tools module (clarity.webmcptools.js), sent as Event.WebMcpTools: Clarity's setup of tools, not agent usage.
export const enum ToolRecord {
  Annotated = 1,
  NativePresent = 2,
  NotFound = 3,
  Drift = 4,
  FrameworkConflict = 5,
  InvalidSelector = 6,
  Ambiguous = 7,
  Summary = 8, // Not an outcome: one per-page summary of the module's own cost.
}

export type ToolOutcome = Exclude<ToolRecord, ToolRecord.Summary>;

export type WebMcpToolsRecord =
  | [record: ToolOutcome, name: string]
  | [record: ToolRecord.Summary, duration: number, checks: number, observers: number, annotated: number, mutations: number, nodes: number];

// Rules contract carried in the tools module URL fragment (one-letter keys keep it small).
export interface ToolRules {
  v: number;
  h: string;
  t: ToolRule[];
}

export interface ToolRule {
  u?: string[];
  n: string;
  d: string;
  f: string;
  a?: string;
  m?: string;
  i: ToolInput[];
}

// [name, required (0 or 1), description?, htmlType?, multiple (0 or 1)?]
export type ToolInput = [string, number, string?, string?, number?];

export type ToolEvent = Event & {
  toolName?: unknown;
};

declare global {
  interface Document {
    modelContext?: EventTarget;
  }
}
