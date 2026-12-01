// Entry point of the integration tests: runs inside VS Code's extension host.

import * as fs from 'node:fs';
import Mocha from 'mocha';

export function run(): Promise<void> {
    const mocha = new Mocha({ ui: 'bdd', color: true, timeout: 60_000, slow: 5_000 });
    if (process.env.NANDWRIGHT_TEST_GREP) {
        mocha.grep(process.env.NANDWRIGHT_TEST_GREP);
    }
    // Bundled into this file; registering through `suite.emit` gives the test
    // file mocha's globals (describe, it) before it is evaluated.
    mocha.suite.emit('pre-require', globalThis, 'extension.test', mocha);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./extension.test');
    shard(mocha, process.env.NANDWRIGHT_TEST_SHARD);
    return new Promise((resolve, reject) => {
        // The extension host's console does not reach the terminal on every
        // platform, so the results also go to a file the runner prints.
        const lines: string[] = [];
        const runner = mocha.run((failures) => {
            lines.push(`${runner.stats?.passes ?? 0} passing, ${failures} failing`);
            const report = process.env.NANDWRIGHT_TEST_REPORT;
            if (report) {
                fs.writeFileSync(report, `${lines.join('\n')}\n`);
            }
            if (failures > 0) {
                reject(new Error(`${failures} test(s) failed`));
            } else {
                resolve();
            }
        });
        runner.on('pass', (test) => lines.push(`  ok    ${test.fullTitle()}`));
        runner.on('fail', (test, error) => lines.push(`  FAIL  ${test.fullTitle()}\n${String(error?.stack ?? error)}`));
    });
}

/**
 * `NANDWRIGHT_TEST_SHARD=i/n` keeps the i-th of n shares of the tests, so n
 * CI jobs can run them side by side. The units dealt out are, in each group
 * (a suite directly inside a top-level suite), the group's own tests
 * together, and each suite inside the group. They go out by number of tests,
 * the largest first, each to the share with the fewest tests so far. The
 * tests directly in a top-level suite run in every share, as do the hooks of
 * every suite a share keeps part of.
 */
function shard(mocha: Mocha, spec: string | undefined): void {
    const match = /^(\d+)\/(\d+)$/.exec(spec?.trim() ?? '');
    if (!match) {
        return;
    }
    const index = Number(match[1]) - 1;
    const count = Number(match[2]);
    if (!(count > 1 && index >= 0 && index < count)) {
        return;
    }
    for (const root of mocha.suite.suites) {
        const units: Array<{ group: Mocha.Suite; inner?: Mocha.Suite; size: number }> = [];
        for (const group of root.suites) {
            if (group.tests.length > 0) {
                units.push({ group, size: group.tests.length });
            }
            for (const inner of group.suites) {
                units.push({ group, inner, size: inner.total() });
            }
        }
        const loads: number[] = new Array(count).fill(0);
        const ownTests = new Set<Mocha.Suite>();
        const inners = new Set<Mocha.Suite>();
        for (const unit of [...units].sort((a, b) => b.size - a.size)) {
            const share = loads.indexOf(Math.min(...loads));
            loads[share] += unit.size;
            if (share === index) {
                (unit.inner ? inners : ownTests).add(unit.inner ?? unit.group);
            }
        }
        for (const group of root.suites) {
            if (!ownTests.has(group)) {
                group.tests = [];
            }
            group.suites = group.suites.filter((inner) => inners.has(inner));
        }
        root.suites = root.suites.filter((group) => group.tests.length > 0 || group.suites.length > 0);
    }
}
