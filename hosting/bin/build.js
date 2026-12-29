#!/usr/bin/env node
'use strict';

// Puts the service in the folder layout that Amplify Hosting deploys.

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const out = path.join(root, '.amplify-hosting');
const compute = path.join(out, 'compute', 'default');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(compute, { recursive: true });
fs.cpSync(path.join(root, 'src'), compute, { recursive: true });
fs.cpSync(path.join(root, 'node_modules'), path.join(compute, 'node_modules'), { recursive: true });
fs.copyFileSync(path.join(root, 'package.json'), path.join(compute, 'package.json'));
fs.copyFileSync(path.join(root, 'deploy-manifest.json'), path.join(out, 'deploy-manifest.json'));

console.log('Built .amplify-hosting/');
