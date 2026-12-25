/**
 * Graph's own rules for the files of a message, faked at `fetch`.
 *
 * `fakeMailProviders` answers any PATCH with `{}`, so a send that puts its
 * files where Graph does not read them passed. This keeps the drafts, and
 * does with files what Microsoft's pages say:
 *
 * - `attachments` in a PATCH is not taken, and nothing says so.
 * - A POST to `/attachments` takes one file, of less than 3 MB.
 * - A larger one goes in pieces to the address an upload session gives, in
 *   order, less than 4 MB each, and with no token. The first try of each
 *   upload is told "not now" (503), as the real server did on 2026-12-25.
 * - `/send` sends the draft as it stands.
 *
 * Put it on top of `fakeMailProviders`: what is not about these goes there.
 */
const MB = 1024 * 1024;

export function fakeGraphFiles({ refuseFile } = {}) {
  const below = globalThis.fetch;
  const drafts = new Map();
  const uploads = new Map();
  /** Every message that went out, as Outlook has it. */
  const sent = [];
  /** Drafts taken away again. */
  const deleted = [];
  let next = 1;
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status, code) => json({ error: { code, message: code } }, status);
  const sizeOf = (file) => Buffer.from(file.contentBytes ?? "", "base64").length;

  globalThis.fetch = async (url, init) => {
    url = String(url);
    const method = init?.method ?? "GET";
    if (url.startsWith("https://outlook.office.com/upload/")) {
      const up = uploads.get(url);
      if (new Headers(init?.headers).has("authorization")) return no(401, "tokenNotExpected");
      if (!up.wasBusy) {
        up.wasBusy = true;
        return no(503, "serviceUnavailable");
      }
      const [, from, to, size] = new Headers(init.headers).get("content-range").match(/^bytes (\d+)-(\d+)\/(\d+)$/).map(Number);
      const piece = Buffer.from(init.body);
      if (piece.length >= 4 * MB || piece.length !== to - from + 1) return no(413, "pieceTooLarge");
      if (from !== up.bytes.length || size !== up.item.size) return no(416, "wrongRange");
      up.bytes = Buffer.concat([up.bytes, piece]);
      if (up.bytes.length < size) return json({ nextExpectedRanges: [`${up.bytes.length}-`] });
      up.draft.attachments.push({
        name: up.item.name, contentType: up.item.contentType, isInline: up.item.isInline ?? false,
        contentId: up.item.contentId, contentBytes: up.bytes.toString("base64"),
      });
      return new Response(null, { status: 201 });
    }
    if (!url.includes("graph.microsoft.com")) return below(url, init);
    const path = new URL(url).pathname.replace(/^\/v1\.0/, "");
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : {};
    if (method === "POST" && path === "/me/sendMail") {
      if (JSON.stringify(body).length > 4 * MB) return no(413, "requestTooLarge");
      sent.push(body.message);
      return new Response(null, { status: 202 });
    }
    if (method === "POST" && (path === "/me/messages" || path.endsWith("/createReply"))) {
      const draft = { id: `draft-${next++}`, webLink: "https://outlook.example/draft", ...body, attachments: body.attachments ?? [] };
      drafts.set(draft.id, draft);
      return json({ id: draft.id, webLink: draft.webLink }, 201);
    }
    const [, id, rest] = path.match(/^\/me\/messages\/(draft-\d+)(\/.*)?$/) ?? [];
    const draft = drafts.get(id);
    if (!draft) return below(url, init);
    if (method === "PATCH") {
      const { attachments: _notTaken, ...fields } = body;
      Object.assign(draft, fields);
      return json({ id, webLink: draft.webLink });
    }
    if (method === "DELETE") {
      drafts.delete(id);
      deleted.push(id);
      return new Response(null, { status: 204 });
    }
    if (rest === "/attachments/createUploadSession") {
      const item = body.AttachmentItem;
      const uploadUrl = `https://outlook.office.com/upload/${id}/${uploads.size + 1}`;
      uploads.set(uploadUrl, { draft, item, bytes: Buffer.alloc(0) });
      return json({ uploadUrl }, 201);
    }
    if (rest === "/attachments" && method === "POST") {
      if (refuseFile && refuseFile(body)) return no(400, "ErrorInvalidRequest");
      if (sizeOf(body) >= 3 * MB) return no(413, "ErrorMessageSizeExceeded");
      draft.attachments.push(body);
      return json({ id: `file-${draft.attachments.length}` }, 201);
    }
    if (rest === "/send") {
      drafts.delete(id);
      sent.push(draft);
      return new Response(null, { status: 202 });
    }
    return no(404, `unexpected ${method} ${path}`);
  };
  return { sent, drafts, deleted };
}
