// Checks a request from the image editor's AI tool (@synapeditor/image-editor) before the
// server spends its own key on it. The body is { image, mask, alphaMask, prompt, preset },
// plus scale for the enlarge buttons and count when the user picks how many results to get.
// Ported from the editor repo (server/util/imageEditRequest.ts); keep the two in step.

const PNG_DATA_URL = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/;

// One image as a data URL. A png of up to 2048px a side fits with room to spare.
const MAX_IMAGE_LENGTH = 25 * 1024 * 1024;
const MAX_PROMPT_LENGTH = 4000;
const MAX_PRESET_LENGTH = 100;
// Results per request. Each one is billed, and the editor lets the user pick at most 4.
const MAX_RESULT_COUNT = 4;

// Enlarge factors the editor sends (its AI_SCALE_MIN and AI_SCALE_MAX).
const SCALE_MIN = 2;
const SCALE_MAX = 4;

// Result sizes the OpenAI image edit (gpt-image-2) accepts: each side a multiple of 16 and
// not too few pixels (512x512 refused, 1024x768 accepted, measured). The upper limits and
// the ratio are not in the official docs, so they are kept on the safe side.
const UPSCALE_SIZE_STEP = 16;
const UPSCALE_MIN_PIXELS = 1024 * 768;
const UPSCALE_MAX_SIDE = 3840;
const UPSCALE_MAX_PIXELS = 3840 * 2160;
const UPSCALE_MAX_RATIO = 3;

// The editor shows `error` to the user as it is, so these are sentences for the user and
// say nothing about the server.
const MESSAGES = {
    request: { ko: '요청 형식이 올바르지 않습니다.', en: 'The request is not valid.' },
    image: { ko: '이미지를 읽을 수 없습니다.', en: 'The image could not be read.' },
    prompt: { ko: '요청 문구가 너무 깁니다.', en: 'The prompt is too long.' },
    ratio: { ko: '가로세로 비율이 3:1 보다 긴 사진은 키울 수 없습니다.', en: 'An image longer than 3:1 cannot be enlarged.' },
    unavailable: { ko: '지금은 AI 편집을 쓸 수 없습니다.', en: 'AI editing is not available right now.' },
    failed: { ko: '이미지를 만들지 못했습니다. 잠시 뒤 다시 시도해 주세요.', en: 'The image could not be made. Please try again later.' },
    busy: { ko: '요청이 너무 많습니다. 잠시 뒤 다시 시도해 주세요.', en: 'Too many requests. Please try again in a moment.' },
    daily: { ko: '오늘 이 데모에서 쓸 수 있는 AI 편집을 모두 썼습니다. 내일 다시 시도해 주세요.', en: 'The AI edits for this demo are used up for today. Please try again tomorrow.' }
};

// 'ko' when the Accept-Language header puts Korean first, otherwise 'en'.
function pickLanguage(header) {
    return /^\s*ko\b/i.test(String(header || '')) ? 'ko' : 'en';
}

function message(kind, lang) {
    return MESSAGES[kind][lang === 'ko' ? 'ko' : 'en'];
}

// The count from the browser is not trusted: anything but a whole number from 1 is 1, and
// more than the maximum is cut to it. Each result is billed.
function readCount(value) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        return 1;
    }

    return Math.min(value, MAX_RESULT_COUNT);
}

// The base64 part of a png data URL, or null. Only inline png data passes, so the server
// never follows an address the caller gave it.
function readPngDataUrl(value) {
    if (typeof value !== 'string' || value.length > MAX_IMAGE_LENGTH) {
        return null;
    }

    const matched = PNG_DATA_URL.exec(value);

    return matched ? matched[1] : null;
}

// Width and height from the png header (IHDR). Decodes only the first 24 bytes (32 base64
// characters), so a large image is not decoded whole.
function readPngSize(base64) {
    const head = Buffer.from(String(base64).slice(0, 32), 'base64');

    if (head.length < 24 || head.toString('latin1', 1, 4) !== 'PNG' || head.toString('latin1', 12, 16) !== 'IHDR') {
        return null;
    }

    const width = head.readUInt32BE(16);
    const height = head.readUInt32BE(20);

    return width > 0 && height > 0 ? { width, height } : null;
}

// The result size to ask the upstream for when enlarging by `scale`. The exact size cannot
// always be asked for (multiples of 16, pixel limits), so this picks the nearest one it
// accepts; the editor fits the result to the exact size afterwards. null when the image is
// longer than the ratio allows.
function getUpscaleRequestSize(width, height, scale) {
    if (Math.max(width, height) / Math.min(width, height) > UPSCALE_MAX_RATIO) {
        return null;
    }

    let factor = scale;

    if (width * height * factor * factor < UPSCALE_MIN_PIXELS) {
        factor = Math.sqrt(UPSCALE_MIN_PIXELS / (width * height));
    }

    factor = Math.min(factor, UPSCALE_MAX_SIDE / Math.max(width, height), Math.sqrt(UPSCALE_MAX_PIXELS / (width * height)));

    // Rounding up keeps the minimum; a side the rounding pushes past the limit drops one step.
    // Even with factor capped at the longest side, float error can land just over 3840
    // (2094 x (3840 / 2094) = 3840.0000000000005, which rounds up to 3856).
    const fit = (side, limit) => {
        const rounded = Math.ceil((side * factor) / UPSCALE_SIZE_STEP) * UPSCALE_SIZE_STEP;

        return rounded > limit ? rounded - UPSCALE_SIZE_STEP : rounded;
    };

    let w = fit(width, UPSCALE_MAX_SIDE);
    let h = fit(height, UPSCALE_MAX_SIDE);

    while (w * h > UPSCALE_MAX_PIXELS) {
        if (w >= h) {
            w -= UPSCALE_SIZE_STEP;
        } else {
            h -= UPSCALE_SIZE_STEP;
        }
    }

    return { width: w, height: h };
}

// Checks the body and returns what to send upstream:
// { ok: true, request: { image, alphaMask, prompt, preset, scale, size, count } } or
// { ok: false, message }. image and alphaMask are base64 without the data URL prefix.
function checkImageEditRequest(body, lang) {
    const fail = kind => ({ ok: false, message: message(kind, lang) });

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return fail('request');
    }

    const image = readPngDataUrl(body.image);

    if (!image) {
        return fail('image');
    }

    let alphaMask = null;

    if (body.alphaMask !== null && body.alphaMask !== undefined) {
        alphaMask = readPngDataUrl(body.alphaMask);

        if (!alphaMask) {
            return fail('image');
        }
    }

    if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
        return fail('request');
    }

    if (body.prompt.length > MAX_PROMPT_LENGTH) {
        return fail('prompt');
    }

    const preset = body.preset === null || body.preset === undefined ? null : body.preset;

    if (preset !== null && (typeof preset !== 'string' || preset.length > MAX_PRESET_LENGTH)) {
        return fail('request');
    }

    let scale = null;
    let size = null;

    if (body.scale !== null && body.scale !== undefined) {
        if (!Number.isInteger(body.scale) || body.scale < SCALE_MIN || body.scale > SCALE_MAX) {
            return fail('request');
        }

        const imageSize = readPngSize(image);

        if (!imageSize) {
            return fail('image');
        }

        const requestSize = getUpscaleRequestSize(imageSize.width, imageSize.height, body.scale);

        if (!requestSize) {
            return fail('ratio');
        }

        scale = body.scale;
        size = requestSize.width + 'x' + requestSize.height;
    }

    // An enlarged result is large, so enlarging always gets one (the editor's enlarge
    // buttons ask for one too).
    const count = scale ? 1 : readCount(body.count);

    return { ok: true, request: { image, alphaMask, prompt: body.prompt, preset, scale, size, count } };
}

module.exports = {
    MAX_IMAGE_LENGTH,
    MAX_PROMPT_LENGTH,
    MAX_PRESET_LENGTH,
    MAX_RESULT_COUNT,
    UPSCALE_MAX_SIDE,
    UPSCALE_MAX_PIXELS,
    UPSCALE_MIN_PIXELS,
    pickLanguage,
    message,
    readPngSize,
    getUpscaleRequestSize,
    checkImageEditRequest
};
