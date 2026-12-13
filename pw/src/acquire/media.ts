export function sniffMedia(bytes: Uint8Array) {
  const starts = (...values: number[]) =>
    values.every((v, i) => bytes[i] === v);
  if (starts(137, 80, 78, 71, 13, 10, 26, 10)) return "image/png";
  if (starts(255, 216, 255)) return "image/jpeg";
  const prefix = new TextDecoder().decode(bytes.subarray(0, 2048));
  if (/^GIF8[79]a/.test(prefix)) return "image/gif";
  if (
    prefix.startsWith("RIFF") &&
    bytes[8] === 87 &&
    bytes[9] === 69 &&
    bytes[10] === 66 &&
    bytes[11] === 80
  )
    return "image/webp";
  if (prefix.startsWith("%PDF-")) return "application/pdf";
  if (
    /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--.*?-->\s*)*(?:<!DOCTYPE svg[^>]*>\s*)?<svg[\s/>]/is.test(
      prefix,
    )
  )
    return "image/svg+xml";
  return null;
}

export function isTextual(contentType: string) {
  const mime = contentType.split(";")[0].trim().toLowerCase();
  return (
    mime.startsWith("text/") ||
    /(?:^application\/(?:json|xml|javascript|x-markdown|yaml)|\+(?:json|xml))$/.test(
      mime,
    )
  );
}
