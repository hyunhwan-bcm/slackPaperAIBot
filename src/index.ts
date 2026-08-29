import { App, LogLevel, SocketModeReceiver } from '@slack/bolt';
import { SocketModeClient } from '@slack/socket-mode';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { PDFParse } from 'pdf-parse';
import fs from 'fs';
import path from 'path';
import {
  extractShareContext,
  isAlreadyReactedError,
  isPdf,
  type SlackFileLike,
} from './core.js';
import { createPaperWorkflow } from './workflow.js';
import {
  closeDatabase,
  getDbConnection,
  getPaperByFileId,
  getRecentPapers,
  getSummaryStatistics,
  hasFileBeenProcessed,
  markPaperAsSkipped,
  savePaper,
  saveSummary,
  updatePaperMetadata,
} from './db/index.js';

/**
 * Single-instance locking using lock file
 */
const LOCK_FILE = path.join(process.cwd(), '.state/papers-agent.lock');
const LOCK_FILE_TIMEOUT_MS = 5000;

function acquireLock(retries = 0): boolean {
  const MAX_LOCK_RETRIES = 1;
  const pid = process.pid;
  const lockData = JSON.stringify({ pid, timestamp: Date.now() });

  try {
    // 'wx' opens for writing and fails atomically if the file already exists,
    // preventing two processes from both believing they are the sole instance.
    fs.writeFileSync(LOCK_FILE, lockData, { flag: 'wx', mode: 0o644 });
    console.log(`✓ This is the only instance (PID ${pid})`);
    return true;
  } catch (error: any) {
    if (error.code === 'EEXIST') {
      // Lock file already exists - check if the owning process is still alive
      try {
        const existing = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf-8'));
        try {
          process.kill(existing.pid, 0); // throws if the process no longer exists
          console.error(`✗ Another instance is already running (PID ${existing.pid})`);
          return false;
        } catch {
          // Stale lock from a dead process - remove and retry once
          if (retries < MAX_LOCK_RETRIES) {
            console.warn(`Stale lock found for PID ${existing.pid}, removing and retrying...`);
            fs.unlinkSync(LOCK_FILE);
            return acquireLock(retries + 1);
          }
          console.error('✗ Failed to acquire lock after removing stale lock.');
          return false;
        }
      } catch {
        console.error('✗ Lock file exists but could not be read; refusing to start.');
        return false;
      }
    }
    console.error('Failed to acquire lock:', error);
    return false;
  }
}

function releaseLock(): void {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      fs.unlinkSync(LOCK_FILE);
      console.log('✓ Lock file released');
    }
  } catch (error) {
    console.error('Failed to release lock:', error);
  }
}

let isCleaningUp = false;

function cleanup(exitCode = 1): void {
  if (isCleaningUp) return;
  isCleaningUp = true;
  console.log('🛑 Shutting down...');
  releaseLock();
  closeDatabase();
  process.exit(exitCode);
}

dotenv.config();

const {
  SLACK_BOT_TOKEN,
  SLACK_SIGNING_SECRET,
  SLACK_APP_TOKEN,
  SLACK_SOCKET_MODE,
  OPENAI_API_KEY,
  OPENAI_MODEL,
  OPENAI_CLASSIFIER_MODEL,
  PORT,
  SLACK_STARTUP_CHANNEL_ID,
  SLACK_STARTUP_MESSAGE,
  SLACK_FILE_POLLING,
  SLACK_FILE_POLL_INTERVAL_MS,
} = process.env;

if (!SLACK_BOT_TOKEN || !SLACK_SIGNING_SECRET) {
  throw new Error('Missing SLACK_BOT_TOKEN or SLACK_SIGNING_SECRET in environment.');
}

const socketMode = SLACK_SOCKET_MODE === 'true';
if (socketMode && !SLACK_APP_TOKEN) {
  throw new Error('SLACK_APP_TOKEN is required when SLACK_SOCKET_MODE=true.');
}

// Socket Mode ping/pong timeout configuration
// Defaults in @slack/socket-mode: clientPingTimeout=5000ms, serverPingTimeout=30000ms
// Increase clientPingTimeout to avoid spurious reconnections on high-latency networks.
function parsePositiveTimeoutMs(envVarName: string, defaultValue: number): number {
  const rawValue = process.env[envVarName];
  if (rawValue === undefined) {
    return defaultValue;
  }

  const parsedValue = Number(rawValue);
  if (!Number.isFinite(parsedValue) || parsedValue <= 0) {
    throw new Error(
      `${envVarName} must be a positive number of milliseconds. Received: ${JSON.stringify(rawValue)}.`,
    );
  }

  return parsedValue;
}

const SOCKET_MODE_CLIENT_PING_TIMEOUT_MS = parsePositiveTimeoutMs(
  'SOCKET_MODE_CLIENT_PING_TIMEOUT_MS',
  15000,
);
const SOCKET_MODE_SERVER_PING_TIMEOUT_MS = parsePositiveTimeoutMs(
  'SOCKET_MODE_SERVER_PING_TIMEOUT_MS',
  60000,
);

let receiver: SocketModeReceiver | undefined;
if (socketMode) {
  const appToken = SLACK_APP_TOKEN!; // guaranteed by guard above
  const socketModeClient = new SocketModeClient({
    appToken,
    clientPingTimeout: SOCKET_MODE_CLIENT_PING_TIMEOUT_MS,
    serverPingTimeout: SOCKET_MODE_SERVER_PING_TIMEOUT_MS,
    logLevel: LogLevel.INFO,
  });
  receiver = new SocketModeReceiver({
    appToken,
    logger: undefined, // use Bolt's default logger
    logLevel: LogLevel.INFO,
  });
  // Replace the internal SocketModeClient with our configured one
  (receiver as any).client = socketModeClient;
}

const app = new App({
  token: SLACK_BOT_TOKEN,
  signingSecret: SLACK_SIGNING_SECRET,
  socketMode,
  appToken: SLACK_APP_TOKEN,
  port: PORT ? Number(PORT) : 3000,
  receiver,
});

// Register health-check and status endpoints only when running in HTTP mode (not Socket Mode)
// and only when DIAGNOSTIC_TOKEN is configured, to prevent information leakage on the
// internet-reachable Slack endpoint.
const DIAGNOSTIC_TOKEN = process.env.DIAGNOSTIC_TOKEN;
if (!socketMode && DIAGNOSTIC_TOKEN && (app as any).receiver && (app as any).receiver.app) {
  const expressApp = (app as any).receiver.app;

  function requireDiagnosticAuth(req: any, res: any, next: any): void {
    const authHeader = req.headers.authorization ?? '';
    const expected = `Bearer ${DIAGNOSTIC_TOKEN}`;
    const authBuf = Buffer.from(authHeader);
    const expectedBuf = Buffer.from(expected);
    // Use constant-time comparison to prevent timing-based token disclosure.
    const valid =
      authBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(authBuf, expectedBuf);
    if (!valid) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  }

  // Simple health‑check
  expressApp.get('/health', requireDiagnosticAuth, (_req: any, res: any) => {
    const memoryUsage = process.memoryUsage();
    res.json({
      status: 'ok',
      uptime_seconds: process.uptime(),
      memory_usage: {
        heap_used_mb: Math.round(memoryUsage.heapUsed / 1024 / 1024),
        heap_total_mb: Math.round(memoryUsage.heapTotal / 1024 / 1024),
        rss_mb: Math.round(memoryUsage.rss / 1024 / 1024),
      },
      processed_file_count: processedFileTracker.size,
    });
  });

  // Diagnostic endpoint showing processed file IDs
  expressApp.get('/status', requireDiagnosticAuth, (_req: any, res: any) => {
    res.json({
      processedFileCount: processedFileTracker.size,
      processedFileIds: processedFileTracker.processedFileIds,
      startupUnix,
    });
  });

  // Endpoint to get list of unprocessed PDF files
  expressApp.get('/unprocessed', requireDiagnosticAuth, async (_req: any, res: any) => {
    try {
      const listed = await (app.client as unknown as ReactionClient).files.list({
        count: 50,
        types: 'pdf',
      });
      const files = listed.files ?? [];

      const unprocessed: Array<{ id: string; name: string; created: number }> = [];
      const processed: Array<{ id: string; name: string; created: number }> = [];

      for (const file of files) {
        const fileId = file.id;
        if (!fileId) continue;
        const created = (file as { created?: number }).created ?? 0;

        if (processedFileTracker.has(fileId)) {
          processed.push({ id: fileId, name: file.name || 'unknown.pdf', created });
        } else {
          unprocessed.push({ id: fileId, name: file.name || 'unknown.pdf', created });
        }
      }

      res.json({
        unprocessedCount: unprocessed.length,
        processedCount: processed.length,
        unprocessedFiles: unprocessed,
        processedFiles: processed,
      });
    } catch (error: any) {
      console.error('Error fetching unprocessed files:', error);
      res.status(500).json({ error: 'Failed to fetch file list', details: error?.message });
    }
  });
}

// Global error handler to prevent crashes
app.error(async (error: Error) => {
  console.error('Unhandled error in Bolt app:', error);
});




const paperWorkflow = createPaperWorkflow({
  openAIApiKey: OPENAI_API_KEY,
  summaryModel: OPENAI_MODEL || 'gpt-5.2',
  classifierModel: OPENAI_CLASSIFIER_MODEL || 'gpt-5-nano',
});

type ReactionClient = {
  reactions: {
    add(args: { channel: string; timestamp: string; name: string }): Promise<unknown>;
  };
  files: {
    info(args: { file: string }): Promise<{ file?: SlackFileLike }>;
    list(args: { count?: number; types?: string }): Promise<{ files?: SlackFileLike[] }>;
  };
  chat: {
    postMessage(args: { channel: string; thread_ts?: string; text: string; mrkdwn?: boolean }): Promise<unknown>;
  };
};

type LoggerLike = {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
};

type SlackEventEnvelope = {
  type?: string;
  event_id?: string;
  event_time?: number;
  payload?: {
    type?: string;
    event_id?: string;
    event_time?: number;
    event?: {
      type?: string;
      subtype?: string;
      channel?: string;
      channel_id?: string;
      user?: string;
      bot_id?: string;
      ts?: string;
      event_ts?: string;
      file_id?: string;
      text?: string;
    };
  };
  event?: {
    type?: string;
    subtype?: string;
    channel?: string;
    channel_id?: string;
    user?: string;
    bot_id?: string;
    ts?: string;
    event_ts?: string;
    file_id?: string;
    text?: string;
  };
};

type MentionEventContext = {
  channel?: string;
  channel_id?: string;
  ts?: string;
  event_ts?: string;
  thread_ts?: string;
  text?: string;
  user?: string;
};

async function safeAddReaction(
  client: ReactionClient,
  logger: LoggerLike,
  channel: string,
  timestamp: string,
  name: string,
): Promise<void> {
  try {
    await client.reactions.add({ channel, timestamp, name });
  } catch (error) {
    if (isAlreadyReactedError(error)) {
      logger.info(`Reaction :${name}: already exists for ${channel}:${timestamp}.`);
      return;
    }
    throw error;
  }
}

app.use(async ({ body, logger, next }) => {
  const envelope = body as SlackEventEnvelope;
  const resolved =
    envelope.type === 'events_api' && envelope.payload
      ? {
          type: envelope.payload.type,
          event_id: envelope.payload.event_id,
          event_time: envelope.payload.event_time,
          event: envelope.payload.event,
        }
      : {
          type: envelope.type,
          event_id: envelope.event_id,
          event_time: envelope.event_time,
          event: envelope.event,
        };

  const e = resolved.event;

  if (e) {
    const messageText = e.text ? ` text="${e.text.replace(/\s+/g, ' ').slice(0, 160)}"` : '';
    logger.info(
      `[event] envelope=${envelope.type ?? 'unknown'} payload_type=${resolved.type ?? 'unknown'} id=${
        resolved.event_id ?? 'n/a'
      } type=${e.type ?? 'unknown'} subtype=${e.subtype ?? 'none'} channel=${
        e.channel ?? e.channel_id ?? 'n/a'
      } user=${e.user ?? e.bot_id ?? 'n/a'} file=${e.file_id ?? 'n/a'} ts=${e.ts ?? e.event_ts ?? 'n/a'} event_time=${resolved.event_time ?? 'n/a'
      }${messageText}`,
    );
  } else {
    logger.info(`[event] non-event-callback payload type=${envelope.type ?? 'unknown'}`);
  }

  await next();
});

// Database connection
const db = getDbConnection();

// File processing tracker using SQLite
class FileProcessingTracker {
  private startupUnix = Math.floor(Date.now() / 1000);

  constructor() {
    console.log('FileProcessingTracker initialized with SQLite database.');
  }

  add(fileId: string): void {
    // Check if already exists in database
    const existing = getPaperByFileId(fileId);

    if (existing) {
      // Update the processed_at timestamp
      updatePaperMetadata(existing.id, {
        file_name: 'unknown.pdf',
        channel: 'unknown',
        message_ts: fileId,
      });
      return;
    }

    // Insert new paper record
    savePaper({
      fileId,
      fileName: 'unknown.pdf',
      channel: 'unknown',
      messageTs: fileId,
      threadTs: undefined,
      isPaper: false,
    });
  }

  has(fileId: string): boolean {
    return hasFileBeenProcessed(fileId);
  }

  get size(): number {
    return getSummaryStatistics().totalPapers;
  }

  get processedFileIds(): string[] {
    const papersList = getRecentPapers(10000);
    return papersList.map((paper) => paper.file_id);
  }

  getStartupUnix(): number {
    return this.startupUnix;
  }

  // Flush any pending state
  flush(): void {
    // No-op - database is always up-to-date
  }
}

const processedFileTracker = new FileProcessingTracker();
const startupUnix = processedFileTracker.getStartupUnix();
const fileProcessState = new Map<
  string,
  {
    isPaper: boolean;
    summarized: boolean;
    skipReason?: string;
    updatedAt: number;
  }
>();
const filePollingEnabled = SLACK_FILE_POLLING !== 'false';
const filePollIntervalMs = Number(SLACK_FILE_POLL_INTERVAL_MS || '15000');

type ProcessSource = 'event' | 'poll' | 'mention';

type ProcessResult = {
  status:
    | 'already_processed'
    | 'not_pdf'
    | 'missing_download'
    | 'download_failed'
    | 'missing_context'
    | 'not_paper'
    | 'summary_skipped'
    | 'posted'
    | 'error';
  fileId: string;
  fileName?: string;
  skipReason?: string;
  errorMessage?: string;
};

function fileSharedInChannel(file: SlackFileLike, channelId: string): boolean {
  const publicShares = file.shares?.public ?? {};
  const privateShares = file.shares?.private ?? {};
  return Boolean(publicShares[channelId]?.length || privateShares[channelId]?.length);
}

function extractFileIdFromText(text: string): string | null {
  const match = text.match(/\b(F[A-Z0-9]{8,})\b/i);
  return match?.[1]?.toUpperCase() ?? null;
}

function shareMatchesThread(shareContext: { messageTs: string; threadTs?: string }, threadTs?: string): boolean {
  if (!threadTs) return true;
  return shareContext.threadTs === threadTs || shareContext.messageTs === threadTs;
}

async function findReadCandidateFileId(
  client: ReactionClient,
  channelId: string,
  threadTs?: string,
): Promise<string | null> {
  const listed = await client.files.list({
    count: 50,
    types: 'pdf',
  });

  const files = (listed.files ?? [])
    .filter((file): file is SlackFileLike & { id: string } => typeof file.id === 'string')
    .sort((a, b) => ((b as { created?: number }).created ?? 0) - ((a as { created?: number }).created ?? 0));

  let newestInChannel: string | null = null;

  for (const fileItem of files) {
    const info = await client.files.info({ file: fileItem.id });
    const file = info.file as SlackFileLike | undefined;
    if (!file || !isPdf(file) || !fileSharedInChannel(file, channelId)) {
      continue;
    }
    const shareContext = extractShareContext(file, channelId);
    if (!shareContext || !shareMatchesThread(shareContext, threadTs)) {
      continue;
    }

    if (!newestInChannel) {
      newestInChannel = fileItem.id;
    }

    const state = fileProcessState.get(fileItem.id);

    if (state && (!state.isPaper || !state.summarized)) {
      return fileItem.id;
    }

    if (!state && !processedFileTracker.has(fileItem.id)) {
      return fileItem.id;
    }
  }

  return newestInChannel;
}

async function processFileById(
  client: ReactionClient,
  logger: LoggerLike,
  fileId: string,
  preferredChannel?: string,
  source: ProcessSource = 'event',
  forceRead = false,
): Promise<ProcessResult> {
  if (processedFileTracker.has(fileId) && !forceRead) {
    return { status: 'already_processed', fileId };
  }
  logger.info(
    `[catch] source=${source} file=${fileId} preferred_channel=${preferredChannel ?? 'n/a'} force_read=${String(forceRead)}`,
  );

  // Look up any previously saved record (relevant for forceRead re-processing).
  // For brand-new files this will be null; we only write to the DB once we have
  // real file data, so transient failures (download errors, API timeouts) don't
  // permanently block future retries.
  const existingPaper = getPaperByFileId(fileId);
  let paperId: number | null = existingPaper?.id ?? null;

  // Retry configuration for transient failures
  const MAX_DOWNLOAD_RETRIES = 3;
  const DOWNLOAD_RETRY_DELAY_MS = 1000;

  async function downloadWithRetry(url: string, headers: Record<string, string>, retryCount = 0): Promise<Response> {
    try {
      const response = await fetch(url, { headers });
      if (response.ok) {
        return response;
      }
      // Don't retry on 404 - it won't help
      if (response.status === 404) {
        throw new Error(`File not found: ${response.status} ${response.statusText}`);
      }
      // Retry on server errors or rate limits
      if (response.status >= 500 || response.status === 429) {
        if (retryCount < MAX_DOWNLOAD_RETRIES) {
          logger.warn(
            `Download failed for ${fileId}: ${response.status} ${response.statusText}, retrying... (${retryCount + 1}/${MAX_DOWNLOAD_RETRIES})`,
          );
          await new Promise((resolve) => setTimeout(resolve, DOWNLOAD_RETRY_DELAY_MS * (retryCount + 1)));
          return downloadWithRetry(url, headers, retryCount + 1);
        }
      }
      throw new Error(`Failed to download PDF: ${response.status} ${response.statusText}`);
    } catch (error) {
      if (error instanceof Error && error.name !== 'AbortError' && retryCount < MAX_DOWNLOAD_RETRIES) {
        logger.warn(
          `Download error for ${fileId}: ${error.message}, retrying... (${retryCount + 1}/${MAX_DOWNLOAD_RETRIES})`,
        );
        await new Promise((resolve) => setTimeout(resolve, DOWNLOAD_RETRY_DELAY_MS * (retryCount + 1)));
        return downloadWithRetry(url, headers, retryCount + 1);
      }
      throw error;
    }
  }

  let shareContext: { channel: string; messageTs: string; threadTs?: string } | null = null;

  try {
    const info = await client.files.info({ file: fileId });
    const file = info.file as SlackFileLike | undefined;

    if (!file || !isPdf(file)) {
      // Permanent failure: save a record so polling doesn't keep retrying this file.
      if (!existingPaper) {
        savePaper({
          fileId,
          fileName: file?.name || 'unknown',
          channel: 'unknown',
          messageTs: fileId,
          isPaper: false,
        });
      }
      return { status: 'not_pdf', fileId };
    }

    if (!file.url_private_download) {
      // Possibly transient (the URL may not be available yet): don't save, allow retry.
      logger.warn(`Skipping file ${file.id ?? fileId} because url_private_download is missing.`);
      return { status: 'missing_download', fileId, fileName: file.name };
    }

    const pdfResponse = await downloadWithRetry(file.url_private_download, {
      Authorization: `Bearer ${SLACK_BOT_TOKEN}`,
    });

    if (!pdfResponse.ok) {
      // Transient download failure: don't save to DB so the file can be retried.
      logger.error(`Failed to download PDF ${file.id ?? fileId}: ${pdfResponse.status} ${pdfResponse.statusText}`);
      return { status: 'download_failed', fileId, fileName: file.name };
    }

    const pdfBuffer = Buffer.from(await pdfResponse.arrayBuffer());
    let parsed: { text?: string };

    try {
      const parser = new PDFParse({ data: pdfBuffer });
      parsed = await parser.getText();
    } catch (parseError) {
      // Transient parse error: don't save, allow retry.
      logger.error(`Failed to parse PDF ${file.id ?? fileId}: ${parseError instanceof Error ? parseError.message : 'Unknown error'}`);
      return {
        status: 'error',
        fileId,
        fileName: file.name,
        errorMessage: parseError instanceof Error ? parseError.message : 'Unknown parse error',
      };
    }

    const text = parsed.text?.trim() || '';

    shareContext = extractShareContext(file, preferredChannel);
    if (!shareContext) {
      // Possibly transient (file may not be shared in a channel yet): don't save.
      logger.warn(`Cannot resolve message context for file ${file.id ?? fileId}.`);
      return { status: 'missing_context', fileId, fileName: file.name };
    }

    // We now have all the real file data — save or update the paper record.
    if (!existingPaper) {
      paperId = savePaper({
        fileId,
        fileName: file.name || 'paper.pdf',
        channel: shareContext.channel,
        messageTs: shareContext.messageTs,
        threadTs: shareContext.threadTs,
        isPaper: false,
      });
    } else {
      updatePaperMetadata(existingPaper.id, {
        file_name: file.name || 'paper.pdf',
        channel: shareContext.channel,
        message_ts: shareContext.messageTs,
        thread_ts: shareContext.threadTs,
      });
    }

    const classification = await paperWorkflow.classify({
      fileName: file.name || 'paper.pdf',
      paperText: text,
    });

    if (!classification.isPaper && !forceRead) {
      await safeAddReaction(client, logger, shareContext.channel, shareContext.messageTs, 'wave');
      logger.info(`File ${file.id ?? fileId} does not look like a research paper.`);

      if (paperId) {
        markPaperAsSkipped(paperId);
      }
      fileProcessState.set(fileId, {
        isPaper: false,
        summarized: false,
        skipReason: classification.skipReason ?? 'not_research_paper',
        updatedAt: Date.now(),
      });
      return {
        status: 'not_paper',
        fileId,
        fileName: file.name,
        skipReason: classification.skipReason ?? 'not_research_paper',
      };
    }

    // Update paper to be classified as paper (use Unix epoch to match schema INTEGER type)
    if (paperId) {
      (db as any).$client
        .prepare('UPDATE papers SET is_paper = 1, skipped = 0, processed_at = ? WHERE id = ?')
        .run(Math.floor(Date.now() / 1000), paperId);
    }

    await safeAddReaction(client, logger, shareContext.channel, shareContext.messageTs, 'eyes');

    const summaryResult = await paperWorkflow.summarize({
      fileName: file.name || 'paper.pdf',
      paperText: text,
    });

    if (!summaryResult.summary) {
      await safeAddReaction(client, logger, shareContext.channel, shareContext.messageTs, 'wave');
      logger.warn(
        `Summary skipped for file ${file.id ?? fileId}: ${summaryResult.skipReason ?? 'unknown_reason'}${
          summaryResult.errorMessage ? ` (${summaryResult.errorMessage})` : ''
        }.`,
      );

      if (paperId) {
        markPaperAsSkipped(paperId);
      }
      fileProcessState.set(fileId, {
        isPaper: true,
        summarized: false,
        skipReason: summaryResult.skipReason,
        updatedAt: Date.now(),
      });
      return {
        status: 'summary_skipped',
        fileId,
        fileName: file.name,
        skipReason: summaryResult.skipReason,
        errorMessage: summaryResult.errorMessage,
      };
    }

    // Post the summary to Slack
    await client.chat.postMessage({
      channel: shareContext.channel,
      thread_ts: shareContext.threadTs,
      text: `The paper summary written by slackPaperAIBot\n\n${summaryResult.summary}`,
      mrkdwn: true,
    });

    // Save summary to database
    if (paperId) {
      const paperLabel = summaryResult.paperLabel || 'Unknown';
      const venueMatch = paperLabel.match(/published in (.+)/);
      const venue = venueMatch?.[1];
      const title = paperLabel.split(/ - (?:published in )?/)[0];

      saveSummary({
        paperId,
        title,
        venue,
        summary: summaryResult.summary,
      });
    }

    fileProcessState.set(fileId, {
      isPaper: true,
      summarized: true,
      updatedAt: Date.now(),
    });
    logger.info(`Successfully processed and saved summary for file ${fileId}`);
    return { status: 'posted', fileId, fileName: file.name };
  } catch (error) {
    logger.error(error);
    // Only mark as skipped if we already persisted a paper record; transient
    // errors before savePaper() leave no DB row and will be retried naturally.
    if (paperId) {
      markPaperAsSkipped(paperId);
    }
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return { status: 'error', fileId, errorMessage };
  }
}

app.event('file_shared', async ({ event, client, logger }) => {
  await processFileById(client as unknown as ReactionClient, logger, event.file_id, event.channel_id, 'event');
});

app.event('app_mention', async ({ event, client, logger }) => {
  const mentionEvent = event as unknown as MentionEventContext;
  const channelId = mentionEvent.channel ?? mentionEvent.channel_id;
  const mentionTs = mentionEvent.ts ?? mentionEvent.event_ts;
  const sourceThreadTs = mentionEvent.thread_ts;
  const replyThreadTs = sourceThreadTs ?? mentionTs;
  const mentionClient = client as unknown as ReactionClient;

  if (!channelId || !mentionTs) {
    logger.warn(
      `[mention] Missing channel or timestamp from app_mention event. channel=${
        mentionEvent.channel ?? mentionEvent.channel_id ?? 'n/a'
      } ts=${mentionEvent.ts ?? mentionEvent.event_ts ?? 'n/a'}`,
    );
    return;
  }

  try {
    logger.info(
      `[mention] user=${mentionEvent.user ?? 'n/a'} channel=${channelId} thread=${
        sourceThreadTs ?? 'n/a'
      } mention_ts=${mentionTs} text="${(mentionEvent.text ?? '').trim()}"`,
    );
    const requestedFileId = extractFileIdFromText(mentionEvent.text ?? '');

    if (requestedFileId && sourceThreadTs) {
      const info = await mentionClient.files.info({ file: requestedFileId });
      const file = info.file as SlackFileLike | undefined;
      const shareContext = file ? extractShareContext(file, channelId) : null;
      if (!shareContext || !shareMatchesThread(shareContext, sourceThreadTs)) {
        await mentionClient.chat.postMessage({
          channel: channelId,
          thread_ts: replyThreadTs,
          text: `File ${requestedFileId} is not shared in this thread.`,
          mrkdwn: true,
        });
        return;
      }
    }

    const targetFileId =
      requestedFileId ??
      (await findReadCandidateFileId(
        mentionClient,
        channelId,
        sourceThreadTs,
      ));

    if (!targetFileId) {
      await mentionClient.chat.postMessage({
        channel: channelId,
        thread_ts: replyThreadTs,
        text: sourceThreadTs
          ? 'No PDF found in this thread to read.'
          : 'No PDF found in this channel to read. Upload a paper or mention me with `FXXXXXXXX`.',
        mrkdwn: true,
      });
      return;
    }

    const result = await processFileById(
      mentionClient,
      logger,
      targetFileId,
      channelId,
      'mention',
      true,
    );

    await mentionClient.chat.postMessage({
      channel: channelId,
      thread_ts: replyThreadTs,
      text:
        result.status === 'posted'
          ? `Processed ${result.fileName ?? targetFileId} and posted summary in thread.`
          : `Processed ${result.fileName ?? targetFileId} with status: ${result.status}${
              result.skipReason ? ` (${result.skipReason})` : ''
            }${result.errorMessage ? ` - ${result.errorMessage}` : ''}`,
      mrkdwn: true,
    });
  } catch (error) {
    logger.error(error);
    await mentionClient.chat.postMessage({
      channel: channelId,
      thread_ts: replyThreadTs,
      text: 'Failed to process the mention request. Check bot logs for details.',
      mrkdwn: true,
    });
  }
});

async function start(): Promise<void> {
  // Verify we're the only instance
  if (!acquireLock()) {
    console.error('✗ Another instance is already running!');
    console.error('If you believe this is an error, delete:', LOCK_FILE);
    process.exit(1);
  }

  // Start the app
  await app.start();
  console.log(`✓ Slack paper agent is running on port ${PORT ? Number(PORT) : 3000}.`);
  console.log(`✓ Instance PID: ${process.pid}`);

  if (SLACK_STARTUP_CHANNEL_ID) {
    try {
      await (app.client as unknown as ReactionClient).chat.postMessage({
        channel: SLACK_STARTUP_CHANNEL_ID,
        text:
          SLACK_STARTUP_MESSAGE ||
          `slackPaperAIBot is up and running on port ${PORT ? Number(PORT) : 3000}.`,
        mrkdwn: true,
      });
    } catch (error) {
      app.logger.warn(`Failed to send startup message: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (filePollingEnabled) {
    console.log(`Slack file polling fallback enabled (${filePollIntervalMs}ms interval).`);
    setInterval(async () => {
      try {
        const listed = await (app.client as unknown as ReactionClient).files.list({
          count: 20,
          types: 'pdf',
        });
        const files = listed.files ?? [];

        for (const file of files) {
          const fileId = file.id;
          if (!fileId) continue;
          // Skip files that existed before this process started to avoid backfilling
          // old history on a fresh deployment with an empty database.
          const created = (file as { created?: number }).created ?? 0;
          if (created < startupUnix) continue;
          await processFileById(
            app.client as unknown as ReactionClient,
            app.logger as unknown as LoggerLike,
            fileId,
            undefined,
            'poll',
          );
        }
      } catch (error) {
        app.logger.error(error);
      }
    }, filePollIntervalMs);
  }
}

// Graceful shutdown handler
let isShuttingDown = false;

async function gracefulShutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\nReceived ${signal}. Shutting down gracefully...`);
  console.log(`Processed ${processedFileTracker.size} files during this run.`);

  // Flush any pending state to disk
  processedFileTracker.flush();
  console.log('Processed files state persisted to disk.');

  try {
    await app.stop();
    releaseLock();
    closeDatabase();
    console.log('App stopped gracefully.');
    process.exit(0);
  } catch (error) {
    console.error('Error during graceful shutdown:', error);
    cleanup(1);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Handle errors and shutdown properly
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  cleanup();
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  cleanup();
});

// Make sure to clean up on exit
process.on('exit', () => {
  releaseLock();
  closeDatabase();
});

start().catch((error) => {
  console.error('Failed to start app:', error);
  cleanup();
});
