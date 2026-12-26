export type SanitizeMode = "off" | "mark" | "strip";

export interface SanitizeDiagnostics {
  mode: SanitizeMode;
  controlCharsRemoved: number;
  markedSpans: number;
}

// Zero-width, bidi override/isolate, BOM, and non-printable C0/C1 controls (excluding \t, \n, \r).
const CONTROL_CHAR_RUN_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;

// Common hidden-prompt injection markers in untrusted web text.
const HIDDEN_PROMPT_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|<\|(?:im_start|im_end|system|assistant|user)\|>|\[\/?SYSTEM\])/gi;

export function sanitizeText(
  input: string,
  mode: SanitizeMode,
): { value: string; controlCharsRemoved: number; markedSpans: number } {
  if (mode === "off" || !input) {
    return { value: input, controlCharsRemoved: 0, markedSpans: 0 };
  }
  let controlCharsRemoved = 0;
  let markedSpans = 0;

  let out = input.replace(CONTROL_CHAR_RUN_RE, (run) => {
    controlCharsRemoved += run.length;
    if (mode === "mark") {
      markedSpans++;
      return "[CTRL]";
    }
    return "";
  });

  out = out.replace(HIDDEN_PROMPT_RE, (match) => {
    markedSpans++;
    return mode === "mark" ? `[SUSPICIOUS: ${match}]` : "";
  });

  return { value: out, controlCharsRemoved, markedSpans };
}

export function sanitizeProjection<T>(
  value: T,
  mode: SanitizeMode,
): { value: T; diagnostics: SanitizeDiagnostics } {
  if (mode === "off") {
    return {
      value,
      diagnostics: { mode: "off", controlCharsRemoved: 0, markedSpans: 0 },
    };
  }
  let controlCharsRemoved = 0;
  let markedSpans = 0;

  function walk(node: unknown): unknown {
    if (typeof node === "string") {
      const res = sanitizeText(node, mode);
      controlCharsRemoved += res.controlCharsRemoved;
      markedSpans += res.markedSpans;
      return res.value;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (
      node &&
      typeof node === "object" &&
      !(node instanceof Uint8Array) &&
      !(node instanceof Date)
    ) {
      const copy: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(node)) {
        copy[key] = walk(item);
      }
      return copy;
    }
    return node;
  }

  return {
    value: walk(value) as T,
    diagnostics: { mode, controlCharsRemoved, markedSpans },
  };
}
