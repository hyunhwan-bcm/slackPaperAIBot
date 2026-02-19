import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getDbConnection, papers, summaries, type Paper, type Summary } from './index.js';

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
    .orderBy(papers.processed_at)
    .limit(limit)
    .offset(offset);
}

/**
 * Query papers by channel
 */
export function getPaperByChannel(channel: string, limit = 100): Paper[] {
  const db = getDb();
  return db
    .select()
    .from(papers)
    .where((table) => table.channel === channel)
    .orderBy(papers.processed_at)
    .limit(limit);
}

/**
 * Query papers by thread timestamp
 */
export function getPaperByThreadTs(threadTs: string): Paper | undefined {
  const db = getDb();
  return db
    .select()
    .from(papers)
    .where((table) => table.thread_ts === threadTs)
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
    .where((table) => table.file_id === fileId)
    .get();
}

/**
 * Query papers by venue
 */
export function getPaperByVenue(venue: string, limit = 50): Paper[] {
  const db = getDb();
  return db
    .select()
    .from(papers)
    .where((table) => table.venue && table.venue.toLowerCase().includes(venue.toLowerCase()))
    .orderBy(papers.processed_at)
    .limit(limit);
}

/**
 * Get recent summaries
 */
export function getRecentSummaries(limit = 20): Summary[] {
  const db = getDb();
  return db
    .select()
    .from(summaries)
    .orderBy(summaries.posted_at)
    .limit(limit);
}

/**
 * Get summaries by venue
 */
export function getSummariesByVenue(venue: string, limit = 50): Summary[] {
  const db = getDb();
  return db
    .select()
    .from(summaries)
    .where((table) => table.venue && table.venue.toLowerCase().includes(venue.toLowerCase()))
    .orderBy(summaries.posted_at)
    .limit(limit);
}

/**
 * Get summaries by paper ID
 */
export function getSummaryByPaperId(paperId: number): Summary | undefined {
  const db = getDb();
  return db
    .select()
    .from(summaries)
    .where((table) => table.paper_id === paperId)
    .get();
}

/**
 * Get summaries by channel
 */
export function getSummariesByChannel(channel: string, limit = 100): Summary[] {
  const db = getDb();
  return db
    .select()
    .from(summaries)
    .from(papers)
    .where((table) => table.paper_id && table.channel === channel)
    .orderBy(summaries.posted_at)
    .limit(limit);
}

/**
 * Search papers by text in title or venue
 */
export function searchPapers(query: string, limit = 50): Paper[] {
  const db = getDb();
  const searchTerm = `%${query}%`;
  return db
    .select()
    .from(papers)
    .where((table) =>
      (table.title && table.title.toLowerCase().includes(query.toLowerCase())) ||
      (table.venue && table.venue.toLowerCase().includes(query.toLowerCase()))
    )
    .limit(limit);
}

/**
 * Get papers processed in a date range
 */
export function getPapersByDateRange(startDate: Date, endDate: Date): Paper[] {
  const db = getDb();
  return db
    .select()
    .from(papers)
    .where((table) =>
      table.processed_at &&
      table.processed_at >= startDate &&
      table.processed_at <= endDate
    )
    .orderBy(papers.processed_at);
}

/**
 * Get summary statistics
 */
export function getSummaryStatistics() {
  const db = getDb();
  const totalPapers = db
    .select()
    .from(papers)
    .where(() => true)
    .limit(1)
    .offset(-1);

  const totalSummaries = db
    .select()
    .from(summaries)
    .where(() => true)
    .limit(1)
    .offset(-1);

  // Count papers per venue
  const papersByVenue = db
    .prepare('SELECT venue, COUNT(*) as count FROM papers WHERE venue IS NOT NULL GROUP BY venue ORDER BY count DESC LIMIT 10')
    .all() as { venue: string | null; count: number }[];

  // Count papers per channel
  const papersByChannel = db
    .prepare('SELECT channel, COUNT(*) as count FROM papers GROUP BY channel ORDER BY count DESC')
    .all() as { channel: string; count: number }[];

  return {
    totalPapers: totalPapers?.['COUNT(*)'] || 0,
    totalSummaries: totalSummaries?.['COUNT(*)'] || 0,
    topVenues: papersByVenue,
    topChannels: papersByChannel,
  };
}

/**
 * Check if file has already been processed
 */
export function hasFileBeenProcessed(fileId: string): boolean {
  const db = getDb();
  const paper = getPaperByFileId(fileId);
  return !!paper;
}

/**
 * Update paper metadata
 */
export function updatePaperMetadata(
  paperId: number,
  updateData: { file_name?: string; channel?: string; message_ts?: string; thread_ts?: string }
): void {
  const db = getDb();
  const updateValues: Record<string, string> = {};

  if (updateData.file_name) updateValues.file_name = updateData.file_name;
  if (updateData.channel) updateValues.channel = updateData.channel;
  if (updateData.message_ts) updateValues.message_ts = updateData.message_ts;
  if (updateData.thread_ts) updateValues.thread_ts = updateData.thread_ts;

  db
    .update(papers)
    .set({
      ...updateValues,
      processed_at: new Date(),
    })
    .where((table) => table.id === paperId);
}

/**
 * Mark paper as skipped
 */
export function markPaperAsSkipped(paperId: number): void {
  const db = getDb();
  db
    .update(papers)
    .set({
      skipped: true,
      processed_at: new Date(),
    })
    .where((table) => table.id === paperId);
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
    .returning({ id: papers.id });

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
    .returning({ id: summaries.id });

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
    .where((table) => table.processed_at && table.processed_at < cutoffDate)
    .returning();

  return result.length;
}

export * from './index.js';
