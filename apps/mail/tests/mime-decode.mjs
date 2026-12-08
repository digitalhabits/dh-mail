/**
 * MIME part parser and transfer-encoding decoder for Mail tests.
 *
 * Parses real `boundary="..."` parameters rather than matching one hardcoded
 * prefix, and decodes both RFC 2045 quoted-printable and base64 parts.
 */

/** Decode an RFC 2045 quoted-printable string back to UTF-8 text. */
export function decodeQuotedPrintable(encoded) {
  const unfolded = encoded.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    if (
      unfolded[i] === "=" &&
      i + 2 < unfolded.length &&
      /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(unfolded.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function headerValueIn(head, name) {
  const re = new RegExp(`^${name}:\\s*(.+)$`, "im");
  return re.exec(head)?.[1]?.trim() ?? "";
}

function splitEntity(entity) {
  const at = entity.indexOf("\r\n\r\n");
  if (at < 0) return null;
  return { head: entity.slice(0, at), rawBody: entity.slice(at + 4) };
}

function collectLeafParts(entity, out) {
  const split = splitEntity(entity);
  if (!split) return;
  const { head, rawBody } = split;
  const contentType = headerValueIn(head, "Content-Type");
  const boundaryMatch = /boundary="([^"]+)"/i.exec(contentType) || /boundary=([^\s;]+)/i.exec(contentType);
  if (/^multipart\//i.test(contentType) && boundaryMatch) {
    const boundary = boundaryMatch[1];
    const delim = `--${boundary}`;
    const chunks = rawBody.split(delim);
    // Chunk 0 is preamble; last chunk starts with "--" (closing delimiter).
    for (let i = 1; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      if (chunk.startsWith("--")) break;
      const trimmed = chunk.replace(/^\r\n/, "").replace(/\r\n$/, "");
      collectLeafParts(trimmed, out);
    }
    return;
  }

  const encoding = headerValueIn(head, "Content-Transfer-Encoding").toLowerCase();
  let body = rawBody;
  if (encoding === "quoted-printable") {
    body = decodeQuotedPrintable(rawBody);
  } else if (encoding === "base64") {
    body = Buffer.from(rawBody.replace(/\s+/g, ""), "base64").toString("utf8");
  }
  out.push({ head, contentType, encoding, rawBody, body });
}

/** Return every leaf MIME part of a raw RFC 5322 message, decoded. */
export function decodeMimeParts(raw) {
  const out = [];
  collectLeafParts(raw, out);
  return out;
}
