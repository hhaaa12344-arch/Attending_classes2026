'use strict';
const fs = require('node:fs/promises');
const { Telegram } = require('telegraf');
const { boundedTelegram } = require('./backups');

// Dedicated document transport: use sized multipart bodies, not legacy chunked streams.
// The backup edit and the private admin Markdown export never block the global reply queue.
function createBackupTelegram(token, { fetchImpl = globalThis.fetch, timeoutMs = 600000 } = {}) {
  const telegram = new Telegram(token);
  const original = telegram.callApi.bind(telegram);
  telegram.callApi = async (method, payload, options = {}) => {
    const isBackup=method==='editMessageMedia'&&payload?.media?.type==='document'&&typeof payload.media.media?.source==='string';
    const isBuffer=method==='sendDocument'&&Buffer.isBuffer(payload?.document?.source);
    if(!isBackup&&!isBuffer)return original(method,payload,options);
    const document=isBackup?payload.media.media:payload.document;
    const size=isBackup?(await fs.stat(document.source)).size:document.source.length;
    if(size>49*1024*1024)throw Error(isBackup?'النسخة المضغوطة تجاوزت حد رفع تليجرام؛ بقيت النسخة السابقة محفوظة.':'حجم الملف تجاوز حد رفع تليجرام.');
    const bytes=isBackup?await fs.readFile(document.source):document.source;
    const form=new FormData();
    for(const [key,value] of Object.entries(payload)){
      if(value==null||(!isBackup&&key==='document'))continue;
      form.set(key,isBackup&&key==='media'?JSON.stringify({...value,media:'attach://backup_document'}):
        typeof value==='object'?JSON.stringify(value):String(value));
    }
    form.set(isBackup?'backup_document':'document',new Blob([bytes],{type:isBackup?'application/gzip':'text/markdown; charset=utf-8'}),
      document.filename||(isBackup?'backup.json.gz':'document.md'));
    let response, data;
    try {
      response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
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
