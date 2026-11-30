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

import * as fs from 'fs';
import * as path from 'path';
import * as sourceMap from 'source-map';
import {logger} from '../logger';

const readFile = fs.promises.readFile;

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
const MAP_EXT = '.map';
const SCRIPT_PATTERN = /\.[cm]?js$/;
const SIDECAR_PATTERN = /\.[cm]?js\.map$/;
const MAX_CACHED_POSITIONS = 8_192;
const MAX_CACHED_POSITION_TEXT = 1 << 20;

function includeDirectory(root: string, name: string): boolean {
  return root !== '/proc' && name !== '.git' && name !== 'node_modules';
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
export async function readSourceMappingURL(
  filePath: string,
): Promise<string | undefined> {
  const fd = await fs.promises.open(filePath, 'r');
  try {
    const {size} = await fd.stat();
    if (size === 0) return undefined;

    const tailSize = Math.min(ANNOTATION_TAIL_BYTES, size);
    const buf = Buffer.allocUnsafe(tailSize);
    await fd.read(buf, 0, tailSize, size - tailSize);
    const tail = buf.toString('utf8');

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

    const fullContent = await readFile(filePath, 'utf8');
    return extractSourceMappingURL(fullContent);
  } finally {
    await fd.close();
  }
}

function error(msg: string) {
  logger.debug(`Error: ${msg}`);
  return new Error(msg);
}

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

export function isGeneratedLocation<T extends SourceLocation>(
  location: T,
): location is T & GeneratedLocation {
  return (
    location.column !== undefined &&
    location.line !== undefined &&
    location.line > 0
  );
}

interface DeclaredMap {
  mapDir: string;
  content: string;
}

interface MissingMap {
  missingMapFile: true;
}

async function readDeclaredMap(
  jsPath: string,
): Promise<DeclaredMap | MissingMap | undefined> {
  let url;
  try {
    url = await readSourceMappingURL(jsPath);
  } catch {
    return undefined;
  }
  if (!url) return undefined;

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

  const mapPath = path.resolve(dir, url);
  try {
    return {
      mapDir: path.dirname(mapPath),
      content: await readFile(mapPath, 'utf8'),
    };
  } catch {
    return {missingMapFile: true};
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

async function createConsumer(
  map: sourceMap.RawSourceMap | string,
): Promise<sourceMap.SourceMapConsumer> {
  return new sourceMap.SourceMapConsumer(map as sourceMap.RawSourceMap);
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
    consumer = await createConsumer(map);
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

          const map = await readDeclaredMap(jsPath);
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
  }

  private async loadMapContent(
    jsPath: string,
    mapContent: string,
    mapDir: string,
  ): Promise<void> {
    try {
      const parsedMap = JSON.parse(mapContent) as sourceMap.RawSourceMap;
      const consumer = await createConsumer(parsedMap);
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
    return this.infoMap.has(path.normalize(inputPath));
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
    const inputPath = path.normalize(location.file);
    const entry = this.infoMap.get(inputPath);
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
  entries: Iterator<T> | AsyncIterator<T>,
  process: (entry: T) => Promise<void>,
): Promise<void> {
  async function worker() {
    for (
      let entry = await entries.next();
      !entry.done;
      entry = await entries.next()
    ) {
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

interface ProfilePosition extends SourceLocation {
  file: string;
  scriptId?: number;
}

/** Resolves positions for a single run without keeping decoded maps. */
export class OnDemandSourceMapper {
  readonly #root: string;
  readonly #debug: boolean;
  readonly #positions = new Map<
    string,
    {location: SourceLocation; size: number}
  >();
  #positionText = 0;
  #realRoot?: Promise<string | undefined>;
  #fallbackIndex?: Promise<Map<string, string[]>>;

  constructor(searchDir: string, debug: boolean) {
    this.#root = path.resolve(searchDir);
    this.#debug = debug;
  }

  async resolve(
    frames: readonly ProfilePosition[],
    usedFrames: readonly boolean[],
  ): Promise<Array<SourceLocation | undefined>> {
    const byFile = new Map<string, number[]>();
    const resolved = new Array<SourceLocation | undefined>(frames.length);
    const keys: string[] = [];
    for (let index = 0; index < frames.length; index++) {
      if (!usedFrames[index]) continue;
      const frame = frames[index];
      if (!isGeneratedLocation(frame) || !path.isAbsolute(frame.file)) continue;
      const key = `${frame.file.length}:${frame.file}:${frame.scriptId}:${frame.line}:${frame.column}:${frame.name?.length}:${frame.name}`;
      keys[index] = key;
      const cached = this.#positions.get(key);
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

    await forEachConcurrent(byFile.entries(), async ([file, indices]) => {
      if (!(await this.#canReadScript(file))) return;

      let missingMapFile = false;
      let failedMap = false;
      try {
        const declared = await readDeclaredMap(file);
        if (declared !== undefined) {
          if ('missingMapFile' in declared) {
            missingMapFile = true;
          } else {
            const map = JSON.parse(declared.content) as sourceMap.RawSourceMap;
            await this.#resolveFile(
              map,
              declared.mapDir,
              frames,
              indices,
              resolved,
            );
            this.#cachePositions(frames, indices, keys, resolved);
            return;
          }
        }
      } catch (error) {
        failedMap = true;
        logger.debug(
          () => `Failed to use sourceMappingURL for ${file}: ${error}`,
        );
      }

      const trySidecar = async (sidecar: string) => {
        try {
          if (!(await fs.promises.lstat(sidecar)).isFile()) return false;
          const map = parseSidecar(await readFile(sidecar, 'utf8'));
          const [owner, adjacent] = generatedPaths(sidecar, map);
          if (owner !== file && (adjacent !== file || (await exists(owner)))) {
            return false;
          }
          await this.#resolveFile(
            map,
            path.dirname(sidecar),
            frames,
            indices,
            resolved,
          );
          if (!failedMap) {
            this.#cachePositions(frames, indices, keys, resolved);
          }
          return true;
        } catch (error) {
          if (!isNonFatalError(error)) {
            failedMap = true;
            logger.debug(
              () => `Failed to load source map ${sidecar}: ${error}`,
            );
          }
          return false;
        }
      };

      const adjacent = file + MAP_EXT;
      if (await trySidecar(adjacent)) return;

      // A sidecar can claim a different generated file in its `file` field.
      this.#fallbackIndex ??= this.#buildFallbackIndex();
      const sidecars = (await this.#fallbackIndex).get(file);
      if (sidecars !== undefined) {
        for (const sidecar of sidecars) {
          if (sidecar !== adjacent && (await trySidecar(sidecar))) return;
        }
      }

      if (missingMapFile) {
        for (const index of indices) {
          resolved[index] = {...frames[index], missingMapFile: true};
        }
      }
    });
    return resolved;
  }

  #cachePositions(
    frames: readonly ProfilePosition[],
    indices: number[],
    keys: string[],
    resolved: Array<SourceLocation | undefined>,
  ): void {
    for (const index of indices) {
      const location = resolved[index];
      if (location === undefined) continue;

      const key = keys[index];
      if (this.#positions.has(key)) continue;
      const size =
        key.length +
        (location.file?.length ?? 0) +
        (location.name?.length ?? 0);
      if (size > MAX_CACHED_POSITION_TEXT) continue;

      while (
        this.#positions.size >= MAX_CACHED_POSITIONS ||
        this.#positionText + size > MAX_CACHED_POSITION_TEXT
      ) {
        const [oldest, entry] = this.#positions.entries().next().value!;
        this.#positions.delete(oldest);
        this.#positionText -= entry.size;
      }
      // Visitors can retain the generated frame from a lookup with no segment.
      const cached = location === frames[index] ? {...location} : location;
      this.#positions.set(key, {location: cached, size});
      this.#positionText += size;
    }
  }

  async #canReadScript(file: string): Promise<boolean> {
    if (!SCRIPT_PATTERN.test(file)) return false;

    const relative = path.relative(this.#root, file);
    if (
      path.isAbsolute(relative) ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      file.startsWith('/proc/') ||
      relative.split(path.sep).some(name => !includeDirectory(this.#root, name))
    ) {
      return false;
    }

    try {
      this.#realRoot ??= fs.promises.realpath(this.#root).catch(error => {
        logger.debug(
          () => `Failed to resolve source map root ${this.#root}: ${error}`,
        );
        return undefined;
      });
      const root = await this.#realRoot;
      if (root === undefined) return false;
      // Walking the source tree ignores symlink entries. A sampled path must
      // not cause a read of a script that the directory walk would skip.
      const realFile = await fs.promises.realpath(file);
      return (
        realFile === path.join(root, relative) &&
        (await fs.promises.stat(file)).isFile()
      );
    } catch (error) {
      if (!isNonFatalError(error)) {
        logger.debug(
          () => `Failed to check source map script ${file}: ${error}`,
        );
      }
      return false;
    }
  }

  async #buildFallbackIndex(): Promise<Map<string, string[]>> {
    const index = new Map<string, string[]>();
    const entries = walk(
      this.#root,
      filename => SIDECAR_PATTERN.test(filename),
      includeDirectory,
      false,
    );
    try {
      await forEachConcurrent(entries, async mapPath => {
        try {
          const map = parseSidecar(await readFile(mapPath, 'utf8'));
          for (const candidate of generatedPaths(mapPath, map)) {
            if (!(await exists(candidate))) continue;
            const paths = index.get(candidate);
            if (paths === undefined) index.set(candidate, [mapPath]);
            else paths.push(mapPath);
            break;
          }
        } catch (error) {
          logger.debug(() => `Failed to index source map ${mapPath}: ${error}`);
        }
      });
    } catch (error) {
      logger.debug(
        () => `Failed to scan source map root ${this.#root}: ${error}`,
      );
      await entries.return(undefined);
    }
    return index;
  }

  async #resolveFile(
    map: sourceMap.RawSourceMap | string,
    mapDir: string,
    frames: readonly SourceLocation[],
    indices: number[],
    resolved: Array<SourceLocation | undefined>,
  ): Promise<void> {
    const consumer = await createConsumer(map);
    try {
      for (const index of indices) {
        resolved[index] = mapLocation(
          consumer,
          mapDir,
          frames[index] as GeneratedLocation,
          this.#debug,
        );
      }
    } catch (error) {
      for (const index of indices) resolved[index] = undefined;
      throw error;
    } finally {
      consumer.destroy();
    }
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.promises.access(file, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function isErrnoException(e: unknown): e is NodeJS.ErrnoException {
  return e instanceof Error && 'code' in e;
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
  checkReadable = true,
): AsyncGenerator<string, void> {
  async function* walkRecursive(dir: string): AsyncIterable<string> {
    try {
      for await (const d of await fs.promises.opendir(dir)) {
        const entry = path.join(dir, d.name);
        if (d.isDirectory() && directoryFilter(dir, d.name)) {
          yield* walkRecursive(entry);
        } else if (d.isFile() && fileFilter(d.name)) {
          if (checkReadable) await fs.promises.access(entry, fs.constants.R_OK);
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
