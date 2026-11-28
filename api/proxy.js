const UPSTREAM = (process.env.UPSTREAM_ORIGIN || "https://71-home-pay.netlify.app").replace(/\/+$/, "");

async function readBodyBuffer(req) {
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === "string") return Buffer.from(req.body, "utf8");
    return Buffer.from(JSON.stringify(req.body), "utf8");
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

/**
 * Proxies /api/* requests on Vercel to the live Netlify Functions + Blobs backend
 * so users on *.vercel.app share the exact same saved building data and Web Push keys.
 */
export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  try {
    const rawPathParam = req.query && req.query.__path;
    let subPath = Array.isArray(rawPathParam) ? rawPathParam.join("/") : (rawPathParam || "");
    if (!subPath && req.url) {
      const reqUrl = new URL(req.url, "http://localhost");
      subPath = reqUrl.pathname.replace(/^\/api\/?/, "");
    }
    const cleanPath = String(subPath || "").replace(/^\/+/, "");
    if (!cleanPath || cleanPath === "proxy") {
      res.status(400).json({ ok: false, error: "Missing API path" });
      return;
    }

    const targetUrl = new URL(`${UPSTREAM}/api/${cleanPath}`);
    if (req.url) {
      const incomingUrl = new URL(req.url, "http://localhost");
      for (const [k, v] of incomingUrl.searchParams.entries()) {
        if (k !== "__path") targetUrl.searchParams.append(k, v);
      }
    }

    const headers = {};
    for (const key of ["authorization", "content-type", "accept", "x-group-id"]) {
      const val = req.headers && req.headers[key];
      if (val) headers[key] = Array.isArray(val) ? val.join(", ") : val;
    }

    const method = (req.method || "GET").toUpperCase();
    const body = method === "GET" || method === "HEAD" ? undefined : await readBodyBuffer(req);

    const upstreamRes = await fetch(targetUrl.toString(), {
      method,
      headers,
      body,
      redirect: "manual",
    });

    const contentType = upstreamRes.headers.get("content-type") || "application/json; charset=utf-8";
    res.setHeader("Content-Type", contentType);
    const loc = upstreamRes.headers.get("location");
    if (loc) res.setHeader("Location", loc);
    res.setHeader("Cache-Control", "no-store");
    res.status(upstreamRes.status).send(Buffer.from(await upstreamRes.arrayBuffer()));
  } catch (err) {
    res.status(502).json({
      ok: false,
      error: "Proxy error: " + (err?.message || String(err)),
    });
  }
}
