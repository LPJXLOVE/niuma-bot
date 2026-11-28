import { and, asc, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import type { MobileDeviceMeta } from '../db/schema.js';
import { newId } from '../lib/id.js';
import { AdbPortalDriver, adbAvailable, connectRemoteAdb, discoverAdbDevices } from './adb.js';
import { WdaIosDriver, discoverIosDevices, iosToolchainAvailable } from './ios.js';
import type { MobileDeviceStatus, MobileDriver, MobileElement, MobileSnapshot } from './types.js';

export type MobileDeviceRow = typeof schema.mobileDevices.$inferSelect;

/** 每个设备最近一次快照的元素索引缓存（用于按 ref 点击，以及审批策略识别按钮文字） */
const snapshotElementCache = new Map<string, Map<number, MobileElement>>();

export function rememberMobileSnapshot(deviceId: string, snap: MobileSnapshot) {
  const m = new Map<number, MobileElement>();
  for (const el of snap.elements) m.set(el.ref, el);
  snapshotElementCache.set(deviceId, m);
}

export function getCachedMobileElement(deviceId: string, ref: number): MobileElement | undefined {
  return snapshotElementCache.get(deviceId)?.get(ref);
}

export function createMobileDriver(device: Pick<MobileDeviceRow, 'driver' | 'os' | 'serial' | 'meta'>): MobileDriver {
  if (device.driver === 'wda' || device.os === 'ios') {
    return new WdaIosDriver(device.serial, device.meta?.wdaUrl);
  }
  if (device.driver === 'adb') return new AdbPortalDriver(device.serial);
  throw new Error(`暂不支持的手机驱动类型：${device.driver}`);
}

export async function listTeamMobileDevices(teamId: string): Promise<MobileDeviceRow[]> {
  return db
    .select()
    .from(schema.mobileDevices)
    .where(eq(schema.mobileDevices.teamId, teamId))
    .orderBy(asc(schema.mobileDevices.createdAt));
}

export async function getTeamMobileDevice(teamId: string, deviceId: string): Promise<MobileDeviceRow | null> {
  const [row] = await db
    .select()
    .from(schema.mobileDevices)
    .where(and(eq(schema.mobileDevices.id, deviceId), eq(schema.mobileDevices.teamId, teamId)));
  return row ?? null;
}

/** 按设备 ID 或 Bot 配置解析目标手机；未指定时取团队第一台 */
export async function resolveMobileDevice(
  teamId: string,
  opts?: { deviceId?: string | null; botDeviceId?: string | null },
): Promise<MobileDeviceRow> {
  const targetId = opts?.deviceId || opts?.botDeviceId;
  if (targetId) {
    const found = await getTeamMobileDevice(teamId, targetId);
    if (found) return found;
  }
  const all = await listTeamMobileDevices(teamId);
  if (all.length) return all[0];
  throw new Error('当前团队还没有配置手机设备。请先在「设置 → 手机设备」中连接或添加一台 Android 真机/云真机。');
}

export async function registerMobileDevice(
  teamId: string,
  input: { name: string; serial: string; driver?: 'adb' | 'wda' | 'cloud'; os?: 'android' | 'ios'; meta?: MobileDeviceMeta },
): Promise<MobileDeviceRow> {
  const serial = input.serial.trim();
  const os = input.os ?? (input.driver === 'wda' ? 'ios' : 'android');
  const driver = input.driver ?? (os === 'ios' ? 'wda' : 'adb');
  if (driver === 'adb' && serial.includes(':')) {
    await connectRemoteAdb(serial);
  }
  const existing = await db
    .select()
    .from(schema.mobileDevices)
    .where(and(eq(schema.mobileDevices.teamId, teamId), eq(schema.mobileDevices.serial, serial)));
  if (existing[0]) {
    const [updated] = await db
      .update(schema.mobileDevices)
      .set({
        name: input.name.trim(),
        driver,
        os,
        meta: { ...(existing[0].meta ?? {}), ...(input.meta ?? {}) },
        updatedAt: new Date(),
      })
      .where(eq(schema.mobileDevices.id, existing[0].id))
      .returning();
    return updated;
  }
  const [created] = await db
    .insert(schema.mobileDevices)
    .values({
      id: newId('mob'),
      teamId,
      name: input.name.trim(),
      driver,
      os,
      serial,
      meta: input.meta ?? {},
    })
    .returning();
  return created;
}

export async function deleteMobileDevice(teamId: string, deviceId: string) {
  await db
    .delete(schema.mobileDevices)
    .where(and(eq(schema.mobileDevices.id, deviceId), eq(schema.mobileDevices.teamId, teamId)));
  snapshotElementCache.delete(deviceId);
}

export async function probeMobileDevice(device: MobileDeviceRow): Promise<MobileDeviceStatus> {
  const driver = createMobileDriver(device);
  const st = await driver.status();
  if (st.online) {
    const nextMeta: MobileDeviceMeta = {
      ...(device.meta ?? {}),
      model: st.model ?? device.meta?.model,
      androidVersion: st.androidVersion ?? device.meta?.androidVersion,
      width: st.width ?? device.meta?.width,
      height: st.height ?? device.meta?.height,
      portalInstalled: st.portalInstalled,
      portalEnabled: st.portalEnabled,
    };
    await db
      .update(schema.mobileDevices)
      .set({ meta: nextMeta, updatedAt: new Date() })
      .where(eq(schema.mobileDevices.id, device.id))
      .catch(() => {});
  }
  return st;
}

export { adbAvailable, connectRemoteAdb, discoverAdbDevices, discoverIosDevices, iosToolchainAvailable };
export type { MobileDeviceStatus, MobileDriver, MobileElement, MobileSnapshot };
