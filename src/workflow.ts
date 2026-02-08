import { Annotation, START, StateGraph } from '@langchain/langgraph';
import OpenAI from 'openai';
import { isLikelyResearchPaper, truncateForModel } from './core.js';

export type PaperWorkflowSkipReason =
  | 'not_research_paper'
  | 'openai_not_configured'
  | 'summarization_failed';

export type PaperWorkflowInput = {
  fileName: string;
  paperText: string;
};

export type PaperClassificationResult = {
  isPaper: boolean;
  skipReason?: Extract<PaperWorkflowSkipReason, 'not_research_paper'>;
  errorMessage?: string;
};

export type PaperSummaryResult = {
  summary?: string;
  paperLabel?: string;
  skipReason?: Extract<PaperWorkflowSkipReason, 'openai_not_configured' | 'summarization_failed'>;
  errorMessage?: string;
};

export type PaperWorkflowResult = {
  isPaper: boolean;
  summary?: string;
  paperLabel?: string;
  skipReason?: PaperWorkflowSkipReason;
  errorMessage?: string;
};

type Summarizer = (input: PaperWorkflowInput) => Promise<string>;
type Classifier = (input: PaperWorkflowInput) => Promise<boolean>;
type MetadataExtractor = (input: PaperWorkflowInput) => Promise<string>;

type ClassifyState = {
  fileName: string;
  paperText: string;
  isPaper: boolean | null;
  skipReason: 'not_research_paper' | null;
  errorMessage: string | null;
};

type SummaryState = {
  fileName: string;
  paperText: string;
  summary: string | null;
  paperLabel: string | null;
  skipReason: 'openai_not_configured' | 'summarization_failed' | null;
  errorMessage: string | null;
};

type PaperWorkflow = {
  classify(input: PaperWorkflowInput): Promise<PaperClassificationResult>;
  summarize(input: PaperWorkflowInput): Promise<PaperSummaryResult>;
  run(input: PaperWorkflowInput): Promise<PaperWorkflowResult>;
};

type CreatePaperWorkflowOptions = {
  openAIApiKey?: string;
  summaryModel: string;
  classifierModel: string;
  summarizer?: Summarizer;
  classifier?: Classifier;
  metadataExtractor?: MetadataExtractor;
};

function withDefault<T>(defaultValue: T) {
  return Annotation<T>({
    reducer: (_left, right) => right,
    default: () => defaultValue,
  });
}

function normalizeMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  const chunks: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      chunks.push(item);
      continue;
    }
    if (item && typeof item === 'object') {
      const maybeText = (item as { text?: unknown }).text;
      if (typeof maybeText === 'string') {
        chunks.push(maybeText);
      }
    }
  }
  return chunks.join('\n');
}

function extractResponseText(response: unknown): string {
  if (!response || typeof response !== 'object') return '';
  const r = response as {
    output_text?: unknown;
    output?: Array<{
      type?: string;
      content?: Array<{
        type?: string;
        text?: string;
      }>;
    }>;
  };

  if (typeof r.output_text === 'string' && r.output_text.trim()) {
    return r.output_text.trim();
  }

  const chunks: string[] = [];
  for (const item of r.output ?? []) {
    for (const part of item.content ?? []) {
      if (typeof part.text === 'string' && part.text.trim()) {
        chunks.push(part.text.trim());
      }
    }
  }
  return chunks.join('\n').trim();
}

function formatSummaryForSlack(raw: string): string {
  let out = raw.trim().replace(/\r\n/g, '\n');
  // Convert Markdown bold to Slack mrkdwn bold.
  out = out.replace(/\*\*([^*\n][^*\n]*?)\*\*/g, '*$1*');
  out = out.replace(/^#{1,6}\s*(.+)$/gm, '*$1*');
  out = out.replace(/\n{3,}/g, '\n\n');
  return out;
}

function sanitizeLabel(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

type PaperMetadata = {
  title?: string;
  venue?: string;
};

function inferMetadataFromText(fileName: string, paperText: string): PaperMetadata {
  const lines = paperText
    .split('\n')
    .map((line) => sanitizeLabel(line))
    .filter(Boolean)
    .slice(0, 220);

  const venuePatterns = [
    /\bjournal of [^\n]+/i,
    /\bproceedings of [^\n]+/i,
    /\barxiv[^\n]*/i,
    /\bmedrxiv[^\n]*/i,
    /\bbiorxiv[^\n]*/i,
  ];

  let venue: string | undefined;
  for (const line of lines) {
    for (const pattern of venuePatterns) {
      const matched = line.match(pattern)?.[0];
      if (matched) {
        venue = sanitizeLabel(matched.replace(/[.;,\s]+$/, ''));
        break;
      }
    }
    if (venue) break;
  }

  const isLikelyTitleLine = (line: string): boolean => {
    if (line.length < 30 || line.length > 220) return false;
    if (line.split(/\s+/).length < 5) return false;
    if (
      /(journal|doi|https?:\/\/|www\.|downloaded|copyright|university|department|school|hospital|phd|md|ms|abstract|references|author|street|drive|avenue|road|blvd|zip|united states|@)/i.test(
        line,
      )
    ) {
      return false;
    }
    if (/\b\d{5}(?:-\d{4})?\b/.test(line)) return false;
    if (/,[^,]*,/.test(line) && /(phd|md|ms|mbbs|m\.d\.|dr\.)/i.test(line)) return false;
    if (line.split(',').length > 4) return false;
    if (/^\d+[\w\s,.-]+$/.test(line)) return false;
    return /[a-zA-Z]/.test(line);
  };

  const abstractIdx = lines.findIndex((line) => /^abstract$/i.test(line));
  const authorIdx = lines.findIndex((line) =>
    /(,?\s(phd|md|ms|mbbs|m\.d\.|dr\.)\b| and |,\s*[A-Z][a-z]+,\s*[A-Z][a-z]+)/i.test(line),
  );
  let titleCandidates: string[] = [];
  if (authorIdx > 0) {
    titleCandidates = lines.slice(Math.max(0, authorIdx - 8), authorIdx);
  } else if (abstractIdx > 0) {
    titleCandidates = lines.slice(Math.max(0, abstractIdx - 15), abstractIdx);
  } else {
    titleCandidates = lines.slice(0, 60);
  }

  const title = titleCandidates
    .filter(isLikelyTitleLine)
    .sort((a, b) => b.length - a.length)[0];

  const normalizedTitle = sanitizeLabel(title || fileName);
  return {
    title: normalizedTitle,
    venue: venue ? sanitizeLabel(venue) : undefined,
  };
}

function buildPaperLabel(fileName: string, paperText: string, title?: string, venue?: string): string {
  const heuristics = inferMetadataFromText(fileName, paperText);
  const finalTitle = sanitizeLabel(title || heuristics.title || fileName);
  const finalVenue = sanitizeLabel(venue || heuristics.venue || '');
  if (finalVenue) {
    return `${finalTitle} - published in ${finalVenue}`;
  }
  return `${finalTitle} - published in unknown venue`;
}

function fallbackPaperLabel(fileName: string, paperText: string): string {
  return buildPaperLabel(fileName, paperText);
}

function createOpenAISummarizer(apiKey: string, model: string): Summarizer {
  const client = new OpenAI({ apiKey });

  return async ({ fileName, paperText }) => {
    const response = await client.responses.create({
      model,
      input: [
        {
          role: 'system',
          content:
            'You summarize research papers for practitioners in Slack. Be accurate, concrete, and concise. If uncertain, state uncertainty clearly.',
        },
        {
          role: 'user',
          content: `Summarize this research paper for a Slack audience.\n\nPaper file: ${fileName}\n\nOutput requirements:\n- Target 160-220 words total.\n- Use exactly this structure:\n\n*Contribution*\n- ...\n\n*Method*\n- ...\n\n*Results*\n- ...\n\n*Takeaway*\n- ...\n\n- No extra sections.\n- 2 bullets per section.\n\nPaper text:\n${truncateForModel(paperText)}`,
        },
      ],
      max_output_tokens: 520,
    });

    const output = extractResponseText(response);
    if (!output) {
      throw new Error('OpenAI returned an empty response.');
    }
    return formatSummaryForSlack(output);
  };
}

function createOpenAIMetadataExtractor(apiKey: string, model: string): MetadataExtractor {
  const client = new OpenAI({ apiKey });

  return async ({ fileName, paperText }) => {
    const excerpt = truncateForModel(paperText, 8_000);
    const response = await client.responses.create({
      model,
      input: [
        {
          role: 'system',
          content:
            'Extract citation metadata from research paper text. The TITLE must be the actual paper title (e.g., "Attention Is All You Need"), typically before the author list. Return exactly two lines and nothing else: TITLE: <title> and VENUE: <journal_or_preprint_or_unknown>.',
        },
        {
          role: 'user',
          content: `File: ${fileName}\n\nText excerpt:\n${excerpt}`,
        },
      ],
      max_output_tokens: 120,
    });

    const output = extractResponseText(response) || normalizeMessageText((response as { output?: unknown }).output).trim();
    const titleMatch = output.match(/^\s*TITLE:\s*(.+)$/im);
    const venueMatch = output.match(/^\s*VENUE:\s*(.+)$/im);

    const title = sanitizeLabel(titleMatch?.[1] ?? '');
    const venue = sanitizeLabel(venueMatch?.[1] ?? '');
    return buildPaperLabel(fileName, paperText, title, venue.toLowerCase() === 'unknown' ? undefined : venue);
  };
}

function createOpenAIClassifier(apiKey: string, model: string): Classifier {
  const client = new OpenAI({ apiKey });

  return async ({ fileName, paperText }) => {
    const excerpt = truncateForModel(paperText, 12_000);
    const response = await client.responses.create({
      model,
      input: [
        {
          role: 'system',
          content:
            'Classify whether the provided text is likely a research paper. Respond with exactly YES or NO only.',
        },
        {
          role: 'user',
          content: `File: ${fileName}\n\nText excerpt:\n${excerpt}`,
        },
      ],
      max_output_tokens: 32,
    });

    const raw = (extractResponseText(response) || normalizeMessageText((response as { output?: unknown }).output))
      .trim()
      .toUpperCase();

    if (raw.includes('YES')) return true;
    if (raw.includes('NO')) return false;
    throw new Error(`Unexpected classifier output: ${raw || '[empty]'}`);
  };
}

export function createPaperWorkflow(options: CreatePaperWorkflowOptions): PaperWorkflow {
  const summarizer =
    options.summarizer ??
    (options.openAIApiKey ? createOpenAISummarizer(options.openAIApiKey, options.summaryModel) : null);

  const classifier =
    options.classifier ??
    (options.openAIApiKey ? createOpenAIClassifier(options.openAIApiKey, options.classifierModel) : null);
  const metadataExtractor =
    options.metadataExtractor ??
    (options.openAIApiKey ? createOpenAIMetadataExtractor(options.openAIApiKey, options.classifierModel) : null);

  const classifyGraph = new StateGraph(
    Annotation.Root({
      fileName: Annotation<string>,
      paperText: Annotation<string>,
      isPaper: withDefault<boolean | null>(null),
      skipReason: withDefault<'not_research_paper' | null>(null),
      errorMessage: withDefault<string | null>(null),
    }),
  )
    .addNode('detectPaper', async (state: ClassifyState) => {
      const heuristic = isLikelyResearchPaper(state.paperText);

      // Avoid false negatives on obvious papers and react quickly.
      if (heuristic) {
        return {
          isPaper: true,
          skipReason: null,
          errorMessage: null,
        };
      }

      if (!classifier) {
        return {
          isPaper: false,
          skipReason: 'not_research_paper',
          errorMessage: null,
        };
      }

      try {
        const modelResult = await classifier({
          fileName: state.fileName,
          paperText: state.paperText,
        });
        return {
          isPaper: modelResult,
          skipReason: modelResult ? null : 'not_research_paper',
          errorMessage: null,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Classifier failed';
        return {
          isPaper: heuristic,
          skipReason: heuristic ? null : 'not_research_paper',
          errorMessage: `classifier_fallback: ${message}`,
        };
      }
    })
    .addEdge(START, 'detectPaper')
    .compile();

  const summarizeGraph = new StateGraph(
    Annotation.Root({
      fileName: Annotation<string>,
      paperText: Annotation<string>,
      summary: withDefault<string | null>(null),
      paperLabel: withDefault<string | null>(null),
      skipReason: withDefault<'openai_not_configured' | 'summarization_failed' | null>(null),
      errorMessage: withDefault<string | null>(null),
    }),
  )
    .addNode('summarizePaper', async (state: SummaryState) => {
      if (!summarizer) {
        return {
          summary: null,
          paperLabel: fallbackPaperLabel(state.fileName, state.paperText),
          skipReason: 'openai_not_configured' as const,
          errorMessage: null,
        };
      }

      try {
        const [summary, extractedLabel] = await Promise.all([
          summarizer({
            fileName: state.fileName,
            paperText: state.paperText,
          }),
          (async () => {
            if (!metadataExtractor) {
              return fallbackPaperLabel(state.fileName, state.paperText);
            }
            try {
              return await metadataExtractor({
                fileName: state.fileName,
                paperText: state.paperText,
              });
            } catch {
              return fallbackPaperLabel(state.fileName, state.paperText);
            }
          })(),
        ]);

        return {
          summary,
          paperLabel: extractedLabel,
          skipReason: null,
          errorMessage: null,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown summarization error';
        return {
          summary: null,
          paperLabel: fallbackPaperLabel(state.fileName, state.paperText),
          skipReason: 'summarization_failed' as const,
          errorMessage: message,
        };
      }
    })
    .addEdge(START, 'summarizePaper')
    .compile();

  return {
    async classify(input: PaperWorkflowInput): Promise<PaperClassificationResult> {
      const result = (await classifyGraph.invoke({
        fileName: input.fileName,
        paperText: input.paperText,
      })) as ClassifyState;

      return {
        isPaper: result.isPaper === true,
        skipReason: result.skipReason ?? undefined,
        errorMessage: result.errorMessage ?? undefined,
      };
    },

    async summarize(input: PaperWorkflowInput): Promise<PaperSummaryResult> {
      const result = (await summarizeGraph.invoke({
        fileName: input.fileName,
        paperText: input.paperText,
      })) as SummaryState;

      return {
        summary: result.summary ?? undefined,
        paperLabel: result.paperLabel ?? undefined,
        skipReason: result.skipReason ?? undefined,
        errorMessage: result.errorMessage ?? undefined,
      };
    },

    async run(input: PaperWorkflowInput): Promise<PaperWorkflowResult> {
      const classify = await this.classify(input);
      if (!classify.isPaper) {
        return {
          isPaper: false,
          skipReason: 'not_research_paper',
          errorMessage: classify.errorMessage,
        };
      }

      const summarize = await this.summarize(input);
      return {
        isPaper: true,
        summary: summarize.summary,
        paperLabel: summarize.paperLabel,
        errorMessage: summarize.errorMessage ?? classify.errorMessage,
        skipReason: summarize.skipReason,
      };
    },
  };
}
