const ALLOWED_HOSTS = new Set(["interledger.lomi.africa", "open.lomi.africa"]);

function isString(value) {
  return (
    Object.prototype.toString.call(value) === "[object String]" &&
    !(value instanceof String)
  );
}

export default {
  async fetch(request, env) {
    const upstreamOrigin =
      env && isString(env.UPSTREAM_ORIGIN) && env.UPSTREAM_ORIGIN.trim()
        ? env.UPSTREAM_ORIGIN.trim()
        : "";
    if (!upstreamOrigin) {
      return new Response("Missing UPSTREAM_ORIGIN worker configuration", {
        status: 503,
      });
    }

    const incomingUrl = new URL(request.url);
    const incomingHost = incomingUrl.hostname.toLowerCase();
    const publicHost = ALLOWED_HOSTS.has(incomingHost)
      ? incomingHost
      : "interledger.lomi.africa";

    const upstreamUrl = new URL(
      incomingUrl.pathname + incomingUrl.search,
      upstreamOrigin,
    );

    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.set("x-forwarded-host", publicHost);
    headers.set("x-lomi-public-host", publicHost);
    headers.set("x-forwarded-proto", "https");

    const method = request.method.toUpperCase();
    const init = {
      method,
      headers,
      redirect: "manual",
    };
    if (method !== "GET" && method !== "HEAD") {
      init.body = request.body;
    }

    const response = await fetch(upstreamUrl.toString(), init);
    const outHeaders = new Headers(response.headers);
    const location = outHeaders.get("location");
    if (location && location.startsWith(upstreamOrigin)) {
      outHeaders.set(
        "location",
        `https://${publicHost}${location.slice(upstreamOrigin.length)}`,
      );
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: outHeaders,
    });
  },
};
