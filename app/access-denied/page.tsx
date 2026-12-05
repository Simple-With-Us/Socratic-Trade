import type { Metadata } from "next";
import { AccessDeniedBody } from "./access-denied-body";
import { accessDeniedView } from "./access-denied-view";
import { AccessDeniedReasonSchema } from "./reasons";

// ST-4724: the reason arrives in the query string, as the error code does on
// /login, so the page is dynamic and picks its copy at request time. The view
// logic itself lives in access-denied-view.ts, since a page file may only
// export the framework's keys.
export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Access Denied" };

export default async function AccessDeniedPage({
  searchParams
}: {
  searchParams?: Promise<{ reason?: string | string[] }>;
}) {
  const params = await searchParams;
  // ST-4724 review: parse-and-narrow only. A reason the middleware cannot have
  // issued renders the generic default view, not a 404.
  const parsed = AccessDeniedReasonSchema.safeParse(params?.reason);
  return <AccessDeniedBody {...accessDeniedView(parsed.success ? parsed.data : undefined)} />;
}
