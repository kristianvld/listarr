import { expect, spyOn, test } from "bun:test";
import { createEntryIndex } from "../entry-state";
import { scrapeMyAnimeListWatchlist } from "./myanimelist";

test("requests JSON on each MyAnimeList page and rejects a partial list when HTML follows", async () => {
  const entry = {
    status: 2,
    anime_id: 1,
    anime_title: "Cowboy Bebop",
    anime_title_eng: null,
    anime_start_date_string: "04-03-98",
    anime_end_date_string: null,
    anime_media_type_string: "TV",
  };
  const fetchSpy = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json([entry]))
    .mockResolvedValue(new Response("<!doctype html>", { status: 202, headers: { "Content-Type": "text/html" } }));

  try {
    await expect(scrapeMyAnimeListWatchlist("fixture", createEntryIndex())).rejects.toThrow("offset 1, received HTTP 202 (text/html)");
    const accepts = fetchSpy.mock.calls.map(([input, init]) => new Request(input, init).headers.get("accept"));
    expect(accepts).toEqual(["application/json", "application/json"]);
  } finally {
    fetchSpy.mockRestore();
  }
});
