"use client";

import { useState } from "react";
import { Star, Copy, Check, DownloadSimple, Printer } from "@phosphor-icons/react";
import { SectionHeader, Card } from "./ui/Card";
import { SectionCard, FieldRow, inputStyle } from "./ui/FormPrimitives";

/**
 * The Reviews tab — private feedback from the client's review funnel.
 *
 * The funnel's public `/review` page sends happy customers (4–5★) to Google and routes unhappy
 * ones (1–3★) to a private form. This is where those private submissions land, so the owner can
 * answer a complaint before it ever becomes a public one-star review.
 *
 * Server-rendered list, like the rest of Settings/Account: the page reads `listFeedback` and
 * hands the records down. The only thing this component does on the client is mark a card read —
 * everything else is static. It follows the Inbox's look (a stacked list of cards, unread ones
 * flagged and openable to read) without its split-view machinery, because feedback is read, not
 * triaged: there is no Done, no reminder, no promote.
 */

export interface ReviewFeedbackView {
    feedbackId: string;
    stars: number;
    message: string;
    name?: string;
    contact?: string;
    createdAt: string;
    readAt?: string | null;
}

const WHEN = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

/** Five slots so a low rating reads as low at a glance; `stars` (1–3) are lit, the rest muted. */
function Stars({ stars }: { stars: number }) {
    return (
        <span className="inline-flex items-center gap-0.5" aria-label={`${stars} out of 5 stars`}>
            {[1, 2, 3, 4, 5].map((n) => (
                <Star
                    key={n}
                    size={16}
                    weight={n <= stars ? "fill" : "regular"}
                    style={{ color: n <= stars ? "#f5a623" : "var(--fg-3)" }}
                    aria-hidden="true"
                />
            ))}
        </span>
    );
}

function FeedbackCard({
    item,
    slug,
    onRead,
    onReadFailed,
}: {
    item: ReviewFeedbackView;
    slug: string;
    onRead: (id: string) => void;
    onReadFailed: (id: string) => void;
}) {
    const [read, setRead] = useState(Boolean(item.readAt));
    const [saving, setSaving] = useState(false);

    async function markRead() {
        // Shown read at once; put back if the write fails, the way the Inbox treats read state.
        // The parent's unread count moves optimistically too, so on failure it has to be reverted
        // alongside the card — otherwise the header count and this card's "New" badge disagree.
        setRead(true);
        setSaving(true);
        onRead(item.feedbackId);
        try {
            const res = await fetch(`/api/portal/reviews/read?site=${encodeURIComponent(slug)}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ feedbackId: item.feedbackId }),
            });
            if (!res.ok) throw new Error();
        } catch {
            setRead(false);
            onReadFailed(item.feedbackId);
        } finally {
            setSaving(false);
        }
    }

    return (
        <Card
            as="article"
            elevation={read ? 1 : 2}
            style={{
                borderLeft: read ? undefined : "3px solid var(--accent)",
            }}
        >
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <Stars stars={item.stars} />
                    {item.name && (
                        <p className="mt-1.5 font-semibold" style={{ color: "var(--fg)" }}>
                            {item.name}
                        </p>
                    )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                    {!read && (
                        <span
                            className="text-xs font-semibold rounded-full px-2 py-0.5"
                            style={{ background: "color-mix(in srgb, var(--accent) 12%, transparent)", color: "var(--accent)" }}
                        >
                            New
                        </span>
                    )}
                    <time
                        className="text-xs"
                        style={{ color: "var(--fg-3)", fontFamily: "var(--font-mono)" }}
                        dateTime={item.createdAt}
                    >
                        {WHEN.format(new Date(item.createdAt))}
                    </time>
                </div>
            </div>

            {item.message && (
                <p className="mt-3 text-sm whitespace-pre-wrap" style={{ color: "var(--fg-2)", lineHeight: 1.6 }}>
                    {item.message}
                </p>
            )}

            <div className="mt-3 flex items-center justify-between gap-3 flex-wrap">
                {item.contact ? (
                    <p className="text-sm" style={{ color: "var(--fg-2)" }}>
                        Reach them at{" "}
                        <span className="font-medium" style={{ color: "var(--fg)" }}>
                            {item.contact}
                        </span>
                    </p>
                ) : (
                    <span />
                )}
                {!read && (
                    <button
                        type="button"
                        onClick={markRead}
                        disabled={saving}
                        className="text-sm underline underline-offset-2 cursor-pointer disabled:opacity-60"
                        style={{ color: "var(--accent)" }}
                    >
                        Mark as read
                    </button>
                )}
            </div>
        </Card>
    );
}

// ── Review funnel QR ────────────────────────────────────────────────────────

function QrSection({ funnel }: { funnel: { url: string; svg: string } }) {
    const [copied, setCopied] = useState(false);

    async function copy() {
        try {
            await navigator.clipboard.writeText(funnel.url);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
        } catch {
            /* Clipboard blocked (no permission / insecure context); the link is visible to copy by hand. */
        }
    }

    function download() {
        const blob = new Blob([funnel.svg], { type: "image/svg+xml" });
        const href = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = href;
        a.download = "review-qr-code.svg";
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(href);
    }

    function print() {
        const w = window.open("", "_blank", "noopener,noreferrer,width=480,height=640");
        if (!w) return;
        const safeUrl = funnel.url.replace(/[&<>"']/g, (c) =>
            ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
        );
        w.document.write(
            `<!doctype html><html><head><title>Review QR code</title>` +
                `<style>body{margin:0;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;font-family:system-ui,sans-serif;gap:16px}svg{width:260px;height:260px}p{font-size:14px;color:#333;word-break:break-all;text-align:center;max-width:300px}</style>` +
                `</head><body>${funnel.svg}<p>${safeUrl}</p>` +
                `<script>window.onload=function(){window.focus();window.print();}<\/script>` +
                `</body></html>`,
        );
        w.document.close();
    }

    const controlStyle = {
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "8px 14px",
        borderRadius: 6,
        border: "1px solid var(--rule-strong)",
        background: "transparent",
        color: "var(--fg)",
        fontSize: 14,
        cursor: "pointer",
    } as const;

    return (
        <SectionCard title="Review QR code">
            <p style={{ fontSize: 14, color: "var(--fg-2)", margin: "0 0 18px", lineHeight: "var(--leading-relaxed, 1.6)" }}>
                Point customers at your review page. Happy ones are sent to leave a Google review;
                anyone unhappy reaches you privately here. Put this code on receipts,
                invoices or a counter card.
            </p>

            <div
                aria-hidden="true"
                style={{
                    display: "inline-block",
                    lineHeight: 0,
                    padding: 12,
                    background: "#fff",
                    border: "1px solid var(--rule)",
                    borderRadius: 8,
                    marginBottom: 16,
                }}
                dangerouslySetInnerHTML={{ __html: funnel.svg }}
            />

            <FieldRow label="Shareable link">
                <div style={{ display: "flex", gap: 8, alignItems: "stretch", flexWrap: "wrap" }}>
                    <input value={funnel.url} readOnly style={{ ...inputStyle, flex: "1 1 220px", minWidth: 0 }} />
                    <button type="button" onClick={copy} style={controlStyle} aria-label="Copy link">
                        {copied ? <Check size={16} weight="bold" /> : <Copy size={16} />}
                        {copied ? "Copied" : "Copy"}
                    </button>
                </div>
            </FieldRow>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" onClick={download} style={controlStyle}>
                    <DownloadSimple size={16} />
                    Download
                </button>
                <button type="button" onClick={print} style={controlStyle}>
                    <Printer size={16} />
                    Print
                </button>
            </div>
        </SectionCard>
    );
}

export default function ReviewsSection({
    items,
    slug,
    reviewFunnel,
}: {
    items: ReviewFeedbackView[];
    slug: string;
    reviewFunnel: { url: string; svg: string };
}) {
    // Local copy so a card marked read updates the unread count in the header without a refetch.
    const [readIds, setReadIds] = useState<Set<string>>(new Set());
    const unread = items.filter((i) => !i.readAt && !readIds.has(i.feedbackId)).length;

    if (items.length === 0) {
        return (
            <div className="space-y-6">
                <SectionHeader title="Reviews" />
                <QrSection funnel={reviewFunnel} />
                <div className="portal-elev px-6 py-10 flex flex-col items-center text-center gap-3">
                    <span
                        aria-hidden="true"
                        className="grid place-items-center rounded-full w-24 h-24 lg:w-16 lg:h-16 mb-1"
                        style={{ background: "color-mix(in srgb, var(--accent) 12%, var(--elev-1))", color: "var(--accent)" }}
                    >
                        <Star size={44} weight="fill" />
                    </span>
                    <h2 className="font-bold" style={{ fontFamily: "var(--font-display)", fontSize: "var(--text-xl)" }}>
                        No feedback yet
                    </h2>
                    <p className="text-sm max-w-md" style={{ color: "var(--fg-2)", lineHeight: "var(--leading-relaxed)" }}>
                        Your review page sends happy customers to Google. If anyone leaves you less
                        than four stars, their note comes here privately instead — so you can put it
                        right before it goes public.
                    </p>
                </div>
            </div>
        );
    }

    return (
        <div className="space-y-5">
            <SectionHeader
                title="Reviews"
                meta={
                    unread > 0
                        ? `${unread} new`
                        : `${items.length} ${items.length === 1 ? "message" : "messages"}`
                }
            />
            <QrSection funnel={reviewFunnel} />
            <p className="text-sm" style={{ color: "var(--fg-2)", lineHeight: 1.6, maxWidth: "60ch" }}>
                Private feedback from your review page. Happy customers are sent on to leave a public
                Google review; anyone less than happy is brought here instead, so you hear about it
                first.
            </p>
            <div className="space-y-3">
                {items.map((item) => (
                    <FeedbackCard
                        key={item.feedbackId}
                        item={item}
                        slug={slug}
                        onRead={(id) => setReadIds((s) => new Set(s).add(id))}
                        onReadFailed={(id) =>
                            setReadIds((s) => {
                                const next = new Set(s);
                                next.delete(id);
                                return next;
                            })
                        }
                    />
                ))}
            </div>
        </div>
    );
}
