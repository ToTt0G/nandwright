// Checking what the computer webview sends before the panel acts on it. The
// webview is ours, but its messages cross a boundary: every field the panel
// uses is checked for its type here. No `vscode` import: unit tested.

import type { FromComputer } from './webview/computer';

type Fields = Record<string, unknown>;

const isString = (value: unknown): value is string => typeof value === 'string';
const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value);
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const optional = (check: (value: unknown) => boolean) => (value: unknown) => value === undefined || check(value);

/** The fields each message type must have, and their checks. */
const SHAPES: Record<string, Record<string, (value: unknown) => boolean>> = {
    ready: { memoryStart: optional(isInt), speed: optional(isNumber) },
    run: {},
    pause: {},
    step: { unit: optional((v) => v === 'command' || v === 'line') },
    reset: {},
    speed: { speed: isNumber },
    key: { code: isInt },
    memory: { start: isInt },
    set: { target: isString, address: optional(isInt), value: isString },
    runTest: { script: optional(isString) },
    openExpected: {},
    openExpectedImage: {},
    compareOutput: { script: optional(isString) },
    selectScript: { script: isString },
    inspectRow: { script: optional(isString), line: isInt, rowIndex: isInt, expectedVersion: optional(isInt) },
    openScriptAt: { script: isString, line: isInt },
    debugScript: { script: isString },
    setup: { script: optional((v) => v === null || isString(v)), browse: optional((v) => typeof v === 'boolean') },
    openSource: { file: isString, line: (v) => v === null || isInt(v) },
};

/** The message, when it is one the panel understands with fields of the right types; otherwise null. */
export function parseComputerMessage(raw: unknown): FromComputer | null {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return null;
    }
    const message = raw as Fields;
    if (!isString(message.type) || !Object.prototype.hasOwnProperty.call(SHAPES, message.type)) {
        return null;
    }
    if (message.type !== 'ready' && !isInt(message.program)) {
        return null;
    }
    for (const [field, check] of Object.entries(SHAPES[message.type])) {
        if (!check(message[field])) {
            return null;
        }
    }
    return message as unknown as FromComputer;
}
