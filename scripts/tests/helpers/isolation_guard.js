'use strict';

/**
 * isolation_guard.js
 * Hard isolation net for the test suite.
 *
 * Two responsibilities:
 *  1. getSensitivePaths()/snapshotSensitivePaths()/diffSensitiveSnapshots()/
 *     assertNoSensitiveChanges() — metadata-only detection of any change to the
 *     real user's credentials, profiles, or configs (never reads secret contents).
 *  2. createHermeticEnv() — builds an environment that redirects HOME/USERPROFILE/
 *     XDG_ config+data+runtime, APPDATA, LOCALAPPDATA and TMPDIR (and scrubs the
 *     AGY_ override vars + USER/LOGNAME) into a throwaway sandbox, so unmocked
 *     production code can't resolve real paths.
 *
 * Snapshots are FLAT: { "<absolute path>": { label, kind, exists, size, mtimeMs, mode, link } }.
 * Directory entries are expanded recursively (bounded depth), so an in-place rewrite
 * of profiles/<account>/credentials.json is detected — a directory's own mtime is not
 * trustworthy for that. Symlinks are recorded via lstat + readlink.
 *
 * Invariant + the four seams a new test must override:
 * .agents/knowledge/testing/testing-credential-isolation-invariant.md
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// Depth used when a guarded path is a directory (profiles/<acct>/<file> => 2).
const PROFILE_DEPTH = 2;

// App storage / config layouts that hold session or secret-adjacent state.
/**
 * @param {string} homeDir  real user home
 * @param {{appData?: string, localAppData?: string}} [opts] real Windows layout dirs
 *        (a sandboxed child has fake APPDATA, so it must pass the real ones).
 */
function getSensitivePaths(homeDir = os.homedir(), opts = {}) {
    const gemini = path.join(homeDir, '.gemini');
    const maga = path.join(gemini, 'antigravity');
    const paths = [
        // ─── CRITICAL: credentials. A live app may legitimately rewrite these,
        // but a test must never. Never rebased, always fatal (see CRITICAL_LABELS).
        { label: 'jetski-standalone-oauth-token', path: path.join(gemini, 'jetski-standalone-oauth-token'), depth: 0 },
        { label: 'antigravity/profiles', path: path.join(maga, 'profiles'), depth: PROFILE_DEPTH },
        // ─── User settings: a silent overwrite is still a real bug, treat as critical.
        { label: 'antigravity/proxy_config.json', path: path.join(maga, 'proxy_config.json'), depth: 0 },
        { label: 'antigravity/byok_config.json', path: path.join(maga, 'byok_config.json'), depth: 0 },
        // ─── VOLATILE: caches the running app rewrites on its own (warn+rebase).
        { label: 'antigravity/byok_cost_stats.json', path: path.join(maga, 'byok_cost_stats.json'), depth: 0, volatile: true },
        { label: 'antigravity/live_usage_cache.json', path: path.join(maga, 'live_usage_cache.json'), depth: 0, volatile: true },
        { label: 'antigravity/models_cache.json', path: path.join(maga, 'models_cache.json'), depth: 0, volatile: true },
        { label: 'antigravity/transient_shield_cache.json', path: path.join(maga, 'transient_shield_cache.json'), depth: 0, volatile: true },
        { label: 'gemini/config/mcp_config.json', path: path.join(gemini, 'config', 'mcp_config.json'), depth: 0 },
        { label: 'gemini/settings/mcp_config.json', path: path.join(gemini, 'settings', 'mcp_config.json'), depth: 0 },
        { label: 'antigravity/mcp_config.json', path: path.join(maga, 'mcp_config.json'), depth: 0 },
        { label: 'antigravity-ide/mcp_config.json', path: path.join(gemini, 'antigravity-ide', 'mcp_config.json'), depth: 0 },
        // Adaptive estimator state, saved on every turn by the live app
        // (alphabet_aware_estimator.js#saveCalibration) -> cache, not a setting.
        { label: 'antigravity/token_calibration.json', path: path.join(maga, 'token_calibration.json'), depth: 0, volatile: true },
        // ─── Electron userData (onboarding state)
        { label: 'Antigravity/app_storage.json', path: path.join(homeDir, '.config', 'Antigravity', 'app_storage.json'), depth: 0 },
        { label: 'Antigravity2/app_storage.json', path: path.join(homeDir, '.config', 'Antigravity2', 'app_storage.json'), depth: 0 },
        { label: 'Antigravity/agy_patch_lang.json', path: path.join(homeDir, '.config', 'Antigravity', 'agy_patch_lang.json'), depth: 0 },
        { label: 'Antigravity2/agy_patch_lang.json', path: path.join(homeDir, '.config', 'Antigravity2', 'agy_patch_lang.json'), depth: 0 }
    ];

    if (process.platform === 'win32') {
        const appData = opts.appData || process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
        const localAppData = opts.localAppData || process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
        for (const app of ['Antigravity', 'Antigravity2']) {
            paths.push({ label: `Win/${app}/app_storage.json`, path: path.join(appData, app, 'app_storage.json'), depth: 0 });
            paths.push({ label: `Win/${app}/agy_patch_lang.json`, path: path.join(appData, app, 'agy_patch_lang.json'), depth: 0 });
            paths.push({ label: `WinLocal/${app}/app_storage.json`, path: path.join(localAppData, app, 'app_storage.json'), depth: 0 });
        }
    } else if (process.platform === 'darwin') {
        const support = path.join(homeDir, 'Library', 'Application Support');
        for (const app of ['Antigravity', 'Antigravity2']) {
            paths.push({ label: `Mac/${app}/app_storage.json`, path: path.join(support, app, 'app_storage.json'), depth: 0 });
            paths.push({ label: `Mac/${app}/agy_patch_lang.json`, path: path.join(support, app, 'agy_patch_lang.json'), depth: 0 });
        }
    }
    return paths;
}

function describeEntry(absPath, st) {
    const base = { mode: st.mode & 0o777, mtimeMs: st.mtimeMs };
    if (st.isSymbolicLink()) {
        let link = null;
        try { link = fs.readlinkSync(absPath); } catch (_) {}
        // Record the TARGET's metadata too: comparing only the link path would miss an
        // in-place rewrite of the file a symlink points at (e.g. token -> real token).
        const target = { targetKind: 'missing' };
        try {
            const tst = fs.statSync(absPath);
            target.targetKind = tst.isDirectory() ? 'dir' : 'file';
            target.targetSize = tst.size;
            target.targetMtimeMs = tst.mtimeMs;
            target.targetMode = tst.mode & 0o777;
        } catch (_) {}
        return { ...base, kind: 'symlink', link, ...target };
    }
    if (st.isDirectory()) return { ...base, kind: 'dir' };
    return { ...base, kind: 'file', size: st.size };
}

function flattenInto(out, absPath, depth, label, volatile = false) {
    let st;
    try {
        st = fs.lstatSync(absPath);
    } catch (_) {
        out[absPath] = { label, kind: 'missing', exists: false, volatile };
        return;
    }
    const entry = describeEntry(absPath, st);
    out[absPath] = { label, exists: true, volatile, ...entry };
    if (depth <= 0) return;

    // A symlinked directory (e.g. profiles -> another dir) must still be traversed,
    // otherwise an in-place rewrite inside its real target stays invisible.
    let isDirLike = entry.kind === 'dir';
    if (entry.kind === 'symlink') {
        try { isDirLike = fs.statSync(absPath).isDirectory(); } catch (_) { isDirLike = false; }
    }
    if (!isDirLike) return;

    let names = [];
    try { names = fs.readdirSync(absPath).sort(); } catch (_) { return; }
    for (const name of names) {
        flattenInto(out, path.join(absPath, name), depth - 1, label, volatile);
    }
}

/**
 * Metadata-only flat snapshot. Never reads file contents.
 * @returns {Object<string, {label:string, exists:boolean, kind:string, size?:number, mtimeMs?:number, mode?:number, link?:string|null}>}
 */
function snapshotSensitivePaths(homeDir = os.homedir(), opts = {}) {
    const out = {};
    for (const item of getSensitivePaths(homeDir, opts)) {
        flattenInto(out, item.path, item.depth || 0, item.label, Boolean(item.volatile));
    }
    return out;
}

/**
 * Describes every difference between two flat snapshots as human-readable strings.
 */
function diffSensitiveSnapshots(before, after) {
    const diffs = [];
    const push = (entry, key, message) => {
        diffs.push({
            key,
            label: entry.label,
            volatile: Boolean(entry.volatile),
            message
        });
    };
    const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
    for (const key of [...keys].sort()) {
        const b = before ? before[key] : undefined;
        const a = after ? after[key] : undefined;
        if (!b) {
            push(a, key, `${a.label} (${key}): created (${a.kind})`);
            continue;
        }
        if (!a) {
            push(b, key, `${b.label} (${key}): snapshot entry vanished`);
            continue;
        }
        if (b.exists !== a.exists) {
            push(b, key, `${b.label} (${key}): exists ${b.exists} -> ${a.exists}`);
            continue;
        }
        if (!b.exists) continue;
        if (b.kind !== a.kind) {
            push(b, key, `${b.label} (${key}): kind ${b.kind} -> ${a.kind}`);
            continue;
        }
        if (b.kind === 'symlink') {
            if (b.link !== a.link) {
                push(b, key, `${b.label} (${key}): symlink ${b.link} -> ${a.link}`);
                continue;
            }
            const parts = [];
            if (b.targetKind !== a.targetKind) parts.push(`target kind ${b.targetKind}->${a.targetKind}`);
            if (b.targetSize !== a.targetSize) parts.push(`target size ${b.targetSize}->${a.targetSize}`);
            if (b.targetMtimeMs !== a.targetMtimeMs) parts.push('target mtime changed');
            if (b.targetMode !== a.targetMode) {
                parts.push(`target mode ${Number(b.targetMode).toString(8)}->${Number(a.targetMode).toString(8)}`);
            }
            if (parts.length) {
                push(b, key, `${b.label} (${key}): symlink target modified (${parts.join(', ')})`);
            }
            continue;
        }
        if (b.kind === 'dir') {
            // Dir mtime changes on add/remove, which the flat entries already cover.
            if (b.mode !== a.mode) {
                push(b, key, `${b.label} (${key}): mode ${b.mode.toString(8)} -> ${a.mode.toString(8)}`);
            }
            continue;
        }
        const parts = [];
        if (b.size !== a.size) parts.push(`size ${b.size}->${a.size}`);
        if (b.mtimeMs !== a.mtimeMs) parts.push('mtime changed');
        if (b.mode !== a.mode) parts.push(`mode ${b.mode.toString(8)}->${a.mode.toString(8)}`);
        if (parts.length) {
            push(b, key, `${b.label} (${key}): modified (${parts.join(', ')})`);
        }
    }
    return diffs;
}

/** Splits diffs into credentials/settings (always fatal) and app-owned caches. */
function partitionDiffs(diffs) {
    return {
        critical: diffs.filter(d => !d.volatile),
        volatile: diffs.filter(d => d.volatile)
    };
}

/**
 * Throws when any guarded path changed. `diffs` may be precomputed.
 */
function assertNoSensitiveChanges(before, after, contextLabel = 'test', precomputedDiffs = null) {
    const diffs = precomputedDiffs || diffSensitiveSnapshots(before, after);
    if (diffs.length > 0) {
        throw new Error(
            `[ISOLATION VIOLATION] ${contextLabel} modified real user credentials/config:\n  - ` +
            diffs.map(d => d.message).join('\n  - ')
        );
    }
}

/**
 * Returns a copy of `baseline` with the given absolute paths refreshed from `after`.
 * Used to absorb legitimate writes from a live Antigravity instance (No-Kill rule).
 */
function rebaseSnapshot(baseline, after, keys) {
    const next = { ...baseline };
    for (const key of keys) {
        if (after[key]) next[key] = after[key];
        else delete next[key];
    }
    return next;
}

/** All AGY_* env knobs that can override SSOT paths and defeat the sandbox. */
function getSandboxOverrideVars() {
    return [
        'AGY_MAGA_DATA_DIR',
        'AGY_BYOK_CONFIG_PATH',
        'AGY_PROXY_CONFIG_PATH',
        'AGY_BYOK_COST_PATH',
        'AGY_BRAIN_DIR',
        'AGY_MODELS_CACHE_PATH',
        'AGY_TRANSIENT_SHIELD_PATH',
        'AGY_TEST_INSTANCE'
    ];
}

/**
 * Builds an isolated environment pointing HOME/USERPROFILE/XDG/APPDATA/TMPDIR into tmpHome
 * and scrubbing every AGY_* override plus USER/LOGNAME (which paths.getRealUserHome()
 * would otherwise use to re-derive the real home from /etc/passwd).
 */
function createHermeticEnv(tmpHome, baseEnv = process.env) {
    const env = { ...baseEnv };
    const xdgConfig = path.join(tmpHome, '.config');
    const xdgData = path.join(tmpHome, '.local', 'share');
    const xdgRuntime = path.join(tmpHome, 'runtime');
    const appData = path.join(tmpHome, 'AppData', 'Roaming');
    const localAppData = path.join(tmpHome, 'AppData', 'Local');
    const tmpDir = path.join(tmpHome, 'tmp');
    const library = path.join(tmpHome, 'Library', 'Application Support');

    const dirs = [
        tmpHome,
        path.join(tmpHome, '.gemini', 'antigravity'),
        path.join(tmpHome, '.gemini', 'config'),
        xdgConfig,
        xdgData,
        xdgRuntime,
        appData,
        localAppData,
        tmpDir,
        library
    ];
    for (const dir of dirs) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    env.HOME = tmpHome;
    env.USERPROFILE = tmpHome;
    // Signals paths.getAllUserHomes() to stop enumerating real homes (/home/*, C:\Users\*).
    env.AGY_HERMETIC_HOME = tmpHome;
    env.XDG_CONFIG_HOME = xdgConfig;
    env.XDG_DATA_HOME = xdgData;
    env.XDG_RUNTIME_DIR = xdgRuntime;
    env.APPDATA = appData;
    env.LOCALAPPDATA = localAppData;
    env.TMPDIR = tmpDir;
    env.TEMP = tmpDir;
    env.TMP = tmpDir;
    // Make paths.getRealUserHome() (/etc/passwd lookup by $USER) resolve to nothing.
    env.USER = 'agy-test-sandbox';
    env.LOGNAME = 'agy-test-sandbox';

    for (const key of getSandboxOverrideVars()) delete env[key];
    return env;
}

module.exports = {
    getSensitivePaths,
    snapshotSensitivePaths,
    diffSensitiveSnapshots,
    partitionDiffs,
    assertNoSensitiveChanges,
    rebaseSnapshot,
    createHermeticEnv,
    getSandboxOverrideVars
};
