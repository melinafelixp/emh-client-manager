import type { Instrumentation } from "next";

export async function register() {}

/** Every unhandled server error (pages, server actions, route handlers, proxy) is stored in app_errors. */
export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { recordError } = await import("@/lib/errors/record");
  const e = err as { digest?: string };
  await recordError(err, {
    digest: e?.digest,
    path: request.path,
    method: request.method,
    kind: `${context.routerKind}/${context.routeType}${context.renderSource ? `/${context.renderSource}` : ""}`,
    action: context.routePath,
  });
};
