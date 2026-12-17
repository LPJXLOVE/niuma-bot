import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { MOCK_LLM } from './env.js';
import { addMember, Client, newTeam } from './helpers.js';

describe('跨团队一键导入 API 配置（双向管理员权限）', () => {
  let ownerSrc: Client;
  let ownerDst: Client;
  let srcTeamId: string;
  let dstTeamId: string;
  let srcProviderId: string;

  before(async () => {
    ({ c: ownerSrc, teamId: srcTeamId } = await newTeam('导入源团队'));
    ({ c: ownerDst, teamId: dstTeamId } = await newTeam('导入目标团队'));

    const p = await ownerSrc.ok<{ id: string }>('POST', '/api/providers', {
      name: '源团队中转',
      kind: 'openai-compatible',
      baseUrl: MOCK_LLM,
      apiKey: 'sk-source-secret-key',
      models: ['mock-1', 'mock-2'],
      imageModels: ['mock-img-1'],
      imagePriceUsd: 0.05,
    });
    srcProviderId = p.id;

    await ownerSrc.ok('PUT', '/api/settings/web-search', {
      provider: 'tavily',
      enabled: true,
      apiKey: 'tvly-source-secret',
    });
  });

  it('仅在目标团队是管理员、源团队是普通成员时不能看到也不能导入', async () => {
    const email = `member-src-${Date.now()}@test.local`;
    const member = await addMember(ownerSrc, srcTeamId, email, 'member');

    // 该用户在自己新建的目标团队是 owner
    const personal = await member.ok<{ id: string }>('POST', '/api/teams', { name: '个人团队' });
    assert.ok(personal.id);

    const sources = await member.ok<any[]>('GET', '/api/providers/import-sources');
    assert.ok(!sources.some((s) => s.teamId === srcTeamId), '源团队为普通成员时不应出现在可导入来源中');

    const denied = await member.post('/api/providers/import', {
      sourceTeamId: srcTeamId,
      providerIds: [srcProviderId],
      includeWebSearch: true,
    });
    assert.equal(denied.status, 403);
  });

  it('仅在源团队是管理员、目标团队是普通成员时不能导入也不能直接修改服务商', async () => {
    const email = `admin-src-${Date.now()}@test.local`;
    const user = await addMember(ownerSrc, srcTeamId, email, 'admin');

    // 把同一个账号以普通 member 身份加入目标团队
    await ownerDst.ok('POST', '/api/teams/current/members', { email, password: 'member-pass-123', role: 'member' });
    await user.ok('POST', '/api/teams/switch', { teamId: dstTeamId });

    assert.equal((await user.get('/api/providers/import-sources')).status, 403);
    assert.equal(
      (
        await user.post('/api/providers/import', {
          sourceTeamId: srcTeamId,
          providerIds: [srcProviderId],
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await user.post('/api/providers', {
          name: '越权添加',
          kind: 'openai-compatible',
          baseUrl: MOCK_LLM,
          apiKey: 'sk-x',
          models: ['mock-1'],
        })
      ).status,
      403,
    );
  });

  it('两边均为管理员时可预览并导入服务商（含生图）与联网搜索，且记录双边审计日志', async () => {
    const email = `both-admin-${Date.now()}@test.local`;
    const admin = await addMember(ownerSrc, srcTeamId, email, 'admin');
    await ownerDst.ok('POST', '/api/teams/current/members', { email, password: 'member-pass-123', role: 'admin' });
    await admin.ok('POST', '/api/teams/switch', { teamId: dstTeamId });

    const sources = await admin.ok<any[]>('GET', '/api/providers/import-sources');
    const src = sources.find((s) => s.teamId === srcTeamId);
    assert.ok(src, '应能看到同为管理员的源团队');
    assert.equal(src.providers.length, 1);
    assert.equal(src.providers[0].id, srcProviderId);
    assert.equal(src.providers[0].conflict, false);
    assert.equal(src.providers[0].modelsCount, 2);
    assert.equal(src.providers[0].imageModelsCount, 1);
    assert.equal(src.webSearch.configured, true);
    assert.equal(src.webSearch.conflict, false);

    const res = await admin.ok<any>('POST', '/api/providers/import', {
      sourceTeamId: srcTeamId,
      providerIds: [srcProviderId],
      includeWebSearch: true,
      onConflict: 'skip',
    });
    assert.deepEqual(res, { imported: 1, overwritten: 0, skipped: 0, webSearch: 'imported' });

    const dstProviders = await admin.ok<any[]>('GET', '/api/providers');
    assert.equal(dstProviders.length, 1);
    assert.equal(dstProviders[0].name, '源团队中转');
    assert.deepEqual(dstProviders[0].models, ['mock-1', 'mock-2']);
    assert.deepEqual(dstProviders[0].imageModels, ['mock-img-1']);
    assert.equal(dstProviders[0].imagePriceUsd, 0.05);
    assert.ok(dstProviders[0].apiKeyMasked, 'API Key 已加密复制');

    // 验证复制后的 API Key 可实际调用模型测试接口
    const testRes = await admin.ok<any>('POST', `/api/providers/${dstProviders[0].id}/test`, { modelId: 'mock-1' });
    assert.equal(testRes.ok, true);

    const dstWs = await admin.ok<any>('GET', '/api/settings/web-search');
    assert.equal(dstWs.configured, true);
    assert.equal(dstWs.enabled, true);

    // 冲突策略：默认 skip
    const skipRes = await admin.ok<any>('POST', '/api/providers/import', {
      sourceTeamId: srcTeamId,
      providerIds: [srcProviderId],
      includeWebSearch: true,
      onConflict: 'skip',
    });
    assert.deepEqual(skipRes, { imported: 0, overwritten: 0, skipped: 1, webSearch: 'skipped' });

    // 冲突策略：overwrite
    await ownerSrc.ok('PATCH', `/api/providers/${srcProviderId}`, { models: ['mock-1', 'mock-2', 'mock-3'] });
    const overwriteRes = await admin.ok<any>('POST', '/api/providers/import', {
      sourceTeamId: srcTeamId,
      providerIds: [srcProviderId],
      includeWebSearch: true,
      onConflict: 'overwrite',
    });
    assert.deepEqual(overwriteRes, { imported: 0, overwritten: 1, skipped: 0, webSearch: 'overwritten' });
    const afterOverwrite = await admin.ok<any[]>('GET', '/api/providers');
    assert.deepEqual(afterOverwrite[0].models, ['mock-1', 'mock-2', 'mock-3']);

    // 双边审计日志
    const dstAudit = await ownerDst.ok<{ items: any[] }>('GET', '/api/audit?limit=50');
    assert.ok(dstAudit.items.some((a) => a.action === 'provider.import' && a.targetId === srcTeamId), '目标团队应记录 provider.import 审计');

    const srcAudit = await ownerSrc.ok<{ items: any[] }>('GET', '/api/audit?limit=50');
    assert.ok(srcAudit.items.some((a) => a.action === 'provider.export' && a.targetId === dstTeamId), '源团队应记录 provider.export 审计');
  });
});
