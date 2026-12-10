import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { agyModelEffortArgs } from '../src/agent/external.js';

describe('agyModelEffortArgs', () => {
  it('omits --effort when model already embeds an effort suffix', () => {
    assert.deepEqual(
      agyModelEffortArgs('gemini-4-neon-high', 'medium'),
      ['--model', 'gemini-4-neon-high'],
    );
    assert.deepEqual(
      agyModelEffortArgs('claude-opus-5-5-medium', 'high'),
      ['--model', 'claude-opus-5-5-medium'],
    );
    assert.deepEqual(
      agyModelEffortArgs('gemini-4-hydrogen-xhigh', 'low'),
      ['--model', 'gemini-4-hydrogen-xhigh'],
    );
  });

  it('passes --effort when model does not embed an effort suffix or model is omitted', () => {
    assert.deepEqual(
      agyModelEffortArgs('gemini-pro-orchestrator-neon', 'medium'),
      ['--model', 'gemini-pro-orchestrator-neon', '--effort', 'medium'],
    );
    assert.deepEqual(
      agyModelEffortArgs(undefined, 'high'),
      ['--effort', 'high'],
    );
    assert.deepEqual(
      agyModelEffortArgs('gemini-4-neon-high', null),
      ['--model', 'gemini-4-neon-high'],
    );
  });
});
