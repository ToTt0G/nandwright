// The helpers that read VM programs and their setup scripts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { definesEntry, describeSetup, loadsProgram, orderSetupScripts, setupCommands, setupLines } from '../../vmSetup';
import { samePath } from '../../paths';

const SCRIPT = [
    '// Sets up a pretend caller frame, then steps.',
    'load Frag.vm,',
    'output-file Frag.out,',
    'compare-to Frag.cmp,',
    'output-list RAM[0]%D1.6.1;',
    '',
    'set sp 256, set local 300,',
    'set argument 400,',
    '/* set this 1 */ set this 3000,',
    'set that 3010,',
    'set RAM[310] 1, set RAM[311] 2, set RAM[312] 3,',
    'set argument[0] 7,',
    'set RAM[316] 9;',
    '',
    'repeat 25 {',
    '  vmstep;',
    '}',
    'set sp 999,',
    'output;',
].join('\n');

test('definesEntry finds Sys.init or Main.main, ignoring comments', () => {
    assert.equal(definesEntry(['push constant 1\nadd\n']), false);
    assert.equal(definesEntry(['// function Sys.init 0\npush constant 1\n']), false);
    assert.equal(definesEntry(['function Foo.bar 0\n', 'function Sys.init 0\ncall Foo.bar 0\n']), true);
    assert.equal(definesEntry(['  function Main.main 2\n']), true);
});

test('setupCommands stops at the first machine-advancing command', () => {
    const sets = setupCommands(SCRIPT);
    assert.deepEqual(sets[0], ['sp', '256']);
    assert.ok(!sets.some(([target, value]) => target === 'sp' && value === '999'));
    assert.equal(sets.length, 10);
    assert.deepEqual(setupCommands('set sp 256, vmstep; set local 1;'), [['sp', '256']]);
    assert.deepEqual(setupCommands('while RAM[0] < 3 { vmstep; }'), []);
});

test('describeSetup names the pointers, segment cells and RAM ranges', () => {
    assert.equal(describeSetup(SCRIPT), 'sets SP, LCL, ARG, THIS, THAT, argument[0] and RAM[310..312, 316]');
    assert.equal(describeSetup('set RAM[0] 256, set RAM[1] 300, vmstep;'), 'sets SP and LCL');
    assert.equal(describeSetup('vmstep;'), null);
});

test('orderSetupScripts puts …VME.tst first and keeps the order otherwise', () => {
    assert.deepEqual(orderSetupScripts(['Frag.tst', 'B.tst', 'FragVME.tst', 'aVme.tst'], (n) => n), ['FragVME.tst', 'aVme.tst', 'Frag.tst', 'B.tst']);
});

test('setupLines ticks the applied set lines and marks where the steps start', () => {
    const lines = setupLines(SCRIPT);
    assert.equal(lines.length, SCRIPT.split('\n').length);
    assert.equal(lines[6].applied, 'SP = 256, LCL = 300');
    assert.equal(lines[8].applied, 'THIS = 3000', 'a block comment is not a command');
    assert.equal(lines[10].applied, 'RAM[310] = 1, RAM[311] = 2, RAM[312] = 3');
    assert.equal(lines[11].applied, 'argument 0 = 7');
    assert.equal(lines[1].applied, null);
    assert.equal(lines[14].next, true, 'the repeat is where the steps start');
    assert.equal(lines[17].applied, null, 'sets after the first step are not part of the setup');
    assert.equal(lines.filter((line) => line.next).length, 1);
});

test('setupLines follows the engine trace when it has one', () => {
    // The engine ran lines 7 and 11 only (as if the others sat behind a `!` pause), and stopped before line 15.
    const lines = setupLines(SCRIPT, { applied: [7, 11], next: 15 });
    assert.deepEqual(lines.flatMap((line, i) => (line.applied !== null ? [i + 1] : [])), [7, 11]);
    assert.equal(lines[6].applied, 'SP = 256, LCL = 300');
    assert.equal(lines[10].applied, 'RAM[310] = 1, RAM[311] = 2, RAM[312] = 3');
    assert.deepEqual(lines.flatMap((line, i) => (line.next ? [i + 1] : [])), [15]);
    // Sets and the first step on one line: the line is applied and next, with only the sets before the step.
    const same = setupLines('set sp 256, vmstep, set local 9;', { applied: [1], next: 1 });
    assert.equal(same[0].applied, 'SP = 256');
    assert.equal(same[0].next, true);
    // A null trace: nothing ran.
    assert.ok(setupLines(SCRIPT, null).every((line) => line.applied === null && !line.next));
    // No trace (an older engine): the guess.
    assert.equal(setupLines(SCRIPT, undefined)[8].applied, 'THIS = 3000');
});

test('describeSetup with a trace names only what ran', () => {
    assert.equal(describeSetup(SCRIPT, { applied: [7, 12], next: 15 }), 'sets SP, LCL and argument[0]');
    assert.equal(describeSetup(SCRIPT, null), null);
});

test('loadsProgram accepts the program or its compiled counterpart, and nothing else', () => {
    const same = (a: string, b: string) => samePath(a, b, false);
    assert.equal(loadsProgram(['/w/7/Frag.vm'], '/w/7/Frag.vm', same), true);
    assert.equal(loadsProgram(['/w/7/Other.vm', '/w/7/Frag.vm'], '/w/7/Frag.vm', same), true, 'a folder load includes it');
    assert.equal(loadsProgram(['/w/7/Main.jack'], '/w/7/Main.vm', same), true, 'compiled from its Jack file');
    assert.equal(loadsProgram(['/w/7/Main.vm'], '/w/7/Main.jack', same), true);
    assert.equal(loadsProgram(['/w/7/Other.vm'], '/w/7/Frag.vm', same), false, 'a later load of another program');
    assert.equal(loadsProgram(['/w/8/Frag.vm'], '/w/7/Frag.vm', same), false, 'same name, another folder');
    assert.equal(loadsProgram(['/w/7/Frag.asm'], '/w/7/Frag.vm', same), false);
    assert.equal(loadsProgram([], '/w/7/Frag.vm', same), false);
});

test('samePath keeps a backslash in a Linux file name apart from a folder separator', { skip: process.platform === 'win32' }, () => {
    assert.equal(samePath('/w/a\\b.tst', '/w/a/b.tst', false), false);
    assert.equal(samePath('/w/a/./b.tst', '/w/a/b.tst', false), true);
});
