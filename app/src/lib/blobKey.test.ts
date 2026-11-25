import { describe, expect, it } from "vitest";

import { blobKeyLead, blobLogRef, cutBlobUrls, generateBlobKey, isBlobHost, isSignedInUploadKey, uploadSizePayload } from "./blobKey";

function file(name: string): File {
  return new File(["x"], name, { type: "image/jpeg" });
}

// R68 lead follow-up: a key ends in the customer's file name, so a log keeps
// only the host and the key's time and random part.
describe("blobLogRef", () => {
  const HOST = "abc123.public.blob.vercel-storage.com";

  it("keeps the host and <ms>-<random>, and drops the file name", () => {
    const ref = blobLogRef(`https://${HOST}/1763200000000-k3j9x2ab-Maria_Lopez_lesson.mp4`);
    expect(ref).toBe(`${HOST}/1763200000000-k3j9x2ab`);
    expect(ref).not.toContain("Maria");
  });

  it("a short random part is kept too", () => {
    expect(blobLogRef(`https://${HOST}/1763200000000-k3j-Maria.jpg`)).toBe(`${HOST}/1763200000000-k3j`);
  });

  // R68 second look: the client upload-link files and the covers stay traceable.
  it("an upload-link key keeps ul/<linkId>/<16hex>, never the file name", () => {
    const ref = blobLogRef(`https://${HOST}/ul/link_A-1/0123456789abcdef-Maria_Lopez.mp4`);
    expect(ref).toBe(`${HOST}/ul/link_A-1/0123456789abcdef`);
    expect(ref).not.toContain("Maria");
  });

  it("a cover keeps covers/<workspace>/<ms>-<random>, never a name", () => {
    expect(blobLogRef(`https://${HOST}/covers/ws_1/1763200000000-k3j9x2ab-cover.jpg`)).toBe(
      `${HOST}/covers/ws_1/1763200000000-k3j9x2ab`,
    );
    expect(blobLogRef(`https://${HOST}/covers/ws_1/1763200000000-k3j9x2ab-Maria.jpg?x=1`)).toBe(
      `${HOST}/covers/ws_1/1763200000000-k3j9x2ab`,
    );
  });

  it("a logo stays host only", () => {
    expect(blobLogRef(`https://${HOST}/logos/ws_1/1763200000000-k3j9x2ab-logo.png`)).toBe(HOST);
  });

  it("a key of another shape: only the host", () => {
    expect(blobLogRef(`https://${HOST}/logos/ws-1/Maria.png`)).toBe(HOST);
    expect(blobLogRef("https://blob.example.com/clip.mp4?token=x#Maria")).toBe("blob.example.com");
  });

  it("an unparseable value", () => {
    expect(blobLogRef("not a url Maria.mp4")).toBe("(unparseable)");
    expect(blobLogRef("")).toBe("(unparseable)");
    expect(blobLogRef(null)).toBe("(unparseable)");
    expect(blobLogRef(undefined)).toBe("(unparseable)");
  });
});

describe("isSignedInUploadKey", () => {
  it("accepts every key generateBlobKey makes, whatever the file was called", () => {
    for (const name of ["cat.png", "IMG 0001.HEIC", "Beach day (2).jpg", "фото.jpg", "a", "..", "x.y.z.mp4"]) {
      const key = generateBlobKey(file(name));
      expect(isSignedInUploadKey(key), key).toBe(true);
    }
  });

  it("accepts a key whose random part came out short", () => {
    expect(isSignedInUploadKey("1731600000000--cat.png")).toBe(true);
    expect(isSignedInUploadKey("1731600000000-a1-cat.png")).toBe(true);
  });

  it("refuses anything else: a bare name, a folder, another prefix, odd characters", () => {
    for (const pathname of [
      "a.jpg",
      "",
      "1731600000000-ab12cd34-",
      "173160000000-ab12cd34-cat.png",
      "1731600000000-AB12CD34-cat.png",
      "1731600000000-ab12cd34x-cat.png",
      "/1731600000000-ab12cd34-cat.png",
      "x/1731600000000-ab12cd34-cat.png",
      "1731600000000-ab12cd34-x/cat.png",
      "ul/link-1/0123456789abcdef-cat.png",
      "covers/ws-1/1731600000000-ab12cd34-cover.jpg",
      "logos/0123.png",
      "1731600000000-ab12cd34-cat%2F.png",
      "1731600000000-ab12cd34-cat .png",
    ]) {
      expect(isSignedInUploadKey(pathname), pathname).toBe(false);
    }
  });
});

describe("uploadSizePayload", () => {
  it("tells /api/upload the file's size, which the token then holds the upload to", () => {
    expect(JSON.parse(uploadSizePayload(new File(["abc"], "a.jpg")))).toEqual({ size: 3 });
  });
});

// R70 BF2 (the cure): the key ends in the customer's file name, so any text that
// quotes a stored file's address is cut to the host and the key's lead.
describe("blobKeyLead", () => {
  it("is the same lead blobLogRef keeps, for the three key shapes", () => {
    expect(blobKeyLead("1730000000000-ab12cd34-Maria_passport.jpg")).toBe("1730000000000-ab12cd34");
    expect(blobKeyLead("1730000000000-k3j-Maria.jpg")).toBe("1730000000000-k3j");
    expect(blobKeyLead("ul/link_A-1/0123456789abcdef-Maria.mp4")).toBe("ul/link_A-1/0123456789abcdef");
    expect(blobKeyLead("covers/ws_1/1730000000000-ab12cd34-Maria.jpg")).toBe("covers/ws_1/1730000000000-ab12cd34");
  });

  it("a key that is only a lead has that lead, so a cut address is stable", () => {
    expect(blobKeyLead("1730000000000-ab12cd34")).toBe("1730000000000-ab12cd34");
    expect(blobKeyLead("ul/link_A-1/0123456789abcdef")).toBe("ul/link_A-1/0123456789abcdef");
    expect(blobKeyLead("covers/ws_1/1730000000000-ab12cd34")).toBe("covers/ws_1/1730000000000-ab12cd34");
    expect(blobKeyLead("1730000000000-abcdefghijkl")).toBeNull();
  });

  it("is null for a key with no lead", () => {
    expect(blobKeyLead("logos/0123456789abcdef0123456789abcdef.png")).toBeNull();
    expect(blobKeyLead("Maria.png")).toBeNull();
    expect(blobKeyLead("")).toBeNull();
  });
});

describe("isBlobHost", () => {
  it("accepts the store hosts and the bare blob host, and nothing that only looks like it", () => {
    for (const host of [
      "abc123.public.blob.vercel-storage.com",
      "abc123.private.blob.vercel-storage.com",
      "abc123.blob.vercel-storage.com",
      "blob.vercel-storage.com",
      "ABC123.PUBLIC.BLOB.VERCEL-STORAGE.COM",
      // new URL() keeps the dot of a fully qualified host name
      "abc123.public.blob.vercel-storage.com.",
      "blob.vercel-storage.com.",
    ]) {
      expect(isBlobHost(host), host).toBe(true);
    }
    for (const host of ["blob.example.com", "xblob.vercel-storage.com", "blob.vercel-storage.com.evil.test", "vercel-storage.com", "", ".", "blob.vercel-storage.com..", "x.blob.vercel-storage.com.evil."]) {
      expect(isBlobHost(host), host).toBe(false);
    }
  });
});

describe("cutBlobUrls", () => {
  const HOST = "abc123.public.blob.vercel-storage.com";

  it("cuts a blob URL to scheme, host and lead, and the query and fragment go", () => {
    expect(cutBlobUrls(`https://${HOST}/1730000000000-ab12cd34-Maria_passport.jpg?download=1#x`)).toBe(
      `https://${HOST}/1730000000000-ab12cd34`,
    );
  });

  it("cuts a short random part the same way", () => {
    expect(cutBlobUrls(`https://${HOST}/1730000000000-ab-Maria_passport.jpg`)).toBe(`https://${HOST}/1730000000000-ab`);
    expect(cutBlobUrls(`https://${HOST}/1730000000000--Maria_passport.jpg`)).toBe(`https://${HOST}/1730000000000-`);
  });

  it("keeps the folder of an upload-link file and of a cover", () => {
    expect(cutBlobUrls(`https://${HOST}/ul/link_A-1/0123456789abcdef-Maria.jpg`)).toBe(`https://${HOST}/ul/link_A-1/0123456789abcdef`);
    expect(cutBlobUrls(`http://${HOST}/covers/ws_1/1730000000000-ab12cd34-Maria.jpg`)).toBe(
      `http://${HOST}/covers/ws_1/1730000000000-ab12cd34`,
    );
  });

  it("a path with no lead becomes /[redacted], and so does a bare host", () => {
    expect(cutBlobUrls(`https://${HOST}/logos/0123456789abcdef0123456789abcdef.png`)).toBe(`https://${HOST}/[redacted]`);
    expect(cutBlobUrls(`https://${HOST}/Maria.png`)).toBe(`https://${HOST}/[redacted]`);
    expect(cutBlobUrls(`https://${HOST}`)).toBe(`https://${HOST}/[redacted]`);
  });

  it("cuts a private store, a bare store host and the bare blob host", () => {
    expect(cutBlobUrls("https://abc123.private.blob.vercel-storage.com/1730000000000-ab12cd34-Maria.jpg")).toBe(
      "https://abc123.private.blob.vercel-storage.com/1730000000000-ab12cd34",
    );
    expect(cutBlobUrls("https://abc123.blob.vercel-storage.com/1730000000000-ab12cd34-Maria.jpg")).toBe(
      "https://abc123.blob.vercel-storage.com/1730000000000-ab12cd34",
    );
    expect(cutBlobUrls("https://blob.vercel-storage.com/Maria.jpg")).toBe("https://blob.vercel-storage.com/[redacted]");
  });

  it("cuts every URL in a text and leaves the words around them", () => {
    const text = `Instagram could not fetch "https://${HOST}/1730000000000-ab12cd34-Maria_passport.jpg" (and https://${HOST}/ul/l1/0123456789abcdef-Lopez.jpg), try again.`;
    const out = cutBlobUrls(text);
    expect(out).toBe(
      `Instagram could not fetch "https://${HOST}/1730000000000-ab12cd34" (and https://${HOST}/ul/l1/0123456789abcdef), try again.`,
    );
  });

  it("keeps a closing full stop after the URL", () => {
    expect(cutBlobUrls(`could not fetch https://${HOST}/1730000000000-ab12cd34-Maria.jpg.`)).toBe(
      `could not fetch https://${HOST}/1730000000000-ab12cd34.`,
    );
  });

  // The logger cuts a message and Sentry cuts it again, so a cut address must cut to itself.
  it("a cut address cuts to itself, every shape, with a closing full stop too", () => {
    for (const key of [
      "1730000000000-ab12cd34-Maria.jpg",
      "1730000000000-ab-Maria.jpg",
      "ul/link_A-1/0123456789abcdef-Maria.jpg",
      "covers/ws_1/1730000000000-ab12cd34-Maria.jpg",
      "logos/0123456789abcdef0123456789abcdef.png",
      "Maria.png",
      "",
    ]) {
      const once = cutBlobUrls(`see https://${HOST}/${key}?x=1.`);
      expect(cutBlobUrls(once), key).toBe(once);
      expect(once).not.toContain("Maria");
    }
  });

  // R70 lead follow-up: a Graph-style API writes JSON with escaped slashes (PHP style).
  describe("a URL whose slashes are written as \\/", () => {
    const esc = (text: string) => text.replace(/\//g, "\\/");
    const KEYS: Array<[string, string]> = [
      ["1730000000000-ab12cd34-Maria_passport.jpg", "1730000000000-ab12cd34"],
      ["ul/link_A-1/0123456789abcdef-Maria_passport.jpg", "ul/link_A-1/0123456789abcdef"],
      ["covers/ws_1/1730000000000-ab12cd34-Maria_passport.jpg", "covers/ws_1/1730000000000-ab12cd34"],
      ["logos/0123456789abcdef0123456789abcdef.png", "[redacted]"],
    ];

    it("is cut to its host and lead, or /[redacted], and keeps the escape style", () => {
      for (const [key, lead] of KEYS) {
        const out = cutBlobUrls(esc(`https://${HOST}/${key}?download=1`));
        expect(out, key).toBe(esc(`https://${HOST}/${lead}`));
        expect(out).not.toContain("Maria_passport");
      }
    });

    it("is cut inside a JSON string, with the text around it kept", () => {
      const json = String.raw`{"error":{"message":"could not fetch","url":"https:\/\/${HOST}\/ul\/link_A-1\/0123456789abcdef-Maria_passport.jpg","code":9004}}`;
      expect(cutBlobUrls(json)).toBe(
        String.raw`{"error":{"message":"could not fetch","url":"https:\/\/${HOST}\/ul\/link_A-1\/0123456789abcdef","code":9004}}`,
      );
    });

    it("cuts one plain URL and one escaped URL in the same text", () => {
      const plain = `https://${HOST}/1730000000000-ab12cd34-Maria_passport.jpg`;
      const out = cutBlobUrls(`a ${plain} b ${esc(plain)} c`);
      expect(out).toBe(`a https://${HOST}/1730000000000-ab12cd34 b ${esc(`https://${HOST}/1730000000000-ab12cd34`)} c`);
    });

    it("a cut escaped URL cuts to itself, with a closing full stop too", () => {
      for (const [key] of KEYS) {
        const once = cutBlobUrls(`see ${esc(`https://${HOST}/${key}`)}.`);
        expect(cutBlobUrls(once), key).toBe(once);
        expect(once.endsWith("."), key).toBe(true);
      }
    });

    it("a bare escaped host, and a non-blob escaped URL left alone", () => {
      expect(cutBlobUrls(esc(`https://${HOST}`))).toBe(esc(`https://${HOST}/[redacted]`));
      const other = esc("https://blob.example.com/1730000000000-ab12cd34-Maria.jpg");
      expect(cutBlobUrls(other)).toBe(other);
    });
  });

  it("leaves every text with no blob URL exactly as it is", () => {
    for (const text of [
      "",
      "plain text with Maria_passport.jpg",
      "https://blob.example.com/1730000000000-ab12cd34-Maria.jpg?x=1#y",
      "https://abc.blob.vercel-storage.com.evil.test/Maria.jpg",
      "https://xblob.vercel-storage.com/Maria.jpg",
      "abc.public.blob.vercel-storage.com/1730000000000-ab12cd34-Maria.jpg",
      "https://",
    ]) {
      expect(cutBlobUrls(text), text).toBe(text);
    }
  });
});
