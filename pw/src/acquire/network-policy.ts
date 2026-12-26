import { Deadline, ObxError } from "../runtime/deadline";

function checkHost(host: string, allowPrivate: boolean) {
  const name = host.toLowerCase().replace(/^\[|\]$|\.$/g, "");
  const mapped = /^::(?:ffff:)?([\da-f]+):([\da-f]+)$/.exec(name);
  if (mapped) {
    const a = parseInt(mapped[1], 16),
      b = parseInt(mapped[2], 16);
    return checkHost(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`, allowPrivate);
  }
  const ip = /^\d+\.\d+\.\d+\.\d+$/.test(name);
  const [a, b] = name.split(".").map(Number);
  const metadata =
    /^(?:metadata\.google\.internal|metadata\.goog|instance-data\.ec2\.internal|fd00:ec2::254|100\.100\.100\.200)$/.test(
      name,
    );
  const linkLocal =
    (ip && a === 169 && b === 254) || /^fe[89ab][\da-f]:/.test(name);
  if (metadata || linkLocal)
    throw new ObxError(
      "NETWORK_DENIED",
      "Link-local and metadata destinations are blocked",
    );
  if (allowPrivate) return;
  const local4 =
    ip &&
    (a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224);
  const local6 = /^(?:::($|1$|ffff:)|f[cd][\da-f]{2}:|ff[\da-f]{2}:)/.test(
    name,
  );
  if (local4 || local6 || /(^|\.)localhost$/.test(name))
    throw new ObxError("NETWORK_DENIED", "Private network access is disabled");
}

export function validateUrl(input: string | URL, allowPrivate = false) {
  const url = URL.parse(String(input));
  if (!url || !["http:", "https:"].includes(url.protocol))
    throw new ObxError("INVALID_URL", "Expected an HTTP or HTTPS URL");
  if (url.username || url.password)
    throw new ObxError("INVALID_URL", "Embedded credentials are forbidden");
  checkHost(url.hostname, allowPrivate);
  return url;
}

export async function resolveTarget(
  url: URL,
  allowPrivate: boolean,
  deadline: Deadline,
) {
  validateUrl(url, allowPrivate);
  if (url.hostname.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname))
    return url;
  const addresses = await deadline.run(() => Bun.dns.lookup(url.hostname));
  for (const { address } of addresses) checkHost(address, allowPrivate);
  const selected = addresses.find((a) => a.family === 4) ?? addresses[0];
  if (!selected) throw new ObxError("DNS_FAILED", "No address for host");
  const target = new URL(url);
  target.hostname =
    selected.family === 6 ? `[${selected.address}]` : selected.address;
  return target;
}

export interface HttpOptions {
  httpOnly?: boolean;
  allowPrivateNetwork?: boolean;
  headers?: HeadersInit;
  format?: "markdown" | "text" | "html" | "rawHtml" | "json";
  probeMarkdownSiblings?: boolean;
  preferHtml?: boolean;
  maxBytes?: number;
}

export async function followRedirects(
  input: URL,
  options: HttpOptions,
  deadline: Deadline,
  defaults: HeadersInit = {},
  sameOriginOnly = false,
) {
  let url = new URL(input);
  let custom = options.headers;
  for (let hop = 0; hop <= 10; hop++) {
    url.hash = "";
    const target = await resolveTarget(
      url,
      options.allowPrivateNetwork ?? false,
      deadline,
    );
    const headers = new Headers(defaults);
    new Headers(custom).forEach((v, k) => headers.set(k, v));
    // Pin the connection to a checked IP while retaining virtual host and TLS identity.
    headers.set("host", url.host);
    if (!headers.has("accept-encoding"))
      headers.set("accept-encoding", "gzip, br, deflate");
    const response = await fetch(target, {
      headers,
      signal: deadline.signal(),
      redirect: "manual",
      tls:
        target.hostname !== url.hostname
          ? { serverName: url.hostname }
          : undefined,
    });
    const location = response.headers.get("location");
    if (!location || ![301, 302, 303, 307, 308].includes(response.status))
      return { response, url, custom };
    await response.body?.cancel();
    const next = URL.parse(location, url);
    if (!next) throw new ObxError("INVALID_URL", "Invalid redirect");
    if (next.origin !== url.origin) {
      if (sameOriginOnly)
        throw new ObxError("NETWORK_DENIED", "Off-origin probe");
      custom = undefined;
    }
    url = next;
  }
  throw new ObxError("TOO_MANY_REDIRECTS", "More than 10 HTTP redirects");
}
