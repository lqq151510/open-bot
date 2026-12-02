import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it, expect } from "vitest";
import { chatLinkTitle, htmlPageTitle } from "./chat-link-title.ts";

it("reads an HTML title using BOM, HTTP or inline encoding and ignores markup in comments and scripts", async () => {
  const lead = Buffer.from('<head><!-- <title>wrong</title> --><meta http-equiv="content-type" content="text/html; charset=gbk"><script>let sample = "<title>wrong</title>"</script><title>');
  const page = Buffer.concat([lead, Buffer.from([0xd6, 0xd0, 0xb9, 0xfa]), Buffer.from(" &amp; Co</title></head>")]);
  expect(await htmlPageTitle(page, "text/html")).toBe("中国 & Co");
  expect(await htmlPageTitle(Buffer.from('<meta charset="utf-8"><title>Caf\xe9</title>', "latin1"), 'text/html; charset="windows-1252"')).toBe("Café");
  expect(await htmlPageTitle(Buffer.from("\uFEFF<title>中文</title>"), "text/html; charset=windows-1252")).toBe("中文");
  expect(await htmlPageTitle(Buffer.from("<body>ordinary text"), "text/html")).toBeNull();
  expect(await htmlPageTitle(page, "application/json")).toBeNull();
});

it("uses a leading XML declaration for XHTML after the byte order mark and HTTP charset", async () => {
  const xhtml = "application/xhtml+xml";
  const declaration = "<?xml version='1.0'\n encoding = \"iso-8859-1\" standalone='yes'?>";
  const page = '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Café</title></head></html>';
  expect(await htmlPageTitle(Buffer.from(declaration + page, "latin1"), xhtml)).toBe("Café");
  expect(await htmlPageTitle(Buffer.from(declaration + page), xhtml + "; charset=utf-8")).toBe("Café");
  expect(await htmlPageTitle(Buffer.from("\uFEFF" + declaration + page), xhtml + "; charset=windows-1252")).toBe("Café");
  expect(await htmlPageTitle(Buffer.from(declaration + page), xhtml + "; charset=unregistered-fixture")).toBeNull();
  for (const endian of ["utf-16le", "utf-16be"]) {
    const doc = Buffer.from(`<?xml version="1.0" encoding="${endian}"?><html><head><title>资料页</title></head></html>`, "utf16le");
    expect(await htmlPageTitle(endian === "utf-16be" ? doc.swap16() : doc, xhtml)).toBe("资料页");
  }
  for (const prefix of [
    `<!--${declaration}-->`, '<?xml-stylesheet encoding="windows-1252"?>', ` \n${declaration}`,
    '<?xml version="1.0" encoding="windows-1252" broken?>',
  ]) {
    expect(await htmlPageTitle(Buffer.from(prefix + page), xhtml)).toBe("Café");
  }
  const inline = page.replace("<title>", '<meta charset="windows-1252"/><title>');
  expect(await htmlPageTitle(Buffer.from(inline), xhtml)).toBe("Café");
  expect(await htmlPageTitle(Buffer.from(declaration + page), "text/html")).toBe("Café");
});

it("reads only the public page title, without account headers or visiting a one-click destination", async () => {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url!);
    expect(req.headers.cookie).toBeUndefined();
    expect(req.headers.authorization).toBeUndefined();
    if (req.url === "/jump") res.writeHead(302, { location: "/confirm?token=fake" }).end();
    else if (req.url === "/archive") res.writeHead(200, { "content-type": "application/xhtml+xml" }).end(Buffer.concat([
      Buffer.from('<?xml version="1.0" encoding="GBK"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>'),
      Buffer.from([0xd6, 0xd0, 0xb9, 0xfa]), Buffer.from("</title></head></html>"),
    ]));
    else if (req.url === "/culture") res.writeHead(200, { "content-type": "application/xhtml+xml" }).end(
      Buffer.from('<?xml version="1.0" encoding="iso-8859-1"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Café</title></head></html>', "latin1"),
    );
    else res.writeHead(200, { "content-type": "text/html; charset=windows-1252" }).end(Buffer.from("<title>Caf\xe9</title>", "latin1"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const options = { allow: ({ address }: { address: string }) => address === "127.0.0.1" };
    expect(await chatLinkTitle(url)).toBeNull();
    expect(await chatLinkTitle(url, options)).toBe("Café");
    expect(await chatLinkTitle(url + "/archive", options)).toBe("中国");
    expect(await chatLinkTitle(url + "/culture", options)).toBe("Café");
    expect(await chatLinkTitle(url + "/jump", options)).toBeNull();
    expect(await chatLinkTitle(url + "/auth?code=fake", options)).toBeNull();
    expect(paths).toEqual(["/", "/archive", "/culture", "/jump"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
