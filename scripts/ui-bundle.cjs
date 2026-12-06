#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT_DIR = path.resolve(__dirname, '..');
const UI_DIR = path.join(ROOT_DIR, 'internal/httpserver/static/ui');
const UI_SRC_DIR = path.join(UI_DIR, 'src');
const LEGACY_APP_JS = path.join(UI_DIR, 'app.js');
const MAX_MODULE_LINES = 3500;

function compareLex(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function listAppJSModules(srcDir = UI_SRC_DIR) {
  if (!fs.existsSync(srcDir)) return [];
  return fs
    .readdirSync(srcDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => entry.name)
    .sort(compareLex);
}

function readAppJSSource({ srcDir = UI_SRC_DIR, legacyPath = LEGACY_APP_JS } = {}) {
  const modules = listAppJSModules(srcDir);
  if (modules.length > 0) {
    return modules
      .map((name) => fs.readFileSync(path.join(srcDir, name), 'utf8'))
      .join('\n');
  }
  return fs.readFileSync(legacyPath, 'utf8');
}

function countLines(text) {
  if (!text) return 0;
  const normalized = text.replace(/\r\n/g, '\n');
  return normalized.endsWith('\n')
    ? normalized.slice(0, -1).split('\n').length
    : normalized.split('\n').length;
}

function checkAppJSBundle({
  srcDir = UI_SRC_DIR,
  legacyPath = LEGACY_APP_JS,
  maxLines = MAX_MODULE_LINES,
} = {}) {
  const modules = listAppJSModules(srcDir);
  if (modules.length === 0) {
    throw new Error(`No UI source modules found in ${srcDir}`);
  }
  if (fs.existsSync(legacyPath)) {
    throw new Error(`Legacy monolithic file still exists: ${legacyPath}`);
  }
  const stats = [];
  const parts = [];
  for (const name of modules) {
    const filePath = path.join(srcDir, name);
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = countLines(content);
    if (lines > maxLines) {
      throw new Error(`UI module ${name} has ${lines} lines (limit: ${maxLines})`);
    }
    stats.push({ name, lines, bytes: Buffer.byteLength(content, 'utf8') });
    parts.push(content);
  }
  const combined = parts.join('\n');
  new vm.Script(combined, { filename: 'app.js' });
  return {
    modules: stats,
    totalLines: countLines(combined),
    totalBytes: Buffer.byteLength(combined, 'utf8'),
  };
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--check')) {
    try {
      const report = checkAppJSBundle();
      for (const mod of report.modules) {
        console.log(`${mod.name}: ${mod.lines} lines`);
      }
      console.log(`OK: ${report.modules.length} modules, ${report.totalLines} combined lines, syntax valid (max ${MAX_MODULE_LINES} lines/file).`);
    } catch (err) {
      console.error(`ERROR: ${err.message}`);
      process.exit(1);
    }
  } else if (args.has('--print')) {
    process.stdout.write(readAppJSSource());
  } else {
    console.log('Usage: node scripts/ui-bundle.cjs [--check | --print]');
  }
}

module.exports = {
  UI_DIR,
  UI_SRC_DIR,
  LEGACY_APP_JS,
  MAX_MODULE_LINES,
  listAppJSModules,
  readAppJSSource,
  checkAppJSBundle,
};
