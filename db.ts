import { sha256, sha512 } from "hash-wasm";
import { fileTypeFromBuffer } from "file-type";
import { randomUUID } from "crypto";
import path from "path";
import fs from "fs";

type ApiKeyRow = {
    _id: number;
    key: string;
    created_at: number;
    rate: number;
};

type MediaRow = {
    _id: number;
    access_key: string;
    checksum: string;
    path: string;
    created_at: number;
    expired_at: number;
};

type JsonDb = {
    apiKey: ApiKeyRow[];
    media: MediaRow[];
    nextApiKeyId: number;
    nextMediaId: number;
};

const dbPath = path.join(__dirname, "media.json");
const mediaRoot = path.join(__dirname, "media");

function createEmptyDb(): JsonDb {
    return {
        apiKey: [],
        media: [],
        nextApiKeyId: 1,
        nextMediaId: 1
    };
}

function normalizeDb(data: Partial<JsonDb>): JsonDb {
    const apiKey = Array.isArray(data.apiKey) ? data.apiKey : [];
    const media = Array.isArray(data.media) ? data.media : [];
    const nextApiKeyId = Math.max(
        data.nextApiKeyId || 1,
        ...apiKey.map(row => row._id + 1),
        1
    );
    const nextMediaId = Math.max(
        data.nextMediaId || 1,
        ...media.map(row => row._id + 1),
        1
    );

    return { apiKey, media, nextApiKeyId, nextMediaId };
}

function loadDb(): JsonDb {
    if (!fs.existsSync(dbPath)) {
        return createEmptyDb();
    }

    try {
        const raw = fs.readFileSync(dbPath, "utf-8");
        return normalizeDb(JSON.parse(raw));
    } catch (error) {
        console.error("Failed to read media.json:", error);
        return createEmptyDb();
    }
}

let db = loadDb();

function saveDb() {
    const tempPath = `${dbPath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(db, null, 2));
    fs.renameSync(tempPath, dbPath);
}

if (!fs.existsSync(mediaRoot)) {
    fs.mkdirSync(mediaRoot, { recursive: true });
}
saveDb();

let cleaner: NodeJS.Timeout | null = null;

export class Api {
    static createKey(key: string) {
        if (db.apiKey.some(row => row.key === key)) {
            throw new Error("UNIQUE constraint failed: apiKey.key");
        }

        const _id = db.nextApiKeyId++;
        db.apiKey.push({
            _id,
            key,
            created_at: Date.now(),
            rate: 0
        });
        saveDb();
        return _id;
    }

    static getExpiredAt(key?: string) {
        const none = Date.now() + 1000 * 60 * 60 * 24 * 7 * 2;

        if (!key) {
            return none;
        }

        const row = db.apiKey.find(row => row.key === key);

        if (!!row) {
            return none;
        }

        return -1; // lifetime
    }

    static rateLimit(key: string | undefined, limit: number) {
        const row = db.apiKey.find(row => row.key === key);
        if (!!row) {
            if (row.rate >= limit) {
                return true;
            }
            row.rate += 1;
            saveDb();
        }
        return false;
    }

    static getMedia(path: string, access_key?: string): Buffer {
        const row = db.media.find(row => row.path === path && row.access_key === access_key);
        if (!row) {
            return Buffer.concat([]);
        }
        const media = fs.readFileSync(pathJoinMedia(row.path));
        return media;
    }

    static async createMedia(expiredAt: number, media: Buffer, filename: string) {
        const access_key = await sha512(`${media.toString('base64')}-${Date.now()}`);
        const checksum = await sha256(media);
        const checksumRes = this.existChecksum(checksum);
        if (!checksumRes) {
            const fileType = await fileTypeFromBuffer(media);
            const ext = fileType?.ext ?? ".bin";
            const mediaDir = randomUUID();
            const isolated = filename.split('.');
            const target = `${mediaDir}/${isolated.length > 1 ? isolated.slice(0, -1).join('.') : isolated[0]}.${ext}`;
            const targetDir = path.join(mediaRoot, mediaDir);
            if (!fs.existsSync(targetDir))
                fs.mkdirSync(targetDir, { recursive: true });
            fs.writeFileSync(pathJoinMedia(target), media);
            this.uploadMedia(access_key, checksum, target, expiredAt);
            return {
                access_key,
                path: target,
                checksum
            };
        } else {
            this.uploadMedia(access_key, checksum, checksumRes.path, expiredAt);
            return {
                access_key,
                path: checksumRes.path,
                checksum
            };
        }
    }

    private static uploadMedia(access_key: string, checksum: string, mediaPath: string, expired_at: number) {
        if (db.media.some(row => row.access_key === access_key)) {
            throw new Error("UNIQUE constraint failed: media.access_key");
        }

        const _id = db.nextMediaId++;
        db.media.push({
            _id,
            access_key,
            checksum,
            path: mediaPath,
            created_at: Date.now(),
            expired_at
        });
        saveDb();
        return _id;
    }

    public static existChecksum(checksum: string) {
        const row = db.media.find(row => row.checksum === checksum);
        if (!row) {
            return false;
        }
        return { path: row.path };
    }

    static cleanExpiredMedia() {
        const now = Date.now();

        const expiredList = db.media
            .filter(row => row.expired_at !== -1 && row.expired_at <= now)
            .map(row => ({ _id: row._id, path: row.path }));

        if (expiredList.length === 0) return;

        const paths = [...new Set(expiredList.map(v => v.path))];
        const expiredIds = new Set(expiredList.map(v => v._id));

        const stillUsedSet = new Set(
            db.media
                .filter(row => paths.includes(row.path) && !expiredIds.has(row._id))
                .map(row => row.path)
        );

        db.media = db.media.filter(row => row.expired_at === -1 || row.expired_at > now);
        saveDb();

        for (const p of paths) {
            if (!stillUsedSet.has(p)) {
                const filePath = pathJoinMedia(p);

                if (fs.existsSync(filePath)) {
                    try {
                        fs.unlinkSync(filePath);
                    } catch (e) {
                        console.error("파일 삭제 실패:", filePath, e);
                    }
                }
            }
        }
    }
}

function pathJoinMedia(mediaPath: string) {
    return path.join(mediaRoot, mediaPath);
}

function startCleaner() {
    cleaner = setInterval(() => {
        Api.cleanExpiredMedia();
    }, 1000 * 60).unref();
}

function stopCleaner() {
    if (cleaner) {
        clearInterval(cleaner);
        cleaner = null;
    }
}

function setupGracefulShutdown() {
    const shutdown = (signal: string) => {
        console.log(`Shutting down... (${signal})`);

        stopCleaner();

        process.exit(0);
    };

    process.on("SIGINT", shutdown);   // Ctrl+C
    process.on("SIGTERM", shutdown);  // kill

    process.on("uncaughtException", (err) => {
        console.error(err);
        stopCleaner();
        process.exit(1);
    });

    process.on("unhandledRejection", (err) => {
        console.error(err);
        stopCleaner();
        process.exit(1);
    });
}

startCleaner();
setupGracefulShutdown();
