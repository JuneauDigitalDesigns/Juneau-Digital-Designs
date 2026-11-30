import "server-only";
import { Redis } from "@upstash/redis";

/**
 * Lead queue (producer side).
 *
 * Two entry points on this site create leads, and neither of them is a purchase:
 *   1. the hero interest form  → `POST /api/lead`      → source: "form"
 *   2. the demo agent call     → `POST /api/lead/call` → source: "call"
 *
 * The jdd-ops console (local-only) pulls these over HTTPS REST and renders them as a
 * Kanban at /leads. Namespaced under `jdd:lead:*` and `jdd:democall:*` so they never
 * collide with `jdd:intake:*` (won customers, mid-onboarding) or `agreement:*` in the
 * same Upstash instance.
 *
 * This is deliberately a near-copy of intake-queue.ts rather than a shared abstraction:
 * the two queues answer different questions and are free to drift. The ONE difference
 * that matters is spelled out at NO_TTL below.
 */

let _redis: Redis | null = null;
function getRedis(): Redis {
  if (!_redis) {
    if (!process.env.KV_REST_API_URL && !process.env.UPSTASH_REDIS_REST_URL) {
      throw new Error(
        "Vercel KV not configured — set KV_REST_API_URL and KV_REST_API_TOKEN " +
          "(provision Upstash Redis via Vercel Dashboard → Storage)",
      );
    }
    _redis = Redis.fromEnv();
  }
  return _redis;
}

/**
 * The console board's stages (jdd-ops console/src/lib/leadTypes.ts; Xander, 2026-11-15): New,
 * Contacted, Scheduled and New client (`client`), with Lost beside them. There is no "won": only the
 * console's close wizard makes a New client. This site writes "new" and nothing else, and reads no
 * stage; the console reads older records' qualified, quoted and won as their new stage.
 */
export type LeadStage = "new" | "contacted" | "scheduled" | "client" | "lost";
export type LeadSource = "form" | "call";
/** The plan a lead asked about: the schema's plan ids (`website` is shown as "Starter"). */
export type PlanInterest = "website" | "starter" | "growth" | "enterprise";

/** One entry in a lead's history. Written by both this site and the console. */
export interface LeadActivity {
  at: number;
  kind: string;
  text: string;
}

export interface QueuedLead {
  id: string;
  /** Epoch ms — doubles as the sorted-set score. */
  receivedAt: number;
  source: LeadSource;
  stage: LeadStage;
  /** Fractional sort position within its column; absent = never dragged. */
  order?: number;
  name: string;
  businessName: string;
  phone: string;
  email?: string;
  planInterest: PlanInterest | null;
  /** Free-text from the form, or the trade the agent extracted on a call. */
  note?: string;
  trade?: string;
  /** → jdd:democall:item:{callId}, for source: "call". */
  callId?: string;
  /**
   * The form's human check (`agency-lead-gate.ts`), for source: "form" since 2026-11-19.
   * "unverified": Cloudflare couldn't be asked, or the widget couldn't run, and the lead was kept
   * anyway. Absent on calls and on forms sent before the check existed.
   */
  verification?: "passed" | "unverified";
  notes?: string;
  activity: LeadActivity[];
  lostReason?: string;
  updatedAt?: number;
  /** Set by the console once this lead shows up as a real client. */
  convertedSlug?: string;
}

/**
 * One call to the demo number. EVERY call gets one of these, including the anonymous
 * ones that never become leads — that's the point of keeping it separate from the
 * funnel. The console's Calls tab reads this; the board does not.
 */
export interface DemoCall {
  callId: string;
  at: number;
  fromNumber: string | null;
  durationMs: number | null;
  outcome: string | null;
  disconnectionReason: string | null;
  summary: string | null;
  recordingUrl: string | null;
  /** Set when this call also produced a card, so the tab can mark it. */
  leadId?: string;
}

const leadKey = (id: string) => `jdd:lead:item:${id}`;
const LEAD_INDEX = "jdd:lead:index";
/** Reverse index so the webhook can answer "did this call already make a lead?" exactly. */
const leadByCallKey = (callId: string) => `jdd:lead:by-call:${callId}`;

const callKey = (callId: string) => `jdd:democall:item:${callId}`;
const CALL_INDEX = "jdd:democall:index";

/**
 * NO_TTL — intentional divergence from intake-queue.ts.
 *
 * That file expires items after 30 days, which is right for a claim queue: an intake is
 * transient, it gets imported and it's gone. A LEAD is not transient. A funnel that
 * silently deletes cards a month after they arrive isn't a feature, it's a bug that
 * looks like forgetfulness. So leads and demo calls are written without expiry and are
 * removed only when something deliberately removes them.
 */

/** Store a lead and add it to the index (scored by arrival). */
export async function enqueueLead(rec: QueuedLead): Promise<void> {
  const r = getRedis();
  await r.set(leadKey(rec.id), rec);
  await r.zadd(LEAD_INDEX, { score: rec.receivedAt, member: rec.id });
  if (rec.callId) await r.set(leadByCallKey(rec.callId), rec.id);
}

/** The lead a given demo call already produced, if any. Used for webhook idempotency. */
export async function leadIdForCall(callId: string): Promise<string | null> {
  return getRedis().get<string>(leadByCallKey(callId));
}

/**
 * Claim a call for a single lead, once (SET NX on the reverse index).
 *
 * The demo path (`leadIdForCall` then `enqueueLead`) is a check-then-set: fine for the demo,
 * where a human later promotes the card. The agency receptionist (`/api/lead/business-call`)
 * creates the lead itself, so two concurrent Retell deliveries of the same `call_analyzed`
 * could both pass a GET and double-create. SET NX closes that race: the first delivery wins the
 * key and may enqueue; every retry finds it already set and is ignored. Returns true to the
 * winner only.
 *
 * `enqueueLead` re-sets this same key (to the same lead id) when it stores the lead, which is a
 * harmless idempotent write. If the enqueue then fails, the caller releases the claim with
 * `releaseLeadForCall` so a Retell retry can try again rather than being mistaken for a dupe.
 */
export async function claimLeadForCall(callId: string, leadId: string): Promise<boolean> {
  const res = await getRedis().set(leadByCallKey(callId), leadId, { nx: true });
  return res === "OK";
}

/** Release a claim whose lead never stored (the enqueue threw), so a retry isn't swallowed. */
export async function releaseLeadForCall(callId: string): Promise<void> {
  await getRedis().del(leadByCallKey(callId));
}

/** Upsert a demo-call record. Idempotent — a redelivered webhook overwrites in place. */
export async function upsertDemoCall(rec: DemoCall): Promise<void> {
  const r = getRedis();
  await r.set(callKey(rec.callId), rec);
  await r.zadd(CALL_INDEX, { score: rec.at, member: rec.callId });
}

/** Slugify a business name the same way intake does, so conversion matching lines up. */
export function slugifyBusiness(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 60);
}
