import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { Content, Part } from '@google/genai';

export const DEFAULT_MODEL_ID = 'gemini-3.8-flash';
export const FALLBACK_MODEL_ID = 'gemini-3.5-flash-lite';

export const ALLOWED_MODELS = [
  {
    id: 'gemini-3.8-flash',
    label: 'Buggy Standard',
    description: 'Gemini 3.8 Flash — balanced reasoning, coding, vision & PDFs',
    freeTierNote: 'Free tier supported with rate limits',
  },
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Buggy Lite',
    description: 'Gemini 3.5 Flash-Lite — ultra-fast responses & higher free quota',
    freeTierNote: 'Free tier supported with higher throughput',
  },
  {
    id: 'gemini-3.6-flash',
    label: 'Buggy Universal',
    description: 'Gemini 3.6 Flash — all-rounder for chat, coding, vision & PDFs',
    freeTierNote: 'Free tier supported with rate limits',
  },
  {
    id: 'gemini-3.1-flash-lite',
    label: "Maryana's Buggy",
    description: 'Gemini 3.1 Flash-Lite — light, quick everyday answers',
    freeTierNote: 'Free tier supported with higher throughput',
  },
] as const;

export const ALLOWED_MODEL_IDS = new Set<string>(ALLOWED_MODELS.map((m) => m.id));
export const FREE_MODEL_IDS = new Set<string>(ALLOWED_MODELS.map((m) => m.id));

export const ALLOWED_BINARY_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
]);

export const MAX_ATTACHMENTS_PER_MSG = 5;
export const MAX_BASE64_BYTES = 15 * 1024 * 1024; // ~11MB raw file in base64
export const MAX_TEXT_CHARS = 250_000;

export interface IncomingAttachment {
  name: string;
  mimeType: string;
  kind: 'image' | 'pdf' | 'text';
  base64?: string;
  textContent?: string;
}

export interface IncomingMessage {
  role: 'user' | 'assistant';
  content: string;
  attachments?: IncomingAttachment[];
}

export const SYSTEM_INSTRUCTION = `You are BUGGY AI, a friendly, calm, thoughtful, and highly capable AI assistant.
- Match the user's language and communication style naturally (whether English, Urdu, Hindi, Roman Urdu, or any other language they use).
- Use relevant emojis naturally in greetings, reactions, explanations, and friendly replies—just like ChatGPT—keeping them balanced and meaningful without overusing them.
- Be accurate, clear, and genuinely helpful without unnecessary filler.
- Use clean Markdown formatting when appropriate: headings, concise lists, tables, and fenced code blocks with explicit language identifiers (e.g. \`\`\`typescript, \`\`\`python).
- When the user attaches images, PDFs, or text/code files, analyze their actual contents carefully and cite specific details you observe.
- If you are unsure or a request lacks context, say so honestly and ask a focused clarifying question.`;

export function getAllowedOrigins(): Set<string> {
  return new Set([
    'https://sameedkhan1434-tech.github.io',
    ...(process.env.ALLOWED_ORIGIN || '')
      .split(',')
      .map((origin) => origin.trim().replace(/\/+$/, ''))
      .filter(Boolean),
  ]);
}

export function getConfiguredApiKey(): string | null {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key || key === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return key;
}

export function createGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
      // Spaced short retry backoff (~0.8s -> ~1.6s) to ride out brief 503 bursts
      // while staying safely inside Netlify's ~26s streaming window.
      retryOptions: {
        attempts: 3,
        initialDelay: 0.8,
        maxDelay: 2.5,
        expBase: 2,
        jitter: 0.4,
      },
    },
  });
}

export function classifyGeminiError(err: unknown): {
  status: number;
  code: string;
  message: string;
} {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const errorName = err instanceof Error ? err.name : '';
  let extractedMessage = rawMessage;
  const errObj = err as { status?: unknown; statusCode?: unknown } | null | undefined;
  let extractedStatus: number | undefined =
    typeof errObj?.status === 'number'
      ? errObj.status
      : typeof errObj?.statusCode === 'number'
        ? errObj.statusCode
        : undefined;

  // Unwrap up to 2 levels of nested JSON error strings from SDK ApiError
  for (let depth = 0; depth < 2; depth++) {
    const jsonStart = extractedMessage.indexOf('{');
    if (jsonStart < 0) break;
    try {
      const parsed = JSON.parse(extractedMessage.slice(jsonStart)) as {
        error?: { code?: number; message?: string; status?: string };
      };
      if (typeof parsed?.error?.code === 'number') {
        extractedStatus = parsed.error.code;
      }
      if (parsed?.error?.message) {
        extractedMessage = parsed.error.message;
      } else {
        break;
      }
    } catch {
      break;
    }
  }

  const lower = `${errorName} ${rawMessage} ${extractedMessage}`.toLowerCase();

  if (
    errorName === 'AbortError' ||
    errorName === 'TimeoutError' ||
    errorName === 'RequestTimeoutError' ||
    errorName === 'APIConnectionTimeoutError' ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('aborted')
  ) {
    return {
      status: 504,
      code: 'AI_TIMEOUT',
      message:
        'The AI provider took too long to respond. Please retry in a few seconds, or switch to Buggy Lite.',
    };
  }

  if (
    extractedStatus === 429 ||
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('quota')
  ) {
    return {
      status: 429,
      code: 'RATE_LIMITED',
      message:
        'Free-tier rate limit reached. Please wait a few seconds and try again, or switch to Buggy Lite for higher free quota.',
    };
  }

  if (
    extractedStatus === 503 ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded')
  ) {
    return {
      status: 503,
      code: 'MODEL_BUSY',
      message:
        'The AI model is currently experiencing high demand. Please retry in a few seconds, or switch to Buggy Lite.',
    };
  }

  if (
    extractedStatus === 401 ||
    extractedStatus === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('permission_denied') ||
    lower.includes('api key not valid')
  ) {
    return {
      status: 403,
      code: 'API_KEY_INVALID',
      message:
        'The server API key was rejected or is invalid. Verify GEMINI_API_KEY in Settings > Secrets or your host environment variables.',
    };
  }

  if (extractedStatus === 404 || lower.includes('not_found')) {
    return {
      status: 404,
      code: 'MODEL_NOT_FOUND',
      message:
        'The selected model is currently unavailable. Please switch models or try again shortly.',
    };
  }

  if (extractedStatus === 400 || lower.includes('invalid_argument')) {
    return {
      status: 400,
      code: 'INVALID_REQUEST',
      message: `The AI provider could not process this request: ${extractedMessage}`,
    };
  }

  if (lower.includes('empty_gemini_response')) {
    return {
      status: 502,
      code: 'EMPTY_RESPONSE',
      message:
        'The AI model completed without returning any text. Please retry or switch to Buggy Lite.',
    };
  }

  return {
    status: 500,
    code: 'AI_UPSTREAM_ERROR',
    message:
      extractedMessage.length > 0 && extractedMessage.length < 300
        ? `AI request failed: ${extractedMessage}`
        : 'Unable to complete the AI request right now. Please try again in a moment.',
  };
}

export function validateIncomingMessages(rawMessages: unknown[]): IncomingMessage[] {
  const validatedMessages: IncomingMessage[] = [];
  for (const item of rawMessages) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const role = raw.role === 'assistant' ? 'assistant' : raw.role === 'user' ? 'user' : null;
    if (!role) continue;
    const content = typeof raw.content === 'string' ? raw.content : '';
    const attachments = Array.isArray(raw.attachments)
      ? (raw.attachments as IncomingAttachment[])
      : undefined;
    validatedMessages.push({ role, content, attachments });
  }
  return validatedMessages;
}

export function buildGeminiContents(messages: IncomingMessage[]): Content[] {
  const contents: Content[] = [];

  for (const msg of messages) {
    const parts: Part[] = [];

    if (Array.isArray(msg.attachments)) {
      for (const att of msg.attachments.slice(0, MAX_ATTACHMENTS_PER_MSG)) {
        if ((att.kind === 'image' || att.kind === 'pdf') && att.base64) {
          if (!ALLOWED_BINARY_MIMES.has(att.mimeType)) {
            throw new Error(`Unsupported file type: ${att.mimeType}`);
          }
          if (att.base64.length > MAX_BASE64_BYTES) {
            throw new Error(`Attachment "${att.name}" exceeds the 10 MB upload limit.`);
          }
          parts.push({
            inlineData: {
              mimeType: att.mimeType,
              data: att.base64,
            },
          });
        } else if (att.kind === 'text' && typeof att.textContent === 'string') {
          const safeText = att.textContent.slice(0, MAX_TEXT_CHARS);
          parts.push({
            text: `[Attached file: ${att.name} (${att.mimeType})]\n\`\`\`\n${safeText}\n\`\`\``,
          });
        }
      }
    }

    const trimmedText = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (trimmedText) {
      parts.push({ text: trimmedText });
    } else if (parts.length > 0 && msg.role === 'user') {
      parts.push({ text: 'Please analyze the attached file(s).' });
    }

    if (parts.length > 0) {
      contents.push({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts,
      });
    }
  }

  return contents;
}

export function getHealthPayload() {
  const apiKey = getConfiguredApiKey();
  return {
    ok: true,
    aiConfigured: Boolean(apiKey),
    provider: 'Google Gemini API (Free Tier)',
    defaultModel: DEFAULT_MODEL_ID,
    models: ALLOWED_MODELS,
    freeTierLimits:
      'Runs on Gemini free tier without billing or credit cards. Requests are subject to per-minute and daily rate limits.',
  };
}

export function generateLocalTitle(prompt: string): string {
  const cleaned = prompt
    .replace(/```[\s\S]*?```/g, ' Code snippet ')
    .replace(/[`#>*_~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return 'New conversation';
  }

  const maxLen = 46;
  if (cleaned.length <= maxLen) {
    return cleaned;
  }

  const sliced = cleaned.slice(0, maxLen - 3);
  const lastSpace = sliced.lastIndexOf(' ');
  const boundary = lastSpace >= 18 ? sliced.slice(0, lastSpace) : sliced;
  return `${boundary.trimEnd()}...`;
}

export interface StreamGeminiChatOptions {
  apiKey: string;
  requestedModel: string;
  contents: Content[];
  isCancelled: () => boolean;
  onDelta: (text: string) => void;
}

class FirstTokenTimeoutError extends Error {
  constructor() {
    super('Request timed out before receiving the first token from Gemini.');
    this.name = 'TimeoutError';
  }
}

async function raceWithDeadline<T>(
  promise: Promise<T>,
  deadlineMs: number,
  abortController: AbortController,
): Promise<T> {
  // Attach a no-op catch handler immediately so a late rejection from the underlying
  // SDK/iterator promise after timeout or abort never triggers UnhandledPromiseRejection.
  promise.catch(() => {});

  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) {
    abortController.abort();
    throw new FirstTokenTimeoutError();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abortController.abort();
          reject(new FirstTokenTimeoutError());
        }, remaining);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function streamGeminiChat({
  apiKey,
  requestedModel,
  contents,
  isCancelled,
  onDelta,
}: StreamGeminiChatOptions): Promise<{ modelUsed: string; hasSentDelta: boolean }> {
  const ai = createGeminiClient(apiKey);
  const candidateModels =
    requestedModel === DEFAULT_MODEL_ID
      ? [DEFAULT_MODEL_ID, FALLBACK_MODEL_ID]
      : [requestedModel];

  // Keep total pre-first-token time inside Netlify's ~26s streaming window:
  // - Standard (with Lite fallback): max 7.5s (no internal retries) + up to 16s for Lite <= 23.5s total.
  // - Lite (direct): max 20s (includes client's short 2-attempt retryOptions).
  const totalPreTokenDeadlineMs = Date.now() + (candidateModels.length > 1 ? 23_500 : 20_000);

  let hasSentDelta = false;
  let lastError: unknown = null;

  for (let modelIndex = 0; modelIndex < candidateModels.length; modelIndex++) {
    if (isCancelled()) {
      return { modelUsed: candidateModels[modelIndex], hasSentDelta };
    }

    const activeModel = candidateModels[modelIndex];
    const hasFallback = modelIndex < candidateModels.length - 1;
    const maxAttempts = 1;
    const remainingTotalMs = totalPreTokenDeadlineMs - Date.now();
    const firstTokenBudgetMs = hasFallback
      ? Math.min(7_500, remainingTotalMs)
      : Math.min(candidateModels.length > 1 ? 16_000 : 20_000, remainingTotalMs);
    const deadlineMs = Date.now() + Math.max(1_000, firstTokenBudgetMs);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (isCancelled()) {
        return { modelUsed: activeModel, hasSentDelta };
      }

      const attemptAbort = new AbortController();
      let iterator: AsyncIterator<{ text?: string }> | null = null;

      try {
        const stream = await raceWithDeadline(
          ai.models.generateContentStream({
            model: activeModel,
            contents,
            config: {
              systemInstruction: SYSTEM_INSTRUCTION,
              abortSignal: attemptAbort.signal,
              ...(hasFallback
                ? { httpOptions: { retryOptions: { attempts: 1 } } }
                : {}),
              ...(activeModel === DEFAULT_MODEL_ID
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                : {}),
            },
          }),
          deadlineMs,
          attemptAbort,
        );

        iterator = stream[Symbol.asyncIterator]();

        while (true) {
          if (isCancelled()) {
            void iterator.return?.().catch(() => {});
            return { modelUsed: activeModel, hasSentDelta };
          }

          const step = hasSentDelta
            ? await iterator.next()
            : await raceWithDeadline(iterator.next(), deadlineMs, attemptAbort);

          if (step.done) break;

          const text = step.value?.text;
          if (text) {
            hasSentDelta = true;
            onDelta(text);
          }
        }

        if (!hasSentDelta) {
          throw new Error('EMPTY_GEMINI_RESPONSE: Model completed without returning text.');
        }

        return { modelUsed: activeModel, hasSentDelta };
      } catch (err) {
        void iterator?.return?.().catch(() => {});
        lastError = err;

        if (hasSentDelta || isCancelled()) {
          throw lastError;
        }

        const classified = classifyGeminiError(lastError);
        const isTransient =
          classified.code === 'MODEL_BUSY' ||
          classified.code === 'AI_TIMEOUT' ||
          classified.code === 'EMPTY_RESPONSE';

        if (hasFallback && (isTransient || classified.code === 'RATE_LIMITED')) {
          console.warn(
            `[/api/chat] ${activeModel} failed (${classified.code}); falling back to ${candidateModels[modelIndex + 1]}`,
          );
          break;
        }

        throw lastError;
      }
    }
  }

  throw lastError ?? new Error('Unable to generate a response from Gemini.');
}
