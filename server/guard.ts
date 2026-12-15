// The server can read and write any markdown file on the machine, so it
// refuses requests from other origins and sites, and Hosts other than
// localhost (which also stops DNS rebinding).

export function originGuard(port: number): (req: Request) => Response | null {
  const origins = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`]);
  return (req) => {
    const origin = req.headers.get("origin");
    if (origin && !origins.has(origin))
      return Response.json({ error: "cross-origin request refused" }, { status: 403 });
    // A page on another site can't read the answers, but a <script> or <img>
    // tag sends no Origin, and whether it loads says whether a file (or a
    // heading in it) exists. Browsers label every request with Sec-Fetch-Site,
    // and the CLI and Claude send none.
    const site = req.headers.get("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none")
      return Response.json({ error: "cross-site request refused" }, { status: 403 });
    const host = req.headers.get("host") ?? "";
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host))
      return Response.json({ error: "bad host" }, { status: 403 });
    return null;
  };
}
