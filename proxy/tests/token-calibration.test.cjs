#!/usr/bin/env node
// 在线 usage 对 provideTokenCount 的渐进校准逻辑。
const fs = require('node:fs');

let pass = 0;
let fail = 0;
const ok = (name, condition) => {
  (condition ? pass++ : fail++);
  console.log(`  ${condition ? '✓' : '✗'} ${name}`);
};

const source = fs.readFileSync('extension.js', 'utf8');
function extractFn(name) {
  const start = source.indexOf(`function ${name}`);
  if (start < 0) throw new Error(`找不到 ${name}`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`${name} 未闭合`);
}

const code = `
const vscode = {
  LanguageModelTextPart: class LanguageModelTextPart {
    constructor(value) { this.value = value; }
  },
  LanguageModelToolCallPart: class LanguageModelToolCallPart {},
  LanguageModelDataPart: class LanguageModelDataPart {
    constructor(data, mimeType) { this.data = data; this.mimeType = mimeType; }
  },
  LanguageModelToolResultPart: class LanguageModelToolResultPart {
    constructor(content) { this.content = content; }
  },
  LanguageModelThinkingPart: class LanguageModelThinkingPart {
    constructor(value) { this.value = value; }
  },
};
const tokenEstimateScales = new Map();
const USAGE_MIME = 'usage';
const log = () => {};
${[
  'estimateTokens',
  'safeJson',
  'estimateContentTokens',
  'isDataPart',
  'isThinkingPart',
  'containsImagePart',
  'toOpenAITools',
  'tokenEstimateScaleFor',
  'scaleTokenEstimate',
  'calibrateTokenEstimate',
].map(extractFn).join('\n')}
module.exports = {
  vscode, tokenEstimateScaleFor, scaleTokenEstimate, calibrateTokenEstimate,
};
`;
const mod = { exports: {} };
new Function('module', code)(mod);
const { vscode, tokenEstimateScaleFor, scaleTokenEstimate, calibrateTokenEstimate } = mod.exports;

ok('新平台从中性比例开始', tokenEstimateScaleFor('workbuddy') === 1);
const messages = [{
  content: [new vscode.LanguageModelTextPart('some english prompt')],
}];
const next = calibrateTokenEstimate('workbuddy', messages, [], { prompt_tokens: 12 });
ok('按真实 prompt usage 渐进校准', next > 1 && next < 2.5);
ok('校准比例影响后续 token 估算',
  scaleTokenEstimate(10, 'workbuddy') === Math.ceil(10 * next));
ok('无有效 usage 不更新',
  calibrateTokenEstimate('qoder', messages, [], {}) === 1);
const image = new vscode.LanguageModelDataPart(Uint8Array.from([1, 2]), 'image/png');
const beforeImage = tokenEstimateScaleFor('qoder');
ok('包含图片的请求不参与文本比例校准',
  calibrateTokenEstimate('qoder', [{ content: [image] }], [], { prompt_tokens: 100 }) === beforeImage);
const clamped = calibrateTokenEstimate('qoder', messages, [], { prompt_tokens: 100000 });
ok('单次离群 usage 不会把比例推过上限', clamped <= 2.5);

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
