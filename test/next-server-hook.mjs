/**
 * Resolves `next/server` for tests that call a route's real handler. Next's package has no
 * exports map, so the bare specifier doesn't resolve under plain `node --test`, and its
 * `NextResponse.json` is only `Response.json` with cookies this suite doesn't use.
 *
 * NextResponse is the platform `Response`: it already carries the static `json` the wrapper gave,
 * and it also constructs — `new NextResponse(body, init)`, which the Retell webhooks use for their
 * bare-status replies (e.g. /api/lead/business-call). Response is a strict superset of the old
 * wrapper, so tests that only called `NextResponse.json` are unaffected.
 *
 * `next/headers` too, for a page rendered as a function: a request with no headers.
 */
const STUB = `export const NextResponse = Response; export const after = (fn) => fn();`;

const HEADERS_STUB = `export const headers = async () => new Headers();`;

export async function resolve(specifier, context, next) {
    if (specifier === "next/headers") {
        return { url: `data:text/javascript,${encodeURIComponent(HEADERS_STUB)}`, format: "module", shortCircuit: true };
    }
    if (specifier === "next/server") {
        return { url: `data:text/javascript,${encodeURIComponent(STUB)}`, format: "module", shortCircuit: true };
    }
    return next(specifier, context);
}
