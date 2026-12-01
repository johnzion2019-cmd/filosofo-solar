import { getDb } from "@/lib/db";
import { fail, json } from "@/lib/http";
import { inspectDeyeHistoryMeta } from "@/lib/sync";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  try {
    return json(await inspectDeyeHistoryMeta(getDb()));
  } catch (error) {
    return fail(error, 400);
  }
}
