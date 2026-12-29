const express = require('express');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { CONFIG } = require('../config');
const { sendError } = require('../errors');
const { checkImageEditRequest, pickLanguage, message } = require('../imageEditRequest');
const { createLimiter } = require('../rateLimit');

const router = express.Router();

// Every route here bills the server's key, and nothing else stops a script from calling
// them in a loop: CORS only keeps other pages in a browser out. Two ceilings (server/.env):
// calls per caller per minute on all of them, and image edits per day for everyone.
const perClient = createLimiter({ windowMs: 60 * 1000, limit: () => CONFIG.AI_LIMIT_PER_MINUTE });
const imageEditsPerDay = createLimiter({ windowMs: 24 * 60 * 60 * 1000, limit: () => CONFIG.IMAGE_EDIT_LIMIT_PER_DAY });

function tooMany(res, retryAfter, text) {
    res.set('Retry-After', String(retryAfter));
    sendError(res, 429, 'RATE_LIMITED', text);
}

let warnedNoTrustProxy = false;

// req.ip is the caller only when 'trust proxy' is set for the proxies in front (app.js).
router.post(['/requestGPT', '/requestGPTImage', '/requestImageEdit', '/requestGemini'], (req, res, next) => {
    // A forwarded request without TRUST_PROXY means every visitor counts as the proxy and
    // they all share one per-minute count. Say so once, so a deploy that missed it shows up.
    if (!CONFIG.TRUST_PROXY && req.headers['x-forwarded-for'] && !warnedNoTrustProxy) {
        warnedNoTrustProxy = true;
        console.error('[editor-demo] requests come through a proxy but TRUST_PROXY is not set in server/.env; ' +
            'the AI per-minute limit counts all visitors as one');
    }

    const taken = perClient(req.ip);

    if (taken.ok) {
        return next();
    }

    // The image editor shows `error` to the user as it is; the others take the code.
    const text = req.path === '/requestImageEdit'
        ? message('busy', pickLanguage(req.headers['accept-language']))
        : 'Too many requests';

    tooMany(res, taken.retryAfter, text);
});

// These routes take a body from anyone who can reach the demo and hand it to a paid
// upstream under the server's own key, so what the body may contain is decided here.

// Fields a caller has no business setting: each one either carries a credential or says
// where the request should go. The key comes from server/.env and the URL from CONFIG.
const REJECTED_FIELDS = [
    'apiKey', 'api_key', 'key', 'authorization', 'Authorization',
    'headers', 'url', 'baseURL', 'base_url', 'endpoint'
];

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isFilledString(value) {
    return typeof value === 'string' && value.trim() !== '';
}

// Says what was wrong with the body and nothing about the server.
function invalidRequest(res, detail) {
    sendError(res, 400, 'INVALID_REQUEST', detail);
}

// The missing variable's name tells an unauthenticated caller how the demo is wired, so it
// goes to the server log and the caller gets a fixed code.
function notConfigured(res, variable) {
    console.error('[editor-demo] ' + variable + ' is not set in server/.env');
    sendError(res, 503, 'AI_NOT_CONFIGURED', 'AI is not configured');
}

// String(err) carries the upstream host and port, and for a URL parse error the whole
// address - GEMINI_URL embeds the key. Log it, answer with the code alone.
function upstreamFailed(res, err) {
    console.error('[editor-demo] AI upstream failed:', err);
    sendError(res, 502, 'UPSTREAM_FAILED', 'Upstream request failed');
}

function forwardableBody(body) {
    const next = Object.assign({}, body);
    REJECTED_FIELDS.forEach(field => delete next[field]);

    return next;
}

// Posts to the upstream and streams its answer straight back as it arrives, so the plugin
// sees each `data: ...` event without waiting for the whole reply.
// fetch has already undone any gzip/br encoding, so only the status and the content type
// are passed on: the upstream's Content-Encoding and Content-Length no longer describe the
// bytes we send, and its cookies are no business of the browser's.
async function streamUpstream(res, url, headers, body) {
    // Abort the upstream call if the browser disconnects (e.g. user hits Esc). res 'close'
    // also fires after a normal finish; aborting a finished call does nothing.
    const controller = new AbortController();
    res.on('close', () => controller.abort());

    let upstream;

    try {
        upstream = await fetch(url, { method: 'POST', headers, body, signal: controller.signal });
    } catch (err) {
        if (!controller.signal.aborted) {
            upstreamFailed(res, err);
        }
        return;
    }

    res.status(upstream.status);

    const contentType = upstream.headers.get('content-type');

    if (contentType) {
        res.setHeader('Content-Type', contentType);
    }

    if (!upstream.body) {
        return res.end();
    }

    try {
        await pipeline(Readable.fromWeb(upstream.body), res);
    } catch (err) {
        if (!controller.signal.aborted) {
            console.error('[editor-demo] AI upstream failed mid-stream:', err);
        }
        // pipeline has already destroyed res, which ends the browser's connection.
    }
}

// POST /requestGPT
// The AI Write Supporter plugin (text channel) posts { model, messages, stream, ... }.
// We add the OpenAI key from server/.env and stream the SSE response straight back, so
// the key never reaches the browser. OpenAI emits `data: {...}` / `data: [DONE]`, which
// the plugin's worker parses directly.
router.post('/requestGPT', (req, res) => {
    if (!isPlainObject(req.body)) {
        return invalidRequest(res, 'a JSON object body is required');
    }

    const messages = req.body.messages;

    if (!Array.isArray(messages) || messages.length === 0) {
        return invalidRequest(res, 'messages must be a non-empty array');
    }

    // content is a string in the text channel and an array in the vision one, so only its
    // presence is checked here; the upstream rejects a shape it cannot read.
    const malformed = messages.some(message => {
        return !isPlainObject(message) || !isFilledString(message.role) || message.content === undefined;
    });

    if (malformed) {
        return invalidRequest(res, 'each message needs a role and a content');
    }

    if (req.body.model !== undefined && !isFilledString(req.body.model)) {
        return invalidRequest(res, 'model must be a non-empty string');
    }

    // Chat Completions bills n completions per request, so only a single one is allowed.
    // The plugin never sends n for chat.
    if (req.body.n !== undefined && req.body.n !== 1) {
        return invalidRequest(res, 'n must be 1');
    }

    if (!CONFIG.GPT_API_KEY) {
        return notConfigured(res, 'GPT_API_KEY');
    }

    // Force streaming so the plugin worker always receives an event stream.
    const body = Object.assign(forwardableBody(req.body), { stream: true });

    // Forwards the upstream status, content type (text/event-stream) and body to the client.
    streamUpstream(res, CONFIG.GPT_URL, {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + CONFIG.GPT_API_KEY
    }, JSON.stringify(body));
});

// POST /requestGPTImage
// The image channel posts { model, prompt, n, size, quality, ... }. We add the key and
// return OpenAI's JSON response (image data) as-is.
router.post('/requestGPTImage', async (req, res) => {
    if (!isPlainObject(req.body)) {
        return invalidRequest(res, 'a JSON object body is required');
    }

    if (!isFilledString(req.body.prompt)) {
        return invalidRequest(res, 'prompt must be a non-empty string');
    }

    if (req.body.model !== undefined && !isFilledString(req.body.model)) {
        return invalidRequest(res, 'model must be a non-empty string');
    }

    // n is what the upstream bills, so an unbounded value is the one worth stopping here.
    if (req.body.n !== undefined && (!Number.isInteger(req.body.n) || req.body.n < 1 || req.body.n > 10)) {
        return invalidRequest(res, 'n must be a whole number from 1 to 10');
    }

    if (!CONFIG.GPT_IMAGE_API_KEY) {
        return notConfigured(res, 'GPT_IMAGE_API_KEY (or GPT_API_KEY)');
    }

    let upstream;
    let text;

    try {
        upstream = await fetch(CONFIG.GPT_IMAGE_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'Authorization': 'Bearer ' + CONFIG.GPT_IMAGE_API_KEY
            },
            body: JSON.stringify(forwardableBody(req.body))
        });
        text = await upstream.text();
    } catch (err) {
        return upstreamFailed(res, err);
    }

    // Same as before: JSON goes back as parsed, anything else as a JSON string.
    let data = text;

    try {
        data = JSON.parse(text);
    } catch (err) {
        // not JSON
    }

    res.status(upstream.status).json(data);
});

// POST /requestImageEdit
// The image editor's AI tool posts { image, mask, alphaMask, prompt, preset } (scale to
// enlarge, count for several results). We send the image and the mask to the OpenAI image
// edit endpoint as multipart under the server's key and answer { images: [png data URL] }.
// The editor shows `error` to the user as it is, so failures carry a sentence for the user
// in the Accept-Language; what went wrong upstream stays in the server log.
router.post('/requestImageEdit', async (req, res) => {
    const lang = pickLanguage(req.headers['accept-language']);
    const checked = checkImageEditRequest(req.body, lang);

    if (!checked.ok) {
        return sendError(res, 400, 'INVALID_REQUEST', checked.message);
    }

    if (!CONFIG.GPT_IMAGE_API_KEY) {
        console.error('[editor-demo] GPT_IMAGE_API_KEY (or GPT_API_KEY) is not set in server/.env');
        return sendError(res, 503, 'AI_NOT_CONFIGURED', message('unavailable', lang));
    }

    // Counted only for a request that will reach OpenAI, so junk bodies cannot use up the day.
    const today = imageEditsPerDay('all');

    if (!today.ok) {
        console.error('[editor-demo] image edit daily limit reached (IMAGE_EDIT_LIMIT_PER_DAY)');
        return tooMany(res, today.retryAfter, message('daily', lang));
    }

    const request = checked.request;
    const form = new FormData();

    form.append('model', CONFIG.GPT_IMAGE_EDIT_MODEL);
    form.append('image', new Blob([Buffer.from(request.image, 'base64')], { type: 'image/png' }), 'image.png');

    if (request.alphaMask) {
        // OpenAI takes a mask that is transparent where the image may change.
        form.append('mask', new Blob([Buffer.from(request.alphaMask, 'base64')], { type: 'image/png' }), 'mask.png');
    }

    form.append('prompt', request.prompt);
    form.append('quality', CONFIG.GPT_IMAGE_EDIT_QUALITY);

    if (request.size) {
        // Enlarging needs the bigger result size; the editor fits it to the exact one.
        form.append('size', request.size);
    }

    // Billed per image. The wait is about the same (1 image 27.7s, 3 images 30.3s, measured
    // in the editor repo).
    form.append('n', String(request.count));

    // A cancelled edit stops the upstream call too, so a billed job does not run on for no one.
    const controller = new AbortController();
    res.on('close', () => controller.abort());

    let upstream;
    let text;

    // The body is read inside the same try, so a cancel or a dropped connection while it
    // arrives is handled here and not logged later as "answered no image".
    try {
        upstream = await fetch(CONFIG.GPT_IMAGE_EDIT_URL, {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + CONFIG.GPT_IMAGE_API_KEY },
            body: form,
            signal: controller.signal
        });
        text = await upstream.text();
    } catch (err) {
        if (!controller.signal.aborted) {
            console.error('[editor-demo] image edit upstream failed:', err);
            sendError(res, 502, 'UPSTREAM_FAILED', message('failed', lang));
        }
        return;
    }

    let data = null;

    try {
        data = JSON.parse(text);
    } catch (err) {
        // not JSON
    }

    if (!upstream.ok) {
        const reason = data && data.error && data.error.message;
        console.error('[editor-demo] image edit upstream answered ' + upstream.status + ':', reason || '(no message)');
        return sendError(res, 502, 'UPSTREAM_FAILED', message('failed', lang));
    }

    const images = (data && Array.isArray(data.data) ? data.data : [])
        .filter(item => item && typeof item.b64_json === 'string')
        .map(item => 'data:image/png;base64,' + item.b64_json);

    if (images.length === 0) {
        console.error('[editor-demo] image edit upstream answered no image');
        return sendError(res, 502, 'UPSTREAM_FAILED', message('failed', lang));
    }

    res.json({ images });
});

// POST /requestGemini
// The text channel with `ai:'gemini'` posts { contents:[{role,parts:[{text}]}], ... }.
// The Gemini streaming URL (server/.env GEMINI_URL) already embeds the key, so we just
// forward the body and stream the SSE response back (Gemini emits `data: {...}` lines).
router.post('/requestGemini', (req, res) => {
    if (!isPlainObject(req.body)) {
        return invalidRequest(res, 'a JSON object body is required');
    }

    const contents = req.body.contents;

    if (!Array.isArray(contents) || contents.length === 0) {
        return invalidRequest(res, 'contents must be a non-empty array');
    }

    const malformed = contents.some(entry => {
        return !isPlainObject(entry) || !Array.isArray(entry.parts);
    });

    if (malformed) {
        return invalidRequest(res, 'each contents entry needs a parts array');
    }

    if (!CONFIG.GEMINI_URL) {
        return notConfigured(res, 'GEMINI_URL');
    }

    streamUpstream(res, CONFIG.GEMINI_URL, {
        'Content-Type': 'application/json'
    }, JSON.stringify(forwardableBody(req.body)));
});

module.exports = router;
