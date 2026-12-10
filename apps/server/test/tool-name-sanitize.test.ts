import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sanitizeMessageToolNames, sanitizeToolName } from '../src/agent/context.js';

describe('sanitizeToolName', () => {
  it('keeps valid tool names unchanged', () => {
    assert.equal(sanitizeToolName('browser_navigate'), 'browser_navigate');
    assert.equal(sanitizeToolName('DeferExecuteTool'), 'DeferExecuteTool');
    assert.equal(sanitizeToolName('read-file_2'), 'read-file_2');
  });

  it('extracts leading identifier from ACP human-readable tool titles', () => {
    assert.equal(
      sanitizeToolName('Read /Users/aiagent/workspace/openbot/data/agents/bot_x/.codebuddy/skills/skill-1/SKILL.md'),
      'Read',
    );
    assert.equal(sanitizeToolName('Bash: ls -la'), 'Bash');
  });

  it('normalizes non-ASCII or punctuation-only names safely', () => {
    assert.equal(sanitizeToolName('读取文件 /tmp/a.txt'), 'tmp_a_txt');
    assert.equal(sanitizeToolName('中文工具名'), 'tool');
    assert.ok(sanitizeToolName('a'.repeat(100)).length <= 64);
  });

  it('keeps paired tool-call and tool-result names identical', () => {
    const raw = 'Read /Users/aiagent/workspace/openbot/SKILL.md';
    const assistant = sanitizeMessageToolNames({
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: 'tc_1', toolName: raw, input: {} }],
    });
    const tool = sanitizeMessageToolNames({
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: 'tc_1', toolName: raw, output: { type: 'text', value: 'ok' } }],
    });
    assert.equal(assistant.content[0].toolName, 'Read');
    assert.equal(tool.content[0].toolName, 'Read');
  });
});
