import type { Content } from '@google/genai';
import {
  ALLOWED_MODEL_IDS,
  SYSTEM_INSTRUCTION,
  buildGeminiContents,
  classifyGeminiError,
  createGeminiClient,
  getAllowedOrigins,
  getConfiguredApiKey,
  getHealthPayload,
  validateIncomingMessages,
} from '../../server/gemini.ts';

export const config = {
  path: '/api/*',
};

function buildCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin');
  const allowedOrigins = getAllowedOrigins();
  if (origin && allowedOrigins.has(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
  }
  return {};
}

function jsonResponse(
  req: Request,
  body: unknown,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...buildCorsHeaders(req),
    },
  });
}

async function handleChat(req: Request): Promise<Response> {
  const apiKey = getConfiguredApiKey();
  if (!apiKey) {
    return jsonResponse(
      req,
      {
        error:
          'GEMINI_API_KEY is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets (or your hosting environment variables) to enable live AI responses.',
        code: 'API_KEY_MISSING',
      },
      503,
    );
  }

  let body: { messages?: unknown; model?: unknown };
  try {
    body = (await req.json()) as { messages?: unknown; model?: unknown };
  } catch {
    return jsonResponse(
      req,
      { error: 'Invalid JSON request body.', code: 'INVALID_REQUEST' },
      400,
    );
  }

  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    return jsonResponse(
      req,
      {
        error: 'Request must include a non-empty messages array.',
        code: 'INVALID_REQUEST',
      },
      400,
    );
  }

  const requestedModel =
    typeof body.model === 'string' && ALLOWED_MODEL_IDS.has(body.model)
      ? body.model
      : 'gemini-4-hydrogen';

  const validatedMessages = validateIncomingMessages(body.messages);

  let contents: Content[];
  try {
    contents = buildGeminiContents(validatedMessages);
  } catch (validationErr) {
    return jsonResponse(
      req,
      {
        error:
          validationErr instanceof Error ? validationErr.message : 'Invalid attachment.',
        code: 'INVALID_ATTACHMENT',
      },
      400,
    );
  }

  if (contents.length === 0) {
    return jsonResponse(
      req,
      {
        error: 'Please enter a message or attach a file before sending.',
        code: 'EMPTY_MESSAGE',
      },
      400,
    );
  }

  const encoder = new TextEncoder();
  let clientClosed = req.signal.aborted;
  const onAbort = () => {
    clientClosed = true;
  };
  req.signal.addEventListener('abort', onAbort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sendEvent = (payload: Record<string, unknown>) => {
        if (!clientClosed) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        }
      };

      try {
        const ai = createGeminiClient(apiKey);
        let hasSentDelta = false;
        let lastErr: unknown = null;

        for (let attempt = 0; attempt < 2; attempt++) {
          if (clientClosed) break;
          try {
            const geminiStream = await ai.models.generateContentStream({
              model: requestedModel,
              contents,
              config: {
                systemInstruction: SYSTEM_INSTRUCTION,
              },
            });

            for await (const chunk of geminiStream) {
              if (clientClosed) {
                break;
              }
              const text = chunk.text;
              if (text) {
                hasSentDelta = true;
                sendEvent({ type: 'delta', text });
              }
            }
            lastErr = null;
            break;
          } catch (attemptErr) {
            lastErr = attemptErr;
            const info = classifyGeminiError(attemptErr);
            if (attempt === 0 && !hasSentDelta && !clientClosed && info.code === 'MODEL_BUSY') {
              await new Promise((r) => setTimeout(r, 700));
              continue;
            }
            throw attemptErr;
          }
        }

        if (lastErr) {
          throw lastErr;
        }

        if (!clientClosed) {
          sendEvent({ type: 'done' });
        }
      } catch (err) {
        console.error('[/api/chat] Gemini stream error:', err);
        const classified = classifyGeminiError(err);
        sendEvent({
          type: 'error',
          code: classified.code,
          message: classified.message,
        });
      } finally {
        req.signal.removeEventListener('abort', onAbort);
        if (!clientClosed) {
          controller.close();
        }
      }
    },
    cancel() {
      clientClosed = true;
      req.signal.removeEventListener('abort', onAbort);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...buildCorsHeaders(req),
    },
  });
}

async function handleTitle(req: Request): Promise<Response> {
  const apiKey = getConfiguredApiKey();
  let body: { prompt?: unknown };
  try {
    body = (await req.json()) as { prompt?: unknown };
  } catch {
    return jsonResponse(req, { error: 'Invalid JSON request body.' }, 400);
  }

  const prompt =
    typeof body?.prompt === 'string' ? body.prompt.trim().slice(0, 500) : '';

  if (!prompt) {
    return jsonResponse(req, { error: 'Prompt is required.' }, 400);
  }

  const fallbackTitle =
    prompt.length > 44 ? `${prompt.slice(0, 41).trimEnd()}...` : prompt;

  if (!apiKey) {
    return jsonResponse(req, { title: fallbackTitle });
  }

  try {
    const ai = createGeminiClient(apiKey);
    const response = await ai.models.generateContent({
      model: 'gemini-3.1-flash-lite',
      contents: `Create a concise 3 to 5 word title (no quotes, no trailing punctuation) summarizing this user request:\n\n${prompt}`,
    });
    const generated = response.text?.replace(/^["'`]+|["'`]+$/g, '').trim();
    return jsonResponse(req, {
      title: generated && generated.length <= 60 ? generated : fallbackTitle,
    });
  } catch {
    return jsonResponse(req, { title: fallbackTitle });
  }
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: buildCorsHeaders(req),
    });
  }

  const rawPath = new URL(req.url).pathname;
  const routePath = rawPath.replace(/^\/\.netlify\/functions\/api/, '/api');

  if (routePath === '/api/health' && req.method === 'GET') {
    return jsonResponse(req, getHealthPayload());
  }

  if (routePath === '/api/chat' && req.method === 'POST') {
    return handleChat(req);
  }

  if (routePath === '/api/title' && req.method === 'POST') {
    return handleTitle(req);
  }

  return jsonResponse(
    req,
    { error: 'API endpoint not found', code: 'NOT_FOUND' },
    404,
  );
}
