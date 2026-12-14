import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto';

// RFC 8291 Web Push framing with a single final RFC 8188 record.
function encryptNotificationReference(deviceKeys, notificationId) {
  const receiver = Buffer.from(deviceKeys.p256dh, 'base64url');
  const sender = createECDH('prime256v1');
  const senderPublicKey = sender.generateKeys();
  const sharedSecret = sender.computeSecret(receiver);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), receiver, senderPublicKey]);
  const inputKey = hkdfSync('sha256', sharedSecret, Buffer.from(deviceKeys.auth, 'base64url'), keyInfo, 32);
  const salt = randomBytes(16);
  const contentKey = hkdfSync('sha256', inputKey, salt, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdfSync('sha256', inputKey, salt, 'Content-Encoding: nonce\0', 12);
  const cipher = createCipheriv('aes-128-gcm', Buffer.from(contentKey), Buffer.from(nonce));
  const plaintext = Buffer.concat([Buffer.from(notificationId), Buffer.from([2])]);
  const header = Buffer.alloc(21);
  salt.copy(header);
  header.writeUInt32BE(4096, 16);
  header[20] = senderPublicKey.length;
  return Buffer.concat([header, senderPublicKey, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

export function pushRequest(key, device, notificationId, now) {
  const endpoint = new URL(device.endpoint);
  const jwtPart = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = `${jwtPart({ typ: 'JWT', alg: 'ES256' })}.${jwtPart({ aud: endpoint.origin,
    exp: Math.floor(now.getTime()/1000)+3600, sub: device.contact })}`;
  const signature = sign('sha256', Buffer.from(token), { key: createPrivateKey({ key: key.privateKey, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }).toString('base64url');
  const headers = { Authorization: `vapid t=${token}.${signature}, k=${key.publicKey}`, TTL: '3600' };
  const body = device.keys
    ? encryptNotificationReference(JSON.parse(device.keys), notificationId) : undefined;
  if (body) {
    headers['Content-Encoding'] = 'aes128gcm';
    headers['Content-Type'] = 'application/octet-stream';
  }
  return { method: 'POST', headers, body, signal: AbortSignal.timeout(10000), redirect: 'error' };
}

