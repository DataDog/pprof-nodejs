/**
 * Copyright 2016 Google Inc. All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// Originally copied from cloud-debug-nodejs's sourcemapper.ts from
// https://github.com/googleapis/cloud-debug-nodejs/blob/7bdc2f1f62a3b45b7b53ea79f9444c8ed50e138b/src/agent/io/sourcemapper.ts
// Modified to map from generated code to source code, rather than from source
// code to generated code.

import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {Worker} from 'node:worker_threads';

import * as fs from 'fs';
import * as path from 'path';
import * as sourceMap from 'source-map';
import {logger} from '../logger';

export interface MapInfoCompiled {
  mapFileDir: string;
  mapConsumer: sourceMap.RawSourceMap;
}

export interface GeneratedLocation {
  file: string;
  name?: string;
  line: number;
  column: number;
}

export interface SourceLocation {
  file?: string;
  name?: string;
  line?: number;
  column?: number;
  /** True when the file declares a sourceMappingURL but the map could not be found. */
  missingMapFile?: boolean;
}

/**
 * Synchronously maps a generated location to its original location. This is
 * what profile normalization needs from a source mapper; {@link SourceMapper}
 * implements it, and so does the table of locations that a
 * `ProfileSourceMapper` resolves ahead of a visit.
 */
export interface LocationMapper {
  mappingInfo(location: GeneratedLocation): SourceLocation;
}

/** A generated location in a profile, with the ID of its script. */
export interface ProfilePosition extends GeneratedLocation {
  scriptId?: number;
}

/**
 * A source mapper that resolves locations asynchronously, ahead of a visit.
 * A capture given one finds the generated locations of its sampled frames,
 * resolves them, then normalizes the profile with the returned mapper.
 */
export interface DeferredSourceMapper {
  resolveLocations(
    positions: readonly ProfilePosition[],
  ): Promise<LocationMapper>;
}

export function isDeferredSourceMapper(
  mapper: LocationMapper | DeferredSourceMapper,
): mapper is DeferredSourceMapper {
  return 'resolveLocations' in mapper;
}

interface DeclaredMap {
  mapDir: string;
  content: string;
}

interface MissingMap {
  missingMapFile: true;
  definitive: boolean;
}

type DeclaredMapResult = DeclaredMap | MissingMap | undefined;
type RawMap = sourceMap.RawSourceMap | sourceMap.RawIndexMap;

export interface MapLookupRequest {
  file: string;
  positions: GeneratedLocation[];
  debug: boolean;
}

export type MapLookupResult =
  | {locations: SourceLocation[]; cacheable: boolean}
  | {missingMapFile: boolean; cacheable: boolean};

export interface MapWorkerReply {
  result: MapLookupResult;
  diagnostics?: string[];
}

interface MapWorkerJob {
  request: MapLookupRequest;
  resolve(reply: MapWorkerReply): void;
  reject(error: unknown): void;
}

interface MapWorkerBatch {
  worker: Worker;
  jobs: MapWorkerJob[];
  closing?: Promise<number>;
}

const readFile = fs.promises.readFile;
const loaderRealpath = promisify(fs.realpath);

const CONCURRENCY = 10;

function createLimiter(concurrency: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return function limit<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        active++;
        fn()
          .then(resolve, reject)
          .finally(() => {
            active--;
            if (queue.length > 0) queue.shift()!();
          });
      };
      if (active < concurrency) run();
      else queue.push(run);
    });
  };
}
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const MAP_EXT = '.map';
const SCRIPT_PATTERN = /\.[cm]?js$/;
const SIDECAR_PATTERN = /\.[cm]?js\.map$/;
const MAX_CACHE_ENTRIES = 8_192;
const MAX_CACHED_TEXT = 1 << 20;
const MAX_MAIN_THREAD_BYTES = 512 * 1024;
const USE_WORKER = Symbol('large source map');

function includeDirectory(root: string, name: string): boolean {
  return root !== '/proc' && name !== '.git' && name !== 'node_modules';
}

function relativeWithinRoot(root: string, file: string): string | undefined {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (file.startsWith(prefix)) return file.slice(prefix.length);
  return file === root ? '' : undefined;
}

async function matchesRootAlias(
  approved: string,
  requested: string,
  root: string,
): Promise<boolean> {
  if ((await fs.promises.realpath(requested)) !== root) return false;
  if (approved === root) return (await loaderRealpath(requested)) === requested;

  // An explicitly approved root may itself be a junction or symlink.
  const [expected, actual] = await Promise.all([
    fs.promises.lstat(approved, {bigint: true}),
    fs.promises.lstat(requested, {bigint: true}),
  ]);
  return (
    actual.ino !== 0n &&
    actual.dev === expected.dev &&
    actual.ino === expected.ino
  );
}

async function resolveMapRoot(
  root: string,
  realpath: (file: string) => Promise<string>,
): Promise<string | undefined> {
  try {
    return await realpath(root);
  } catch (error) {
    logger.debug(() => `Failed to resolve source map root ${root}: ${error}`);
    return undefined;
  }
}

// Per TC39 ECMA-426 §11.1.2.1 JavaScriptExtractSourceMapURL (without parsing):
// https://tc39.es/ecma426/#sec-linking-inline
//
// Split on these line terminators (ECMA-262 LineTerminatorSequence):
const LINE_SPLIT_RE = /\r\n|\n|\r|\u2028|\u2029/;
// Bytes to read from the end of a JS file when scanning for the annotation.
// The annotation must be on the last non-empty line, which is always short
// for external URLs. If no line terminator appears in the tail we fall back
// to a full file read (handles very large inline data: maps).
export const ANNOTATION_TAIL_BYTES = 4 * 1024;
// Quote code points that invalidate the annotation (U+0022, U+0027, U+0060):
const QUOTE_CHARS_RE = /["'`]/;
// MatchSourceMapURL pattern applied to the comment text that follows "//":
const MATCH_SOURCE_MAP_URL_RE = /^[@#]\s*sourceMappingURL=(\S*?)\s*$/;

/**
 * Extracts a sourceMappingURL from JS source per ECMA-426 §11.1.2.1
 * (without-parsing variant).
 *
 * Scans lines from the end, skipping empty/whitespace-only lines.
 * Returns null as soon as the first non-empty line is found that does not
 * carry a valid annotation — the URL must be on the last non-empty line.
 */
export function extractSourceMappingURL(content: string): string | undefined {
  const lines = content.split(LINE_SPLIT_RE);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.trim() === '') continue; // skip empty / whitespace-only lines

    // This is the last non-empty line; it must carry the annotation or we stop.
    const commentStart = line.indexOf('//');
    if (commentStart === -1) return undefined;

    const comment = line.slice(commentStart + 2);
    if (QUOTE_CHARS_RE.test(comment)) return undefined;

    const match = MATCH_SOURCE_MAP_URL_RE.exec(comment);
    return match ? match[1] || undefined : undefined;
  }
  return undefined;
}

/**
 * Reads the sourceMappingURL from a JS file efficiently by only reading a
 * small tail of the file.
 *
 * The annotation must be on the last non-empty line (ECMA-426), so as long as
 * the tail contains at least one line terminator the last line is fully
 * captured. If no line terminator appears in the tail the entire tail is part
 * of one very long inline data: line; we fall back to a full file read in
 * that case.
 */
export function readSourceMappingURL(
  filePath: string,
): Promise<string | undefined>;
export function readSourceMappingURL(
  filePath: string,
  maxBytes: number | undefined,
): Promise<string | typeof USE_WORKER | undefined>;
export async function readSourceMappingURL(
  filePath: string,
  maxBytes?: number,
): Promise<string | typeof USE_WORKER | undefined> {
  const fd = await fs.promises.open(filePath, 'r');
  try {
    const {size} = await fd.stat();
    if (size === 0) return undefined;

    const tailSize = Math.min(ANNOTATION_TAIL_BYTES, size);
    const buf = Buffer.allocUnsafe(tailSize);
    const {bytesRead} = await fd.read(buf, 0, tailSize, size - tailSize);
    const tail = buf.toString('utf8', 0, bytesRead);

    // The last non-empty line is fully captured in the tail if and only if a
    // line terminator that precedes it also falls within the tail — i.e. the
    // last non-empty segment is not the very first element of the split result.
    //
    // Counter-example: a large inline map followed by trailing empty lines.
    // The tail might be "<end of base64>\n\n", which contains line terminators
    // but whose last non-empty content ("<end of base64>") is the first
    // segment — it extends before the window. Checking LINE_TERM_RE alone
    // would incorrectly accept this tail.
    const lines = tail.split(LINE_SPLIT_RE);
    let lastNonEmptyIdx = lines.length - 1;
    while (lastNonEmptyIdx > 0 && lines[lastNonEmptyIdx].trim() === '') {
      lastNonEmptyIdx--;
    }
    if (tailSize === size || lastNonEmptyIdx > 0) {
      return extractSourceMappingURL(tail);
    }

    if (maxBytes !== undefined && size > maxBytes) return USE_WORKER;
    const fullContent = await fd.readFile('utf8');
    return extractSourceMappingURL(fullContent);
  } finally {
    await fd.close();
  }
}

function error(msg: string) {
  logger.debug(`Error: ${msg}`);
  return new Error(msg);
}

export function isGeneratedLocation<T extends SourceLocation>(
  location: T,
): location is T & GeneratedLocation {
  return (
    location.column !== undefined &&
    location.line !== undefined &&
    location.line > 0
  );
}

function readDeclaredMap(
  jsPath: string,
  url: string,
): Promise<DeclaredMapResult>;
function readDeclaredMap(
  jsPath: string,
  url: string,
  maxBytes: number | undefined,
): Promise<DeclaredMapResult | typeof USE_WORKER>;
async function readDeclaredMap(
  jsPath: string,
  url: string,
  maxBytes?: number,
): Promise<DeclaredMapResult | typeof USE_WORKER> {
  const dir = path.dirname(jsPath);
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    if (comma === -1) return undefined;

    const data = url.slice(comma + 1);
    const content = url.slice(0, comma).endsWith(';base64')
      ? Buffer.from(data, 'base64').toString()
      : decodeURIComponent(data);
    return {mapDir: dir, content};
  }

  const literalPath = path.resolve(dir, url);
  const decodedPath = decodedMapPath(jsPath, url);
  if (decodedPath !== undefined && decodedPath !== literalPath) {
    const map = await readExternalMap(decodedPath, maxBytes);
    if (map === USE_WORKER || !('missingMapFile' in map) || !map.definitive) {
      return map;
    }
  }
  return readExternalMap(literalPath, maxBytes);
}

function decodedMapPath(jsPath: string, url: string): string | undefined {
  if (!url.includes('%') && !url.startsWith('file:')) return undefined;
  try {
    const drivePath = path.isAbsolute(url) && /^[a-z]:/i.test(url);
    const resolved = new URL(
      drivePath ? `file:///${url}` : url,
      pathToFileURL(jsPath),
    );
    return resolved.protocol === 'file:' ? fileURLToPath(resolved) : undefined;
  } catch {
    // A literal filename may contain a percent sign.
    return undefined;
  }
}

async function readExternalMap(
  mapPath: string,
  maxBytes: number | undefined,
): Promise<DeclaredMap | MissingMap | typeof USE_WORKER> {
  try {
    const content = await readMapFile(mapPath, maxBytes);
    if (content === USE_WORKER) return USE_WORKER;
    if (content === undefined) {
      return {missingMapFile: true, definitive: true};
    }
    return {mapDir: path.dirname(mapPath), content};
  } catch (error) {
    return {missingMapFile: true, definitive: isMissingFileError(error)};
  }
}

async function readMapFile(
  file: string,
  maxBytes: number | undefined,
  sidecar = false,
): Promise<string | typeof USE_WORKER | undefined> {
  if (
    sidecar &&
    NO_FOLLOW === 0 &&
    (await fs.promises.lstat(file)).isSymbolicLink()
  ) {
    return undefined;
  }
  const handle = await fs.promises.open(
    file,
    READ_FLAGS | (sidecar ? NO_FOLLOW : 0),
  );
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return undefined;
    if (maxBytes !== undefined && stats.size > maxBytes) return USE_WORKER;
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

function parseSidecar(contents: string): sourceMap.RawSourceMap | string {
  try {
    return (JSON.parse(contents) as sourceMap.RawSourceMap | null) ?? contents;
  } catch {
    // The consumer also accepts maps with an XSSI prefix.
    return contents;
  }
}

function generatedPaths(
  mapPath: string,
  map: sourceMap.RawSourceMap | string,
): string[] {
  const dir = path.dirname(mapPath);
  const adjacent = path.resolve(dir, path.basename(mapPath, MAP_EXT));
  const declared =
    typeof map !== 'string' && typeof map.file === 'string' && map.file
      ? path.resolve(dir, map.file)
      : adjacent;
  // Some webpack maps name a generated path that does not exist.
  return declared === adjacent ? [adjacent] : [declared, adjacent];
}

/**
 * @param {!Map} infoMap The map that maps input source files to
 *  SourceMapConsumer objects that are used to calculate mapping information
 * @param {string} mapPath The path to the source map file to process.  The
 *  path should be relative to the process's current working directory
 * @private
 */
async function processSourceMap(
  infoMap: Map<string, MapInfoCompiled>,
  mapPath: string,
  debug: boolean,
): Promise<void> {
  // this handles the case when the path is undefined, null, or
  // the empty string
  if (!mapPath || !mapPath.endsWith(MAP_EXT)) {
    throw error(`The path "${mapPath}" does not specify a source map file`);
  }
  mapPath = path.normalize(mapPath);

  let contents;
  try {
    contents = await readFile(mapPath, 'utf8');
  } catch (e) {
    throw error('Could not read source map file ' + mapPath + ': ' + e);
  }

  const dir = path.dirname(mapPath);
  const map = parseSidecar(contents);

  // Find the first candidate that exists and hasn't been loaded already.
  let targetPath: string | undefined;
  for (const candidate of generatedPaths(mapPath, map)) {
    if (infoMap.has(candidate)) {
      // Already loaded via sourceMappingURL annotation; skip this map file.
      if (debug) {
        logger.debug(
          `Skipping ${mapPath}: ${candidate} already loaded via sourceMappingURL`,
        );
      }
      return;
    }
    try {
      await fs.promises.access(candidate, fs.constants.F_OK);
      targetPath = candidate;
      break;
    } catch {
      if (debug) {
        logger.debug(`Generated path ${candidate} does not exist`);
      }
    }
  }

  if (!targetPath) {
    if (debug) {
      logger.debug(`Unable to find generated file for ${mapPath}`);
    }
    return;
  }

  let consumer: sourceMap.SourceMapConsumer;
  try {
    consumer = await new sourceMap.SourceMapConsumer(map);
  } catch (e) {
    throw error(
      'An error occurred while reading the ' +
        'sourceMap file ' +
        mapPath +
        ': ' +
        e,
    );
  }

  infoMap.set(targetPath, {
    mapFileDir: dir,
    mapConsumer: consumer as unknown as sourceMap.RawSourceMap,
  });
  if (debug) {
    logger.debug(`Loaded source map for ${targetPath} => ${mapPath}`);
  }
}

export class SourceMapper {
  infoMap: Map<string, MapInfoCompiled>;
  /** JS files that declared a sourceMappingURL but no map was ultimately found. */
  private declaredMissingMap = new Set<string>();
  readonly #casePaths = new Map<string, string | string[]>();
  readonly #caseAliases = new Map<string, string | false>();
  debug: boolean;

  static async create(
    searchDirs: string[],
    debug = false,
  ): Promise<SourceMapper> {
    const mapper = new SourceMapper(debug);
    for (const dir of searchDirs) {
      await mapper.loadDirectory(dir);
    }
    return mapper;
  }

  constructor(debug = false) {
    this.infoMap = new Map();
    this.debug = debug;
  }

  /**
   * Scans `searchDir` recursively for JS files and source map files, loading
   * source maps for all JS files found.
   *
   * Priority for each JS file:
   *  1. A map pointed to by a `sourceMappingURL` annotation in the JS file
   *     (inline `data:` URL or external file path, only if the file exists).
   *  2. A `.map` file found in the directory scan that claims to belong to
   *     that JS file (via its `file` property or naming convention).
   *
   * Safe to call multiple times; already-loaded files are skipped.
   */
  async loadDirectory(searchDir: string): Promise<void> {
    // Resolve to absolute so all paths in infoMap are consistent regardless of
    // whether the caller passed a relative or absolute directory.
    searchDir = path.resolve(searchDir);

    if (this.debug) {
      logger.debug(`Loading source maps from directory: ${searchDir}`);
    }

    const jsFiles: string[] = [];
    const mapFiles: string[] = [];

    for await (const entry of walk(
      searchDir,
      filename =>
        SCRIPT_PATTERN.test(filename) || SIDECAR_PATTERN.test(filename),
      includeDirectory,
    )) {
      if (entry.endsWith(MAP_EXT)) {
        mapFiles.push(entry);
      } else {
        jsFiles.push(entry);
      }
    }

    if (this.debug) {
      logger.debug(
        `Found ${jsFiles.length} JS files and ${mapFiles.length} map files in ${searchDir}`,
      );
    }

    const limit = createLimiter(CONCURRENCY);

    // JS files that declared a sourceMappingURL but Phase 1 couldn't load the map.
    const annotatedNotLoaded = new Set<string>();

    // Phase 1: Check sourceMappingURL annotations in JS files (higher priority).
    await Promise.all(
      jsFiles.map(jsPath =>
        limit(async () => {
          if (this.infoMap.has(jsPath)) return;

          let url;
          try {
            url = await readSourceMappingURL(jsPath);
          } catch {
            return;
          }
          if (url === undefined) return;

          const map = await readDeclaredMap(jsPath, url);
          if (map === undefined) return;
          if ('missingMapFile' in map) {
            annotatedNotLoaded.add(jsPath);
          } else {
            await this.loadMapContent(jsPath, map.content, map.mapDir);
          }
        }),
      ),
    );

    // Phase 2: Process .map files for any JS files not yet resolved.
    await Promise.all(
      mapFiles.map(mapPath =>
        limit(() => processSourceMap(this.infoMap, mapPath, this.debug)),
      ),
    );

    // Any file whose annotation pointed to a missing map and that still has no
    // entry after Phase 2 is tracked as "declared but missing".
    for (const jsPath of annotatedNotLoaded) {
      if (!this.infoMap.has(jsPath)) {
        this.declaredMissingMap.add(jsPath);
      }
    }

    this.#casePaths.clear();
    this.#caseAliases.clear();
    for (const files of [this.infoMap.keys(), this.declaredMissingMap]) {
      for (const file of files) {
        const key = file.toLowerCase();
        const paths = this.#casePaths.get(key);
        if (paths === undefined) {
          this.#casePaths.set(key, file);
        } else if (typeof paths === 'string') {
          if (paths !== file) this.#casePaths.set(key, [paths, file]);
        } else if (!paths.includes(file)) {
          paths.push(file);
        }
      }
    }
  }

  private async loadMapContent(
    jsPath: string,
    mapContent: string,
    mapDir: string,
  ): Promise<void> {
    try {
      const parsedMap = JSON.parse(mapContent) as sourceMap.RawSourceMap;
      const consumer = await new sourceMap.SourceMapConsumer(parsedMap);
      this.infoMap.set(jsPath, {
        mapFileDir: mapDir,
        mapConsumer: consumer as unknown as sourceMap.RawSourceMap,
      });
      if (this.debug) {
        logger.debug(`Loaded source map for ${jsPath} via sourceMappingURL`);
      }
    } catch (e) {
      logger.debug(`Failed to parse source map for ${jsPath}: ${e}`);
    }
  }

  /**
   * Used to determine if the source file specified by the given path has
   * a .map file and an output file associated with it.
   *
   * If there is no such mapping, it could be because the input file is not
   * the input to a transpilation process or it is the input to a transpilation
   * process but its corresponding .map file was not given to the constructor
   * of this mapper.
   *
   * @param {string} inputPath The path to an input file that could
   *  possibly be the input to a transpilation process.  The path should be
   *  relative to the process's current working directory.
   */
  hasMappingInfo(inputPath: string): boolean {
    const file = path.normalize(inputPath);
    if (this.infoMap.has(file)) return true;
    const alias = this.#caseAlias(file);
    return alias !== undefined && this.infoMap.has(alias);
  }

  #caseAlias(file: string): string | undefined {
    const cached = this.#caseAliases.get(file);
    if (cached !== undefined) return cached || undefined;

    const paths = this.#casePaths.get(file.toLowerCase());
    if (paths === undefined || paths === file) return undefined;
    const candidates = typeof paths === 'string' ? [paths] : paths;

    let alias: string | undefined;
    try {
      // Case folding is only an index. The filesystem decides whether these
      // spellings refer to the same file, including on case-sensitive volumes.
      const realFile = fs.realpathSync.native(file);
      alias = candidates.includes(realFile) ? realFile : undefined;
      if (alias === undefined || !this.infoMap.has(alias)) {
        const matches = (candidate: string) =>
          candidate === realFile ||
          fs.realpathSync.native(candidate) === realFile;
        let canonical: string | undefined;
        if (typeof paths !== 'string') {
          // Native realpath can expand a junction or a DOS short directory name.
          const filename = path.basename(realFile);
          canonical = paths.find(
            candidate =>
              path.basename(candidate) === filename &&
              this.infoMap.has(candidate) &&
              matches(candidate),
          );
        }
        alias = canonical ?? candidates.find(matches);
      }
    } catch (error) {
      if (!isNonFatalError(error)) {
        logger.debug(
          () => `Failed to match source map filename ${file}: ${error}`,
        );
      }
      if (!isMissingFileError(error)) return alias;
    }

    if (this.#caseAliases.size >= MAX_CACHE_ENTRIES) {
      this.#caseAliases.delete(this.#caseAliases.keys().next().value!);
    }
    this.#caseAliases.set(file, alias ?? false);
    return alias;
  }

  /**
   * @param {string} inputPath The path to an input file that could possibly
   *  be the input to a transpilation process.  The path should be relative to
   *  the process's current working directory
   * @param {number} The line number in the input file where the line number is
   *   zero-based.
   * @param {number} (Optional) The column number in the line of the file
   *   specified where the column number is zero-based.
   * @return {Object} The object returned has a "file" attribute for the
   *   path of the output file associated with the given input file (where the
   *   path is relative to the process's current working directory),
   *   a "line" attribute of the line number in the output file associated with
   *   the given line number for the input file, and an optional "column" number
   *   of the column number of the output file associated with the given file
   *   and line information.
   *
   *   If the given input file does not have mapping information associated
   *   with it then the input location is returned.
   */
  mappingInfo(location: GeneratedLocation): SourceLocation {
    let inputPath = path.normalize(location.file);
    let entry = this.infoMap.get(inputPath);
    if (entry === undefined) {
      const alias = this.#caseAlias(inputPath);
      if (alias !== undefined) {
        inputPath = alias;
        entry = this.infoMap.get(alias);
      }
    }
    if (entry === undefined) {
      if (this.debug) {
        logger.debug(
          `Source map lookup failed: no map found for ${location.file} (normalized: ${inputPath})`,
        );
      }
      if (this.declaredMissingMap.has(inputPath)) {
        return {...location, missingMapFile: true};
      }
      return location;
    }

    return mapLocation(
      entry.mapConsumer as unknown as sourceMap.SourceMapConsumer,
      entry.mapFileDir,
      location,
      this.debug,
    );
  }
}

function mapLocation(
  consumer: sourceMap.SourceMapConsumer,
  mapDir: string,
  location: GeneratedLocation,
  debug: boolean,
): SourceLocation {
  const column = location.column > 0 ? location.column - 1 : 0;

  // When column is 0, we don't have real column info (e.g., from V8's LineTick
  // which only provides line numbers). Use LEAST_UPPER_BOUND to find the first
  // mapping on this line instead of failing because there's nothing at column 0.
  const bias =
    column === 0
      ? sourceMap.SourceMapConsumer.LEAST_UPPER_BOUND
      : sourceMap.SourceMapConsumer.GREATEST_LOWER_BOUND;

  const pos = consumer.originalPositionFor({
    line: location.line,
    column,
    bias,
  });
  if (pos.source === null) {
    if (debug) {
      logger.debug(
        `Source map lookup failed for ${location.name}(${location.file}:${location.line}:${location.column})`,
      );
    }
    return location;
  }

  const loc = {
    file: path.resolve(mapDir, pos.source),
    line: pos.line || undefined,
    name: pos.name || location.name,
    column: pos.column === null ? undefined : pos.column + 1, // convert column back to 1-based
  };

  if (debug) {
    logger.debug(
      `Source map lookup succeeded for ${location.name}(${location.file}:${location.line}:${location.column}) => ${loc.name}(${loc.file}:${loc.line}:${loc.column})`,
    );
  }
  return loc;
}

async function forEachConcurrent<T>(
  entries: Iterator<T>,
  process: (entry: T) => Promise<void>,
): Promise<void> {
  async function worker() {
    for (let entry = entries.next(); !entry.done; entry = entries.next()) {
      await process(entry.value);
    }
  }
  const results = await Promise.allSettled(
    Array.from({length: CONCURRENCY}, worker),
  );
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}

const NO_MAP: SourceLocation = {};
const MISSING_MAP: SourceLocation = {missingMapFile: true};
let activeResolutions = 0;
let mapWorkerBatch: MapWorkerBatch | undefined;

interface RootLookups {
  real?: Promise<string | undefined>;
  loader?: Promise<string | undefined>;
}

/** Resolves positions for a single run without keeping decoded maps. */
export class OnDemandSourceMapper {
  readonly #root: string;
  readonly #debug: boolean;
  // File misses use absolute paths, disjoint from the length-prefixed position keys.
  readonly #cache = new Map<string, {location: SourceLocation; size: number}>();
  readonly #pending = new Map<string, Promise<void>>();
  #cachedText = 0;
  #rootLookups: RootLookups = {};

  constructor(searchDir: string, debug: boolean) {
    this.#root = path.resolve(searchDir);
    this.#debug = debug;
  }

  async resolve(
    frames: readonly ProfilePosition[],
  ): Promise<Array<SourceLocation | undefined>> {
    const byFile = new Map<string, number[]>();
    const resolved = new Array<SourceLocation | undefined>(frames.length);
    const keys: string[] = [];
    for (let index = 0; index < frames.length; index++) {
      const frame = frames[index];
      if (!isGeneratedLocation(frame) || !path.isAbsolute(frame.file)) continue;
      const key = `${frame.file.length}:${frame.file}:${frame.scriptId}:${frame.line}:${frame.column}:${frame.name?.length}:${frame.name}`;
      keys[index] = key;
      const cached = this.#cache.get(key);
      if (cached !== undefined) {
        resolved[index] = cached.location;
      } else {
        const file = path.normalize(frame.file);
        if (!byFile.has(file)) byFile.set(file, []);
      }
    }
    if (byFile.size === 0) return resolved;

    // A map can fail on a single requested position. When a file has a
    // cache miss, resolve its whole group so fallback applies to every frame.
    for (let index = 0; index < keys.length; index++) {
      if (keys[index] === undefined) continue;
      const indices = byFile.get(path.normalize(frames[index].file));
      if (indices === undefined) continue;
      resolved[index] = undefined;
      indices.push(index);
    }

    const roots = this.#rootLookups;
    activeResolutions++;
    try {
      await forEachConcurrent(byFile.entries(), ([file, indices]) =>
        this.#resolveGroup(file, frames, indices, keys, resolved, roots),
      );
    } finally {
      // The WASM heap remains allocated until the worker exits.
      if (--activeResolutions === 0 && mapWorkerBatch !== undefined) {
        await closeMapWorker(mapWorkerBatch);
      }
    }
    return resolved;
  }

  async #resolveGroup(
    file: string,
    frames: readonly ProfilePosition[],
    indices: number[],
    keys: string[],
    resolved: Array<SourceLocation | undefined>,
    roots: RootLookups,
  ): Promise<void> {
    for (;;) {
      const absent = this.#cache.get(file);
      if (absent !== undefined) {
        if (absent.location.missingMapFile) {
          markMissingMap(frames, indices, resolved);
        }
        return;
      }

      if (indices.every(index => this.#cache.has(keys[index]))) {
        for (const index of indices) {
          resolved[index] = this.#cache.get(keys[index])!.location;
        }
        return;
      }

      const pending = this.#pending.get(file);
      if (pending === undefined) break;
      await pending;
    }

    const pending = this.#readGroup(
      file,
      frames,
      indices,
      keys,
      resolved,
      roots,
    );
    this.#pending.set(file, pending);
    try {
      await pending;
    } finally {
      this.#pending.delete(file);
    }
  }

  async #readGroup(
    file: string,
    frames: readonly ProfilePosition[],
    indices: number[],
    keys: string[],
    resolved: Array<SourceLocation | undefined>,
    roots: RootLookups,
  ): Promise<void> {
    const script = await this.#scriptPath(file, roots);
    if (script === undefined) return;

    const request = {
      file: script,
      positions: indices.map(index => frames[index] as GeneratedLocation),
      debug: this.#debug,
    };
    let result: MapLookupResult;
    try {
      const local = await lookupMapGroup(request, MAX_MAIN_THREAD_BYTES);
      result = local === USE_WORKER ? await lookupInWorker(request) : local;
    } catch (error) {
      logger.debug(() => `Failed to resolve source map for ${file}: ${error}`);
      return;
    }

    const {cacheable} = result;
    if (!('locations' in result)) {
      if (result.missingMapFile) markMissingMap(frames, indices, resolved);
      if (cacheable)
        this.#remember(file, result.missingMapFile ? MISSING_MAP : NO_MAP);
      return;
    }

    for (let offset = 0; offset < indices.length; offset++) {
      const index = indices[offset];
      const location = result.locations[offset];
      resolved[index] = location;
      if (cacheable) {
        // Visitors can retain the generated frame from a lookup with no segment.
        this.#remember(
          keys[index],
          location === frames[index] ? {...location} : location,
        );
      }
    }
  }

  #remember(key: string, location: SourceLocation): void {
    if (this.#cache.has(key)) return;
    const size =
      key.length + (location.file?.length ?? 0) + (location.name?.length ?? 0);
    if (size > MAX_CACHED_TEXT) return;

    while (
      this.#cache.size >= MAX_CACHE_ENTRIES ||
      this.#cachedText + size > MAX_CACHED_TEXT
    ) {
      const [oldest, entry] = this.#cache.entries().next().value!;
      this.#cache.delete(oldest);
      this.#cachedText -= entry.size;
    }
    this.#cache.set(key, {location, size});
    this.#cachedText += size;
  }

  #forgetFailedRoot(roots: RootLookups, key: keyof RootLookups): void {
    if (this.#rootLookups === roots) {
      // Captures already using this lookup share its result.
      this.#rootLookups = {...roots, [key]: undefined};
    }
  }

  async #scriptPath(
    file: string,
    roots: RootLookups,
  ): Promise<string | undefined> {
    if (
      file.startsWith('/proc/') ||
      (!SCRIPT_PATTERN.test(file) && !SCRIPT_PATTERN.test(file.toLowerCase()))
    ) {
      return undefined;
    }

    try {
      const root = await (roots.real ??= resolveMapRoot(
        this.#root,
        fs.promises.realpath,
      ));
      if (root === undefined || root.startsWith('/proc/')) {
        if (root === undefined) {
          this.#forgetFailedRoot(roots, 'real');
        }
        return undefined;
      }
      let mapRoot = this.#root;
      let relative = relativeWithinRoot(mapRoot, file);
      let loaderRoot: string | undefined;
      if (relative === undefined && root !== this.#root) {
        mapRoot = root;
        relative = relativeWithinRoot(root, file);
        if (relative === undefined && process.platform === 'win32') {
          // Node's loader can keep DOS short names when it resolves junctions.
          loaderRoot = await (roots.loader ??= resolveMapRoot(
            this.#root,
            loaderRealpath,
          ));
          if (loaderRoot !== undefined) {
            mapRoot = loaderRoot;
            relative = relativeWithinRoot(loaderRoot, file);
          } else {
            this.#forgetFailedRoot(roots, 'loader');
          }
        }
      }
      let script = file;
      if (relative === undefined) {
        const fileParts = file.split(path.sep);
        const approvedRoots = new Set([root, this.#root, loaderRoot]);
        for (const approved of approvedRoots) {
          if (approved === undefined) continue;
          const trailingSeparator = approved.endsWith(path.sep) ? path.sep : '';
          const depth =
            approved.split(path.sep).length - trailingSeparator.length;
          const requested =
            fileParts.slice(0, depth).join(path.sep) + trailingSeparator;
          if (
            requested.toLowerCase() === approved.toLowerCase() &&
            (await matchesRootAlias(approved, requested, root))
          ) {
            relative = fileParts.slice(depth).join(path.sep);
            mapRoot = approved;
            script = path.join(mapRoot, relative);
            break;
          }
        }
      }
      if (
        relative === undefined ||
        relative.split(path.sep).some(name => !includeDirectory(root, name))
      ) {
        return undefined;
      }
      // Walking the source tree ignores symlink entries. A sampled path must
      // not cause a read of a script that the directory walk would skip.
      const realFile = await fs.promises.realpath(file);
      if (!SCRIPT_PATTERN.test(realFile)) return undefined;
      const expectedFile = path.join(root, relative);
      if (realFile !== expectedFile) {
        const canonical = relativeWithinRoot(root, realFile);
        if (
          canonical === undefined ||
          canonical
            .split(path.sep)
            .some(name => !includeDirectory(root, name)) ||
          (await loaderRealpath(expectedFile)) !== expectedFile
        ) {
          return undefined;
        }
        script = path.join(mapRoot, canonical);
      }
      return (await fs.promises.stat(script)).isFile() ? script : undefined;
    } catch (error) {
      if (!isNonFatalError(error)) {
        logger.debug(
          () => `Failed to check source map script ${file}: ${error}`,
        );
      }
    }
    return undefined;
  }
}

export function lookupMapGroup(
  request: MapLookupRequest,
): Promise<MapLookupResult>;
export function lookupMapGroup(
  request: MapLookupRequest,
  maxBytes: number,
): Promise<MapLookupResult | typeof USE_WORKER>;
export async function lookupMapGroup(
  {file, positions, debug}: MapLookupRequest,
  maxBytes?: number,
): Promise<MapLookupResult | typeof USE_WORKER> {
  // Results are cached unless a failure can be transient. A failure to read a
  // file can be; a map that cannot be parsed or decoded stays that way until
  // the file changes, so retrying it on every capture would only repeat the
  // work.
  let missingMapFile = false;
  let cacheable = true;
  try {
    const url = await readSourceMappingURL(file, maxBytes);
    if (url === USE_WORKER) return USE_WORKER;
    if (url !== undefined) {
      const declared = await readDeclaredMap(file, url, maxBytes);
      if (declared === USE_WORKER) return USE_WORKER;
      // A malformed data: URL is not a map.
      if (declared === undefined) {
        // Nothing to do; fall back to the sidecar.
      } else if ('missingMapFile' in declared) {
        missingMapFile = true;
        cacheable = declared.definitive;
      } else {
        const map = JSON.parse(declared.content) as RawMap;
        const locations = await mapPositions(
          map,
          declared.mapDir,
          positions,
          debug,
        );
        return {locations, cacheable: true};
      }
    }
  } catch (error) {
    cacheable = isContentError(error);
    logger.debug(() => `Failed to use sourceMappingURL for ${file}: ${error}`);
  }

  const sidecar = file + MAP_EXT;
  try {
    const content = await readMapFile(sidecar, maxBytes, true);
    if (content === USE_WORKER) return USE_WORKER;
    if (content !== undefined) {
      // The source-map decoder also accepts JSON with this XSSI prefix.
      const map = JSON.parse(content.replace(/^\)]}'[^\n]*\n/, '')) as RawMap;
      const locations = await mapPositions(
        map,
        path.dirname(sidecar),
        positions,
        debug,
      );
      return {locations, cacheable};
    }
  } catch (error) {
    cacheable &&=
      isContentError(error) ||
      isMissingFileError(error) ||
      (isErrnoException(error) && error.code === 'ELOOP');
    if (!isNonFatalError(error)) {
      logger.debug(() => `Failed to load source map ${sidecar}: ${error}`);
    }
  }
  return {missingMapFile, cacheable};
}

async function mapPositions(
  map: RawMap,
  mapDir: string,
  positions: GeneratedLocation[],
  debug: boolean,
): Promise<SourceLocation[]> {
  discardSourcesContent(map);
  const consumer = await new sourceMap.SourceMapConsumer(map);
  try {
    return positions.map(position =>
      mapLocation(consumer, mapDir, position, debug),
    );
  } finally {
    consumer.destroy();
  }
}

function discardSourcesContent(map: RawMap): void {
  if (map === null || typeof map !== 'object') {
    return;
  }
  if ('sourcesContent' in map) {
    delete map.sourcesContent;
  }
  if ('sections' in map && Array.isArray(map.sections)) {
    for (const section of map.sections) {
      discardSourcesContent(section.map);
    }
  }
}

async function lookupInWorker(
  request: MapLookupRequest,
): Promise<MapLookupResult> {
  const {result, diagnostics} = await new Promise<MapWorkerReply>(
    (resolve, reject) => {
      const job = {request, resolve, reject};
      const batch = mapWorkerBatch;
      if (batch === undefined) {
        startMapWorker([job]);
      } else {
        batch.jobs.push(job);
        if (batch.jobs.length === 1 && batch.closing === undefined) {
          sendMapJob(batch, request);
        }
      }
    },
  );
  if (diagnostics !== undefined) {
    for (const message of diagnostics) logger.debug(message);
  }
  return result;
}

function startMapWorker(jobs: MapWorkerJob[]): void {
  while (jobs.length > 0) {
    let worker: Worker;
    try {
      worker = new Worker(path.join(__dirname, 'source-map-worker.js'), {
        workerData: jobs[0].request,
        execArgv: [],
        env: {...process.env, NODE_OPTIONS: ''},
      });
    } catch (error) {
      jobs.shift()!.reject(error);
      continue;
    }

    const batch: MapWorkerBatch = {worker, jobs};
    mapWorkerBatch = batch;
    let error: unknown;
    worker.on('message', (reply: MapWorkerReply) => {
      const job = jobs.shift()!;
      const next = jobs[0];
      if (next === undefined) worker.unref();
      else sendMapJob(batch, next.request);
      job.resolve(reply);
    });
    worker.once('error', failure => {
      error = failure;
    });
    worker.once('exit', code => {
      mapWorkerBatch = undefined;
      if (batch.closing === undefined) {
        jobs
          .shift()
          ?.reject(
            error ?? new Error(`Source map worker exited with code ${code}`),
          );
      }
      startMapWorker(jobs);
    });
    return;
  }
}

function sendMapJob(batch: MapWorkerBatch, request: MapLookupRequest): void {
  try {
    batch.worker.ref();
    batch.worker.postMessage(request);
  } catch (error) {
    batch.jobs.shift()!.reject(error);
    void closeMapWorker(batch);
  }
}

function closeMapWorker(batch: MapWorkerBatch): Promise<number> {
  return (batch.closing ??= batch.worker.terminate());
}

function markMissingMap(
  frames: readonly SourceLocation[],
  indices: number[],
  resolved: Array<SourceLocation | undefined>,
): void {
  for (const index of indices) {
    resolved[index] = {...frames[index], missingMapFile: true};
  }
}

function isErrnoException(e: unknown): e is NodeJS.ErrnoException {
  return e instanceof Error && 'code' in e;
}

/**
 * Whether an error is about the content of a map, e.g. invalid JSON or
 * mappings, rather than a failure to read a file, which has an error code.
 */
function isContentError(error: unknown): boolean {
  return !isErrnoException(error);
}

function isMissingFileError(error: unknown): boolean {
  return (
    isErrnoException(error) &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

function isNonFatalError(error: unknown) {
  const nonFatalErrors = ['ENOENT', 'EPERM', 'EACCES', 'ELOOP'];

  return (
    isErrnoException(error) && error.code && nonFatalErrors.includes(error.code)
  );
}

async function* walk(
  dir: string,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  fileFilter = (filename: string) => true,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  directoryFilter = (root: string, dirname: string) => true,
): AsyncGenerator<string, void> {
  async function* walkRecursive(dir: string): AsyncIterable<string> {
    try {
      for await (const d of await fs.promises.opendir(dir)) {
        const entry = path.join(dir, d.name);
        if (d.isDirectory() && directoryFilter(dir, d.name)) {
          yield* walkRecursive(entry);
        } else if (d.isFile() && fileFilter(d.name)) {
          await fs.promises.access(entry, fs.constants.R_OK);
          yield entry;
        }
      }
    } catch (error) {
      if (!isNonFatalError(error)) {
        throw error;
      } else {
        logger.debug(() => `Non fatal error: ${error}`);
      }
    }
  }

  yield* walkRecursive(dir);
}
