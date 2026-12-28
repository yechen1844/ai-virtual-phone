/**
 * Float XHS Lite 服务端引擎
 * 移植自 SullyOS `worker/index.js` XHSLite 模块（x-s / x-s-common / x-t / x-rap-param 纯 JS 数学签名）。
 * 仅使用请求传入的 Cookie 与小红书官方接口通信，不在服务端持久化任何账号或 Cookie。
 * 为保护小号安全，本模块仅开放只读浏览与点赞/收藏操作，不提供发帖与外部评论接口。
 */

const STANDARD_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const CUSTOM_B64 = "ZmserbBoHQtNP+wOcza/LpngG8yJq42KWYj0DSfdikx3VT16IlUAFM97hECvuRX5";
const X3_B64 = "MfgqrsbcyzPQRStuvC7mn501HIJBo2DEFTKdeNOwxWXYZap89+/A4UVLhijkl63G";
const HEX_KEY =
    "71a302257793271ddd273bcee3e4b98d9d7935e1da33f5765e2ea8afb6dc77a5" +
    "1a499d23b67c20660025860cbf13d4540d92497f58686c574e508f46e1956344" +
    "f39139bf4faf22a3eef120b79258145b2feb5193b6478669961298e79bedca64" +
    "6e1a693a926154a5a7a1bd1cf0dedb742f917a747a1e388b234f2277516db711" +
    "6035439730fa61e9822a0eca7bff72d8";
const VERSION_BYTES = [121, 104, 96, 41];
const PAYLOAD_LENGTH = 144;
const A1_LENGTH = 52;
const APP_ID_LENGTH = 10;
const A3_PREFIX = [2, 97, 51, 16];
const ENV_TABLE = [115, 248, 83, 102, 103, 201, 181, 131, 99, 94, 4, 68, 250, 132, 21];
const ENV_CHECKS_DEFAULT = [0, 1, 18, 1, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0];
const HASH_IV = [1831565813, 461845907, 2246822507, 3266489909];
const X3_PREFIX = "mns0301_";
const XYS_PREFIX = "XYS_";
const XYW_PREFIX = "XYW_";
const B1_SECRET_KEY = "xhswebmplfbt";
const XYW_AES_KEY = "7cc4adla5ay0701v";
const XYW_AES_IV = "4uzjr7mbsibcaldp";
const XYW_ENV_FLAGS = "0|0|0|1|0|0|1|0|0|0|1|0|0|0|0|1|0|0|1";
const SIGNATURE_DATA_TEMPLATE = { x0: "4.3.5", x1: "xhs-pc-web", x2: "Windows", x3: "", x4: "object" };
const SIGNATURE_XSCOMMON_TEMPLATE = {
    s0: 5, s1: "", x0: "1", x1: "4.3.5", x2: "Windows", x3: "xhs-pc-web", x4: "4.86.0",
    x5: "", x6: "", x7: "", x8: "", x9: -596800761, x10: 0, x11: "normal",
};
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36 Edg/138.0.0.0";
const IMG_FORMATS = ["jpg", "webp", "avif"];
const EDITH = "https://edith.xiaohongshu.com";
const WWW = "https://www.xiaohongshu.com";

export type XhsBackendPlatform = "xhs" | "rednote";

const XHS_PLATFORMS: Record<XhsBackendPlatform, { key: XhsBackendPlatform; apiBase: string; webBase: string }> = {
    xhs: { key: "xhs", apiBase: EDITH, webBase: WWW },
    rednote: { key: "rednote", apiBase: "https://webapi.rednote.com", webBase: "https://www.rednote.com" },
};
const PLATFORM_CACHE_TTL_MS = 30 * 60 * 1000;
const platformCache = new Map<string, { platform: XhsBackendPlatform; expiresAt: number }>();

const SPIDER_V3 = {
    schemaVersion: 1,
    signVersion: "4.3.7",
    webBuild: "6.32.2",
    appId: "xhs-pc-web",
    platform: "Windows",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
    envConst: 1352,
    envFpTail: hexToBytes("f9416767c9b581635e0744fa8415"),
};
const SPIDER_V3_DSL_URL = "https://as.xiaohongshu.com/api/sec/v1/ds?appId=xhs-pc-web";
const SPIDER_V3_DSL_TTL_MS = 5 * 60 * 1000;
const SPIDER_V3_DSLLT_REFRESH_MS = 15 * 60 * 1000;
let spiderV3DslCache = { value: "", expiresAt: 0 };

const RNG = {
    randint(a: number, b: number) { return a + Math.floor(Math.random() * (b - a + 1)); },
    randbytes(n: number) { const o = new Uint8Array(n); crypto.getRandomValues(o); return o; },
};

const u32 = (v: number) => v >>> 0;
const rotl = (v: number, n: number) => u32((v << n) | (v >>> (32 - n)));
const utf8 = (s: string) => new TextEncoder().encode(s);

function intToLeBytes(val: number, length = 4): number[] {
    const arr: number[] = [];
    let v = val;
    for (let i = 0; i < length; i++) {
        arr.push(v & 0xff);
        v = Math.floor(v / 256);
    }
    return arr;
}

function hexToBytes(hex: string): number[] {
    const out: number[] = [];
    for (let i = 0; i < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
    return out;
}

function md5Hex(input: string | Uint8Array): string {
    const bytes = typeof input === "string" ? utf8(input) : input;
    const s = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: number[] = [];
    for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
    const ml = bytes.length * 8;
    const withOne = bytes.length + 1;
    const padLen = ((withOne + 8 + 63) & ~63) - withOne - 8;
    const total = bytes.length + 1 + padLen + 8;
    const msg = new Uint8Array(total);
    msg.set(bytes);
    msg[bytes.length] = 0x80;
    const lenLo = ml >>> 0;
    const lenHi = Math.floor(ml / 4294967296) >>> 0;
    for (let i = 0; i < 4; i++) msg[total - 8 + i] = (lenLo >>> (8 * i)) & 0xff;
    for (let i = 0; i < 4; i++) msg[total - 4 + i] = (lenHi >>> (8 * i)) & 0xff;
    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;
    for (let off = 0; off < total; off += 64) {
        const M = new Array<number>(16);
        for (let i = 0; i < 16; i++) {
            M[i] = (msg[off + i * 4] | (msg[off + i * 4 + 1] << 8) | (msg[off + i * 4 + 2] << 16) | (msg[off + i * 4 + 3] << 24)) >>> 0;
        }
        let A = a0;
        let B = b0;
        let C = c0;
        let D = d0;
        for (let i = 0; i < 64; i++) {
            let F: number;
            let g: number;
            if (i < 16) { F = (B & C) | (~B & D); g = i; }
            else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
            else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
            else { F = C ^ (B | (~D >>> 0)); g = (7 * i) % 16; }
            F = (F + A + K[i] + M[g]) >>> 0;
            A = D; D = C; C = B; B = (B + rotl(F, s[i])) >>> 0;
        }
        a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    const toHex = (n: number) => {
        let h = "";
        for (let i = 0; i < 4; i++) h += ((n >>> (8 * i)) & 0xff).toString(16).padStart(2, "0");
        return h;
    };
    return toHex(a0) + toHex(b0) + toHex(c0) + toHex(d0);
}

function bytesToStdB64(bytes: ArrayLike<number>): string {
    let out = "";
    const n = bytes.length;
    for (let i = 0; i < n; i += 3) {
        const b0 = bytes[i];
        const b1 = i + 1 < n ? bytes[i + 1] : 0;
        const b2 = i + 2 < n ? bytes[i + 2] : 0;
        out += STANDARD_B64[b0 >> 2];
        out += STANDARD_B64[((b0 & 3) << 4) | (b1 >> 4)];
        out += i + 1 < n ? STANDARD_B64[((b1 & 15) << 2) | (b2 >> 6)] : "=";
        out += i + 2 < n ? STANDARD_B64[b2 & 63] : "=";
    }
    return out;
}

function translateAlphabet(str: string, to: string): string {
    let out = "";
    for (const ch of str) {
        const idx = STANDARD_B64.indexOf(ch);
        out += idx === -1 ? ch : to[idx];
    }
    return out;
}

const encodeCustom = (bytes: ArrayLike<number>) => translateAlphabet(bytesToStdB64(bytes), CUSTOM_B64);
const encodeX3 = (bytes: ArrayLike<number>) => translateAlphabet(bytesToStdB64(bytes), X3_B64);
const encodeCustomStr = (str: string) => encodeCustom(utf8(str));

const CRC_POLY = 0xedb88320;
let CRC_TABLE: Uint32Array | null = null;
function crcTable(): Uint32Array {
    if (CRC_TABLE) return CRC_TABLE;
    CRC_TABLE = new Uint32Array(256);
    for (let d = 0; d < 256; d++) {
        let r = d;
        for (let k = 0; k < 8; k++) r = (r & 1) ? ((r >>> 1) ^ CRC_POLY) : (r >>> 1);
        CRC_TABLE[d] = r >>> 0;
    }
    return CRC_TABLE;
}

function crc32JsInt(str: string): number {
    const tbl = crcTable();
    let c = 0xffffffff;
    for (let i = 0; i < str.length; i++) {
        const b = str.charCodeAt(i) & 0xff;
        c = (tbl[(c ^ b) & 0xff] ^ (c >>> 8)) >>> 0;
    }
    const v = ((0xffffffff ^ c) ^ CRC_POLY) >>> 0;
    return v & 0x80000000 ? v - 0x100000000 : v;
}

function rc4(keyBytes: Uint8Array, dataBytes: Uint8Array): Uint8Array {
    const S = new Uint8Array(256);
    for (let i = 0; i < 256; i++) S[i] = i;
    let j = 0;
    for (let i = 0; i < 256; i++) {
        j = (j + S[i] + keyBytes[i % keyBytes.length]) & 0xff;
        const t = S[i]; S[i] = S[j]; S[j] = t;
    }
    const out = new Uint8Array(dataBytes.length);
    let a = 0;
    let b = 0;
    for (let k = 0; k < dataBytes.length; k++) {
        a = (a + 1) & 0xff;
        b = (b + S[a]) & 0xff;
        const t = S[a]; S[a] = S[b]; S[b] = t;
        out[k] = dataBytes[k] ^ S[(S[a] + S[b]) & 0xff];
    }
    return out;
}

function customHashV2(inputBytes: number[]): number[] {
    let [s0, s1, s2, s3] = HASH_IV;
    const length = inputBytes.length;
    s0 = u32(s0 ^ length);
    s1 = u32(s1 ^ u32(length << 8));
    s2 = u32(s2 ^ u32(length << 16));
    s3 = u32(s3 ^ u32(length << 24));
    const dv = new DataView(new Uint8Array(inputBytes).buffer);
    for (let i = 0; i < Math.floor(length / 8); i++) {
        const v0 = dv.getUint32(i * 8, true);
        const v1 = dv.getUint32(i * 8 + 4, true);
        s0 = rotl(u32(u32(s0 + v0) ^ s2), 7);
        s1 = rotl(u32(u32(v0 ^ s1) + s3), 11);
        s2 = rotl(u32(u32(s2 + v1) ^ s0), 13);
        s3 = rotl(u32(u32(s3 ^ v1) + s1), 17);
    }
    const t0 = u32(s0 ^ length);
    const t1 = u32(s1 ^ t0);
    const t2 = u32(s2 + t1);
    const t3 = u32(s3 ^ t2);
    const r0 = rotl(t0, 9);
    const r1 = rotl(t1, 13);
    const r2 = rotl(t2, 17);
    const r3 = rotl(t3, 19);
    s0 = u32(r0 + r2);
    s1 = u32(r1 ^ r3);
    s2 = u32(r2 + s0);
    s3 = u32(r3 ^ s1);
    const result: number[] = [];
    for (const s of [s0, s1, s2, s3]) result.push(...intToLeBytes(s, 4));
    return result;
}

function pyQuote(value: string, safeExtra: string): string {
    const keep = new Set<string>();
    const always = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-~";
    for (const c of always) keep.add(c);
    for (const c of safeExtra) keep.add(c);
    let out = "";
    for (const byte of utf8(value)) {
        const ch = String.fromCharCode(byte);
        if (byte < 0x80 && keep.has(ch)) out += ch;
        else out += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
    }
    return out;
}

const jsonCompact = (obj: unknown) => JSON.stringify(obj);

function buildContentString(method: string, uri: string, payload?: Record<string, unknown> | null): string {
    const data = payload || {};
    if (method.toUpperCase() === "POST") return uri + jsonCompact(data);
    const keys = Object.keys(data);
    if (!keys.length) return uri;
    const parts = keys.map((k) => {
        const v = data[k];
        let s: string;
        if (Array.isArray(v)) s = v.map(String).join(",");
        else if (v !== null && v !== undefined) s = String(v);
        else s = "";
        return `${k}=${pyQuote(s, ",")}`;
    });
    return `${uri}?${parts.join("&")}`;
}

function extractUri(uri: string): string {
    const trimmed = uri.trim();
    if (trimmed.startsWith("http")) return new URL(trimmed).pathname;
    const q = trimmed.indexOf("?");
    return q === -1 ? trimmed : trimmed.slice(0, q);
}

function buildPayloadArray(
    dValue: string,
    mValue: string,
    a1Value: string,
    appId: string,
    stringParam: string,
    timestampSec: number,
): number[] {
    const seed = RNG.randint(0, 0xffffffff);
    const seedByte = seed & 0xff;
    const payload = [...VERSION_BYTES];
    payload.push(...intToLeBytes(seed, 4));
    const tsMs = Math.floor(timestampSec * 1000);
    const tsBytes = intToLeBytes(tsMs, 8);
    payload.push(...tsBytes);
    const timeOffset = RNG.randint(10, 50);
    payload.push(...intToLeBytes(Math.floor((timestampSec - timeOffset) * 1000), 8));
    payload.push(...intToLeBytes(RNG.randint(15, 50), 4));
    payload.push(...intToLeBytes(RNG.randint(1000, 1200), 4));
    payload.push(...intToLeBytes(utf8(stringParam).length, 4));
    const md5Bytes = hexToBytes(dValue);
    for (let i = 0; i < 8; i++) payload.push(md5Bytes[i] ^ seedByte);
    const a1Full = utf8(a1Value).slice(0, A1_LENGTH);
    const a1Bytes = new Uint8Array(A1_LENGTH);
    a1Bytes.set(a1Full);
    payload.push(a1Bytes.length);
    payload.push(...a1Bytes);
    const appFull = utf8(appId).slice(0, APP_ID_LENGTH);
    const appBytes = new Uint8Array(APP_ID_LENGTH);
    appBytes.set(appFull);
    payload.push(appBytes.length);
    payload.push(...appBytes);
    const part11 = [1, seedByte ^ ENV_TABLE[0]];
    for (let i = 1; i < 15; i++) part11.push(ENV_TABLE[i] ^ ENV_CHECKS_DEFAULT[i]);
    payload.push(...part11);
    const md5PathBytes = hexToBytes(mValue);
    const hashed = customHashV2([...tsBytes, ...md5PathBytes]);
    payload.push(...A3_PREFIX, ...hashed.map((b) => b ^ seedByte));
    return payload;
}

function xorTransform(src: number[]): Uint8Array {
    const key = hexToBytes(HEX_KEY);
    const out = new Uint8Array(src.length);
    for (let i = 0; i < src.length; i++) out[i] = (i < key.length ? (src[i] ^ key[i]) : src[i]) & 0xff;
    return out;
}

function signXs(
    method: string,
    uri: string,
    a1Value: string,
    { appId = "xhs-pc-web", payload = null, timestampSec = null }: {
        appId?: string;
        payload?: Record<string, unknown> | null;
        timestampSec?: number | null;
    } = {},
): string {
    const cleanUri = extractUri(uri);
    const tsSec = timestampSec === null ? Date.now() / 1000 : timestampSec;
    const contentString = buildContentString(method, cleanUri, payload);
    const dValue = md5Hex(contentString);
    const mValue = method.toUpperCase() === "GET" ? dValue : md5Hex(cleanUri);
    const xorResult = xorTransform(buildPayloadArray(dValue, mValue, a1Value, appId, contentString, tsSec));
    const x3sig = encodeX3(xorResult.slice(0, PAYLOAD_LENGTH));
    return XYS_PREFIX + encodeCustomStr(jsonCompact({ ...SIGNATURE_DATA_TEMPLATE, x3: X3_PREFIX + x3sig }));
}

function randomUint32(): number {
    const out = new Uint32Array(1);
    crypto.getRandomValues(out);
    return out[0] >>> 0;
}

async function sha256Prefix(value: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", utf8(String(value)));
    return Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function finiteInteger(value: unknown, fallback: number, min: number, max: number): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

type SpiderV3State = {
    version: number;
    a1Tag: string;
    loadts: number;
    dsllt: number;
    mnsSeq: number;
    signCount: number;
    b1Seed: number;
    timeOrigin: number;
    webBuild: string;
    reset?: boolean;
};

async function normalizeSpiderV3State(
    cookieDict: Record<string, string>,
    suppliedState: unknown,
    nowMs = Date.now(),
): Promise<SpiderV3State> {
    const a1Tag = await sha256Prefix(cookieDict.a1 || "");
    const supplied = suppliedState && typeof suppliedState === "object" ? (suppliedState as Record<string, unknown>) : {};
    const suppliedLoadts = finiteInteger(supplied.loadts, 0, 1, Number.MAX_SAFE_INTEGER);
    const reusable = supplied.version === SPIDER_V3.schemaVersion
        && supplied.a1Tag === a1Tag
        && suppliedLoadts > 0;
    const cookieLoadts = /^\d{13}$/.test(cookieDict.loadts || "") ? Number(cookieDict.loadts) : 0;
    const loadts = reusable
        ? suppliedLoadts
        : (cookieLoadts || (nowMs - RNG.randint(50, 200)));
    const b1Seed = reusable
        ? finiteInteger(supplied.b1Seed, randomUint32(), 0, 0xffffffff)
        : randomUint32();
    return {
        version: SPIDER_V3.schemaVersion,
        a1Tag,
        loadts,
        dsllt: reusable ? finiteInteger(supplied.dsllt, loadts, 1, Number.MAX_SAFE_INTEGER) : loadts,
        mnsSeq: reusable ? finiteInteger(supplied.mnsSeq, 0, 0, 0x7fffffff) : 0,
        signCount: reusable ? finiteInteger(supplied.signCount, 0, 0, 0x7fffffff) : 0,
        b1Seed,
        timeOrigin: reusable && Number.isFinite(Number(supplied.timeOrigin))
            ? Number(supplied.timeOrigin)
            : loadts - (700 + (b1Seed % 1600)),
        webBuild: String(cookieDict.webBuild || supplied.webBuild || SPIDER_V3.webBuild),
        reset: !reusable,
    };
}

function spiderV3Telemetry(state: SpiderV3State): string {
    const seed = state.b1Seed >>> 0;
    const mouseCount = 45 + (seed % 11);
    const clickCount = 1 + ((seed >>> 5) % 3);
    const focusCount = 3 + ((seed >>> 9) % 4);
    const blurCount = Math.max(1, focusCount - 1);
    return `{mt:{to:${state.timeOrigin}},m:{me:${mouseCount},mm:${mouseCount},md:${clickCount},mu:${clickCount},c:${clickCount}},k:{},p:{ulr:1,ps:1,f:${focusCount},b:${blurCount},vc:0,rs:1,sc:0},st:{h:0,f:1,kr:0},ft:{ae:3.3656015629507223,ak:6.231183732330187,cdr:0.4096814442007536,bf:{ar:0.6210873146622735,fr:7.158084478545331},fi:${2151.1 + (seed % 200) / 10}}}`;
}

function generateSpiderV3B1(state: SpiderV3State, nowMs: number): string {
    const seed = state.b1Seed >>> 0;
    const mini = {
        x33: "0",
        x34: "0",
        x35: "0",
        x36: String(2 + (seed % 3)),
        x37: "0|0|0|0|0|0|0|0|0|1|0|0|1|0|0|0|0|1|1|0|0|0|0|0",
        x38: "0|0|1|0|1|0|0|0|0|0|1|0|1|0|1|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0",
        x39: String(21 + ((seed >>> 4) % 3)),
        x42: "3.5.4",
        x43: "Canvas not supported",
        x44: String(nowMs),
        x45: "__SEC_CAV__1-1-1-1-1|",
        x46: "false",
        x48: "",
        x49: "{list:[],type:}",
        x50: "131,88,103",
        x51: "",
        x52: "",
        x82: "1|_BHjFmfUMEtxhI|_AUuXfEG27Xa3x|__xhsPendingNotePoint25300ReportMap|__xhsReportedNotePoint25300RecordMap|setImDebugMode|anti_hp_sign_config|__rap_app_id__|__rap_report__|__rap_last_sign_cost__|__rap_last_transform_cost__|__rap_hijack_installed__|__ed1a7dddf7c818e4bd",
        x84: spiderV3Telemetry(state),
    };
    const cipher = rc4(utf8(B1_SECRET_KEY), utf8(jsonCompact(mini)));
    let binary = "";
    for (const byte of cipher) binary += String.fromCharCode(byte);
    return encodeCustom(utf8(binary));
}

function buildSpiderV3Payload(api: string, a1Value: string, context: { version: number; now: number; loadts: number; seq: number }): number[] {
    const a1Bytes = Array.from(utf8(a1Value));
    if (a1Bytes.length !== A1_LENGTH) {
        throw new Error(`Spider v3 requires a ${A1_LENGTH}-byte a1 cookie`);
    }
    const appBytes = Array.from(utf8(SPIDER_V3.appId));
    const version = context.version >>> 0;
    const versionByte = version & 0xff;
    const timestampBytes = intToLeBytes(context.now, 8);
    const md5Full = hexToBytes(md5Hex(api));
    const md5Api = hexToBytes(md5Hex(api));
    const dsSignature = customHashV2([...timestampBytes, ...md5Api]);
    const payload = [
        ...VERSION_BYTES,
        ...intToLeBytes(version, 4),
        ...timestampBytes,
        ...intToLeBytes(context.loadts, 8),
        ...intToLeBytes(context.seq, 4),
        ...intToLeBytes(SPIDER_V3.envConst, 4),
        ...intToLeBytes(utf8(api).length, 4),
        ...md5Full.slice(0, 8).map((byte) => byte ^ versionByte),
        a1Bytes.length,
        ...a1Bytes,
        appBytes.length,
        ...appBytes,
        1,
        versionByte ^ 115,
        ...SPIDER_V3.envFpTail,
        2,
        97,
        51,
        16,
        ...dsSignature.map((byte) => byte ^ versionByte),
    ];
    if (payload.length !== PAYLOAD_LENGTH) {
        throw new Error(`Spider v3 MNS payload length mismatch: ${payload.length}`);
    }
    return payload;
}

function signSpiderV3Comment(api: string, cookieDict: Record<string, string>, state: SpiderV3State, dsl: string) {
    const nextState: SpiderV3State = { ...state };
    nextState.mnsSeq += 1;
    nextState.signCount += 1;
    const now = Date.now();
    if (now - nextState.dsllt >= SPIDER_V3_DSLLT_REFRESH_MS) nextState.dsllt = now;
    const context = {
        now,
        loadts: nextState.loadts,
        seq: nextState.mnsSeq,
        version: randomUint32(),
    };
    const x3 = X3_PREFIX + encodeX3(xorTransform(buildSpiderV3Payload(api, cookieDict.a1 || "", context)));
    const xs = XYS_PREFIX + encodeCustomStr(jsonCompact({
        x0: SPIDER_V3.signVersion,
        x1: SPIDER_V3.appId,
        x2: SPIDER_V3.platform,
        x3,
        x4: "",
    }));
    const xt = String(now);
    const b1 = generateSpiderV3B1(nextState, now);
    const xsCommon = encodeCustomStr(jsonCompact({
        s0: 5,
        s1: "",
        x0: "1",
        x1: SPIDER_V3.signVersion,
        x2: SPIDER_V3.platform,
        x3: SPIDER_V3.appId,
        x4: nextState.webBuild,
        x5: cookieDict.a1,
        x6: "",
        x7: "",
        x8: b1,
        x9: crc32JsInt(b1),
        x10: nextState.signCount,
        x11: "normal",
        x12: `${nextState.dsllt};${dsl}`,
    }));
    delete nextState.reset;
    return {
        state: nextState,
        headers: {
            "x-s": xs,
            "x-t": xt,
            "x-s-common": xsCommon,
            "x-b3-traceid": b3TraceId(),
            "x-xray-traceid": xrayTraceId(now),
        },
    };
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

function bytesToHex(bytes: Uint8Array): string {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function signXyw(
    method: string,
    uri: string,
    a1Value: string,
    { appId = "xhs-pc-web", payload = null, timestampSec = null }: {
        appId?: string;
        payload?: Record<string, unknown> | null;
        timestampSec?: number | null;
    } = {},
): Promise<string> {
    const cleanUri = extractUri(uri);
    const tsSec = timestampSec === null ? Date.now() / 1000 : timestampSec;
    const contentString = buildContentString(method, cleanUri, payload);
    const timestampMs = String(Math.floor(tsSec * 1000));
    const x1 = md5Hex(`url=${contentString}`);
    const message = utf8(`x1=${x1};x2=${XYW_ENV_FLAGS};x3=${a1Value};x4=${timestampMs};`);
    const plaintext = utf8(bytesToBase64(message));
    const key = await crypto.subtle.importKey("raw", utf8(XYW_AES_KEY), "AES-CBC", false, ["encrypt"]);
    const encrypted = new Uint8Array(await crypto.subtle.encrypt(
        { name: "AES-CBC", iv: utf8(XYW_AES_IV) },
        key,
        plaintext,
    ));
    const signData = {
        signSvn: "56",
        signType: "x2",
        appId,
        signVersion: "1",
        payload: bytesToHex(encrypted),
    };
    return XYW_PREFIX + bytesToBase64(utf8(jsonCompact(signData)));
}

function generateB1(fp: Record<string, unknown>): string {
    const keys = ["x33", "x34", "x35", "x36", "x37", "x38", "x39", "x42", "x43", "x44", "x45", "x46", "x48", "x49", "x50", "x51", "x52", "x82"];
    const b1fp: Record<string, unknown> = {};
    for (const k of keys) b1fp[k] = fp[k];
    const cipher = rc4(utf8(B1_SECRET_KEY), utf8(jsonCompact(b1fp)));
    let cipherStr = "";
    for (const b of cipher) cipherStr += String.fromCharCode(b);
    const encodedUrl = pyQuote(cipherStr, "!*'()~_-");
    const b: number[] = [];
    for (const c of encodedUrl.split("%").slice(1)) {
        b.push(parseInt(c.slice(0, 2), 16));
        for (const ch of c.slice(2)) b.push(ch.charCodeAt(0));
    }
    return encodeCustom(b);
}

const GPU_VENDORS = [
    "Google Inc. (Intel)|ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E9B) Direct3D11 vs_5_0 ps_5_0, D3D11)",
    "Google Inc. (NVIDIA)|ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x0000250F) Direct3D11 vs_5_0 ps_5_0, D3D11)",
    "Google Inc. (AMD)|ANGLE (AMD, AMD Radeon RX 6600 (0x000073FF) Direct3D11 vs_5_0 ps_5_0, D3D11)",
];
const SCREEN_RES = ["1366;768", "1920;1080", "2560;1440"];
const pick = <T,>(arr: T[]): T => arr[RNG.randint(0, arr.length - 1)];
const randMd5 = () => md5Hex(RNG.randbytes(32));

function generateFingerprint(cookies: Record<string, string>) {
    const cookieString = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
    const [w, h] = pick(SCREEN_RES).split(";").map(Number);
    const incognito = RNG.randint(0, 99) < 95 ? "true" : "false";
    const [vendor, renderer] = pick(GPU_VENDORS).split("|");
    return {
        x1: UA, x2: "false", x3: "zh-CN", x4: pick([16, 24, 30, 32]), x5: pick([2, 4, 8, 16]), x6: "24",
        x7: `${vendor},${renderer}`, x8: pick([4, 6, 8, 12, 16]), x9: `${w};${h}`, x10: `${w};${h}`, x11: "-480", x12: "Asia/Shanghai",
        x13: incognito, x14: incognito, x15: incognito, x16: "false", x17: "false", x18: "un", x19: "Win32", x20: "",
        x21: "PDF Viewer,Chrome PDF Viewer", x22: randMd5(), x23: "false", x24: "false", x25: "false", x26: "false", x27: "false",
        x28: "0,false,false", x29: "4,7,8", x30: "swf object not loaded",
        x33: "0", x34: "0", x35: "0", x36: `${RNG.randint(1, 20)}`,
        x37: "0|0|0|0|0|0|0|0|0|1|0|0|0|0|0|0|0|0|1|0|0|0|0|0",
        x38: "0|0|1|0|1|0|0|0|0|0|1|0|1|0|1|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0",
        x39: 0, x40: "0", x41: "0", x42: "3.4.4", x43: randMd5(), x44: `${Date.now()}`,
        x45: "__SEC_CAV__1-1-1-1-1|__SEC_WSA__|", x46: "false", x47: "1|0|0|0|0|0",
        x48: "", x49: "{list:[],type:}", x50: "", x51: "", x52: "", x82: "_0x17a2|_0x1954",
        x53: randMd5(), x57: cookieString,
    };
}

function signXsCommon(cookieDict: Record<string, string>, fingerprint?: Record<string, unknown>): string {
    const fp = fingerprint || generateFingerprint(cookieDict);
    const b1 = generateB1(fp);
    return encodeCustomStr(jsonCompact({ ...SIGNATURE_XSCOMMON_TEMPLATE, x5: cookieDict.a1 || "", x8: b1, x9: crc32JsInt(b1) }));
}

const HEX_CHARS = "abcdef0123456789";
function b3TraceId(): string {
    let s = "";
    for (let i = 0; i < 16; i++) s += HEX_CHARS[RNG.randint(0, 15)];
    return s;
}

function xrayTraceId(tsMs?: number): string {
    const ms = tsMs || Date.now();
    const part1 = ((BigInt(ms) << 23n) | BigInt(RNG.randint(0, 8388607))).toString(16).padStart(16, "0");
    let part2 = "";
    for (let i = 0; i < 16; i++) part2 += HEX_CHARS[RNG.randint(0, 15)];
    return part1 + part2;
}

async function signHeaders(
    method: string,
    uri: string,
    cookieDict: Record<string, string>,
    {
        params = null,
        payload = null,
        timestampSec = null,
        signFormat = "xys",
    }: {
        params?: Record<string, unknown> | null;
        payload?: Record<string, unknown> | null;
        timestampSec?: number | null;
        signFormat?: "xys" | "xyw";
    } = {},
) {
    const tsSec = timestampSec === null ? Date.now() / 1000 : timestampSec;
    const m = method.toUpperCase();
    const requestData = m === "GET" ? params : payload;
    const xSignature = signFormat === "xyw"
        ? await signXyw(m, uri, cookieDict.a1 || "", { payload: requestData, timestampSec: tsSec })
        : signXs(m, uri, cookieDict.a1 || "", { payload: requestData, timestampSec: tsSec });
    return {
        "x-s": xSignature,
        "x-s-common": signXsCommon(cookieDict),
        "x-t": String(Math.floor(tsSec * 1000)),
        "x-b3-traceid": b3TraceId(),
        "x-xray-traceid": xrayTraceId(Math.floor(tsSec * 1000)),
    };
}

function parseCookies(s: string): Record<string, string> {
    const out: Record<string, string> = {};
    if (!s) return out;
    for (const part of s.split(";")) {
        const i = part.indexOf("=");
        if (i === -1) continue;
        out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return out;
}

function normalizePlatform(value: unknown): XhsBackendPlatform | "auto" {
    const platform = String(value || "").trim().toLowerCase();
    return platform === "xhs" || platform === "rednote" ? platform : "auto";
}

function platformConfig(value: unknown) {
    const norm = normalizePlatform(value);
    return norm === "rednote" ? XHS_PLATFORMS.rednote : XHS_PLATFORMS.xhs;
}

function platformForApiBase(base: string) {
    return String(base).includes("rednote.com") ? XHS_PLATFORMS.rednote : XHS_PLATFORMS.xhs;
}

function platformCacheKey(cookieStr: string): string {
    const a1 = parseCookies(cookieStr).a1 || "";
    return a1 ? md5Hex(a1).slice(0, 16) : "";
}

function getCachedPlatform(cookieStr: string, now = Date.now()): XhsBackendPlatform | "" {
    const key = platformCacheKey(cookieStr);
    const cached = key ? platformCache.get(key) : null;
    if (!cached) return "";
    if (cached.expiresAt <= now) {
        platformCache.delete(key);
        return "";
    }
    return cached.platform;
}

function cachePlatform(cookieStr: string, platform: XhsBackendPlatform, now = Date.now()): void {
    const key = platformCacheKey(cookieStr);
    if (key) platformCache.set(key, { platform, expiresAt: now + PLATFORM_CACHE_TTL_MS });
}

function clearCachedPlatform(cookieStr: string): void {
    const key = platformCacheKey(cookieStr);
    if (key) platformCache.delete(key);
}

function baseHeaders(cookieStr: string, apiBase = EDITH): Record<string, string> {
    const { webBase } = platformForApiBase(apiBase);
    return {
        accept: "application/json, text/plain, */*",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        "content-type": "application/json;charset=UTF-8",
        origin: webBase,
        referer: webBase + "/",
        "user-agent": UA,
        "sec-ch-ua": '"Not)A;Brand";v="8", "Chromium";v="138", "Microsoft Edge";v="138"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-site",
        "x-mns": "unload",
        cookie: cookieStr,
    };
}

function buildSignedQuery(params?: Record<string, unknown> | null): string {
    if (!params) return "";
    const keys = Object.keys(params);
    if (!keys.length) return "";
    return keys.map((k) => {
        const v = params[k];
        let s: string;
        if (Array.isArray(v)) s = v.map(String).join(",");
        else if (v !== null && v !== undefined) s = String(v);
        else s = "";
        return `${k}=${pyQuote(s, ",")}`;
    }).join("&");
}

async function readJsonResponse(resp: Response): Promise<Record<string, unknown>> {
    let data: Record<string, unknown>;
    try {
        data = (await resp.json()) as Record<string, unknown>;
    } catch {
        data = { success: false, msg: `HTTP ${resp.status} returned a non-JSON response` };
    }
    if (!resp.ok) {
        return { ...data, success: false, http_status: resp.status };
    }
    return data;
}

async function signedGet(
    base: string,
    uri: string,
    params: Record<string, unknown> | null,
    cookieStr: string,
    ck: Record<string, string>,
    extraHeaders: Record<string, string> = {},
) {
    const query = buildSignedQuery(params);
    const sig = await signHeaders("GET", uri, ck, { params: params || {} });
    const requestUri = uri + (query ? "?" + query : "");
    const resp = await fetch(base + requestUri, {
        method: "GET",
        headers: { ...baseHeaders(cookieStr, base), ...sig, ...extraHeaders },
    });
    return readJsonResponse(resp);
}

async function signedPost(
    base: string,
    uri: string,
    payload: Record<string, unknown>,
    cookieStr: string,
    ck: Record<string, string>,
    extraHeaders: Record<string, string> = {},
) {
    const sig = await signHeaders("POST", uri, ck, { payload });
    const resp = await fetch(base + uri, {
        method: "POST",
        headers: { ...baseHeaders(cookieStr, base), ...sig, ...extraHeaders },
        body: JSON.stringify(payload),
    });
    return readJsonResponse(resp);
}

function pickCover(nc: Record<string, unknown> | undefined): string {
    const cover = (nc?.cover as Record<string, unknown> | undefined) || {};
    const infoList = Array.isArray(cover.info_list) ? (cover.info_list as Array<{ url?: string }>) : [];
    const url = String(cover.url_default || cover.url_pre || cover.url || infoList[0]?.url || "");
    if (url) return url.replace(/^http:\/\//, "https://");
    const imageList = Array.isArray(nc?.image_list) ? (nc?.image_list as Array<Record<string, unknown>>) : [];
    const firstImg = imageList[0];
    const firstInfo = Array.isArray(firstImg?.info_list) ? (firstImg.info_list as Array<{ url?: string }>) : [];
    const fallbackUrl = String(firstImg?.url_default || firstImg?.url_pre || firstImg?.url || firstInfo[0]?.url || "");
    return fallbackUrl ? fallbackUrl.replace(/^http:\/\//, "https://") : "";
}

function normItem(item: Record<string, unknown>) {
    const nc = ((item.note_card || item.noteCard || item) as Record<string, unknown>) || {};
    const user = ((nc.user || {}) as Record<string, unknown>);
    const interact = ((nc.interact_info || nc.interactInfo || {}) as Record<string, unknown>);
    const liked = interact.liked_count ?? interact.likedCount ?? 0;
    const collected = interact.collected_count ?? interact.collectedCount ?? 0;
    const commentCount = interact.comment_count ?? interact.commentCount ?? 0;
    const id = String(item.id || nc.note_id || nc.id || "");
    const token = String(item.xsec_token || nc.xsec_token || "");
    return {
        id,
        note_id: id,
        noteId: id,
        xsec_token: token,
        xsecToken: token,
        title: String(nc.display_title || nc.title || ""),
        display_title: String(nc.display_title || nc.title || ""),
        desc: String(nc.desc || ""),
        type: String(nc.type || item.model_type || "normal"),
        user: {
            nickname: String(user.nickname || user.nick_name || ""),
            user_id: String(user.user_id || user.userId || ""),
        },
        nickname: String(user.nickname || ""),
        author: String(user.nickname || ""),
        authorId: String(user.user_id || user.userId || ""),
        interact_info: {
            liked_count: String(liked),
            collected_count: String(collected),
            comment_count: String(commentCount),
        },
        liked_count: String(liked),
        cover: { url_default: pickCover(nc) },
    };
}

type NormalizedComment = {
    id: string;
    comment_id: string;
    commentId: string;
    content: string;
    nickname: string;
    author_name: string;
    user: { nickname: string; user_id: string };
    like_count: unknown;
    likes: unknown;
    sub_comments: NormalizedComment[];
};

function normComment(c: Record<string, unknown>): NormalizedComment {
    const u = ((c.user_info || c.userInfo || c.user || {}) as Record<string, unknown>);
    const id = String(c.id || c.comment_id || c.commentId || "");
    const repliesRaw = Array.isArray(c.sub_comments) ? c.sub_comments
        : Array.isArray(c.subComments) ? c.subComments
        : Array.isArray(c.replies) ? c.replies
        : [];
    return {
        id,
        comment_id: id,
        commentId: id,
        content: String(c.content || c.text || ""),
        nickname: String(u.nickname || u.name || ""),
        author_name: String(u.nickname || u.name || ""),
        user: {
            nickname: String(u.nickname || u.name || ""),
            user_id: String(u.user_id || u.userId || ""),
        },
        like_count: c.like_count ?? c.likeCount ?? c.likes ?? "0",
        likes: c.like_count ?? c.likeCount ?? c.likes ?? "0",
        sub_comments: repliesRaw.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object")).map(normComment),
    };
}

function findCommentArray(value: unknown, depth = 0): Record<string, unknown>[] | null {
    if (depth > 5 || value == null) return null;
    if (Array.isArray(value)) {
        if (value.length === 0) return [];
        const first = value[0] as Record<string, unknown> | undefined;
        if (first && typeof first === "object" && (first.content != null || first.comment_id || first.commentId || first.id)) {
            return value.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
        }
        return null;
    }
    if (typeof value !== "object") return null;
    const obj = value as Record<string, unknown>;
    for (const key of ["comments", "comment_list", "commentList", "items", "list"]) {
        const found = findCommentArray(obj[key], depth + 1);
        if (found) return found;
    }
    for (const key of ["data", "result", "response"]) {
        const found = findCommentArray(obj[key], depth + 1);
        if (found) return found;
    }
    return null;
}

async function fetchSpiderV3Dsl(nowMs = Date.now()): Promise<string> {
    if (spiderV3DslCache.value && spiderV3DslCache.expiresAt > nowMs) {
        return spiderV3DslCache.value;
    }
    const response = await fetch(SPIDER_V3_DSL_URL, {
        method: "GET",
        headers: { accept: "*/*", referer: WWW + "/", "user-agent": SPIDER_V3.userAgent },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const source = await response.text();
    const match = source.match(/function\s+getdss\s*\(\s*\)\s*\{\s*return\s*['"](\d{13})['"]/);
    if (!match) throw new Error("getdss timestamp was not found");
    spiderV3DslCache = { value: match[1], expiresAt: nowMs + SPIDER_V3_DSL_TTL_MS };
    return match[1];
}

async function fetchExperimentalComments(cookieStr: string, noteId: string, xsecToken: string, sessionState?: unknown) {
    const cookieDict = parseCookies(cookieStr);
    const now = Date.now();
    const state = await normalizeSpiderV3State(cookieDict, sessionState, now);
    const dsl = await fetchSpiderV3Dsl(now);
    const params = {
        note_id: noteId,
        cursor: "",
        top_comment_id: "",
        image_formats: "jpg,webp,avif",
        xsec_token: xsecToken || "",
    };
    const uri = "/api/sns/web/v2/comment/page";
    const api = `${uri}?${buildSignedQuery(params)}`;
    const signed = signSpiderV3Comment(api, cookieDict, state, dsl);
    const response = await fetch(EDITH + api, {
        method: "GET",
        headers: {
            accept: "application/json, text/plain, */*",
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
            origin: WWW,
            referer: WWW + "/",
            priority: "u=1, i",
            "user-agent": SPIDER_V3.userAgent,
            "sec-fetch-dest": "empty",
            "sec-fetch-mode": "cors",
            "sec-fetch-site": "same-site",
            cookie: cookieStr,
            ...signed.headers,
        },
    });
    const raw = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status === 406) {
        return {
            success: false,
            http_status: 406,
            circuit_open: true,
            error: String(raw.msg || "HTTP 406"),
            session_state: signed.state,
        };
    }
    if (!response.ok || raw.success === false) {
        return {
            success: false,
            http_status: response.status,
            circuit_open: false,
            error: String(raw.msg || `HTTP ${response.status}`),
            session_state: signed.state,
        };
    }
    const dataObj = (raw.data as Record<string, unknown> | undefined) || {};
    const list = Array.isArray(dataObj.comments)
        ? (dataObj.comments as Record<string, unknown>[]).map(normComment).filter((c) => c.content)
        : [];
    return {
        success: true,
        comments: list,
        session_state: signed.state,
    };
}

async function checkLoginOnPlatform(cookieStr: string, platform: XhsBackendPlatform) {
    const config = platformConfig(platform);
    const ck = parseCookies(cookieStr);
    let r = await signedGet(config.apiBase, "/api/sns/web/v2/user/me", null, cookieStr, ck);
    let root = (r.data as Record<string, unknown> | undefined) || {};
    let d = ((root.user_info || root.userInfo || root.user || root) as Record<string, unknown>);
    let sessionOk = Boolean(r.success && (
        d.user_id || d.userId || root.user_id || root.userId
        || d.guest === false || root.guest === false
        || d.logged_in === true || d.loggedIn === true
    ));
    if (!sessionOk && config.key === "rednote") {
        const selfInfo = await signedGet(config.apiBase, "/api/sns/web/v1/user/selfinfo", null, cookieStr, ck);
        const selfRoot = (selfInfo.data as Record<string, unknown> | undefined) || {};
        const selfResult = (selfRoot.result as Record<string, unknown> | undefined) || {};
        if (selfResult.success === true) {
            r = selfInfo;
            root = selfRoot;
            d = ((selfResult.user_info || selfResult.userInfo || selfResult.user || selfResult) as Record<string, unknown>);
            sessionOk = true;
        }
    }
    const userId = String(d.user_id || d.userId || root.user_id || root.userId || "");
    return {
        logged_in: sessionOk,
        nickname: String(d.nickname || d.nick_name || root.nickname || ""),
        user_id: userId,
        red_id: String(d.red_id || d.redId || root.red_id || ""),
        platform: config.key,
        api_host: new URL(config.apiBase).host,
        web_host: new URL(config.webBase).host,
        http_status: r.http_status,
        raw: r,
    };
}

async function checkLogin(cookieStr: string, requestedPlatform: unknown = "auto") {
    const requested = normalizePlatform(requestedPlatform);
    const cached = requested === "auto" ? getCachedPlatform(cookieStr) : "";
    const candidates: XhsBackendPlatform[] = requested === "auto"
        ? Array.from(new Set([cached, "xhs", "rednote"].filter(Boolean))) as XhsBackendPlatform[]
        : [requested];
    let lastResult: Awaited<ReturnType<typeof checkLoginOnPlatform>> | null = null;
    for (const platform of candidates) {
        const result = await checkLoginOnPlatform(cookieStr, platform);
        lastResult = result;
        if (result.logged_in) {
            cachePlatform(cookieStr, platform);
            return result;
        }
    }
    clearCachedPlatform(cookieStr);
    return {
        ...(lastResult || {}),
        logged_in: false,
        platform: requested === "auto" ? undefined : requested,
        checked_platforms: candidates,
    };
}

async function resolvePlatform(cookieStr: string, requestedPlatform: unknown = "auto") {
    const requested = normalizePlatform(requestedPlatform);
    if (requested !== "auto") return { platform: requested as XhsBackendPlatform, login: null };
    const cached = getCachedPlatform(cookieStr);
    if (cached) return { platform: cached, login: null };
    const login = await checkLogin(cookieStr, "auto");
    return { platform: (login.platform || "") as XhsBackendPlatform | "", login };
}

async function listFeeds(
    cookieStr: string,
    {
        category = "homefeed_recommend",
        cursorScore = "",
        noteIndex = 0,
        refreshType = 1,
        unreadBeginNoteId = "",
        unreadEndNoteId = "",
        unreadNoteCount = 0,
    }: {
        category?: string;
        cursorScore?: string;
        noteIndex?: number;
        refreshType?: number;
        unreadBeginNoteId?: string;
        unreadEndNoteId?: string;
        unreadNoteCount?: number;
    } = {},
    platform: XhsBackendPlatform = "xhs",
) {
    const { apiBase } = platformConfig(platform);
    const ck = parseCookies(cookieStr);
    const payload = {
        cursor_score: cursorScore,
        num: 20,
        refresh_type: refreshType,
        note_index: noteIndex,
        unread_begin_note_id: unreadBeginNoteId,
        unread_end_note_id: unreadEndNoteId,
        unread_note_count: unreadNoteCount,
        category,
        search_key: "",
        need_num: 10,
        image_formats: IMG_FORMATS,
        need_filter_image: false,
    };
    const r = await signedPost(apiBase, "/api/sns/web/v1/homefeed", payload, cookieStr, ck);
    const dataObj = (r.data as Record<string, unknown> | undefined) || {};
    const items = Array.isArray(dataObj.items) ? (dataObj.items as Record<string, unknown>[]) : [];
    return {
        feeds: items.map(normItem),
        cursor_score: dataObj.cursor_score,
        success: Boolean(r.success),
        http_status: r.http_status,
        msg: r.msg,
        raw_error: r.success ? undefined : r,
    };
}

const SORT_MAP: Record<string, string> = {
    general: "general",
    time: "time_descending",
    hot: "popularity_descending",
    comment: "comment_descending",
    collect: "collect_descending",
};

function genSearchId(): string {
    const big = (BigInt(Date.now()) << 64n) + BigInt(Math.ceil(0x7ffffffe * Math.random()));
    const B36 = "0123456789abcdefghijklmnopqrstuvwxyz";
    let n = big;
    let s = "";
    if (n === 0n) return "0";
    while (n > 0n) {
        s = B36[Number(n % 36n)] + s;
        n /= 36n;
    }
    return s;
}

async function searchNotes(
    cookieStr: string,
    keyword: string,
    { page = 1, sort = "general" }: { page?: number; sort?: string } = {},
    platform: XhsBackendPlatform = "xhs",
) {
    const { apiBase } = platformConfig(platform);
    const ck = parseCookies(cookieStr);
    const st = SORT_MAP[sort] || "general";
    const payload = {
        keyword,
        page,
        page_size: 20,
        search_id: genSearchId(),
        sort: st,
        note_type: 0,
        ext_flags: [],
        filters: [
            { tags: [st], type: "sort_type" },
            { tags: ["不限"], type: "filter_note_type" },
            { tags: ["不限"], type: "filter_note_time" },
            { tags: ["不限"], type: "filter_note_range" },
            { tags: ["不限"], type: "filter_pos_distance" },
        ],
        geo: "",
        image_formats: IMG_FORMATS,
    };
    const r = await signedPost(apiBase, "/api/sns/web/v1/search/notes", payload, cookieStr, ck);
    const dataObj = (r.data as Record<string, unknown> | undefined) || {};
    const rawItems = Array.isArray(dataObj.items) ? (dataObj.items as Record<string, unknown>[]) : [];
    const items = rawItems.filter((it) => it.id && (it.note_card || it.model_type === "note"));
    return {
        feeds: items.map(normItem),
        success: Boolean(r.success),
        http_status: r.http_status,
        msg: r.msg,
        raw_error: r.success ? undefined : r,
    };
}

async function getFeedDetail(
    cookieStr: string,
    feedId: string,
    xsecToken: string,
    {
        xsecSource = "pc_feed",
        loadComments = true,
        spiderSessionState,
        skipExperimentalComments = false,
        platform = "xhs",
    }: {
        xsecSource?: string;
        loadComments?: boolean;
        spiderSessionState?: unknown;
        skipExperimentalComments?: boolean;
        platform?: XhsBackendPlatform;
    } = {},
) {
    const { apiBase } = platformConfig(platform);
    const ck = parseCookies(cookieStr);
    const payload = {
        source_note_id: feedId,
        image_formats: IMG_FORMATS,
        extra: { need_body_topic: "1" },
        xsec_source: xsecSource || "pc_feed",
        xsec_token: xsecToken || "",
    };
    const r = await signedPost(apiBase, "/api/sns/web/v1/feed", payload, cookieStr, ck, { "xy-direction": "13" });
    const dataObj = (r.data as Record<string, unknown> | undefined) || {};
    const items = Array.isArray(dataObj.items) ? (dataObj.items as Record<string, unknown>[]) : [];
    const nc = ((items[0]?.note_card || {}) as Record<string, unknown>);
    const rawTags = Array.isArray(nc.tag_list) ? (nc.tag_list as Array<{ name?: string }>) : [];
    const tags = rawTags.map((t) => String(t?.name || "").trim()).filter(Boolean);
    const note = {
        note_id: feedId,
        title: String(nc.title || ""),
        content: String(nc.desc || ""),
        desc: String(nc.desc || ""),
        type: String(nc.type || "normal"),
        tags,
        user: nc.user || {},
        interact_info: nc.interact_info || {},
        image_list: nc.image_list || [],
        cover_url: pickCover(nc),
        xsec_token: xsecToken || "",
    };

    const embeddedComments = findCommentArray(nc.comments) || [];
    let comments = embeddedComments.map(normComment).filter((c) => c.content);
    let commentsStatus = comments.length ? "loaded" : "not_requested";
    let spiderResultState: unknown = undefined;
    let circuitOpen = false;

    if (r.success && loadComments && comments.length === 0 && platform === "xhs" && !skipExperimentalComments) {
        try {
            const exp = await fetchExperimentalComments(cookieStr, feedId, xsecToken, spiderSessionState);
            spiderResultState = exp.session_state;
            if (exp.success && exp.comments) {
                comments = exp.comments;
                commentsStatus = comments.length ? "loaded" : "empty";
            } else {
                commentsStatus = "unavailable";
                if (exp.circuit_open) circuitOpen = true;
            }
        } catch {
            commentsStatus = "unavailable";
        }
    }

    return {
        data: {
            note,
            comments: { list: comments },
            comments_status: commentsStatus,
            circuit_open: circuitOpen || undefined,
            spider_session_state: spiderResultState,
        },
        success: Boolean(r.success),
        http_status: r.http_status,
        msg: r.msg,
        raw_error: r.success ? undefined : r,
    };
}

async function likeFeed(cookieStr: string, feedId: string, unlike = false, platform: XhsBackendPlatform = "xhs") {
    const { apiBase } = platformConfig(platform);
    const ck = parseCookies(cookieStr);
    const r = await signedPost(
        apiBase,
        unlike ? "/api/sns/web/v1/note/dislike" : "/api/sns/web/v1/note/like",
        { note_oid: feedId },
        cookieStr,
        ck,
    );
    return { success: Boolean(r.success), http_status: r.http_status, msg: r.msg, raw: r };
}

async function favoriteFeed(cookieStr: string, feedId: string, unfavorite = false, platform: XhsBackendPlatform = "xhs") {
    const { apiBase } = platformConfig(platform);
    const ck = parseCookies(cookieStr);
    const r = await signedPost(
        apiBase,
        unfavorite ? "/api/sns/web/v1/note/uncollect" : "/api/sns/web/v1/note/collect",
        unfavorite ? { note_ids: feedId } : { note_id: feedId },
        cookieStr,
        ck,
    );
    return { success: Boolean(r.success), http_status: r.http_status, msg: r.msg, raw: r };
}

export async function handleXhsLiteCommand(
    command: string,
    body: Record<string, unknown>,
    cookieStr: string,
    options?: { platform?: string },
): Promise<Record<string, unknown> | null> {
    if (command === "health") {
        return { status: "ok", backend: "xhs-lite", signing: "xhshow-pure-js" };
    }
    if (!cookieStr) {
        return { error: "未配置小红书 Cookie，请先在「轨迹」App 中粘贴小号 Cookie。", http_status: 401 };
    }
    if (!cookieStr.includes("a1=")) {
        return { error: "Cookie 缺少 a1 字段，请从网页版小红书复制完整请求 Cookie。", http_status: 400 };
    }

    const requestedPlatform = options?.platform || body.platform || "auto";
    if (command === "check-login") {
        return checkLogin(cookieStr, requestedPlatform);
    }

    const resolved = await resolvePlatform(cookieStr, requestedPlatform);
    if (!resolved.platform) {
        const checkedPlatforms =
            resolved.login && "checked_platforms" in resolved.login && Array.isArray(resolved.login.checked_platforms)
                ? resolved.login.checked_platforms
                : ["xhs", "rednote"];
        return {
            success: false,
            error: "这串 Cookie 在 xiaohongshu.com 和 rednote.com 都没有通过登录校验，请重新粘贴小号 Cookie。",
            checked_platforms: checkedPlatforms,
        };
    }

    const platform = resolved.platform;
    let result: Record<string, unknown> | null = null;
    switch (command) {
        case "list-feeds":
            result = await listFeeds(
                cookieStr,
                {
                    category: typeof body.category === "string" && body.category.trim() ? body.category.trim() : "homefeed_recommend",
                    cursorScore: typeof body.cursor_score === "string" ? body.cursor_score : "",
                    noteIndex: Number(body.note_index) || 0,
                    refreshType: Number(body.refresh_type) || 1,
                    unreadBeginNoteId: typeof body.unread_begin_note_id === "string" ? body.unread_begin_note_id : "",
                    unreadEndNoteId: typeof body.unread_end_note_id === "string" ? body.unread_end_note_id : "",
                    unreadNoteCount: Number(body.unread_note_count) || 0,
                },
                platform,
            );
            break;
        case "search":
            result = await searchNotes(
                cookieStr,
                String(body.keyword || "").trim(),
                {
                    page: Number(body.page) || 1,
                    sort: typeof body.sort_by === "string" ? body.sort_by : "general",
                },
                platform,
            );
            break;
        case "get-feed-detail":
            result = await getFeedDetail(
                cookieStr,
                String(body.feed_id || "").trim(),
                String(body.xsec_token || "").trim(),
                {
                    xsecSource: typeof body.xsec_source === "string" ? body.xsec_source : "pc_feed",
                    loadComments: body.load_all_comments !== false,
                    spiderSessionState: body.spider_session_state,
                    skipExperimentalComments: body.skip_experimental_comments === true,
                    platform,
                },
            );
            break;
        case "like-feed":
            result = await likeFeed(cookieStr, String(body.feed_id || "").trim(), Boolean(body.unlike), platform);
            break;
        case "favorite-feed":
            result = await favoriteFeed(cookieStr, String(body.feed_id || "").trim(), Boolean(body.unfavorite), platform);
            break;
        default:
            return null;
    }

    return result ? { ...result, platform } : null;
}
