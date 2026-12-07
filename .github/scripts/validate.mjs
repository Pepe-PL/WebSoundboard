#!/usr/bin/env node
// Static checks for WebSoundboard. No dependencies: needs Node 18 or newer.
//
//   node .github/scripts/validate.mjs           run every check
//   node .github/scripts/validate.mjs <check>   run some: syntax formats json html sounds audio precache
//
// SOUNDS_SYNC_SEVERITY=warning reports a sounds.json / sounds/ mismatch as a
// warning instead of an error. CI uses it on pushes to main, where the
// "Generate sounds manifest" workflow regenerates sounds.json right after.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP_SCRIPT = 'app.js';
const SERVICE_WORKER = 'sw.js';
const SCRIPTS = [APP_SCRIPT, SERVICE_WORKER];
const INDEX_HTML = 'index.html';
const SOUNDS_DIR = 'sounds';
const SOUNDS_MANIFEST = 'sounds.json';
const WEB_MANIFEST = 'manifest.webmanifest';
const GENERATOR_WORKFLOW = '.github/workflows/generate-sounds.yml';
const VALIDATOR = '.github/scripts/validate.mjs';
const LARGE_SOUND_BYTES = 2 * 1024 * 1024;

// Must list the same extensions as SUPPORTED_EXTENSIONS in app.js and the
// mimeTypes map in generate-sounds.yml; the "formats" check enforces it.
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
// Check: app.js, generate-sounds.yml and this script support the same formats

const normaliseExtension = (extension) => extension.trim().toLowerCase().replace(/^\./, '');

// Reads one list of supported formats. Returns { file, line, types } where
// types maps extension (lower case, no dot) to its MIME type, or null when
// the list has no MIME types.
function readFormatList(file, pattern, readEntries, description) {
  const source = readText(file);
  if (source === null) return null;
  const match = source.match(pattern);
  const entries = match ? readEntries(match[1]) : [];
  if (entries.length === 0) {
    error(`Cannot find ${description}. If it moved or changed shape, update the "formats" check in ${VALIDATOR}.`, { file });
    return null;
  }
  return { file, line: lineColumnAt(source, match.index).line, types: new Map(entries) };
}

function checkFormats() {
  const lists = [
    readFormatList(
      APP_SCRIPT,
      /SUPPORTED_EXTENSIONS\s*=\s*new Set\(\s*\[([^\]]*)\]\s*\)/,
      (body) => [...body.matchAll(/(['"`])(.*?)\1/g)].map(([, , extension]) => [normaliseExtension(extension), null]),
      'SUPPORTED_EXTENSIONS = new Set([...])'
    ),
    readFormatList(
      GENERATOR_WORKFLOW,
      /mimeTypes\s*=\s*\{([^}]*)\}/,
      (body) => [...body.matchAll(/(['"])(.*?)\1\s*:\s*(['"])(.*?)\3/g)].map(([, , extension, , type]) => [normaliseExtension(extension), type]),
      'the mimeTypes = { ... } map'
    ),
    { file: VALIDATOR, line: lineOf(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8'), 'const AUDIO_TYPES'), types: new Map(Object.entries(AUDIO_TYPES).map(([extension, type]) => [normaliseExtension(extension), type])) }
  ];
  if (lists.includes(null)) return;

  const all = [...new Set(lists.flatMap((list) => [...list.types.keys()]))].sort();
  let consistent = true;
  for (const list of lists) {
    const lacking = all.filter((extension) => !list.types.has(extension));
    if (lacking.length === 0) continue;
    consistent = false;
    const others = lists.filter((other) => other !== list && lacking.some((extension) => other.types.has(extension))).map((other) => other.file);
    error(`Supported formats differ: this list lacks ${lacking.join(', ')}, which ${others.join(' and ')} support${others.length === 1 ? 's' : ''}. Keep the lists in ${lists.map((other) => other.file).join(', ')} the same.`, { file: list.file, line: list.line });
  }

  // The generator writes these MIME types into sounds.json, and the "json"
  // check compares them with AUDIO_TYPES.
  const [, generator, validator] = lists;
  for (const extension of all) {
    const written = generator.types.get(extension);
    const expected = validator.types.get(extension);
    if (written && expected && written !== expected) {
      consistent = false;
      error(`MIME type for .${extension} differs: ${generator.file} writes "${written}", ${validator.file} expects "${expected}".`, { file: generator.file, line: generator.line });
    }
  }
  if (consistent) console.log(`  ${lists.map((list) => list.file).join(', ')} all support: ${all.join(', ')}.`);
}

// ---------------------------------------------------------------------------
// Check: local files referenced by index.html exist

function decodeEntities(value) {
  return value
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function checkHtml() {
  const file = INDEX_HTML;
  const source = readText(file);
  if (source === null) return;
  // Blank out comments but keep their line breaks, so line numbers stay right.
  const html = source.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));
  const pageUrl = new URL(file, SITE_ROOT).href;
  let checked = 0;

  for (const tag of html.matchAll(/<[a-z][\w-]*(?:"[^"]*"|'[^']*'|[^'">])*>/gi)) {
    for (const attribute of tag[0].matchAll(/\s(src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
      const name = attribute[1].toLowerCase();
      const value = decodeEntities(attribute[2] ?? attribute[3] ?? attribute[4]).trim();
      const at = { file, line: lineColumnAt(source, tag.index + attribute.index + 1).line };
      // External links, data: and javascript: URLs, and same-page anchors.
      if (value === '' || value.startsWith('#') || value.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(value)) continue;
      checked += 1;
      const target = urlToFile(value, pageUrl);
      if (target.problem) {
        const hint = value.startsWith('/') ? ' On GitHub Pages the site lives under /<repo>/, so use a relative path such as "./file".' : '';
        error(`${name}="${value}" ${target.problem}.${hint}`, at);
      } else if (fileExists(target.file)) {
        console.log(`  ok  ${name}="${value}" -> ${target.file}`);
      } else {
        error(`${name}="${value}" needs ${target.file}, which does not exist.`, at);
      }
    }
  }
  if (checked === 0) warning('Found no local src or href references.', { file });
}

// ---------------------------------------------------------------------------
// Check: audio file contents match their extension; size and name warnings

function startsWithText(bytes, text, offset = 0) {
  return bytes.length >= offset + text.length && bytes.toString('latin1', offset, offset + text.length) === text;
}

// MPEG-1/2/2.5 audio frame header (what MP3 data starts with) with the
// reserved version, layer, bitrate and sample-rate values ruled out.
function isMpegAudioFrame(bytes) {
  return bytes.length >= 4
    && bytes[0] === 0xFF
    && (bytes[1] & 0xE0) === 0xE0
    && ((bytes[1] >> 3) & 0x03) !== 0x01
    && ((bytes[1] >> 1) & 0x03) !== 0x00
    && (bytes[2] >> 4) !== 0x0F
    && ((bytes[2] >> 2) & 0x03) !== 0x03;
}

const CONTENT_KINDS = {
  id3: ['an ID3 tag (MP3)', (bytes) => startsWithText(bytes, 'ID3')],
  mpeg: ['an MPEG audio frame (MP3)', isMpegAudioFrame],
  adts: ['an AAC (ADTS) frame', (bytes) => bytes.length >= 2 && bytes[0] === 0xFF && (bytes[1] & 0xF6) === 0xF0],
  adif: ['AAC (ADIF)', (bytes) => startsWithText(bytes, 'ADIF')],
  wav: ['WAV (RIFF/WAVE)', (bytes) => startsWithText(bytes, 'RIFF') && startsWithText(bytes, 'WAVE', 8)],
  ogg: ['Ogg (OggS)', (bytes) => startsWithText(bytes, 'OggS')],
  mp4: ['MP4/M4A (ftyp)', (bytes) => startsWithText(bytes, 'ftyp', 4)],
  flac: ['FLAC', (bytes) => startsWithText(bytes, 'fLaC')],
  webm: ['WebM/Matroska', (bytes) => bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1A45DFA3],
  lfs: ['a Git LFS pointer instead of the audio', (bytes) => startsWithText(bytes, 'version https://git-lfs')],
  html: ['an HTML page', (bytes) => /^\s*</.test(bytes.toString('latin1').replace(/^\xEF\xBB\xBF/, ''))]
};

// What a file with each extension may start with.
const EXPECTED_KINDS = {
  '.mp3': ['id3', 'mpeg'],
  '.aac': ['adts', 'adif', 'id3'],
  '.wav': ['wav'],
  '.ogg': ['ogg'],
  '.oga': ['ogg'],
  '.m4a': ['mp4']
};

function detectContent(bytes) {
  return Object.keys(CONTENT_KINDS).find((kind) => CONTENT_KINDS[kind][1](bytes));
}

function readHead(file, length) {
  const handle = fs.openSync(path.join(ROOT, file), 'r');
  try {
    const bytes = Buffer.alloc(length);
    return bytes.subarray(0, fs.readSync(handle, bytes, 0, length, 0));
  } finally {
    fs.closeSync(handle);
  }
}

function formatMegabytes(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function checkAudio() {
  let entries;
  try {
    entries = fs.readdirSync(path.join(ROOT, SOUNDS_DIR), { withFileTypes: true });
  } catch {
    error(`The ${SOUNDS_DIR}/ directory is missing.`, { file: SOUNDS_DIR });
    return;
  }
  let checked = 0;
  for (const entry of entries.sort((first, second) => first.name.localeCompare(second.name))) {
    if (!entry.isFile()) continue;
    const relative = `${SOUNDS_DIR}/${entry.name}`;
    const at = { file: relative };

    const { name: base, ext } = path.parse(entry.name);
    if (/^\s/.test(entry.name) || /\s$/.test(entry.name) || /\s$/.test(base)) {
      const problems = [
        /^\s/.test(entry.name) && 'starts with a space',
        /\s$/.test(entry.name) && 'ends with a space',
        /\s$/.test(base) && !/\s$/.test(entry.name) && 'has a space just before the extension'
      ].filter(Boolean).join(' and ');
      const windows = /\s$/.test(entry.name) ? ' Windows cannot check out a file whose name ends with a space.' : '';
      warning(`File name ${JSON.stringify(entry.name)} ${problems}, which is easy to miss.${windows} Consider renaming it to ${JSON.stringify(base.trim() + ext.trim())}.`, at);
    }

    const { size } = fs.statSync(path.join(ROOT, relative));
    if (size > LARGE_SOUND_BYTES) {
      warning(`${relative} is ${formatMegabytes(size)}, over the ${formatMegabytes(LARGE_SOUND_BYTES)} guideline. The service worker stores every played sound for offline use, so large files take up a lot of space on phones. Consider trimming or re-encoding it.`, at);
    }

    const expected = EXPECTED_KINDS[ext.toLowerCase()];
    if (!expected) {
      if (AUDIO_TYPES[ext.toLowerCase()]) notice(`No header check is defined for ${ext} files.`, at);
      continue;
    }
    checked += 1;
    if (size === 0) {
      error(`${relative} is empty.`, at);
      continue;
    }
    const kind = detectContent(readHead(relative, 64));
    if (expected.includes(kind)) continue;
    const wanted = expected.map((name) => CONTENT_KINDS[name][0]).join(' or ');
    const found = kind ? `it looks like ${CONTENT_KINDS[kind][0]}` : 'its first bytes match no known audio format';
    error(`${relative} should start with ${wanted}, but ${found}. The file is damaged or has the wrong extension.`, at);
  }
  if (checked > 0) console.log(`  Checked headers of ${checked} audio file(s).`);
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
  formats: ['supported audio formats match in app.js, generate-sounds.yml and validate.mjs', checkFormats],
  json: ['sounds.json and manifest.webmanifest are valid', checkJson],
  html: ['local files referenced by index.html exist', checkHtml],
  sounds: ['sounds.json matches sounds/', checkSoundsSync],
  audio: ['audio files: headers match extensions, size, names', checkAudio],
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
