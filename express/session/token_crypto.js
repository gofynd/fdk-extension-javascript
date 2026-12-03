'use strict';
const crypto = require('crypto');
const {
    TOKEN_ENCRYPTION_OPTION,
    TOKEN_ENCRYPTION_ALGORITHM,
    TOKEN_ENCRYPTION_KEY_BYTES,
    TOKEN_ENCRYPTION_IV_BYTES,
    TOKEN_ENCRYPTION_TAG_BYTES,
    TOKEN_ENCRYPTION_KEY_ID,
    ENCRYPTED_VALUE_PREFIX,
    ENCRYPTED_TOKEN_FIELDS,
} = require('../constants');

const isEncrypted = (value) => typeof value === 'string' && value.startsWith(ENCRYPTED_VALUE_PREFIX);

/**
 * AES-256-GCM encryption for the credentials stored in a session.
 * Stored format: enc:v1:<keyId>:<iv>:<authTag>:<ciphertext>  (parts are base64)
 * The session id is bound to the ciphertext (GCM AAD), so a token copied into
 * another row will not decrypt.
 */
class TokenCrypto {
    /**
     * @param {string} key - standard base64 of a 32 byte key, as printed by `openssl rand -base64 32`.
     */
    constructor(key) {
        const text = typeof key === 'string' ? key.trim() : '';
        const buf = Buffer.from(text, 'base64');
        // Buffer.from silently skips characters that are not base64 (quotes, spaces, symbols).
        // Re-encoding and comparing accepts only the canonical form, so a damaged key is not accepted.
        if (buf.length !== TOKEN_ENCRYPTION_KEY_BYTES || buf.toString('base64') !== text) {
            throw new Error(`${TOKEN_ENCRYPTION_OPTION} must be standard base64 of ${TOKEN_ENCRYPTION_KEY_BYTES} bytes, exactly as printed by: openssl rand -base64 ${TOKEN_ENCRYPTION_KEY_BYTES}`);
        }
        this.keys = new Map([[TOKEN_ENCRYPTION_KEY_ID, buf]]);
        this.activeId = TOKEN_ENCRYPTION_KEY_ID;
    }

    encryptValue(value, aad) {
        if (!value || typeof value !== 'string' || isEncrypted(value)) {
            return value;
        }
        const iv = crypto.randomBytes(TOKEN_ENCRYPTION_IV_BYTES);
        const cipher = crypto.createCipheriv(TOKEN_ENCRYPTION_ALGORITHM, this.keys.get(this.activeId), iv, {
            authTagLength: TOKEN_ENCRYPTION_TAG_BYTES,
        });
        cipher.setAAD(Buffer.from(String(aad)));
        const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
        const parts = [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64'));
        return `${ENCRYPTED_VALUE_PREFIX}${this.activeId}:${parts.join(':')}`;
    }

    decryptValue(value, aad) {
        if (!isEncrypted(value)) {
            return value; // value saved before encryption was enabled
        }
        const [keyId, iv, tag, data] = value.slice(ENCRYPTED_VALUE_PREFIX.length).split(':');
        const key = this.keys.get(keyId);
        if (!key) {
            throw new Error(`Stored token was encrypted with unknown key id "${keyId}"`);
        }
        try {
            const ivBuf = Buffer.from(iv, 'base64');
            const tagBuf = Buffer.from(tag, 'base64');
            // a shortened tag is much easier to forge, so anything but the full length is refused
            if (ivBuf.length !== TOKEN_ENCRYPTION_IV_BYTES || tagBuf.length !== TOKEN_ENCRYPTION_TAG_BYTES) {
                throw new Error('unexpected iv or tag length');
            }
            const decipher = crypto.createDecipheriv(TOKEN_ENCRYPTION_ALGORITHM, key, ivBuf, {
                authTagLength: TOKEN_ENCRYPTION_TAG_BYTES,
            });
            decipher.setAAD(Buffer.from(String(aad)));
            decipher.setAuthTag(tagBuf);
            return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
        } catch (err) {
            throw new Error('Failed to decrypt stored token: wrong key or data was modified');
        }
    }

    /** Returns a copy of the session data with the token fields encrypted. */
    protect(data, sessionId) {
        const out = { ...data };
        ENCRYPTED_TOKEN_FIELDS.forEach((f) => { if (f in out) out[f] = this.encryptValue(out[f], sessionId); });
        return out;
    }

    /** Returns a copy of the stored session data with the token fields decrypted. */
    reveal(data, sessionId) {
        const out = { ...data };
        ENCRYPTED_TOKEN_FIELDS.forEach((f) => { if (f in out) out[f] = this.decryptValue(out[f], sessionId); });
        return out;
    }
}

/** Throws if stored data holds encrypted tokens but no keys are configured. */
function assertNotEncrypted(data) {
    if (ENCRYPTED_TOKEN_FIELDS.some((f) => isEncrypted(data[f]))) {
        throw new Error(`Stored session tokens are encrypted but "${TOKEN_ENCRYPTION_OPTION}" is not configured`);
    }
}

module.exports = { TokenCrypto, assertNotEncrypted };
