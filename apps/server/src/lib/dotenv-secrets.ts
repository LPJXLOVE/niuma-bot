/** 读 .env 之后要抹掉的值（不依赖数据库，单元测试可以直接用；见 guard.ts） */

/** 这一步工具调用读的是不是 .env 这类配置文件（读文件的路径，或命令里提到了它） */
export function readsDotenv(tool: string, input: any): boolean {
  const isEnv = (p: string) => /(^|[\s/'"=])\.env(\.[\w-]+)?($|[\s'";|&)])/.test(p);
  if (typeof input?.path === 'string' && /(^|\/)\.env(\.[\w-]+)?$/.test(input.path)) return true;
  if (/bash$/i.test(tool) && typeof input?.command === 'string') return isEnv(input.command);
  return false;
}

const SENSITIVE_KEY = /SECRET|TOKEN|PASS|PWD|KEY|DSN|PRIVATE|CREDENTIAL|AUTH|COOKIE|SESSION|SIGNATURE|SALT/i;

/**
 * 从 .env 格式的文本里取出该抹掉的值：键名像密钥的（SECRET、TOKEN、KEY、DSN…），或者值是带账号密码的网址。
 * 读过 .env 之后这些值加进本次运行的抹除列表，模型就看不到明文，也就不会在回复里原样贴出来。
 */
export function dotenvSecrets(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (value.length < 6) continue;
    if (SENSITIVE_KEY.test(m[1]) || /^[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:[^\s/@]+@/i.test(value)) out.add(value);
  }
  return [...out];
}

/** 递归取出结果里的所有字符串 */
export function stringsIn(value: unknown, acc: string[] = []): string[] {
  if (typeof value === 'string') acc.push(value);
  else if (Array.isArray(value)) value.forEach((v) => stringsIn(v, acc));
  else if (value && typeof value === 'object' && !(value instanceof Uint8Array)) Object.values(value).forEach((v) => stringsIn(v, acc));
  return acc;
}
