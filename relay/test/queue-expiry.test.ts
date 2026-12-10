import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DeviceRelay, QUEUE_TTL } from '../src/device-relay.js';
import type { Env } from '../src/util.js';

test('offline webhook payloads expire in order without a reconnect', async (t) => {
  const start = Date.UTC(2026, 11, 1);
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let alarmAt = 0;
  const ctx = {
    getWebSockets: () => [],
    storage: {
      setAlarm: async (time: number) => { alarmAt = time; },
      sql: {
        exec: (sql: string, ...args: Parameters<ReturnType<DatabaseSync['prepare']>['all']>) => {
          const stmt = db.prepare(sql);
          if (!stmt.columns().length) {
            stmt.run(...args);
            return;
          }
          const rows = stmt.all(...args);
          return { one: () => rows[0], toArray: () => rows };
        },
      },
    },
  } as unknown as DurableObjectState;
  const relay = new DeviceRelay(ctx, {} as Env);
  const post = (route: string, body?: object) => relay.fetch(new Request(`https://relay.internal/${route}`, {
    method: 'POST', body: body && JSON.stringify(body),
  }));
  await post('__activate');
  const enqueue = (id: string) => post('__hook', {
    id, method: 'POST', path: '/api/webhooks/routines/test', headers: {}, bodyB64: 'e30=',
  });
  const queued = () => db.prepare('SELECT id FROM queue ORDER BY seq').all().map((row) => row.id);

  assert.equal((await enqueue('first')).status, 202);
  assert.equal(alarmAt, start + QUEUE_TTL);
  t.mock.timers.setTime(start + 1000);
  assert.equal((await enqueue('second')).status, 202);
  assert.equal(alarmAt, start + QUEUE_TTL);

  t.mock.timers.setTime(alarmAt);
  await relay.alarm();
  assert.deepEqual(queued(), ['second']);
  assert.equal(alarmAt, start + QUEUE_TTL + 1000);

  t.mock.timers.setTime(alarmAt);
  await relay.alarm();
  assert.deepEqual(queued(), []);
});
