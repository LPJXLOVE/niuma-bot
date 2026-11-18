/**
 * 单元测试里要导入会连 Redis / 数据库的模块（只用其中的纯函数）时，第一个导入这个文件：
 * 补上配置模块要求的环境变量，并指向测试用的 Redis 库（不碰开发数据）。
 */
process.env.SECRET_KEY ??= 'test-secret-key-0123456789abcdef';
process.env.REDIS_URL ??= 'redis://localhost:6380/1';
process.env.DATABASE_URL ??= 'postgres://openbot:openbot@localhost:5433/openbot_test';
