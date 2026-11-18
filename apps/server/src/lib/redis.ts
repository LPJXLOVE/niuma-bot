import { Redis } from 'ioredis';
import { config } from '../config.js';

export const createRedis = () => new Redis(config.redisUrl, { maxRetriesPerRequest: null });
/**
 * 全局共用的连接：第一次用到时才连接（lazyConnect）。导入这个模块不会再建立连接，
 * 所以只想用某个纯函数的代码（比如单元测试导入 builtin.ts）不会因为一个开着的连接而退不出来。
 * 它不是 BullMQ 的连接（BullMQ 用的是 createRedis() 新建的）。
 */
export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null, lazyConnect: true });
