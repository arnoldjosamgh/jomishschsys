const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const publicDnsResolver = new dns.Resolver();
publicDnsResolver.setServers(['1.1.1.1', '8.8.8.8']);

function ipv4LookupWithFallback(hostname, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = {};
  }
  const wantAll = Boolean(options && options.all);
  dns.lookup(hostname, { family: 4, all: wantAll }, (err, address, family) => {
    if (!err && address && (!Array.isArray(address) || address.length > 0)) {
      return cb(null, address, wantAll ? undefined : 4);
    }
    publicDnsResolver.resolve4(hostname, (rErr, addrs) => {
      if (rErr || !addrs || addrs.length === 0) {
        return cb(err || rErr);
      }
      if (wantAll) {
        return cb(null, addrs.map(a => ({ address: a, family: 4 })));
      }
      return cb(null, addrs[0], 4);
    });
  });
}

function s3HttpRequest(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === 'http:' ? http : https;
    const reqHeaders = { ...headers };
    if (Buffer.isBuffer(body) && reqHeaders['Content-Length'] === undefined && reqHeaders['content-length'] === undefined) {
      reqHeaders['Content-Length'] = body.length;
    }
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        method,
        headers: reqHeaders,
        family: 4,
        lookup: ipv4LookupWithFallback,
        servername: u.hostname,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const status = res.statusCode || 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: res.headers,
            buffer,
            text: () => buffer.toString('utf8')
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`Storage request timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const SYSTEM_STORAGE_ROOT = path.join(__dirname, '..', 'data', 'system_storage');

function hmac(key, str) {
  return crypto.createHmac('sha256', key).update(str, 'utf8').digest();
}

function hmacHex(key, str) {
  return crypto.createHmac('sha256', key).update(str, 'utf8').digest('hex');
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function getSigningKey(secretKey, dateStamp, region, service) {
  const kDate = hmac('AWS4' + secretKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

function parseDataUrl(dataUrlOrRaw, fallbackMime = 'application/octet-stream') {
  const s = String(dataUrlOrRaw || '');
  const m = s.match(/^data:([^;]+);base64,(.+)$/s);
  if (m) {
    return { mime: m[1], buffer: Buffer.from(m[2], 'base64'), base64: m[2] };
  }
  const buf = Buffer.from(s, 'base64');
  return { mime: fallbackMime, buffer: buf, base64: buf.toString('base64') };
}

function sanitizeName(name) {
  return String(name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function inferExt(fileName, mime) {
  const ext = path.extname(String(fileName || ''));
  if (ext) return ext.toLowerCase();
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return '.png';
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
  if (m.includes('webp')) return '.webp';
  if (m.includes('gif')) return '.gif';
  if (m.includes('svg')) return '.svg';
  if (m.includes('pdf')) return '.pdf';
  if (m.includes('epub')) return '.epub';
  if (m.includes('wordprocessingml')) return '.docx';
  if (m.includes('msword')) return '.doc';
  if (m.includes('plain')) return '.txt';
  return '.bin';
}

function getLocalCachePath(tenantPrefix, assetKey) {
  const safeTenant = sanitizeName((tenantPrefix || 'TSCH').toUpperCase());
  const safeKey = sanitizeName(assetKey);
  return path.join(SYSTEM_STORAGE_ROOT, safeTenant, safeKey);
}

/**
 * Resolve Cloudflare R2 or AWS S3 runtime config from tenant s3Config or environment vars.
 * Supports R2_* env vars as well as AWS_S3_* env vars.
 */
function resolveS3RuntimeConfig(s3Config = {}) {
  const hasSchoolBucket = Boolean(String(s3Config.bucket || '').trim());
  const hasSchoolAccess = Boolean(String(s3Config.access_key || '').trim());
  const bucket = String(s3Config.bucket || process.env.R2_BUCKET || process.env.AWS_S3_BUCKET || '').trim();
  const accountId = String(s3Config.account_id || process.env.R2_ACCOUNT_ID || '').trim();
  const accessKey = String(s3Config.access_key || process.env.R2_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || '').trim();
  const rawSecret = (hasSchoolBucket || hasSchoolAccess) ? s3Config.secret_key : '';
  const secretKey = String(rawSecret || process.env.R2_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || '').trim();
  const publicBase = String(s3Config.public_url || process.env.R2_PUBLIC_URL || process.env.AWS_S3_PUBLIC_URL || '').trim();

  let customEndpoint = String(s3Config.endpoint || process.env.R2_ENDPOINT || process.env.AWS_S3_ENDPOINT || '').trim();
  if (customEndpoint && !/^https?:\/\//i.test(customEndpoint)) {
    customEndpoint = `https://${customEndpoint}`;
  }
  if (!customEndpoint && accountId) {
    customEndpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  }
  // Strip accidental trailing /bucket from R2 endpoints if pasted from Cloudflare dashboard
  if (customEndpoint && customEndpoint.includes('r2.cloudflarestorage.com')) {
    try {
      const u = new URL(customEndpoint);
      customEndpoint = `${u.protocol}//${u.host}`;
    } catch (e) {}
  }

  const isR2 = Boolean(accountId || customEndpoint.includes('r2.cloudflarestorage.com'));
  const isB2 = customEndpoint.includes('backblazeb2.com');
  const isSupabase = customEndpoint.includes('supabase.co');
  let region = String(s3Config.region || process.env.R2_REGION || process.env.AWS_REGION || (isR2 ? 'auto' : 'us-east-1')).trim();
  if (isR2 && (!region || region === 'us-east-1')) {
    region = 'auto';
  }
  if (isB2 && (!region || region === 'auto' || region === 'us-east-1')) {
    const b2Match = customEndpoint.match(/s3\.([a-z0-9-]+)\.backblazeb2\.com/i);
    if (b2Match) region = b2Match[1];
  }

  const provider = isR2 ? 'cloudflare-r2' : (isB2 ? 'backblaze-b2' : (isSupabase ? 'supabase-s3' : 'aws-s3'));

  return {
    configured: Boolean(bucket && accessKey && secretKey),
    isR2,
    isB2,
    provider,
    bucket,
    accountId,
    region,
    accessKey,
    secretKey,
    customEndpoint,
    publicBase
  };
}

function buildSigV4Headers({ method, cfg, objectKey, payloadBuffer = Buffer.alloc(0), contentType = '' }) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const cleanObjKey = String(objectKey || '').replace(/^\/+/, '');
  const host = cfg.customEndpoint
    ? new URL(cfg.customEndpoint).host
    : `${cfg.bucket}.s3.${cfg.region}.amazonaws.com`;
  const canonicalUri = cfg.customEndpoint ? `/${cfg.bucket}/${cleanObjKey}` : `/${cleanObjKey}`;
  const targetUrl = cfg.customEndpoint
    ? `${cfg.customEndpoint.replace(/\/+$/, '')}/${cfg.bucket}/${cleanObjKey}`
    : `https://${host}/${cleanObjKey}`;

  const payloadHash = sha256Hex(payloadBuffer);
  const headerEntries = [];
  if (contentType) headerEntries.push(['content-type', contentType]);
  headerEntries.push(['host', host]);
  headerEntries.push(['x-amz-content-sha256', payloadHash]);
  headerEntries.push(['x-amz-date', amzDate]);
  headerEntries.sort((a, b) => a[0].localeCompare(b[0]));

  const canonicalHeaders = headerEntries.map(([k, v]) => `${k}:${v}\n`).join('');
  const signedHeaders = headerEntries.map(([k]) => k).join(';');
  const canonicalRequest = [method.toUpperCase(), canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(Buffer.from(canonicalRequest, 'utf8'))].join('\n');
  const signingKey = getSigningKey(cfg.secretKey, dateStamp, cfg.region, 's3');
  const signature = hmacHex(signingKey, stringToSign);
  const authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    'Authorization': authorization
  };
  if (contentType) headers['Content-Type'] = contentType;
  return { targetUrl, headers };
}

/**
 * Unified System Storage:
 * 1) Uploads to Cloudflare R2 (Free Tier) / Amazon S3 when configured.
 *    - If public_url (`r2.dev` or custom domain) is set, stores direct CDN link.
 *    - If no public_url is set (private R2 bucket), serves transparently via `/api/media/{tenant}/{assetKey}` signed GET!
 * 2) Otherwise persists in tenant Postgres/SQLite `media_assets` table + caches on local disk.
 */
async function uploadMedia({
  dataUrl,
  buffer,
  folder = 'general',
  fileName = 'asset.bin',
  mimeType,
  s3Config = {},
  tenantPrefix = 'TSCH',
  db = null,
  uploadedBy = 'Staff'
}) {
  let fileBuffer;
  let mime;
  let base64Str;

  if (Buffer.isBuffer(buffer)) {
    fileBuffer = buffer;
    mime = mimeType || 'application/octet-stream';
    base64Str = fileBuffer.toString('base64');
  } else {
    const parsed = parseDataUrl(dataUrl, mimeType);
    fileBuffer = parsed.buffer;
    mime = mimeType || parsed.mime || 'application/octet-stream';
    base64Str = parsed.base64;
  }

  const safeFolder = sanitizeName(folder || 'general');
  const ext = inferExt(fileName, mime);
  const baseName = sanitizeName(path.basename(String(fileName || 'file'), path.extname(String(fileName || ''))) || 'file').slice(0, 48);
  const uniqueName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${baseName}${ext}`;
  const assetKey = `${safeFolder}_${uniqueName}`;
  const s3ObjectKey = `${safeFolder}/${uniqueName}`;
  const tenant = sanitizeName((tenantPrefix || 'TSCH').toUpperCase());

  const cfg = resolveS3RuntimeConfig(s3Config);

  if (cfg.configured) {
    const { targetUrl, headers } = buildSigV4Headers({
      method: 'PUT',
      cfg,
      objectKey: s3ObjectKey,
      payloadBuffer: fileBuffer,
      contentType: mime
    });

    const res = await s3HttpRequest(targetUrl, { method: 'PUT', headers, body: fileBuffer });
    if (!res.ok) {
      const errText = res.text();
      throw new Error(`${cfg.provider} upload failed (${res.status}): ${errText.slice(0, 200)}`);
    }

    const publicUrl = cfg.publicBase ? `${cfg.publicBase.replace(/\/+$/, '')}/${s3ObjectKey}` : '';
    const proxyUrl = `/api/media/${encodeURIComponent(tenant)}/${encodeURIComponent(assetKey)}`;
    const storedExternalUrl = publicUrl || s3ObjectKey;

    if (db) {
      await new Promise((resolve) => {
        db.run(
          `INSERT INTO media_assets (asset_key, folder, file_name, mime_type, size_bytes, data_base64, storage_provider, external_url, uploaded_by)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)
           ON CONFLICT (asset_key) DO NOTHING`,
          [assetKey, safeFolder, sanitizeName(fileName), mime, fileBuffer.length, cfg.provider, storedExternalUrl, uploadedBy],
          () => resolve()
        );
      });
    }

    return {
      url: publicUrl || (db ? proxyUrl : targetUrl),
      key: assetKey,
      object_key: s3ObjectKey,
      provider: cfg.provider,
      mime,
      size_bytes: fileBuffer.length
    };
  }

  // Write local disk cache for zero-latency serving
  try {
    const cacheFile = getLocalCachePath(tenant, assetKey);
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, fileBuffer);
  } catch (e) {}

  if (db) {
    const apiUrl = `/api/media/${encodeURIComponent(tenant)}/${encodeURIComponent(assetKey)}`;
    const persisted = await new Promise((resolve) => {
      db.run(
        `INSERT INTO media_assets (asset_key, folder, file_name, mime_type, size_bytes, data_base64, storage_provider, external_url, uploaded_by)
         VALUES (?, ?, ?, ?, ?, ?, 'system-db', ?, ?)`,
        [assetKey, safeFolder, sanitizeName(fileName), mime, fileBuffer.length, base64Str, apiUrl, uploadedBy],
        function (err) {
          resolve(!err);
        }
      );
    });
    if (persisted) {
      return { url: apiUrl, key: assetKey, provider: 'system-db', mime, size_bytes: fileBuffer.length };
    }
  }

  // Legacy local fallback when called without tenant DB context
  const localDir = path.join(__dirname, '..', 'public', 'uploads', 'media', safeFolder);
  fs.mkdirSync(localDir, { recursive: true });
  fs.writeFileSync(path.join(localDir, uniqueName), fileBuffer);
  return {
    url: `/uploads/media/${safeFolder}/${uniqueName}`,
    key: assetKey,
    provider: 'local-storage',
    mime,
    size_bytes: fileBuffer.length
  };
}

/**
 * Resolve & return binary buffer for `/api/media/:tenant/:key`.
 * Reads from tenant `media_assets` (Cloudflare R2 private signed GET, S3 redirect, disk cache, or DB backup).
 */
async function readSystemMedia({ db, asyncLocalStorage, tenantPrefix, assetKey, s3Config = null }) {
  const safeTenant = sanitizeName((tenantPrefix || 'TSCH').toUpperCase());
  const schemaName = 't_' + safeTenant.toLowerCase();
  const safeKey = sanitizeName(assetKey);
  const cacheFile = getLocalCachePath(safeTenant, safeKey);

  const row = await new Promise((resolve) => {
    asyncLocalStorage.run(schemaName, () => {
      db.get(
        `SELECT asset_key, folder, file_name, mime_type, size_bytes, data_base64, storage_provider, external_url
         FROM media_assets WHERE asset_key = ? LIMIT 1`,
        [safeKey],
        (err, r) => resolve(err ? null : r)
      );
    });
  });

  if (!row) return null;

  if (row.storage_provider && !['system-db', 'local-storage'].includes(row.storage_provider)) {
    const extVal = String(row.external_url || '');
    if (extVal.startsWith('http://') || extVal.startsWith('https://')) {
      return { redirectUrl: extVal, fileName: row.file_name, mimeType: row.mime_type };
    }

    // Private R2 / S3 bucket -> fetch with SigV4 signed GET
    let tenantS3 = s3Config;
    if (!tenantS3) {
      tenantS3 = await new Promise((resolve) => {
        asyncLocalStorage.run(schemaName, () => {
          db.get(`SELECT setting_value FROM app_settings WHERE setting_key = 's3_config' LIMIT 1`, [], (e, r) => {
            let parsed = {};
            try { if (r && r.setting_value) parsed = JSON.parse(r.setting_value); } catch (ex) {}
            resolve(parsed);
          });
        });
      });
    }
    const cfg = resolveS3RuntimeConfig(tenantS3 || {});
    if (cfg.configured) {
      const objKey = extVal || row.asset_key.replace('_', '/');
      const { targetUrl, headers } = buildSigV4Headers({ method: 'GET', cfg, objectKey: objKey });
      const resp = await s3HttpRequest(targetUrl, { method: 'GET', headers });
      if (resp.ok) {
        return { buffer: resp.buffer, mimeType: row.mime_type || resp.headers['content-type'] || 'application/octet-stream', fileName: row.file_name || safeKey };
      }
    }
  }

  if (fs.existsSync(cacheFile)) {
    try {
      const buffer = fs.readFileSync(cacheFile);
      return { buffer, mimeType: row.mime_type || 'application/octet-stream', fileName: row.file_name || safeKey };
    } catch (e) {}
  }

  if (row.data_base64) {
    const buffer = Buffer.from(row.data_base64, 'base64');
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, buffer);
    } catch (e) {}
    return { buffer, mimeType: row.mime_type || 'application/octet-stream', fileName: row.file_name || safeKey };
  }

  return null;
}

async function deleteRemoteMedia({ s3Config = {}, assetKey, externalUrl, storageProvider }) {
  if (!storageProvider || ['system-db', 'local-storage'].includes(storageProvider)) return;
  const cfg = resolveS3RuntimeConfig(s3Config);
  if (!cfg.configured) return;
  let objKey = String(externalUrl || '');
  if (objKey.startsWith('http://') || objKey.startsWith('https://')) {
    try {
      objKey = new URL(objKey).pathname.replace(/^\/+/, '');
      if (cfg.customEndpoint && objKey.startsWith(cfg.bucket + '/')) {
        objKey = objKey.slice(cfg.bucket.length + 1);
      }
    } catch (e) {
      objKey = '';
    }
  }
  if (!objKey && assetKey) objKey = String(assetKey).replace('_', '/');
  if (!objKey) return;
  try {
    const { targetUrl, headers } = buildSigV4Headers({ method: 'DELETE', cfg, objectKey: objKey });
    await s3HttpRequest(targetUrl, { method: 'DELETE', headers });
  } catch (e) {}
}

async function testS3Connection({ s3Config = {} }) {
  const cfg = resolveS3RuntimeConfig(s3Config);
  if (!cfg.configured) {
    return { ok: false, error: 'Enter Bucket Name, Access Key ID, Secret Key (and Account ID or Endpoint for Cloudflare R2 / Backblaze B2).' };
  }
  const probeKey = `_health/probe-${Date.now()}.txt`;
  const probeBuf = Buffer.from('jomish-storage-ok', 'utf8');
  const putReq = buildSigV4Headers({ method: 'PUT', cfg, objectKey: probeKey, payloadBuffer: probeBuf, contentType: 'text/plain' });
  const putResp = await s3HttpRequest(putReq.targetUrl, { method: 'PUT', headers: putReq.headers, body: probeBuf });
  if (!putResp.ok) {
    const errText = putResp.text();
    return { ok: false, provider: cfg.provider, status: putResp.status, error: errText.slice(0, 220) || `HTTP ${putResp.status}` };
  }
  const delReq = buildSigV4Headers({ method: 'DELETE', cfg, objectKey: probeKey });
  await s3HttpRequest(delReq.targetUrl, { method: 'DELETE', headers: delReq.headers }).catch(() => {});
  return {
    ok: true,
    provider: cfg.provider,
    bucket: cfg.bucket,
    region: cfg.region,
    endpoint: cfg.customEndpoint || `https://${cfg.bucket}.s3.${cfg.region}.amazonaws.com`,
    public_mode: cfg.publicBase ? 'Public CDN URL' : 'Private Bucket (Signed /api/media Proxy)'
  };
}

function deleteLocalCache(tenantPrefix, assetKey) {
  try {
    const p = getLocalCachePath(tenantPrefix, assetKey);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (e) {}
}

module.exports = {
  uploadMedia,
  readSystemMedia,
  deleteRemoteMedia,
  deleteLocalCache,
  resolveS3RuntimeConfig,
  testS3Connection
};
