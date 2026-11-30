// electron-builder afterPack：内置的 Postgres / Redis 是按 CPU 架构编译的，安装包的目标架构必须和打包时的机器一致。
// 比如在 Apple 芯片的 Mac 上执行 `electron-builder --mac --x64`，会把 arm64 的数据库装进 Intel 版，用户打开就启动失败。
const fs = require('node:fs');
const path = require('node:path');

// electron-builder 的 Arch 枚举
const ARCH = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' };

exports.default = async function checkBundleArch(context) {
  const bundleDir = path.resolve(__dirname, '..', 'bundle');
  const marker = path.join(bundleDir, '.arch');
  if (!fs.existsSync(marker)) return; // 纯客户端：不含按架构编译的程序
  const built = fs.readFileSync(marker, 'utf8').trim();
  const platform = context.electronPlatformName;
  const arch = ARCH[context.arch] ?? String(context.arch);
  const target = `${platform}-${arch}`;
  if (built !== target) {
    throw new Error(
      `内置服务是在 ${built} 上打包的，但这次要生成 ${target} 的安装包。` +
        '内置的 Postgres / Redis 只能在同平台、同架构的机器上打包；请在对应的机器上构建，或加 NIUMA_BUNDLE_THIN=1 打纯客户端。',
    );
  }
};
