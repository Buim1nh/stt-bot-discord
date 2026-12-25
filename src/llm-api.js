import http from 'node:http';
import https from 'node:https';
import { config } from './config.js';

/** Các dịch vụ LLM dùng chung chuẩn POST /chat/completions của OpenAI. */
export const API_PROVIDERS = {
  openai: { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  'gemini-api': { name: 'Gemini API', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  openrouter: { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  groq: { name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1' },
  deepseek: { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
  // Chạy ngay trên máy, không cần API key và transcript không đi đâu cả
  ollama: { name: 'Ollama', baseUrl: 'http://localhost:11434/v1', keyless: true },
  lmstudio: { name: 'LM Studio', baseUrl: 'http://localhost:1234/v1', keyless: true },
  // Dịch vụ khác cùng chuẩn: tự điền LLM_BASE_URL
  custom: { name: 'LLM', baseUrl: '', keyless: true },
};

/** fatal: thử lại cũng vô ích (sai key, sai model, prompt quá dài...). */
function apiError(message, { fatal = false, retryAfterMs, rateLimited = false } = {}) {
  return Object.assign(new Error(message), { fatal, retryAfterMs, rateLimited });
}

// Dùng node:http thay cho fetch vì fetch tự ngắt sau 5 phút chờ, model chạy trên laptop có thể lâu hơn
function postJson(url, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'http:' ? http : https).request(
      url,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) },
      (res) => {
        const chunks = [];
        res.on('data', (b) => chunks.push(b));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

export async function callApi(prompt, systemPrompt) {
  const provider = API_PROVIDERS[config.llmProvider];
  const { name } = provider;
  const key = config.llmApiKey;
  if (!config.llmModel) throw apiError(`Chưa chọn model cho ${name}: điền LLM_MODEL trong .env.`, { fatal: true });
  if (!key && !provider.keyless) throw apiError(`Chưa có API key của ${name}: điền LLM_API_KEY trong .env.`, { fatal: true });
  const base = (config.llmBaseUrl || provider.baseUrl).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) throw apiError('LLM_PROVIDER=custom cần LLM_BASE_URL, ví dụ https://may-chu/v1.', { fatal: true });

  let res;
  try {
    res = await postJson(
      new URL(`${base}/chat/completions`),
      key ? { Authorization: `Bearer ${key}` } : {},
      {
        model: config.llmModel,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
      },
      config.llmTimeoutSec * 1000,
    );
  } catch (err) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError') throw apiError(`${name} quá ${config.llmTimeoutSec} giây không trả lời`);
    if (err.code === 'ECONNREFUSED') throw apiError(`Không kết nối được ${name} ở ${base}. Đã mở ${name} chưa?`, { fatal: true });
    throw apiError(`Không gọi được ${name}: ${err.message}`);
  }

  let data;
  try {
    data = JSON.parse(res.text);
  } catch {
    data = null;
  }
  if (res.status === 401) throw apiError(`${name} không nhận API key. Kiểm tra lại LLM_API_KEY trong .env.`, { fatal: true });
  if (res.status !== 200) {
    const detail = (Array.isArray(data) ? data[0] : data)?.error;
    let reason = String(detail?.message ?? detail ?? res.text).slice(0, 500);
    if (key) reason = reason.replaceAll(key, '***'); // lỗi này được đăng lên kênh Discord
    const rateLimited = res.status === 429;
    const waitSec = Number(res.headers['retry-after']);
    throw apiError(`${name} báo lỗi ${res.status}: ${reason}`, {
      fatal: res.status < 500 && !rateLimited && res.status !== 408,
      rateLimited,
      retryAfterMs: waitSec > 0 ? Math.min(waitSec, 300) * 1000 : undefined,
    });
  }

  const choice = data?.choices?.[0];
  // Bị cắt giữa chừng mà vẫn dùng thì transcript mất một khúc không ai biết
  if (choice?.finish_reason === 'length') {
    throw apiError(`${name} trả lời quá dài nên bị cắt giữa chừng. Giảm LLM_CHUNK_CHARS trong .env hoặc đổi model.`, { fatal: true });
  }
  const text = (choice?.message?.content ?? '').replace(/^\s*<think>[\s\S]*?<\/think>/, '').trim();
  if (!text) throw apiError(`${name} không trả về nội dung nào.`);
  return text;
}
