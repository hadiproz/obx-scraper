export type AcquisitionMode =
  | "md-suffix"
  | "llms-txt"
  | "http-markdown"
  | "http-html"
  | "http-media"
  | "browser";

export interface AcquiredSource {
  mode: AcquisitionMode;
  finalUrl: string;
  status: number | null;
  contentType: string;
  title: string;
  transportBytes: number | null;
  documentBytes: number | null;
  truncated: boolean;
  decodingWarnings?: string[];
  text: string;
  rawHtml?: string;
  markdown?: string;
  media?: Uint8Array;
}

export interface Escalation {
  candidate?: AcquiredSource;
  escalate: true;
  reason:
    | "cf-challenge"
    | "vercel-challenge"
    | "bot-block"
    | "thin-shell"
    | "http-403"
    | "http-429"
    | "http-503";
  status?: number;
  finalUrl?: string;
}
