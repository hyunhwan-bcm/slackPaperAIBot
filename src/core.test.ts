import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractShareContext,
  isAlreadyReactedError,
  isLikelyResearchPaper,
  isPdf,
  truncateForModel,
  type SlackFileLike,
} from './core.js';

test('isPdf returns true for PDF indicators', () => {
  assert.equal(isPdf({ mimetype: 'application/pdf' }), true);
  assert.equal(isPdf({ filetype: 'pdf' }), true);
  assert.equal(isPdf({ name: 'paper.PDF' }), true);
});

test('isPdf returns false for non-PDF', () => {
  assert.equal(isPdf({ mimetype: 'text/plain', name: 'notes.txt' }), false);
});

test('isLikelyResearchPaper returns true for long text with section signals', () => {
  const longBody = 'lorem ipsum '.repeat(300);
  const text = `
    Abstract
    Introduction
    Method
    Results
    References
    ${longBody}
  `;
  assert.equal(isLikelyResearchPaper(text), true);
});

test('isLikelyResearchPaper returns false for short text', () => {
  const text = 'Abstract Introduction Method Results References';
  assert.equal(isLikelyResearchPaper(text), false);
});

test('truncateForModel preserves short text and truncates long text', () => {
  assert.equal(truncateForModel('abc', 10), 'abc');
  const out = truncateForModel('x'.repeat(15), 10);
  assert.equal(out, `${'x'.repeat(10)}\n\n[Truncated due to size]`);
});

test('extractShareContext picks newest share in preferred channel', () => {
  const file: SlackFileLike = {
    shares: {
      public: {
        C1: [{ ts: '10.1' }, { ts: '20.1', thread_ts: '20.0' }],
        C2: [{ ts: '999.1' }],
      },
    },
  };

  const context = extractShareContext(file, 'C1');
  assert.deepEqual(context, {
    channel: 'C1',
    messageTs: '20.1',
    threadTs: '20.0',
  });
});

test('extractShareContext falls back to private shares', () => {
  const file: SlackFileLike = {
    shares: {
      private: {
        G1: [{ ts: '33.0' }],
      },
    },
  };

  const context = extractShareContext(file);
  assert.deepEqual(context, {
    channel: 'G1',
    messageTs: '33.0',
    threadTs: '33.0',
  });
});

test('isAlreadyReactedError detects Slack already_reacted platform errors', () => {
  assert.equal(
    isAlreadyReactedError({
      code: 'slack_webapi_platform_error',
      data: { error: 'already_reacted' },
    }),
    true,
  );
  assert.equal(
    isAlreadyReactedError({
      code: 'slack_webapi_platform_error',
      data: { error: 'invalid_auth' },
    }),
    false,
  );
  assert.equal(isAlreadyReactedError(new Error('oops')), false);
});
