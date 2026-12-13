const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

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
  const m = s.match(/^data:([^;]+);base64,(.+)$/);
  if (m) {
    return { mime: m[1], buffer: Buffer.from(m[2], 'base64') };
  }
  return { mime: fallbackMime, buffer: Buffer.from(s, 'base64') };
}

function sanitizeName(name) {
  return String(name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
}

/**
 * Upload a media asset to Amazon S3 using AWS Signature V4 (when configured),
 * or save locally under public/uploads/media/{folder}/ as fallback.
 */
async function uploadMedia({ dataUrl, folder = 'general', fileName = 'asset.bin', mimeType, s3Config = {} }) {
  const parsed = parseDataUrl(dataUrl, mimeType);
  const mime = mimeType || parsed.mime || 'application/octet-stream';
  const ext = path.extname(fileName) || (mime.includes('png') ? '.png' : mime.includes('jpeg') || mime.includes('jpg') ? '.jpg' : mime.includes('pdf') ? '.pdf' : '');
  const baseName = sanitizeName(path.basename(fileName, path.extname(fileName)) || 'file');
  const objectKey = `${sanitizeName(folder)}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${baseName}${ext}`;

  const bucket = s3Config.bucket || process.env.AWS_S3_BUCKET || '';
  const region = s3Config.region || process.env.AWS_REGION || 'us-east-1';
  const accessKey = s3Config.access_key || process.env.AWS_ACCESS_KEY_ID || '';
  const secretKey = s3Config.secret_key || process.env.AWS_SECRET_ACCESS_KEY || '';
  const customEndpoint = s3Config.endpoint || process.env.AWS_S3_ENDPOINT || '';
  const publicBase = s3Config.public_url || process.env.AWS_S3_PUBLIC_URL || '';

  if (bucket && accessKey && secretKey) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const host = customEndpoint
      ? new URL(customEndpoint).host
      : `${bucket}.s3.${region}.amazonaws.com`;
    const canonicalUri = customEndpoint ? `/${bucket}/${objectKey}` : `/${objectKey}`;
    const targetUrl = customEndpoint
      ? `${customEndpoint.replace(/\/+$/, '')}/${bucket}/${objectKey}`
      : `https://${host}/${objectKey}`;

    const payloadHash = sha256Hex(parsed.buffer);
    const canonicalHeaders = `content-type:${mime}\nhost:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = ['PUT', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(Buffer.from(canonicalRequest, 'utf8'))].join('\n');
    const signingKey = getSigningKey(secretKey, dateStamp, region, 's3');
    const signature = hmacHex(signingKey, stringToSign);
    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const res = await fetch(targetUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': mime,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
        'Authorization': authorization
      },
      body: parsed.buffer
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Amazon S3 upload failed (${res.status}): ${errText.slice(0, 200)}`);
    }

    const url = publicBase ? `${publicBase.replace(/\/+$/, '')}/${objectKey}` : targetUrl;
    return { url, key: objectKey, provider: 'aws-s3', mime };
  }

  // Fallback local storage under public/uploads/media/...
  const localDir = path.join(__dirname, '..', 'public', 'uploads', 'media', sanitizeName(folder));
  fs.mkdirSync(localDir, { recursive: true });
  const localFile = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${baseName}${ext}`;
  fs.writeFileSync(path.join(localDir, localFile), parsed.buffer);
  return {
    url: `/uploads/media/${sanitizeName(folder)}/${localFile}`,
    key: objectKey,
    provider: 'local-storage',
    mime
  };
}

module.exports = { uploadMedia };
