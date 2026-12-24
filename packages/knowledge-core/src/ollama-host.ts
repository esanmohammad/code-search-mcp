/**
 * `OLLAMA_HOST` follows Ollama's own convention: `host`, `host:port`, `:port`
 * or a URL, and often the address `ollama serve` binds (`0.0.0.0:11434`).
 */

const BIND_ALL = /^(?:https?:\/\/)?(?:0\.0\.0\.0|\[::\]|::|(?=:\d))(?::\d+)?\/?$/i;

/** True for a value naming only where `ollama serve` listens, not where to reach it. */
export const isBindAllOllamaHost = (value: string): boolean => BIND_ALL.test(value.trim());

/**
 * The client URL of an Ollama host value: `http://` and port 11434 when there
 * is no scheme, a bind-all host replaced by 127.0.0.1, no trailing slash. An
 * `http(s)://` URL otherwise stays as written.
 */
export function normalizeOllamaHost(value: string): string {
  let url = value.trim();
  if (!/^https?:\/\//i.test(url)) {
    const [, authority, path] = /^([^/]*)(.*)$/.exec(url)!;
    let host = authority || 'localhost';
    if (!host.startsWith('[') && host.split(':').length > 2) host = `[${host}]`; // bare IPv6
    if (host.startsWith(':')) host = `127.0.0.1${host}`;
    if (!/^(?:\[[^\]]*\]|[^:[]*):\d+$/.test(host)) host = `${host}:11434`;
    url = `http://${host}${path}`;
  }
  return url
    .replace(/^(https?:\/\/)(?:0\.0\.0\.0|\[::\])(?=[:/]|$)/i, (_, scheme: string) => `${scheme}127.0.0.1`)
    .replace(/\/+$/, '');
}
