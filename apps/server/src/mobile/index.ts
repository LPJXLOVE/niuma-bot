import { and, asc, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import type { MobileDeviceMeta } from '../db/schema.js';
import { newId } from '../lib/id.js';
import { AdbPortalDriver, adbAvailable, connectRemoteAdb, discoverAdbDevices, pairWirelessAdb } from './adb.js';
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
  if (device.driver === 'adb') return new AdbPortalDriver(device.serial, { hardwareSerial: device.meta?.hardwareSerial });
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
  input: {
    deviceId?: string;
    name: string;
    serial: string;
    driver?: 'adb' | 'wda' | 'cloud';
    os?: 'android' | 'ios';
    meta?: MobileDeviceMeta;
  },
): Promise<MobileDeviceRow> {
  const serial = input.serial.trim();
  const os = input.os ?? (input.driver === 'wda' ? 'ios' : 'android');
  const driver = input.driver ?? (os === 'ios' ? 'wda' : 'adb');
  if (driver === 'adb' && serial.includes(':')) {
    await connectRemoteAdb(serial);
  }

  // 1. 指定了 deviceId（重新配对原地更新）
  if (input.deviceId) {
    const target = await getTeamMobileDevice(teamId, input.deviceId);
    if (target) {
      const [updated] = await db
        .update(schema.mobileDevices)
        .set({
          serial,
          ...(input.name.trim() ? { name: input.name.trim() } : {}),
          driver,
          os,
          meta: { ...(target.meta ?? {}), ...(input.meta ?? {}) },
          updatedAt: new Date(),
        })
        .where(eq(schema.mobileDevices.id, target.id))
        .returning();
      return updated;
    }
  }

  // 2. 按相同 serial 判重，或按永久硬件号 hardwareSerial 判重（避免无线换端口/换 IP 产生重复设备）
  const teamDevices = await listTeamMobileDevices(teamId);
  const existing =
    teamDevices.find((d) => d.serial === serial) ??
    (input.meta?.hardwareSerial
      ? teamDevices.find((d) => d.os === os && d.meta?.hardwareSerial === input.meta?.hardwareSerial)
      : undefined);

  if (existing) {
    const [updated] = await db
      .update(schema.mobileDevices)
      .set({
        serial,
        name: input.name.trim() || existing.name,
        driver,
        os,
        meta: { ...(existing.meta ?? {}), ...(input.meta ?? {}) },
        updatedAt: new Date(),
      })
      .where(eq(schema.mobileDevices.id, existing.id))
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
      hardwareSerial: st.hardwareSerial ?? device.meta?.hardwareSerial,
      androidVersion: st.androidVersion ?? device.meta?.androidVersion,
      width: st.width ?? device.meta?.width,
      height: st.height ?? device.meta?.height,
      portalInstalled: st.portalInstalled,
      portalEnabled: st.portalEnabled,
    };
    const healedSerial = st.resolvedSerial && st.resolvedSerial !== device.serial ? st.resolvedSerial : undefined;
    await db
      .update(schema.mobileDevices)
      .set({
        ...(healedSerial ? { serial: healedSerial } : {}),
        meta: nextMeta,
        updatedAt: new Date(),
      })
      .where(eq(schema.mobileDevices.id, device.id))
      .catch(async () => {
        // 如果新 serial 与同团队另一条记录冲突，至少保底更新 meta
        await db
          .update(schema.mobileDevices)
          .set({ meta: nextMeta, updatedAt: new Date() })
          .where(eq(schema.mobileDevices.id, device.id))
          .catch(() => {});
      });
  }
  return st;
}

export { adbAvailable, connectRemoteAdb, discoverAdbDevices, discoverIosDevices, iosToolchainAvailable, pairWirelessAdb };
export type { MobileDeviceStatus, MobileDriver, MobileElement, MobileSnapshot };
