/**
 * test_isolation_guard.js
 * Self-tests for scripts/tests/helpers/isolation_guard.js.
 *
 * A guard that silently fails is worse than no guard, so this suite proves the
 * detector actually fires for every leak class the review demanded:
 *  - in-place rewrite inside profiles/<account>/ (dir mtime does NOT change)
 *  - size change, permission change (chmod 600 -> 644)
 *  - deletion, creation, dir -> symlink swap
 *  - negative control: untouched home must NOT report a violation
 * and that createHermeticEnv() actually blocks real-home resolution.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const {
    snapshotSensitivePaths,
    diffSensitiveSnapshots,
    assertNoSensitiveChanges,
    createHermeticEnv,
    getSandboxOverrideVars
} = require('./helpers/isolation_guard');

console.log('=== Starting Isolation Guard Self-Tests ===\n');

function makeHome() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-test-'));
    const prof = path.join(home, '.gemini', 'antigravity', 'profiles', 'user_example.com');
    fs.mkdirSync(prof, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(prof, 'credentials.json'), '{"token":{"refresh_token":"AAA"}}', { mode: 0o600 });
    fs.writeFileSync(path.join(prof, 'profile.json'), '{"email":"user@example.com"}', { mode: 0o600 });
    const token = path.join(home, '.gemini', 'jetski-standalone-oauth-token');
    fs.writeFileSync(token, '{"token":{"access_token":"TOKEN"}}', { mode: 0o600 });
    return { home, prof, token };
}

const cases = [
    ['in-place credentials.json rewrite (dir mtime intact)', ({ prof }) =>
        fs.writeFileSync(path.join(prof, 'credentials.json'), '{"token":{"refresh_token":"BBB"}}', { mode: 0o600 })],
    ['nested profile.json rewrite', ({ prof }) =>
        fs.writeFileSync(path.join(prof, 'profile.json'), '{"email":"evil@example.com"}', { mode: 0o600 })],
    ['credentials.json size change', ({ prof }) =>
        fs.writeFileSync(path.join(prof, 'credentials.json'), '{"token":{"refresh_token":"MUCH-LONGER-VALUE"}}', { mode: 0o600 })],
    ['token permission chmod 600 -> 644', ({ token }) => fs.chmodSync(token, 0o644)],
    ['token in-place rewrite', ({ token }) => fs.writeFileSync(token, '{"token":{"access_token":"EVIL"}}', { mode: 0o600 })],
    ['token deletion', ({ token }) => fs.unlinkSync(token)],
    ['new profile directory created', ({ home }) => {
        const dir = path.join(home, '.gemini', 'antigravity', 'profiles', 'intruder_example.com');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(dir, 'credentials.json'), '{}', { mode: 0o600 });
    }],
    ['profile directory replaced by symlink', ({ prof }) => {
        if (process.platform === 'win32') return; // symlink needs Developer Mode
        fs.rmSync(prof, { recursive: true, force: true });
        fs.symlinkSync(os.tmpdir(), prof);
    }],
    ['app_storage.json created', ({ home }) => {
        const dir = path.join(home, '.config', 'Antigravity2');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(dir, 'app_storage.json'), '{}');
    }],
    // R1: a symlinked profiles root must still be traversed.
    ['leak inside a symlinked profiles dir', ({ home, prof }) => {
        if (process.platform === 'win32') return; // symlink needs Developer Mode
        const base = path.basename(prof);
        const realDir = path.join(home, 'elsewhere-profiles');
        fs.mkdirSync(path.join(realDir, base), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(realDir, base, 'credentials.json'), '{"token":{"refresh_token":"AAA"}}', { mode: 0o600 });
        const profilesRoot = path.dirname(prof);
        fs.rmSync(profilesRoot, { recursive: true, force: true });
        fs.symlinkSync(realDir, profilesRoot);
        fs.writeFileSync(path.join(realDir, base, 'credentials.json'),
            '{"token":{"refresh_token":"LEAKED"}}', { mode: 0o600 });
    }],
    // R3: the token file itself is a symlink; rewriting its TARGET's content must be seen.
    ['in-place rewrite behind a symlinked token file', ({ home, token }) => {
        if (process.platform === 'win32') return; // symlink needs Developer Mode
        const realTarget = path.join(home, 'real-token-store.json');
        fs.writeFileSync(realTarget, '{"token":{"access_token":"AAA"}}', { mode: 0o600 });
        fs.rmSync(token, { force: true });
        fs.symlinkSync(realTarget, token);
        // Same size, same link path -> only target metadata reveals the write.
        fs.writeFileSync(realTarget, '{"token":{"access_token":"EVIL"}}', { mode: 0o600 });
    }]
];

console.log('1. Detector must fire for every leak class...');
for (const [name, mutate] of cases) {
    const fixture = makeHome();
    try {
        const before = snapshotSensitivePaths(fixture.home);
        mutate(fixture);
        const diffs = diffSensitiveSnapshots(before, snapshotSensitivePaths(fixture.home));
        assert.ok(diffs.length > 0, `Guard MISSED leak: ${name}`);

        const clean = snapshotSensitivePaths(fixture.home);
        assert.throws(
            () => assertNoSensitiveChanges(before, clean, name),
            /ISOLATION VIOLATION/,
            `assertNoSensitiveChanges must throw for: ${name}`
        );
        console.log(`  [✓] ${name}`);
    } finally {
        fs.rmSync(fixture.home, { recursive: true, force: true });
    }
}

console.log('\n2. Negative control: untouched home must not report a violation...');
{
    const fixture = makeHome();
    try {
        const before = snapshotSensitivePaths(fixture.home);
        const diffs = diffSensitiveSnapshots(before, snapshotSensitivePaths(fixture.home));
        assert.deepStrictEqual(diffs, [], 'Untouched home must produce zero diffs (no false positives)');
        assert.doesNotThrow(() => assertNoSensitiveChanges(before, before, 'negative control'));
        console.log('  [✓] No false positive on unchanged credentials');
    } finally {
        fs.rmSync(fixture.home, { recursive: true, force: true });
    }
}

console.log('\n3. Snapshot must never read secret contents...');
{
    const fixture = makeHome();
    try {
        const snap = snapshotSensitivePaths(fixture.home);
        const serialized = JSON.stringify(snap);
        assert.ok(!serialized.includes('refresh_token'), 'Snapshot must not contain credential contents');
        assert.ok(!serialized.includes('AAA'), 'Snapshot must not contain token values');
        console.log('  [✓] Snapshot is metadata-only (no secrets)');
    } finally {
        fs.rmSync(fixture.home, { recursive: true, force: true });
    }
}

console.log('\n4. createHermeticEnv must block real-home resolution...');
{
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-env-'));
    try {
        const env = createHermeticEnv(tmp);
        assert.strictEqual(env.HOME, tmp);
        assert.strictEqual(env.USERPROFILE, tmp);
        assert.ok(env.TMPDIR.startsWith(tmp), 'TMPDIR must be sandboxed');
        assert.strictEqual(env.USER, 'agy-test-sandbox', 'USER must be neutralized (blocks /etc/passwd lookup)');
        for (const key of getSandboxOverrideVars()) {
            assert.strictEqual(env[key], undefined, `${key} must be scrubbed from the sandbox env`);
        }

        // Prove production path resolution cannot escape the sandbox.
        const pathsModule = path.resolve(__dirname, '..', 'utils', 'paths.js');
        const probe = `
            const os = require('os');
            const paths = require(${JSON.stringify(pathsModule)});
            process.stdout.write(JSON.stringify({
                homedir: os.homedir(),
                realHome: paths.getRealUserHome(),
                tokens: paths.getLinuxTokenPaths(),
                profileDirs: paths.getAllProfilesDirs(),
                magaDataDir: paths.getMagaDataDir()
            }));
        `;
        const out = JSON.parse(execFileSync(process.execPath, ['-e', probe], { env, encoding: 'utf8' }));
        assert.strictEqual(out.homedir, tmp, 'os.homedir() must resolve to the sandbox');
        assert.strictEqual(out.realHome, null, 'getRealUserHome() must not escape the sandbox');
        assert.deepStrictEqual(out.tokens, [], 'No real token path may be discovered inside the sandbox');
        for (const dir of out.profileDirs) {
            assert.ok(dir.startsWith(tmp), `Profile dir escaped the sandbox: ${dir}`);
        }
        assert.ok(out.magaDataDir.startsWith(tmp), 'Data dir must be sandboxed');
        console.log('  [✓] Sandboxed child resolves zero real credential paths');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

console.log('\n5. R2 regression: restored USER must not re-open real-home resolution...');
{
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-user-'));
    try {
        const env = createHermeticEnv(tmp);
        // Simulate a suite that restores USER/LOGNAME (e.g. for localization tests).
        env.USER = process.env.USER || 'root';
        env.LOGNAME = process.env.LOGNAME || env.USER;

        const pathsModule = path.resolve(__dirname, '..', 'utils', 'paths.js');
        const probe = `
            const paths = require(${JSON.stringify(pathsModule)});
            process.stdout.write(JSON.stringify({
                realHome: paths.getRealUserHome(),
                tokens: paths.getLinuxTokenPaths()
            }));
        `;
        const out = JSON.parse(execFileSync(process.execPath, ['-e', probe], { env, encoding: 'utf8' }));
        assert.strictEqual(out.realHome, null,
            'AGY_HERMETIC_HOME must keep getRealUserHome() null even with USER restored');
        assert.deepStrictEqual(out.tokens, [], 'No real token path may be resolved with USER restored');
        console.log('  [✓] AGY_HERMETIC_HOME gates getRealUserHome() independently of USER');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

console.log('\n6. Symlink already present before the snapshot: target mtime alone must fire...');
{
    if (process.platform === 'win32') {
        console.log('  [skip] symlinks need Developer Mode on Windows');
    } else {
        const fixture = makeHome();
        try {
            const realTarget = path.join(fixture.home, 'real-token-store.json');
            fs.writeFileSync(realTarget, '{"token":{"access_token":"AAA"}}', { mode: 0o600 });
            fs.rmSync(fixture.token, { force: true });
            fs.symlinkSync(realTarget, fixture.token);
            fs.utimesSync(realTarget, new Date(1e12), new Date(1e12));

            // Symlink shape is UNCHANGED from here on; only the target's bytes move.
            const before = snapshotSensitivePaths(fixture.home);
            fs.writeFileSync(realTarget, '{"token":{"access_token":"EVIL"}}', { mode: 0o600 });
            fs.utimesSync(realTarget, new Date(2e12), new Date(2e12));
            const diffs = diffSensitiveSnapshots(before, snapshotSensitivePaths(fixture.home));

            assert.ok(diffs.length > 0, 'Guard MISSED an in-place rewrite of a symlink target');
            assert.ok(
                diffs.every(d => /symlink target modified/.test(d.message)),
                `Expected only target-metadata diffs, got: ${diffs.map(d => d.message).join(' | ')}`
            );
            console.log('  [✓] Target rewrite behind an unchanged symlink is detected');
        } finally {
            fs.rmSync(fixture.home, { recursive: true, force: true });
        }
    }
}

console.log('\n=== ALL ISOLATION GUARD SELF-TESTS PASSED! ✓ ===');
