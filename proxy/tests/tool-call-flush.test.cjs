#!/usr/bin/env node
// Provider 流结束时的 tool call 收尾逻辑。
const fs = require('node:fs');

let pass = 0;
let fail = 0;
const ok = (name, condition) => {
  (condition ? pass++ : fail++);
  console.log(`  ${condition ? '✓' : '✗'} ${name}`);
};

const src = fs.readFileSync('extension.js', 'utf8');
const start = src.indexOf('function flushPendingToolCalls');
if (start < 0) throw new Error('找不到 flushPendingToolCalls');
let depth = 0;
let end = -1;
for (let i = src.indexOf('{', start); i < src.length; i++) {
  if (src[i] === '{') depth++;
  else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
}
if (end < 0) throw new Error('flushPendingToolCalls 未闭合');

const code = `
class LanguageModelToolCallPart {
  constructor(callId, name, input) { Object.assign(this, { callId, name, input }); }
}
const vscode = { LanguageModelToolCallPart };
${src.slice(start, end)}
module.exports = { flushPendingToolCalls };
`;
const mod = { exports: {} };
new Function('module', code)(mod);

const reported = [];
const pending = new Map([
  [0, { id: 'call-a', name: 'readFile', args: '{"path":"a.js"}' }],
  [1, { id: 'call-b', name: 'search', args: '{bad json' }],
]);
mod.exports.flushPendingToolCalls(pending, { report: (part) => reported.push(part) });

ok('flush 会上报累积的所有工具调用', reported.length === 2);
ok('合法参数会解析成对象', reported[0]?.input?.path === 'a.js');
ok('不完整 JSON 会保留原始参数便于诊断', reported[1]?.input?._raw === '{bad json');
ok('flush 后清空 pending map', pending.size === 0);
ok('WorkBuddy 与 Qoder 都有 finish_reason 和流结束两条 flush 路径',
  (src.match(/flushPendingToolCalls\(pendingToolCalls, progress\)/g) || []).length >= 4);

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
