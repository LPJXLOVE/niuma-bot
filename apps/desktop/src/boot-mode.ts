/**
 * 打开应用时先显示哪个页面。
 *
 * 带完整内置服务（Postgres + Redis + server + web）的安装包，第一次打开先让用户选：
 * 「在这台电脑上使用」还是「连接团队服务器」。选过之后记住（startMode），以后直接进对应的页面：
 * - 选了本机：走启动页，拉起内置服务，就绪后进网页
 * - 选了服务器：还没连上就停在连接页（不会悄悄启动本机服务），连上了就直接进服务器
 * 纯客户端安装包、源码仓库开发模式不显示选择页，也不走启动页。
 */
export type StartMode = 'local' | 'server' | null;

export interface StartupInput {
  /** 安装包里有 server、web，且当前平台的 Postgres、Redis 都打包了 */
  bundleComplete: boolean;
  /** 选了源码仓库、开发模式：由开发者自己用 docker compose 和 npm run dev */
  devRepo: boolean;
  serverUrl: string;
  localUrl: string;
  /** 首次打开时用户的选择；没选过是 null */
  startMode: StartMode;
}

/** 要不要走本机启动页（拉起内置服务） */
export function shouldBootLocal(opts: StartupInput): boolean {
  if (!opts.bundleComplete || opts.devRepo) return false;
  if (opts.serverUrl) return opts.serverUrl === opts.localUrl;
  return opts.startMode === 'local';
}

/** 要不要先显示「本机 / 连接服务器」选择页 */
export function needsWelcome(opts: StartupInput): boolean {
  return opts.bundleComplete && !opts.devRepo && !opts.serverUrl && opts.startMode === null;
}
