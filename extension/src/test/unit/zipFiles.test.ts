// Zip Project Files: the project map, merging folders and finding the grade
// sheet. Made-up folders and files in a temporary directory.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import {
    copyGradeSheets,
    findGradeSheet,
    findProject,
    gradeSheetDescription,
    isGradeSheetFolderName,
    isGradeSheetName,
    mergeFolders,
    planZip,
    intoSubfolders,
    projectFolder,
    sameFolderName,
    type ProjectFile,
} from '../../zipFiles';
import { PRESETS, matchesPattern } from '../../presets';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nandwright-zip-'));
after(() => fs.rmSync(temp, { recursive: true, force: true }));

let count = 0;
/** A new tree of files: `{ 'a/b.txt': 'text' }`. */
function tree(files: Record<string, string>): string {
    const root = path.join(temp, `t${count++}`);
    for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), text);
    }
    fs.mkdirSync(root, { recursive: true });
    return root;
}

const settings = (extra: Record<string, unknown> = {}) => ({
    fileName: 'Lab{nn}-familyname-firstname',
    projects: {},
    ...extra,
});
/** The list as rows; a grade sheet's date is left out. */
const rows = (files: ProjectFile[]) => files.map((f) => [f.path, f.picked, (f.description ?? '').replace(/ \u00b7 last changed .*$/, '')]);

test('a folder is found in the project map by name, ignoring case, or by path', () => {
    const projects = { '1': ['gates', 'Adders'], '2': ['labs/memory'], '3': 'cpu', bad: [7] };
    const base = path.join(temp, 'ws');
    const gates = path.join(base, 'course', 'Gates');
    assert.deepEqual(findProject(projects, gates, base), {
        key: '1',
        folders: [gates, path.join(base, 'course', 'Adders')],
        names: ['gates', 'Adders'],
    });
    assert.deepEqual(findProject(projects, path.join(base, 'course', 'adders'), base)?.folders, [
        path.join(base, 'course', 'gates'),
        path.join(base, 'course', 'adders'),
    ]);
    assert.equal(findProject(projects, path.join(base, 'labs', 'memory'), base)?.key, '2');
    assert.equal(findProject(projects, path.join(base, 'other', 'memory'), base), undefined);
    assert.equal(findProject(projects, path.join(base, 'cpu'), base)?.key, '3');
    assert.equal(findProject(projects, path.join(base, 'alu'), base), undefined);
    assert.equal(findProject(undefined, gates, base), undefined);
    assert.equal(findProject(['gates'], gates, base), undefined);
});

test('folders merge flat; a path in two folders goes under each folder\'s name', () => {
    const file = (p: string, extra: Partial<ProjectFile> = {}): ProjectFile => ({ path: p, size: 1, picked: true, ...extra });
    const merged = mergeFolders([
        { name: 'one', root: '/r/one', files: [file('A.hdl'), file('notes.txt'), file('A.out', { picked: false, description: 'generated' })] },
        { name: 'two', root: '/r/two', files: [file('B.hdl'), file('Notes.txt'), file('sub/C.hdl')] },
    ]);
    assert.deepEqual(rows(merged), [
        ['A.hdl', true, 'one'],
        ['one/notes.txt', true, 'one · under one/: two has the same file'],
        ['A.out', false, 'one · generated'],
        ['B.hdl', true, 'two'],
        ['two/Notes.txt', true, 'two · under two/: one has the same file'],
        ['sub/C.hdl', true, 'two'],
    ]);
    assert.equal(merged[5].source, path.join('/r/two', 'sub', 'C.hdl'));
    const alone = [file('A.hdl')];
    assert.equal(mergeFolders([{ name: 'one', root: '/r/one', files: alone }]), alone);
});

test('grade sheet names: project, then a number with or without leading zeros', () => {
    for (const name of ['Project1.xlsx', 'project_01.ods', 'PROJECT-001.xls', 'Project 1.xlsx']) {
        assert.ok(isGradeSheetName(name, '1'), name);
    }
    for (const name of ['Project10.xlsx', 'Project1.csv', '~$Project1.xlsx', 'MyProject1.xlsx', 'Project1 (1).xlsx']) {
        assert.ok(!isGradeSheetName(name, '1'), name);
    }
    assert.ok(isGradeSheetName('Project10.xlsx', '10'));
    assert.ok(isGradeSheetName('project05.xlsx', '05'));
});

test('the grade sheet search goes from the project folder outwards; several in one place give none', async () => {
    const root = tree({
        'course/lab3/A.hdl': '',
        'course/lab4/B.hdl': '',
        'course/Project4.xlsx': '',
        'sheets/Project5.xlsx': '',
        'Project6.xlsx': '',
        'course/lab6/Project6.ods': '',
        'course/lab7/x': '',
        'course/Project7.xlsx': '',
        'course/project_07.ods': '',
        'Grade Sheets/Project4.xlsx': '',
        'Grade Sheets/Project8.xlsx': '',
        'course/grade_sheets/project-08.xlsx': '',
        'mine/Project4.xlsx': '',
    });
    const places = { root, roots: [root] };
    const at = (n: string, lab: string, mine?: string) => findGradeSheet(n, [path.join(root, 'course', lab)], places, mine);
    // A grade-sheets folder (any spelling) comes before the folder above the project.
    assert.deepEqual(await at('4', 'lab4'), { file: path.join(root, 'Grade Sheets', 'Project4.xlsx'), inProject: false });
    // The student's own folder comes before that.
    assert.deepEqual(await at('4', 'lab4', path.join(root, 'mine')), { file: path.join(root, 'mine', 'Project4.xlsx'), inProject: false });
    assert.deepEqual(await at('5', 'lab4'), { file: path.join(root, 'sheets', 'Project5.xlsx'), inProject: false });
    // The project's own folder comes first of all.
    assert.deepEqual(await at('6', 'lab6'), { file: path.join(root, 'course', 'lab6', 'Project6.ods'), inProject: true });
    assert.deepEqual(await at('6', 'lab3'), { file: path.join(root, 'Project6.xlsx'), inProject: false });
    const several = await at('7', 'lab7');
    assert.equal(several.file, undefined);
    assert.match(several.note ?? '', /Several grade sheets for project 7: .*Project7\.xlsx.*None was added/);
    // Two grade-sheets folders (in the workspace and beside the project) count as one place.
    assert.match((await at('8', 'lab3')).note ?? '', /Several grade sheets for project 8/);
    assert.deepEqual(await at('9', 'lab3'), {});
});

test('folders of grade sheets: any case, spaces, - or _', () => {
    for (const name of ['grade-sheets', 'Grade Sheets', 'GRADE_SHEETS', 'gradesheets', 'Grade - Sheets']) {
        assert.ok(isGradeSheetFolderName(name), name);
    }
    for (const name of ['grade-sheet', 'sheets', 'my grade sheets']) {
        assert.ok(!isGradeSheetFolderName(name), name);
    }
});

test('a grade-sheets folder inside a project folder is not part of its files', async () => {
    const root = tree({ 'lab2/Ram.hdl': 'x', 'lab2/Grade Sheets/notes.txt': 'n', 'grade-sheets/Project2.xlsx': 's' });
    const plan = await planZip(path.join(root, 'lab2'), settings(), { root, roots: [root] });
    assert.deepEqual(rows(plan.files), [['Ram.hdl', true, ''], ['Project2.xlsx', true, 'grade sheet \u00b7 grade-sheets']]);
});

test('copying grade sheets never replaces one without asking', async () => {
    const downloads = tree({ 'Project1.xlsx': 'new 1', 'Project2.xlsx': 'new 2', 'Project3.xlsx': 'new 3' });
    const home = path.join(tree({ 'grade-sheets/Project1.xlsx': 'filled in 1', 'grade-sheets/Project2.xlsx': 'filled in 2' }), 'grade-sheets');
    const asked: string[] = [];
    const result = await copyGradeSheets(
        ['Project1.xlsx', 'Project2.xlsx', 'Project3.xlsx'].map((name) => path.join(downloads, name)),
        home,
        async (name) => {
            asked.push(name);
            return name === 'Project2.xlsx';
        },
    );
    assert.deepEqual(asked, ['Project1.xlsx', 'Project2.xlsx']);
    assert.deepEqual(result, { copied: ['Project2.xlsx', 'Project3.xlsx'], kept: ['Project1.xlsx'] });
    assert.equal(fs.readFileSync(path.join(home, 'Project1.xlsx'), 'utf8'), 'filled in 1');
    assert.equal(fs.readFileSync(path.join(home, 'Project2.xlsx'), 'utf8'), 'new 2');
    const fresh = path.join(temp, 'new-home', 'grade-sheets');
    assert.deepEqual(await copyGradeSheets([path.join(downloads, 'Project3.xlsx')], fresh, async () => false), { copied: ['Project3.xlsx'], kept: [] });
});

test('a grade sheet is described with where it is and when it last changed', () => {
    assert.equal(gradeSheetDescription('grade-sheets', new Date(2026, 10, 24, 9, 5)), 'grade sheet \u00b7 grade-sheets \u00b7 last changed 2026-11-24 09:05');
});

test('a project of two folders: one flat zip, named by the project number, with its grade sheet', async () => {
    const root = tree({
        'course/g1/And.hdl': 'a',
        'course/g1/And.tst': 't',
        'course/g2/Add.hdl': 'b',
        'course/g2/sub/Half.hdl': 'c',
        'course/g3/Mem.hdl': 'd',
        'course/Project1.xlsx': 'sheet',
        'course/~$Project1.xlsx': 'lock',
        'course/Project2.xlsx': 'other sheet',
    });
    const g2 = path.join(root, 'course', 'g2');
    const plan = await planZip(g2, settings({ projects: { '1': ['g1', 'g2'], '2': ['g3', 'g9'] } }), { root, roots: [root] });
    assert.equal(plan.title, 'Zip project 1 (g1, g2)');
    assert.equal(plan.name, 'Lab01-familyname-firstname');
    assert.deepEqual(plan.notes, []);
    assert.deepEqual(rows(plan.files), [
        ['And.hdl', true, 'g1'],
        ['And.tst', false, 'g1 · test file from the course'],
        ['Add.hdl', true, 'g2'],
        ['sub/Half.hdl', true, 'g2'],
        ['Project1.xlsx', true, 'grade sheet \u00b7 course'],
    ]);
    assert.equal(plan.files[4].source, path.join(root, 'course', 'Project1.xlsx'));

    // A listed folder that is missing is named; the others are zipped.
    const g3 = await planZip(path.join(root, 'course', 'g3'), settings({ projects: { '1': ['g1', 'g2'], '2': ['g3', 'g9'] } }), { root, roots: [root] });
    assert.equal(g3.title, 'Zip project 2 (g3)');
    assert.equal(g3.name, 'Lab02-familyname-firstname');
    assert.match(g3.notes[0], /^Not found: g9 \(listed for project 2/);
    assert.deepEqual(rows(g3.files), [['Mem.hdl', true, ''], ['Project2.xlsx', true, 'grade sheet \u00b7 course']]);
});

test('a folder in no project behaves as before, and finds its sheet from the number in its name', async () => {
    const root = tree({ 'work/lab05/Cpu.hdl': 'x', 'work/lab05/Project5.xlsx': 'sheet', 'work/Project5.xlsx': 'other' });
    const plan = await planZip(path.join(root, 'work', 'lab05'), settings(), { root, roots: [root] });
    assert.equal(plan.title, 'Zip lab05');
    assert.equal(plan.name, 'Lab05-familyname-firstname');
    // The sheet in the folder is already listed: not added twice.
    assert.deepEqual(rows(plan.files), [['Cpu.hdl', true, ''], ['Project5.xlsx', true, 'grade sheet \u00b7 work/lab05']]);
    const plain = await planZip(path.join(root, 'work'), settings(), { root, roots: [root] });
    assert.deepEqual(plain.notes, []);
    assert.equal(plain.files.length, 3);
});

test('the gradeSheetFolder setting is searched after the project folder', async () => {
    const root = tree({ 'p/03/Ram.hdl': 'x', 'marks/Project2.xlsx': 'sheet', 'p/Project2.xlsx': 'beside' });
    const folder = path.join(root, 'p', '03');
    const places = { root, roots: [root] };
    const projects = { '2': ['03'] };
    const found = await planZip(folder, settings({ projects, gradeSheetFolder: 'marks' }), places);
    assert.deepEqual(rows(found.files), [['Ram.hdl', true, ''], ['Project2.xlsx', true, 'grade sheet \u00b7 marks']]);
    const absolute = await planZip(folder, settings({ projects, gradeSheetFolder: path.join(root, 'marks') }), places);
    assert.equal(absolute.files[1].source, path.join(root, 'marks', 'Project2.xlsx'));
    const unset = await planZip(folder, settings({ projects }), places);
    assert.equal(unset.files[1].source, path.join(root, 'p', 'Project2.xlsx'));
});

test('zipping a subfolder of a listed project folder zips the project folder', () => {
    const root = path.join(temp, 'ws2');
    const projects = { '2': ['mem'] };
    assert.equal(projectFolder(path.join(root, 'mem', 'a'), projects, root), path.join(root, 'mem'));
    assert.equal(projectFolder(path.join(root, 'mem'), projects, root), path.join(root, 'mem'));
    assert.equal(projectFolder(path.join(root, 'other', 'a'), projects, root), path.join(root, 'other', 'a'));
    assert.equal(projectFolder(path.join(root, 'other'), {}, root), path.join(root, 'other'));
});

test('hand-in patterns: * within a name, ** across folders, a bare name at the top only', () => {
    assert.ok(matchesPattern('And.hdl', '**/*.hdl'));
    assert.ok(matchesPattern('a/Bit.hdl', '**/*.hdl'));
    assert.ok(matchesPattern('part2/CompilationEngine.py', '**/CompilationEngine.py'));
    assert.ok(matchesPattern('memory.JACK', 'Memory.jack'));
    assert.ok(!matchesPattern('tester/Memory.jack', 'Memory.jack'));
    assert.ok(!matchesPattern('And.hdl.bak', '**/*.hdl'));
    assert.ok(!matchesPattern('a/b.asm', '*.asm'));
});

const kth = PRESETS.find((preset) => preset.id === 'kth-ep121u')!;

test('a course preset: its folders, names and hand-in files; the student\'s own settings win', async () => {
    const root = tree({
        'projects/01/And.hdl': 'a',
        'projects/01/And.tst': 't',
        'projects/01/And.out': 'o',
        'projects/02/Add.hdl': 'b',
        'projects/02/notes.txt': 'n',
        'projects/03/a/Bit.hdl': 'c',
        'projects/Project1.xlsx': 's1',
        'projects/Project_09/CompilationEngine.py': 'p',
        'projects/Project_09/Tokens.py': 'p',
        'projects/Project_09/Project9.xlsx': 's9',
        'projects/Project_09/Test/Main.jack': 'j',
    });
    const places = { root, roots: [root] };
    const names = { familyName: 'familyname', firstName: 'firstname' };
    const one = await planZip(path.join(root, 'projects', '02'), { preset: kth, names }, places);
    assert.equal(one.title, 'Zip project 1 (01, 02)');
    assert.equal(one.name, 'Project01-familyname-firstname');
    assert.deepEqual(rows(one.files), [
        ['And.hdl', true, '01'],
        ['And.out', false, '01 \u00b7 generated'],
        ['And.tst', false, '01 \u00b7 test file from the course'],
        ['Add.hdl', true, '02'],
        ['notes.txt', false, '02 \u00b7 not handed in for KTH EP121U project 1'],
        ['Project1.xlsx', true, 'grade sheet \u00b7 projects'],
    ]);
    // A subfolder of a project folder: the project folder is zipped.
    assert.equal(projectFolder(path.join(root, 'projects', '03', 'a'), kth.projects, root), path.join(root, 'projects', '03'));
    const two = await planZip(path.join(root, 'projects', '03'), { preset: kth, names }, places);
    assert.equal(two.name, 'Project02-familyname-firstname');
    assert.equal(two.missingSheet, '2');
    assert.match(two.notes[0], /^No grade sheet for project 2 found/);
    // Project 9 is named in lower case, and only CompilationEngine.py is ticked.
    const nine = await planZip(path.join(root, 'projects', 'Project_09'), { preset: kth, names }, places);
    assert.equal(nine.name, 'project09-familyname-firstname');
    assert.deepEqual(
        nine.files.filter((f) => f.picked).map((f) => f.path),
        ['CompilationEngine.py', 'Project9.xlsx'],
    );
    // A name not set is asked for.
    assert.deepEqual((await planZip(path.join(root, 'projects', '01'), { preset: kth, names: { firstName: 'x' } }, places)).missingNames, ['familyName']);
    // The student's own settings win over the preset.
    const own = await planZip(path.join(root, 'projects', '02'), { preset: kth, names, fileName: 'Hand-in {nn}', projects: { '7': ['02'] } }, places);
    assert.equal(own.name, 'Hand-in 07');
    assert.equal(own.title, 'Zip project 7 (02)');
    // Without a preset nothing course-specific happens.
    const none = await planZip(path.join(root, 'projects', '02'), { fileName: '{folder}' }, places);
    assert.equal(none.name, '02');
    assert.deepEqual(rows(none.files), [['Add.hdl', true, ''], ['notes.txt', true, '']]);
    assert.equal(none.missingSheet, undefined);
});

test('numeric folder names match by value; other names as before', () => {
    assert.ok(sameFolderName('1', '01'));
    assert.ok(sameFolderName('001', '1'));
    assert.ok(sameFolderName('13', '13'));
    assert.ok(!sameFolderName('1', '10'));
    assert.ok(!sameFolderName('Project_01', 'Project_1'));
    assert.ok(sameFolderName('Gates', 'gates'));
    const root = tree({ 'projects/1/And.hdl': 'a', 'projects/2/Add.hdl': 'b', 'labs/4/Mult.asm': 'm' });
    const projects = { '1': ['01', '02'], '3': ['labs/04'] };
    // The listed name that is not on disk is the folder of the same number beside it.
    assert.deepEqual(findProject(projects, path.join(root, 'projects', '1'), root), {
        key: '1',
        folders: [path.join(root, 'projects', '1'), path.join(root, 'projects', '2')],
        names: ['01', '02'],
    });
    assert.equal(findProject(projects, path.join(root, 'projects', '2'), root)?.key, '1');
    assert.equal(findProject(projects, path.join(root, 'projects', '10'), root), undefined);
    assert.equal(findProject(projects, path.join(root, 'labs', '4'), root)?.key, '3');
    assert.equal(projectFolder(path.join(root, 'projects', '2', 'sub'), projects, root), path.join(root, 'projects', '2'));
    // A missing folder with no numeric twin stays as listed.
    assert.deepEqual(findProject({ '1': ['01', '07'] }, path.join(root, 'projects', '1'), root)?.folders, [
        path.join(root, 'projects', '1'),
        path.join(root, 'projects', '07'),
    ]);
});

test('files at the top go into the subfolders the layout names; files in a folder stay', () => {
    const file = (p: string): ProjectFile => ({ path: p, size: 1, picked: true });
    const files = [file('Bit.hdl'), file('bit.tst'), file('RAM4K.hdl'), file('Notes.txt'), file('a/PC.hdl'), file('PC.hdl'), file('a/Register.hdl'), file('Register.hdl')];
    const moved = intoSubfolders(files, { a: ['Bit', 'PC', 'Register'], b: ['RAM4K'] }, '/r/3');
    assert.deepEqual(
        files.map((f) => f.path),
        ['a/Bit.hdl', 'a/bit.tst', 'b/RAM4K.hdl', 'Notes.txt', 'a/PC.hdl', 'PC.hdl', 'a/Register.hdl', 'Register.hdl'],
    );
    assert.equal(moved.length, 3);
    assert.equal(files[0].source, path.join('/r/3', 'Bit.hdl'));
});

test('the online IDE\'s projects folder zips like the course\'s with the KTH EP121U preset', async () => {
    const chips = ['Bit', 'Register', 'RAM8', 'RAM64', 'PC', 'RAM512', 'RAM4K', 'RAM16K'];
    const root = tree({
        'projects/1/And.hdl': 'a',
        'projects/1/And.tst': 't',
        'projects/1/Not.hdl': 'n',
        'projects/2/Add16.hdl': 'b',
        'projects/2/Not.hdl': 'n2',
        'projects/4/mult/Mult.asm': 'm',
        ...Object.fromEntries(chips.flatMap((chip) => [[`projects/3/${chip}.hdl`, chip], [`projects/3/${chip}.tst`, 't']])),
    });
    const places = { root, roots: [root] };
    const names = { familyName: 'familyname', firstName: 'firstname' };
    for (const dir of ['1', '2']) {
        const one = await planZip(path.join(root, 'projects', dir), { preset: kth, names }, places);
        assert.equal(one.project, '1');
        assert.equal(one.name, 'Project01-familyname-firstname');
        assert.equal(one.title, 'Zip project 1 (1, 2)');
        assert.equal(one.notes[0], "Folders 1 and 2 are treated as 01 and 02 (the online IDE's projects folder).");
        // Prefixes in the zip use the course's names.
        assert.deepEqual(rows(one.files), [
            ['And.hdl', true, '01'],
            ['And.tst', false, '01 \u00b7 test file from the course'],
            ['01/Not.hdl', true, '01 \u00b7 under 01/: 02 has the same file'],
            ['Add16.hdl', true, '02'],
            ['02/Not.hdl', true, '02 \u00b7 under 02/: 01 has the same file'],
        ]);
    }
    const two = await planZip(path.join(root, 'projects', '3'), { preset: kth, names }, places);
    assert.equal(two.project, '2');
    assert.equal(two.name, 'Project02-familyname-firstname');
    assert.deepEqual(two.notes.slice(0, 2), [
        "Folder 3 is treated as 03 (the online IDE's projects folder).",
        "Bit.hdl and 7 more are zipped into a/ and b/ as the course's folder has them.",
    ]);
    assert.deepEqual(
        two.files.filter((f) => f.picked).map((f) => f.path).sort(),
        ['a/Bit.hdl', 'a/PC.hdl', 'a/RAM64.hdl', 'a/RAM8.hdl', 'a/Register.hdl', 'b/RAM16K.hdl', 'b/RAM4K.hdl', 'b/RAM512.hdl'],
    );
    assert.ok(two.files.some((f) => f.path === 'b/RAM4K.tst' && !f.picked));
    assert.equal(two.files.find((f) => f.path === 'a/Bit.hdl')?.source, path.join(root, 'projects', '3', 'Bit.hdl'));
    // A subfolder of project 4's web folder zips the project folder.
    assert.equal(projectFolder(path.join(root, 'projects', '4', 'mult'), kth.projects, root), path.join(root, 'projects', '4'));
    const three = await planZip(path.join(root, 'projects', '4'), { preset: kth, names }, places);
    assert.equal(three.project, '3');
    assert.deepEqual(three.files.filter((f) => f.picked).map((f) => f.path), ['mult/Mult.asm']);
    // Without a preset or a project map, a folder is zipped on its own.
    const none = await planZip(path.join(root, 'projects', '3'), { fileName: 'Lab{nn}' }, places);
    assert.equal(none.name, 'Lab03');
    assert.deepEqual(none.notes, []);
    assert.ok(none.files.some((f) => f.path === 'Bit.hdl'));
});

test('the course\'s folder is zipped as before with the KTH EP121U preset', async () => {
    const root = tree({
        'projects/03/a/Bit.hdl': 'c',
        'projects/03/a/PC.hdl': 'p',
        'projects/03/b/RAM512.hdl': 'r',
        'projects/01/Not.hdl': 'n',
        'projects/02/Not.hdl': 'n2',
    });
    const places = { root, roots: [root] };
    const names = { familyName: 'familyname', firstName: 'firstname' };
    const two = await planZip(path.join(root, 'projects', '03'), { preset: kth, names }, places);
    assert.deepEqual(two.files.map((f) => f.path), ['a/Bit.hdl', 'a/PC.hdl', 'b/RAM512.hdl']);
    assert.ok(two.notes.every((note) => !/treated as|zipped into/.test(note)));
    const one = await planZip(path.join(root, 'projects', '01'), { preset: kth, names }, places);
    assert.deepEqual(one.files.map((f) => f.path), ['01/Not.hdl', '02/Not.hdl']);
    assert.ok(one.notes.every((note) => !/treated as/.test(note)));
});

test('the book\'s folders 06, 07 and 08 hand in as KTH EP121U projects 5, 6 and 7', async () => {
    const hasm = ['hasm.py', 'hasmParser.py', 'hasmCode.py', 'hasmSymbols.py', 'hasmError.py'];
    const hvm = ['hvm.py', 'hvmCodeWriter.py', 'hvmCommands.py', 'hvmParser.py'];
    const root = tree({
        ...Object.fromEntries(hasm.flatMap((file) => [[`projects/06/${file}`, 'a'], [`web/6/${file}`, 'a'], [`projects/Project_05/${file}`, 'a']])),
        'projects/06/Add.asm': 'add',
        'projects/06/Add.hack': 'h',
        ...Object.fromEntries(hvm.flatMap((file) => [[`projects/07/${file}`, 'v'], [`projects/08/${file}`, 'v'], [`course/Project_06/${file}`, 'v']])),
        'course/Project_06/08/Test.vm': 't',
        'local/006/hasm.py': 'a',
        'projects/05/CPU.hdl': 'c',
        'grade-sheets/Project4.xlsx': 's4',
        'grade-sheets/Project5.xlsx': 's5',
        'grade-sheets/Project6.xlsx': 's6',
        'grade-sheets/Project7.xlsx': 's7',
    });
    const places = { root, roots: [root] };
    const names = { familyName: 'familyname', firstName: 'firstname' };
    const sheets = { preset: kth, names, gradeSheetFolder: 'grade-sheets' };
    const picked = (plan: { files: ProjectFile[] }) => plan.files.filter((f) => f.picked).map((f) => f.path).sort();
    for (const dir of [path.join('projects', '06'), path.join('web', '6')]) {
        const five = await planZip(path.join(root, dir), sheets, places);
        assert.equal(five.name, 'Project05-familyname-firstname');
        assert.equal(five.number, '5');
        assert.equal(five.project, '5');
        assert.deepEqual(five.folders, [path.join(root, dir)]);
        assert.equal(five.title, `Zip project 5 (${path.basename(dir)})`);
        assert.deepEqual(picked(five), ['Project5.xlsx', ...hasm].sort());
        assert.ok(!five.files.some((f) => f.path === 'Project6.xlsx'));
        assert.equal(five.missingSheet, undefined);
    }
    const book = await planZip(path.join(root, 'projects', '06'), sheets, places);
    assert.equal(book.notes[0], "Folder 06 is treated as project 5 (the book's folder for it).");
    const online = await planZip(path.join(root, 'web', '6'), sheets, places);
    assert.equal(online.notes[0], "Folder 6 is treated as project 5 (the book's folder 06, in the online IDE's projects folder).");
    // A subfolder zips the book's folder.
    assert.equal(projectFolder(path.join(root, 'web', '6', 'sub'), kth.projects, root, kth.alternatives), path.join(root, 'web', '6'));
    const six = await planZip(path.join(root, 'projects', '07'), sheets, places);
    assert.equal(six.name, 'Project06-familyname-firstname');
    assert.deepEqual(picked(six), ['Project6.xlsx', ...hvm].sort());
    const seven = await planZip(path.join(root, 'projects', '08'), sheets, places);
    assert.equal(seven.name, 'Project07-familyname-firstname');
    assert.deepEqual(picked(seven), ['Project7.xlsx', ...hvm].sort());
    // A book folder's number written another way is not called the online IDE's.
    const padded = await planZip(path.join(root, 'local', '006'), sheets, places);
    assert.equal(padded.project, '5');
    assert.equal(padded.notes[0], "Folder 006 is treated as project 5 (the book's folder 06).");
    // A book-numbered folder inside a course folder zips the course folder.
    assert.equal(
        projectFolder(path.join(root, 'course', 'Project_06', '08'), kth.projects, root, kth.alternatives),
        path.join(root, 'course', 'Project_06'),
    );
    // The course's folder still works, and the book's 05 is still project 4.
    const course = await planZip(path.join(root, 'projects', 'Project_05'), sheets, places);
    assert.equal(course.name, 'Project05-familyname-firstname');
    assert.deepEqual(picked(course), ['Project5.xlsx', ...hasm].sort());
    assert.ok(course.notes.every((note) => !/treated as/.test(note)));
    const four = await planZip(path.join(root, 'projects', '05'), sheets, places);
    assert.equal(four.name, 'Project04-familyname-firstname');
    assert.deepEqual(picked(four), ['CPU.hdl', 'Project4.xlsx']);
    // The student's own project map replaces the preset's, alternatives too.
    const own = await planZip(path.join(root, 'projects', '06'), { ...sheets, projects: { '1': ['01'] } }, places);
    assert.equal(own.project, undefined);
    assert.equal(own.name, 'Project06-familyname-firstname');
});
