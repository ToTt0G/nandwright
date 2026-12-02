// The Hack computer panel (runs inside a VS Code webview): the screen, the
// keyboard, the registers and the memory of a running program. The extension
// owns the emulator; this file draws what it is sent and reports what the
// student does.

import { memoryStartForAddress } from '../inspectRow';
import type {
    ChipTest,
    Expected,
    ExpectedImage,
    GlobalStackRegion,
    InspectedMismatch,
    InspectedRow,
    MachineState,
    ScriptChoice,
    VmSegment,
    VmSetup,
} from '../runtime/protocol';
import { Radix, cellMatchesExpected, formatValue, hackKeyCode, keyName, typedValue } from '../values';

declare function acquireVsCodeApi(): {
    postMessage(message: unknown): void;
    getState(): any;
    setState(state: any): void;
};

export type ToComputer =
    | {
          type: 'state';
          target: number;
          state: MachineState | null;
          running: boolean;
          problem: string | null;
          title: string;
          expected?: Expected | null;
          expectedVersion?: number;
          expectedImage?: ExpectedImage | null;
          test?: ChipTest | null;
          /** Every script that tests the program; a picker shows when there are several. */
          scripts?: ScriptChoice[];
          /** The compare row the machine was jumped to, if any. */
          inspected?: InspectedRow | null;
          /** VM: how memory was set up for a program without a bootstrap. */
          setup?: VmSetup | null;
      }
    | { type: 'rejected'; target: number; message: string };

type Ready = { type: 'ready'; memoryStart?: number; speed?: number };
type ComputerAction =
    | { type: 'run' }
    | { type: 'pause' }
    | { type: 'step'; unit?: 'command' | 'line' }
    | { type: 'reset' }
    | { type: 'speed'; speed: number }
    | { type: 'key'; code: number }
    | { type: 'memory'; start: number }
    | { type: 'set'; target: string; address?: number; value: string }
    | { type: 'runTest'; script?: string }
    | { type: 'openExpected' }
    | { type: 'openExpectedImage' }
    | { type: 'compareOutput'; script?: string }
    | { type: 'selectScript'; script: string }
    | { type: 'inspectRow'; script?: string; line: number; rowIndex: number; expectedVersion?: number }
    | { type: 'openScriptAt'; script: string; line: number }
    | { type: 'debugScript'; script: string }
    /** Set up memory with this script (null: none), or `browse` for another .tst file. */
    | { type: 'setup'; script?: string | null; browse?: boolean }
    /** Open a source file of the running program at a zero-based line. */
    | { type: 'openSource'; file: string; line: number | null };

export type ComputerCommand = Ready | ComputerAction;
export type FromComputer = Ready | (ComputerAction & { program: number });

const vscode = acquireVsCodeApi();
let target: number | undefined;
function send(message: ComputerAction): void {
    if (target !== undefined) {
        vscode.postMessage({ ...message, program: target });
    }
}

const WIDTH = 512;
const HEIGHT = 256;
const ROWS = 16;

const saved = vscode.getState() ?? {};
let radix: Radix = saved.radix ?? 'dec';
let speed: number = saved.speed ?? 0;
let memoryStart: number = saved.memoryStart ?? 0;
let state: MachineState | null = null;
let running = false;
let problem: string | null = null;
let expected: Expected | null = null;
let expectedVersion: number | undefined;
let expectedImage: ExpectedImage | null = null;
let test: ChipTest | null = null;
let scripts: ScriptChoice[] = [];
let inspected: InspectedRow | null = null;
let setup: VmSetup | null = null;
let setupDirty = true;
let expectedDirty = true;
let inspectDirty = true;
let imageDirty = true;
let heldKey = 0;

function remember(): void {
    vscode.setState({ radix, speed, memoryStart });
}

function element<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attributes: Record<string, string> = {},
    ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) {
        if (name === 'class') {
            node.className = value;
        } else {
            node.setAttribute(name, value);
        }
    }
    node.append(...children);
    return node;
}

// ---- The fixed skeleton: built once, then updated in place, so that focus
// (the keyboard!) and the canvas survive every frame. ----

const root = document.getElementById('root')!;
const title = element('h1', {}, '');
const status = element('p', { class: 'status', role: 'status', 'aria-live': 'polite' });
const banner = element('div', { class: 'problem', role: 'alert', hidden: '' });
const inspectBanner = element('div', { class: 'inspect-banner', role: 'status', 'aria-live': 'polite', 'aria-label': 'Inspected test row', hidden: '' });

const runButton = element('button', { type: 'button', class: 'primary' }, 'Run');
const stepButton = element('button', { type: 'button', class: 'secondary', title: 'Execute one instruction' }, 'Step');
const stepLineButton = element(
    'button',
    { type: 'button', class: 'secondary', title: 'Run until the next line of the Jack program (calls are stepped over)', hidden: '' },
    'Step line',
);
const resetButton = element(
    'button',
    { type: 'button', class: 'secondary', title: 'Load the program again and clear memory' },
    'Reset',
);
const speedSelect = element('select', { 'aria-label': 'Speed', title: 'How fast the program runs' });
for (const [value, label] of [
    [0, 'Full speed'],
    [20000, 'Fast (20,000 steps/s)'],
    [200, 'Medium (200 steps/s)'],
    [5, 'Slow (5 steps/s)'],
] as const) {
    const option = element('option', { value: String(value) }, label);
    option.selected = value === speed;
    speedSelect.append(option);
}

const canvas = element('canvas', { width: String(WIDTH), height: String(HEIGHT) });
const screen = element(
    'div',
    {
        class: 'screen',
        tabindex: '0',
        role: 'application',
        'aria-label': 'Hack screen. While it has focus, the keys you press go to the Hack keyboard.',
    },
    canvas,
);
const keyboardHint = element('p', { class: 'hint keyboard' });
const expectedScreenSection = element('section', { hidden: '' });
const expectedSection = element('section', { hidden: '' });
const expectedHeader = element('div', {});
const expectedScroll = element('div', { class: 'expected-scroll', tabindex: '0', role: 'region', 'aria-label': 'Expected output', hidden: '' });
const expectedTable = element('table', { class: 'expected' });
const expectedMore = element('p', { class: 'hint', hidden: '' });
expectedScroll.append(expectedTable);
expectedSection.append(element('h2', {}, 'Expected output'), expectedHeader, expectedScroll, expectedMore);
let mountedExpectedPath: string | null = null;

const registers = element('div', { class: 'registers', role: 'table', 'aria-label': 'Registers' });
const badge = element('span', { class: 'badge' }, '');

// ---- VM views: the setup, the next command, the stacks, the segments ----

const setupSelect = element('select', {
    'aria-label': 'Setup script',
    title: 'The test script whose first commands (set sp 256, set local 300, …) set up memory before the program runs',
});
const setupPicker = element('label', { class: 'setup-picker', hidden: '' }, 'Setup ', setupSelect);
const setupNotice = element('div', { class: 'setup-notice', role: 'status', 'aria-live': 'polite', hidden: '' });
const unsetBanner = element('div', { class: 'unset-banner', role: 'alert', hidden: '' });
const explainBar = element('p', { class: 'explain', role: 'status', 'aria-live': 'polite', hidden: '' });
const legend = element(
    'p',
    { class: 'legend', 'aria-label': 'Highlight legend' },
    element('span', { class: 'key reads' }, 'R'),
    ' will be read · ',
    element('span', { class: 'key writes' }, 'W'),
    ' will be written · ',
    element('span', { class: 'key changed' }, '•'),
    ' changed by the last step',
);
const workingStack = element('ol', { class: 'work-stack', 'aria-label': 'Stack of the current function, top first' });
const callStack = element('ol', { class: 'calls', 'aria-label': 'Call Stack, innermost first' });
const segmentCards = element('div', { class: 'segments' });
const segmentsHeading = element('h2', {}, 'Segments');
const scriptPane = element('details', { class: 'script-pane', hidden: '' });
const globalStack = element('table', { class: 'gstack', 'aria-label': 'Global Stack, newest first' });
const globalMore = element('p', { class: 'hint', hidden: '' });
const vmViews = element(
    'section',
    { class: 'vm-views', 'aria-label': 'VM memory', hidden: '' },
    legend,
    element(
        'div',
        { class: 'vm-grid' },
        element('div', { class: 'vm-col' }, element('h2', {}, 'Stack'), workingStack, element('h2', {}, 'Call Stack'), callStack),
        element('div', { class: 'vm-col' }, segmentsHeading, segmentCards),
        scriptPane,
    ),
);
/** Why the Global Stack cannot show RAM[start..SP-1]: SP points outside the stack. */
const globalSpNote = element('p', { class: 'sp-invalid muted', role: 'status', hidden: '' });
const globalSection = element('div', { class: 'global-section', hidden: '' }, element('h2', {}, 'Global Stack'), globalSpNote, globalStack, globalMore);
const screenBlock = element('div', { class: 'screen-block' });
const machine = element('div', { class: 'machine' }, screenBlock, vmViews);
/** Call stack frames the student opened, by depth from the bottom and function. */
const openFrames = new Set<string>();
/** Cells that changed with the last step (RAM addresses) and registers that did. */
let changedCells = new Set<number>();
let changedRegisters = new Set<string>();
/** The changed cells flash once, on the first draw after the step. */
let flashPending = false;
let lastVmDraw = 0;
let lastDrawRunning = false;
/** While running, the VM views are redrawn at most this often. */
const RUNNING_DRAW_MS = 250;
const memoryBody = element('tbody', {});
const addressInput = element('input', {
    class: 'address',
    type: 'text',
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': 'Show memory from this address',
});
const rejected = element('p', { class: 'rejected', 'aria-live': 'polite' });

function radixPicker(): HTMLElement {
    const group = element('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'Number format' });
    const options: [Radix, string][] = [
        ['dec', 'Decimal'],
        ['bin', 'Binary'],
        ['hex', 'Hex'],
    ];
    for (const [value, label] of options) {
        const button = element('button', { type: 'button', role: 'radio', 'data-radix': value }, label);
        button.addEventListener('click', () => {
            radix = value;
            remember();
            update();
        });
        group.append(button);
    }
    return group;
}
const picker = radixPicker();

function jump(label: string, address: number, hint: string): HTMLElement {
    const button = element('button', { type: 'button', class: 'link', title: hint }, label);
    button.addEventListener('click', () => showMemory(address));
    return button;
}

/** The RAM cells SP, LCL, ARG, THIS and THAT live in. */
const POINTER_ADDRESSES: Record<string, number> = { SP: 0, LCL: 1, ARG: 2, THIS: 3, THAT: 4 };

/** The mismatches of the inspected row while the machine is still at that row. */
function liveMismatches(): InspectedMismatch[] {
    return inspected && !inspected.stepped ? inspected.mismatches : [];
}

function inspectRow(index: number): void {
    if (!expected || expected.lines[index] === undefined) {
        return;
    }
    send({
        type: 'inspectRow',
        ...(test?.scriptPath ? { script: test.scriptPath } : {}),
        line: expected.lines[index],
        rowIndex: index,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
}

function updateInspection(): void {
    if (!inspectDirty) {
        return;
    }
    inspectDirty = false;
    inspectBanner.hidden = !inspected;
    if (!inspected) {
        inspectBanner.replaceChildren();
        return;
    }
    const row = inspected;
    const heading = row.stepped
        ? `Stepped from ${row.script} · row ${row.rowIndex + 1} (line ${row.compareLine})`
        : `Inspecting ${row.script} · row ${row.rowIndex + 1} (line ${row.compareLine})`;
    const nodes: Node[] = [element('strong', { class: 'inspect-title' }, heading)];
    if (row.stepped) {
        nodes.push(element('p', { class: 'hint' }, 'The machine has moved on since that row: Reset to start over, or inspect a row again.'));
    } else if (row.mismatches.length === 0 && row.differs) {
        nodes.push(element('p', { class: 'hint' }, 'This row differs (line format or column count does not match).'));
    } else if (row.mismatches.length === 0) {
        nodes.push(element('p', { class: 'hint' }, 'This row matches. The machine is shown as the test left it at this row.'));
    } else {
        const chips = element('ul', { class: 'mismatches', 'aria-label': 'Values that differ on this row' });
        for (const mismatch of row.mismatches) {
            const text = `${mismatch.column}: expected ${mismatch.expected}, got ${mismatch.actual}`;
            const address = mismatch.target === 'RAM' ? mismatch.address : undefined;
            if (address !== undefined) {
                const chip = element('button', { type: 'button', class: 'chip', title: `Show RAM[${address}] in Memory` }, text);
                chip.addEventListener('click', () => showMemory(memoryStartForAddress(address, ROWS)));
                chips.append(element('li', {}, chip));
            } else {
                chips.append(element('li', {}, element('span', { class: 'chip' }, text)));
            }
        }
        nodes.push(chips);
    }
    const actions = element('div', { class: 'toolbar' });
    if (row.scriptLine !== null) {
        const open = element(
            'button',
            { type: 'button', class: 'secondary', title: 'Show where the script stopped' },
            `Open ${row.script}:${row.scriptLine}`,
        );
        const line = row.scriptLine;
        open.addEventListener('click', () => send({ type: 'openScriptAt', script: row.scriptPath, line }));
        actions.append(open);
    }
    const debug = element('button', { type: 'button', class: 'secondary', title: `Step through ${row.script} in the debugger` }, 'Debug script');
    debug.addEventListener('click', () => send({ type: 'debugScript', script: row.scriptPath }));
    const reset = element('button', { type: 'button', class: 'secondary', title: 'Leave the inspection and load the program again' }, 'Reset');
    reset.addEventListener('click', () => send({ type: 'reset' }));
    actions.append(debug, reset);
    nodes.push(actions);
    inspectBanner.replaceChildren(...nodes);
}

function showMemory(address: number): void {
    memoryStart = Math.max(0, Math.min(24576 - ROWS + 1, address));
    remember();
    send({ type: 'memory', start: memoryStart });
}

function build(): void {
    const header = element('header', {}, title, badge, element('span', { class: 'spacer' }), setupPicker);
    const toolbar = element(
        'div',
        { class: 'toolbar', role: 'toolbar', 'aria-label': 'Program' },
        runButton,
        stepLineButton,
        stepButton,
        resetButton,
        speedSelect,
    );
    const memoryTools = element(
        'div',
        { class: 'toolbar memory-tools' },
        element('label', { class: 'address-label' }, 'From address ', addressInput),
        jump('R0', 0, 'RAM[0], where R0 to R15 and SP, LCL, ARG, THIS, THAT live'),
        jump('Variables', 16, 'RAM[16], where the assembler puts variables'),
        jump('Stack', 256, 'RAM[256], where the VM stack starts'),
        jump('Screen', 16384, 'RAM[16384], the first word of the screen'),
        jump('Keyboard', 24576 - ROWS + 1, 'RAM[24576], the keyboard'),
        element('span', { class: 'spacer' }),
        picker,
    );
    const memory = element(
        'table',
        { class: 'memory' },
        element(
            'thead',
            {},
            element('tr', {}, element('th', { scope: 'col' }, 'Address'), element('th', { scope: 'col' }, 'Value')),
        ),
        memoryBody,
    );
    screenBlock.replaceChildren(screen, keyboardHint, expectedScreenSection);
    const ramSection = element('div', { class: 'ram-section' }, element('h2', {}, 'Memory'), memoryTools, rejected, memory);
    memoryRow.replaceChildren(globalSection, ramSection);
    top = [header, banner, setupNotice, unsetBanner, toolbar, status, explainBar, inspectBanner];
    arrange(false);
}

const memoryRow = element('div', { class: 'memory-row' });
let top: HTMLElement[] = [];
let arrangedVmFirst: boolean | null = null;

/**
 * Lays the panel out. A VM program (not Jack) puts its stacks and segments
 * first, then the Global Stack beside the RAM, then the screen; otherwise the
 * screen comes first and the memory last.
 */
function arrange(vmFirst: boolean): void {
    if (arrangedVmFirst === vmFirst) {
        return;
    }
    arrangedVmFirst = vmFirst;
    const registersBlock = [element('h2', {}, 'Registers'), registers];
    if (vmFirst) {
        machine.replaceChildren(vmViews, memoryRow, screenBlock);
        root.replaceChildren(...top, machine, expectedSection, ...registersBlock);
    } else {
        machine.replaceChildren(screenBlock, vmViews);
        root.replaceChildren(...top, machine, expectedSection, ...registersBlock, memoryRow);
    }
}

// ---- Screen ----

const context = canvas.getContext('2d')!;
const image = context.createImageData(WIDTH, HEIGHT);
const pixels = new Uint32Array(image.data.buffer);
const WHITE = 0xffffffff;
const BLACK = 0xff000000;
pixels.fill(WHITE);
context.putImageData(image, 0, 0);

/** Draws the 8192 screen words (four hex digits each; bit 0 is the leftmost pixel). */
function draw(hex: string): void {
    for (let word = 0; word < 8192; word++) {
        const value = parseInt(hex.substr(word * 4, 4), 16);
        const base = word * 16;
        for (let bit = 0; bit < 16; bit++) {
            pixels[base + bit] = (value >> bit) & 1 ? BLACK : WHITE;
        }
    }
    context.putImageData(image, 0, 0);
}

// ---- Keyboard ----

function press(code: number): void {
    if (code !== heldKey) {
        heldKey = code;
        send({ type: 'key', code });
        updateKeyboard();
    }
}

screen.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
        return; // Tab leaves the screen, so the panel stays usable from the keyboard.
    }
    const code = hackKeyCode(event);
    if (code !== undefined) {
        event.preventDefault();
        press(code);
    }
});
screen.addEventListener('keyup', () => press(0));
screen.addEventListener('blur', () => {
    press(0);
    updateKeyboard();
});
screen.addEventListener('focus', updateKeyboard);

function updateKeyboard(): void {
    const focused = document.activeElement === screen;
    keyboardHint.textContent = !focused
        ? 'Click the screen to type on the Hack keyboard.'
        : heldKey
          ? `Keyboard: ${keyName(heldKey)} is down (code ${heldKey}).`
          : 'Keyboard is active: the keys you press go to the program. Tab leaves.';
}

// ---- Controls ----

runButton.addEventListener('click', () => send({ type: running ? 'pause' : 'run' }));
stepButton.addEventListener('click', () => send({ type: 'step', unit: 'command' }));
stepLineButton.addEventListener('click', () => send({ type: 'step', unit: 'line' }));
resetButton.addEventListener('click', () => send({ type: 'reset' }));
speedSelect.addEventListener('change', () => {
    speed = Number(speedSelect.value);
    remember();
    send({ type: 'speed', speed });
});
addressInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
        const address = Number(addressInput.value.trim());
        if (Number.isInteger(address) && address >= 0 && address <= 24576) {
            showMemory(address);
        } else {
            rejected.textContent = 'An address is a number from 0 to 24576.';
        }
    }
});

function cellInput(label: string, value: number, onCommit: (text: string) => void): HTMLInputElement {
    const input = element('input', { class: 'cell', type: 'text', spellcheck: 'false', autocomplete: 'off', 'aria-label': label });
    const shown = formatValue(value, 16, radix);
    const program = target;
    input.value = shown;
    input.disabled = running;
    const commit = () => {
        const text = input.value.trim();
        if (program === target && text !== shown) {
            onCommit(typedValue(text, radix));
        }
    };
    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            commit();
        } else if (event.key === 'Escape') {
            input.value = shown;
        }
    });
    input.addEventListener('blur', commit);
    return input;
}

const REGISTER_HINTS: Record<string, string> = {
    A: 'The address register',
    D: 'The data register',
    PC: 'The program counter: the address of the next instruction',
    M: 'RAM[A]: the memory cell A points at',
    SP: 'The stack pointer, RAM[0]: the address just above the top of the stack',
    LCL: 'RAM[1]: where the local variables of the current function start',
    ARG: 'RAM[2]: where the arguments of the current function start',
    THIS: 'RAM[3]: the base of the this segment (the current object)',
    THAT: 'RAM[4]: the base of the that segment (the current array)',
};

/** Text with its `backtick` spans as <code> elements (built as nodes, never as HTML). */
function withCode(text: string): (Node | string)[] {
    return text.split(/(`[^`\n]+`)/).filter(Boolean).map((part) => (/^`[^`]+`$/.test(part) ? element('code', {}, part.slice(1, -1)) : part));
}

/** `1 step`, `2 steps`. */
function plural(count: number, word: string): string {
    return `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`;
}

function fileName(file: string | null): string {
    return file ? file.split(/[\\/]/).pop()! : '';
}

const MARKS = { match: '✓', differ: '✗', unreached: '–' } as const;

function testSummary(run: ChipTest): { text: string; fails: boolean } {
    const compared = run.comparedRows ?? Math.max(0, (run.comparedLines ?? 0) - 1);
    const differing = run.differingRows ?? run.failureCount ?? 0;
    const tag = run.sourceLabel ? `${run.script} (${run.sourceLabel})` : run.script;
    switch (run.status) {
        case 'none':
            return { text: 'Not run yet.', fails: false };
        case 'running':
            return { text: `Running ${run.script}…`, fails: false };
        case 'stale':
            return { text: 'Edited since the last run. Save or press Run test to check again.', fails: false };
    }
    switch (run.kind) {
        case 'passed':
            return { text: `${tag} passes: all ${compared} rows match.`, fails: false };
        case 'failed':
            if (differing === 0 && run.firstFailureReason) {
                return { text: `${tag} fails: ${run.firstFailureReason}.`, fails: true };
            }
            return { text: `${tag} fails: ${differing} of ${compared} rows differ.`, fails: true };
        case 'error':
            return { text: `${tag} stopped with an error: ${run.message ?? ''}`, fails: true };
        default:
            return { text: `${tag} did not give a result: ${run.message ?? ''}`, fails: false };
    }
}

function updateExpected(): void {
    if (imageDirty) {
        imageDirty = false;
        expectedScreenSection.hidden = !expectedImage;
        if (expectedImage) {
            const open = element('button', { type: 'button', class: 'link-inline' }, expectedImage.name);
            open.addEventListener('click', () => send({ type: 'openExpectedImage' }));
            const hint = element('p', { class: 'hint' }, 'From ');
            hint.append(open, ': compare the Hack screen above with this expected image.');
            const frame = element(
                'div',
                { class: 'expected-screen' },
                element('img', { src: expectedImage.dataUrl, alt: `Expected screen output from ${expectedImage.name}` }),
            );
            expectedScreenSection.replaceChildren(element('h2', {}, 'Expected screen'), hint, frame);
        } else {
            expectedScreenSection.replaceChildren();
        }
    }

    if (!expectedDirty) {
        return;
    }
    expectedDirty = false;
    if (!expected && !test) {
        expectedSection.hidden = true;
        expectedHeader.replaceChildren();
        expectedTable.replaceChildren();
        expectedScroll.hidden = true;
        expectedMore.hidden = true;
        mountedExpectedPath = null;
        return;
    }
    expectedSection.hidden = false;

    // Remember scroll position and button focus inside the expected section.
    const sameFile = expected !== null && expected.path === mountedExpectedPath;
    const savedScrollTop = sameFile ? expectedScroll.scrollTop : 0;
    const savedScrollLeft = sameFile ? expectedScroll.scrollLeft : 0;
    const activeAction = (document.activeElement as HTMLElement | null)?.getAttribute('data-expected-action');
    mountedExpectedPath = expected?.path ?? null;

    const activeRow = (document.activeElement as HTMLElement | null)?.getAttribute('data-row');
    const headerNodes: Node[] = [];
    if (scripts.length > 1) {
        const picker = element('select', { 'data-expected-action': 'script', 'aria-label': 'Test script', title: 'Which test script to show' });
        const shown = test?.scriptPath ?? inspected?.scriptPath;
        for (const choice of scripts) {
            const option = element('option', { value: choice.path }, choice.name);
            option.selected = choice.path === shown;
            picker.append(option);
        }
        if (shown) {
            picker.value = shown;
        }
        picker.addEventListener('change', () => send({ type: 'selectScript', script: picker.value }));
        headerNodes.push(element('label', { class: 'script-picker' }, 'Test script ', picker));
    }
    if (expected) {
        const open = element('button', { type: 'button', class: 'link-inline', 'data-expected-action': 'open' }, expected.name);
        open.addEventListener('click', () => send({ type: 'openExpected' }));
        const hint = element('p', { class: 'hint' }, 'From ');
        hint.append(open, ': what the test script compares your program with.');
        headerNodes.push(hint);
    }
    if (test) {
        const scriptPath = test.scriptPath;
        const bar = element('div', { class: 'test-run' });
        const { text, fails } = testSummary(test);
        bar.append(element('span', { class: `summary${fails ? ' fails' : ''}`, role: 'status' }, text));
        if (expected && test.status === 'current' && (test.kind === 'passed' || test.kind === 'failed')) {
            const diffButton = element(
                'button',
                { type: 'button', class: 'secondary', 'data-expected-action': 'diff', title: 'Compare actual .out with expected .cmp' },
                'Diff .out ↔ .cmp',
            );
            diffButton.addEventListener('click', () => send({ type: 'compareOutput', ...(scriptPath ? { script: scriptPath } : {}) }));
            bar.append(diffButton);
        }
        const firstDiffer = test.status === 'current' && test.kind === 'failed' && test.rows ? test.rows.indexOf('differ') : -1;
        if (expected && firstDiffer >= 0 && expected.lines[firstDiffer] !== undefined) {
            const inspectButton = element(
                'button',
                {
                    type: 'button',
                    class: 'secondary',
                    'data-expected-action': 'inspectFirst',
                    title: `Show the machine as it was at the first row that differs (line ${expected.lines[firstDiffer]})`,
                },
                'Inspect failure',
            );
            inspectButton.addEventListener('click', () => inspectRow(firstDiffer));
            bar.append(inspectButton);
        }
        const button = element(
            'button',
            { type: 'button', class: 'secondary', 'data-expected-action': 'run', title: `Run ${test.script}` },
            'Run test',
        );
        if (test.status === 'running') {
            button.setAttribute('disabled', '');
        }
        button.addEventListener('click', () => send({ type: 'runTest', ...(scriptPath ? { script: scriptPath } : {}) }));
        bar.append(button);
        headerNodes.push(bar);
    }
    expectedHeader.replaceChildren(...headerNodes);

    if (expected) {
        const marks = test?.status === 'current' && test.rows ? test.rows : null;
        const actualRows = (marks && test?.actual) || {};
        const head = element('tr', {});
        if (marks) {
            head.append(element('th', { scope: 'col', class: 'mark', 'aria-label': 'Last test run' }));
        }
        expected.header.forEach((cell) => head.append(element('th', { scope: 'col' }, cell)));
        const body = element('tbody', {});
        for (const [index, row] of expected.rows.entries()) {
            const mark = marks?.[index];
            const reached = mark === 'match' || mark === 'differ';
            const tr = element('tr', {});
            const current =
                reached
                && inspected !== null
                && inspected.compareLine === expected.lines[index]
                && inspected.scriptPath === test?.scriptPath;
            if (reached) {
                tr.className = current ? 'inspectable inspected' : 'inspectable';
                tr.setAttribute('data-row', String(index));
                tr.setAttribute('title', `Click to see the machine at this row (line ${expected.lines[index]})`);
                if (current) {
                    tr.setAttribute('aria-current', 'true');
                }
                tr.addEventListener('click', () => inspectRow(index));
            }
            const produced = mark === 'differ' ? actualRows[index] : undefined;
            const rawExpectedRow = expected.rawRows?.[index];
            let blamedCell = false;
            const dataCells: HTMLElement[] = [];
            row.forEach((cell, i) => {
                const rawActual = produced?.[i];
                const rawExpected = rawExpectedRow?.[i];
                const cellDiffers =
                    rawActual !== undefined
                    && (rawExpected !== undefined
                        ? !cellMatchesExpected(rawExpected, rawActual)
                        : !/^\*+$/.test(cell) && rawActual.trim() !== cell);
                if (cellDiffers && rawActual !== undefined) {
                    blamedCell = true;
                    const gave = rawActual.trim();
                    const detail = gave === cell ? 'spacing differs' : `got ${gave}`;
                    const text = `Expected ${cell}, your program gave ${gave} (${detail})`;
                    const td = element('td', { class: 'differs', title: text, 'aria-label': text }, `${cell} ✗`);
                    td.append(element('span', { class: 'got' }, detail));
                    dataCells.push(td);
                } else {
                    dataCells.push(element('td', {}, cell));
                }
            });
            if (marks) {
                const lineNote =
                    mark === 'differ' && !blamedCell
                        ? 'This row differs (line format or column count does not match).'
                        : mark === 'differ'
                          ? `This row differs. Your program gave: ${produced ? `|${produced.join('|')}|` : ''}`
                          : mark === 'match'
                            ? 'This row matches'
                            : 'The test did not reach this row';
                if (reached) {
                    const label = `Inspect row ${index + 1} (${mark === 'differ' ? 'differs' : 'matches'}, line ${expected.lines[index]})`;
                    const button = element(
                        'button',
                        { type: 'button', class: 'mark-button', 'data-inspect-row': String(index), title: lineNote, 'aria-label': label },
                        MARKS[mark],
                    );
                    button.addEventListener('click', (event: MouseEvent) => {
                        event.stopPropagation();
                        inspectRow(index);
                    });
                    tr.append(element('td', { class: `mark ${mark}`, title: lineNote }, button));
                } else {
                    tr.append(element('td', { class: `mark ${mark ?? 'unreached'}`, title: lineNote, 'aria-label': lineNote }, MARKS[mark ?? 'unreached']));
                }
            }
            tr.append(...dataCells);
            body.append(tr);
        }
        expectedTable.replaceChildren(element('thead', {}, head), body);
        expectedScroll.hidden = false;
        expectedScroll.scrollTop = savedScrollTop;
        expectedScroll.scrollLeft = savedScrollLeft;
        if (expected.more > 0) {
            expectedMore.hidden = false;
            expectedMore.textContent = `${expected.more} more rows are in ${expected.name}.`;
        } else {
            expectedMore.hidden = true;
            expectedMore.textContent = '';
        }
    } else {
        expectedTable.replaceChildren();
        expectedScroll.hidden = true;
        expectedMore.hidden = true;
        expectedMore.textContent = '';
    }

    if (activeAction) {
        const refocus = expectedHeader.querySelector(`[data-expected-action="${activeAction}"]`) as HTMLElement | null;
        refocus?.focus();
    } else if (activeRow) {
        const refocus = expectedTable.querySelector(`tr[data-row="${activeRow}"]`) as HTMLElement | null;
        refocus?.focus();
    }
}

function update(): void {
    updateExpected();
    updateInspection();
    updateSetup();
    banner.hidden = !problem;
    banner.replaceChildren(element('strong', {}, 'The program stopped.'), element('pre', {}, problem ?? ''));
    picker.querySelectorAll('button').forEach((button) => {
        const selected = button.getAttribute('data-radix') === radix;
        button.classList.toggle('selected', selected);
        button.setAttribute('aria-checked', String(selected));
    });
    runButton.textContent = running ? 'Pause' : 'Run';
    runButton.title = running ? 'Pause the program' : 'Run the program';
    stepButton.disabled = running;
    if (!state) {
        badge.textContent = '';
        runButton.disabled = stepButton.disabled = true;
        stepLineButton.hidden = true;
        vmViews.hidden = globalSection.hidden = explainBar.hidden = unsetBanner.hidden = true;
        root.classList.toggle('vm-mode', false);
        registers.replaceChildren();
        memoryBody.replaceChildren();
        status.textContent = problem ? '' : 'Loading the program…';
        return;
    }
    const vm = state.kind === 'vm';
    badge.textContent = vm ? 'VM emulator' : 'Hack computer';
    stepLineButton.hidden = !state.fromJack;
    stepButton.title = vm ? 'Execute one VM command' : 'Execute one instruction';
    const pc = state.registers.find((r) => r.name === 'PC')?.value ?? 0;
    const where =
        state.line !== null
            ? `${vm && state.file ? `${fileName(state.file)} ` : ''}line ${state.line + 1}`
            : vm
              ? (state.function ?? 'the program')
              : `ROM[${pc}]`;
    const steps = plural(state.steps, 'step');
    const finished = state.status === 'error' || state.status === 'halted';
    status.textContent = running
        ? state.status === 'waiting'
            ? `Waiting for a key · click the screen and type · ${steps}`
            : state.status === 'sleeping'
              ? `Running (in Sys.wait) · ${steps}`
              : `Running · ${steps}`
        : state.status === 'error'
          ? `Stopped at ${where}`
          : state.status === 'halted'
            ? `The program ended · ${steps}`
            : `${state.status === 'breakpoint' ? 'Breakpoint' : 'Paused'} at ${where} · next: ${state.instruction} · ${steps}`;
    runButton.disabled = finished;
    stepButton.disabled = running || finished;
    stepLineButton.disabled = running || finished;

    root.classList.toggle('vm-mode', vm);
    machine.classList.toggle('vm-first', vm && !state.fromJack);
    arrange(vm && !state.fromJack);
    explainBar.hidden = !vm || running || finished || !state.explain;
    if (!explainBar.hidden) {
        explainBar.replaceChildren(element('span', { class: 'explain-label' }, 'Next'), ' ', ...withCode(state.explain ?? ''));
    }
    updateUnsetBanner(state);
    vmViews.hidden = !vm;
    globalSection.hidden = !vm || !state.globalStack;
    if (vm) {
        const now = Date.now();
        // While running, redraw now and then; the first frame of a run clears the paused highlights at once.
        if (!running || !lastDrawRunning || now - lastVmDraw >= RUNNING_DRAW_MS) {
            lastVmDraw = now;
            lastDrawRunning = running;
            drawVm(state);
        }
    }

    const focusedLabel = (document.activeElement as HTMLElement | null)?.getAttribute('aria-label');
    const differing = liveMismatches();
    const flash = flashPending && !running ? ' flash' : '';
    const touches = vm && !running ? state.touches : null;
    registers.replaceChildren();
    for (const register of state.registers) {
        const mismatch = differing.find((m) => m.target === 'register' && m.name === register.name);
        const row = element('div', {
            class: ['register', mismatch ? 'differs' : '', changedRegisters.has(register.name) ? `changed${flash}` : ''].filter(Boolean).join(' '),
            role: 'row',
            title: mismatch
                ? `${register.name}: the test expected ${mismatch.expected}, the program had ${mismatch.actual}`
                : (REGISTER_HINTS[register.name] ?? ''),
        });
        row.append(element('span', { class: 'register-name', role: 'rowheader' }, register.name));
        if (register.value === null) {
            row.append(element('span', { class: 'value muted', role: 'cell' }, 'not a RAM address'));
        } else if (register.name === 'M') {
            row.append(element('span', { class: 'value', role: 'cell' }, formatValue(register.value, 16, radix)));
        } else {
            row.append(
                cellInput(register.name, register.value, (text) => send({ type: 'set', target: register.name, value: text })),
            );
        }
        if (mismatch) {
            row.append(element('span', { class: 'got' }, `expected ${mismatch.expected}`));
        }
        registers.append(row);
    }

    if (state.ram) {
        addressInput.value = String(state.ram.start);
        memoryBody.replaceChildren();
        const a = state.registers.find((r) => r.name === 'A')?.value;
        state.ram.values.forEach((value, i) => {
            const address = state!.ram!.start + i;
            const name = symbolFor(address);
            const mismatch = differing.find(
                (m) =>
                    (m.target === 'RAM' && m.address === address)
                    || (m.target === 'register' && m.name !== undefined && POINTER_ADDRESSES[m.name] === address),
            );
            const classes = [address === a ? 'pointed' : '', mismatch ? 'differs' : '', ...cellMarks(address, touches)].filter(Boolean).join(' ');
            const row = element('tr', { class: classes });
            if (mismatch) {
                row.setAttribute('title', `${mismatch.column}: the test expected ${mismatch.expected}, the program had ${mismatch.actual}`);
            }
            row.append(
                element(
                    'th',
                    { scope: 'row' },
                    String(address),
                    name ? element('span', { class: 'symbol' }, name) : '',
                    address === a ? element('span', { class: 'symbol', title: 'The A register points here' }, '← A') : '',
                ),
            );
            row.append(
                element(
                    'td',
                    {},
                    cellInput(`RAM[${address}]`, value, (text) => send({ type: 'set', target: 'RAM', address, value: text })),
                    mismatch ? element('span', { class: 'got' }, `expected ${mismatch.expected}`) : '',
                ),
            );
            memoryBody.append(row);
        });
    }
    flashPending = false;
    if (focusedLabel) {
        const again = Array.from(root.querySelectorAll('input.cell')).find(
            (input) => input.getAttribute('aria-label') === focusedLabel,
        ) as HTMLElement | undefined;
        again?.focus();
    }
}

// ---- VM views ----

const FRAME_LABELS = ['return address', 'saved LCL', 'saved ARG', 'saved THIS', 'saved THAT'];
const REGION_TEXT: Record<GlobalStackRegion['kind'] | 'other', string> = {
    setup: 'set up by the test script',
    argument: 'arguments',
    frame: 'saved frame of the caller',
    local: 'locals',
    working: 'working stack',
    other: 'other cells',
};
const REGION_HINT: Record<GlobalStackRegion['kind'] | 'other', string> = {
    setup: 'Cells below the first frame, written by the test script (often a pretend caller frame)',
    argument: 'The arguments the caller pushed before `call`; ARG points at the first',
    frame: '`call` pushed these five: where to return, and the caller\'s LCL, ARG, THIS and THAT',
    local: 'The local variables, set to 0 by `function`; LCL points at the first',
    working: 'What the function pushes and pops while it computes',
    other: '',
};
/** Segments in the order of the course's VM emulator, and the register holding each base. */
const SEGMENT_ORDER: [keyof NonNullable<MachineState['segments']>, string | null][] = [
    ['static', null],
    ['local', 'LCL'],
    ['argument', 'ARG'],
    ['this', 'THIS'],
    ['that', 'THAT'],
    ['pointer', null],
    ['temp', null],
];
const SEGMENT_POINTERS: Record<string, string> = { local: 'LCL', argument: 'ARG', this: 'THIS', that: 'THAT' };
/** At most this many cells of a segment are shown. */
const SEGMENT_CAP = 64;

function registerValue(machine: MachineState, name: string): number | null {
    return machine.registers.find((r) => r.name === name)?.value ?? null;
}

/** The highlight classes of a RAM cell: will be read, will be written, changed by the last step. */
function cellMarks(address: number, touches: MachineState['touches'] | null | undefined): string[] {
    const marks: string[] = [];
    if (touches?.reads.includes(address)) {
        marks.push('reads');
    }
    if (touches?.writes.includes(address)) {
        marks.push('writes');
    }
    if (!running && changedCells.has(address)) {
        marks.push(flashPending ? 'changed flash' : 'changed');
    }
    return marks;
}

/** A visible R / W tag beside a cell, so the highlight is not told by colour alone. */
function touchTags(address: number, touches: MachineState['touches'] | null | undefined): Node[] {
    const tags: Node[] = [];
    if (touches?.reads.includes(address)) {
        tags.push(element('span', { class: 'tag reads', title: 'The next command reads this cell' }, 'R'));
    }
    if (touches?.writes.includes(address)) {
        tags.push(element('span', { class: 'tag writes', title: 'The next command writes this cell' }, 'W'));
    }
    return tags;
}

function valueCell(label: string, address: number, value: number): HTMLElement {
    if (running) {
        return element('span', { class: 'value' }, formatValue(value, 16, radix));
    }
    return cellInput(label, value, (text) => send({ type: 'set', target: 'RAM', address, value: text }));
}

function drawVm(machine: MachineState): void {
    const touches = running ? null : machine.touches;
    drawWorkingStack(machine, touches);
    drawCalls(machine);
    drawSegments(machine, touches);
    drawGlobalStack(machine, touches);
}

/** What the next command writes at SP, the free cell, in a few words; null when it writes nothing there. */
function writeAtSp(touches: MachineState['touches'] | null | undefined, sp: number): { text: string; title: string } | null {
    if (!touches?.writes.includes(sp)) {
        return null;
    }
    switch (touches.kind) {
        case undefined:
        case null:
        case 'push':
            return { text: 'push', title: `The next command pushes onto the stack, at RAM[${sp}]` };
        case 'call':
            return { text: 'saves the frame', title: `\`call\` saves the return address and the caller's LCL, ARG, THIS and THAT from RAM[${sp}]` };
        case 'function':
            return { text: 'locals initialised', title: `\`function\` sets its local variables to 0, from RAM[${sp}]` };
        default:
            return null;
    }
}

/** The cells the Global Stack can show: RAM[start..end-1]; `end` is SP when SP is valid and every cell was sent. */
function stackExtent(gs: NonNullable<MachineState['globalStack']>): { end: number; spShown: boolean } {
    const end = gs.start + gs.values.length;
    return { end, spShown: !gs.spInvalid && gs.sp === end };
}

/** The working stack of the current function: the cells pushed above its locals, up to the top of the stack. */
function drawWorkingStack(machine: MachineState, touches: MachineState['touches'] | null | undefined): void {
    const boxes: HTMLElement[] = [];
    const gs = machine.globalStack;
    const sp = registerValue(machine, 'SP') ?? gs?.sp ?? 0;
    const ghost = writeAtSp(touches, sp);
    if (ghost && (!gs || stackExtent(gs).spShown)) {
        boxes.push(element('li', { class: `box ghost writes${ghost.text === 'push' ? '' : ' frame'}`, title: ghost.title.replace(/`/g, '') }, element('span', { class: 'v' }, ghost.text), element('span', { class: 'a' }, `RAM[${sp}]`)));
    }
    if (gs) {
        const { end, spShown } = stackExtent(gs);
        // Only the working region that ends at the top of the stack is the
        // current function's: a callee with nothing pushed yet has none, and
        // the caller's working cells below its frame are not shown here.
        const working = spShown ? gs.regions.find((r) => r.kind === 'working' && r.length > 0 && r.start + r.length === end) : undefined;
        const from = working ? Math.max(working.start, gs.start) : end;
        for (let address = end - 1; address >= from; address--) {
            const value = gs.values[address - gs.start];
            const top = address === end - 1;
            const box = element(
                'li',
                { class: ['box', top ? 'top' : '', ...cellMarks(address, touches)].filter(Boolean).join(' '), title: `RAM[${address}]${top ? ', the top of the stack (SP - 1)' : ''}` },
                element('span', { class: 'v' }, formatValue(value, 16, radix)),
                element('span', { class: 'a' }, top ? `top · ${address}` : String(address)),
                ...touchTags(address, touches),
            );
            boxes.push(box);
        }
    } else {
        (machine.stack ?? []).forEach((value, i) =>
            boxes.push(element('li', { class: i === 0 ? 'box top' : 'box' }, element('span', { class: 'v' }, formatValue(value, 16, radix)), element('span', { class: 'a' }, i === 0 ? 'top' : ''))),
        );
    }
    if (boxes.length === 0 || (boxes.length === 1 && boxes[0].classList.contains('ghost'))) {
        boxes.push(element('li', { class: 'muted empty' }, 'empty'));
    }
    workingStack.replaceChildren(...boxes);
}

function drawCalls(machine: MachineState): void {
    // Redrawing replaces the buttons: keep the keyboard on the frame toggle it was on.
    const focusedKey = (document.activeElement as HTMLElement | null)?.getAttribute?.('data-frame') ?? null;
    const calls = machine.callStack ?? [];
    if (calls.length === 0) {
        callStack.replaceChildren(element('li', { class: 'muted' }, machine.function ? machine.function : 'No function has been called'));
        return;
    }
    callStack.replaceChildren(
        ...calls.map((frame, i) => {
            const key = `${calls.length - 1 - i}:${frame.function}`;
            const open = openFrames.has(key);
            const toggle = element(
                'button',
                { type: 'button', class: 'call-toggle', 'data-frame': key, 'aria-expanded': String(open), title: open ? 'Hide its arguments and locals' : 'Show its arguments and locals' },
                `${open ? '▾' : '▸'} ${frame.function}`,
            );
            toggle.addEventListener('click', () => {
                if (openFrames.has(key)) {
                    openFrames.delete(key);
                } else {
                    openFrames.add(key);
                }
                drawCalls(machine);
                focusFrame(key);
            });
            const head = element('div', { class: 'call-head' }, toggle);
            if (frame.file && frame.line !== null) {
                const where = element('button', { type: 'button', class: 'link where', title: `Open ${fileName(frame.file)} at line ${frame.line + 1}` }, `${fileName(frame.file)}:${frame.line + 1}`);
                const file = frame.file;
                const line = frame.line;
                where.addEventListener('click', () => send({ type: 'openSource', file, line }));
                head.append(where);
            } else {
                head.append(element('span', { class: 'where muted' }, 'built-in'));
            }
            const item = element('li', { class: i === 0 ? 'call current' : 'call' }, head);
            if (i === 0) {
                item.setAttribute('aria-current', 'true');
            }
            if (open) {
                // At most 64 values come; the counts say how many there are.
                const list = (values: number[], count: number | undefined) => {
                    const shown = values.slice(0, SEGMENT_CAP);
                    const total = Math.max(count ?? 0, values.length);
                    const text = shown.length ? shown.map((v) => formatValue(v, 16, radix)).join(', ') : total > 0 ? '' : 'none';
                    return total > shown.length ? `${text}${text ? ', ' : ''}… ${(total - shown.length).toLocaleString('en-US')} more` : text;
                };
                item.append(
                    element(
                        'dl',
                        { class: 'call-detail' },
                        element('dt', {}, 'arguments'),
                        element('dd', {}, list(frame.arguments, frame.argumentCount)),
                        element('dt', {}, 'locals'),
                        element('dd', {}, list(frame.locals, frame.localCount)),
                    ),
                );
            }
            return item;
        }),
    );
    if (focusedKey !== null) {
        focusFrame(focusedKey);
    }
}

function focusFrame(key: string): void {
    (Array.from(callStack.querySelectorAll('button.call-toggle')) as HTMLElement[]).find((button) => button.getAttribute('data-frame') === key)?.focus();
}

function drawSegments(machine: MachineState, touches: MachineState['touches'] | null | undefined): void {
    const segments = machine.segments;
    // Whose segments the cards show, and the built-in it waits in.
    const frame = segments?.frame;
    segmentsHeading.textContent = frame?.function
        ? `${frame.function}'s segments${frame.builtin ? ` — waiting in ${frame.builtin}` : ''}`
        : 'Segments';
    if (!segments) {
        segmentCards.replaceChildren(element('p', { class: 'muted' }, 'The segments show here once the VM engine reports them.'));
        return;
    }
    const cards: HTMLElement[] = [];
    const empty: string[] = [];
    for (const [name, pointer] of SEGMENT_ORDER) {
        const segment = segments[name] as (VmSegment & { file?: string }) | null;
        if (!segment) {
            continue;
        }
        const always = name === 'pointer' || name === 'temp';
        // The engine sends at most SEGMENT_CAP values; `length` is the whole segment.
        const values = segment.values.slice(0, SEGMENT_CAP);
        const length = Math.max(segment.length ?? 0, segment.values.length);
        if (length === 0 && !always) {
            empty.push(name);
            continue;
        }
        const last = segment.base + Math.max(0, length - 1);
        const base = pointer
            ? `${pointer} = ${formatValue(segment.base, 16, radix)}`
            : name === 'static'
              ? `from RAM[${segment.base}]`
              : `RAM[${segment.base}..${last}]`;
        const heading = name === 'static' && segment.file ? `static · ${fileName(segment.file).replace(/\.vm$/i, '')}` : name;
        const touched = touches?.segment === name;
        const names = name === 'pointer' ? (segment.names ?? ['THIS', 'THAT']) : segment.names;
        const body = element('tbody', {});
        values.forEach((value, index) => {
            const address = segment.base + index;
            const marks = touched && touches?.index === index ? ['target'] : [];
            const row = element('tr', { class: [...cellMarks(address, touches), ...marks].join(' ') });
            row.append(
                element('th', { scope: 'row', class: 'index' }, String(index)),
                element('td', { class: 'name' }, names?.[index] ?? ''),
                element('td', { class: 'addr' }, `RAM[${address}]`),
                element('td', { class: 'val' }, valueCell(`${name} ${index}, RAM[${address}]`, address, value), ...touchTags(address, touches)),
            );
            body.append(row);
        });
        if (length === 0) {
            body.append(element('tr', {}, element('td', { class: 'muted', colspan: '4' }, 'empty')));
        } else if (length > values.length) {
            const from = segment.base + values.length;
            body.append(element('tr', { class: 'more' }, element('td', { class: 'muted', colspan: '4' }, `… ${(length - values.length).toLocaleString('en-US')} more (RAM[${from}]–RAM[${last}])`)));
        }
        cards.push(
            element(
                'section',
                { class: `seg-card seg-${name}${touched ? ' touched' : ''}`, 'aria-label': `${heading} segment` },
                element('h3', {}, element('span', { class: 'seg-name' }, heading), element('span', { class: 'seg-base' }, base)),
                element('table', { class: 'seg' }, body),
            ),
        );
    }
    if (empty.length > 0) {
        cards.push(element('p', { class: 'seg-empty muted', title: 'These segments have no cells in the current function' }, `Empty: ${empty.join(', ')}`));
    }
    segmentCards.replaceChildren(...cards);
}

function drawGlobalStack(machine: MachineState, touches: MachineState['touches'] | null | undefined): void {
    const gs = machine.globalStack;
    if (!gs) {
        globalStack.replaceChildren();
        globalMore.hidden = true;
        globalSpNote.hidden = true;
        return;
    }
    const pointers: [string, number | null][] = ['SP', 'LCL', 'ARG'].map((name) => [name, registerValue(machine, name)]);
    const markersAt = (address: number) =>
        pointers.filter(([, value]) => value === address).map(([name]) => element('span', { class: `marker marker-${name.toLowerCase()}` }, `${name} →`));
    const head = element(
        'thead',
        {},
        element('tr', {}, element('th', { scope: 'col', class: 'markers' }, element('span', { class: 'sr' }, 'Pointer')), element('th', { scope: 'col' }, 'Address'), element('th', { scope: 'col' }, 'Value'), element('th', { scope: 'col' }, 'What')),
    );
    const groups: HTMLElement[] = [head];
    const { end, spShown } = stackExtent(gs);
    if (spShown) {
        // The free cell at SP: where the next push goes.
        const free = element('tbody', { class: 'band band-free' });
        const atSp = writeAtSp(touches, gs.sp);
        free.append(
            element(
                'tr',
                { class: ['free', ...cellMarks(gs.sp, touches)].join(' ') },
                element('td', { class: 'markers' }, ...markersAt(gs.sp)),
                element('th', { scope: 'row' }, String(gs.sp)),
                element('td', { class: 'muted' }, '—', ...touchTags(gs.sp, touches)),
                element('td', { class: 'muted' }, atSp && atSp.text !== 'push' ? `next free cell · ${atSp.text}` : 'next free cell'),
            ),
        );
        groups.push(free);
    }
    // SP outside the stack: say so, apart from the cells.
    globalSpNote.hidden = spShown;
    globalSpNote.textContent = spShown
        ? ''
        : gs.spInvalid
          ? end > gs.start
              ? `SP is ${gs.sp}, which is not a stack address: the cells below show RAM[${gs.start}] up to RAM[${end - 1}] only.`
              : `SP is ${gs.sp}, which is not a stack address, so the Global Stack cannot be shown.`
          : `SP is ${gs.sp}: only RAM[${gs.start}] up to RAM[${end - 1}] are shown.`;
    const regionOf = (address: number) => gs.regions.find((r) => address >= r.start && address < r.start + r.length);
    let band: HTMLElement | null = null;
    let bandRegion: GlobalStackRegion | undefined | null = null;
    for (let address = end - 1; address >= gs.start; address--) {
        const region = regionOf(address);
        if (band === null || region !== bandRegion) {
            const kind = region?.kind ?? 'other';
            const text = `${region?.function ? `${region.function} — ` : ''}${REGION_TEXT[kind]}`;
            band = element('tbody', { class: `band band-${kind}`, 'aria-label': text });
            band.append(element('tr', { class: 'band-head' }, element('th', { scope: 'rowgroup', colspan: '4', title: REGION_HINT[kind].replace(/`/g, '') }, text)));
            groups.push(band);
            bandRegion = region;
        }
        const visible = region ? address - region.start : 0;
        // A region clipped at `start` begins at segment index `offset`, not 0.
        const index = visible + (region?.offset ?? 0);
        const label =
            region?.labels?.[visible]
            ?? (region?.kind === 'frame'
                ? (FRAME_LABELS[index] ?? '')
                : region?.kind === 'argument'
                  ? `argument ${index}`
                  : region?.kind === 'local'
                    ? `local ${index}`
                    : address === end - 1 && spShown
                      ? 'top'
                      : '');
        const value = gs.values[address - gs.start];
        band.append(
            element(
                'tr',
                { class: cellMarks(address, touches).join(' ') },
                element('td', { class: 'markers' }, ...markersAt(address)),
                element('th', { scope: 'row' }, String(address)),
                element('td', {}, valueCell(`Global Stack RAM[${address}]`, address, value), ...touchTags(address, touches)),
                element('td', { class: 'label' }, label),
            ),
        );
    }
    globalStack.replaceChildren(...groups);
    globalMore.hidden = !gs.truncated;
    globalMore.textContent = gs.truncated ? `The oldest cells, RAM[256] to RAM[${gs.start - 1}], are not shown.` : '';
}

/** The lecture's motivating failure: a fragment run without a setup uses a segment whose pointer is 0. */
function updateUnsetBanner(machine: MachineState): void {
    const segment = machine.touches?.segment ?? /^\s*(?:push|pop)\s+(local|argument|this|that)\b/.exec(machine.instruction)?.[1] ?? null;
    const pointer = segment ? SEGMENT_POINTERS[segment] : undefined;
    const unset = !!setup?.fragment && (!setup.script || setup.failed) && !!pointer && registerValue(machine, pointer) === 0 && machine.status !== 'halted';
    unsetBanner.hidden = !unset;
    if (!unset) {
        unsetBanner.replaceChildren();
        return;
    }
    const best = setup!.candidates[0];
    const button = element('button', { type: 'button', class: 'primary' }, best ? `Set up from ${best.name}` : 'Choose a .tst file…');
    button.addEventListener('click', () => send(best ? { type: 'setup', script: best.path } : { type: 'setup', browse: true }));
    unsetBanner.replaceChildren(
        element('strong', {}, `${pointer} is 0: no test script set up memory.`),
        element(
            'p',
            {},
            ...withCode(`\`${machine.instruction.trim()}\` uses the ${segment} segment, which starts at ${pointer}. This program has no Sys.init, so nothing has set ${pointer}: its test script normally does (\`set ${segment} …\`) before the first step.`),
        ),
        element('div', { class: 'toolbar' }, button),
    );
}

const BROWSE = '#browse';

function updateSetup(): void {
    if (!setupDirty) {
        return;
    }
    setupDirty = false;
    const show = !!setup?.fragment;
    setupPicker.hidden = !show;
    if (show) {
        const options = setup!.candidates.map((choice) => element('option', { value: choice.path }, choice.name));
        options.push(element('option', { value: '' }, 'No setup script'), element('option', { value: BROWSE }, 'Other .tst file…'));
        setupSelect.replaceChildren(...options);
        setupSelect.value = setup!.script ?? '';
        for (const option of options) {
            option.selected = option.value === (setup!.script ?? '');
        }
    }
    const notice = setup?.notice ?? (setup?.script && setup.detail ? `Memory set up by ${fileName(setup.script)}: it ${setup.detail}.` : null);
    setupNotice.hidden = !notice;
    setupNotice.className = `setup-notice${setup?.failed ? ' failed' : ''}`;
    setupNotice.replaceChildren(...withCode(notice ?? ''));
    drawScriptPane();
}

setupSelect.addEventListener('change', () => {
    const value = setupSelect.value;
    if (value === BROWSE) {
        setupSelect.value = setup?.script ?? '';
        send({ type: 'setup', browse: true });
    } else {
        send({ type: 'setup', script: value || null });
    }
});

/** The applied setup script, read-only, with the commands already run ticked. */
function drawScriptPane(): void {
    const lines = setup?.scriptLines;
    const script = setup?.script;
    scriptPane.hidden = !script || !lines || setup?.failed === true;
    if (scriptPane.hidden || !script || !lines) {
        scriptPane.replaceChildren();
        return;
    }
    if (scriptPane.getAttribute('data-script') !== script) {
        scriptPane.setAttribute('data-script', script);
        scriptPane.setAttribute('open', '');
    }
    const name = fileName(script);
    const open = element('button', { type: 'button', class: 'secondary', title: `Open ${name} in the editor` }, 'Open');
    open.addEventListener('click', () => send({ type: 'openScriptAt', script, line: 1 }));
    const debug = element('button', { type: 'button', class: 'secondary', title: `Step through ${name} command by command in the debugger` }, 'Step the script');
    debug.addEventListener('click', () => send({ type: 'debugScript', script }));
    const run = element('button', { type: 'button', class: 'secondary', title: `Run ${name} and compare its output` }, 'Run test');
    run.addEventListener('click', () => send({ type: 'runTest', script }));
    const list = element('ol', { class: 'script-lines', 'aria-label': `${name}, the commands already run ticked` });
    // The engine's trace says which lines ran; the host's marks are a guess for engines without one.
    const trace = state?.setupTrace;
    lines.forEach((line, i) => {
        const number = i + 1;
        const applied = trace === undefined ? line.applied : trace !== null && trace.applied.includes(number) ? (line.applied ?? 'applied') : null;
        const next = trace === undefined ? line.next && line.applied === null : trace !== null && trace.next === number;
        const item = element('li', { class: [applied !== null ? 'done' : '', next ? 'next' : ''].filter(Boolean).join(' ') }, element('span', { class: 'ln' }, String(number)), element('code', {}, line.text || ' '));
        if (applied !== null) {
            item.append(element('span', { class: 'applied', title: 'Applied before the first step' }, `✓ ${applied}`));
        }
        if (next) {
            item.append(element('span', { class: 'applied', title: 'The program starts here: the steps are yours' }, '← you step from here'));
        }
        list.append(item);
    });
    scriptPane.replaceChildren(
        element('summary', {}, `Test script · ${name}`),
        element('div', { class: 'toolbar' }, open, debug, run),
        list,
    );
}

/** The RAM cells a machine state shows, by address, to find what a step changed. */
function cellsOf(machine: MachineState): Map<number, number> {
    const cells = new Map<number, number>();
    machine.ram?.values.forEach((value, i) => cells.set(machine.ram!.start + i, value));
    const gs = machine.globalStack;
    gs?.values.forEach((value, i) => cells.set(gs.start + i, value));
    for (const [name] of SEGMENT_ORDER) {
        const segment = machine.segments?.[name] as VmSegment | null | undefined;
        if (segment && Array.isArray(segment.values)) {
            segment.values.forEach((value, i) => cells.set(segment.base + i, value));
        }
    }
    return cells;
}

/** Marks what changed between two paused VM states: cells that differ, and cells a push added. */
function markChanges(previous: MachineState | null, next: MachineState): void {
    changedCells = new Set();
    changedRegisters = new Set();
    flashPending = false;
    if (running || !previous || previous.kind !== 'vm' || next.kind !== 'vm' || previous.steps === next.steps) {
        return;
    }
    const before = cellsOf(previous);
    for (const [address, value] of cellsOf(next)) {
        const old = before.get(address);
        if (old !== undefined && old !== value) {
            changedCells.add(address);
        }
    }
    const oldSp = previous.globalStack?.sp;
    const gs = next.globalStack;
    if (gs && oldSp !== undefined) {
        for (let address = Math.max(oldSp, gs.start); address < Math.min(gs.sp, stackExtent(gs).end); address++) {
            changedCells.add(address);
        }
    }
    for (const register of next.registers) {
        const old = previous.registers.find((r) => r.name === register.name)?.value;
        if (old !== undefined && old !== register.value && register.name !== 'PC') {
            changedRegisters.add(register.name);
        }
    }
    flashPending = true;
}

/** The predefined symbol of a RAM address, if it has one. */
function symbolFor(address: number): string {
    const names: Record<number, string> = { 0: 'SP', 1: 'LCL', 2: 'ARG', 3: 'THIS', 4: 'THAT', 16384: 'SCREEN', 24576: 'KBD' };
    if (names[address]) {
        return names[address];
    }
    return address >= 5 && address <= 15 ? `R${address}` : '';
}

window.addEventListener('message', (event: MessageEvent<ToComputer>) => {
    const message = event.data;
    if (message.type === 'rejected') {
        if (message.target === target) {
            rejected.textContent = message.message;
        }
        return;
    }
    if (target !== undefined && message.target < target) {
        return;
    }
    if (target !== message.target || !message.state) {
        state = null;
        heldKey = 0;
        pixels.fill(WHITE);
        context.putImageData(image, 0, 0);
        updateKeyboard();
    }
    if (target !== message.target) {
        expected = null;
        expectedVersion = undefined;
        expectedImage = null;
        test = null;
        scripts = [];
        inspected = null;
        setup = null;
        setupDirty = true;
        openFrames.clear();
        changedCells = new Set();
        changedRegisters = new Set();
        expectedDirty = true;
        imageDirty = true;
        inspectDirty = true;
    }
    target = message.target;
    rejected.textContent = '';
    title.textContent = message.title;
    running = message.running;
    problem = message.problem;
    if (message.expected !== undefined) {
        expected = message.expected;
        expectedVersion = message.expectedVersion;
        expectedDirty = true;
    }
    if (message.expectedImage !== undefined) {
        expectedImage = message.expectedImage;
        imageDirty = true;
    }
    if (message.test !== undefined) {
        test = message.test;
        expectedDirty = true;
    }
    if (message.scripts !== undefined && JSON.stringify(message.scripts) !== JSON.stringify(scripts)) {
        scripts = message.scripts;
        expectedDirty = true;
    }
    if (message.inspected !== undefined && JSON.stringify(message.inspected) !== JSON.stringify(inspected)) {
        inspected = message.inspected;
        expectedDirty = true;
        inspectDirty = true;
    }
    if (message.setup !== undefined && JSON.stringify(message.setup) !== JSON.stringify(setup)) {
        setup = message.setup;
        setupDirty = true;
    }
    if (message.state && JSON.stringify(message.state.setupTrace) !== JSON.stringify(state?.setupTrace)) {
        // The script pane marks the lines the engine says ran.
        setupDirty = true;
    }
    if (message.state) {
        const previous = state;
        state = message.state;
        markChanges(previous, state);
        if (state.screen) {
            draw(state.screen);
        }
        // A frame without a memory window keeps the one on display.
        if (!state.ram && previous?.ram) {
            state.ram = previous.ram;
        }
    }
    // While a cell is being edited, a frame must not take it away.
    const editing = !running && document.activeElement instanceof HTMLInputElement && document.activeElement.classList.contains('cell');
    if (!editing || !running) {
        update();
    }
});

build();
update();
updateKeyboard();
vscode.postMessage({ type: 'ready', memoryStart, speed } satisfies Ready);
