#!/usr/bin/env node
/**
 * Qoder 账号存储（proxy/qoder/store.mjs）的离线单测。
 *
 * 用临时目录当 WB_VAULT_DIR，完全在本机跑 —— 不碰真实 vault。
 *
 *   node proxy/tests/qoder-store.test.cjs
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-store-test-'));
  process.env.WB_VAULT_DIR = tmp;

  const storeUrl = pathToFileURL(path.join(__dirname, '..', 'qoder', 'store.mjs')).href;
  const store = await import(`${storeUrl}?t=${Date.now()}`);

  console.log('=== 初始为空 ===');
  ok('空 vault → 0 个账号', store.listAccounts().length === 0);
  ok('空 vault → 没有当前账号', store.getActiveAccount() === null);
  ok('getActiveId 为 null', store.getActiveId() === null);

  console.log('\n=== 新增 / 读取 / 更新 ===');
  const a1 = { id: 'cn:u1', userId: 'u1', name: '测试号', region: 'cn', authType: 'oauth', accessToken: 'dt-1', expiresAt: 1 };
  store.upsertAccount(a1);
  ok('新增后 1 个账号', store.listAccounts().length === 1);
  ok('第一个账号自动成为当前账号', store.getActiveId() === 'cn:u1');
  ok('getAccount 读得到', store.getAccount('cn:u1')?.name === '测试号');
  ok('getAccount 不存在 → null', store.getAccount('nope') === null);

  store.upsertAccount({ ...a1, name: '改名号', accessToken: 'dt-2' });
  ok('同一 id 是更新不是新增', store.listAccounts().length === 1 && store.getAccount('cn:u1').name === '改名号');
  ok('更新保留了 createdAt', typeof store.getAccount('cn:u1').createdAt === 'number');

  console.log('\n=== 多账号 / 切换 / 删除 ===');
  const a2 = { id: 'intl:u2', userId: 'u2', name: '国际号', region: 'intl', authType: 'pat', pat: 'pt-x', accessToken: 'jt-x' };
  store.upsertAccount(a2);
  ok('两个账号', store.listAccounts().length === 2);
  ok('当前仍是第一个', store.getActiveId() === 'cn:u1');
  ok('setActiveId 切换成功', store.setActiveId('intl:u2') === true && store.getActiveId() === 'intl:u2');
  ok('setActiveId 不存在 → false', store.setActiveId('nope') === false);
  ok('getActiveAccount 跟着切换', store.getActiveAccount()?.id === 'intl:u2');

  ok('removeAccount 能删掉', store.removeAccount('intl:u2') === true);
  ok('删掉当前账号 → 回退到第一个', store.getActiveId() === 'cn:u1');
  ok('重复删除返回 false', store.removeAccount('intl:u2') === false);
  ok('删完剩 1 个', store.listAccounts().length === 1);

  console.log('\n=== 落盘 ===');
  const file = path.join(tmp, 'qoder', 'accounts.json');
  ok('accounts.json 已写出', fs.existsSync(file));
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok('落盘内容是数组且 1 条', Array.isArray(persisted) && persisted.length === 1);
  ok('落盘内容 = 内存里的', persisted[0].id === 'cn:u1' && persisted[0].accessToken === 'dt-2');

  // 重新加载（清缓存 + 换一个 query 重新 import）应读回同一份
  store.resetCache();
  ok('resetCache 后仍从磁盘读回', store.listAccounts().length === 1 && store.getActiveId() === 'cn:u1');

  console.log('\n=== 损坏文件不崩 ===');
  fs.writeFileSync(file, '{not json', 'utf8');
  store.resetCache();
  ok('坏 JSON → 当空处理', store.listAccounts().length === 0);

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试脚本异常：', e);
  process.exit(1);
});
