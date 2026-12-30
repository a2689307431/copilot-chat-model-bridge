#!/usr/bin/env node
/**
 * Qoder 流式响应的「信封解包」单测（`{statusCodeValue, body}` → 标准 OpenAI SSE）。
 *
 * 这是 Qoder 接入里最容易写错的纯逻辑：Qoder 的 SSE 外层是一个信封对象，
 * 内层 body 才是 OpenAI 的 chunk；而且 finish_reason 有时挂在 delta 上。
 * 这里用假的 Response 直接喂给 routes 的 `__test__` 函数，离线验证。
 *
 *   node proxy/tests/qoder-stream.test.cjs
 */

const path = require('node:path');
const { pathToFileURL } = require('node:url');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

function makeResponse(chunks) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function makeFakeRes() {
  const out = [];
  const r = { out, ended: false, write: (s) => { out.push(s); }, end: () => { r.ended = true; } };
  return r;
}

(async () => {
  const routesUrl = pathToFileURL(path.join(__dirname, '..', 'qoder', 'routes.mjs')).href;
  const { __test__ } = await import(routesUrl);
  const { normalizeInnerChunk, peekFirstFrame, pumpReplay, modelCatalogCandidates } = __test__;

  console.log('=== 模型目录必须绑定请求账号 ===');
  {
    const accounts = [{ id: 'a', name: '账号 A' }, { id: 'b', name: '账号 B' }];
    const selected = modelCatalogCandidates('b', accounts);
    ok('指定账号只返回自己的目录候选', selected.length === 1 && selected[0].id === 'b');
    ok('指定账号不存在时不退回其它账号', modelCatalogCandidates('missing', accounts).length === 0);
  }

  console.log('=== normalizeInnerChunk：finish_reason 从 delta 提到 choice 上 ===');
  {
    const c = normalizeInnerChunk({ choices: [{ index: 0, delta: { finish_reason: 'stop' } }] });
    ok('delta.finish_reason → choice.finish_reason', c.choices[0].finish_reason === 'stop');
    const c2 = normalizeInnerChunk({ choices: [{ index: 0, delta: { content: 'hi' } }] });
    ok('没有 finish_reason 时保持原样', c2.choices[0].finish_reason === undefined);
    const c3 = normalizeInnerChunk({ choices: [] });
    ok('choices 为空时不炸', Array.isArray(c3.choices) && c3.choices.length === 0);
    ok('null 原样返回', normalizeInnerChunk(null) === null);
  }

  console.log('\n=== peekFirstFrame + pumpReplay：正常信封流 ===');
  {
    const inner1 = JSON.stringify({ choices: [{ delta: { content: 'Hello' } }] });
    const inner2 = JSON.stringify({ choices: [{ delta: { content: ' 世界' } }] });
    const inner3 = JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } });
    const sse = [
      `data: ${JSON.stringify({ statusCodeValue: 200, body: inner1 })}\n\n`,
      `data: ${JSON.stringify({ statusCodeValue: 200, body: inner2 })}\n\n`,
      `data: ${JSON.stringify({ statusCodeValue: 200, body: inner3 })}\n\n`,
      'data: {"statusCodeValue":200,"body":"[DONE]"}\n\n',
    ];
    const decoder = new TextDecoder();
    const peek = await peekFirstFrame(makeResponse(sse), decoder);
    ok('首帧不是错误', peek.bad === false);
    const res = makeFakeRes();
    await pumpReplay(peek, decoder, res);
    const joined = res.out.join('');
    ok('包含第一段正文', joined.includes('Hello'), joined.slice(0, 120));
    ok('包含第二段正文（含中文）', joined.includes('世界'));
    ok('usage 帧被带出', joined.includes('"prompt_tokens":3'));
    ok('以 [DONE] 收尾', joined.trim().endsWith('data: [DONE]'));
    ok('行格式是 data: <json>\\n\\n', res.out[0].startsWith('data: {') && res.out[0].endsWith('\n\n'));
    ok('res.end 被调用', res.ended === true);
  }

  console.log('\n=== 首帧就是错误（statusCodeValue != 200）===');
  {
    const sse = [
      'data: ' + JSON.stringify({ statusCodeValue: 401, body: '{"code":103,"message":"login expired"}' }) + '\n\n',
    ];
    const peek = await peekFirstFrame(makeResponse(sse), new TextDecoder());
    ok('识别为错误', peek.bad === true);
    ok('状态码 = 401', peek.status === 401);
    ok('错误消息带出来', String(peek.message).includes('login expired'));
  }

  console.log('\n=== 没有外层信封的纯 OpenAI SSE 也能过（容错）===');
  {
    // 有些情况下 body 可能是普通 OpenAI chunk（不是信封）—— peek 应放行不报错
    const sse = ['data: ' + JSON.stringify({ choices: [{ delta: { content: 'x' } }] }) + '\n\n'];
    const peek = await peekFirstFrame(makeResponse(sse), new TextDecoder());
    ok('不把普通 chunk 当错误', peek.bad === false);
  }

  console.log('\n=== 流中途出错误帧 ===');
  {
    const inner1 = JSON.stringify({ choices: [{ delta: { content: 'part' } }] });
    const sse = [
      `data: ${JSON.stringify({ statusCodeValue: 200, body: inner1 })}\n\n`,
      'data: ' + JSON.stringify({ statusCodeValue: 500, body: '{"message":"boom"}' }) + '\n\n',
    ];
    const decoder = new TextDecoder();
    const peek = await peekFirstFrame(makeResponse(sse), decoder);
    const res = makeFakeRes();
    await pumpReplay(peek, decoder, res);
    const joined = res.out.join('');
    ok('前半正常输出', joined.includes('part'));
    ok('错误帧转成 error 对象', joined.includes('"error"') && joined.includes('boom'));
    ok('错误后不再继续（以 DONE 收尾）', joined.trim().endsWith('data: [DONE]'));
  }

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试脚本异常：', e);
  process.exit(1);
});
