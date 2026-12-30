#!/usr/bin/env node
// /health is unauthenticated for local process discovery, so keep its payload minimal.
const fs = require('node:fs');

let pass = 0;
let fail = 0;
const ok = (name, condition) => {
  (condition ? pass++ : fail++);
  console.log(`  ${condition ? '✓' : '✗'} ${name}`);
};

const source = fs.readFileSync('proxy/workbuddy-proxy.mjs', 'utf8');
const start = source.indexOf("if (p === '/health' || p === '/')");
const end = source.indexOf('// ── 测试钩子控制端点', start);
if (start < 0 || end < 0) throw new Error('找不到 /health 路由边界');
const healthRoute = source.slice(start, end);

ok('保留无账号名称的账号数量探活', healthRoute.includes('one.accounts = accts.length'));
ok('不返回账号名', !healthRoute.includes('accountNames'));
ok('不返回最近使用账号名', !healthRoute.includes('lastUsedAccount'));
ok('不返回凭据错误详情', !healthRoute.includes('String(e?.message || e)'));

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
