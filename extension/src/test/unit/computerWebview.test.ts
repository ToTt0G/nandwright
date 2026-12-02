// Runs the real bundled computer webview (`dist-test/webview/computer.js`) in a
// minimal DOM harness to verify Expected output, Expected screen, test row
// marks/diffs, action messages, and frame-update preservation.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vm from 'node:vm';
import type { FromComputer, ToComputer } from '../../webview/computer';
import { parseComputerMessage } from '../../computerMessages';

class FakeClassList {
    constructor(private readonly el: FakeElement) {}
    contains(cls: string): boolean {
        return this.el.className.split(/\s+/).filter(Boolean).includes(cls);
    }
    toggle(cls: string, force?: boolean): void {
        const set = new Set(this.el.className.split(/\s+/).filter(Boolean));
        if (force === undefined ? !set.has(cls) : force) {
            set.add(cls);
        } else {
            set.delete(cls);
        }
        this.el.className = [...set].join(' ');
    }
}

class FakeElement {
    className = '';
    value = '';
    title = '';
    hidden = false;
    disabled = false;
    selected = false;
    scrollTop = 0;
    scrollLeft = 0;
    readonly classList = new FakeClassList(this);
    readonly attributes = new Map<string, string>();
    readonly children: (FakeElement | string)[] = [];
    readonly listeners = new Map<string, ((event: any) => void)[]>();
    private text = '';

    constructor(readonly tagName: string) {}

    get textContent(): string {
        if (this.children.length === 0) {
            return this.text;
        }
        return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
    }

    set textContent(value: string) {
        this.children.length = 0;
        this.text = value;
    }

    setAttribute(name: string, value: string): void {
        this.attributes.set(name, value);
        if (name === 'hidden') {
            this.hidden = true;
        }
        if (name === 'disabled') {
            this.disabled = true;
        }
        if (name === 'title') {
            this.title = value;
        }
    }

    getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
    }

    append(...nodes: (FakeElement | string)[]): void {
        for (const node of nodes) {
            this.children.push(node);
        }
    }

    replaceChildren(...nodes: (FakeElement | string)[]): void {
        this.children.length = 0;
        this.text = '';
        this.append(...nodes);
    }

    addEventListener(type: string, handler: (event: any) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(handler);
        this.listeners.set(type, list);
    }

    dispatch(type: string, event: Record<string, unknown> = {}): void {
        for (const handler of this.listeners.get(type) ?? []) {
            handler({ preventDefault: () => undefined, stopPropagation: () => undefined, ...event });
        }
    }

    /** Set by the harness: where focus goes. */
    static onFocus: ((el: FakeElement) => void) | undefined;

    focus(): void {
        FakeElement.onFocus?.(this);
    }

    getContext(): { createImageData(w: number, h: number): { data: Uint8ClampedArray }; putImageData(): void } {
        return {
            createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData: () => undefined,
        };
    }

    querySelectorAll(selector: string): FakeElement[] {
        const parts = selector.trim().split(/\s+/);
        const pool = this.descendants();
        if (parts.length === 1) {
            return pool.filter((el) => matchesSimple(el, parts[0]));
        }
        const results: FakeElement[] = [];
        const walk = (el: FakeElement, ancestors: FakeElement[]) => {
            if (matchesSimple(el, parts[parts.length - 1])) {
                let idx = parts.length - 2;
                for (let i = ancestors.length - 1; i >= 0 && idx >= 0; i--) {
                    if (matchesSimple(ancestors[i], parts[idx])) {
                        idx--;
                    }
                }
                if (idx < 0) {
                    results.push(el);
                }
            }
            for (const child of el.children) {
                if (child instanceof FakeElement) {
                    walk(child, [...ancestors, el]);
                }
            }
        };
        for (const child of this.children) {
            if (child instanceof FakeElement) {
                walk(child, [this]);
            }
        }
        return results;
    }

    querySelector(selector: string): FakeElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }

    private descendants(): FakeElement[] {
        const out: FakeElement[] = [];
        const visit = (el: FakeElement) => {
            for (const child of el.children) {
                if (child instanceof FakeElement) {
                    out.push(child);
                    visit(child);
                }
            }
        };
        visit(this);
        return out;
    }
}

function matchesSimple(el: FakeElement, selector: string): boolean {
    let rest = selector;
    const tag = /^[a-z][a-z0-9]*/i.exec(rest);
    if (tag) {
        if (el.tagName.toLowerCase() !== tag[0].toLowerCase()) {
            return false;
        }
        rest = rest.slice(tag[0].length);
    }
    const classes = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
    const elClasses = el.className.split(/\s+/).filter(Boolean);
    for (const cls of classes) {
        if (!elClasses.includes(cls)) {
            return false;
        }
    }
    const attrs = [...rest.matchAll(/\[([^=\]]+)="([^"]*)"\]/g)];
    for (const [, name, expected] of attrs) {
        if (el.getAttribute(name) !== expected) {
            return false;
        }
    }
    return true;
}

function mountComputerWebview() {
    const bundle = fs.readFileSync(path.join(__dirname, '..', 'webview', 'computer.js'), 'utf8');
    const root = new FakeElement('main');
    const sent: FromComputer[] = [];
    const windowListeners = new Map<string, ((event: any) => void)[]>();

    const fakeDocument = {
        activeElement: null as FakeElement | null,
        getElementById: (id: string) => (id === 'root' ? root : null),
        createElement: (tag: string) => new FakeElement(tag),
    };
    FakeElement.onFocus = (el) => {
        fakeDocument.activeElement = el;
    };
    const context = vm.createContext({
        HTMLInputElement: class {},
        Uint32Array,
        document: fakeDocument,
        window: {
            addEventListener: (type: string, fn: (event: any) => void) => {
                const list = windowListeners.get(type) ?? [];
                list.push(fn);
                windowListeners.set(type, list);
            },
        },
        acquireVsCodeApi: () => ({
            postMessage: (m: FromComputer) => sent.push(JSON.parse(JSON.stringify(m))),
            getState: () => undefined,
            setState: () => undefined,
        }),
    });
    vm.runInContext(bundle, context);

    const deliver = (message: ToComputer) => {
        for (const fn of windowListeners.get('message') ?? []) {
            fn({ data: message });
        }
    };
    return { root, sent, deliver, document: fakeDocument };
}

function baseState(overrides: Partial<Extract<ToComputer, { type: 'state' }>> = {}): Extract<ToComputer, { type: 'state' }> {
    return {
        type: 'state',
        target: 4,
        title: 'double.asm',
        running: false,
        problem: null,
        state: {
            kind: 'cpu',
            status: 'paused',
            steps: 0,
            programLength: 10,
            registers: [
                { name: 'A', value: 0 },
                { name: 'D', value: 0 },
                { name: 'PC', value: 0 },
                { name: 'M', value: 0 },
            ],
            ram: { start: 0, values: new Array(16).fill(0) },
            screen: null,
            key: 0,
            file: '/work/double.asm',
            line: 0,
            instruction: '@0',
            error: null,
        },
        ...overrides,
    };
}

test('computer webview renders expected output marks, diffs, actions and preserves them across animation frames', () => {
    const { root, sent, deliver } = mountComputerWebview();
    assert.equal(sent[0]?.type, 'ready');
    sent.length = 0;

    deliver(
        baseState({
            expected: {
                path: '/work/Double.cmp',
                name: 'Double.cmp',
                header: ['RAM[0]', 'RAM[1]'],
                rows: [
                    ['3', '6'],
                    ['5', '10'],
                    ['7', '14'],
                ],
                rawRows: [
                    ['       3  ', '       6  '],
                    ['       5  ', '      10  '],
                    ['       7  ', '      14  '],
                ],
                lines: [2, 3, 4],
                more: 0,
            },
            test: {
                script: 'Double.tst',
                scriptPath: '/work/Double.tst',
                sourceLabel: 'assembled double.asm',
                status: 'current',
                kind: 'failed',
                comparedLines: 3,
                comparedRows: 2,
                differingRows: 1,
                failureCount: 1,
                rows: ['match', 'differ', 'unreached'],
                actual: { 1: ['       5  ', '       9  '] },
            },
        }),
    );

    const summary = root.querySelector('.test-run .summary');
    assert.equal(summary?.textContent, 'Double.tst (assembled double.asm) fails: 1 of 2 rows differ.');
    assert.ok(summary?.classList.contains('fails'));

    const marks = root.querySelectorAll('table.expected tbody td.mark').map((td) => td.textContent);
    assert.deepEqual(marks, ['✓', '✗', '–']);

    const differs = root.querySelector('table.expected td.differs');
    assert.ok(differs);
    assert.equal(differs.querySelector('.got')?.textContent, 'got 9');

    // Clicking the `.cmp` link, Diff button, and Run test button sends tagged messages with script identity.
    root.querySelector('button.link-inline')!.dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'openExpected', program: 4 });

    const diffButton = root.querySelectorAll('.test-run button').find((b) => b.textContent.includes('Diff'));
    assert.ok(diffButton);
    diffButton.dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'compareOutput', script: '/work/Double.tst', program: 4 });

    const runButton = root.querySelectorAll('.test-run button').find((b) => b.textContent === 'Run test');
    assert.ok(runButton);
    runButton.dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'runTest', script: '/work/Double.tst', program: 4 });

    // A high-frequency frame that omits `expected`/`test` keeps the rendered section untouched.
    const scrollBox = root.querySelector('.expected-scroll')!;
    scrollBox.scrollTop = 120;
    const tableBefore = root.querySelector('table.expected');
    deliver(baseState({ running: true }));
    assert.strictEqual(root.querySelector('table.expected'), tableBefore, 'animation frame does not rebuild expected table');

    // A test-status update for the same compare file keeps `.expected-scroll` mounted and preserves `scrollTop`.
    deliver(
        baseState({
            test: {
                script: 'Double.tst',
                scriptPath: '/work/Double.tst',
                status: 'running',
            },
        }),
    );
    assert.strictEqual(root.querySelector('.expected-scroll'), scrollBox);
    assert.equal(scrollBox.scrollTop, 120);
});

test('computer webview uses engine wildcard/spacing rules and explains non-row failures', () => {
    const { root, deliver } = mountComputerWebview();

    deliver(
        baseState({
            expected: {
                path: '/work/Wild.cmp',
                name: 'Wild.cmp',
                header: ['A', 'B'],
                rows: [['1*', '6']],
                rawRows: [['  1*  ', '   6  ']],
                lines: [2],
                more: 0,
            },
            test: {
                script: 'Wild.tst',
                status: 'current',
                kind: 'failed',
                comparedLines: 2,
                comparedRows: 1,
                differingRows: 1,
                failureCount: 1,
                rows: ['differ'],
                // Cell 0 (`  10  `) matches partial wildcard `  1*  `; cell 1 has wrong spacing!
                actual: { 0: ['  10  ', '  6   '] },
            },
        }),
    );
    const differingCells = root.querySelectorAll('table.expected td.differs');
    assert.equal(differingCells.length, 1, 'partial wildcard cell is not falsely blamed');
    assert.equal(differingCells[0].querySelector('.got')?.textContent, 'spacing differs');

    // Header/extra-output failure (0 data rows differ) shows the line-level reason, never "0 of N rows differ".
    deliver(
        baseState({
            test: {
                script: 'Wild.tst',
                status: 'current',
                kind: 'failed',
                comparedLines: 1,
                comparedRows: 0,
                differingRows: 0,
                failureCount: 1,
                firstFailureLine: 1,
                firstFailureReason: 'header line 1 differs',
                rows: ['unreached'],
                actual: {},
            },
        }),
    );
    assert.equal(root.querySelector('.test-run .summary')?.textContent, 'Wild.tst fails: header line 1 differs.');
});

test('computer webview renders expected screen image and clears sections on target switch', () => {
    const { root, sent, deliver } = mountComputerWebview();
    sent.length = 0;

    deliver(
        baseState({
            target: 2,
            title: 'Display.jack',
            expectedImage: {
                path: '/work/DisplayTestOutput.gif',
                name: 'DisplayTestOutput.gif',
                dataUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
            },
        }),
    );

    const img = root.querySelector('.expected-screen img');
    assert.ok(img);
    assert.equal(img.getAttribute('src'), 'data:image/gif;base64,R0lGODlhAQABAAAAACw=');

    root.querySelector('button.link-inline')!.dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'openExpectedImage', program: 2 });

    // Switching to another program clears the previous program's expected image.
    deliver(baseState({ target: 3, title: 'Other.asm' }));
    assert.equal(root.querySelector('.expected-screen img'), null);
});

const multExpected = {
    path: '/work/Mult.cmp',
    name: 'Mult.cmp',
    header: ['RAM[0]', 'RAM[1]', 'RAM[2]'],
    rows: [
        ['3', '1', '3'],
        ['2', '4', '8'],
        ['0', '0', '0'],
    ],
    rawRows: [
        ['     3 ', '     1 ', '     3 '],
        ['     2 ', '     4 ', '     8 '],
        ['     0 ', '     0 ', '     0 '],
    ],
    lines: [2, 3, 4],
    more: 0,
};

const multFailed = {
    script: 'Mult.tst',
    scriptPath: '/work/Mult.tst',
    status: 'current' as const,
    kind: 'failed' as const,
    comparedLines: 3,
    comparedRows: 2,
    differingRows: 1,
    failureCount: 1,
    rows: ['match', 'differ', 'unreached'] as ('match' | 'differ' | 'unreached')[],
    actual: { 1: ['     2 ', '     4 ', '     6 '] },
};

const multInspected = {
    script: 'Mult.tst',
    scriptPath: '/work/Mult.tst',
    scriptLine: 12,
    rowIndex: 1,
    compareLine: 3,
    stepped: false,
    mismatches: [
        { column: 'RAM[2]', target: 'RAM' as const, address: 2, expected: '8', actual: '6' },
        { column: 'D', target: 'register' as const, name: 'D', expected: '8', actual: '6' },
        { column: 'time', target: 'other' as const, expected: '5', actual: '7' },
    ],
};

test('computer webview offers "Inspect failure" and inspects reached rows via row click or labeled mark button', () => {
    const { root, sent, deliver } = mountComputerWebview();
    sent.length = 0;
    deliver(baseState({ expected: multExpected, expectedVersion: 7, test: multFailed }));

    const inspect = root.querySelectorAll('.test-run button').find((b) => b.textContent === 'Inspect failure');
    assert.ok(inspect, 'a failing current run offers Inspect failure');
    assert.equal(inspect.getAttribute('data-expected-action'), 'inspectFirst');
    inspect.dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'inspectRow', script: '/work/Mult.tst', line: 3, rowIndex: 1, expectedVersion: 7, program: 4 });

    const rows = root.querySelectorAll('table.expected tbody tr');
    assert.equal(rows.length, 3);
    assert.ok(rows[0].classList.contains('inspectable'));
    assert.ok(rows[0].title.includes('see the machine at this row'));
    assert.ok(rows[1].classList.contains('inspectable'));
    assert.ok(!rows[2].classList.contains('inspectable'), 'an unreached row is not inspectable');

    const markButtons = root.querySelectorAll('table.expected tbody button.mark-button');
    assert.equal(markButtons.length, 2, 'only reached rows have an accessible inspect button');
    assert.equal(markButtons[0].getAttribute('aria-label'), 'Inspect row 1 (matches, line 2)');
    assert.equal(markButtons[1].getAttribute('aria-label'), 'Inspect row 2 (differs, line 3)');

    rows[0].dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'inspectRow', script: '/work/Mult.tst', line: 2, rowIndex: 0, expectedVersion: 7, program: 4 });
    markButtons[1].dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'inspectRow', script: '/work/Mult.tst', line: 3, rowIndex: 1, expectedVersion: 7, program: 4 });
    rows[2].dispatch('click');
    assert.equal(sent.length, 0, 'unreached rows send nothing');

    // A passing run has no failure to inspect.
    deliver(baseState({ test: { ...multFailed, kind: 'passed', rows: ['match', 'match', 'match'], actual: {} } }));
    assert.equal(root.querySelectorAll('.test-run button').find((b) => b.textContent === 'Inspect failure'), undefined);
});

test('computer webview shows the inspection banner, chips and actions', () => {
    const { root, sent, deliver } = mountComputerWebview();
    deliver(baseState({ expected: multExpected, test: multFailed }));
    const banner = root.querySelector('.inspect-banner')!;
    assert.ok(banner.hidden, 'no banner before an inspection');

    sent.length = 0;
    deliver(baseState({ inspected: multInspected }));
    assert.ok(!banner.hidden);
    assert.equal(banner.querySelector('.inspect-title')?.textContent, 'Inspecting Mult.tst · row 2 (line 3)');
    const chips = banner.querySelectorAll('.chip').map((c) => c.textContent);
    assert.deepEqual(chips, ['RAM[2]: expected 8, got 6', 'D: expected 8, got 6', 'time: expected 5, got 7']);

    const inspectedRow = root.querySelector('table.expected tr.inspected');
    assert.ok(inspectedRow, 'the inspected row is marked in the table');
    assert.equal(inspectedRow.getAttribute('data-row'), '1');

    banner.querySelector('button.chip')!.dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'memory', start: 0, program: 4 });

    const buttons = banner.querySelectorAll('button').filter((b) => !b.classList.contains('chip'));
    assert.deepEqual(buttons.map((b) => b.textContent), ['Open Mult.tst:12', 'Debug script', 'Reset']);
    buttons[0].dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'openScriptAt', script: '/work/Mult.tst', line: 12, program: 4 });
    buttons[1].dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'debugScript', script: '/work/Mult.tst', program: 4 });
    buttons[2].dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'reset', program: 4 });

    // A far RAM cell jumps the memory window near it.
    deliver(baseState({ inspected: { ...multInspected, mismatches: [{ column: 'RAM[261]', target: 'RAM', address: 261, expected: '1', actual: '2' }] } }));
    banner.querySelector('button.chip')!.dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'memory', start: 259, program: 4 });

    // Without a script line there is no Open button; stepped hides the chips.
    deliver(baseState({ inspected: { ...multInspected, scriptLine: null, stepped: true } }));
    assert.equal(banner.querySelector('.inspect-title')?.textContent, 'Stepped from Mult.tst · row 2 (line 3)');
    assert.equal(banner.querySelectorAll('.chip').length, 0);
    assert.deepEqual(banner.querySelectorAll('button').map((b) => b.textContent), ['Debug script', 'Reset']);

    // Structural failure with no individual blamed cells must not say "This row matches".
    deliver(baseState({ inspected: { ...multInspected, differs: true, mismatches: [] } }));
    assert.equal(banner.getAttribute('role'), 'status');
    assert.equal(banner.getAttribute('aria-live'), 'polite');
    assert.ok(banner.querySelector('.hint')?.textContent.includes('line format or column count does not match'));

    deliver(baseState({ inspected: null }));
    assert.ok(banner.hidden);
    assert.equal(root.querySelector('table.expected tr.inspected'), null);
});

test('computer webview highlights mismatched registers and RAM until the student steps', () => {
    const { root, deliver } = mountComputerWebview();
    const ram = { start: 0, values: [2, 4, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
    const base = baseState();
    const machine = { ...base.state!, ram };
    deliver(baseState({ state: machine, inspected: multInspected }));

    const differingRegisters = root.querySelectorAll('.registers .register.differs');
    assert.equal(differingRegisters.length, 1);
    assert.equal(differingRegisters[0].querySelector('.register-name')?.textContent, 'D');
    assert.equal(differingRegisters[0].querySelector('.got')?.textContent, 'expected 8');

    const differingRam = root.querySelectorAll('table.memory tbody tr.differs');
    assert.equal(differingRam.length, 1);
    assert.equal(differingRam[0].querySelector('th')?.textContent.startsWith('2'), true);
    assert.equal(differingRam[0].querySelector('.got')?.textContent, 'expected 8');

    deliver(baseState({ state: { ...machine, steps: 1 }, inspected: { ...multInspected, stepped: true } }));
    assert.equal(root.querySelectorAll('.registers .register.differs').length, 0);
    assert.equal(root.querySelectorAll('table.memory tbody tr.differs').length, 0);
    assert.equal(root.querySelectorAll('.got').filter((g) => g.textContent.startsWith('expected')).length, 0);
});

test('computer webview offers a script picker when several scripts test the program', () => {
    const { root, sent, deliver } = mountComputerWebview();
    const one = [{ name: 'Mult.tst', path: '/work/Mult.tst' }];
    deliver(baseState({ expected: multExpected, test: multFailed, scripts: one }));
    assert.equal(root.querySelector('select[data-expected-action="script"]'), null, 'no picker for one script');

    sent.length = 0;
    deliver(baseState({ scripts: [...one, { name: 'MultBig.tst', path: '/work/MultBig.tst' }] }));
    const picker = root.querySelector('select[data-expected-action="script"]');
    assert.ok(picker);
    const options = picker.querySelectorAll('option');
    assert.deepEqual(options.map((o) => o.textContent), ['Mult.tst', 'MultBig.tst']);
    assert.ok(options[0].selected);
    picker.value = '/work/MultBig.tst';
    picker.dispatch('change');
    assert.deepEqual(sent.pop(), { type: 'selectScript', script: '/work/MultBig.tst', program: 4 });
});

// ---- VM views ----

type StateMessage = Extract<ToComputer, { type: 'state' }>;
type Machine = NonNullable<StateMessage['state']>;

/** Main.fib(7) called from a setup: argument, saved frame, one local, two working cells. */
function vmMachine(overrides: Partial<Machine> = {}): Machine {
    return {
        kind: 'vm',
        status: 'paused',
        steps: 5,
        programLength: 20,
        registers: [
            { name: 'SP', value: 266 },
            { name: 'LCL', value: 263 },
            { name: 'ARG', value: 257 },
            { name: 'THIS', value: 0 },
            { name: 'THAT', value: 0 },
        ],
        ram: { start: 256, values: [0, 7, 100, 0, 0, 0, 0, 3, 7, 1, 0, 0, 0, 0, 0, 0] },
        screen: null,
        key: 0,
        file: '/work/Main.vm',
        line: 6,
        instruction: 'add',
        error: null,
        function: 'Main.fib',
        callStack: [
            { function: 'Main.fib', file: '/work/Main.vm', line: 6, locals: [3], arguments: [7] },
            { function: 'Sys.init', file: '/work/Sys.vm', line: 1, locals: [], arguments: [] },
        ],
        stack: [1, 7],
        entry: 'sysinit',
        explain: 'add: pop 1 and 7, push their sum 8',
        touches: { reads: [264, 265], writes: [264], segment: null, index: null },
        segments: {
            local: { base: 263, values: [3], names: ['n'] },
            argument: { base: 257, values: [7] },
            this: { base: 0, values: [] },
            that: { base: 0, values: [] },
            pointer: { base: 3, values: [0, 0] },
            temp: { base: 5, values: [0, 0, 0, 0, 0, 0, 0, 0] },
            static: { base: 16, values: [42], file: 'Main' },
        },
        globalStack: {
            start: 256,
            sp: 266,
            truncated: false,
            values: [0, 7, 100, 0, 0, 0, 0, 3, 7, 1],
            regions: [
                { kind: 'setup', start: 256, length: 1, function: null },
                { kind: 'argument', start: 257, length: 1, function: 'Main.fib' },
                { kind: 'frame', start: 258, length: 5, function: 'Main.fib' },
                { kind: 'local', start: 263, length: 1, function: 'Main.fib' },
                { kind: 'working', start: 264, length: 2, function: 'Main.fib' },
            ],
        },
        ...overrides,
    };
}

function vmMessage(overrides: Partial<StateMessage> = {}, machine: Partial<Machine> = {}): StateMessage {
    return baseState({ title: 'Main.vm', state: vmMachine(machine), ...overrides });
}

/** The global stack row of a RAM address. */
function stackRow(root: FakeElement, address: number): FakeElement | undefined {
    return root.querySelectorAll('table.gstack tbody tr').find((tr) => tr.querySelector('th')?.textContent === String(address));
}

test('VM global stack draws bands by region, newest first, with pointer markers and frame labels', () => {
    const { root, deliver } = mountComputerWebview();
    deliver(vmMessage());
    assert.ok(root.classList.contains('vm-mode'));
    const bands = root.querySelectorAll('table.gstack tbody').map((b) => b.className);
    assert.deepEqual(bands, ['band band-free', 'band band-working', 'band band-local', 'band band-frame', 'band band-argument', 'band band-setup']);
    const heads = root.querySelectorAll('table.gstack tr.band-head').map((tr) => tr.textContent);
    assert.deepEqual(heads, [
        'Main.fib — working stack',
        'Main.fib — locals',
        'Main.fib — saved frame of the caller',
        'Main.fib — arguments',
        'set up by the test script',
    ]);
    // Newest first: the free cell at SP, then 265 down to 256.
    const addresses = root.querySelectorAll('table.gstack tbody tr').map((tr) => tr.querySelector('th')?.textContent).filter((a) => /^\d+$/.test(a ?? ''));
    assert.deepEqual(addresses, ['266', '265', '264', '263', '262', '261', '260', '259', '258', '257', '256']);
    assert.equal(stackRow(root, 266)?.querySelector('.markers')?.textContent, 'SP →');
    assert.equal(stackRow(root, 263)?.querySelector('.markers')?.textContent, 'LCL →');
    assert.equal(stackRow(root, 257)?.querySelector('.markers')?.textContent, 'ARG →');
    assert.equal(stackRow(root, 258)?.querySelector('.label')?.textContent, 'return address');
    assert.equal(stackRow(root, 262)?.querySelector('.label')?.textContent, 'saved THAT');
    assert.equal(stackRow(root, 263)?.querySelector('.label')?.textContent, 'local 0');
    assert.equal(stackRow(root, 265)?.querySelector('.label')?.textContent, 'top');
    // Values are editable RAM cells.
    const input = stackRow(root, 263)!.querySelector('input.cell')!;
    assert.equal(input.value, '3');
    assert.equal(input.getAttribute('aria-label'), 'Global Stack RAM[263]');
    // The section sits beside the RAM view, under the lecture's name.
    assert.ok(!root.querySelector('.global-section')!.hidden);
    assert.equal(root.querySelector('.global-section h2')?.textContent, 'Global Stack');
    assert.ok(root.querySelector('.global-section .hint')!.hidden, 'no truncation note');
    deliver(vmMessage({}, { globalStack: { ...vmMachine().globalStack!, start: 260, values: [0, 0, 3, 7, 1].slice(0), truncated: true, sp: 265 } }));
    assert.ok(!root.querySelector('.global-section .hint')!.hidden);
    assert.match(root.querySelector('.global-section .hint')!.textContent, /RAM\[256\] to RAM\[259\]/);
});

test('VM working stack shows the current function\'s cells, top first, and a ghost box for a push', () => {
    const { root, deliver } = mountComputerWebview();
    deliver(vmMessage());
    const boxes = root.querySelectorAll('ol.work-stack li');
    assert.deepEqual(boxes.map((b) => b.querySelector('.v')?.textContent), ['1', '7']);
    assert.ok(boxes[0].classList.contains('top'));
    assert.ok(boxes[0].classList.contains('reads'));
    assert.ok(boxes[1].classList.contains('writes'));
    // `push constant 5` writes the free cell at SP.
    deliver(vmMessage({}, { instruction: 'push constant 5', touches: { reads: [], writes: [266], segment: 'constant', index: 5 } }));
    const ghost = root.querySelectorAll('ol.work-stack li')[0];
    assert.ok(ghost.classList.contains('ghost'));
    assert.ok(stackRow(root, 266)!.classList.contains('writes'));
    // Without a global stack (an older engine), the flat stack still shows.
    deliver(vmMessage({}, { globalStack: undefined, segments: undefined, touches: null }));
    assert.deepEqual(root.querySelectorAll('ol.work-stack li').map((b) => b.querySelector('.v')?.textContent), ['1', '7']);
    assert.ok(root.querySelector('.global-section')!.hidden);
});

test('VM segment cards: lecture order, base pointers, names, hidden empty segments, editable cells', () => {
    const { root, sent, deliver } = mountComputerWebview();
    deliver(vmMessage());
    const cards = root.querySelectorAll('.segments section.seg-card');
    assert.deepEqual(cards.map((c) => c.querySelector('.seg-name')?.textContent), ['static · Main', 'local', 'argument', 'pointer', 'temp']);
    assert.deepEqual(cards.map((c) => c.querySelector('.seg-base')?.textContent), ['from RAM[16]', 'LCL = 263', 'ARG = 257', 'RAM[3..4]', 'RAM[5..12]']);
    assert.equal(root.querySelector('.segments .seg-empty')?.textContent, 'Empty: this, that');
    const local = cards[1];
    assert.equal(local.querySelector('td.name')?.textContent, 'n');
    assert.equal(local.querySelector('td.addr')?.textContent, 'RAM[263]');
    assert.deepEqual(cards[3].querySelectorAll('td.name').map((td) => td.textContent), ['THIS', 'THAT']);
    assert.equal(cards[4].querySelectorAll('tbody tr').length, 8, 'temp shows all eight cells');

    sent.length = 0;
    const input = local.querySelector('input.cell')!;
    assert.equal(input.getAttribute('aria-label'), 'local 0, RAM[263]');
    input.value = '9';
    input.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(sent.pop(), { type: 'set', target: 'RAM', address: 263, value: '9', program: 4 });

    // The segment the next command uses is marked, with its cell.
    deliver(vmMessage({}, { instruction: 'push local 0', touches: { reads: [263], writes: [266], segment: 'local', index: 0 } }));
    const touched = root.querySelectorAll('.segments section.seg-card').find((c) => c.classList.contains('touched'));
    assert.equal(touched?.querySelector('.seg-name')?.textContent, 'local');
    const row = touched!.querySelector('tbody tr')!;
    assert.ok(row.classList.contains('reads') && row.classList.contains('target'));
    assert.equal(row.querySelector('.tag.reads')?.textContent, 'R');

    // Radix applies to the segment values.
    root.querySelectorAll('button').find((b) => b.getAttribute('data-radix') === 'hex')!.dispatch('click');
    assert.equal(root.querySelectorAll('.segments section.seg-card')[0].querySelector('input.cell')?.value, '0x002A');
});

test('VM touches highlight the RAM view, and the next-command bar explains the command', () => {
    const { root, deliver } = mountComputerWebview();
    deliver(vmMessage());
    const ramRow = (address: number) => root.querySelectorAll('table.memory tbody tr').find((tr) => tr.querySelector('th')?.textContent.startsWith(String(address)));
    assert.ok(ramRow(264)!.classList.contains('reads'));
    assert.ok(ramRow(264)!.classList.contains('writes'));
    assert.ok(ramRow(265)!.classList.contains('reads'));
    assert.ok(!ramRow(263)!.classList.contains('reads'));
    const explain = root.querySelector('p.explain')!;
    assert.ok(!explain.hidden);
    assert.equal(explain.textContent, 'Next add: pop 1 and 7, push their sum 8');
});

test('VM marks the cells a step changed, flashes them once, and skips all of it while running', () => {
    const { root, deliver } = mountComputerWebview();
    deliver(vmMessage());
    assert.equal(root.querySelectorAll('table.gstack tr.changed').length, 0, 'nothing changed on the first state');
    // `add` ran: 264 holds 8, SP is 265.
    const after = vmMachine({
        steps: 6,
        registers: vmMachine().registers.map((r) => (r.name === 'SP' ? { ...r, value: 265 } : r)),
        globalStack: { ...vmMachine().globalStack!, sp: 265, values: [0, 7, 100, 0, 0, 0, 0, 3, 8], regions: vmMachine().globalStack!.regions.map((r) => (r.kind === 'working' ? { ...r, length: 1 } : r)) },
        ram: { start: 256, values: [0, 7, 100, 0, 0, 0, 0, 3, 8, 1, 0, 0, 0, 0, 0, 0] },
        touches: null,
    });
    deliver(baseState({ title: 'Main.vm', state: after }));
    const row = stackRow(root, 264)!;
    assert.ok(row.classList.contains('changed'));
    assert.ok(row.classList.contains('flash'));
    assert.equal(root.querySelectorAll('table.gstack tr.changed').length, 1);
    assert.ok(root.querySelector('.registers .register.changed'), 'SP is marked changed');
    // A redraw (radix) keeps the mark but does not flash again.
    root.querySelectorAll('button').find((b) => b.getAttribute('data-radix') === 'bin')!.dispatch('click');
    assert.ok(stackRow(root, 264)!.classList.contains('changed'));
    assert.ok(!stackRow(root, 264)!.classList.contains('flash'));
    // A push marks the new cell as changed too.
    deliver(vmMessage({}, { steps: 7, touches: null }));
    assert.ok(stackRow(root, 265)!.classList.contains('changed'), 'the pushed cell');
    // While running: no touches, no changed marks, no explanation.
    deliver(vmMessage({ running: true }, { steps: 900 }));
    assert.equal(root.querySelectorAll('table.gstack tr.changed').length, 0);
    assert.equal(root.querySelectorAll('table.gstack tr.reads').length, 0);
    assert.ok(root.querySelector('p.explain')!.hidden);
});

test('VM call stack: innermost first, opens the source, expands arguments and locals', () => {
    const { root, sent, deliver } = mountComputerWebview();
    deliver(vmMessage());
    const calls = root.querySelectorAll('ol.calls li');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].classList.contains('current'));
    assert.equal(calls[0].querySelector('.call-toggle')?.textContent, '▸ Main.fib');
    assert.equal(calls[1].querySelector('.where')?.textContent, 'Sys.vm:2');
    sent.length = 0;
    calls[0].querySelector('button.where')!.dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'openSource', file: '/work/Main.vm', line: 6, program: 4 });
    calls[0].querySelector('.call-toggle')!.dispatch('click');
    const open = root.querySelectorAll('ol.calls li')[0];
    assert.equal(open.querySelector('.call-toggle')?.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(open.querySelectorAll('dd').map((d) => d.textContent), ['7', '3']);
    // It stays open across the next state.
    deliver(vmMessage({}, { steps: 6 }));
    assert.equal(root.querySelectorAll('ol.calls li')[0].querySelector('.call-toggle')?.getAttribute('aria-expanded'), 'true');
    assert.ok(root.querySelector('ol.calls')?.getAttribute('aria-label')?.startsWith('Call Stack'));
});

test('CPU mode shows none of the VM views', () => {
    const { root, deliver } = mountComputerWebview();
    deliver(baseState());
    assert.ok(!root.classList.contains('vm-mode'));
    assert.ok(root.querySelector('section.vm-views')!.hidden);
    assert.ok(root.querySelector('.global-section')!.hidden);
    assert.ok(root.querySelector('p.explain')!.hidden);
    assert.ok(root.querySelector('label.setup-picker')!.hidden);
    assert.equal(root.querySelectorAll('.registers .register').length, 4);
    assert.equal(root.querySelectorAll('table.memory tbody tr').length, 16);
});

const fragmentSetup = {
    fragment: true,
    script: null,
    candidates: [
        { name: 'FragVME.tst', path: '/work/FragVME.tst' },
        { name: 'Frag.tst', path: '/work/Frag.tst' },
    ],
    detail: null,
    notice: null,
    failed: false,
};

test('VM setup picker, and the "LCL is 0" banner for a fragment run without a setup', () => {
    const { root, sent, deliver } = mountComputerWebview();
    const unset = { entry: 'fragment' as const, instruction: 'pop local 0', touches: null, registers: vmMachine().registers.map((r) => (r.name === 'SP' ? r : { ...r, value: 0 })) };
    deliver(vmMessage({ setup: fragmentSetup }, unset));
    const picker = root.querySelector('label.setup-picker')!;
    assert.ok(!picker.hidden);
    const select = picker.querySelector('select')!;
    assert.deepEqual(select.querySelectorAll('option').map((o) => o.textContent), ['FragVME.tst', 'Frag.tst', 'No setup script', 'Other .tst file…']);
    assert.equal(select.value, '');

    const banner = root.querySelector('.unset-banner')!;
    assert.ok(!banner.hidden);
    assert.equal(banner.querySelector('strong')?.textContent, 'LCL is 0: no test script set up memory.');
    sent.length = 0;
    const apply = banner.querySelector('button')!;
    assert.equal(apply.textContent, 'Set up from FragVME.tst');
    apply.dispatch('click');
    assert.deepEqual(sent.pop(), { type: 'setup', script: '/work/FragVME.tst', program: 4 });

    select.value = '/work/Frag.tst';
    select.dispatch('change');
    assert.deepEqual(sent.pop(), { type: 'setup', script: '/work/Frag.tst', program: 4 });
    select.value = '#browse';
    select.dispatch('change');
    assert.deepEqual(sent.pop(), { type: 'setup', browse: true, program: 4 });

    // Once LCL is set (or a script applied), the banner goes.
    deliver(vmMessage({ setup: { ...fragmentSetup, script: '/work/FragVME.tst', detail: 'sets SP and LCL' } }, { ...unset, registers: vmMachine().registers }));
    assert.ok(banner.hidden);
    assert.equal(root.querySelector('.setup-notice')?.textContent, 'Memory set up by FragVME.tst: it sets SP and LCL.');

    // A program with Sys.init never shows the picker.
    deliver(vmMessage({ setup: null }));
    assert.ok(picker.hidden);
});

test('VM test script pane ticks the applied set lines and offers the script actions', () => {
    const { root, sent, deliver } = mountComputerWebview();
    const pane = root.querySelector('details.script-pane')!;
    deliver(vmMessage({ setup: fragmentSetup }));
    assert.ok(pane.hidden, 'no pane without an applied script');
    deliver(
        vmMessage({
            setup: {
                ...fragmentSetup,
                script: '/work/FragVME.tst',
                scriptLines: [
                    { text: 'load Frag.vm;', applied: null, next: false },
                    { text: 'set sp 256, set local 300,', applied: 'SP = 256, LCL = 300', next: false },
                    { text: 'repeat 3 {', applied: null, next: true },
                ],
            },
        }),
    );
    assert.ok(!pane.hidden);
    assert.equal(pane.querySelector('summary')?.textContent, 'Test script · FragVME.tst');
    const lines = pane.querySelectorAll('ol.script-lines li');
    assert.deepEqual(lines.map((l) => l.className), ['', 'done', 'next']);
    assert.equal(lines[1].querySelector('.applied')?.textContent, '✓ SP = 256, LCL = 300');
    sent.length = 0;
    const buttons = pane.querySelectorAll('button');
    assert.deepEqual(buttons.map((b) => b.textContent), ['Open', 'Step the script', 'Run test']);
    buttons.forEach((b) => b.dispatch('click'));
    assert.deepEqual(sent, [
        { type: 'openScriptAt', script: '/work/FragVME.tst', line: 1, program: 4 },
        { type: 'debugScript', script: '/work/FragVME.tst', program: 4 },
        { type: 'runTest', script: '/work/FragVME.tst', program: 4 },
    ]);
    // A failed setup shows its notice, and no pane.
    deliver(vmMessage({ setup: { ...fragmentSetup, script: '/work/FragVME.tst', failed: true, notice: 'FragVME.tst could not set up memory: boom.' } }));
    assert.ok(pane.hidden);
    const notice = root.querySelector('.setup-notice')!;
    assert.ok(notice.classList.contains('failed'));
    assert.equal(notice.textContent, 'FragVME.tst could not set up memory: boom.');
});

// ---- Review fixes ----

test('VM working stack is empty when the callee has pushed nothing, even with caller cells below its frame', () => {
    const { root, deliver } = mountComputerWebview();
    // Main.fib was just called: the caller's working cells sit below its argument and frame; it has no locals, nothing pushed.
    const gs = {
        start: 256,
        sp: 264,
        truncated: false,
        values: [11, 22, 7, 100, 0, 0, 0, 0],
        regions: [
            { kind: 'working' as const, start: 256, length: 2, function: 'Sys.init' },
            { kind: 'argument' as const, start: 258, length: 1, function: 'Main.fib' },
            { kind: 'frame' as const, start: 259, length: 5, function: 'Main.fib' },
        ],
    };
    deliver(vmMessage({}, { registers: vmMachine().registers.map((r) => (r.name === 'SP' ? { ...r, value: 264 } : r)), globalStack: gs, touches: null }));
    const boxes = root.querySelectorAll('ol.work-stack li');
    assert.deepEqual(boxes.map((b) => b.textContent), ['empty']);
    // Once it pushes, its own working region ends at SP and only that shows.
    const pushed = { ...gs, sp: 265, values: [...gs.values, 5], regions: [...gs.regions, { kind: 'working' as const, start: 264, length: 1, function: 'Main.fib' }] };
    deliver(vmMessage({}, { steps: 6, registers: vmMachine().registers.map((r) => (r.name === 'SP' ? { ...r, value: 265 } : r)), globalStack: pushed, touches: null }));
    assert.deepEqual(root.querySelectorAll('ol.work-stack li').map((b) => b.querySelector('.v')?.textContent), ['5']);
});

test('VM stack ghost box: a push for kind push, the frame for call, the locals for function, nothing for others', () => {
    const { root, deliver } = mountComputerWebview();
    const ghostText = () => root.querySelectorAll('ol.work-stack li').find((li) => li.classList.contains('ghost'))?.querySelector('.v')?.textContent;
    deliver(vmMessage({}, { touches: { reads: [], writes: [266], segment: 'constant', index: 5, kind: 'push' } }));
    assert.equal(ghostText(), 'push');
    deliver(vmMessage({}, { steps: 6, touches: { reads: [1, 2, 3, 4], writes: [266, 267, 268, 269, 270], segment: null, index: null, kind: 'call' } }));
    assert.equal(ghostText(), 'saves the frame');
    assert.match(stackRow(root, 266)!.textContent, /next free cell · saves the frame/);
    deliver(vmMessage({}, { steps: 7, touches: { reads: [], writes: [266, 267], segment: null, index: null, kind: 'function' } }));
    assert.equal(ghostText(), 'locals initialised');
    deliver(vmMessage({}, { steps: 8, touches: { reads: [265], writes: [266], segment: null, index: null, kind: 'pop' } }));
    assert.equal(ghostText(), undefined, 'only push, call and function show a box at SP');
    deliver(vmMessage({}, { steps: 9, touches: { reads: [264, 265], writes: [264], segment: null, index: null, kind: 'arith' } }));
    assert.equal(ghostText(), undefined);
    assert.ok(root.querySelectorAll('ol.work-stack li')[1].classList.contains('writes'), 'the arith result cell is marked written');
    // Invalid command: touches is null, nothing marked.
    deliver(vmMessage({}, { steps: 10, touches: null, explain: 'pop constant 1 is not a valid command: constant cannot be popped' }));
    assert.equal(ghostText(), undefined);
    assert.equal(root.querySelectorAll('ol.work-stack li.writes').length, 0);
});

test('VM Global Stack draws only the cells it was sent, and says when SP is outside the stack', () => {
    const { root, deliver } = mountComputerWebview();
    const huge = {
        start: 256,
        sp: 30000,
        spInvalid: true,
        truncated: false,
        values: [1, 2, 3, 4],
        regions: [{ kind: 'working' as const, start: 256, length: 4, function: null }],
    };
    deliver(vmMessage({}, { registers: vmMachine().registers.map((r) => (r.name === 'SP' ? { ...r, value: 30000 } : r)), globalStack: huge, touches: null }));
    const addresses = root.querySelectorAll('table.gstack tbody tr').map((tr) => tr.querySelector('th')?.textContent).filter((a) => /^\d+$/.test(a ?? ''));
    assert.deepEqual(addresses, ['259', '258', '257', '256'], 'no free cell, no nonexistent cells');
    assert.equal(root.querySelectorAll('table.gstack input.cell').every((input) => input.value !== 'undefined' && input.value !== 'NaN'), true);
    const note = root.querySelector('.global-section .sp-invalid')!;
    assert.ok(!note.hidden);
    assert.match(note.textContent, /SP is 30000, which is not a stack address/);
    assert.equal(root.querySelectorAll('ol.work-stack li').map((b) => b.textContent).join('|'), 'empty');
    // As the engine sends it: no cells at all.
    deliver(vmMessage({}, { steps: 6, globalStack: { start: 256, sp: 5, spInvalid: true, truncated: false, values: [], regions: [] }, touches: null }));
    assert.equal(root.querySelectorAll('table.gstack tbody tr').length, 0);
    assert.equal(note.textContent, 'SP is 5, which is not a stack address, so the Global Stack cannot be shown.');
    // A valid SP hides the note again.
    deliver(vmMessage({}, { steps: 7 }));
    assert.ok(note.hidden);
});

test('VM Global Stack labels a clipped region from its offset', () => {
    const { root, deliver } = mountComputerWebview();
    const clipped = {
        start: 260,
        sp: 266,
        truncated: true,
        values: [9, 8, 0, 0, 0, 0],
        regions: [
            { kind: 'argument' as const, start: 260, length: 2, function: 'Main.big', offset: 3 },
            { kind: 'frame' as const, start: 262, length: 4, function: 'Main.big', offset: 1 },
        ],
    };
    deliver(vmMessage({}, { globalStack: clipped, touches: null }));
    assert.equal(stackRow(root, 260)?.querySelector('.label')?.textContent, 'argument 3');
    assert.equal(stackRow(root, 261)?.querySelector('.label')?.textContent, 'argument 4');
    assert.equal(stackRow(root, 262)?.querySelector('.label')?.textContent, 'saved LCL');
    assert.equal(stackRow(root, 265)?.querySelector('.label')?.textContent, 'saved THAT');
});

test('VM segments show at most 64 cells and count the rest', () => {
    const { root, deliver } = mountComputerWebview();
    const values = Array.from({ length: 70 }, (_, i) => i);
    const segments = { ...vmMachine().segments!, local: { base: 300, values, length: 100 } };
    deliver(vmMessage({}, { segments, touches: null }));
    const local = root.querySelectorAll('.segments section.seg-card').find((c) => c.querySelector('.seg-name')?.textContent === 'local')!;
    assert.equal(local.querySelectorAll('input.cell').length, 64);
    assert.equal(local.querySelector('tr.more')?.textContent, '… 36 more (RAM[364]–RAM[399])');
    // A segment whose cells were not sent, but which has a length, is not "empty".
    const that = { base: 2048, values: [] as number[], length: 3 };
    deliver(vmMessage({}, { steps: 6, segments: { ...segments, that }, touches: null }));
    const thatCard = root.querySelectorAll('.segments section.seg-card').find((c) => c.querySelector('.seg-name')?.textContent === 'that');
    assert.equal(thatCard?.querySelector('tr.more')?.textContent, '… 3 more (RAM[2048]–RAM[2050])');
    assert.equal(root.querySelector('.segments .seg-empty')?.textContent, 'Empty: this');
});

test('VM script pane marks the lines the engine traced, not the guessed ones', () => {
    const { root, deliver } = mountComputerWebview();
    const pane = root.querySelector('details.script-pane')!;
    const setup = {
        ...fragmentSetup,
        script: '/work/FragVME.tst',
        scriptLines: [
            { text: 'load Frag.vm;', applied: null, next: false },
            { text: 'set sp 256, set local 300,', applied: 'SP = 256, LCL = 300', next: false },
            { text: 'set argument 400;', applied: 'ARG = 400', next: false },
            { text: 'while RAM[0] < 260 {', applied: null, next: true },
        ],
    };
    // The engine says line 3 did not run (say it sat after a `!` pause), and it stopped before line 4.
    deliver(vmMessage({ setup }, { setupTrace: { applied: [2], next: 4 } }));
    const lines = pane.querySelectorAll('ol.script-lines li');
    assert.deepEqual(lines.map((l) => l.className), ['', 'done', '', 'next']);
    assert.equal(lines[2].querySelector('.applied'), null);
    assert.equal(lines[3].querySelector('.applied')?.textContent, '← you step from here');
    // A trace that changes redraws the pane.
    deliver(vmMessage({ setup }, { steps: 6, setupTrace: { applied: [2, 3], next: 4 } }));
    assert.deepEqual(pane.querySelectorAll('ol.script-lines li').map((l) => l.className), ['', 'done', 'done', 'next']);
    // No trace from the engine: the host's marks.
    deliver(vmMessage({ setup }, { steps: 7, setupTrace: undefined }));
    assert.deepEqual(pane.querySelectorAll('ol.script-lines li').map((l) => l.className), ['', 'done', 'done', 'next']);
});

test('VM call stack keeps keyboard focus on the frame toggle it expands', () => {
    const { root, deliver, document } = mountComputerWebview();
    deliver(vmMessage());
    const toggle = root.querySelectorAll('ol.calls button.call-toggle')[1];
    toggle.focus();
    toggle.dispatch('click');
    const again = root.querySelectorAll('ol.calls button.call-toggle')[1];
    assert.notEqual(again, toggle, 'the list was redrawn');
    assert.equal(document.activeElement, again);
    assert.equal(again.getAttribute('aria-expanded'), 'true');
    // A new state redraws it too: the focus stays.
    deliver(vmMessage({}, { steps: 6 }));
    assert.equal(document.activeElement, root.querySelectorAll('ol.calls button.call-toggle')[1]);
});

test('VM notices render `code` spans as code elements, and one step is "1 step"', () => {
    const { root, deliver } = mountComputerWebview();
    const unset = { entry: 'fragment' as const, steps: 1, instruction: 'pop local 0', touches: null, registers: vmMachine().registers.map((r) => (r.name === 'SP' ? r : { ...r, value: 0 })) };
    deliver(vmMessage({ setup: { ...fragmentSetup, notice: 'Frag.tst could not set up memory: `vmstep` never came.', failed: true } }, unset));
    const banner = root.querySelector('.unset-banner')!;
    assert.ok(!banner.textContent.includes('`'), banner.textContent);
    assert.deepEqual(banner.querySelectorAll('code').map((c) => c.textContent), ['pop local 0', 'set local …']);
    const notice = root.querySelector('.setup-notice')!;
    assert.equal(notice.textContent, 'Frag.tst could not set up memory: vmstep never came.');
    assert.equal(notice.querySelector('code')?.textContent, 'vmstep');
    assert.match(root.querySelector('p.status')!.textContent, /· 1 step$/);
    deliver(vmMessage({}, { steps: 2 }));
    assert.match(root.querySelector('p.status')!.textContent, /· 2 steps$/);
});

test('VM layout: stacks, then the Global Stack beside the RAM, then the screen; Jack keeps the screen first', () => {
    const { root, deliver } = mountComputerWebview();
    const machineEl = () => root.querySelector('div.machine')!;
    const order = () => machineEl().children.map((c) => (typeof c === 'string' ? c : c.className.split(' ')[0]));
    deliver(vmMessage());
    assert.deepEqual(order(), ['vm-views', 'memory-row', 'screen-block']);
    assert.deepEqual(machineEl().querySelector('div.memory-row')!.children.map((c) => (c as FakeElement).className), ['global-section', 'ram-section']);
    deliver(vmMessage({}, { fromJack: true, steps: 6 }));
    assert.deepEqual(order(), ['screen-block', 'vm-views']);
    const last = root.children[root.children.length - 1] as FakeElement;
    assert.equal(last.className, 'memory-row');
    deliver(baseState());
    assert.deepEqual(order(), ['screen-block', 'vm-views']);
});

test('parseComputerMessage accepts well-formed messages and rejects wrong field types', () => {
    assert.deepEqual(parseComputerMessage({ type: 'ready' }), { type: 'ready' });
    assert.ok(parseComputerMessage({ type: 'setup', script: '/w/A.tst', program: 1 }));
    assert.ok(parseComputerMessage({ type: 'setup', script: null, program: 1 }));
    assert.ok(parseComputerMessage({ type: 'setup', browse: true, program: 1 }));
    assert.ok(parseComputerMessage({ type: 'openSource', file: '/w/Main.vm', line: null, program: 1 }));
    assert.equal(parseComputerMessage({ type: 'setup', script: 42, program: 1 }), null);
    assert.equal(parseComputerMessage({ type: 'setup', script: { path: '/w' }, program: 1 }), null);
    assert.equal(parseComputerMessage({ type: 'openSource', file: ['/w/Main.vm'], line: 0, program: 1 }), null);
    assert.equal(parseComputerMessage({ type: 'openSource', file: '/w/Main.vm', line: '3', program: 1 }), null);
    assert.equal(parseComputerMessage({ type: 'openScriptAt', script: '/w/A.tst', line: 1.5, program: 1 }), null);
    assert.equal(parseComputerMessage({ type: 'runTest', script: 7, program: 1 }), null);
    assert.equal(parseComputerMessage({ type: 'set', target: 'RAM', value: 3, program: 1 }), null);
    assert.equal(parseComputerMessage({ type: 'step', program: 1, unit: 'everything' }), null);
    assert.equal(parseComputerMessage({ type: 'run' }), null, 'actions carry the program they are for');
    assert.equal(parseComputerMessage({ type: 'nope', program: 1 }), null);
    assert.equal(parseComputerMessage({ type: 'toString', program: 1 }), null);
    assert.equal(parseComputerMessage(null), null);
    assert.equal(parseComputerMessage('run'), null);
});

test('VM states from the current engine: segments.frame, capped frame values and counts', () => {
    const { root, deliver } = mountComputerWebview();
    const segments = { ...vmMachine().segments!, frame: { function: 'Main.fib', builtin: null } };
    deliver(vmMessage({}, { segments }));
    assert.ok(root.querySelectorAll('section.vm-views h2').some((h) => h.textContent === "Main.fib's segments"));
    // A step with the frame entry (which has no cells) must not stop the drawing.
    const callStack = [
        { function: 'Main.big', file: '/work/Main.vm', line: 2, locals: Array.from({ length: 64 }, () => 0), arguments: [1, 2], localCount: 70, argumentCount: 2 },
    ];
    deliver(vmMessage({}, { steps: 6, segments: { ...segments, frame: { function: 'Keyboard.readChar', builtin: 'Keyboard.readChar' } }, callStack }));
    assert.equal(root.querySelector('p.status')?.textContent.endsWith('6 steps'), true);
    assert.ok(root.querySelectorAll('section.vm-views h2').some((h) => h.textContent === "Keyboard.readChar's segments — waiting in Keyboard.readChar"));
    root.querySelectorAll('ol.calls .call-toggle')[0].dispatch('click');
    const dds = root.querySelectorAll('ol.calls dd').map((d) => d.textContent);
    assert.equal(dds[0], '1, 2');
    assert.match(dds[1], /^0(, 0){63}, … 6 more$/);
});
