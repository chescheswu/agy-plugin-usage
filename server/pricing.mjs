// Public API reference rates (USD per 1M tokens) for estimating token equivalent value.

const RATES = {
  geminiPro: { input: 1.25, cachedInput: 0.3125, output: 10.0 },
  geminiFlash: { input: 0.3, cachedInput: 0.075, output: 2.5 },
  claudeOpus: { input: 15.0, cachedInput: 1.5, output: 75.0 },
  claudeSonnet: { input: 3.0, cachedInput: 0.3, output: 15.0 },
  gpt: { input: 2.5, cachedInput: 1.25, output: 10.0 },
  fallback: { input: 1.25, cachedInput: 0.3125, output: 10.0 },
};

export function getModelRates(modelName) {
  const m = (modelName || '').toLowerCase();
  if (m.includes('gemini')) {
    if (m.includes('neon') || m.includes('tiered') || m.includes('pro')) {
      return RATES.geminiPro;
    }
    if (m.includes('hydrogen') || m.includes('flash') || m.includes('lite')) {
      return RATES.geminiFlash;
    }
    return RATES.geminiPro;
  }
  if (m.includes('claude') || m.includes('opus') || m.includes('sonnet') || m.includes('haiku')) {
    if (m.includes('opus')) return RATES.claudeOpus;
    return RATES.claudeSonnet;
  }
  if (m.includes('gpt') || /\bo[134]\b/.test(m)) {
    return RATES.gpt;
  }
  return RATES.fallback;
}

export function estimateCallCost(call) {
  const r = getModelRates(call.model);
  const uncached = Number(call.uncached) || 0;
  const cached = Number(call.cached) || 0;
  const output = Number(call.output) || 0;

  const costUsd = (uncached * r.input + cached * r.cachedInput + output * r.output) / 1_000_000;
  const cacheSavedUsd = (cached * Math.max(0, r.input - r.cachedInput)) / 1_000_000;
  return { costUsd, cacheSavedUsd };
}
