import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';

export const papers = sqliteTable('papers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  file_id: text('file_id').notNull().unique(),
  file_name: text('file_name').notNull(),
  channel: text('channel').notNull(),
  message_ts: text('message_ts').notNull(),
  thread_ts: text('thread_ts'),
  is_paper: integer('is_paper', { mode: 'boolean' }).notNull().default(false),
  processed_at: integer('processed_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  skipped: integer('skipped', { mode: 'boolean' }).notNull().default(false),
});

export const summaries = sqliteTable('summaries', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  paper_id: integer('paper_id').notNull().references(() => papers.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  venue: text('venue'),
  summary: text('summary').notNull(),
  posted_at: integer('posted_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export type Paper = typeof papers.$inferSelect;
export type NewPaper = typeof papers.$inferInsert;
export type Summary = typeof summaries.$inferSelect;
export type NewSummary = typeof summaries.$inferInsert;

// Indexes for better query performance
export const papersIndexes = [
  index('papers_file_id_idx').on(papers.file_id),
  index('papers_channel_idx').on(papers.channel),
  index('papers_processed_at_idx').on(papers.processed_at),
  index('papers_thread_ts_idx').on(papers.thread_ts),
];

export const summariesIndexes = [
  index('summaries_paper_id_idx').on(summaries.paper_id),
  index('summaries_posted_at_idx').on(summaries.posted_at),
];
