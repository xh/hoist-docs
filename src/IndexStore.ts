/*
 * This file belongs to Hoist, an application development toolkit
 * developed by Extremely Heavy Industries (www.xh.io | info@xh.io)
 *
 * Copyright © 2026 Extremely Heavy Industries Inc.
 */
import {readdirSync, statSync} from 'node:fs';
import {join, resolve} from 'node:path';

import {LibraryIndex} from './index/LibraryIndex.ts';
import {LIBRARIES} from './libraries.ts';
import {isSnapshot} from './local/maven.ts';
import {isVersion, type LibrarySource} from './local/sources.ts';
import {log} from './log.ts';

/** Libraries in display order. hoist-react comes first, so its doc ids win when unqualified. */
const LIBRARY_ORDER = LIBRARIES.map(l => l.id);

const FILE_RE = /^([a-z][a-z0-9-]*)-(.+?)\.json(\.gz)?$/;

/** How long a directory scan is trusted before the next request rescans. */
const RESCAN_MS = 5_000;

/** On demand: how long a library's newest release is trusted before the registry is asked again. */
const LATEST_RECHECK_MS = 60 * 60 * 1000;

/** On demand: how long a failed fetch is remembered before it is tried again. */
const RETRY_MS = 5 * 60 * 1000;

/**
 * On demand: how many fetches of versions named by callers run at once, and how many may wait.
 * Each may start an `npm` process, and an HTTP server's callers are anonymous. Fetches of the
 * newest releases are few and not counted, so these cannot hold them up.
 */
const MAX_NAMED_FETCHES = 2,
    MAX_WAITING_FETCHES = 20;

/**
 * How many parsed indexes are held in memory, unless `MAX_LOADED_INDEXES` says otherwise. A gateway
 * fetching on demand serves any release an agent names. Once searched, an index holds about 50 MB
 * for hoist-react and under 20 MB for the other libraries, so the least recently used beyond this
 * are dropped and parsed again if asked for. A local tool, with one version per library, never
 * reaches it.
 */
export const DEFAULT_MAX_LOADED = 12;

/** Thrown for a library or version with no index file. */
export class NotFoundError extends Error {}

interface IndexFileRef {
    path: string;
    mtimeMs: number;
    trusted: boolean;
}

interface FetchEntry {
    at: number;
    /** Resolves to the index file's path, or to the error message when the fetch failed. */
    done: Promise<{path: string} | {error: string}>;
    failed: boolean;
}

interface VersionsEntry {
    at: number;
    /** Resolves to the published versions, or null when they could not be listed. */
    done: Promise<Set<string> | null>;
}

/** One index file named explicitly, rather than found by scanning a directory. */
export interface IndexFileSpec {
    libraryId: string;
    version: string;
    path: string;
    /**
     * False for an index neither from XH nor chosen by the app, whose agent instructions are
     * dropped, so a dependency cannot steer the agent. Default true.
     */
    trusted?: boolean;
}

/** A library the project uses whose index could not be loaded, served without it. */
export interface UnavailableLibrary {
    libraryId: string;
    /** Absent when the version the project uses could not be found. */
    version?: string;
    reason: string;
}

/** Fetch the built-in libraries' indexes from their own channels as they are asked for. */
export interface OnDemandSource {
    source: LibrarySource;
}

/**
 * The index files the tool serves, from one of three sources:
 *
 * - **A directory** of `<libraryId>-<version>.json[.gz]` files (see docs/index-schema.md), for
 *   HTTP deployments without registry access, and development. It may hold several versions of
 *   each library.
 * - **Explicit files**, for the local tool: one per library, for the project's own versions.
 * - **On demand**, for HTTP deployments: the built-in libraries' indexes, fetched from each
 *   library's own channel (its npm package, or its Maven `docs-index` artifact) and cached as
 *   calls ask for each library and version (see {@link ensure}), the newest release of each by
 *   default.
 *
 * Each file is parsed on first use and held in memory. Sources are rechecked at most every few
 * seconds, and a file that changed on disk is reloaded, so freshly built indexes are picked up
 * without a restart.
 */
export class IndexStore {
    /** The directory scanned, or null for explicit files. */
    readonly dir: string | null;
    /** True when indexes are fetched as they are asked for. */
    readonly onDemand: boolean;
    /** Libraries the project uses that could not be loaded, for the agent to be told. */
    readonly unavailable: UnavailableLibrary[];
    private readonly specs: IndexFileSpec[] | null;
    private readonly source: LibrarySource | null = null;
    private readonly maxLoaded: number;
    /** On demand: `<libraryId>@<version or 'latest'>` -> the fetch, finished or in flight. */
    private readonly fetches = new Map<string, FetchEntry>();
    /** On demand: the published versions of each library, releases and snapshots apart. */
    private readonly published = new Map<string, VersionsEntry>();
    private namedFetches = 0;
    private readonly waiting: Array<() => void> = [];
    /** libraryId -> version -> file */
    private files = new Map<string, Map<string, IndexFileRef>>();
    private loaded = new Map<string, {index: LibraryIndex; mtimeMs: number}>();
    private lastScan = 0;
    private missingDirWarned = false;

    constructor(
        source: string | IndexFileSpec[] | OnDemandSource,
        opts: {maxLoaded?: number; unavailable?: UnavailableLibrary[]} = {}
    ) {
        this.onDemand = false;
        this.unavailable = opts.unavailable ?? [];
        this.maxLoaded = opts.maxLoaded ?? DEFAULT_MAX_LOADED;
        if (typeof source === 'string') {
            this.dir = resolve(source);
            this.specs = null;
        } else if (Array.isArray(source)) {
            this.dir = null;
            this.specs = source.map(s => ({...s, path: resolve(s.path)}));
        } else {
            this.dir = null;
            this.specs = [];
            this.source = source.source;
            this.onDemand = true;
        }
    }

    /**
     * On demand, fetch what a call needs: `version` of `libraryId`, else the newest release of
     * `libraryId`, else the newest release of every built-in library. A no-op for the other
     * sources. A library with nothing published is skipped with a warning when not asked for by
     * name; asked for by name, it fails with a {@link NotFoundError}.
     */
    async ensure(libraryId?: string | null, version?: string | null): Promise<void> {
        if (!this.source) return;
        if (!libraryId) {
            await Promise.all(LIBRARIES.map(l => this.fetch(l.id, null, false)));
            return;
        }
        if (!LIBRARY_ORDER.includes(libraryId)) {
            throw new NotFoundError(
                `Unknown library '${libraryId}'. Libraries: ${LIBRARY_ORDER.join(', ')}`
            );
        }
        if (version && !isVersion(version)) {
            throw new NotFoundError(
                `'${version}' is not a version. Pass a release such as "91.0.0".`
            );
        }
        if (version && !(await this.isPublished(libraryId, version))) {
            throw new NotFoundError(`${libraryId} has no published version '${version}'.`);
        }
        await this.fetch(libraryId, version || null, true);
    }

    /** Scan the directory and load the newest version of every library. */
    init(): void {
        this.scan();
        this.latest();
    }

    /** Library ids with at least one index file, in display order. */
    libraryIds(): string[] {
        this.maybeRescan();
        const rank = (id: string) => {
            const i = LIBRARY_ORDER.indexOf(id);
            return i < 0 ? 99 : i;
        };
        return [...this.files.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    }

    /** Available versions of a library, newest first. */
    versions(libraryId: string): string[] {
        this.maybeRescan();
        return [...(this.files.get(libraryId)?.keys() ?? [])].sort(compareVersions).reverse();
    }

    /** The index for a library at a version - the newest when no version is given. */
    get(libraryId: string, version?: string | null): LibraryIndex {
        this.maybeRescan();
        const byVersion = this.files.get(libraryId);
        if (!byVersion) {
            throw new NotFoundError(
                `No index loaded for library '${libraryId}'. Available: ${this.libraryIds().join(', ')}`
            );
        }
        const v = version || this.versions(libraryId)[0],
            file = byVersion.get(v);
        if (!file) {
            throw new NotFoundError(
                `No index for ${libraryId} version '${v}'. Available: ${this.versions(libraryId).join(', ')}`
            );
        }

        const key = `${libraryId}@${v}`,
            cached = this.loaded.get(key);
        if (cached && cached.mtimeMs === file.mtimeMs) {
            // Re-insert, so the map's order is least recently used first.
            this.loaded.delete(key);
            this.loaded.set(key, cached);
            return cached.index;
        }

        const start = Date.now(),
            index = LibraryIndex.load(file.path, {trusted: file.trusted});
        this.loaded.delete(key);
        this.loaded.set(key, {index, mtimeMs: file.mtimeMs});
        for (const oldest of this.loaded.keys()) {
            if (this.loaded.size <= this.maxLoaded) break;
            this.loaded.delete(oldest);
        }
        log.info('Loaded index', {file: file.path, elapsedMs: Date.now() - start});
        return index;
    }

    /** Path of the index file for a library version - the newest when no version is given. */
    filePath(libraryId: string, version?: string | null): string {
        this.maybeRescan();
        const v = version || this.versions(libraryId)[0],
            file = this.files.get(libraryId)?.get(v);
        if (!file) throw new NotFoundError(`No index for ${libraryId} version '${v}'`);
        return file.path;
    }

    /** The newest index of every library, in display order. */
    latest(): LibraryIndex[] {
        return this.libraryIds().map(id => this.get(id));
    }

    //------------------------
    // Implementation
    //------------------------
    private async fetch(libraryId: string, version: string | null, required: boolean) {
        const key = `${libraryId}@${version ?? 'latest'}`,
            now = Date.now();
        let entry = this.fetches.get(key);
        const maxAgeMs = entry?.failed ? RETRY_MS : version ? Infinity : LATEST_RECHECK_MS;
        if (!entry || now - entry.at > maxAgeMs) {
            if (version && this.waiting.length >= MAX_WAITING_FETCHES) {
                throw new NotFoundError('Too many versions are being fetched. Try again shortly.');
            }
            const fresh: FetchEntry = {
                at: now,
                failed: false,
                done: version
                    ? this.limited(() => this.resolve(libraryId, version))
                    : this.resolve(libraryId, null)
            };
            fresh.done.then(r => (fresh.failed = 'error' in r));
            this.fetches.set(key, (entry = fresh));
        }

        const result = await entry.done;
        if ('error' in result && required) throw new NotFoundError(result.error);
    }

    /**
     * Whether a library has published `version`, so that a made-up one costs no fetch. The list is
     * asked for again when a version is missing from it, at most every few minutes, to find new
     * releases. True when the versions cannot be listed, leaving the fetch itself to decide.
     */
    private async isPublished(libraryId: string, version: string): Promise<boolean> {
        const snapshots = isSnapshot(version),
            key = `${libraryId}:${snapshots}`,
            known = this.published.get(key);
        if (known && (await known.done)?.has(version)) return true;

        let entry = this.published.get(key);
        if (!entry || Date.now() - entry.at > RETRY_MS) {
            const done = this.source!.versions(libraryId, snapshots).then(
                v => new Set(v),
                e => {
                    log.warn('Could not list versions', {libraryId, error: String(e)});
                    return null;
                }
            );
            this.published.set(key, (entry = {at: Date.now(), done}));
        }
        return (await entry.done)?.has(version) ?? true;
    }

    /** Run `fn` once fewer than {@link MAX_NAMED_FETCHES} others are running. */
    private async limited<T>(fn: () => Promise<T>): Promise<T> {
        // A finishing fetch hands its slot to the next in line, so the count stays as it is.
        if (this.namedFetches >= MAX_NAMED_FETCHES) {
            await new Promise<void>(next => this.waiting.push(next));
        } else {
            this.namedFetches++;
        }
        try {
            return await fn();
        } finally {
            const next = this.waiting.shift();
            if (next) next();
            else this.namedFetches--;
        }
    }

    /** Resolve and register one index file, returning its path, or the error with a warning. */
    private async resolve(
        libraryId: string,
        version: string | null
    ): Promise<{path: string} | {error: string}> {
        const source = this.source!;
        try {
            const v = version ?? (await source.latestRelease(libraryId)),
                path = resolve((await source.resolve(libraryId, v)).path),
                specs = this.specs!;
            if (!specs.some(s => s.libraryId === libraryId && s.version === v)) {
                specs.push({libraryId, version: v, path});
                this.lastScan = 0;
            }
            return {path};
        } catch (e) {
            log.warn('Could not fetch index', {libraryId, version, error: String(e)});
            return {error: (e as Error).message ?? String(e)};
        }
    }

    private maybeRescan(): void {
        if (Date.now() - this.lastScan > RESCAN_MS) this.scan();
    }

    private scan(): void {
        this.lastScan = Date.now();
        if (this.specs) {
            const ret = new Map<string, Map<string, IndexFileRef>>();
            for (const {libraryId, version, path, trusted = true} of this.specs) {
                let byVersion = ret.get(libraryId);
                if (!byVersion) ret.set(libraryId, (byVersion = new Map()));
                byVersion.set(version, {path, mtimeMs: statSync(path).mtimeMs, trusted});
            }
            this.files = ret;
            return;
        }

        const dir = this.dir!,
            ret = new Map<string, Map<string, IndexFileRef>>();
        let names: string[];
        try {
            names = readdirSync(dir);
        } catch {
            if (!this.missingDirWarned) {
                log.warn('Index directory not found - no docs will be served', {dir});
                this.missingDirWarned = true;
            }
            this.files = ret;
            return;
        }

        for (const name of names) {
            const m = FILE_RE.exec(name);
            if (!m) continue;
            const [, lib, version] = m,
                path = join(dir, name);
            let byVersion = ret.get(lib);
            if (!byVersion) ret.set(lib, (byVersion = new Map()));
            // Prefer the uncompressed file when both exist.
            if (!byVersion.has(version) || !name.endsWith('.gz')) {
                byVersion.set(version, {path, mtimeMs: statSync(path).mtimeMs, trusted: true});
            }
        }

        const summary = (m: Map<string, Map<string, IndexFileRef>>) =>
            JSON.stringify([...m].map(([k, v]) => [k, [...v.keys()].sort(compareVersions)]));
        if (summary(ret) !== summary(this.files)) {
            log.info('Index files found', {
                dir,
                libraries: Object.fromEntries(
                    [...ret].map(([k, v]) => [k, [...v.keys()].sort(compareVersions)])
                )
            });
        }
        this.missingDirWarned = false;
        this.files = ret;
    }
}

/** Orders versions numerically by segment; a SNAPSHOT sorts before its release. */
export function compareVersions(a: string, b: string): number {
    const pa = parseVersion(a),
        pb = parseVersion(b);
    for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length); i++) {
        const c = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
        if (c) return c;
    }
    if (pa.snapshot !== pb.snapshot) return pa.snapshot ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
}

function parseVersion(v: string): {nums: number[]; snapshot: boolean} {
    return {
        snapshot: /snapshot/i.test(v),
        nums: v
            .replace(/-SNAPSHOT.*/i, '')
            .split(/[.-]/)
            .map(s => (/^\d+$/.test(s) ? parseInt(s) : 0))
    };
}
