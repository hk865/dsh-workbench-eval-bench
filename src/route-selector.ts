import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export type RouteId = 'opencode-1' | 'opencode-2' | 'ollama' | 'deepseek';

export type Utc8Window = 'opencode_peak_am' | 'opencode_peak_pm' | 'ollama_peak_night' | 'offpeak';

export interface RouteWindowResolution {
  window: Utc8Window;
  hour: number;
  priority: RouteId[];
  utcOffsetMinutes: number;
}

/** Default UTC+8 offset in minutes. */
const DEFAULT_UTC8_OFFSET_MINUTES = 480;

/** OpenCode peak daytime windows run on ollama first to keep paid tokens for offpeak. */
const PEAK_PRIORITY: readonly RouteId[] = ['ollama', 'opencode-1', 'opencode-2', 'deepseek'];

/** Night/offpeak windows lead with the rotating opencode pair. */
const PAIR_FIRST_PRIORITY: readonly RouteId[] = ['opencode-1', 'opencode-2', 'ollama', 'deepseek'];

const ROUTE_ORDER: readonly RouteId[] = ['opencode-1', 'opencode-2', 'ollama', 'deepseek'];

/** Literal group key persisted in the shared rotation state file (matches the shell script). */
const OPENCODE_PAIR_GROUP = 'opencode-1,opencode-2';

const ROUTE_KEY_PATH_ENV: Record<RouteId, string> = {
  'opencode-1': 'DSH_ROUTE_KEY_PATH_OPENCODE_1',
  'opencode-2': 'DSH_ROUTE_KEY_PATH_OPENCODE_2',
  ollama: 'DSH_ROUTE_KEY_PATH_OLLAMA',
  deepseek: 'DSH_ROUTE_KEY_PATH_DEEPSEEK',
};

const RETRYABLE_ERROR_PATTERN =
  /(\b(429|5[0-9][0-9])\b|timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|rate.?limit|provider.?error|overloaded|too many requests)/i;

const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/:=-]+/g;
const SK_TOKEN_PATTERN = /\bsk-[A-Za-z0-9_-]{6,}/g;
const SECRET_FIELD = '(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|client[_-]?secret|secret|password)';
const SECRET_FIELD_EXACT = new RegExp('^(?:' + SECRET_FIELD + ')$', 'i');
const API_KEY_DOUBLE_QUOTED_PATTERN = new RegExp('(\\b' + SECRET_FIELD + '(?![A-Za-z0-9_-])\\s*[:=]\\s*")((?:\\\\.|[^"\\\\])*)(")', 'iy');
const API_KEY_SINGLE_QUOTED_PATTERN = new RegExp('(["\']?' + SECRET_FIELD + '["\']?\\s*[:=]\\s*\')((?:\\\\.|[^\'\\\\])*)(\')', 'iy');
const API_KEY_UNQUOTED_PATTERN = new RegExp('(\\b' + SECRET_FIELD + '(?![A-Za-z0-9_-])\\s*[:=]\\s*)(?!null\\b|true\\b|false\\b|-?\\d)([^\\s"\'`,;}&]+)', 'iy');
const API_KEY_UNQUOTED_GLOBAL_PATTERN = new RegExp(API_KEY_UNQUOTED_PATTERN.source, 'gi');

function doubleQuotedStringEnd(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === '\\') index += 2;
    else if (text[index] === '"') return index + 1;
    else index += 1;
  }
  return text.length;
}

/** Redacts field assignments without ever inspecting text inside JSON string literals. */
function redactSecretFieldAssignments(text: string): string {
  let output = '';
  let index = 0;
  while (index < text.length) {
    if (text[index] === '"') {
      const keyEnd = doubleQuotedStringEnd(text, index);
      const rawKey = text.slice(index, keyEnd);
      let afterKey = keyEnd;
      while (/\s/.test(text[afterKey] ?? '')) afterKey += 1;
      let key = '';
      try { key = JSON.parse(rawKey); } catch { /* Not a complete JSON string. */ }
      if (SECRET_FIELD_EXACT.test(key) && text[afterKey] === ':') {
        let valueStart = afterKey + 1;
        while (/\s/.test(text[valueStart] ?? '')) valueStart += 1;
        if (text[valueStart] === '"') {
          const valueEnd = doubleQuotedStringEnd(text, valueStart);
          output += text.slice(index, valueStart) + '"[REDACTED]"';
          index = valueEnd;
          continue;
        }
      }
      output += rawKey;
      index = keyEnd;
      continue;
    }

    let matched = false;
    for (const pattern of [API_KEY_DOUBLE_QUOTED_PATTERN, API_KEY_SINGLE_QUOTED_PATTERN, API_KEY_UNQUOTED_PATTERN]) {
      pattern.lastIndex = index;
      const match = pattern.exec(text);
      if (!match) continue;
      output += match[1] + '[REDACTED]' + (match[3] ?? '');
      index = pattern.lastIndex;
      matched = true;
      break;
    }
    if (matched) continue;
    output += text[index];
    index += 1;
  }
  return output;
}

/**
 * Resolves the UTC+8 operating window for a timestamp using an explicit offset,
 * never consulting the host timezone or process.env.TZ.
 */
export function resolveUtc8Window(
  date?: Date,
  tzOffsetMinutes: number = DEFAULT_UTC8_OFFSET_MINUTES,
): RouteWindowResolution {
  const offset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : DEFAULT_UTC8_OFFSET_MINUTES;
  const reference = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const hour = new Date(reference.getTime() + offset * 60_000).getUTCHours();

  let window: Utc8Window;
  let priority: RouteId[];
  if (hour >= 9 && hour < 12) {
    window = 'opencode_peak_am';
    priority = [...PEAK_PRIORITY];
  } else if (hour >= 14 && hour < 18) {
    window = 'opencode_peak_pm';
    priority = [...PEAK_PRIORITY];
  } else if (hour >= 20 || hour < 5) {
    window = 'ollama_peak_night';
    priority = [...PAIR_FIRST_PRIORITY];
  } else {
    window = 'offpeak';
    priority = [...PAIR_FIRST_PRIORITY];
  }

  return { window, hour, priority, utcOffsetMinutes: offset };
}

export interface RouteKeyPaths {
  'opencode-1': string;
  'opencode-2': string;
  ollama: string;
  deepseek: string;
}

/**
 * Desktop credential locations (path strings only). Contents are never read here.
 * Env overrides adjust paths only, not route selection behaviour.
 */
export function defaultRouteKeyPaths(home?: string): RouteKeyPaths {
  const base = typeof home === 'string' && home.trim().length > 0 ? home : homedir();
  const paths: RouteKeyPaths = {
    'opencode-1': join(base, '桌面', 'opencode_api', 'Opencode_api.txt'),
    'opencode-2': join(base, '桌面', 'opencode_api', 'Opencode_api _2.txt'),
    ollama: join(base, '桌面', 'Ollama_api', 'Ollama_api.txt'),
    deepseek: join(base, '桌面', 'api-key-deepseek', 'api-key.txt'),
  };
  for (const route of ROUTE_ORDER) {
    const override = process.env[ROUTE_KEY_PATH_ENV[route]]?.trim();
    if (override) {
      paths[route] = override;
    }
  }
  return paths;
}

const ROUTE_PROVIDER_ENV: Record<RouteId, string> = {
  'opencode-1': 'OPENAI_API_KEY',
  'opencode-2': 'OPENAI_API_KEY',
  ollama: 'OLLAMA_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
};

/**
 * Builds the sensitive child-process environment for one route. Keep this
 * object out of argv, reports, events and exceptions; it is consumed only by spawn.
 */
export function buildRouteEnvironment(
  route: RouteId,
  window: Utc8Window,
  opts: { keyPaths?: Partial<RouteKeyPaths>; readKeyFile?: (path: string) => string | null } = {},
): NodeJS.ProcessEnv {
  const keyPaths: RouteKeyPaths = { ...defaultRouteKeyPaths(), ...(opts.keyPaths ?? {}) };
  const readKeyFile = opts.readKeyFile ?? readDefaultKeyFile;
  const content = readKeyFile(keyPaths[route]);
  const env: NodeJS.ProcessEnv = {
    DSH_ROUTE_ID: route,
    DSH_ROUTE_WINDOW: window,
    DSH_ROUTE_PROVIDER: route,
  };
  if (content != null && content.trim().length > 0) {
    env[ROUTE_PROVIDER_ENV[route]] = content.trim();
  }
  return env;
}

export interface RouteRotationTransaction<T> {
  value: T;
  /** Cursor to persist when commit is true. */
  next?: number;
  /** False keeps the transaction read-only (for example, preflight selection). */
  commit: boolean;
}

/** Resolves an existing route overlay from an explicit map or DSC_PATCHES/<route>.yml. */
export function resolveRouteOverlayPath(
  route: RouteId,
  explicit?: Partial<Record<RouteId, string>>,
): string | undefined {
  const configured = explicit?.[route]?.trim();
  if (configured) {
    const resolved = resolve(configured);
    try {
      if (!statSync(resolved).isFile()) throw new Error('route overlay is not a regular file for ' + route);
    } catch {
      throw new Error('route overlay does not exist for ' + route);
    }
    return resolved;
  }
  const patches = process.env.DSC_PATCHES?.trim();
  if (!patches) return undefined;
  const candidate = resolve(patches, route + '.yml');
  try { return statSync(candidate).isFile() ? candidate : undefined; } catch { return undefined; }
}

export interface RouteRotationState {
  get(group: string): number;
  set(group: string, next: number): void;
  /** Re-reads the latest persisted cursor and decides inside one cross-process lock. */
  selectAndCommit<T>(group: string, select: (current: number) => RouteRotationTransaction<T>): T;
  /** Re-reads under lock and records the successor of the successfully executed member. */
  commitSelection(group: string, memberIndex: number): void;
}

/** Shared with dsh-route.sh: an explicit override or the state file's own lock. */
export function routeRotationLockPath(stateFile: string): string {
  const explicit = process.env.DSC_ROUTE_LOCK_FILE?.trim();
  return explicit ? explicit + '.lock.d' : stateFile + '.lock.d';
}

function readDefaultKeyFile(path: string): string | null {
  try {
    if (!statSync(path).isFile()) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function parseRotationLine(line: string): { group: string; value: number } | undefined {
  const record = stripTrailingCr(line);
  const separator = record.lastIndexOf(':');
  if (separator <= 0) return undefined;
  const rawValue = record.slice(separator + 1);
  // Strictly match the shell parser: only a trailing CR may be stripped, never spaces.
  if (!/^[0-9]{1,9}$/.test(rawValue)) return undefined;
  const value = Number(rawValue);
  if (!Number.isSafeInteger(value)) return undefined;
  return { group: record.slice(0, separator), value };
}

const ROTATION_LOCK_TIMEOUT_MS = 60_000;

function acquireRotationLock(lockPath: string): () => void {
  mkdirSync(dirname(lockPath), { recursive: true });
  const started = Date.now();
  for (;;) {
    try {
      // Atomic mkdir is shared with Bash; never unlink another owner's lock.
      mkdirSync(lockPath);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
      if (Date.now() - started > ROTATION_LOCK_TIMEOUT_MS) {
        throw new Error('timed out waiting for route rotation lock');
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  return () => {
    try { rmdirSync(lockPath); } catch { /* best effort */ }
  };
}

/**
 * In-process rotation cursor with optional cross-process persistence shared with
 * the shell script: one '<groupKey>:<nextIndex>' per line, merged on write.
 * File access is serialized by an atomic lock and writes use renameSync.
 */
export function createRouteRotation(
  opts: { stateFile?: string; initial?: Record<string, number> } = {},
): RouteRotationState {
  const cache = new Map<string, number>();
  for (const [group, value] of Object.entries(opts.initial ?? {})) {
    if (Number.isSafeInteger(value) && value >= 0 && value <= 999_999_999) cache.set(group, value);
  }
  const stateFile = opts.stateFile;
  const withLock = <T>(fn: () => T): T => {
    if (!stateFile) return fn();
    const release = acquireRotationLock(routeRotationLockPath(stateFile));
    try { return fn(); } finally { release(); }
  };
  const readLines = (): string[] => stateFile && existsSync(stateFile)
    ? readFileSync(stateFile, 'utf8').split('\n').filter((line) => stripTrailingCr(line).length > 0)
    : [];

  // Caller must hold withLock (or be in the in-memory case).
  const readPersistedUnlocked = (group: string): number | undefined => {
    let found: number | undefined;
    for (const line of readLines()) {
      const parsed = parseRotationLine(line);
      // Keep scanning: the last valid record for a group wins.
      if (parsed && parsed.group === group) found = parsed.value;
    }
    return found;
  };

  // Caller must hold withLock. No catch: a transaction must never pretend it committed.
  const persistUnlocked = (group: string, next: number): void => {
    if (!stateFile) return;
    const dir = dirname(stateFile);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const merged = readLines().filter((line) => {
      const record = stripTrailingCr(line);
      const separator = record.lastIndexOf(':');
      return separator <= 0 || record.slice(0, separator) !== group;
    });
    merged.push(group + ':' + next);
    const temp = stateFile + '.tmp.' + process.pid + '.' + Math.random().toString(16).slice(2);
    writeFileSync(temp, merged.join('\n') + '\n', 'utf8');
    renameSync(temp, stateFile);
  };

  return {
    get(group: string): number {
      if (!stateFile) return cache.get(group) ?? 0;
      try {
        return withLock(() => {
          const persisted = readPersistedUnlocked(group);
          const value = persisted ?? cache.get(group) ?? 0;
          cache.set(group, value);
          return value;
        });
      } catch {
        return cache.get(group) ?? 0;
      }
    },
    set(group: string, next: number): void {
      if (!Number.isInteger(next) || next < 0 || next > 999_999_999) return;
      cache.set(group, next);
      if (!stateFile) return;
      try {
        withLock(() => persistUnlocked(group, next));
      } catch {
        // Legacy set remains best effort; selectAndCommit is the strict path.
      }
    },
    selectAndCommit<T>(group: string, select: (current: number) => RouteRotationTransaction<T>): T {
      if (!stateFile) {
        const result = select(cache.get(group) ?? 0);
        if (result.commit && result.next !== undefined) cache.set(group, result.next);
        return result.value;
      }
      return withLock(() => {
        const current = readPersistedUnlocked(group) ?? cache.get(group) ?? 0;
        const result = select(current);
        if (result.commit) {
          const next = result.next;
          if (next === undefined || !Number.isInteger(next) || next < 0 || next > 999_999_999) {
            throw new Error('invalid route rotation cursor');
          }
          persistUnlocked(group, next);
          cache.set(group, next);
        }
        return result.value;
      });
    },
    commitSelection(group: string, memberIndex: number): void {
      if (!Number.isInteger(memberIndex) || memberIndex < 0) throw new Error('invalid route member index');
      this.selectAndCommit(group, (_current) => ({
        value: undefined,
        commit: true,
        next: (memberIndex + 1) % 2,
      }));
    },
  };
}

export interface RouteSelection {
  route: RouteId;
  window: Utc8Window;
  hour: number;
  priority: readonly RouteId[];
  candidates: readonly RouteId[];
  skipped: ReadonlyArray<{ route: RouteId; reason: 'missing_key' | 'empty_key' | 'failed_route' }>;
}

export interface SelectCostAwareRouteOptions {
  now?: Date;
  tzOffsetMinutes?: number;
  keyPaths?: Partial<RouteKeyPaths>;
  rotation?: RouteRotationState;
  stateFile?: string;
  failedRoutes?: ReadonlySet<string>;
  readKeyFile?: (path: string) => string | null;
  routeOverlayPaths?: Partial<Record<RouteId, string>>;
  requireKeyFile?: boolean;
  /** Commit pair rotation immediately; fallback self-selection reserves it before execution. */
  commitRotation?: boolean;
}

/**
 * Picks the cheapest currently-available route for the active UTC+8 window.
 * Never logs or embeds credential contents; errors list route ids and reasons only.
 */
export function selectCostAwareRoute(opts: SelectCostAwareRouteOptions = {}): RouteSelection {
  const resolution = resolveUtc8Window(opts.now, opts.tzOffsetMinutes);
  const rotation =
    opts.rotation ?? (opts.stateFile ? createRouteRotation({ stateFile: opts.stateFile }) : undefined);
  const failedRoutes: ReadonlySet<string> = opts.failedRoutes ?? new Set<string>();
  const keyPaths: RouteKeyPaths = { ...defaultRouteKeyPaths(), ...(opts.keyPaths ?? {}) };
  const readKeyFile = opts.readKeyFile ?? readDefaultKeyFile;
  const requireKeyFile = opts.requireKeyFile !== false;

  // Key availability is independent of the rotating pair order, so read it before locking.
  const availability = new Map<RouteId, 'missing_key' | 'empty_key' | undefined>();
  for (const route of ROUTE_ORDER) {
    if (!requireKeyFile) {
      availability.set(route, undefined);
      continue;
    }
    const content = readKeyFile(keyPaths[route]);
    const keyReason = content == null ? 'missing_key' : content.trim().length === 0 ? 'empty_key' : undefined;
    let overlay: string | undefined;
    if (keyReason) {
      try { overlay = resolveRouteOverlayPath(route, opts.routeOverlayPaths); } catch { /* Invalid overlay is not available. */ }
    }
    availability.set(route, overlay !== undefined ? undefined : keyReason);
  }

  const selectAtCursor = (rawCursor: number): RouteSelection => {
    const cursor = Number.isFinite(rawCursor) ? ((Math.trunc(rawCursor) % 2) + 2) % 2 : 0;
    const pair: readonly RouteId[] =
      cursor === 0 ? ['opencode-1', 'opencode-2'] : ['opencode-2', 'opencode-1'];
    const expanded: RouteId[] = [];
    for (const route of resolution.priority) {
      if (route === 'opencode-1') expanded.push(...pair);
      else if (route !== 'opencode-2') expanded.push(route);
    }

    const skipped: Array<{ route: RouteId; reason: 'missing_key' | 'empty_key' | 'failed_route' }> = [];
    const candidates: RouteId[] = [];
    for (const route of expanded) {
      const reason = failedRoutes.has(route) ? 'failed_route' : availability.get(route);
      if (reason) skipped.push({ route, reason });
      else candidates.push(route);
    }
    const route = candidates[0];
    if (route === undefined) {
      const details = skipped.map((item) => item.route + ' ' + item.reason).join(', ');
      throw new Error('no available route for window ' + resolution.window + ': ' + details);
    }
    return { route, window: resolution.window, hour: resolution.hour, priority: resolution.priority, candidates, skipped };
  };

  if (!rotation) return selectAtCursor(0);
  return rotation.selectAndCommit(OPENCODE_PAIR_GROUP, (current) => {
    const selection = selectAtCursor(current);
    const shouldAdvance = opts.commitRotation !== false &&
      (selection.route === 'opencode-1' || selection.route === 'opencode-2');
    return {
      value: selection,
      commit: shouldAdvance,
      next: shouldAdvance ? (selection.route === 'opencode-1' ? 1 : 0) : undefined,
    };
  });
}

/**
 * Redacts explicit fake/real secrets plus common token shapes as defence in depth.
 * Pure and total: coerces non-string input and never throws.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let output = typeof text === 'string' ? text : String(text);

  const tokens = new Set<string>();
  if (Array.isArray(secrets)) {
    for (const secret of secrets) {
      if (typeof secret !== 'string') continue;
      if (secret.length > 0) tokens.add(secret);
      const trimmed = secret.trim();
      if (trimmed.length > 0) {
        tokens.add(trimmed);
        tokens.add(JSON.stringify(trimmed).slice(1, -1));
        tokens.add(encodeURIComponent(trimmed));
      }
    }
  }

  // Longest first so nested partial secrets cannot survive replacement.
  const ordered = [...tokens].sort((a, b) => b.length - a.length);
  const containsToken = (value: string): boolean => ordered.some((token) => value.includes(token));
  const redactTokens = (value: string): string => {
    for (const token of ordered) value = value.split(token).join('[REDACTED]');
    return value;
  };
  const jsonEscapeLeads: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
  const redactDecodedString = (value: string): string => {
    // A token such as "n-secret" can overlap the n in a JSON "\n" escape.
    // Preserve the decoded control character and redact only the token remainder.
    for (const token of ordered) {
      const lead = jsonEscapeLeads[token[0] ?? ''];
      if (lead !== undefined) value = value.split(lead + token.slice(1)).join(lead + '[REDACTED]');
    }
    return redactTokens(value)
      .replace(BEARER_TOKEN_PATTERN, 'Bearer [REDACTED]')
      .replace(SK_TOKEN_PATTERN, '[REDACTED]')
      .replace(API_KEY_UNQUOTED_GLOBAL_PATTERN, '$1[REDACTED]');
  };

  // Parse JSON lexically so number tokens retain their exact source spelling
  // (for example 1e3, -0.00 and 123.450). JSON.parse alone would normalize them.
  const redactJsonFragment = (raw: string): string | undefined => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return undefined;
    }
    // A complete JSON string that carries a secret is replaced as a whole
    // scalar, matching the number/boolean/null hit contract.
    if (typeof parsed === 'string' && containsToken(parsed)) {
      return JSON.stringify('[REDACTED]');
    }

    try {
      let index = 0;
      const skipWhitespace = (): void => {
        while (index < raw.length && /\s/.test(raw[index]!)) index += 1;
      };
      const parseStringToken = (): string => {
        const end = doubleQuotedStringEnd(raw, index);
        if (end > raw.length || raw[end - 1] !== '"') throw new Error('invalid JSON string');
        const token = raw.slice(index, end);
        index = end;
        return token;
      };
      const parseValue = (key?: string): string => {
        skipWhitespace();
        const character = raw[index];
        if (character === '"') {
          const token = parseStringToken();
          const decoded: unknown = JSON.parse(token);
          if (typeof decoded !== 'string') throw new Error('invalid JSON string');
          return JSON.stringify(key !== undefined && SECRET_FIELD_EXACT.test(key)
            ? '[REDACTED]'
            : redactDecodedString(decoded));
        }
        if (character === '{') {
          index += 1;
          skipWhitespace();
          const entries: string[] = [];
          if (raw[index] === '}') {
            index += 1;
            return '{}';
          }
          for (;;) {
            skipWhitespace();
            if (raw[index] !== '"') throw new Error('invalid JSON object key');
            const childKey: unknown = JSON.parse(parseStringToken());
            if (typeof childKey !== 'string') throw new Error('invalid JSON object key');
            skipWhitespace();
            if (raw[index++] !== ':') throw new Error('invalid JSON object');
            entries.push(JSON.stringify(redactDecodedString(childKey)) + ':' + parseValue(childKey));
            skipWhitespace();
            const separator = raw[index++];
            if (separator === '}') break;
            if (separator !== ',') throw new Error('invalid JSON object');
          }
          return '{' + entries.join(',') + '}';
        }
        if (character === '[') {
          index += 1;
          skipWhitespace();
          const items: string[] = [];
          if (raw[index] === ']') {
            index += 1;
            return '[]';
          }
          for (;;) {
            items.push(parseValue());
            skipWhitespace();
            const separator = raw[index++];
            if (separator === ']') break;
            if (separator !== ',') throw new Error('invalid JSON array');
          }
          return '[' + items.join(',') + ']';
        }
        if (character === '-' || (character !== undefined && /[0-9]/.test(character))) {
          const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(raw.slice(index));
          if (!match) throw new Error('invalid JSON number');
          const token = match[0];
          index += token.length;
          const normalized = String(JSON.parse(token) as number);
          return containsToken(token) || containsToken(normalized) ? '"[REDACTED]"' : token;
        }
        for (const literal of ['true', 'false', 'null']) {
          if (raw.startsWith(literal, index)) {
            index += literal.length;
            return containsToken(literal) ? '"[REDACTED]"' : literal;
          }
        }
        throw new Error('invalid JSON value');
      };

      const redacted = parseValue();
      skipWhitespace();
      return index === raw.length ? redacted : undefined;
    } catch {
      return undefined;
    }
  };

  // Never run raw-text replacement across a valid JSON string boundary: a
  // secret beginning with "n-secret" must not consume the n in a "\n" escape.
  const startsJsonString = (value: string, quoteIndex: number): boolean => {
    let previous = quoteIndex - 1;
    while (previous >= 0 && /\s/.test(value[previous]!)) previous -= 1;
    return previous < 0 || '{[:,'.includes(value[previous]!);
  };
  const redactPlainTextLine = (value: string): string => {
    let plain = redactSecretFieldAssignments(value);
    let scanned = '';
    let index = 0;
    while (index < plain.length) {
      if (plain[index] !== '"' || !startsJsonString(plain, index)) {
        let end = index + 1;
        while (end < plain.length && !(plain[end] === '"' && startsJsonString(plain, end))) end += 1;
        scanned += redactTokens(plain.slice(index, end))
          .replace(BEARER_TOKEN_PATTERN, 'Bearer [REDACTED]')
          .replace(SK_TOKEN_PATTERN, '[REDACTED]');
        index = end;
        continue;
      }
      const end = doubleQuotedStringEnd(plain, index);
      const raw = plain.slice(index, end);
      try {
        const decoded: unknown = JSON.parse(raw);
        if (typeof decoded !== 'string') throw new Error('not a string literal');
        scanned += JSON.stringify(redactDecodedString(decoded));
      } catch {
        // Incomplete or non-JSON quoted fragments are ordinary text.
        scanned += redactTokens(raw)
          .replace(BEARER_TOKEN_PATTERN, 'Bearer [REDACTED]')
          .replace(SK_TOKEN_PATTERN, '[REDACTED]');
      }
      index = end;
    }
    return scanned;
  };
  // Plain-text replacement is always applied line by line and never re-parses a
  // whole line as JSON: complete JSON values are dispatched explicitly below.
  const redactPlainText = (value: string): string => value.split(/(?<=\n)/).map((line) => {
    const ending = line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : '';
    const body = ending ? line.slice(0, -ending.length) : line;
    return redactPlainTextLine(body) + ending;
  }).join('');

  // Level 2 candidate: a line whose trimmed body is one complete JSON value.
  // Its own outer whitespace is preserved and its brackets are never rescanned,
  // so a JSON string such as "[1]" survives intact.
  const redactJsonLineBody = (body: string): string | undefined => {
    const withoutLeading = body.replace(/^\s+/, '');
    const trimmed = withoutLeading.replace(/\s+$/, '');
    if (trimmed.length === 0) return undefined;
    const redacted = redactJsonFragment(trimmed);
    if (redacted === undefined) return undefined;
    const leading = body.slice(0, body.length - withoutLeading.length);
    const trailing = withoutLeading.slice(trimmed.length);
    return leading + redacted + trailing;
  };

  const isJsonContainerStart = (character: string | undefined): boolean =>
    character === '{' || character === '[';
  const hasJsonContainerBoundary = (value: string, start: number, end: number): boolean => {
    const left = start === 0 || /[\s:=(\x5b,{"']/.test(value[start - 1]!)
    const right = end === value.length || /[\s,;)\]}.'"!?]/.test(value[end]!);
    return left && right;
  };
  const jsonContainerEnd = (value: string, start: number): number => {
    const closers: string[] = [];
    let inString = false;
    let escaped = false;
    for (let index = start; index < value.length; index += 1) {
      const character = value[index]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === '"') inString = false;
        continue;
      }
      if (character === '"') inString = true;
      else if (character === '{') closers.push('}');
      else if (character === '[') closers.push(']');
      else if (character === '}' || character === ']') {
        if (closers.pop() !== character) return -1;
        if (closers.length === 0) return index + 1;
      }
    }
    return -1;
  };
  const quotedStringEnd = (value: string, start: number): number => {
    const quote = value[start]!;
    let index = start + 1;
    while (index < value.length) {
      if (value[index] === '\\') index += 2;
      else if (value[index] === "'" && quote === "'" && /[A-Za-z0-9_]/.test(value[index - 1] ?? '') && /[A-Za-z0-9_]/.test(value[index + 1] ?? '')) index += 1;
      else if (value[index] === quote) return index + 1;
      else index += 1;
    }
    return -1;
  };

  // Level 3: only a standalone complete JSON container is read as JSON. Every
  // other character keeps the plain-text contract, never the JSON scalar one.
  // Plain characters are buffered until a valid container is found so secrets
  // spanning an invalid bracket candidate still match as continuous text.
  const redactEmbeddedJsonContainers = (value: string): string => {
    let scanned = '';
    let plain = '';
    let index = 0;
    while (index < value.length) {
      const character = value[index]!;
      if (character === '"' || character === "'") {
        const apostrophe = character === "'" && /[A-Za-z0-9_]/.test(value[index - 1] ?? '');
        const end = quotedStringEnd(value, index);
        if (apostrophe || end === -1) {
          plain += character;
          index += 1;
          continue;
        }
        plain += value.slice(index, end);
        index = end;
        continue;
      }
      if (!isJsonContainerStart(character)) {
        plain += character;
        index += 1;
        continue;
      }
      const end = jsonContainerEnd(value, index);
      const redacted = end !== -1 && hasJsonContainerBoundary(value, index, end)
        ? redactJsonFragment(value.slice(index, end))
        : undefined;
      if (redacted === undefined) {
        // A balanced but malformed candidate is one plain-text unit. Do not
        // reinterpret brackets nested inside it as independent JSON values.
        plain += end === -1 ? character : value.slice(index, end);
        index = end === -1 ? index + 1 : end;
        continue;
      }
      scanned += redactPlainText(plain) + redacted;
      plain = '';
      index = end;
    }
    return scanned + redactPlainText(plain);
  };

  // Level 1: the whole trimmed document is exactly one JSON value.
  const trimmedOutput = output.trim();
  if (trimmedOutput.length > 0) {
    const wholeJson = redactJsonFragment(trimmedOutput);
    if (wholeJson !== undefined) {
      const leadingLength = output.length - output.trimStart().length;
      const trailingLength = output.length - output.trimEnd().length;
      const trailing = trailingLength > 0 ? output.slice(output.length - trailingLength) : '';
      return output.slice(0, leadingLength) + wholeJson + trailing;
    }
  }

  // Level 2: multi-line input is decided line by line before any bracket
  // scanning. Only a line that is not a complete JSON value reaches level 3.
  if (/\r?\n/.test(output)) {
    let result = '';
    let plainBlock = '';
    const flushPlainBlock = (): void => {
      if (plainBlock.length === 0) return;
      result += redactEmbeddedJsonContainers(plainBlock);
      plainBlock = '';
    };
    for (const line of output.split(/(?<=\n)/)) {
      const ending = line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : '';
      const body = ending ? line.slice(0, -ending.length) : line;
      const redactedJsonLine = redactJsonLineBody(body);
      if (redactedJsonLine === undefined) {
        plainBlock += body + ending;
        continue;
      }
      flushPlainBlock();
      result += redactedJsonLine + ending;
    }
    flushPlainBlock();
    return result;
  }

  // Level 3: no newline and not one JSON value; only embedded containers are JSON.
  return redactEmbeddedJsonContainers(output);
}

/**
 * Reads non-empty credential contents purely so they can be redacted from error text.
 * Callers must never log the returned values.
 */
export function collectRouteSecrets(
  opts: { keyPaths?: Partial<RouteKeyPaths>; readKeyFile?: (path: string) => string | null } = {},
): string[] {
  const keyPaths: RouteKeyPaths = { ...defaultRouteKeyPaths(), ...(opts.keyPaths ?? {}) };
  const readKeyFile = opts.readKeyFile ?? readDefaultKeyFile;
  const secrets: string[] = [];
  for (const route of ROUTE_ORDER) {
    const content = readKeyFile(keyPaths[route]);
    if (content == null) continue;
    if (content.trim().length === 0) continue;
    secrets.push(content);
  }
  return secrets;
}

export interface RouteFallbackAttempt {
  route: RouteId;
  window: Utc8Window;
  error?: string;
  retryable?: boolean;
}

export interface ExecuteWithRouteFallbackOptions<T> {
  selection?: SelectCostAwareRouteOptions;
  routes?: readonly RouteId[];
  run: (route: RouteId, ctx: {
    attempt: number;
    selection: RouteSelection | undefined;
    /** Registers credentials read or injected during this attempt before any later error is surfaced. */
    rememberSecret: (secret: string) => void;
  }) => Promise<T>;
  isRetryable?: (error: unknown) => boolean;
  maxAttempts?: number;
  secrets?: readonly string[];
  /** False when route selection already reserved its cursor before execution. */
  commitOnSuccess?: boolean;
  onFallback?: (info: { route: RouteId; error: Error; nextRoute?: RouteId }) => void;
}

export interface ExecuteWithRouteFallbackResult<T> {
  value: T;
  route: RouteId;
  selection?: RouteSelection;
  attempts: RouteFallbackAttempt[];
}

/** Thrown when every retryable candidate route has been exhausted. */
export class RouteFallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RouteFallbackError';
  }
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(typeof error === 'string' ? error : String(error));
}

function defaultIsRetryable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return RETRYABLE_ERROR_PATTERN.test(message);
}

/**
 * Executes run against the selected candidate order, falling back only on
 * retryable failures (429/5xx/timeouts/connection reset/rate limits) and
 * redacting credential material from every surfaced error.
 */
export async function executeWithRouteFallback<T>(
  opts: ExecuteWithRouteFallbackOptions<T>,
): Promise<ExecuteWithRouteFallbackResult<T>> {
  const selectionOptions = opts.selection;

  let selection: RouteSelection | undefined;
  let candidates: RouteId[];
  let window: Utc8Window;

  const selfSelected = opts.routes === undefined;
  if (opts.routes) {
    if (opts.routes.length === 0) {
      throw new RouteFallbackError('no route candidates supplied');
    }
    candidates = [...opts.routes];
    window = resolveUtc8Window(selectionOptions?.now, selectionOptions?.tzOffsetMinutes).window;
  } else {
    // Selection and cursor reservation share one rotation lock, so concurrent batches cannot pick the same member.
    selection = selectCostAwareRoute({ ...selectionOptions, commitRotation: true });
    candidates = [...selection.candidates];
    window = selection.window;
  }

  const secrets = new Set<string>();
  const rememberSecret = (secret: string): void => {
    if (typeof secret !== 'string' || secret.trim().length === 0) return;
    secrets.add(secret);
    secrets.add(secret.trim());
  };
  for (const secret of opts.secrets ?? []) rememberSecret(secret);
  for (const secret of collectRouteSecrets({
    keyPaths: selectionOptions?.keyPaths,
    readKeyFile: selectionOptions?.readKeyFile,
  })) rememberSecret(secret);
  const redact = (message: string): string => redactSecrets(message, [...secrets]);
  const isRetryable = opts.isRetryable ?? defaultIsRetryable;
  const maxAttempts = Math.max(1, Math.min(opts.maxAttempts ?? candidates.length, candidates.length));

  const attempts: RouteFallbackAttempt[] = [];
  for (let index = 0; index < maxAttempts; index += 1) {
    const route = candidates[index]!;
    try {
      const value = await opts.run(route, { attempt: index + 1, selection, rememberSecret });
      const rotation = selectionOptions?.rotation ??
        (selectionOptions?.stateFile ? createRouteRotation({ stateFile: selectionOptions.stateFile }) : undefined);
      if (!selfSelected && opts.commitOnSuccess !== false && rotation && (route === 'opencode-1' || route === 'opencode-2')) {
        rotation.commitSelection(OPENCODE_PAIR_GROUP, route === 'opencode-1' ? 0 : 1);
      }
      return { value, route, selection, attempts };
    } catch (caught) {
      const error = toError(caught);
      const retryable =
        (error as { retryable?: unknown }).retryable === true || isRetryable(error);
      const redactedMessage = redact(error.message);
      attempts.push({ route, window, error: redactedMessage, retryable });

      if (!retryable) {
        throw new Error(route + ': ' + redactedMessage);
      }

      const hasFurtherAttempt = index + 1 < maxAttempts;
      opts.onFallback?.({
        route,
        error: new Error(redactedMessage),
        nextRoute: hasFurtherAttempt ? candidates[index + 1] : undefined,
      });
      if (!hasFurtherAttempt) {
        break;
      }
    }
  }

  const details = attempts.map((attempt) => attempt.route + ': ' + (attempt.error ?? 'failed')).join('; ');
  throw new RouteFallbackError(
    redact('all ' + attempts.length + ' route attempt(s) failed for window ' + window + ': ' + details),
  );
}
