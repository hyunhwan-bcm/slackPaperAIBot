export type SlackShare = {
  ts?: string;
  thread_ts?: string;
};

export type SlackFileLike = {
  id?: string;
  name?: string;
  mimetype?: string;
  filetype?: string;
  url_private_download?: string;
  shares?: {
    public?: Record<string, SlackShare[]>;
    private?: Record<string, SlackShare[]>;
  };
};

export type ShareContext = {
  channel: string;
  messageTs: string;
  threadTs?: string;
};

export function isPdf(file: SlackFileLike): boolean {
  return (
    file.mimetype === 'application/pdf' ||
    file.filetype === 'pdf' ||
    file.name?.toLowerCase().endsWith('.pdf') === true
  );
}

export function isLikelyResearchPaper(text: string): boolean {
  const normalized = text.toLowerCase();

  const signals = [
    /\babstract\b/,
    /\bintroduction\b/,
    /\bmethod(?:s|ology)?\b/,
    /\bexperiment(?:s|al)?\b/,
    /\bresults?\b/,
    /\bdiscussion\b/,
    /\bconclusion\b/,
    /\breferences\b/,
    /\bdoi\b/,
    /\barxiv\b/,
  ];

  let score = 0;
  for (const signal of signals) {
    if (signal.test(normalized)) score += 1;
  }

  const hasReasonableLength = normalized.length > 2500;
  const hasSectionDensity = score >= 4;

  return hasReasonableLength && hasSectionDensity;
}

export function truncateForModel(text: string, maxChars = 120_000): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[Truncated due to size]`;
}

function parseTs(ts?: string): number {
  if (!ts) return Number.NEGATIVE_INFINITY;
  const numeric = Number(ts);
  return Number.isFinite(numeric) ? numeric : Number.NEGATIVE_INFINITY;
}

function newestShare(shares: SlackShare[] | undefined): SlackShare | undefined {
  if (!shares || shares.length === 0) return undefined;
  return shares.reduce((latest, current) => {
    if (!latest) return current;
    return parseTs(current.ts) > parseTs(latest.ts) ? current : latest;
  }, shares[0]);
}

export function extractShareContext(file: SlackFileLike, preferredChannel?: string): ShareContext | null {
  const publicShares = file.shares?.public ?? {};
  const privateShares = file.shares?.private ?? {};

  const candidateChannels = new Set<string>();

  if (preferredChannel) {
    candidateChannels.add(preferredChannel);
  }

  for (const channelId of Object.keys(publicShares)) {
    candidateChannels.add(channelId);
  }

  for (const channelId of Object.keys(privateShares)) {
    candidateChannels.add(channelId);
  }

  for (const channelId of candidateChannels) {
    const publicShare = newestShare(publicShares[channelId]);
    if (publicShare?.ts) {
      return {
        channel: channelId,
        messageTs: publicShare.ts,
        threadTs: publicShare.thread_ts ?? publicShare.ts,
      };
    }

    const privateShare = newestShare(privateShares[channelId]);
    if (privateShare?.ts) {
      return {
        channel: channelId,
        messageTs: privateShare.ts,
        threadTs: privateShare.thread_ts ?? privateShare.ts,
      };
    }
  }

  return null;
}

export function isAlreadyReactedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const maybeError = error as {
    code?: string;
    data?: { error?: string };
  };
  return maybeError.code === 'slack_webapi_platform_error' && maybeError.data?.error === 'already_reacted';
}
