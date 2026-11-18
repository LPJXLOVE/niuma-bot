import './unit-env.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { describeResource, normalizeResources, resourcesConflict } from '../src/lib/collab.js';
import { redis } from '../src/lib/redis.js';

after(() => { redis.disconnect(); });

test('资源声明：整理、去重、排序；none 和空的忽略', () => {
  assert.deepEqual(normalizeResources(['browser', 'BROWSER', ' browser ']), ['browser']);
  assert.deepEqual(normalizeResources(['workspace:/workspace/b', 'workspace:a', 'browser']), ['browser', 'workspace:/workspace/a', 'workspace:/workspace/b']);
  assert.deepEqual(normalizeResources(['none', '', undefined as any]), []);
  assert.deepEqual(normalizeResources(undefined), []);
  assert.deepEqual(normalizeResources(['workspace:/workspace/a//b/../c/']), ['workspace:/workspace/a/c']);
});

test('资源声明：写法不对、跳出 /workspace、私有目录、数量太多都报错（错误信息给模型看）', () => {
  assert.throws(() => normalizeResources(['printer']), /写法不对/);
  assert.throws(() => normalizeResources(['workspace:/etc']), /必须在 \/workspace 里/);
  assert.throws(() => normalizeResources(['workspace:/workspace/../etc']), /必须在 \/workspace 里/);
  assert.throws(() => normalizeResources(['workspace:/workspace/.bots/bot_x']), /私有目录/);
  assert.throws(() => normalizeResources(['workspace:/workspace/.browser-profile']), /私有目录/);
  assert.throws(() => normalizeResources(['browser', ...Array.from({ length: 5 }, (_, i) => `workspace:/workspace/d${i}`)]), /最多声明 5 个/);
});

test('冲突：同是 browser；目录相同或一个是另一个的上级；兄弟目录不冲突', () => {
  assert.equal(resourcesConflict(['browser'], ['browser']), 'browser');
  assert.equal(resourcesConflict(['browser'], ['workspace:/workspace/a']), null);
  assert.ok(resourcesConflict(['workspace:/workspace/a'], ['workspace:/workspace/a']));
  assert.ok(resourcesConflict(['workspace:/workspace/a'], ['workspace:/workspace/a/b']), '上级和下级冲突');
  assert.ok(resourcesConflict(['workspace:/workspace/a/b'], ['workspace:/workspace/a']), '下级和上级冲突');
  assert.equal(resourcesConflict(['workspace:/workspace/a'], ['workspace:/workspace/b']), null);
  assert.equal(resourcesConflict(['workspace:/workspace/app'], ['workspace:/workspace/app2']), null, '只是前缀相同不算冲突');
  assert.ok(resourcesConflict(['workspace:/workspace'], ['workspace:/workspace/x/y']), '整个工作区和任何目录冲突');
  assert.equal(resourcesConflict([], ['browser']), null);
  assert.equal(describeResource('browser'), '浏览器');
  assert.match(describeResource('workspace:/workspace/a'), /目录 \/workspace\/a/);
});
