export function isCloudflareChallenge(status: number, headers: Headers) {
  return (
    (status === 200 || status === 403) &&
    headers.get("cf-mitigated")?.trim().toLowerCase() === "challenge"
  );
}

export function isVercelChallenge(status: number, headers: Headers) {
  return (
    (status === 200 || status === 403 || status === 429 || status === 503) &&
    (headers.get("x-vercel-mitigated") ?? "")
      .trim()
      .toLowerCase()
      .includes("challenge")
  );
}

export function isVercelCheckpointHtml(html: string) {
  return /<title[^>]*>\s*vercel security checkpoint\s*<\/title>/i.test(html);
}

export function isBotBlock(html: string) {
  const explicitChallenge =
    /cf-chl-|cf-turnstile|__cf_chl|\/cdn-cgi\/challenge-platform|challenges\.cloudflare\.com|px-captcha|captcha-delivery\.com|verify (?:that )?you(?:'re| are) (?:a )?human|(?:solve|complete) (?:the |this )?captcha|<title[^>]*>\s*(?:captcha|just a moment|attention required!|vercel security checkpoint)/i.test(
      html,
    );
  if (explicitChallenge) return true;
  const vendorChallenge =
    /(?:datadome|perimeterx|akamai bot manager|errors\.edgesuite\.net)/i.test(
      html,
    ) &&
    /(?:challenge|captcha|automated (?:request|traffic)|access denied|verify you are human)/i.test(
      html,
    );
  const compactInterstitial =
    html.length < 20_000 &&
    /<title[^>]*>[^<]*(?:access denied|security check|checking your browser|request blocked)[^<]*<\/title>/i.test(
      html,
    );
  return vendorChallenge || compactInterstitial;
}

const CHALLENGE_TITLE_RE =
  /(?:^|\b)(?:just a moment|attention required|access denied|access to this page has been denied|are you a robot|security check|vercel security checkpoint|pardon our interruption|one more step|captcha|checking your browser|request blocked)(?:\b|$)/i;

export function isExemptHttp200Content(
  status: number | null,
  title: string,
  text: string,
  markdown = "",
) {
  if (status !== 200 || CHALLENGE_TITLE_RE.test(title.trim())) return false;
  return Math.max(markdown.trim().length, text.trim().length) >= 1500;
}

export { isThinShell } from "../content/quality";
