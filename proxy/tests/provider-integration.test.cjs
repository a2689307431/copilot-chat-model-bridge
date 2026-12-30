#!/usr/bin/env node
// Copilot Chat Provider 的账号分组与取消请求行为。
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
const QODER_GROUP_PREFIX = 'Qoder';
${extractFn('selectWorkBuddyGroupModels')}
${extractFn('qoderGroupNameFor')}
${extractFn('checkinHeadline')}
module.exports = { selectWorkBuddyGroupModels, qoderGroupNameFor, checkinHeadline };
`;
const mod = { exports: {} };
new Function('module', code)(mod);
const { selectWorkBuddyGroupModels, qoderGroupNameFor, checkinHeadline } = mod.exports;
const models = [
  { id: 'cn-model', account_id: 'same-id', account_region: 'cn' },
  { id: 'global-model', account_id: 'same-id', account_region: 'global' },
  { id: 'legacy-model', account_id: 'legacy', account_region: '' },
  { id: 'media', account_id: 'same-id', account_region: 'cn', is_media: true },
];

ok('按账号 + 区域过滤模型', selectWorkBuddyGroupModels(models, 'same-id', 'cn').map((m) => m.id).join() === 'cn-model');
ok('过期账号分组返回空，不混入其它账号', selectWorkBuddyGroupModels(models, 'missing', 'cn').length === 0);
ok('同账号跨区模型不串组', selectWorkBuddyGroupModels(models, 'same-id', 'global').map((m) => m.id).join() === 'global-model');
ok('旧分组缺少区域时仍兼容账号匹配', selectWorkBuddyGroupModels(models, 'legacy', 'cn').map((m) => m.id).join() === 'legacy-model');
ok('单独登录国内版时也标注国内', qoderGroupNameFor({ id: 'cn-1', name: 'nick', region: 'cn' }) === 'Qoder · 国内 · nick');
ok('单独登录国际版时标注国际', qoderGroupNameFor({ id: 'intl-1', name: 'nick', region: 'intl' }) === 'Qoder · 国际 · nick');

ok('Qoder-only 签到摘要明确标注 Qoder',
  checkinHeadline([{ platform: 'qoder' }], [{ platform: 'qoder', credit: 100 }], [], [])
    === 'Qoder：签到成功 1 个账号，+100 积分');
ok('WorkBuddy-only 签到摘要保留 WorkBuddy',
  checkinHeadline([{ platform: 'workbuddy' }], [{ platform: 'workbuddy', credit: 20 }], [], [])
    === 'WorkBuddy：签到成功 1 个账号，+20 积分');
ok('跨平台签到摘要明确列出两个平台',
  checkinHeadline(
    [{ platform: 'workbuddy' }, { platform: 'qoder' }],
    [{ platform: 'workbuddy', credit: 20 }, { platform: 'qoder', credit: 100 }],
    [],
    [],
  ) === 'WorkBuddy + Qoder：签到成功 2 个账号，+120 积分');

const workbuddy = source.slice(source.indexOf('class WorkBuddyProvider'), source.indexOf('class QoderProvider'));
const qoder = source.slice(source.indexOf('class QoderProvider'), source.indexOf('function qoderNormRegion'));
ok('WorkBuddy / Qoder 请求都在发起网络请求前处理已取消状态',
  [workbuddy, qoder].every((block) => block.includes('if (token?.isCancellationRequested) return;')
    && block.includes('if (token.isCancellationRequested) ac.abort();')));

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
