#!/usr/bin/env node
// Static checks for WebSoundboard. No dependencies: needs Node 18 or newer.
//
//   node .github/scripts/validate.mjs           run every check
//   node .github/scripts/validate.mjs <check>   run one: syntax | json | sounds | precache
//
// SOUNDS_SYNC_SEVERITY=warning reports a sounds.json / sounds/ mismatch as a
// warning instead of an error. CI uses it on pushes to main, where the
// "Generate sounds manifest" workflow regenerates sounds.json right after.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPTS = ['app.js', 'sw.js'];
const SOUNDS_DIR = 'sounds';
const SOUNDS_MANIFEST = 'sounds.json';
const WEB_MANIFEST = 'manifest.webmanifest';
const SERVICE_WORKER = 'sw.js';

// Keep in step with the generator in .github/workflows/generate-sounds.yml
// and SUPPORTED_EXTENSIONS in app.js.
const AUDIO_TYPES = {
  '.aac': 'audio/aac',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.oga': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav'
};

// Pages are served from https://<user>.github.io/<repo>/; any base path works
// for resolving the relative URLs the site uses.
const SITE_ROOT = 'https://soundboard.invalid/site/';

// ---------------------------------------------------------------------------
// Reporting

const inGitHubActions = process.env.GITHUB_ACTIONS === 'true';
const counts = { error: 0, warning: 0, notice: 0 };

function escapeData(value) {
  return String(value).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function escapeProperty(value) {
  return escapeData(value).replaceAll(':', '%3A').replaceAll(',', '%2C');
}

function report(level, message, { file, line, col } = {}) {
  counts[level] += 1;
  if (inGitHubActions) {
    const properties = [
      file && `file=${escapeProperty(file)}`,
      line && `line=${line}`,
      col && `col=${col}`
    ].filter(Boolean).join(',');
    console.log(`::${level}${properties ? ` ${properties}` : ''}::${escapeData(message)}`);
    return;
  }
  const where = file ? `${file}${line ? `:${line}${col ? `:${col}` : ''}` : ''}: ` : '';
  console.log(`  ${level.toUpperCase()} ${where}${message}`);
}

const error = (message, location) => report('error', message, location);
const warning = (message, location) => report('warning', message, location);
const notice = (message, location) => report('notice', message, location);

// ---------------------------------------------------------------------------
// Helpers

function readText(file) {
  try {
    return fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^﻿/, '');
  } catch (cause) {
    error(cause.code === 'ENOENT' ? 'File is missing.' : `Cannot read file: ${cause.message}`, { file });
    return null;
  }
}

// 1-based line of the first needle found in text; `occurrence` picks a later match.
function lineOf(text, needles, occurrence = 0) {
  for (const needle of [needles].flat()) {
    let index = -1;
    for (let found = 0; found <= occurrence; found += 1) {
      index = text.indexOf(needle, index + 1);
      if (index === -1) break;
    }
    if (index !== -1) return text.slice(0, index).split('\n').length;
  }
  return undefined;
}

function lineColumnAt(text, offset) {
  const before = text.slice(0, offset).split('\n');
  return { line: before.length, col: before.at(-1).length + 1 };
}

function readJson(file) {
  const text = readText(file);
  if (text === null) return null;
  try {
    return { text, data: JSON.parse(text) };
  } catch (cause) {
    const position = cause.message.match(/at position (\d+)/);
    const location = position ? lineColumnAt(text, Number(position[1])) : {};
    error(`Invalid JSON: ${cause.message}`, { file, ...location });
    return null;
  }
}

// Checks a repository-relative path with exact letter case on every
// segment, since GitHub Pages is case-sensitive even when the local disk is not.
function fileExists(relativePath) {
  let directory = ROOT;
  const segments = relativePath.split('/');
  for (const [index, segment] of segments.entries()) {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return false;
    }
    const entry = entries.find((candidate) => candidate.name === segment);
    if (!entry) return false;
    const isLast = index === segments.length - 1;
    if (isLast) return entry.isFile();
    if (!entry.isDirectory()) return false;
    directory = path.join(directory, segment);
  }
  return false;
}

// Maps a URL used by the site (relative to `base`, a file or directory URL
// inside SITE_ROOT) to the repository file a static host would serve for it.
function urlToFile(url, base) {
  let resolved;
  try {
    resolved = new URL(url, base);
  } catch {
    return { problem: 'is not a valid URL' };
  }
  const root = new URL(SITE_ROOT);
  if (resolved.origin !== root.origin) return { problem: 'points to another origin, so it cannot be checked' };
  if (!resolved.pathname.startsWith(root.pathname)) return { problem: 'points outside the site' };
  let file;
  try {
    file = decodeURIComponent(resolved.pathname.slice(root.pathname.length));
  } catch {
    return { problem: 'has invalid percent-encoding' };
  }
  if (file === '' || file.endsWith('/')) file += 'index.html';
  return { file, href: resolved.href };
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// ---------------------------------------------------------------------------
// Check: JavaScript syntax

function checkSyntax() {
  for (const file of SCRIPTS) {
    const source = readText(file);
    if (source === null) continue;
    try {
      // Compiles as a classic script, the way the browser loads both files.
      new vm.Script(source, { filename: file });
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      const line = Number(String(cause.stack).match(/^.*:(\d+)\s*$/m)?.[1]) || undefined;
      error(`Syntax error: ${cause.message}`, { file, line });
    }
  }
}

// ---------------------------------------------------------------------------
// Check: sounds.json and manifest.webmanifest are valid

function soundEntryLine(text, entries, index) {
  const entry = entries[index];
  if (entry && typeof entry.name === 'string') {
    // Point at this entry's own occurrence when a name repeats.
    const repeat = entries.slice(0, index).filter((other) => other?.name === entry.name).length;
    const line = lineOf(text, `"name": ${JSON.stringify(entry.name)}`, repeat);
    if (line) return line;
  }
  // Fall back to the n-th object in the array.
  let seen = -1;
  for (const [offset, character] of [...text].entries()) {
    if (character === '{' && ++seen === index) return lineColumnAt(text, offset).line;
  }
  return undefined;
}

function validateSoundsManifest({ text, data }) {
  const file = SOUNDS_MANIFEST;
  if (!Array.isArray(data)) {
    error('Expected a JSON array of sound entries.', { file, line: 1 });
    return;
  }
  if (data.length === 0) warning('The sound list is empty.', { file, line: 1 });

  const names = new Map();
  data.forEach((entry, index) => {
    const line = soundEntryLine(text, data, index);
    const at = { file, line };
    const label = `Entry #${index + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      error(`${label} must be an object.`, at);
      return;
    }
    for (const key of ['name', 'path', 'label', 'type']) {
      if (!isNonEmptyString(entry[key])) error(`${label} needs a non-empty string "${key}".`, at);
    }
    if (typeof entry.name !== 'string') return;

    if (/[\\/]/.test(entry.name)) error(`${label}: "name" must be a bare file name, got ${JSON.stringify(entry.name)}.`, at);
    if (typeof entry.path === 'string' && entry.path !== `${SOUNDS_DIR}/${entry.name}`) {
      error(`${label}: "path" must be "${SOUNDS_DIR}/${entry.name}", got ${JSON.stringify(entry.path)}.`, at);
    }
    const extension = path.extname(entry.name).toLowerCase();
    const expectedType = AUDIO_TYPES[extension];
    if (!expectedType) {
      error(`${label}: unsupported extension "${extension || '(none)'}"; the app ignores it. Supported: ${Object.keys(AUDIO_TYPES).join(', ')}.`, at);
    } else if (typeof entry.type === 'string' && entry.type !== expectedType) {
      error(`${label}: "type" for ${extension} must be "${expectedType}", got ${JSON.stringify(entry.type)}.`, at);
    }
    if (names.has(entry.name)) {
      error(`${label}: duplicate of entry #${names.get(entry.name) + 1} (${JSON.stringify(entry.name)}).`, at);
    } else {
      names.set(entry.name, index);
    }
  });
}

const DISPLAY_MODES = ['fullscreen', 'standalone', 'minimal-ui', 'browser'];
const ORIENTATIONS = ['any', 'natural', 'landscape', 'landscape-primary', 'landscape-secondary', 'portrait', 'portrait-primary', 'portrait-secondary'];
const ICON_PURPOSES = ['any', 'maskable', 'monochrome'];

function validateWebManifest({ text, data }) {
  const file = WEB_MANIFEST;
  const at = (key) => ({ file, line: lineOf(text, `"${key}"`) });
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    error('Expected a JSON object.', { file, line: 1 });
    return;
  }
  const manifestUrl = new URL(file, SITE_ROOT).href;

  if (!isNonEmptyString(data.name) && !isNonEmptyString(data.short_name)) {
    error('Needs a non-empty "name" or "short_name" to be installable.', { file, line: 1 });
  }
  for (const key of ['name', 'short_name', 'description', 'start_url', 'scope', 'display', 'orientation', 'background_color', 'theme_color']) {
    if (key in data && typeof data[key] !== 'string') error(`"${key}" must be a string.`, at(key));
  }
  for (const key of ['background_color', 'theme_color']) {
    const value = data[key];
    if (typeof value === 'string' && value.startsWith('#') && !/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) {
      error(`"${key}" is not a valid hex colour: ${JSON.stringify(value)}.`, at(key));
    }
  }
  if (typeof data.display === 'string' && !DISPLAY_MODES.includes(data.display)) {
    error(`"display" must be one of ${DISPLAY_MODES.join(', ')}.`, at('display'));
  }
  if (typeof data.orientation === 'string' && !ORIENTATIONS.includes(data.orientation)) {
    error(`"orientation" must be one of ${ORIENTATIONS.join(', ')}.`, at('orientation'));
  }

  const scope = typeof data.scope === 'string' ? urlToFile(data.scope, manifestUrl) : { href: new URL('./', manifestUrl).href };
  if (scope.problem) error(`"scope" ${scope.problem}.`, at('scope'));
  if (typeof data.start_url !== 'string') {
    error('Needs a "start_url".', { file, line: 1 });
  } else {
    const start = urlToFile(data.start_url, manifestUrl);
    if (start.problem) {
      error(`"start_url" ${start.problem}.`, at('start_url'));
    } else {
      if (scope.href && !start.href.startsWith(new URL('./', scope.href).href)) error('"start_url" must be inside "scope".', at('start_url'));
      if (!fileExists(start.file)) error(`"start_url" leads to ${start.file}, which does not exist.`, at('start_url'));
    }
  }

  if (!Array.isArray(data.icons) || data.icons.length === 0) {
    error('Needs a non-empty "icons" array.', at('icons'));
    return;
  }
  data.icons.forEach((icon, index) => {
    const label = `Icon #${index + 1}`;
    const iconAt = { file, line: icon && typeof icon.src === 'string' ? lineOf(text, JSON.stringify(icon.src)) : at('icons').line };
    if (!icon || typeof icon !== 'object' || !isNonEmptyString(icon.src)) {
      error(`${label} needs a non-empty string "src".`, iconAt);
      return;
    }
    if ('sizes' in icon && (typeof icon.sizes !== 'string' || !/^(?:any|\d+x\d+)(?:\s+(?:any|\d+x\d+))*$/i.test(icon.sizes.trim()))) {
      error(`${label}: "sizes" must look like "any" or "192x192 512x512".`, iconAt);
    }
    if ('type' in icon && !(typeof icon.type === 'string' && /^image\/[\w.+-]+$/.test(icon.type))) {
      error(`${label}: "type" must be an image MIME type.`, iconAt);
    }
    if ('purpose' in icon) {
      const purposes = typeof icon.purpose === 'string' ? icon.purpose.trim().split(/\s+/) : [];
      if (purposes.length === 0 || purposes.some((purpose) => !ICON_PURPOSES.includes(purpose))) {
        error(`${label}: "purpose" must be made of ${ICON_PURPOSES.join(', ')}.`, iconAt);
      }
    }
    const target = urlToFile(icon.src, manifestUrl);
    if (target.problem) error(`${label}: "src" ${target.problem}.`, iconAt);
    else if (!fileExists(target.file)) error(`${label}: ${target.file} does not exist.`, iconAt);
  });
}

function checkJson() {
  const sounds = readJson(SOUNDS_MANIFEST);
  if (sounds) validateSoundsManifest(sounds);
  const manifest = readJson(WEB_MANIFEST);
  if (manifest) validateWebManifest(manifest);
}

// ---------------------------------------------------------------------------
// Check: sounds.json lists exactly the audio files in sounds/

function checkSoundsSync() {
  const severity = process.env.SOUNDS_SYNC_SEVERITY === 'warning' ? 'warning' : 'error';
  const mismatch = (message, location) => report(severity, message, location);

  let entries;
  try {
    entries = fs.readdirSync(path.join(ROOT, SOUNDS_DIR), { withFileTypes: true });
  } catch {
    error(`The ${SOUNDS_DIR}/ directory is missing.`, { file: SOUNDS_DIR });
    return;
  }
  const audioFiles = new Set();
  for (const entry of entries) {
    const relative = `${SOUNDS_DIR}/${entry.name}`;
    if (!entry.isFile()) {
      notice(`${relative} is not a file; the soundboard ignores it.`);
    } else if (!AUDIO_TYPES[path.extname(entry.name).toLowerCase()]) {
      if (!entry.name.startsWith('.')) notice(`${relative} has an unsupported extension; the soundboard ignores it.`, { file: relative });
    } else {
      audioFiles.add(entry.name);
      if (fs.statSync(path.join(ROOT, relative)).size === 0) error(`${relative} is empty.`, { file: relative });
    }
  }

  const manifest = readJson(SOUNDS_MANIFEST);
  if (!manifest) return;
  if (!Array.isArray(manifest.data)) {
    error(`${SOUNDS_MANIFEST} is not an array, so it cannot be compared with ${SOUNDS_DIR}/.`, { file: SOUNDS_MANIFEST, line: 1 });
    return;
  }
  const listed = new Set(manifest.data.filter((entry) => typeof entry?.name === 'string').map((entry) => entry.name));

  const fix = severity === 'error'
    ? `Update ${SOUNDS_MANIFEST} to match ${SOUNDS_DIR}/ (on main the "Generate sounds manifest" workflow rewrites it).`
    : `The "Generate sounds manifest" workflow should rewrite ${SOUNDS_MANIFEST}; if this stays, run that workflow by hand.`;
  const unlisted = [...audioFiles].filter((name) => !listed.has(name)).sort();
  const missing = [...listed].filter((name) => !audioFiles.has(name)).sort();
  for (const name of unlisted) {
    mismatch(`${SOUNDS_DIR}/${name} is not listed in ${SOUNDS_MANIFEST}, so it will not appear on the board. ${fix}`, { file: `${SOUNDS_DIR}/${name}` });
  }
  for (const name of missing) {
    mismatch(`${SOUNDS_MANIFEST} lists ${JSON.stringify(name)}, but ${SOUNDS_DIR}/${name} does not exist. ${fix}`, {
      file: SOUNDS_MANIFEST,
      line: lineOf(manifest.text, `"name": ${JSON.stringify(name)}`)
    });
  }
  if (unlisted.length === 0 && missing.length === 0) {
    console.log(`  ${listed.size} sound(s) in ${SOUNDS_MANIFEST} match ${SOUNDS_DIR}/.`);
  }
}

// ---------------------------------------------------------------------------
// Check: every file the service worker caches on install exists

function withTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); })
  ]).finally(() => clearTimeout(timer));
}

// Runs sw.js in a sandbox with stubbed worker APIs, fires its install event
// and records every request passed to cache.addAll() / cache.add().
async function collectPrecachedRequests(source) {
  const listeners = new Map();
  const requests = [];
  const cache = {
    addAll: async (list) => { requests.push(...Array.from(list)); },
    add: async (request) => { requests.push(request); },
    put: async () => {},
    match: async () => undefined,
    matchAll: async () => [],
    delete: async () => false,
    keys: async () => []
  };
  const scope = new URL(SITE_ROOT);
  const context = {
    console,
    URL,
    Request,
    Response,
    Headers,
    setTimeout,
    clearTimeout,
    location: new URL(SERVICE_WORKER, scope),
    registration: { scope: scope.href },
    clients: { claim: async () => {}, matchAll: async () => [] },
    caches: {
      open: async () => cache,
      keys: async () => [],
      has: async () => false,
      match: async () => undefined,
      delete: async () => false
    },
    fetch: async () => { throw new TypeError('Network access is disabled during validation.'); },
    skipWaiting: async () => {},
    importScripts: () => { throw new Error('importScripts() is not supported by this check.'); },
    addEventListener: (type, listener) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    }
  };
  context.self = context;
  vm.createContext(context);
  new vm.Script(source, { filename: SERVICE_WORKER }).runInContext(context, { timeout: 2000 });

  const installListeners = [...(listeners.get('install') ?? [])];
  if (typeof context.oninstall === 'function') installListeners.push(context.oninstall);
  for (const listener of installListeners) {
    const pending = [];
    listener({ waitUntil: (promise) => pending.push(promise) });
    await withTimeout(Promise.all(pending), 5000, 'The install handler did not finish within 5 seconds.');
  }
  return { requests, hasInstallListener: installListeners.length > 0 };
}

async function checkPrecache() {
  const file = SERVICE_WORKER;
  const source = readText(file);
  if (source === null) return;

  let result;
  try {
    result = await collectPrecachedRequests(source);
  } catch (cause) {
    error(`Could not run the service worker's install step: ${cause.message}`, { file });
    return;
  }
  if (!result.hasInstallListener) {
    warning('No install listener found, so nothing is cached for offline use.', { file });
    return;
  }
  if (result.requests.length === 0) {
    warning('The install step caches no files.', { file });
    return;
  }

  const seen = new Set();
  const repeats = new Map();
  const swUrl = new URL(file, SITE_ROOT).href;
  for (const request of result.requests) {
    const url = typeof request === 'string' ? request : request?.url;
    const repeat = repeats.get(url) ?? 0;
    repeats.set(url, repeat + 1);
    const at = { file, line: typeof url === 'string' ? lineOf(source, [`'${url}'`, `"${url}"`, `\`${url}\``], repeat) : undefined };
    if (typeof url !== 'string') {
      error(`Cannot read the URL of a cached request: ${String(request)}.`, at);
      continue;
    }
    const target = urlToFile(url, swUrl);
    if (target.problem) {
      error(`Offline file ${JSON.stringify(url)} ${target.problem}.`, at);
      continue;
    }
    // cache.addAll() rejects the whole batch when a URL repeats.
    if (seen.has(target.href)) error(`Offline file ${JSON.stringify(url)} is listed twice; cache.addAll() would fail.`, at);
    seen.add(target.href);
    if (fileExists(target.file)) {
      console.log(`  ok  ${url} -> ${target.file}`);
    } else {
      error(`Offline file ${JSON.stringify(url)} needs ${target.file}, which does not exist. cache.addAll() would fail and the service worker would not install.`, at);
    }
  }
}

// ---------------------------------------------------------------------------

const CHECKS = {
  syntax: ['JavaScript syntax (app.js, sw.js)', checkSyntax],
  json: ['sounds.json and manifest.webmanifest are valid', checkJson],
  sounds: ['sounds.json matches sounds/', checkSoundsSync],
  precache: ['service worker offline files exist', checkPrecache]
};

const requested = process.argv.slice(2);
const unknown = requested.filter((name) => !(name in CHECKS));
if (unknown.length > 0) {
  console.error(`Unknown check: ${unknown.join(', ')}. Available: ${Object.keys(CHECKS).join(', ')}.`);
  process.exit(2);
}

for (const name of requested.length > 0 ? requested : Object.keys(CHECKS)) {
  const [title, run] = CHECKS[name];
  const before = counts.error;
  console.log(`\n> ${title}`);
  await run();
  console.log(counts.error === before ? '  passed' : `  failed with ${counts.error - before} error(s)`);
}

console.log(`\n${counts.error} error(s), ${counts.warning} warning(s).`);
process.exitCode = counts.error > 0 ? 1 : 0;
