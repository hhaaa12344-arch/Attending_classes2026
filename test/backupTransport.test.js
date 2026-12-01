'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { createBackupTelegram } = require('../backupTransport');

test('backup upload: complete sized multipart, same message and exact gzip bytes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-upload-'));
  const file = path.join(dir, 'backup.json.gz');
  const bytes = zlib.gzipSync(Buffer.from('بيانات اختبار 👋'.repeat(10000)));
  await fs.writeFile(file, bytes);
  let received;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    received = { headers: req.headers, bytes: Buffer.concat(chunks) };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, result: { message_id: 123, document: { file_id: 'confirmed' } } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const telegram = createBackupTelegram('test-token', { fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.telegram.org/bottest-token/editMessageMedia');
      assert.equal(init.redirect, 'error');
      return fetch(`http://127.0.0.1:${server.address().port}`, init);
    } });
    const result = await telegram.editMessageMedia(42, 123, undefined, {
      type: 'document', media: { source: file, filename: 'backup.json.gz' }, caption: 'نسخة اختبار'
    });
    assert.equal(result.document.file_id, 'confirmed');
    assert.equal(Number(received.headers['content-length']), received.bytes.length);
    assert.equal(received.headers['transfer-encoding'], undefined);
    const form = await new Response(received.bytes, { headers: { 'content-type': received.headers['content-type'] } }).formData();
    assert.equal(form.get('chat_id'), '42'); assert.equal(form.get('message_id'), '123');
    assert.deepEqual(JSON.parse(form.get('media')), { type: 'document', media: 'attach://backup_document', caption: 'نسخة اختبار' });
    assert.deepEqual(Buffer.from(await form.get('backup_document').arrayBuffer()), bytes);
    await telegram.abortPending();
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('backup upload: Telegram retry details survive, network URLs and tokens do not', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-upload-errors-'));
  const file = path.join(dir, 'backup.gz'); await fs.writeFile(file, 'test');
  try {
    const media = { type: 'document', media: { source: file } };
    const limited = createBackupTelegram('secret-token', { fetchImpl: async () => ({ ok: false, status: 429,
      json: async () => ({ ok: false, error_code: 429, description: 'Too many requests', parameters: { retry_after: 90 } }) }) });
    await assert.rejects(limited.editMessageMedia(42, 123, undefined, media), error => error.response.error_code === 429 && error.response.parameters.retry_after === 90);
    const broken = createBackupTelegram('secret-token', { fetchImpl: async () => {
      throw Object.assign(Error('https://api.telegram.org/botsecret-token/upload'), { cause: { code: 'ECONNRESET' } });
    } });
    await assert.rejects(broken.editMessageMedia(42, 123, undefined, media), error => {
      assert.equal(error.code, 'ECONNRESET'); assert.ok(!String(error.stack).includes('secret-token')); return true;
    });
    let entered;
    const ready = new Promise(resolve => { entered = resolve; });
    const blocked = createBackupTelegram('secret-token', { fetchImpl: async (_, { signal }) => {
      entered(); return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { name: 'AbortError' })), { once: true }));
    } });
    const request = blocked.editMessageMedia(42, 123, undefined, media);
    await ready; blocked.abortPending();
    await assert.rejects(request, error => error.code === 'AbortError');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
