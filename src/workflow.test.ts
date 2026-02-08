import assert from 'node:assert/strict';
import test from 'node:test';
import { createPaperWorkflow } from './workflow.js';

const PAPER_TEXT = `
Abstract
Introduction
Method
Results
Discussion
Conclusion
References
${'data '.repeat(700)}
`;

test('workflow skips non-paper content', async () => {
  const workflow = createPaperWorkflow({
    summaryModel: 'gpt-5.2',
    classifierModel: 'gpt-5-nano',
    summarizer: async () => 'should not run',
  });

  const result = await workflow.run({
    fileName: 'notes.pdf',
    paperText: 'hello world',
  });

  assert.equal(result.isPaper, false);
  assert.equal(result.summary, undefined);
  assert.equal(result.skipReason, 'not_research_paper');
});

test('workflow marks openai as unconfigured when summarizer is absent', async () => {
  const workflow = createPaperWorkflow({
    summaryModel: 'gpt-5.2',
    classifierModel: 'gpt-5-nano',
  });

  const result = await workflow.run({
    fileName: 'paper.pdf',
    paperText: PAPER_TEXT,
  });

  assert.equal(result.isPaper, true);
  assert.equal(result.summary, undefined);
  assert.equal(result.skipReason, 'openai_not_configured');
});

test('workflow returns summary from summarizer', async () => {
  const workflow = createPaperWorkflow({
    summaryModel: 'gpt-5.2',
    classifierModel: 'gpt-5-nano',
    summarizer: async () => '## Contribution (why this matters)\n- test',
  });

  const result = await workflow.run({
    fileName: 'paper.pdf',
    paperText: PAPER_TEXT,
  });

  assert.equal(result.isPaper, true);
  assert.equal(result.summary, '## Contribution (why this matters)\n- test');
  assert.equal(result.skipReason, undefined);
});

test('workflow reports summarization failure without throwing', async () => {
  const workflow = createPaperWorkflow({
    summaryModel: 'gpt-5.2',
    classifierModel: 'gpt-5-nano',
    summarizer: async () => {
      throw new Error('failed');
    },
  });

  const result = await workflow.run({
    fileName: 'paper.pdf',
    paperText: PAPER_TEXT,
  });

  assert.equal(result.isPaper, true);
  assert.equal(result.summary, undefined);
  assert.equal(result.skipReason, 'summarization_failed');
  assert.equal(typeof result.errorMessage, 'string');
});
