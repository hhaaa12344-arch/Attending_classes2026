'use strict';
const fs = require('node:fs/promises');
const { Telegram } = require('telegraf');
const { boundedTelegram } = require('./backups');

// Use a sized multipart body for the verified backup instead of the legacy
// chunked multipart stream. Only the dedicated backup sender uses this path.
function createBackupTelegram(token, { fetchImpl = globalThis.fetch, timeoutMs = 600000 } = {}) {
  const telegram = new Telegram(token);
  const original = telegram.callApi.bind(telegram);
  telegram.callApi = async (method, payload, options = {}) => {
    const document = payload?.media?.media;
    if (method !== 'editMessageMedia' || payload?.media?.type !== 'document' || typeof document?.source !== 'string') {
      return original(method, payload, options);
    }
    const stat = await fs.stat(document.source);
    if (stat.size > 49 * 1024 * 1024) throw Error('النسخة المضغوطة تجاوزت حد رفع تليجرام؛ بقيت النسخة السابقة محفوظة.');
    const bytes = await fs.readFile(document.source);
    const form = new FormData();
    for (const [key, value] of Object.entries(payload)) {
      if (value == null) continue;
      form.set(key, key === 'media' ? JSON.stringify({ ...value, media: 'attach://backup_document' }) :
        typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
    form.set('backup_document', new Blob([bytes], { type: 'application/gzip' }), document.filename || 'backup.json.gz');
    let response, data;
    try {
      response = await fetchImpl(`https://api.telegram.org/bot${token}/editMessageMedia`, {
        method: 'POST', body: form, signal: options.signal, redirect: 'error'
      });
      data = await response.json();
    } catch (cause) {
      // Never retain a URL containing the bot token in errors or logs.
      throw Object.assign(Error('Backup upload transport failed'), {
        code: cause?.cause?.code || (typeof cause?.code === 'string' ? cause.code : cause?.name) || 'UPLOAD_NETWORK_ERROR'
      });
    }
    if (!response.ok || !data.ok) {
      throw Object.assign(Error('Backup upload rejected'), { response: {
        error_code: data.error_code || response.status,
        description: data.description || 'Upload rejected', parameters: data.parameters
      } });
    }
    return data.result;
  };
  return boundedTelegram(telegram, timeoutMs);
}
module.exports = { createBackupTelegram };
