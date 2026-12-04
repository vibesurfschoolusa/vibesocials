"use client";

import { useState } from "react";
import { Printer } from "lucide-react";

import { Button } from "@/components/ui/button";

/**
 * R82-T: the report's thumbnails load lazily, and a lazy image that never
 * scrolled into view prints blank in some browsers. Every one is made eager
 * and awaited (loaded or failed) before the print dialog opens, for at most
 * `timeoutMs`, so a stalled file cannot stop the printout.
 */
export async function loadLazyImages(root: ParentNode, timeoutMs = 15_000): Promise<void> {
  const images = Array.from(root.querySelectorAll<HTMLImageElement>('img[loading="lazy"]'));
  for (const image of images) image.loading = "eager";
  const pending = images.filter((image) => !image.complete);
  if (pending.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(
      pending.map(
        (image) =>
          new Promise<void>((resolve) => {
            image.addEventListener("load", () => resolve(), { once: true });
            image.addEventListener("error", () => resolve(), { once: true });
          }),
      ),
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
}

/** The browser's own print dialog, which also saves as PDF. Left out of the printout. */
export function PrintReportButton() {
  const [preparing, setPreparing] = useState(false);
  async function print() {
    setPreparing(true);
    await loadLazyImages(document);
    setPreparing(false);
    window.print();
  }
  return (
    <Button type="button" variant="outline" data-report-noprint disabled={preparing} onClick={() => void print()}>
      <Printer aria-hidden className="h-4 w-4" />
      {preparing ? "Loading the pictures to print…" : "Print or save as PDF"}
    </Button>
  );
}
