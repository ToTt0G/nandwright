// Setting up the memory of a VM program that has no bootstrap. Fragments
// such as the project 7 and 8 test programs start with SP, LCL, ARG, THIS and
// THAT unset; their VM emulator test scripts (`…VME.tst`) set them before the
// first `vmstep`. The computer panel applies those leading commands, and
// these helpers read the scripts. No `vscode` import: unit tested.

import * as path from 'node:path';
import type { SetupLine, SetupTrace } from './runtime/protocol';

/** Whether any of these VM files defines `Sys.init` or `Main.main`, so the program starts by itself. */
export function definesEntry(texts: string[]): boolean {
    return texts.some((text) => /^\s*function\s+(Sys\.init|Main\.main)\b/m.test(stripComments(text)));
}

function stripComments(text: string): string {
    return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

/** Commands that move the machine: the setup ends before the first one. */
const ADVANCING = /^(vmstep|repeat|while|ticktock|tick|tock|eval)\b/i;

/** The `set` commands a script runs before its first machine-advancing command, as `[target, value]`. */
export function setupCommands(text: string): [string, string][] {
    const sets: [string, string][] = [];
    for (const raw of stripComments(text).split(/[,;{}!]/)) {
        const command = raw.trim();
        if (!command) {
            continue;
        }
        if (ADVANCING.test(command)) {
            break;
        }
        const set = /^set\s+(\S+)\s+(\S+)/i.exec(command);
        if (set) {
            sets.push([set[1], set[2]]);
        }
    }
    return sets;
}

const POINTERS: Record<string, string> = { sp: 'SP', local: 'LCL', argument: 'ARG', this: 'THIS', that: 'THAT' };
const POINTER_AT = ['SP', 'LCL', 'ARG', 'THIS', 'THAT'];

/** `[3, 4, 5, 9]` as `3..5, 9`. */
function ranges(numbers: number[]): string[] {
    const sorted = [...new Set(numbers)].sort((a, b) => a - b);
    const out: string[] = [];
    for (let i = 0; i < sorted.length; ) {
        let j = i;
        while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) {
            j++;
        }
        out.push(j === i ? String(sorted[i]) : `${sorted[i]}..${sorted[j]}`);
        i = j + 1;
    }
    return out;
}

/**
 * What a script's setup sets, in a few words: "sets SP, LCL, ARG, THIS, THAT
 * and RAM[310..316]". Null when it sets nothing.
 */
export function describeSetup(text: string, trace?: SetupTrace | null): string | null {
    const pointers = new Set<string>();
    const ram: number[] = [];
    const indexed = new Map<string, number[]>();
    for (const [target] of trace === undefined ? setupCommands(text) : tracedSets(text, trace)) {
        const name = target.toLowerCase();
        if (POINTERS[name]) {
            pointers.add(POINTERS[name]);
            continue;
        }
        const cell = /^([a-z]+)\[(\d+)\]$/i.exec(target);
        if (!cell) {
            continue;
        }
        const segment = cell[1].toLowerCase();
        const index = Number(cell[2]);
        if (segment === 'ram') {
            if (index < POINTER_AT.length) {
                pointers.add(POINTER_AT[index]);
            } else {
                ram.push(index);
            }
        } else {
            indexed.set(segment, [...(indexed.get(segment) ?? []), index]);
        }
    }
    const parts = POINTER_AT.filter((name) => pointers.has(name));
    for (const [segment, indexes] of indexed) {
        parts.push(`${segment}[${ranges(indexes).join(', ')}]`);
    }
    if (ram.length > 0) {
        parts.push(`RAM[${ranges(ram).join(', ')}]`);
    }
    if (parts.length === 0) {
        return null;
    }
    const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
    return `sets ${list}`;
}

/** Scripts named `…VME.tst` (the course's VM emulator tests) first, the order kept otherwise. */
export function orderSetupScripts<T>(items: T[], nameOf: (item: T) => string): T[] {
    const vme = (item: T) => /vme\.tst$/i.test(nameOf(item));
    return [...items.filter(vme), ...items.filter((item) => !vme(item))];
}

/** What `set target value` does, in the words the panel uses: `LCL = 300`, `RAM[310] = 1234`, `argument 0 = 20`. */
export function setEffect(target: string, value: string): string {
    const pointer = POINTERS[target.toLowerCase()];
    if (pointer) {
        return `${pointer} = ${value}`;
    }
    const cell = /^([a-z]+)\[(\d+)\]$/i.exec(target);
    if (cell && cell[1].toLowerCase() !== 'ram') {
        return `${cell[1].toLowerCase()} ${cell[2]} = ${value}`;
    }
    return `${target} = ${value}`;
}

/** The script's lines with comments removed, a block comment carried across lines. */
function codeLines(lines: string[]): string[] {
    let inComment = false;
    return lines.map((line) => {
        let code = '';
        for (let i = 0; i < line.length; ) {
            if (inComment) {
                const end = line.indexOf('*/', i);
                if (end < 0) {
                    i = line.length;
                } else {
                    inComment = false;
                    i = end + 2;
                }
            } else if (line.startsWith('/*', i)) {
                inComment = true;
                i += 2;
            } else if (line.startsWith('//', i)) {
                break;
            } else {
                code += line[i++];
            }
        }
        return code;
    });
}

/** The commands of one line: its `set`s, as `[target, value]`, up to the first machine-advancing one, and whether it has one. */
function lineCommands(code: string): { sets: [string, string][]; advances: boolean } {
    const sets: [string, string][] = [];
    for (const raw of code.split(/[,;{}!]/)) {
        const command = raw.trim();
        if (!command) {
            continue;
        }
        if (ADVANCING.test(command)) {
            return { sets, advances: true };
        }
        const set = /^set\s+(\S+)\s+(\S+)/i.exec(command);
        if (set) {
            sets.push([set[1], set[2]]);
        }
    }
    return { sets, advances: false };
}

/**
 * The script line by line, with the `set` commands of its setup marked as
 * applied and the command the steps start from marked as next. With the
 * engine's `trace`, exactly the lines it ran; without one (an older engine),
 * the `set`s before the first machine-advancing command. At most `maxLines`
 * lines.
 */
export function setupLines(text: string, trace?: SetupTrace | null, maxLines = 400): SetupLine[] {
    const lines = text.split(/\r?\n/).slice(0, maxLines);
    const codes = codeLines(lines);
    if (trace !== undefined) {
        const applied = new Set(trace?.applied ?? []);
        const next = trace?.next ?? null;
        return lines.map((line, i) => {
            const number = i + 1;
            const entry: SetupLine = { text: line, applied: null, next: number === next };
            if (applied.has(number)) {
                // On the line it stopped at, only the sets before the advancing command ran.
                const all = allSets(codes[i], number === next);
                entry.applied = all.length > 0 ? all.map(([target, value]) => setEffect(target, value)).join(', ') : 'applied';
            }
            return entry;
        });
    }
    const out: SetupLine[] = [];
    let done = false;
    lines.forEach((line, i) => {
        const entry: SetupLine = { text: line, applied: null, next: false };
        if (!done) {
            const { sets, advances } = lineCommands(codes[i]);
            if (advances) {
                done = true;
                entry.next = sets.length === 0;
            }
            if (sets.length > 0) {
                entry.applied = sets.map(([target, value]) => setEffect(target, value)).join(', ');
            }
        }
        out.push(entry);
    });
    return out;
}

/** The `set` commands on the lines the engine says ran, as `[target, value]`. */
function tracedSets(text: string, trace: SetupTrace | null): [string, string][] {
    const applied = new Set(trace?.applied ?? []);
    const codes = codeLines(text.split(/\r?\n/));
    return codes.flatMap((code, i) => (applied.has(i + 1) ? allSets(code, i + 1 === trace?.next) : []));
}

function allSets(code: string, beforeAdvance: boolean): [string, string][] {
    return beforeAdvance ? lineCommands(code).sets : [...code.matchAll(/\bset\s+(\S+?)\s+([^\s,;{}!]+)/gi)].map((m) => [m[1], m[2]] as [string, string]);
}

/** `Frag.vm` for `Frag.jack` and the other way round: the file a program is compiled from or to. */
function counterparts(program: string): string[] {
    const ext = path.extname(program).toLowerCase();
    const stem = program.slice(0, program.length - path.extname(program).length);
    return ext === '.vm' ? [`${stem}.jack`] : ext === '.jack' ? [`${stem}.vm`] : [];
}

/**
 * Whether a test run that loaded `loaded` (its final inputs) ran `program`:
 * the program itself, or its compiled counterpart, is among them.
 */
export function loadsProgram(loaded: string[], program: string, same: (a: string, b: string) => boolean): boolean {
    const accepted = [program, ...counterparts(program)];
    return loaded.some((input) => accepted.some((candidate) => same(input, candidate)));
}
