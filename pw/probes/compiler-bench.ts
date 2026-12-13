import { compileHtml, type Metadata } from "../src/content/compiler";

const corpus = [
  {
    title: "Harbor journal",
    required: ["winter census", "nesting pairs", "inner estuary"],
    noise: [
      "All categories",
      "Sponsored ticket",
      "Related stories",
      "Subscribe now",
    ],
    body: `<header><nav><a href="/archive">All categories</a></nav></header><aside>Related stories</aside>
      <article><h1>Counting the coastal birds</h1><p>Our winter census began just before sunrise, as a narrow band of light reached the sand flats. Volunteers took turns behind the telescope to record each species.</p>
      <div class="advertisement">Sponsored ticket</div><p>The number of nesting pairs has doubled in the protected area over the last decade. The next survey will cover the inner estuary during spring tides.</p></article>
      <footer>Subscribe now</footer><script src="https://remote.invalid/tracker.js"></script><img src="https://remote.invalid/pixel.gif">`,
  },
  {
    title: "Storage guide",
    required: ["openStore()", "Retention", "Archive tier", "90 days"],
    noise: ["Other versions"],
    body: `<nav>Other versions</nav><main><h1>Setting up storage</h1><p>Use the following call to open a local store before creating your first collection. The default expiry depends on the selected plan.</p>
      <pre><code class="language-ts">const store = openStore();\nawait store.sync();</code></pre>
      <table><thead><tr><th>Plan</th><th align="right">Retention</th></tr></thead><tbody><tr><td>Free</td><td>7 days</td></tr><tr><td>Archive tier</td><td>90 days</td></tr></tbody></table></main>`,
  },
  {
    title: "Station report",
    required: ["Western platform", "Eastbound trains", "accessible entrance"],
    noise: ["Dashboard settings", "Station menu"],
    body: `<div id="app"><nav>Dashboard settings</nav><aside>Station menu${Array.from({ length: 350 }, (_, i) => `<div class="row"><a href="/stop/${i}"><span>Stop ${i}</span></a></div>`).join("")}</aside>
    <main><h2>Western platform</h2><p>Eastbound trains will run every fifteen minutes from the temporary platform during repair works. Follow the blue signs to reach the accessible entrance on Elm Street.</p></main></div><script>fetch('https://remote.invalid/api')</script>`,
  },
  {
    title: "Kabar laut",
    required: ["海洋保護", "珊瑚礁", "terumbu karang"],
    noise: ["Berita lainnya"],
    body: `<article><h1>Pemantauan pesisir</h1><p>Nelayan memantau kesehatan terumbu karang setiap bulan dan membagikan hasil pengamatan kepada warga di pesisir utara.</p><p lang="ja">海洋保護のために、研究者たちは毎年この島を訪れ、珊瑚礁の回復と海水温の変化を記録しています。</p></article><footer>Berita lainnya</footer>`,
  },
  {
    title: "Outdoor supplies",
    required: ["Tidal lantern", "brass handle", "six hours"],
    noise: ["View cart"],
    body: `<nav>View cart</nav><main itemscope itemtype="https://schema.org/Product"><h1 itemprop="name">Tidal lantern</h1><p itemprop="description">A rechargeable camping light with a brass handle and a waterproof housing. On the medium setting a full charge provides six hours of light.</p><meta itemprop="sku" content="TL42"></main>
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Tidal lantern","sku":"TL42"}</script>`,
  },
  {
    title: "Opening hours",
    required: ["Open daily", "except Mondays"],
    noise: [],
    body: "<main><p>Open daily from nine until five, except Mondays.</p></main>",
  },
];

async function peakKiB() {
  const status = await Bun.file("/proc/self/status").text();
  return Number(status.match(/^VmHWM:\s+(\d+)/m)![1]);
}

async function measure(onlyMainContent: boolean) {
  const baseline = await peakKiB();
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async (): Promise<Response> => {
    calls++;
    throw new Error("Unexpected network request");
  }, original);
  const times: number[] = [];
  let required = 0,
    preserved = 0,
    noise = 0,
    removed = 0,
    fields = 0,
    covered = 0;
  const misses: string[] = [];
  try {
    for (let round = 0; round <= 10; round++)
      for (const fixture of corpus) {
        const { title, body } = fixture;
        const url = `https://example.org/${encodeURIComponent(title)}`;
        const lang = title === "Kabar laut" ? "id" : "en";
        const html = `<!doctype html><html lang="${lang}"><head><title>${title}</title><link rel="canonical" href="${url}"><meta name="author" content="Jane Carter"><meta name="description" content="${title} overview"><meta property="og:site_name" content="Field Notes"><meta property="article:published_time" content="2026-01-02"></head><body>${body}</body></html>`;
        const doc = await compileHtml(html, { url, onlyMainContent });
        if (round) {
          times.push(doc.timingMs);
          continue;
        }
        required += fixture.required.length;
        noise += fixture.noise.length;
        for (const label of fixture.required) {
          if (doc.markdown.includes(label)) preserved++;
          else misses.push(`${title} / ${label}`);
        }
        removed += fixture.noise.filter(
          (label) => !doc.markdown.includes(label),
        ).length;
        const expected: Metadata = {
          title,
          lang,
          canonical: url,
          author: "Jane Carter",
          description: `${title} overview`,
          site: "Field Notes",
          published: "2026-01-02",
          openGraph: { "og:site_name": "Field Notes" },
          ...(body.includes("ld+json")
            ? {
                jsonLd: [
                  {
                    "@context": "https://schema.org",
                    "@type": "Product",
                    name: "Tidal lantern",
                    sku: "TL42",
                  },
                ],
              }
            : {}),
        };
        for (const key of Object.keys(expected) as (keyof Metadata)[]) {
          fields++;
          if (
            JSON.stringify(doc.metadata[key]) === JSON.stringify(expected[key])
          )
            covered++;
        }
      }
  } finally {
    globalThis.fetch = original;
  }
  times.sort((a, b) => a - b);
  return {
    required,
    preserved,
    noise,
    removed,
    fields,
    covered,
    misses,
    calls,
    medianMs: +(
      (times[times.length / 2 - 1] + times[times.length / 2]) /
      2
    ).toFixed(3),
    p95Ms: +times[Math.ceil(times.length * 0.95) - 1].toFixed(3),
    peakDeltaKiB: (await peakKiB()) - baseline,
  };
}

if (Bun.argv[2])
  console.log(JSON.stringify(await measure(Bun.argv[2] === "main")));
else {
  function run(mode: string): Awaited<ReturnType<typeof measure>> {
    const child = Bun.spawnSync([Bun.argv[0], import.meta.path, mode], {
      stderr: "inherit",
    });
    if (!child.success) throw new Error(`Benchmark ${mode} failed`);
    return JSON.parse(child.stdout.toString());
  }
  const full = run("full"),
    main = run("main");
  console.log(JSON.stringify({ full, main }, null, 2));
  if (
    full.misses.length ||
    main.misses.length ||
    main.calls ||
    main.covered <= full.covered ||
    main.removed <= full.removed ||
    main.p95Ms > 250 ||
    main.peakDeltaKiB > 256 * 1024
  )
    throw new Error("Compiler benchmark gate failed");
}
