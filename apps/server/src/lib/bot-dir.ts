/** Bot 在云电脑里的私有目录（必须和 sandbox/daemon.mjs 里的 botDirName 一致）。纯函数，没有任何依赖。 */
export const botDirName = (botId: string) => botId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
export const privateDirOf = (botId: string) => `/workspace/.bots/${botDirName(botId)}`;

/** 一个云电脑路径是不是在「别的 Bot」的私有目录里（或者是浏览器登录状态目录这类受保护的地方） */
export function isOthersPrivate(botId: string, normalizedPath: string): boolean {
  if (normalizedPath === '/workspace/.browser-profile' || normalizedPath.startsWith('/workspace/.browser-profile/')) return true;
  if (normalizedPath !== '/workspace/.bots' && !normalizedPath.startsWith('/workspace/.bots/')) return false;
  const mine = privateDirOf(botId);
  return !(normalizedPath === mine || normalizedPath.startsWith(`${mine}/`));
}
