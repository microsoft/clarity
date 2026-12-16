import { Event } from "@clarity-types/data";
import { WebMcpToolsRecord } from "@clarity-types/webmcp";

export function encode(...record: WebMcpToolsRecord): void {
  const t = (window as any).clarity("time");
  (window as any).clarity("queue", [t, Event.WebMcpTools].concat(record));
}