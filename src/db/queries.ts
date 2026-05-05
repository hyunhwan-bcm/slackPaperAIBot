import { eq, like, lt, gte, lte, desc, and } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getDbConnection, papers, summaries, type Paper, type Summary } from './index.js';

/**
 * Escape special LIKE metacharacters (%, _, \) in a user-supplied search value
 * so that the string is matched literally rather than as a pattern.
 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Get database connection (lazy initialization)
 */
function getDb(): ReturnType<typeof drizzle> {
  return getDbConnection();
}

/**
 * Query to get recent papers
 */
export function getRecentPapers(limit = 20, offset = 0): Paper[] {
  const db = getDb();
  return db
    .select()
    .from(papers)
    .orderBy(desc(papers.processed_at))
    .limit(limit)
    .offset(offset)
    .all();
}

/**
 * Query papers by channel
 */
export function getPaperByChannel(channel: string, limit = 100): Paper[] {
  const db = getDb();
  return db
    .select()
    .from(papers)
    .where(eq(papers.channel, channel))
    .orderBy(desc(papers.processed_at))
    .limit(limit)
    .all();
}

/**
 * Query papers by thread timestamp
 */
export function getPaperByThreadTs(threadTs: string): Paper | undefined {
  const db = getDb();
  return db
    .select()
    .from(papers)
    .where(eq(papers.thread_ts, threadTs))
    .get();
}

/**
 * Query papers by file ID
 */
export function getPaperByFileId(fileId: string): Paper | undefined {
  const db = getDb();
  return db
    .select()
    .from(papers)
    .where(eq(papers.file_id, fileId))
    .get();
}

/**
 * Query papers by venue (searches via joined summaries, since venue is stored there)
 */
export function getPaperByVenue(venue: string, limit = 50): Paper[] {
  const db = getDb();
  return db
    .select({
      id: papers.id,
      file_id: papers.file_id,
      file_name: papers.file_name,
      channel: papers.channel,
      message_ts: papers.message_ts,
      thread_ts: papers.thread_ts,
      is_paper: papers.is_paper,
      processed_at: papers.processed_at,
      skipped: papers.skipped,
    })
    .from(papers)
    .innerJoin(summaries, eq(summaries.paper_id, papers.id))
    .where(like(summaries.venue, `%${escapeLike(venue)}%`))
    .orderBy(desc(papers.processed_at))
    .limit(limit)
    .all() as Paper[];
}

/**
 * Get recent summaries
 */
export function getRecentSummaries(limit = 20): Summary[] {
  const db = getDb();
  return db
    .select()
    .from(summaries)
    .orderBy(desc(summaries.posted_at))
    .limit(limit)
    .all();
}

/**
 * Get summaries by venue
 */
export function getSummariesByVenue(venue: string, limit = 50): Summary[] {
  const db = getDb();
  return db
    .select()
    .from(summaries)
    .where(like(summaries.venue, `%${escapeLike(venue)}%`))
    .orderBy(desc(summaries.posted_at))
    .limit(limit)
    .all();
}

/**
 * Get summaries by paper ID
 */
export function getSummaryByPaperId(paperId: number): Summary | undefined {
  const db = getDb();
  return db
    .select()
    .from(summaries)
    .where(eq(summaries.paper_id, paperId))
    .get();
}

/**
 * Get summaries by channel (joins summaries → papers to filter by channel)
 */
export function getSummariesByChannel(channel: string, limit = 100): Summary[] {
  const db = getDb();
  return db
    .select({
      id: summaries.id,
      paper_id: summaries.paper_id,
      title: summaries.title,
      venue: summaries.venue,
      summary: summaries.summary,
      posted_at: summaries.posted_at,
    })
    .from(summaries)
    .innerJoin(papers, eq(summaries.paper_id, papers.id))
    .where(eq(papers.channel, channel))
    .orderBy(desc(summaries.posted_at))
    .limit(limit)
    .all() as Summary[];
}

/**
 * Search summaries by text in title or venue
 */
export function searchPapers(query: string, limit = 50): Summary[] {
  const db = getDb();
  return db
    .select()
    .from(summaries)
    .where(
      like(summaries.title, `%${escapeLike(query)}%`),
    )
    .limit(limit)
    .all();
}

/**
 * Get papers processed in a date range
 */
export function getPapersByDateRange(startDate: Date, endDate: Date): Paper[] {
  const db = getDb();
  return db
    .select()
    .from(papers)
    .where(
      and(
        gte(papers.processed_at, startDate),
        lte(papers.processed_at, endDate),
      ),
    )
    .orderBy(papers.processed_at)
    .all();
}

/**
 * Get summary statistics
 */
export function getSummaryStatistics() {
  const db = getDb();
  const rawDb = (db as any).$client;

  const totalPapersRow = rawDb
    .prepare('SELECT COUNT(*) as cnt FROM papers')
    .get() as { cnt: number };

  const totalSummariesRow = rawDb
    .prepare('SELECT COUNT(*) as cnt FROM summaries')
    .get() as { cnt: number };

  const papersByVenue = rawDb
    .prepare(
      'SELECT venue, COUNT(*) as count FROM summaries WHERE venue IS NOT NULL GROUP BY venue ORDER BY count DESC LIMIT 10',
    )
    .all() as { venue: string | null; count: number }[];

  const papersByChannel = rawDb
    .prepare('SELECT channel, COUNT(*) as count FROM papers GROUP BY channel ORDER BY count DESC')
    .all() as { channel: string; count: number }[];

  return {
    totalPapers: totalPapersRow?.cnt || 0,
    totalSummaries: totalSummariesRow?.cnt || 0,
    topVenues: papersByVenue,
    topChannels: papersByChannel,
  };
}

/**
 * Check if file has already been processed
 */
export function hasFileBeenProcessed(fileId: string): boolean {
  return !!getPaperByFileId(fileId);
}

/**
 * Update paper metadata
 */
export function updatePaperMetadata(
  paperId: number,
  updateData: { file_name?: string; channel?: string; message_ts?: string; thread_ts?: string },
): void {
  const db = getDb();
  const updateValues: Record<string, unknown> = {};

  if (updateData.file_name !== undefined) updateValues.file_name = updateData.file_name;
  if (updateData.channel !== undefined) updateValues.channel = updateData.channel;
  if (updateData.message_ts !== undefined) updateValues.message_ts = updateData.message_ts;
  if (updateData.thread_ts !== undefined) updateValues.thread_ts = updateData.thread_ts;

  if (Object.keys(updateValues).length === 0) return;

  db
    .update(papers)
    .set({ ...updateValues, processed_at: new Date() })
    .where(eq(papers.id, paperId))
    .run();
}

/**
 * Mark paper as skipped
 */
export function markPaperAsSkipped(paperId: number): void {
  const db = getDb();
  db
    .update(papers)
    .set({ skipped: true, processed_at: new Date() })
    .where(eq(papers.id, paperId))
    .run();
}

/**
 * Save paper record
 */
export function savePaper(data: {
  fileId: string;
  fileName: string;
  channel: string;
  messageTs: string;
  threadTs?: string;
  isPaper: boolean;
}): number {
  const db = getDb();
  const result = db
    .insert(papers)
    .values({
      file_id: data.fileId,
      file_name: data.fileName,
      channel: data.channel,
      message_ts: data.messageTs,
      thread_ts: data.threadTs || null,
      is_paper: data.isPaper,
      processed_at: new Date(),
      skipped: !data.isPaper,
    })
    .returning({ id: papers.id })
    .all();

  return result[0]?.id || 0;
}

/**
 * Save paper summary
 */
export function saveSummary(data: {
  paperId: number;
  title: string;
  venue?: string;
  summary: string;
}): number {
  const db = getDb();
  const result = db
    .insert(summaries)
    .values({
      paper_id: data.paperId,
      title: data.title,
      venue: data.venue,
      summary: data.summary,
      posted_at: new Date(),
    })
    .returning({ id: summaries.id })
    .all();

  return result[0]?.id || 0;
}

/**
 * Delete old papers (cleanup)
 */
export function deleteOldPapers(daysOld: number = 90): number {
  const db = getDb();
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysOld);

  const result = db
    .delete(papers)
    .where(lt(papers.processed_at, cutoffDate))
    .returning()
    .all();

  return result.length;
}
