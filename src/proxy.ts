import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";

/** Refreshes the Supabase session cookie on every page request and sends signed-out users to /login. */
export async function proxy(request: NextRequest) {
  if (process.env.DEV_AUTH_BYPASS === "true" && process.env.NODE_ENV !== "production") return NextResponse.next();
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) return NextResponse.next();

  let response = NextResponse.next({ request });
  let supabase;
  try {
    supabase = createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (list) => {
        for (const c of list) request.cookies.set(c.name, c.value);
        response = NextResponse.next({ request });
        for (const c of list) response.cookies.set(c.name, c.value, c.options);
      },
    },
  });
  } catch (e) {
    console.error("proxy: invalid Supabase settings:", e instanceof Error ? e.message : e);
    return NextResponse.redirect(new URL("/api/health", request.url));
  }
  let data: { user: unknown } = { user: null };
  try {
    data = (await supabase.auth.getUser()).data;
  } catch (e) {
    console.error("proxy: Supabase auth check failed:", e instanceof Error ? e.message : e);
  }
  if (!data.user && !request.nextUrl.pathname.startsWith("/login")) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    return NextResponse.redirect(url);
  }
  return response;
}

export const config = {
  // Machine endpoints authenticate themselves (webhook signature, cron secret).
  matcher: ["/((?!api/asana/webhook|api/cron|api/health|_next/static|_next/image|favicon.ico).*)"],
};
