import type { DefaultTreeAdapterTypes as Html } from "parse5";
import { passivePageUrl } from "../shared/public-page-url.ts";
import { fetchPublicPage, type PageFetchOptions } from "./wait-probes.ts";

const HTML_PREFIX_BYTES = 64 * 1024;
const childElements = (node: Html.ParentNode) => node.childNodes.filter((child): child is Html.Element => "tagName" in child);

function decoder(label?: string): TextDecoder | undefined {
  if (!label) return undefined;
  try { return new TextDecoder(label); } catch { return undefined; }
}

function charsetParameter(value: string) {
  return /(?:^|;)\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(value)?.slice(1).find(Boolean);
}

function xmlDeclaredEncoding(bytes: Buffer) {
  const signature = bytes.toString("latin1", 0, 4);
  const endian = signature === "<\0?\0" ? "utf-16le" : signature === "\0<\0?" ? "utf-16be" : undefined;
  if (!endian && signature !== "<?xm") return undefined;
  const prefix = bytes.subarray(0, HTML_PREFIX_BYTES);
  const text = endian ? new TextDecoder(endian).decode(prefix) : prefix.toString("latin1");
  const end = text.indexOf("?>");
  if (end < 0) return undefined;
  const fields = text.slice(0, end + 2).replace(/[\t\r\n]/g, " ");
  const label = /^<\?xml +version *= *(["'])1\.\d+\1 +encoding *= *(["'])([A-Za-z][A-Za-z0-9._-]*)\2(?: +standalone *= *(["'])(?:yes|no)\4)? *\?>$/.exec(fields)?.[3];
  return !endian || label?.toLowerCase() === endian ? label : undefined;
}

export async function htmlPageTitle(bytes: Buffer, contentType: string): Promise<string | null> {
  const type = contentType.split(";", 1)[0]?.trim().toLowerCase();
  if (type !== "text/html" && type !== "application/xhtml+xml") return null;
  const { parse } = await import("parse5");
  const headOf = (text: string) => {
    const html = childElements(parse(text)).find((element) => element.tagName === "html");
    return html && childElements(html).find((element) => element.tagName === "head");
  };
  let encoding: TextDecoder | undefined;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) encoding = new TextDecoder();
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = new TextDecoder("utf-16le");
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = new TextDecoder("utf-16be");
  if (!encoding) {
    const label = charsetParameter(contentType) ?? (type === "application/xhtml+xml" ? xmlDeclaredEncoding(bytes) : undefined);
    encoding = decoder(label);
    if (type === "application/xhtml+xml" && label && !encoding) return null;
  }
  if (!encoding && type === "text/html") {
    const head = headOf(bytes.subarray(0, 1024).toString("latin1"));
    for (const meta of head ? childElements(head) : []) {
      if (meta.tagName !== "meta") continue;
      const attrs = Object.fromEntries(meta.attrs.map(({ name, value }) => [name, value]));
      encoding = decoder(attrs.charset ?? (attrs["http-equiv"]?.toLowerCase() === "content-type" ? charsetParameter(attrs.content ?? "") : undefined));
      if (encoding) break;
    }
    if (encoding?.encoding.startsWith("utf-16")) encoding = new TextDecoder();
  }
  const head = headOf((encoding ?? new TextDecoder()).decode(bytes));
  const title = head && childElements(head).find((element) => element.tagName === "title");
  const text = title?.childNodes.flatMap((node) => "value" in node ? [node.value] : []).join("")
    .replace(/[\u202a-\u202e\u2066-\u2069]/gu, "").replace(/\s+/gu, " ").trim();
  return text?.slice(0, 512) || null;
}

export async function chatLinkTitle(href: string, options: PageFetchOptions = {}): Promise<string | null> {
  const page = await fetchPublicPage(href, { ...options, acceptUrl: passivePageUrl, maxBytes: HTML_PREFIX_BYTES, timeoutMs: 4_000 });
  return page.ok ? htmlPageTitle(page.body, page.headers["content-type"] ?? "") : null;
}
