import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const local = path => new URL('../' + path, import.meta.url);
const report = JSON.parse(readFileSync(local('delphi-history.json'), 'utf8'));
if (existsSync(local('delphi-pairs.json'))) report.exploration=JSON.parse(readFileSync(local('delphi-pairs.json'),'utf8'));
const data = JSON.stringify(report).replaceAll('<', '\\u003c');
const page = readFileSync(local('history.html'), 'utf8').replace('/*DATA*/null', () => data);
writeFileSync(local('index.html'), page);
