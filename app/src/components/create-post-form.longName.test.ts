import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// R77-U 4: a long file name with no spaces widened Create and the Media delete
// dialog past a phone's width. The name lines now wrap, as Media's tile does.
function read(path: string): string {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
}

describe("long file names wrap", () => {
  it("Create's chosen-file lines break a long name", () => {
    const source = read("./create-post-form.tsx");
    for (const name of ["{reuseItem.originalFilename} &middot;", "{uploadFile.name} &middot;"]) {
      const at = source.indexOf(name);
      const line = source.slice(source.lastIndexOf("<p ", at), at);
      expect(line, name).toContain('className="break-all text-xs text-muted-foreground"');
    }
  });

  it("a dialog's description wraps a long word", () => {
    expect(read("./ui/dialog.tsx")).toContain('className={cn("break-words text-sm text-muted-foreground", className)}');
  });
});
