#!/usr/bin/env node
/**
 * Qoder 协议层（lib/qoder/*）的离线单测。
 *
 * 这一层是从 9router 移植的协议快照：COSY 签名、WAF 绕过 body 编码、端点常量。
 * 改坏了不会报错，只会「请求被上游拒 / 被 WAF 拦」—— 所以用离线测试钉住形状。
 *
 *   node proxy/tests/qoder-protocol.test.cjs
 */

const crypto = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

const LIB = path.join(__dirname, '..', '..', 'lib', 'qoder');
const imp = (f) => import(pathToFileURL(path.join(LIB, f)).href);

(async () => {
  const constants = await imp('constants.js');
  const encoding = await imp('encoding.js');
  const cosy = await imp('cosy.js');

  console.log('=== 端点常量（双区） ===');
  ok('CN chat host = gateway.qoder.com.cn',
    constants.qoderRegionBases('cn').chat === 'https://gateway.qoder.com.cn',
    constants.qoderRegionBases('cn').chat);
  ok('intl chat host = api3.qoder.sh',
    constants.qoderRegionBases('intl').chat === 'https://api3.qoder.sh');
  ok('CN openapi = openapi.qoder.com.cn',
    constants.qoderOpenApiBase('cn') === 'https://openapi.qoder.com.cn');
  ok('intl openapi = openapi.qoder.sh',
    constants.qoderOpenApiBase('intl') === 'https://openapi.qoder.sh');
  ok('未知区域兜底 intl',
    constants.qoderOpenApiBase('nope') === 'https://openapi.qoder.sh');
  ok('设备码轮询路径', constants.qoderDeviceTokenUrl('cn').endsWith('/api/v1/deviceToken/poll'));
  ok('用户信息路径', constants.qoderUserInfoUrl('cn').endsWith('/api/v1/userinfo'));
  ok('额度路径', constants.qoderQuotaUsageUrl('cn').endsWith('/api/v2/quota/usage'));
  ok('PAT 交换路径', constants.qoderJobTokenExchangeUrl('cn').endsWith('/api/v1/jobToken/exchange'));
  const chatUrl = constants.qoderChatUrl('cn');
  ok('chat URL 带 FetchKeys/AgentId 参数',
    chatUrl.includes('/algo/api/v2/service/pro/sse/agent_chat_generation?') &&
    chatUrl.includes('FetchKeys=llm_model_result') && chatUrl.includes('AgentId=agent_common'));
  ok('chat URL &Encode=1 版本', constants.qoderChatUrlEncoded('cn').endsWith('&Encode=1'));
  ok('模型目录路径', constants.qoderModelListUrl('cn').endsWith('/algo/api/v2/model/list'));
  ok('CN 推理 base：单一网关（jt 也走同一个）',
    constants.qoderInferenceBase({ accessToken: 'jt-abc' }, 'cn') === 'https://gateway.qoder.com.cn');
  ok('intl：jt- 必须走 api2',
    constants.qoderInferenceBase({ accessToken: 'jt-abc' }, 'intl') === 'https://api2.qoder.sh');
  ok('intl：dt- 走 api3',
    constants.qoderInferenceBase({ accessToken: 'dt-abc' }, 'intl') === 'https://api3.qoder.sh');
  ok('RSA 公钥是 PEM', /^-----BEGIN PUBLIC KEY-----/.test(constants.QODER_RSA_PUBLIC_KEY));
  ok('openapi 候选（CN）：主 openapi.qoder.com.cn，回退 gateway',
    constants.qoderOpenApiCandidates('cn')[0] === 'https://openapi.qoder.com.cn' &&
    constants.qoderOpenApiCandidates('cn')[1] === 'https://gateway.qoder.com.cn');
  ok('openapi 候选（intl）：主 api.qoder.sh，回退 openapi.qoder.sh',
    constants.qoderOpenApiCandidates('intl')[0] === 'https://api.qoder.sh' &&
    constants.qoderOpenApiCandidates('intl')[1] === 'https://openapi.qoder.sh');
  ok('Sonus/Cantus 静态 model_config 兜底存在',
    constants.getQoderStaticModelConfig('smodel')?.display_name === 'Sonus' &&
    constants.getQoderStaticModelConfig('nosuch') === null);

  console.log('\n=== body 编码（WAF 绕过） ===');
  const samples = ['', '{}', '{"a":1}', '你好，Qoder！', 'x'.repeat(1000), 'a'.repeat(37) + '中文'.repeat(13)];
  let roundOk = true;
  let alphabetOk = true;
  for (const s of samples) {
    const enc = encoding.qoderEncodeBody(Buffer.from(s, 'utf8'));
    const dec = encoding.qoderDecodeBody(enc);
    if (dec.toString('utf8') !== s) { roundOk = false; console.log('    roundtrip 失败:', JSON.stringify(s).slice(0, 40)); }
    if (/[+/=]/.test(enc)) alphabetOk = false; // 标准 base64 的字符不该残留
  }
  ok('encode → decode 往返一致（6 组样本）', roundOk);
  ok('编码输出不含标准 base64 字符（+ / =）', alphabetOk);
  ok('空输入 → 空输出', encoding.qoderEncodeBody('') === '');
  ok('非 ASCII 字节按 latin1 输出', /^[\x20-\x7e]*$/.test(encoding.qoderEncodeBody('{"x":"中文"}')));

  console.log('\n=== COSY 签名 ===');
  const payloadB64 = 'eyJ2ZXJzaW9uIjoidjEifQ==';
  const cosyKey = 'KEY';
  const timestamp = '1700000000';
  const body = '{"hello":"world"}';
  const sigPath = '/api/v2/model/list';
  const expect = crypto.createHash('md5')
    .update(Buffer.from(`${payloadB64}\n${cosyKey}\n${timestamp}\n${body}\n${sigPath}`, 'latin1'))
    .digest('hex');
  const got = cosy.computeCosySignature({ payloadB64, cosyKey, timestamp, body, sigPath });
  ok('签名字符串格式：md5(payload\\nkey\\nts\\nbody\\npath)', got === expect, got);
  ok('签名是 32 位 hex', /^[0-9a-f]{32}$/.test(got));
  const gotEmpty = cosy.computeCosySignature({ payloadB64, cosyKey, timestamp, body: '', sigPath });
  ok('空 body 也能签', /^[0-9a-f]{32}$/.test(gotEmpty) && gotEmpty !== got);

  console.log('\n=== buildCosyHeaders ===');
  const creds = { userId: 'u-test', authToken: 'dt-test', name: 'n', email: 'e@x.y', machineId: 'm-1' };
  const headers = cosy.buildCosyHeaders('{}', 'https://gateway.qoder.com.cn/algo/api/v2/model/list', creds);
  const must = ['Authorization', 'Cosy-Key', 'Cosy-User', 'Cosy-Date', 'Cosy-Version',
    'Cosy-Machineid', 'Cosy-Machinetoken', 'Cosy-Machinetype', 'Cosy-Machineos',
    'Cosy-Clienttype', 'Cosy-Clientip', 'Cosy-Bodyhash', 'Cosy-Bodylength',
    'Cosy-Sigpath', 'Cosy-Data-Policy', 'Cosy-Organization-Id', 'Cosy-Organization-Tags',
    'Login-Version', 'X-Request-Id'];
  const missing = must.filter((h) => !(h in headers));
  ok('全部 19 个必需头都在', missing.length === 0, missing.join(','));
  ok('Authorization 形如 Bearer COSY.<payload>.<sig>',
    /^Bearer COSY\.[A-Za-z0-9+/=]+\.[0-9a-f]{32}$/.test(headers.Authorization));
  ok('Cosy-User = userId', headers['Cosy-User'] === 'u-test');
  ok('Cosy-Machineid 用传入的（不会每次变）', headers['Cosy-Machineid'] === 'm-1');
  ok('Cosy-Sigpath 去掉 /algo 前缀', headers['Cosy-Sigpath'] === '/api/v2/model/list');
  ok('Cosy-Bodylength = 2', headers['Cosy-Bodylength'] === '2');
  ok('Cosy-Bodyhash = md5("{}")',
    headers['Cosy-Bodyhash'] === crypto.createHash('md5').update('{}').digest('hex'));
  ok('Cosy-Machinetoken = machineId（qodercli 约定）',
    headers['Cosy-Machinetoken'] === headers['Cosy-Machineid']);
  ok('Cosy-Version = 1.0.0', headers['Cosy-Version'] === '1.0.0');
  ok('Cosy-Clienttype = 5', headers['Cosy-Clienttype'] === '5');
  ok('Cosy-Date 是秒级时间戳', /^\d{10}$/.test(headers['Cosy-Date']));
  ok('payload 能 base64 解出 JSON 且含 info/cosyVersion',
    (() => {
      const p = headers.Authorization.split(' ')[1].split('.')[1];
      const j = JSON.parse(Buffer.from(p, 'base64').toString('utf8'));
      return j.version === 'v1' && typeof j.info === 'string' && j.cosyVersion === '1.0.0' && j.requestId;
    })());
  ok('Cosy-Key 是 RSA 密文（base64，长度 128 字节的 172 字符）',
    Buffer.from(headers['Cosy-Key'], 'base64').length === 128);
  ok('无 userId 时抛错', (() => {
    try { cosy.buildCosyHeaders('', 'https://x/y', { authToken: 't' }); return false; } catch { return true; }
  })());
  ok('无 authToken 时抛错', (() => {
    try { cosy.buildCosyHeaders('', 'https://x/y', { userId: 'u' }); return false; } catch { return true; }
  })());

  console.log('\n=== machine id 派生 ===');
  const d1 = cosy.deriveMachineId('user-1');
  const d2 = cosy.deriveMachineId('user-1');
  ok('同 seed 稳定', d1 === d2);
  ok('不同 seed 不同', d1 !== cosy.deriveMachineId('user-2'));
  ok('形如 UUID', /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(d1), d1);
  ok('generateMachineId 也是 UUID',
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(cosy.generateMachineId()));

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试脚本异常：', e);
  process.exit(1);
});
