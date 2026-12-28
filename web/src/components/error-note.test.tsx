import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ErrorNote } from "./change-dialog";
import { ApiFailure } from "@/lib/api";

// "Failed to fetch" is the browser's sentence for a request that never
// reached Alder. On its own it blamed nobody, and the header blamed the
// directory; the note says which server did not answer.

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

describe("an error note", () => {
  it("says Alder did not answer when the request never reached it", () => {
    const html = renderToStaticMarkup(
      <ErrorNote title="The search failed" error={new TypeError("Failed to fetch") as unknown as ApiFailure} />,
    );
    expect(text(html)).toContain("Alder did not answer, so nothing reached the directory");
    // The browser's own words stay, small, for whoever debugs it.
    expect(text(html)).toContain("Failed to fetch");
  });

  it("shows the server's message for an answer the server gave", () => {
    const html = renderToStaticMarkup(
      <ErrorNote
        title="The search failed"
        error={new ApiFailure(502, { error: "directory_unreachable", message: "The directory did not answer." })}
      />,
    );
    expect(text(html)).toContain("The directory did not answer.");
    expect(text(html)).not.toContain("Alder did not answer");
  });
});
