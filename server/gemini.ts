import { GoogleGenAI } from '@google/genai';
import type { Content, Part } from '@google/genai';

export const ALLOWED_MODELS = [
  {
    id: 'gemini-4-hydrogen',
    label: 'Buggy Standard',
    description: 'Gemini 4 Hydrogen — balanced reasoning, coding, vision & PDFs',
    freeTierNote: 'Free tier supported with rate limits',
  },
  {
    id: 'gemini-3.1-flash-lite',
    label: 'Buggy Lite',
    description: 'Gemini 3.1 Flash Lite — ultra-fast responses & higher free quota',
    freeTierNote: 'Free tier supported with higher throughput',
  },
] as const;

export const ALLOWED_MODEL_IDS = new Set<string>(ALLOWED_MODELS.map((m) => m.id));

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
    },
  });
}

export function classifyGeminiError(err: unknown): {
  status: number;
  code: string;
  message: string;
} {
  const rawMessage = err instanceof Error ? err.message : String(err);
  let extractedMessage = rawMessage;
  let extractedStatus: number | undefined =
    typeof (err as { status?: unknown })?.status === 'number'
      ? (err as { status: number }).status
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

  const lower = `${rawMessage} ${extractedMessage}`.toLowerCase();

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
    defaultModel: 'gemini-4-hydrogen',
    models: ALLOWED_MODELS,
    freeTierLimits:
      'Runs on Gemini free tier without billing or credit cards. Requests are subject to per-minute and daily rate limits.',
  };
}
