import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Content } from '@google/genai';
import {
  ALLOWED_MODEL_IDS,
  FALLBACK_MODEL_ID,
  FREE_MODEL_IDS,
  buildGeminiContents,
  classifyGeminiError,
  createGeminiClient,
  generateLocalTitle,
  getAllowedOrigins,
  getConfiguredApiKey,
  getHealthPayload,
  streamGeminiChat,
  validateIncomingMessages,
} from './server/gemini.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));

const ALLOWED_ORIGINS = getAllowedOrigins();

app.use('/api', (req: Request, res: Response, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

// Health & capabilities endpoint
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    ...getHealthPayload(),
    defaultModel: FALLBACK_MODEL_ID,
  });
});

// Streaming chat endpoint using Server-Sent Events (SSE)
app.post('/api/chat', async (req: Request, res: Response) => {
  const apiKey = getConfiguredApiKey();
  if (!apiKey) {
    res.status(503).json({
      error:
        'GEMINI_API_KEY is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets (or your hosting environment variables) to enable live AI responses.',
      code: 'API_KEY_MISSING',
    });
    return;
  }

  const body = req.body as {
    messages?: unknown;
    model?: unknown;
  };

  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    res.status(400).json({
      error: 'Request must include a non-empty messages array.',
      code: 'INVALID_REQUEST',
    });
    return;
  }

  const requestedModel =
    typeof body.model === 'string' && ALLOWED_MODEL_IDS.has(body.model)
      ? body.model
      : FALLBACK_MODEL_ID;

  const validatedMessages = validateIncomingMessages(body.messages);

  let contents: Content[];
  try {
    contents = buildGeminiContents(validatedMessages);
  } catch (validationErr) {
    res.status(400).json({
      error: validationErr instanceof Error ? validationErr.message : 'Invalid attachment.',
      code: 'INVALID_ATTACHMENT',
    });
    return;
  }

  if (contents.length === 0) {
    res.status(400).json({
      error: 'Please enter a message or attach a file before sending.',
      code: 'EMPTY_MESSAGE',
    });
    return;
  }

  // Open SSE stream
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let clientClosed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
    }
  });

  const sendEvent = (payload: Record<string, unknown>) => {
    if (!clientClosed && !res.writableEnded) {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
  };

  if (!clientClosed && !res.writableEnded) {
    res.write(': stream-open\n\n');
  }

  const keepAliveTimer = setInterval(() => {
    if (!clientClosed && !res.writableEnded) {
      res.write(': keepalive\n\n');
    }
  }, 4_000);
  keepAliveTimer.unref?.();

  try {
    await streamGeminiChat({
      apiKey,
      requestedModel,
      contents,
      isCancelled: () => clientClosed,
      onDelta: (text) => sendEvent({ type: 'delta', text }),
    });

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
    clearInterval(keepAliveTimer);
    if (!res.writableEnded) {
      res.end();
    }
  }
});

// Optional conversation title generator (prefers local generation for free models)
app.post('/api/title', async (req: Request, res: Response) => {
  const apiKey = getConfiguredApiKey();
  const body = req.body as { prompt?: unknown; model?: unknown };
  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim().slice(0, 500) : '';
  const requestedModel = typeof body?.model === 'string' ? body.model : FALLBACK_MODEL_ID;

  if (!prompt) {
    res.status(400).json({ error: 'Prompt is required.' });
    return;
  }

  const localTitle = generateLocalTitle(prompt);

  if (!apiKey || FREE_MODEL_IDS.has(requestedModel)) {
    res.json({ title: localTitle });
    return;
  }

  try {
    const ai = createGeminiClient(apiKey);
    const response = await ai.models.generateContent({
      model: FALLBACK_MODEL_ID,
      contents: `Create a concise 3 to 5 word title (no quotes, no trailing punctuation) summarizing this user request:\n\n${prompt}`,
      config: {
        abortSignal: AbortSignal.timeout(12_000),
      },
    });
    const generated = response.text?.replace(/^["'`]+|["'`]+$/g, '').trim();
    res.json({
      title: generated && generated.length <= 60 ? generated : localTitle,
    });
  } catch {
    res.json({ title: localTitle });
  }
});

// Explicit 404 handler for unknown /api/* endpoints
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'API endpoint not found', code: 'NOT_FOUND' });
});

async function startServer() {
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distPath)) {
      app.use('/BUGGY-AI', express.static(distPath));
      app.use(express.static(distPath));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    } else {
      console.log('dist/ directory not found — running BUGGY AI in API-only backend mode.');
      app.get('/', (_req: Request, res: Response) => {
        res.json({
          ok: true,
          service: 'BUGGY AI Backend',
          aiConfigured: Boolean(getConfiguredApiKey()),
          endpoints: ['/api/health', '/api/chat', '/api/title'],
        });
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    const configured = Boolean(getConfiguredApiKey());
    console.log(
      `BUGGY AI server running on http://0.0.0.0:${PORT} (mode: ${IS_PROD ? 'production' : 'development'}, Gemini API configured: ${configured})`,
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start BUGGY AI server:', err);
  process.exit(1);
});
