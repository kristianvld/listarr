import { expect, test } from "bun:test";
import { fetchHtmlViaFlareSolverr, withFlareSolverrSession } from "./utils";

type Command = { cmd: string; session?: string };

function mockFlareSolverr(reply: (command: Command) => Response) {
  const commands: Command[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const command = await request.json() as Command;
      commands.push(command);
      return reply(command);
    },
  });
  return { server, commands };
}

test("FlareSolverr reuses one session for a refresh and closes it on success", async () => {
  const { server, commands } = mockFlareSolverr(() => Response.json({
    status: "ok",
    solution: { status: 200, response: "<html></html>" },
  }));
  try {
    const baseUrl = server.url.toString();
    await withFlareSolverrSession(baseUrl, async (session) => {
      await fetchHtmlViaFlareSolverr("https://letterboxd.com/a/", baseUrl, session);
      await fetchHtmlViaFlareSolverr("https://letterboxd.com/b/", baseUrl, session);
    });
    expect(commands.map(({ cmd }) => cmd)).toEqual(["request.get", "request.get", "sessions.destroy"]);
    expect(commands[0]?.session).toStartWith("listarr-");
    expect(new Set(commands.map(({ session }) => session)).size).toBe(1);
  } finally {
    await server.stop(true);
  }
});

test("FlareSolverr closes its session when a refresh fails", async () => {
  const { server, commands } = mockFlareSolverr(() => Response.json({
    status: "ok",
    solution: { status: 200, response: "<html></html>" },
  }));
  try {
    const baseUrl = server.url.toString();
    await expect(withFlareSolverrSession(baseUrl, async (session) => {
      await fetchHtmlViaFlareSolverr("https://letterboxd.com/a/", baseUrl, session);
      throw new Error("Invalid watchlist page");
    })).rejects.toThrow("Invalid watchlist page");
    expect(commands.map(({ cmd }) => cmd)).toEqual(["request.get", "sessions.destroy"]);
    expect(commands[1]?.session).toBe(commands[0]?.session);
  } finally {
    await server.stop(true);
  }
});

test("FlareSolverr discards a failed browser before retrying", async () => {
  let failed = false;
  const { server, commands } = mockFlareSolverr((command) => {
    if (command.cmd === "request.get" && !failed) {
      failed = true;
      return Response.json({ status: "error", message: "Browser failed" }, { status: 500 });
    }
    return Response.json({ status: "ok", solution: { status: 200, response: "<html></html>" } });
  });
  try {
    const baseUrl = server.url.toString();
    await withFlareSolverrSession(baseUrl, (session) =>
      fetchHtmlViaFlareSolverr("https://letterboxd.com/a/", baseUrl, session));
    expect(commands.map(({ cmd }) => cmd)).toEqual([
      "request.get", "sessions.destroy", "request.get", "sessions.destroy",
    ]);
    expect(new Set(commands.map(({ session }) => session)).size).toBe(1);
  } finally {
    await server.stop(true);
  }
});
