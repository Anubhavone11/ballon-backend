const axios = require('axios');

const API = `https://graph.facebook.com/${process.env.WA_API_VERSION || 'v23.0'}/${process.env.WA_PHONE_NUMBER_ID}/messages`;

// Meta rejects newlines/tabs and 4+ consecutive spaces inside template params
const cleanParam = (v) =>
  String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim().slice(0, 1000);

// 130429 throughput, 131056 pair rate limit, 80007 WABA rate limit, 4/17/613 API limits
const RETRYABLE_CODES = new Set([130429, 131056, 80007, 4, 17, 613, 131000]);

const toMetaParam = (p) => {
  if (p && typeof p === 'object') {
    return {
      type: 'text',
      ...(p.paramName ? { parameter_name: p.paramName } : {}),
      text: cleanParam(p.text ?? p.value),
    };
  }
  return { type: 'text', text: cleanParam(p) };
};

async function sendTemplate({ to, name, language = 'en', headerParams = [], bodyParams = [], headerImageUrl }) {
  const components = [];

  if (headerImageUrl) {
    components.push({
      type: 'header',
      parameters: [{ type: 'image', image: { link: headerImageUrl } }],
    });
  } else if (headerParams.length) {
    components.push({
      type: 'header',
      parameters: headerParams.map(toMetaParam),
    });
  }

  if (bodyParams.length) {
    components.push({
      type: 'body',
      parameters: bodyParams.map(toMetaParam),
    });
  }

  try {
    const r = await axios.post(
      API,
      {
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name,
          language: { code: language },
          ...(components.length ? { components } : {}),
        },
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.WA_ACCESS_TOKEN}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      }
    );
    return { wamid: r.data?.messages?.[0]?.id };
  } catch (err) {
    const meta = err.response?.data?.error;
    const e = new Error(meta?.error_data?.details || meta?.message || err.message);
    e.code = meta?.code;
    e.status = err.response?.status;
    e.retryable = !err.response || e.status >= 500 || RETRYABLE_CODES.has(meta?.code);
    throw e;
  }
}

module.exports = { sendTemplate, cleanParam };