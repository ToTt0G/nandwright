// Runs the integration tests in a real VS Code.
//
//   node scripts/run-integration.mjs                 the extension from this folder
//   node scripts/run-integration.mjs --vsix X.vsix   an installed VSIX (what users get)
//
// On Linux without a display, run it under xvfb:  xvfb-run -a node scripts/run-integration.mjs
// VS Code is downloaded on first use into .vscode-test/.

import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from '@vscode/test-electron';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const extension = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(extension, '..');
const args = process.argv.slice(2);
const vsixIndex = args.indexOf('--vsix');
const vsix = vsixIndex >= 0 ? resolve(args[vsixIndex + 1]) : undefined;
const versionIndex = args.indexOf('--vscode');
const version = versionIndex >= 0 ? args[versionIndex + 1] : 'stable';

await esbuild.build({
    absWorkingDir: extension,
    entryPoints: ['src/test/integration/index.ts'],
    outfile: 'dist-test/integration/index.cjs',
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['vscode', 'mocha'],
    sourcemap: 'inline',
    logLevel: 'warning',
});

// A fresh workspace with a space in its path, holding copies of the fixtures:
// the tests write `.out` files and edit chips.
// (The temp folder is resolved to its real name: on Windows it may be given
// in 8.3 form, `RUNNER~1`, which VS Code would spell differently.)
const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), 'nandwright it '));
const report = join(scratch, 'report.txt');
const workspace = join(scratch, 'My Projects', 'nand2tetris');
mkdirSync(workspace, { recursive: true });
cpSync(join(repo, 'tests', 'fixtures', 'chips'), join(workspace, 'chips'), { recursive: true });
cpSync(join(repo, 'tests', 'fixtures', 'runtime'), join(workspace, 'runtime'), { recursive: true });
cpSync(join(repo, 'tests', 'fixtures', 'programs'), join(workspace, 'programs'), { recursive: true });
cpSync(join(repo, 'crates', 'jack', 'tests', 'fixtures', 'Counter'), join(workspace, 'jack'), { recursive: true });
for (const program of ['Diagonal.asm', 'KeyLog.asm']) {
    cpSync(join(repo, 'crates', 'hack', 'tests', 'fixtures', program), join(workspace, 'programs', program));
}

const userData = join(scratch, 'user-data');
const extensionsDir = join(scratch, 'extensions');
const launchArgs = [
    workspace,
    `--user-data-dir=${userData}`,
    `--extensions-dir=${extensionsDir}`,
    '--disable-workspace-trust',
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-gpu',
    '--no-sandbox',
];

let code = 0;
try {
    const vscodeExecutablePath = await downloadAndUnzipVSCode(version);
    let extensionDevelopmentPath = extension;
    if (vsix) {
        const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(vscodeExecutablePath);
        const installArgs = [
            ...cliArgs,
            `--extensions-dir=${extensionsDir}`,
            `--user-data-dir=${userData}`,
            '--install-extension',
            vsix,
            '--force',
        ];
        // On Windows the CLI is `code.cmd`, which only runs through a shell,
        // and a shell splits unquoted arguments at spaces. The scratch folder
        // has a space in its name on purpose, so quote everything.
        const installed =
            process.platform === 'win32'
                ? spawnSync([cli, ...installArgs].map((arg) => `"${arg}"`).join(' '), { stdio: 'inherit', shell: true })
                : spawnSync(cli, installArgs, { stdio: 'inherit' });
        const present = existsSync(extensionsDir) && readdirSync(extensionsDir).some((name) => /nandwright/i.test(name));
        if (installed.status !== 0 || !present) {
            throw new Error(`could not install ${vsix} into ${extensionsDir}`);
        }
        extensionDevelopmentPath = join(extension, 'test-harness');
        console.log(`Testing the installed VSIX: ${vsix}`);
    } else {
        console.log('Testing the extension from the source folder.');
    }
    await runTests({
        vscodeExecutablePath,
        extensionDevelopmentPath,
        extensionTestsPath: join(extension, 'dist-test', 'integration', 'index.cjs'),
        launchArgs,
        extensionTestsEnv: {
            NANDWRIGHT_TEST_WORKSPACE: workspace,
            NANDWRIGHT_TEST_VSIX: vsix ? '1' : '',
            NANDWRIGHT_TEST_REPORT: report,
            // Runs only the tests whose full title matches, e.g. NANDWRIGHT_TEST_GREP='circuit diagram'.
            NANDWRIGHT_TEST_GREP: process.env.NANDWRIGHT_TEST_GREP ?? '',
            // Runs one share of the test groups, e.g. NANDWRIGHT_TEST_SHARD='1/2' (see the tests' index).
            NANDWRIGHT_TEST_SHARD: process.env.NANDWRIGHT_TEST_SHARD ?? '',
        },
    });
} catch (error) {
    console.error(String(error?.message ?? error));
    code = 1;
} finally {
    if (existsSync(report)) {
        console.log(`\nTest report:\n${readFileSync(report, 'utf8')}`);
    }
    try {
        rmSync(scratch, { recursive: true, force: true });
    } catch {
        // Windows may still hold a file for a moment; the folder is in the temp dir.
    }
}
process.exit(code);
