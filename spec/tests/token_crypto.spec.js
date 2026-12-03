'use strict';

const crypto = require('crypto');
const { TokenCrypto, assertNotEncrypted } = require('../../express/session/token_crypto');

const newKey = () => crypto.randomBytes(32).toString('base64');
const SID = 'session-1';

// change the first character of one ':' separated part (3 = iv, 4 = tag, 5 = ciphertext)
function tamper(value, part) {
    const parts = value.split(':');
    parts[part] = (parts[part][0] === 'A' ? 'B' : 'A') + parts[part].slice(1);
    return parts.join(':');
}

describe('TokenCrypto', () => {
    let tc;

    beforeEach(() => {
        tc = new TokenCrypto(newKey());
    });

    describe('key', () => {
        it('accepts a base64 key of 32 bytes', () => {
            expect(() => new TokenCrypto(newKey())).not.toThrow();
        });

        it('rejects anything else', () => {
            const bad = [
                undefined, null, '', 'abc', 12345, {}, [], true,
                crypto.randomBytes(16).toString('base64'),
                crypto.randomBytes(31).toString('base64'),
                crypto.randomBytes(33).toString('base64'),
                crypto.randomBytes(64).toString('base64'),
            ];
            bad.forEach((key) => {
                expect(() => new TokenCrypto(key)).toThrowError(/token_encryption_key/);
            });
        });

        it('rejects a key string that is damaged, even when the rest still decodes to 32 bytes', () => {
            const good = newKey(); // 44 characters, ends with one "="
            const damaged = {
                'wrapped in quotes': `"${good}"`,
                'wrapped in single quotes': `'${good}'`,
                'a stray symbol inside': `${good.slice(0, 10)}!${good.slice(10)}`,
                'a stray space inside': `${good.slice(0, 10)} ${good.slice(10)}`,
                'a newline inside': `${good.slice(0, 10)}\n${good.slice(10)}`,
                'a trailing symbol': `${good}!`,
                'a variable name left in front': `TOKEN_ENCRYPTION_KEY=${good}`,
                'no = padding': good.replace(/=+$/, ''),
                'extra = padding': `${good}=`,
                'url-safe characters': good.replace(/\+/g, '-').replace(/\//g, '_'),
                'hex instead of base64': crypto.randomBytes(32).toString('hex'),
            };
            // make sure the url-safe case really differs from the good key
            const urlSafe = crypto.randomBytes(32).toString('base64');
            damaged['url-safe, chosen to contain - or _'] = urlSafe.replace(/\+/g, '-').replace(/\//g, '_');

            Object.entries(damaged).forEach(([name, key]) => {
                if (key === good) return; // a key without + or / looks the same url-safe
                expect(() => new TokenCrypto(key)).withContext(name).toThrowError(/token_encryption_key/);
            });
        });

        it('accepts spaces or a newline around the key (copy and paste, secret managers)', () => {
            const good = newKey();
            const value = new TokenCrypto(good).encryptValue('my-token', SID);
            [`  ${good}`, `${good}\n`, `\t${good}  \r\n`].forEach((padded) => {
                expect(new TokenCrypto(padded).decryptValue(value, SID)).toBe('my-token');
            });
        });
    });

    describe('encryptValue / decryptValue', () => {
        it('uses the documented format: enc:v1:<keyId>:<iv>:<tag>:<data>', () => {
            const value = tc.encryptValue('my-token', SID);
            const parts = value.split(':');
            expect(parts.length).toBe(6);
            expect(parts.slice(0, 3)).toEqual(['enc', 'v1', 'default']);
            expect(Buffer.from(parts[3], 'base64').length).toBe(12); // iv
            expect(Buffer.from(parts[4], 'base64').length).toBe(16); // auth tag
            expect(value).not.toContain('my-token');
        });

        it('gives back what was encrypted', () => {
            const values = [
                'a',
                'short-token',
                'a:b:c with : colons',
                'tökén-✓-日本語',
                `${'x'.repeat(3000)}`,
                'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature-part_-',
            ];
            values.forEach((v) => {
                expect(tc.decryptValue(tc.encryptValue(v, SID), SID)).toBe(v);
            });
        });

        it('uses a new iv every time, so the same token never looks the same twice', () => {
            const a = tc.encryptValue('same-token', SID);
            const b = tc.encryptValue('same-token', SID);
            expect(a).not.toBe(b);
            expect(tc.decryptValue(a, SID)).toBe('same-token');
            expect(tc.decryptValue(b, SID)).toBe('same-token');
        });

        it('binds the value to the session id', () => {
            const value = tc.encryptValue('my-token', 'session-a');
            expect(() => tc.decryptValue(value, 'session-b')).toThrowError(/Failed to decrypt/);
            expect(tc.decryptValue(value, 'session-a')).toBe('my-token');
        });

        it('cannot be read with another key', () => {
            const value = tc.encryptValue('my-token', SID);
            expect(() => new TokenCrypto(newKey()).decryptValue(value, SID)).toThrowError(/Failed to decrypt/);
        });

        it('detects a change to the iv, the auth tag or the ciphertext', () => {
            const value = tc.encryptValue('my-token', SID);
            [3, 4, 5].forEach((part) => {
                expect(() => tc.decryptValue(tamper(value, part), SID)).toThrowError(/Failed to decrypt/);
            });
        });

        it('fails with a clear error on a broken value, never with a raw crypto error', () => {
            [
                'enc:v1:default:onlyone',
                'enc:v1:default:::',
                'enc:v1:default:not-base64!!:also-bad:????',
                'enc:v1:default',
            ].forEach((v) => {
                expect(() => tc.decryptValue(v, SID)).toThrowError(/Failed to decrypt/);
            });
        });

        describe('authentication tag and iv length', () => {
            const parts = (value) => value.split(':');
            const withPart = (value, index, buffer) => {
                const p = parts(value);
                p[index] = buffer.toString('base64');
                return p.join(':');
            };
            const bytes = (value, index) => Buffer.from(parts(value)[index], 'base64');

            it('always writes a 16 byte tag and a 12 byte iv', () => {
                for (let i = 0; i < 20; i++) {
                    const value = tc.encryptValue(`token-${i}-${'x'.repeat(i)}`, SID);
                    expect(bytes(value, 3).length).toBe(12);
                    expect(bytes(value, 4).length).toBe(16);
                }
            });

            it('refuses a tag that was cut short, even though the cut tag is a valid prefix of the real one', () => {
                const value = tc.encryptValue('my-token', SID);
                const tag = bytes(value, 4);
                [15, 12, 8, 4, 2, 1, 0].forEach((length) => {
                    const cut = withPart(value, 4, tag.subarray(0, length));
                    expect(() => tc.decryptValue(cut, SID)).withContext(`${length} byte tag`).toThrowError(/Failed to decrypt/);
                });
            });

            it('refuses a tag that is longer than 16 bytes', () => {
                const value = tc.encryptValue('my-token', SID);
                const longer = Buffer.concat([bytes(value, 4), crypto.randomBytes(4)]);
                expect(() => tc.decryptValue(withPart(value, 4, longer), SID)).toThrowError(/Failed to decrypt/);
            });

            it('refuses an iv that is not 12 bytes', () => {
                const value = tc.encryptValue('my-token', SID);
                [0, 8, 11, 13, 16].forEach((length) => {
                    expect(() => tc.decryptValue(withPart(value, 3, crypto.randomBytes(length)), SID))
                        .withContext(`${length} byte iv`).toThrowError(/Failed to decrypt/);
                });
            });

            it('still decrypts a normal value with the full length tag and iv', () => {
                const value = tc.encryptValue('my-token', SID);
                expect(tc.decryptValue(value, SID)).toBe('my-token');
            });
        });

        it('rejects a key id it does not know', () => {
            const value = tc.encryptValue('my-token', SID).replace(':default:', ':rotated:');
            expect(() => tc.decryptValue(value, SID)).toThrowError(/unknown key id "rotated"/);
        });

        it('leaves empty and non-string values alone', () => {
            [null, undefined, '', 0, 5, true, { a: 1 }].forEach((v) => {
                expect(tc.encryptValue(v, SID)).toBe(v);
            });
        });

        it('does not encrypt a value twice', () => {
            const value = tc.encryptValue('my-token', SID);
            expect(tc.encryptValue(value, SID)).toBe(value);
        });

        it('returns values that were never encrypted as they are (rows saved before the option)', () => {
            ['plain-token', null, undefined, 42].forEach((v) => {
                expect(tc.decryptValue(v, SID)).toBe(v);
            });
        });

        it('adds a small, predictable size: about 4/3 of the token plus a fixed part', () => {
            // matters only for custom storage with fixed size columns
            const token = 'x'.repeat(1000);
            const value = tc.encryptValue(token, SID);
            expect(value.length).toBeLessThan(Math.ceil(token.length * 4 / 3) + 80);
        });
    });

    describe('protect / reveal (whole session row)', () => {
        const platformRow = () => ({
            company_id: 1,
            organization_id: null,
            state: 'state-1',
            scope: ['company/products'],
            expires: 1900000000000,
            access_mode: 'offline',
            access_token: 'ACCESS',
            current_user: { id: 'u1' },
            refresh_token: 'REFRESH',
            expires_in: 3599,
            extension_id: 'EXT',
            access_token_validity: 1900000000000,
            redirect_path: '/home',
        });

        it('encrypts access_token and refresh_token and nothing else', () => {
            const row = platformRow();
            const out = tc.protect(row, SID);

            expect(out.access_token.startsWith('enc:v1:')).toBeTrue();
            expect(out.refresh_token.startsWith('enc:v1:')).toBeTrue();
            const { access_token: a1, refresh_token: r1, ...restOut } = out;
            const { access_token: a2, refresh_token: r2, ...restIn } = row;
            expect(restOut).toEqual(restIn);
        });

        it('does not change the row it is given', () => {
            const row = platformRow();
            tc.protect(row, SID);
            expect(row).toEqual(platformRow());
        });

        it('round trips a platform row and a partner row', () => {
            const partner = { ...platformRow(), company_id: null, organization_id: '7' };
            [platformRow(), partner].forEach((row) => {
                expect(tc.reveal(tc.protect(row, SID), SID)).toEqual(row);
            });
        });

        it('keeps a missing refresh_token missing and a null one null (online sessions)', () => {
            const online = { ...platformRow(), access_mode: 'online', refresh_token: null };
            expect(tc.protect(online, SID).refresh_token).toBeNull();

            const noKey = { ...online };
            delete noKey.refresh_token;
            expect('refresh_token' in tc.protect(noKey, SID)).toBeFalse();
            expect('refresh_token' in tc.reveal(noKey, SID)).toBeFalse();
        });

        it('can be applied twice without double encryption', () => {
            const once = tc.protect(platformRow(), SID);
            expect(tc.protect(once, SID)).toEqual(once);
        });

        it('reveals a row where only one field was encrypted', () => {
            const mixed = { ...platformRow(), refresh_token: tc.encryptValue('REFRESH', SID) };
            const out = tc.reveal(mixed, SID);
            expect(out.access_token).toBe('ACCESS');
            expect(out.refresh_token).toBe('REFRESH');
        });

        it('fails the whole row when one field cannot be decrypted', () => {
            const row = tc.protect(platformRow(), SID);
            row.refresh_token = tamper(row.refresh_token, 5);
            expect(() => tc.reveal(row, SID)).toThrowError(/Failed to decrypt/);
        });
    });

    describe('assertNotEncrypted', () => {
        it('throws when a token field is encrypted', () => {
            const enc = tc.encryptValue('t', SID);
            expect(() => assertNotEncrypted({ access_token: enc })).toThrowError(/token_encryption_key/);
            expect(() => assertNotEncrypted({ access_token: 'plain', refresh_token: enc })).toThrowError(/token_encryption_key/);
        });

        it('passes plain, empty and missing tokens', () => {
            expect(() => assertNotEncrypted({ access_token: 'plain', refresh_token: 'plain' })).not.toThrow();
            expect(() => assertNotEncrypted({ access_token: null, refresh_token: null })).not.toThrow();
            expect(() => assertNotEncrypted({})).not.toThrow();
        });
    });
});
