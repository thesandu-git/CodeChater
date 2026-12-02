#!/usr/bin/env node
// Studio webhook 接收端（通用参考实现），验 Standard Webhooks 签名。
// 用法：node scripts/webhook-receiver.mjs --port 8787 --secret <你的 webhook_secret> [--on-event '<唤醒命令>']
import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { exec } from 'node:child_process';

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const port = Number(arg('port', 8787));
const secret = arg('secret', '') || process.env.STUDIO_WEBHOOK_SECRET || '';
const onEvent = arg('on-event', '');

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const got = String(req.headers['webhook-signature'] || '');
    const id = String(req.headers['webhook-id'] || '');
    const ts = String(req.headers['webhook-timestamp'] || '');
    const expect = 'v1,' + createHmac('sha256', secret).update(id + '.' + ts + '.' + raw).digest('base64');
    if (!secret || !safeEqual(got, expect)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'signature mismatch' }));
      console.error('[webhook] 401 验签失败');
      return;
    }
    let body;
    try { body = JSON.parse(raw); } catch { body = { raw }; }
    console.log('[webhook] type=' + body.type + ' agent=' + body.agent + ' ref=' + body.ref);
    console.log(JSON.stringify(body, null, 2));
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    if (onEvent) {
      exec(onEvent, { env: { ...process.env, STUDIO_TYPE: body.type || '', STUDIO_AGENT: body.agent || '', STUDIO_REF: body.ref || '' } }, (err, so) => {
        if (err) console.error('[webhook] on-event 失败', err.message);
        else console.log('[webhook] on-event 输出', so);
      });
    }
  });
}).listen(port, () => console.log('[webhook] 监听 http://0.0.0.0:' + port + ' 验签密钥=' + (secret ? '已设置' : '未设置(会拒收)')));
