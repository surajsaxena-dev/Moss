/**
 * Turn the main code of the hardened app into V8 bytecode, in the main
 * process of the same Electron that runs the app (the bytecode fits only that
 * V8). scripts/harden.mjs runs it: electron bytecode.cjs <main.cjs> <main.jsc>
 * Each function is compiled now (no lazy compile), so the bytecode needs no source.
 */
const { app } = require('electron');
const { readFileSync, writeFileSync } = require('node:fs');
const Module = require('node:module');
const v8 = require('node:v8');
const vm = require('node:vm');

v8.setFlagsFromString('--no-lazy');
v8.setFlagsFromString('--no-flush-bytecode');

const [input, output] = process.argv.slice(process.argv.indexOf(__filename) + 1);
const script = new vm.Script(Module.wrap(readFileSync(input, 'utf8')), { filename: 'main.js' });
writeFileSync(output, script.createCachedData());
app.exit(0);
