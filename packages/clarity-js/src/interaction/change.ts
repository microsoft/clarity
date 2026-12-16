import { Constant, Event } from "@clarity-types/data";
import { ChangeState } from "@clarity-types/interaction";
import { bind } from "@src/core/event";
import { schedule } from "@src/core/task";
import { time } from "@src/core/time";
import { target } from "@src/layout/target";
import encode from "@src/interaction/encode";

export let state: ChangeState[] = [];

export function start(): void {
    reset();
}

export function observe(root: Node): void {
    bind(root, "change", recompute, true);
}

function recompute(evt: UIEvent): void {
    let element = target(evt) as HTMLInputElement;
    if (element) {
        let value = element.value;
        state.push({
            time: time(evt),
            event: Event.Change,
            data: { target: target(evt), type: element.type, value, checksum: Constant.Empty }
        });
        schedule(encode.bind(this, Event.Change));
    }
}

export function reset(): void {
    state = [];
}

export function stop(): void {
    reset();
}
