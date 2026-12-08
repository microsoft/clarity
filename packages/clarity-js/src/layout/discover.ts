import { Priority, Task, Timer } from "@clarity-types/core";
import { Event, Metric } from "@clarity-types/data";
import { Source } from "@clarity-types/layout";
import measure from "@src/core/measure";
import * as task from "@src/core/task";
import { time } from "@src/core/time";
import { id } from "@src/data/metadata";
import * as doc from "@src/layout/document";
import encode from "@src/layout/encode";
import * as region from "@src/layout/region";
import traverse from "@src/layout/traverse";
import { checkDocumentStyles } from "@src/layout/style";
import * as scroll from "@src/interaction/scroll";
import { observe } from "@src/layout/node";

export function start(): void {
    // Wire observers before yielding and before interaction startup adds other document bindings.
    observe(document);
    task.schedule(discover, Priority.High).then((): void => {
        measure(doc.compute)();
        measure(region.compute)();
        measure(scroll.compute)();
    });
}

async function discover(): Promise<void> {
    let ts = time();
    let timer: Timer = { id: id(), cost: Metric.LayoutCost, budget: 5 };
    task.start(timer);
    // Reserve discovery's place in the queue, but let the browser handle input before scanning the document.
    if (await task.suspend(timer) === Task.Stop) { return; }
    await traverse(document, timer, Source.Discover, ts);
    if (task.state(timer) === Task.Stop) { return; }
    checkDocumentStyles(document, ts);
    await encode(Event.Discover, timer, ts);
    if (task.state(timer) !== Task.Stop) { task.stop(timer); }
}
