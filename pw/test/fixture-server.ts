export function fixtureServer() {
  const hits: { path: string; headers: Headers }[] = [];
  const html = (body: string) =>
    new Response(
      `<!doctype html><html><head><title>Fixture &amp; test</title></head><body>${body}</body></html>`,
      { headers: { "content-type": "text/html; charset=utf-8" } },
    );
  const redirect = (location: string) =>
    new Response(null, { status: 302, headers: { location } });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname: path, searchParams } = new URL(request.url);
      hits.push({ path, headers: request.headers });
      switch (path) {
        case "/":
          return new Response(
            `<!doctype html><html><head><title>Fixture home</title></head><body><main>Fixture home page with enough content for a complete warm-up visit.</main></body></html>`,
            {
              headers: {
                "content-type": "text/html; charset=utf-8",
                "set-cookie": "warmed=1; Path=/",
              },
            },
          );
        case "/warmup-protected":
          if ((request.headers.get("cookie") ?? "").includes("warmed=1"))
            return html(
              "<main>Warmed content is now available after the origin visit and with enough text to pass quality checks.</main>",
            );
          return new Response(
            `<!doctype html><html><head><title>Access denied</title></head><body><main>Access denied</main></body></html>`,
            {
              status: 403,
              headers: { "content-type": "text/html; charset=utf-8" },
            },
          );
        case "/vercel":
          return new Response(
            `<!doctype html><html><head><title>Vercel Security Checkpoint</title></head><body><main>Verify you are human</main></body></html>`,
            {
              status: 429,
              headers: {
                "content-type": "text/html; charset=utf-8",
                "x-vercel-mitigated": "challenge",
              },
            },
          );
        case "/vercel-title":
          return new Response(
            `<!doctype html><html><head><title>Vercel Security Checkpoint</title></head><body><main>Verify you are human</main></body></html>`,
            {
              status: 429,
              headers: { "content-type": "text/html; charset=utf-8" },
            },
          );
        case "/static":
          return html(
            "<p>Complete &amp; public café.</p><script>/* hidden */</script>",
          );
        case "/partial":
          return html("<p>x</p>");
        case "/redirect":
          return redirect(searchParams.get("to") ?? "/static");
        case "/loop":
          return redirect("/loop");
        case "/refresh":
          return html('<meta content="0;url=/static" http-equiv="refresh">');
        case "/double":
          return html('<meta http-equiv="refresh" content="0;url=/refresh">');
        case "/docs/direct.md":
        case "/docs/indexed.mdx":
        case "/archive/docs/guide.md":
          return new Response(
            `# ${path}\nA Markdown document from the fixture.`,
            { headers: { "content-type": "text/markdown" } },
          );
        case "/llms.txt":
          return new Response(
            "[Indexed](/docs/indexed.mdx)\n[Old](/archive/docs/guide.md)",
          );
        case "/docs/guide":
          return html("Current guide");
        case "/negotiate":
        case "/docs/direct":
          return request.headers.get("accept")?.startsWith("text/markdown")
            ? new Response("# Negotiated", {
                headers: { "content-type": "text/x-markdown" },
              })
            : html("HTML");
        case "/status":
          return new Response(searchParams.get("body"), {
            status: Number(searchParams.get("code")),
            headers: {
              "content-type": searchParams.get("type") ?? "text/plain",
            },
          });
        case "/cf-always":
          return new Response("blocked", {
            status: 403,
            headers: { "cf-mitigated": "challenge" },
          });
        case "/bot":
          return html('<div class="px-captcha"></div>');
        case "/pdf":
          return new Response("%PDF-1.7");
        case "/slow":
          await Bun.sleep(400);
          return html("slow");
        case "/spa":
        case "/delayed-spa":
          if (path === "/delayed-spa") await Bun.sleep(180);
          return html(
            `<main>Loading…</main><script>document.querySelector('main').textContent='Rendered ${path}';/*${"x".repeat(3200)}*/</script>`,
          );
        case "/form":
          return html(
            `<label for="q">Search query</label><input id="q"><select id="s"><option value="a">A</option><option value="b">B</option></select><button id="go" onclick="document.querySelector('output').textContent='Submitted'">Submit form</button><output>Pending</output><iframe id="frame" src="/child"></iframe>`,
          );
        case "/child":
          return html("<button>Child action</button>");
        case "/large":
          return html("<main>" + "🐳".repeat(25000) + "</main>");
        default:
          return new Response("missing", { status: 404 });
      }
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    hits,
    close: () => server.stop(true),
  };
}
