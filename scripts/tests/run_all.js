'use strict';

/**
 * run_all.js
 * Hermetic test runner for `npm test`.
 *
 * 1. Discovers every scripts/tests/test_*.js suite (no hand-maintained list).
 * 2. Builds UI bundles.
 * 3. Runs each suite inside a sandboxed HOME/USERPROFILE/APPDATA/XDG-config/TMPDIR
 *    (see helpers/isolation_guard.js#createHermeticEnv), so unmocked production
 *    code can never resolve real user paths.
 * 4. Snapshots real user credentials/configs before and after EVERY suite —
 *    including suites that fail (try/finally) — and aborts the run on any change.
 *
 * Live-app handling (AGENTS.md No-Kill rule): if a running Antigravity instance
 * is detected, the app-owned CACHE files it rewrites on its own (usage stats,
 * models/calibration/transient-shield caches) are reported as a WARNING and folded
 * into the baseline instead of failing the run. Credentials and user settings are
 * never absorbed — they always fail, with or without a running app.
 * Set AGY_TEST_STRICT_ISOLATION=1 to make every change fatal (CI does this).
 *
 * Invariant + the four seams a new test must override:
 * .agents/knowledge/testing/testing-credential-isolation-invariant.md
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const {
    snapshotSensitivePaths,
    diffSensitiveSnapshots,
    assertNoSensitiveChanges,
    partitionDiffs,
    rebaseSnapshot,
    createHermeticEnv
} = require('./helpers/isolation_guard');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const TESTS_DIR = path.join(__dirname);

// Suites that must never run under the shared runner (documented exclusions).
const EXCLUDED_SUITES = new Set([]);

function discoverSuites() {
    return fs.readdirSync(TESTS_DIR)
        .filter(f => /^test_.*\.js$/.test(f))
        .sort()
        .map(f => path.posix.join('scripts', 'tests', f))
        .filter(rel => !EXCLUDED_SUITES.has(rel));
}

/**
 * Best-effort: is a real Antigravity/Language Server process running?
 * Matches the executable basename only — matching the whole cmdline produced
 * false positives from any process whose source text mentions "antigravity".
 */
function isLiveAntigravityRunning() {
    const selfPid = process.pid;
    const isAntigravityExe = (name) => /^(antigravity2?|Antigravity2?|language_server)$/.test(name);
    try {
        if (process.platform === 'linux') {
            for (const pid of fs.readdirSync('/proc')) {
                if (!/^\d+$/.test(pid) || Number(pid) === selfPid) continue;
                let cmd = '';
                try {
                    cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
                } catch (_) {
                    continue;
                }
                const argv = cmd.split('\0').filter(Boolean);
                if (argv.length === 0) continue;
                const exe = path.basename(argv[0]);
                if (isAntigravityExe(exe)) return true;
                // Electron main binary invoked with an antigravity bundle path.
                if (/electron/i.test(exe) && argv.some(a => /[\\/]antigravity2?[\\/]/i.test(a))) {
                    return true;
                }
            }
            return false;
        }
        if (process.platform === 'win32') {
            const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 8000 });
            return out.split(/\r?\n/).some(line => {
                const exe = (line.split(',')[0] || '').replace(/"/g, '').trim();
                return /^antigravity2?(\.exe)?$/i.test(exe);
            });
        }
        const out = execFileSync('ps', ['-Ao', 'comm='], { encoding: 'utf8', timeout: 8000 });
        return out.split('\n').some(l => isAntigravityExe(path.basename(l.trim())));
    } catch (_) {
        return false;
    }
}

function main() {
    const TEST_SUITES = discoverSuites();
    if (TEST_SUITES.length === 0) {
        console.error('[TestRunner] No test suites discovered — aborting.');
        process.exit(1);
    }

    const strict = process.env.AGY_TEST_STRICT_ISOLATION === '1';
    const liveApp = isLiveAntigravityRunning();

    const realHome = os.homedir();
    // Captured before createHermeticEnv() so a sandboxed child gets the REAL Windows layout.
    const realAppData = process.env.APPDATA || path.join(realHome, 'AppData', 'Roaming');
    const realLocalAppData = process.env.LOCALAPPDATA || path.join(realHome, 'AppData', 'Local');
    const snapshotReal = () => snapshotSensitivePaths(realHome, {
        appData: realAppData,
        localAppData: realLocalAppData
    });
    let baseline = snapshotReal();
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-sandbox-'));
    const hermeticEnv = createHermeticEnv(tmpHome);
    // Exported so in-test guards can compare against the REAL home, not the sandbox.
    hermeticEnv.AGY_REAL_HOME = realHome;
    // '0' when a live app may legitimately touch the same files -> warn, don't fail.
    hermeticEnv.AGY_TEST_GUARD_STRICT = (liveApp && !strict) ? '0' : '1';
    hermeticEnv.AGY_REAL_APPDATA = realAppData;
    hermeticEnv.AGY_REAL_LOCALAPPDATA = realLocalAppData;

    console.log(`[TestRunner] Sandboxed HOME: ${tmpHome}`);
    console.log(`[TestRunner] Guarding real user paths under: ${realHome}`);
    console.log(`[TestRunner] ${TEST_SUITES.length} suites discovered`);
    if (liveApp && !strict) {
        console.log('[TestRunner] WARNING: a running Antigravity was detected — the app-owned cache files it rewrites will be reported as warnings and absorbed into the baseline. Credentials and settings are never absorbed. Close the app or set AGY_TEST_STRICT_ISOLATION=1 for strict mode.\n');
    } else {
        console.log('');
    }

    // A tripped guard is a failure without a child process exit, so the sandbox
    // must survive for CI artifact upload just like a failed suite.
    let keepSandbox = false;
    // Set once the failure has already been printed, so the outer catch does not
    // re-print it as a generic ABORTED and swallow the reason.
    let reported = false;
    // Signal-safe cleanup: `finally` does not run on SIGINT/SIGTERM.
    // A failing run keeps the sandbox so CI can upload it for debugging.
    const cleanupSandbox = (preserve = false) => {
        if (preserve) {
            console.error(`[TestRunner] Sandbox preserved for debugging: ${tmpHome}`);
            return;
        }
        try {
            fs.rmSync(tmpHome, { recursive: true, force: true });
        } catch (err) {
            console.error(`[TestRunner] WARNING: could not remove sandbox ${tmpHome}: ${err.message}`);
        }
    };
    const onSignal = (signal) => {
        console.error(`\n[TestRunner] ${signal} received — removing sandbox and exiting.`);
        cleanupSandbox();
        process.exit(130);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    process.once('SIGHUP', onSignal);

    try {
        console.log('=== Building UI bundles ===');
        execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts/build_ui.js')], {
            cwd: ROOT_DIR,
            env: hermeticEnv,
            stdio: 'inherit'
        });

        for (let i = 0; i < TEST_SUITES.length; i++) {
            const relPath = TEST_SUITES[i];
            const absPath = path.join(ROOT_DIR, relPath);
            console.log(`\n[${i + 1}/${TEST_SUITES.length}] Running ${relPath}...`);

            let runError = null;
            try {
                execFileSync(process.execPath, [absPath], {
                    cwd: ROOT_DIR,
                    env: hermeticEnv,
                    stdio: 'inherit'
                });
            } catch (err) {
                runError = err;
            }

            // Always verify isolation — even (especially) when the suite failed.
            const after = snapshotReal();
            const diffs = diffSensitiveSnapshots(baseline, after);
            if (diffs.length > 0) {
                const { critical, volatile: cacheDiffs } = partitionDiffs(diffs);
                // App-owned caches may be legitimately rewritten by a live instance
                // (No-Kill rule) — but only that specific excuse.
                const tolerateCaches = liveApp && !strict;
                if (cacheDiffs.length > 0 && tolerateCaches) {
                    console.warn(`[TestRunner] WARNING: ${relPath} — app cache files changed (attributed to the running Antigravity instance):`);
                    for (const d of cacheDiffs) console.warn(`  - ${d.message}`);
                    baseline = rebaseSnapshot(baseline, after, cacheDiffs.map(d => d.key));
                }
                // Credentials/settings are never absorbed; without a live app (or in
                // strict/CI mode) cache writes are equally unforgivable.
                const fatalDiffs = tolerateCaches ? critical : diffs;
                if (fatalDiffs.length > 0) {
                    try {
                        assertNoSensitiveChanges(baseline, after, relPath, fatalDiffs);
                    } catch (guardErr) {
                        // A guard trip is a failure too: keep the sandbox for CI upload.
                        keepSandbox = true;
                        console.error(guardErr.message);
                        if (!runError) {
                            reported = true;
                            throw guardErr;
                        }
                    }
                }
            }

            if (runError) {
                keepSandbox = true;
                console.error(`\n[TestRunner] FAILED: ${relPath}`);
                reported = true;
                throw runError;
            }
        }

        console.log(`\n[TestRunner] ALL ${TEST_SUITES.length} TEST SUITES PASSED; no test-attributable changes to real user credentials/configs. ✓`);
    } catch (err) {
        process.exitCode = (typeof err.status === 'number' && err.status > 0) ? err.status : 1;
        // Only summarise when the concrete reason was not already printed above.
        if (!reported) console.error(`[TestRunner] ABORTED: ${err.message}`);
    } finally {
        cleanupSandbox(keepSandbox);
    }
}

main();
