/**
 * 把连接服务器时的底层错误翻译成用户能看懂、并且知道下一步该做什么的中文提示。
 * 窗口用的是 Chromium 网络栈，错误形如 `net::ERR_CERT_AUTHORITY_INVALID`；Node 的错误带 `code`（ENOTFOUND 等），两种都认。
 */
export function describeConnectError(err: unknown, url?: string): string {
  const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string } } | null;
  if (e?.name === 'AbortError') return '连接超时（8 秒）。服务器可能没有开机、地址不对，或网络被防火墙拦截。';
  const raw = [e?.message, e?.code, e?.cause?.code, e?.cause?.message].filter(Boolean).join(' ');
  const has = (...keys: string[]) => keys.some((k) => raw.includes(k));
  const host = (() => {
    try {
      return url ? new URL(url).host : '';
    } catch {
      return '';
    }
  })();

  if (has('ERR_CERT_AUTHORITY_INVALID', 'SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT', 'unable to get local issuer', 'self-signed', 'self signed')) {
    return '服务器的 HTTPS 证书不受信任（自签证书，或证书链不完整）。如果是公司内部服务器，请先在系统里安装并信任公司的根证书；如果是正式域名，请联系管理员检查证书。';
  }
  if (has('ERR_CERT_DATE_INVALID', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID')) {
    return '服务器的 HTTPS 证书已过期或尚未生效。请联系管理员续期证书，并检查本机时间是否正确。';
  }
  if (has('ERR_CERT_COMMON_NAME_INVALID', 'ALTNAME_INVALID', 'ERR_CERT_')) {
    return `服务器证书与地址${host ? `「${host}」` : ''}不匹配。请确认访问的是正确的域名，而不是 IP 或旧地址。`;
  }
  if (has('ERR_SSL_PROTOCOL_ERROR', 'ERR_SSL_VERSION', 'WRONG_VERSION_NUMBER', 'ERR_SSL_')) {
    return '无法建立 HTTPS 连接。这个地址可能只支持 http://（或反过来），请检查地址开头。';
  }
  if (has('ERR_NAME_NOT_RESOLVED', 'ENOTFOUND', 'EAI_AGAIN')) {
    return `找不到服务器${host ? `「${host}」` : ''}。请检查域名是否拼写正确；如果是内网地址，请确认已连接公司网络或 VPN。`;
  }
  if (has('ERR_CONNECTION_REFUSED', 'ECONNREFUSED')) {
    return '服务器拒绝了连接。请确认地址和端口正确，且服务器上的 Niuma Bot 正在运行。';
  }
  if (has('ERR_CONNECTION_TIMED_OUT', 'ERR_TIMED_OUT', 'ETIMEDOUT')) {
    return '连接超时。服务器可能没有开机，或被防火墙拦截；如果是内网地址，请确认已连接 VPN。';
  }
  if (has('ERR_INTERNET_DISCONNECTED', 'ERR_NETWORK_CHANGED', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_ADDRESS_UNREACHABLE')) {
    return '本机当前无法访问网络，请检查网络连接后重试。';
  }
  if (has('ERR_PROXY', 'ERR_TUNNEL_CONNECTION_FAILED')) {
    return '通过系统代理连接失败。请检查代理设置，或让管理员确认该地址允许经代理访问。';
  }
  if (has('ERR_CONNECTION_RESET', 'ERR_CONNECTION_CLOSED', 'ECONNRESET', 'ERR_EMPTY_RESPONSE')) {
    return '连接被服务器中断。地址可能不对（比如端口不是 Niuma Bot），或服务器前面的网关出了问题。';
  }
  return `无法连接到服务器：${(e?.message ?? '未知错误').replace(/^net::/, '')}`;
}

/** 能访问，但不是 Niuma Bot：典型是填成了别的网站、管理后台或旧地址 */
export function notNiumaBotMessage(status: number | null): string {
  return `这个地址${status ? `能访问（HTTP ${status}）` : '有响应'}，但不像是 Niuma Bot 服务器。请确认填的是在浏览器里打开 Niuma Bot 登录页的那个地址。`;
}
