import { parseWorkbook } from "./workbook-data";

self.onmessage = (event: MessageEvent<ArrayBuffer>) => {
  void parseWorkbook(event.data).then((sheets) => self.postMessage({ sheets }),
    (error: unknown) => self.postMessage({ error: error instanceof Error && error.message === "size" ? "size" : "format" }));
};
