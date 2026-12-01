/**
 * 纯 TypeScript GIF87a / GIF89a 多帧解码与合成器：
 *  - 零外部依赖、零 WebCodecs 进程间通信（彻底规避安卓 WebView 中 ImageDecoder.decode 挂起/死锁的问题）
 *  - 支持调色板（全局/局部）、透明色、隔行扫描（Interlaced）与处置方式（Disposal 0/1/2/3）
 *  - 单遍线性扫描 + 仅按需保存抽样目标帧，几十 KB 动图可在数毫秒内完成拆帧
 */

export interface DecodedGifFrame {
    index: number;
    width: number;
    height: number;
    rgba: Uint8ClampedArray;
}

export interface DecodedGifResult {
    width: number;
    height: number;
    totalFrames: number;
    frames: DecodedGifFrame[];
}

function readSubBlocks(bytes: Uint8Array, offset: number): { data: Uint8Array; nextOffset: number } {
    const chunks: Uint8Array[] = [];
    let totalLen = 0;
    let pos = offset;
    while (pos < bytes.length) {
        const size = bytes[pos++];
        if (size === 0) break;
        const end = Math.min(pos + size, bytes.length);
        const slice = bytes.subarray(pos, end);
        chunks.push(slice);
        totalLen += slice.length;
        pos = end;
    }
    const out = new Uint8Array(totalLen);
    let writePos = 0;
    for (const chunk of chunks) {
        out.set(chunk, writePos);
        writePos += chunk.length;
    }
    return { data: out, nextOffset: pos };
}

function skipSubBlocks(bytes: Uint8Array, offset: number): number {
    let pos = offset;
    while (pos < bytes.length) {
        const size = bytes[pos++];
        if (size === 0) break;
        pos = Math.min(pos + size, bytes.length);
    }
    return pos;
}

function decodeLzw(minCodeSize: number, data: Uint8Array, pixelCount: number): Uint8Array {
    const output = new Uint8Array(pixelCount);
    if (minCodeSize < 2 || minCodeSize > 11) return output;

    const clearCode = 1 << minCodeSize;
    const eoiCode = clearCode + 1;
    const MAX_TABLE = 4096;

    const prefix = new Int32Array(MAX_TABLE);
    const suffix = new Uint8Array(MAX_TABLE);
    const pixelStack = new Uint8Array(MAX_TABLE + 1);

    let codeSize = minCodeSize + 1;
    let codeMask = (1 << codeSize) - 1;
    let nextCode = eoiCode + 1;
    let oldCode = -1;
    let firstChar = 0;

    for (let i = 0; i < clearCode; i += 1) {
        prefix[i] = -1;
        suffix[i] = i;
    }

    let bitBuf = 0;
    let bitCount = 0;
    let bytePos = 0;
    let outPos = 0;

    const readCode = (): number => {
        while (bitCount < codeSize) {
            if (bytePos >= data.length) return -1;
            bitBuf |= data[bytePos++] << bitCount;
            bitCount += 8;
        }
        const code = bitBuf & codeMask;
        bitBuf >>= codeSize;
        bitCount -= codeSize;
        return code;
    };

    while (outPos < pixelCount) {
        const code = readCode();
        if (code < 0 || code === eoiCode) break;

        if (code === clearCode) {
            codeSize = minCodeSize + 1;
            codeMask = (1 << codeSize) - 1;
            nextCode = eoiCode + 1;
            oldCode = -1;
            continue;
        }

        if (oldCode === -1) {
            if (code >= clearCode) continue;
            output[outPos++] = suffix[code];
            oldCode = code;
            firstChar = code;
            continue;
        }

        let inCode = code;
        let stackTop = 0;

        if (code >= nextCode) {
            if (code > nextCode) break;
            pixelStack[stackTop++] = firstChar;
            inCode = oldCode;
        }

        let guard = 0;
        while (inCode >= clearCode && guard++ < MAX_TABLE) {
            if (inCode >= MAX_TABLE) break;
            pixelStack[stackTop++] = suffix[inCode];
            inCode = prefix[inCode];
        }
        if (inCode < 0 || inCode >= MAX_TABLE) break;

        firstChar = suffix[inCode];
        pixelStack[stackTop++] = firstChar;

        if (nextCode < MAX_TABLE) {
            prefix[nextCode] = oldCode;
            suffix[nextCode] = firstChar;
            nextCode += 1;
            if (nextCode > codeMask && codeSize < 12) {
                codeSize += 1;
                codeMask = (1 << codeSize) - 1;
            }
        }
        oldCode = code;

        while (stackTop > 0 && outPos < pixelCount) {
            output[outPos++] = pixelStack[--stackTop];
        }
    }

    return output;
}

const INTERLACE_OFFSETS = [0, 4, 2, 1];
const INTERLACE_STEPS = [8, 8, 4, 2];

function buildDeinterlaceRowOrder(height: number): Int32Array {
    const map = new Int32Array(height);
    let srcRow = 0;
    for (let pass = 0; pass < 4; pass += 1) {
        for (let y = INTERLACE_OFFSETS[pass]; y < height; y += INTERLACE_STEPS[pass]) {
            if (srcRow < height) map[srcRow++] = y;
        }
    }
    return map;
}

function countGifFramesQuick(bytes: Uint8Array): number {
    if (bytes.length < 14) return 0;
    const sig = String.fromCharCode(...bytes.subarray(0, 6));
    if (sig !== "GIF87a" && sig !== "GIF89a") return 0;

    const packed = bytes[10];
    const hasGct = (packed & 0x80) !== 0;
    const gctSize = hasGct ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
    let pos = 13 + gctSize;
    let frames = 0;

    while (pos < bytes.length) {
        const block = bytes[pos++];
        if (block === 0x3b) break;
        if (block === 0x21) {
            if (pos >= bytes.length) break;
            pos += 1; // extension label
            pos = skipSubBlocks(bytes, pos);
        } else if (block === 0x2c) {
            if (pos + 9 > bytes.length) break;
            const imgPacked = bytes[pos + 8];
            const hasLct = (imgPacked & 0x80) !== 0;
            const lctSize = hasLct ? 3 * (1 << ((imgPacked & 0x07) + 1)) : 0;
            pos += 9 + lctSize;
            if (pos >= bytes.length) break;
            pos += 1; // LZW min code size
            pos = skipSubBlocks(bytes, pos);
            frames += 1;
        } else {
            break;
        }
    }
    return frames;
}

function pickSampleIndices(totalFrames: number, maxFrames: number): number[] {
    if (totalFrames <= 1) return [0];
    if (totalFrames <= maxFrames) {
        return Array.from({ length: totalFrames }, (_, i) => i);
    }
    const indices: number[] = [];
    for (let i = 0; i < maxFrames; i += 1) {
        const idx = Math.round((i * (totalFrames - 1)) / (maxFrames - 1));
        if (indices[indices.length - 1] !== idx) indices.push(idx);
    }
    return indices;
}

/**
 * 解析 GIF 二进制并按需抽取最多 maxSampleFrames 帧已完成 Disposal 合成的 RGBA 图像。
 */
export function decodeGifFramesPureJs(
    bytes: Uint8Array,
    maxSampleFrames = 9,
): DecodedGifResult | null {
    if (bytes.length < 14) return null;
    const sig = String.fromCharCode(...bytes.subarray(0, 6));
    if (sig !== "GIF87a" && sig !== "GIF89a") return null;

    const totalFrames = countGifFramesQuick(bytes);
    if (totalFrames <= 1) return null;

    const screenW = bytes[6] | (bytes[7] << 8);
    const screenH = bytes[8] | (bytes[9] << 8);
    if (screenW <= 0 || screenH <= 0 || screenW > 4096 || screenH > 4096) return null;

    const packed = bytes[10];
    const hasGct = (packed & 0x80) !== 0;
    const gctCount = hasGct ? 1 << ((packed & 0x07) + 1) : 0;
    let pos = 13;
    const globalColorTable = hasGct ? bytes.subarray(pos, pos + gctCount * 3) : null;
    pos += gctCount * 3;

    const sampleSet = new Set(pickSampleIndices(totalFrames, maxSampleFrames));
    const maxTargetIndex = Math.max(...sampleSet);

    const canvasRgba = new Uint8ClampedArray(screenW * screenH * 4);
    const results: DecodedGifFrame[] = [];

    let disposalMethod = 0;
    let transparentFlag = false;
    let transparentIndex = -1;
    let frameIndex = 0;

    while (pos < bytes.length && frameIndex <= maxTargetIndex) {
        const block = bytes[pos++];
        if (block === 0x3b) break;

        if (block === 0x21) {
            if (pos >= bytes.length) break;
            const extLabel = bytes[pos++];
            if (extLabel === 0xf9 && pos + 5 < bytes.length && bytes[pos] === 4) {
                const gcePacked = bytes[pos + 1];
                disposalMethod = (gcePacked >> 2) & 0x07;
                transparentFlag = (gcePacked & 0x01) !== 0;
                transparentIndex = bytes[pos + 4];
                pos += 6; // blockSize(1) + payload(4) + terminator(1)
            } else {
                pos = skipSubBlocks(bytes, pos);
            }
            continue;
        }

        if (block === 0x2c) {
            if (pos + 9 > bytes.length) break;
            const left = bytes[pos] | (bytes[pos + 1] << 8);
            const top = bytes[pos + 2] | (bytes[pos + 3] << 8);
            const fw = bytes[pos + 4] | (bytes[pos + 5] << 8);
            const fh = bytes[pos + 6] | (bytes[pos + 7] << 8);
            const imgPacked = bytes[pos + 8];
            pos += 9;

            const hasLct = (imgPacked & 0x80) !== 0;
            const interlaced = (imgPacked & 0x40) !== 0;
            const lctCount = hasLct ? 1 << ((imgPacked & 0x07) + 1) : 0;
            const activeTable = hasLct
                ? bytes.subarray(pos, pos + lctCount * 3)
                : globalColorTable;
            pos += lctCount * 3;

            if (pos >= bytes.length) break;
            const minCodeSize = bytes[pos++];
            const { data: compressedData, nextOffset } = readSubBlocks(bytes, pos);
            pos = nextOffset;

            let prevSnapshot: Uint8ClampedArray | null = null;
            if (disposalMethod === 3) {
                prevSnapshot = new Uint8ClampedArray(canvasRgba);
            }

            if (fw > 0 && fh > 0 && activeTable) {
                const indices = decodeLzw(minCodeSize, compressedData, fw * fh);
                const rowMap = interlaced ? buildDeinterlaceRowOrder(fh) : null;

                for (let row = 0; row < fh; row += 1) {
                    const dstY = top + (rowMap ? rowMap[row] : row);
                    if (dstY < 0 || dstY >= screenH) continue;
                    const srcRowOffset = row * fw;
                    const dstRowOffset = dstY * screenW;

                    for (let col = 0; col < fw; col += 1) {
                        const dstX = left + col;
                        if (dstX < 0 || dstX >= screenW) continue;
                        const colorIdx = indices[srcRowOffset + col];
                        if (transparentFlag && colorIdx === transparentIndex) continue;

                        const rgbOff = colorIdx * 3;
                        if (rgbOff + 2 >= activeTable.length) continue;

                        const rgbaOff = (dstRowOffset + dstX) * 4;
                        canvasRgba[rgbaOff] = activeTable[rgbOff];
                        canvasRgba[rgbaOff + 1] = activeTable[rgbOff + 1];
                        canvasRgba[rgbaOff + 2] = activeTable[rgbOff + 2];
                        canvasRgba[rgbaOff + 3] = 255;
                    }
                }
            }

            if (sampleSet.has(frameIndex)) {
                results.push({
                    index: frameIndex,
                    width: screenW,
                    height: screenH,
                    rgba: new Uint8ClampedArray(canvasRgba),
                });
            }

            if (disposalMethod === 2) {
                for (let row = 0; row < fh; row += 1) {
                    const dstY = top + row;
                    if (dstY < 0 || dstY >= screenH) continue;
                    const dstRowOffset = dstY * screenW;
                    for (let col = 0; col < fw; col += 1) {
                        const dstX = left + col;
                        if (dstX < 0 || dstX >= screenW) continue;
                        const rgbaOff = (dstRowOffset + dstX) * 4;
                        canvasRgba[rgbaOff] = 0;
                        canvasRgba[rgbaOff + 1] = 0;
                        canvasRgba[rgbaOff + 2] = 0;
                        canvasRgba[rgbaOff + 3] = 0;
                    }
                }
            } else if (disposalMethod === 3 && prevSnapshot) {
                canvasRgba.set(prevSnapshot);
            }

            disposalMethod = 0;
            transparentFlag = false;
            transparentIndex = -1;
            frameIndex += 1;
            continue;
        }

        break;
    }

    if (results.length <= 1) return null;
    return {
        width: screenW,
        height: screenH,
        totalFrames,
        frames: results,
    };
}
