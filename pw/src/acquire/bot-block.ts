export function isCloudflareChallenge(status: number, headers: Headers) {
  return (
    status === 403 &&
    headers.get("cf-mitigated")?.trim().toLowerCase() === "challenge"
  );
}

export function isBotBlock(html: string) {
  return /cf-chl-|cf-turnstile|__cf_chl|\/cdn-cgi\/challenge-platform|challenges\.cloudflare\.com|px-captcha|perimeterx|captcha-delivery\.com|datadome|akamai bot manager|errors\.edgesuite\.net|verify (?:that )?you(?:'re| are) (?:a )?human|(?:solve|complete) (?:the |this )?captcha|<title[^>]*>\s*(?:captcha|just a moment|attention required!)/i.test(
    html,
  );
}

export function isThinShell(htmlBytes: number, textChars: number) {
  return (
    (htmlBytes > 50_000 && textChars / htmlBytes < 0.005) ||
    (htmlBytes >= 3000 && textChars < 200)
  );
}
