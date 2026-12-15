/**
 * 局部重绘 / 擦除的本地贴回：遮罩外逐像素用原图，遮罩内用模型结果。
 * 上游聚合厂商普遍不尊重遮罩，整张图被重画，所以合成必须在这里兜底。
 * 纯计算部分不碰 DOM（测试直接喂 RGBA）；DOM 包装负责解码 / 编码。
 */

export type Rgba = Uint8ClampedArray | Uint8Array;

export type CompositeInput = {
    source: Rgba;
    sourceWidth: number;
    sourceHeight: number;
    /** 只用 alpha 通道：alpha > 0 视为要改的部分（白笔迹 / 黑底透明洞两种写法都认） */
    mask: Rgba;
    maskWidth: number;
    maskHeight: number;
    result: Rgba;
    resultWidth: number;
    resultHeight: number;
    /** 羽化半径（原图像素），只向内收：遮罩外一个像素都不许被改 */
    feather?: number;
};

const MASK_ON = 32;

/** 发给上游的遮罩说明：与黑底透明洞遮罩一致（模型必须先知道第二张是什么） */
export const MASK_SENTENCE = "第二张是遮罩图：黑色区域保持不变，透明洞里的内容按说明修改";

export function defaultFeather(width: number, height: number): number {
    return Math.min(6, Math.max(2, Math.round(Math.max(width, height) / 160)));
}

/** cover：模型结果等比放大铺满原图再居中裁切，返回原图像素 → 结果图坐标的换算 */
export function coverMapping(sourceWidth: number, sourceHeight: number, resultWidth: number, resultHeight: number) {
    if (!(sourceWidth > 0) || !(sourceHeight > 0) || !(resultWidth > 0) || !(resultHeight > 0)) return { scale: 1, offsetX: 0, offsetY: 0 };
    const scale = Math.max(sourceWidth / resultWidth, sourceHeight / resultHeight);
    return { scale, offsetX: (sourceWidth - resultWidth * scale) / 2, offsetY: (sourceHeight - resultHeight * scale) / 2 };
}

/** 遮罩 alpha → 原图分辨率下的 on/off（越界当关闭） */
function maskInside(input: CompositeInput, w: number, h: number): Uint8Array {
    const inside = new Uint8Array(w * h);
    const mw = input.maskWidth, mh = input.maskHeight;
    for (let y = 0; y < h; y++) {
        const my = Math.min(mh - 1, Math.floor(((y + .5) * mh) / h));
        for (let x = 0; x < w; x++) {
            const mx = Math.min(mw - 1, Math.floor(((x + .5) * mw) / w));
            if (input.mask[(my * mw + mx) * 4 + 3] >= MASK_ON) inside[y * w + x] = 1;
        }
    }
    return inside;
}

/** 半径 r 的盒式腐蚀：只留「离遮罩边界至少 r 像素」的核心（出界当内部，图像边缘不内缩） */
function erode(inside: Uint8Array, w: number, h: number, r: number): Uint8Array {
    const tmp = new Uint8Array(w * h);
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        const row = y * w;
        let off = 0;
        for (let x = 0; x <= r && x < w; x++) if (!inside[row + x]) off++;
        for (let x = 0; x < w; x++) {
            if (x > 0) {
                const add = x + r, sub = x - 1 - r;
                if (add < w && !inside[row + add]) off++;
                if (sub >= 0 && !inside[row + sub]) off--;
            }
            tmp[row + x] = off ? 0 : 1;
        }
    }
    for (let x = 0; x < w; x++) {
        let off = 0;
        for (let y = 0; y <= r && y < h; y++) if (!tmp[y * w + x]) off++;
        for (let y = 0; y < h; y++) {
            if (y > 0) {
                const add = y + r, sub = y - 1 - r;
                if (add < h && !tmp[add * w + x]) off++;
                if (sub >= 0 && !tmp[sub * w + x]) off--;
            }
            out[y * w + x] = off ? 0 : 1;
        }
    }
    return out;
}

/** 归一化盒式模糊（窗口贴图像边缘时按实际像素数平均，图像边缘不衰减）；内部恒为 1 */
function soften(core: Uint8Array, w: number, h: number, r: number): Float32Array {
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        const row = y * w;
        let sum = 0;
        for (let x = 0; x <= r && x < w; x++) sum += core[row + x];
        for (let x = 0; x < w; x++) {
            if (x > 0) {
                const add = x + r, sub = x - 1 - r;
                if (add < w) sum += core[row + add];
                if (sub >= 0) sum -= core[row + sub];
            }
            const from = Math.max(0, x - r), to = Math.min(w - 1, x + r);
            tmp[row + x] = sum / (to - from + 1);
        }
    }
    for (let x = 0; x < w; x++) {
        let sum = 0;
        for (let y = 0; y <= r && y < h; y++) sum += tmp[y * w + x];
        for (let y = 0; y < h; y++) {
            if (y > 0) {
                const add = y + r, sub = y - 1 - r;
                if (add < h) sum += tmp[add * w + x];
                if (sub >= 0) sum -= tmp[sub * w + x];
            }
            const from = Math.max(0, y - r), to = Math.min(h - 1, y + r);
            out[y * w + x] = sum / (to - from + 1);
        }
    }
    return out;
}

/**
 * 合成：输出尺寸恒为原图尺寸。遮罩外逐字节等于原图，遮罩内取模型结果，边界羽化只向内收。
 * 尺寸为 0 / 数组长度对不上 / 没有可用遮罩时安全返回 null（空遮罩返回原图副本）。
 */
export function compositeMasked(input: CompositeInput): Uint8ClampedArray<ArrayBuffer> | null {
    const w = Math.floor(Number(input.sourceWidth)), h = Math.floor(Number(input.sourceHeight));
    const rw = Math.floor(Number(input.resultWidth)), rh = Math.floor(Number(input.resultHeight));
    const mw = Math.floor(Number(input.maskWidth)), mh = Math.floor(Number(input.maskHeight));
    if (!(w > 0) || !(h > 0) || !(rw > 0) || !(rh > 0) || !(mw > 0) || !(mh > 0)) return null;
    if (input.source.length < w * h * 4 || input.result.length < rw * rh * 4 || input.mask.length < mw * mh * 4) return null;

    const out: Uint8ClampedArray<ArrayBuffer> = new Uint8ClampedArray(w * h * 4);
    out.set(input.source.subarray(0, w * h * 4));

    const inside = maskInside(input, w, h);
    let painted = 0;
    for (let i = 0; i < inside.length; i++) painted += inside[i];
    if (!painted) return out;

    const asked = Number(input.feather);
    const feather = Math.max(0, Math.floor(Number.isFinite(asked) && input.feather !== undefined ? asked : defaultFeather(w, h)));
    const alpha = feather > 0 ? soften(erode(inside, w, h, Math.ceil(feather / 2)), w, h, Math.floor(feather / 2)) : null;
    const { scale, offsetX, offsetY } = coverMapping(w, h, rw, rh);
    for (let y = 0; y < h; y++) {
        const sy = Math.min(rh - 1, Math.max(0, Math.floor((y + .5 - offsetY) / scale)));
        for (let x = 0; x < w; x++) {
            const p = y * w + x;
            const a = alpha ? alpha[p] : inside[p];
            if (a <= 0) continue;
            const sx = Math.min(rw - 1, Math.max(0, Math.floor((x + .5 - offsetX) / scale)));
            const si = (sy * rw + sx) * 4, ti = p * 4;
            if (a >= 1) {
                out[ti] = input.result[si]; out[ti + 1] = input.result[si + 1]; out[ti + 2] = input.result[si + 2]; out[ti + 3] = input.result[si + 3];
                continue;
            }
            for (let c = 0; c < 4; c++) out[ti + c] = out[ti + c] + (input.result[si + c] - out[ti + c]) * a;
        }
    }
    return out;
}

function loadImage(src: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error("图片加载失败"));
        im.src = src;
    });
}

function canvasOf(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width));
    canvas.height = Math.max(1, Math.round(height));
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("画布不可用");
    return { canvas, ctx };
}

async function pixelsOf(src: string): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
    const im = await loadImage(src);
    const width = im.naturalWidth, height = im.naturalHeight;
    if (!(width > 0) || !(height > 0)) throw new Error("图片尺寸为 0");
    const { ctx } = canvasOf(width, height);
    ctx.drawImage(im, 0, 0);
    return { data: ctx.getImageData(0, 0, width, height).data, width, height };
}

/**
 * 模型结果贴回原图（data URL 进、data URL 出）。比例不一致按 cover 对齐，不再整图替换。
 * 读图 / 解码 / 合成任一步失败都只返回 null 并留一条 warn，调用方用模型原结果兜底。
 */
export async function compositeMaskedImage(opts: { source: string; mask: string; result: string; feather?: number }): Promise<string | null> {
    try {
        const [source, mask, result] = await Promise.all([pixelsOf(opts.source), pixelsOf(opts.mask), pixelsOf(opts.result)]);
        const data = compositeMasked({
            source: source.data, sourceWidth: source.width, sourceHeight: source.height,
            mask: mask.data, maskWidth: mask.width, maskHeight: mask.height,
            result: result.data, resultWidth: result.width, resultHeight: result.height,
            feather: opts.feather,
        });
        if (!data) {
            console.warn("[canvas] 局部合成跳过：图片数据不可用", { source: source.width + "x" + source.height, result: result.width + "x" + result.height });
            return null;
        }
        const { canvas, ctx } = canvasOf(source.width, source.height);
        ctx.putImageData(new ImageData(data, source.width, source.height), 0, 0);
        return canvas.toDataURL("image/png");
    } catch (error) {
        console.warn("[canvas] 局部合成失败，改用模型结果", error);
        return null;
    }
}

/**
 * 遮罩图像素表：涂抹处（alpha >= 32）输出完全透明的洞，其余输出不透明黑；输出尺寸 = width×height。
 * 不走 destination-out 的软扣减——画布笔迹是 55% 白，扣减只会得到半透明暗洞，遮罩语义会失真。
 */
export function maskPatternPixels(mask: Rgba, maskWidth: number, maskHeight: number, width: number, height: number): Uint8ClampedArray<ArrayBuffer> | null {
    const mw = Math.floor(Number(maskWidth)), mh = Math.floor(Number(maskHeight));
    const w = Math.floor(Number(width)), h = Math.floor(Number(height));
    if (!(mw > 0) || !(mh > 0) || !(w > 0) || !(h > 0)) return null;
    if (mask.length < mw * mh * 4) return null;
    const out: Uint8ClampedArray<ArrayBuffer> = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
        const my = Math.min(mh - 1, Math.floor(((y + .5) * mh) / h));
        for (let x = 0; x < w; x++) {
            const mx = Math.min(mw - 1, Math.floor(((x + .5) * mw) / w));
            out[(y * w + x) * 4 + 3] = mask[(my * mw + mx) * 4 + 3] >= MASK_ON ? 0 : 255;
        }
    }
    return out;
}

/** 发给上游的遮罩图：不透明黑底 + 涂抹处完全透明（透明洞 = 要处理的部分），尺寸按发出去的原图 */
export async function maskPatternDataUrl(mask: string, width: number, height: number): Promise<string> {
    if (!(width > 0) || !(height > 0)) throw new Error("原图尺寸不可用，无法生成遮罩图");
    const m = await pixelsOf(mask);
    const w = Math.max(1, Math.round(width)), h = Math.max(1, Math.round(height));
    const pixels = maskPatternPixels(m.data, m.width, m.height, w, h);
    if (!pixels) throw new Error("遮罩数据不可用，无法生成遮罩图");
    const { canvas, ctx } = canvasOf(w, h);
    ctx.putImageData(new ImageData(pixels, w, h), 0, 0);
    return canvas.toDataURL("image/png");
}
