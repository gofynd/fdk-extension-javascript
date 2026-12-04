'use strict';

// Stand-ins for Redis, MongoDB (mongoose) and SQLite, so every storage class of the library
// runs in the specs without a server or native module. They only implement what the
// storage classes call, and keep what was written so the specs can inspect it.

const {
    BaseStorage, MemoryStorage, RedisStorage, SQLiteStorage, MultiLevelStorage,
} = require('../../express/storage');

class FakeRedis {
    constructor() {
        this.data = new Map();
        this.ttls = new Map();
    }
    async get(key) { return this.data.has(key) ? this.data.get(key) : null; }
    async set(key, value, mode, ttl) {
        this.data.set(key, value);
        if (mode === 'EX') this.ttls.set(key, ttl); else this.ttls.delete(key);
        return 'OK';
    }
    async setex(key, ttl, value) {
        this.data.set(key, value);
        this.ttls.set(key, ttl);
        return 'OK';
    }
    async del(key) {
        this.data.delete(key);
        this.ttls.delete(key);
        return 1;
    }
}

const clone = (v) => JSON.parse(JSON.stringify(v));

/** Minimal mongoose: `Schema` plus `model()`. With asConnection the Schema sits under `.base`, like a connection object. */
function fakeMongoose({ asConnection = false } = {}) {
    const collections = {};
    function Schema(definition) {
        this.definition = definition;
        this.index = () => {};
    }
    const model = (name) => {
        const docs = (collections[name] = collections[name] || new Map());
        return {
            createIndexes: async () => {},
            findOne: async ({ key }) => (docs.has(key) ? { key, value: clone(docs.get(key).value) } : null),
            updateOne: async ({ key }, update) => {
                docs.set(key, { key, ...docs.get(key), ...update, value: clone(update.value) });
            },
            deleteOne: async ({ key }) => { docs.delete(key); },
        };
    };
    return asConnection ? { base: { Schema }, model, collections } : { Schema, model, collections };
}

/** Minimal sqlite3 client for the statements SQLiteStorage runs. */
class FakeSQLite {
    constructor() { this.rows = new Map(); }
    async run(sql, params = []) {
        if (/INSERT INTO storage/i.test(sql)) {
            const [key, value, ttl] = params;
            const old = this.rows.get(key);
            // like the real upsert: set() leaves an existing ttl alone, setex() overwrites it
            this.rows.set(key, { key, value, ttl: params.length === 3 ? ttl : (old ? old.ttl : null) });
        } else if (/DELETE FROM storage WHERE key/i.test(sql)) {
            this.rows.delete(params[0]);
        } else if (/DELETE FROM storage WHERE ttl/i.test(sql)) {
            [...this.rows.values()].filter((r) => r.ttl !== null && r.ttl < params[0]).forEach((r) => this.rows.delete(r.key));
        }
    }
    get(sql, params, cb) {
        const row = this.rows.get(params[0]);
        cb(null, row ? { value: row.value } : undefined);
    }
}

/** A custom storage written the way the storage README describes it. */
class CustomStorage extends BaseStorage {
    constructor(prefix) {
        super(prefix);
        this.map = new Map();
    }
    async get(key) { return this.map.has(this.prefixKey + key) ? JSON.parse(this.map.get(this.prefixKey + key)) : null; }
    async set(key, value) { this.map.set(this.prefixKey + key, JSON.stringify(value)); }
    async setex(key, value) { this.map.set(this.prefixKey + key, JSON.stringify(value)); }
    async del(key) { this.map.delete(this.prefixKey + key); }
}

/**
 * What an extension that only uses MongoDB would write: no Redis, no MultiLevelStorage,
 * its own collection name. The library has no Mongo-only storage, so owners write this themselves.
 */
class MongoOnlyStorage extends BaseStorage {
    constructor(prefix, mongoose, collectionName = 'ext_sessions') {
        super(prefix);
        const schema = new mongoose.Schema({
            key: { type: String, required: true, unique: true },
            value: { type: Object, required: true },
            expireAt: { type: Date, default: null, index: { expires: 0 } },
        });
        this.model = mongoose.model(collectionName, schema);
    }
    async get(key) {
        const doc = await this.model.findOne({ key: this.prefixKey + key });
        return doc ? doc.value : null;
    }
    async set(key, value) {
        await this.model.updateOne({ key: this.prefixKey + key }, { value, expireAt: null }, { upsert: true });
    }
    async setex(key, value, ttl) {
        await this.model.updateOne(
            { key: this.prefixKey + key }, { value, expireAt: new Date(Date.now() + ttl * 1000) }, { upsert: true }
        );
    }
    async del(key) {
        await this.model.deleteOne({ key: this.prefixKey + key });
    }
}

const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * One factory per storage class. Each returns:
 *   storage - the instance to give to the library
 *   dump()  - everything persisted, as one string (to look for plain text)
 *   ttl(id) - seconds left for a session saved with an expiry
 */
const stores = {
    memory: (p = 't') => {
        const storage = new MemoryStorage(p);
        return {
            storage,
            dump: () => JSON.stringify(storage.__data),
            ttl: (id) => (storage.__expiry[`${p}:${id}`] - Date.now()) / 1000,
        };
    },
    redis: (p = 't') => {
        const redis = new FakeRedis();
        return {
            storage: new RedisStorage(redis, p),
            dump: () => JSON.stringify([...redis.data]),
            ttl: (id) => redis.ttls.get(`${p}:${id}`),
        };
    },
    sqlite: (p = 't') => {
        const db = new FakeSQLite();
        // SQLiteStorage starts a 10s timer in its constructor that would keep the process alive
        const realSetInterval = global.setInterval;
        global.setInterval = () => 0;
        let storage;
        try { storage = new SQLiteStorage(db, p); } finally { global.setInterval = realSetInterval; }
        return {
            storage,
            dump: () => JSON.stringify([...db.rows]),
            ttl: (id) => db.rows.get(`${p}:${id}`).ttl - nowSec(),
        };
    },
    multilevel: (p = 't', options = {}, mongooseOptions = {}) => {
        const redis = new FakeRedis();
        const mongoose = fakeMongoose(mongooseOptions);
        const mongoDump = () => JSON.stringify(
            Object.fromEntries(Object.entries(mongoose.collections).map(([n, docs]) => [n, [...docs.values()]]))
        );
        return {
            storage: new MultiLevelStorage(p, redis, mongoose, options),
            redis,
            mongoose,
            mongoDump,
            dump: () => JSON.stringify([...redis.data]) + mongoDump(),
            ttl: (id) => redis.ttls.get(`${p}:${id}`),
        };
    },
    mongoOnly: (p = 't') => {
        const mongoose = fakeMongoose();
        const mongoDump = () => JSON.stringify(
            Object.fromEntries(Object.entries(mongoose.collections).map(([n, docs]) => [n, [...docs.values()]]))
        );
        return {
            storage: new MongoOnlyStorage(p, mongoose),
            mongoose,
            mongoDump,
            dump: mongoDump,
            ttl: (id) => {
                const doc = mongoose.collections.ext_sessions.get(`${p}:${id}`);
                return doc.expireAt ? (doc.expireAt.getTime() - Date.now()) / 1000 : undefined;
            },
        };
    },
    custom: (p = 't') => {
        const storage = new CustomStorage(p);
        return { storage, dump: () => JSON.stringify([...storage.map]), ttl: () => undefined };
    },
};

module.exports = { FakeRedis, fakeMongoose, FakeSQLite, CustomStorage, MongoOnlyStorage, stores };
