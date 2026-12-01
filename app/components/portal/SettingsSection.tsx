"use client";

import { useEffect, useState, type ChangeEvent } from "react";
import Link from "next/link";
import { tabHref, type PortalSiteProps } from "@/app/portal/types";
import { CaretRight, Star, Copy, Check, DownloadSimple, Printer } from "@phosphor-icons/react";
import { splitConsentText, type SmsConsentCopy } from "@/app/lib/sms-consent-text";
import type { OwnerTextCampaign } from "@/app/lib/owner-text-campaign";
import type { AccountAgreement } from "@/app/lib/portal-agreements";
import { SectionCard, FieldRow, inputStyle } from "./ui/FormPrimitives";

export interface SmsConsentProps {
    phone: string;
    status: "granted" | "revoked" | "pending-confirmation";
}

interface SettingsSectionProps {
    site: PortalSiteProps;
    accountEmail: string;
    accountProfile: { contactName?: string; contactPhone?: string } | null;
    smsConsent: SmsConsentProps | null;
    /** `ownerTextCampaign()`, read on the server: v1 makes Text alerts turn-off only. */
    smsCampaign: OwnerTextCampaign;
    /** The consent wording a v2 opt-in here shows and records (`smsConsentCopy()`). */
    smsConsentCopy: SmsConsentCopy;
    agreements: AccountAgreement[];
    /**
     * Which of the account's sites can text the owner (D9: a website-plan site never does, because
     * its leads live in the portal only). `none`: every site is on the website plan, so there is no
     * Text alerts card at all. `mixed`: some are, so the card stays and says which sites it covers.
     */
    textAlertSites?: "all" | "mixed" | "none";
    /**
     * The site's review funnel: the public `/review` URL and a QR of it, both resolved on the
     * server (`reviewFunnelUrl` + `qrcode`). The SVG is generated at request time, never fetched —
     * nothing about this card touches the network when it renders.
     */
    reviewFunnel: { url: string; svg: string };
}

/** Copy batch C7, word for word: shown only on an account holding both kinds of site. */
const MIXED_ALERTS_NOTE =
    "Lead texts cover your sites with the AI receptionist. Leads from Starter sites stay in your Inbox.";

// ── Profile ──────────────────────────────────────────────────────────────────

function ProfileSection({
    accountEmail,
    profile,
}: {
    accountEmail: string;
    profile: { contactName?: string; contactPhone?: string } | null;
}) {
    const [name, setName] = useState(profile?.contactName ?? "");
    const [phone, setPhone] = useState(profile?.contactPhone ?? "");
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function save() {
        setSaving(true);
        setError(null);
        try {
            const res = await fetch("/api/portal/profile", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ contactName: name, contactPhone: phone }),
            });
            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                throw new Error((data as { error?: string }).error ?? "Save failed");
            }
            setSaved(true);
            setTimeout(() => setSaved(false), 3000);
        } catch (e) {
            setError(e instanceof Error ? e.message : "Save failed");
        } finally {
            setSaving(false);
        }
    }

    return (
        <SectionCard title="Contact info" dataTour="settings-contact">
            <FieldRow label="Account email">
                <input
                    value={accountEmail}
                    readOnly
                    style={{ ...inputStyle, color: "var(--fg-3)", cursor: "not-allowed" }}
                />
                <span style={{ fontSize: 12, color: "var(--fg-3)" }}>
                    To change your email, contact support.
                </span>
            </FieldRow>
            <FieldRow label="Contact name">
                <input
                    value={name}
                    onChange={(e) => { setName(e.target.value); setSaved(false); }}
                    placeholder="Your name"
                    maxLength={120}
                    style={inputStyle}
                />
            </FieldRow>
            <FieldRow label="Contact phone">
                <input
                    value={phone}
                    onChange={(e) => { setPhone(e.target.value); setSaved(false); }}
                    placeholder="+1 (555) 000-0000"
                    maxLength={30}
                    style={inputStyle}
                />
            </FieldRow>
            {error && (
                <p style={{ color: "var(--accent-2)", fontSize: 13, margin: "0 0 12px" }}>{error}</p>
            )}
            <button
                onClick={save}
                disabled={saving}
                style={{
                    padding: "8px 20px",
                    borderRadius: 6,
                    border: "none",
                    background: saved ? "var(--accent)" : "var(--accent)",
                    color: "var(--on-accent, #fff)",
                    fontSize: 14,
                    fontWeight: 600,
                    cursor: saving ? "not-allowed" : "pointer",
                    opacity: saving ? 0.6 : 1,
                }}
            >
                {saving ? "Saving…" : saved ? "Saved" : "Save changes"}
            </button>
        </SectionCard>
    );
}

// ── Featured ──────────────────────────────────────────────────────────────────

interface FeaturedImageState {
    image: string | null;
    imageMode: "upload" | "auto" | null;
}

function FeaturedSection({
    site,
}: {
    site: PortalSiteProps;
}) {
    const [optedIn, setOptedIn] = useState(site.featured !== null);
    const [quote, setQuote] = useState(site.featured?.quote ?? "");
    // One choice, not two toggles: a listing is either credited (name shown + site linked)
    // or anonymous (quote only, never linked). `showName` and `showLink` therefore move
    // together — an anonymous listing that still linked the site would defeat the point.
    const [anonymous, setAnonymous] = useState(site.featured?.showName === false);
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // Chosen before opt-in, then locked — see the server route's re-submission guard. Once
    // opted in, `locked` is the only source of truth for what image is on file; a repeat
    // save (editing the quote, say) can never change it.
    const [pendingMode, setPendingMode] = useState<"auto" | "upload">("auto");
    const [pendingUpload, setPendingUpload] = useState<string | null>(null);
    const [uploading, setUploading] = useState(false);
    const [locked, setLocked] = useState<FeaturedImageState>({ image: null, imageMode: null });

    const siteParam = `?site=${encodeURIComponent(site.slug)}`;

    // Rehydrate the locked image after a reload — `site.featured` (the account record) never
    // carried image data, only the request record in KV does.
    useEffect(() => {
        if (!optedIn) return;
        let cancelled = false;
        fetch(`/api/portal/featured${siteParam}`)
            .then((res) => (res.ok ? res.json() : null))
            .then((data: { featured?: FeaturedImageState } | null) => {
                if (cancelled || !data?.featured) return;
                setLocked({ image: data.featured.image ?? null, imageMode: data.featured.imageMode ?? null });
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
        // Only ever needs to run once per mount for the currently opted-in site.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    async function handleImageFile(e: ChangeEvent<HTMLInputElement>) {
        const file = e.target.files?.[0];
        if (!file) return;
        e.target.value = "";
        setUploading(true);
        setError(null);
        try {
            const form = new FormData();
            form.append("file", file);
            // The route checks the site belongs to the signed-in account (2026-11-11).
            const res = await fetch(`/api/portal/featured/upload${siteParam}`, {
                method: "POST",
                body: form,
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                throw new Error((data as { error?: string }).error ?? "Upload failed");
            }
            setPendingUpload((data as { url: string }).url);
        } catch (err) {
            setError(err instanceof Error ? err.message : "Upload failed");
        } finally {
            setUploading(false);
        }
    }

    async function submit(newOptIn: boolean) {
        setSaving(true);
        setError(null);
        try {
            const isFreshOptIn = newOptIn && !optedIn;
            const res = await fetch(`/api/portal/featured${siteParam}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    optIn: newOptIn,
                    quote: newOptIn ? quote : undefined,
                    showName: !anonymous,
                    showLink: !anonymous,
                    ...(isFreshOptIn
                        ? { imageMode: pendingMode, image: pendingMode === "upload" ? pendingUpload : undefined }
                        : {}),
                }),
            });
            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                throw new Error((data as { error?: string }).error ?? "Save failed");
            }
            if (isFreshOptIn) {
                const data = (await res.json().catch(() => ({}))) as FeaturedImageState;
                setLocked({ image: data.image ?? null, imageMode: data.imageMode ?? null });
            }
            if (!newOptIn) {
                setLocked({ image: null, imageMode: null });
                setPendingUpload(null);
                setPendingMode("auto");
            }
            setOptedIn(newOptIn);
            setSaved(true);
            setTimeout(() => setSaved(false), 3000);
        } catch (e) {
            setError(e instanceof Error ? e.message : "Save failed");
        } finally {
            setSaving(false);
        }
    }

    const imageChoiceStyle = (active: boolean) => ({
        flex: 1,
        textAlign: "left" as const,
        padding: "10px 14px",
        borderRadius: 8,
        border: `1px solid ${active ? "var(--accent)" : "var(--rule)"}`,
        background: active ? "color-mix(in srgb, var(--accent) 8%, transparent)" : "transparent",
        cursor: "pointer",
    });

    return (
        <SectionCard title="Homepage showcase">
            <p style={{ fontSize: 14, color: "var(--fg-2)", margin: "0 0 18px", lineHeight: "var(--leading-relaxed, 1.6)" }}>
                Opt in to have your site featured on the Juneau Digital Designs homepage.
                We review each request before anything goes live — nothing appears without our
                confirmation.
            </p>

            {!optedIn ? (
                <>
                    <FieldRow label="Showcase image">
                        <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
                            {(
                                [
                                    { mode: "auto" as const, label: "Screenshot my site", hint: "We'll capture one automatically" },
                                    { mode: "upload" as const, label: "Upload my own", hint: "PNG, JPG or WebP" },
                                ]
                            ).map((opt) => (
                                <button
                                    key={opt.mode}
                                    type="button"
                                    onClick={() => setPendingMode(opt.mode)}
                                    aria-pressed={pendingMode === opt.mode}
                                    style={imageChoiceStyle(pendingMode === opt.mode)}
                                >
                                    <div style={{ fontSize: 14, fontWeight: 600, color: pendingMode === opt.mode ? "var(--accent)" : "var(--fg-2)" }}>
                                        {opt.label}
                                    </div>
                                    <div style={{ fontSize: 12, color: "var(--fg-3)", marginTop: 2 }}>{opt.hint}</div>
                                </button>
                            ))}
                        </div>

                        {pendingMode === "upload" && (
                            <div>
                                <input
                                    type="file"
                                    accept="image/png,image/jpeg,image/webp"
                                    onChange={handleImageFile}
                                    disabled={uploading}
                                />
                                {uploading && (
                                    <p style={{ fontSize: 12, color: "var(--fg-3)", margin: "6px 0 0" }}>Uploading…</p>
                                )}
                                {pendingUpload && (
                                    <img
                                        src={pendingUpload}
                                        alt="Showcase preview"
                                        style={{ height: 90, borderRadius: 8, border: "1px solid var(--rule)", marginTop: 8 }}
                                    />
                                )}
                            </div>
                        )}
                    </FieldRow>

                    {error && (
                        <p style={{ color: "var(--accent-2)", fontSize: 13, margin: "0 0 12px" }}>{error}</p>
                    )}

                    <button
                        onClick={() => submit(true)}
                        disabled={saving || uploading || (pendingMode === "upload" && !pendingUpload)}
                        style={{
                            padding: "8px 20px",
                            borderRadius: 6,
                            border: "1px solid var(--accent)",
                            background: "transparent",
                            color: "var(--accent)",
                            fontSize: 14,
                            fontWeight: 600,
                            cursor: saving || uploading ? "not-allowed" : "pointer",
                            opacity: saving || uploading ? 0.6 : 1,
                        }}
                    >
                        {saving ? "Saving…" : "Feature my site"}
                    </button>
                </>
            ) : (
                <>
                    <div
                        style={{
                            // `--accent-rgb` was never defined anywhere, so this silently
                            // painted the hard-coded fallback — the old agency teal — and
                            // ignored the accent entirely. color-mix needs no rgb triplet.
                            background: "color-mix(in srgb, var(--accent) 8%, transparent)",
                            border: "1px solid var(--accent)",
                            borderRadius: 6,
                            padding: "12px 16px",
                            marginBottom: 18,
                            fontSize: 13,
                            color: "var(--accent)",
                        }}
                    >
                        {saved ? "Preferences saved." : "Your site is opted in. We'll be in touch once it's live."}
                    </div>

                    <FieldRow label="Showcase image">
                        {locked.image ? (
                            <>
                                <img
                                    src={locked.image}
                                    alt="Showcase preview"
                                    style={{ height: 100, borderRadius: 8, border: "1px solid var(--rule)" }}
                                />
                                <p style={{ fontSize: 12, color: "var(--fg-3)", margin: "6px 0 0" }}>
                                    This is your showcase image. To change it, opt out and opt back in.
                                </p>
                            </>
                        ) : (
                            <p style={{ fontSize: 13, color: "var(--fg-3)", margin: 0 }}>
                                {locked.imageMode === "auto"
                                    ? "We couldn't capture a screenshot of your site yet — we'll add one before this goes live. To upload your own instead, opt out and opt back in."
                                    : "No image on file yet."}
                            </p>
                        )}
                    </FieldRow>

                    <FieldRow label="Optional quote (shown with your listing)">
                        <textarea
                            value={quote}
                            onChange={(e) => { setQuote(e.target.value); setSaved(false); }}
                            placeholder="A sentence about working with JDD…"
                            maxLength={300}
                            rows={3}
                            style={{ ...inputStyle, resize: "vertical" }}
                        />
                    </FieldRow>

                    <FieldRow label="How should we credit you?">
                        <div style={{ display: "flex", gap: 8 }}>
                            {([
                                { anon: false, label: "Credit me", hint: "Show my name and link my site" },
                                { anon: true, label: "Anonymous", hint: "Show my quote only, not linked" },
                            ] as const).map((opt) => {
                                const active = anonymous === opt.anon;
                                return (
                                    <button
                                        key={opt.label}
                                        type="button"
                                        onClick={() => { setAnonymous(opt.anon); setSaved(false); }}
                                        aria-pressed={active}
                                        style={{
                                            flex: 1,
                                            textAlign: "left",
                                            padding: "10px 14px",
                                            borderRadius: 8,
                                            border: `1px solid ${active ? "var(--accent)" : "var(--rule)"}`,
                                            background: active ? "color-mix(in srgb, var(--accent) 8%, transparent)" : "transparent",
                                            cursor: "pointer",
                                        }}
                                    >
                                        <div style={{ fontSize: 14, fontWeight: 600, color: active ? "var(--accent)" : "var(--fg-2)" }}>
                                            {opt.label}
                                        </div>
                                        <div style={{ fontSize: 12, color: "var(--fg-3)", marginTop: 2 }}>
                                            {opt.hint}
                                        </div>
                                    </button>
                                );
                            })}
                        </div>
                    </FieldRow>

                    {error && (
                        <p style={{ color: "var(--accent-2)", fontSize: 13, margin: "0 0 12px" }}>{error}</p>
                    )}

                    <div style={{ display: "flex", gap: 12 }}>
                        <button
                            onClick={() => submit(true)}
                            disabled={saving}
                            style={{
                                padding: "8px 20px",
                                borderRadius: 6,
                                border: "none",
                                background: "var(--accent)",
                                color: "var(--on-accent, #fff)",
                                fontSize: 14,
                                fontWeight: 600,
                                cursor: saving ? "not-allowed" : "pointer",
                                opacity: saving ? 0.6 : 1,
                            }}
                        >
                            {saving ? "Saving…" : "Save preferences"}
                        </button>
                        <button
                            onClick={() => submit(false)}
                            disabled={saving}
                            style={{
                                padding: "8px 20px",
                                borderRadius: 6,
                                border: "1px solid var(--rule)",
                                background: "transparent",
                                color: "var(--fg-3)",
                                fontSize: 14,
                                cursor: saving ? "not-allowed" : "pointer",
                                opacity: saving ? 0.6 : 1,
                            }}
                        >
                            Opt out
                        </button>
                    </div>
                </>
            )}
        </SectionCard>
    );
}

function MixedAlertsNote() {
    return (
        <p style={{ fontSize: 14, color: "var(--fg-2)", margin: "0 0 18px", lineHeight: "var(--leading-relaxed, 1.6)" }}>
            {MIXED_ALERTS_NOTE}
        </p>
    );
}

// ── Call alert texts ──────────────────────────────────────────────────────────

/**
 * Self-serve control over the SMS program.
 *
 * The consent wording is re-rendered here from the same constant the agreement page uses,
 * because turning alerts on from this screen is a fresh grant and has to be recorded
 * against words the client actually saw at that moment, not words they saw months ago on
 * a page they no longer remember.
 */
function SmsAlertsSection({
    consent,
    campaign,
    consentCopy,
    mixed,
}: {
    consent: SmsConsentProps | null;
    campaign: OwnerTextCampaign;
    consentCopy: SmsConsentCopy;
    mixed: boolean;
}) {
    // Shown on every plan. It used to return null for Starter, on the pre-reprice belief that
    // Starter had no receptionist and so nothing would ever text. Since 2026-10-12 every tier
    // has one, and the new-lead text goes to every tier — web-only included. Consent is
    // account-wide, so a per-site plan is the wrong thing to gate it on anyway.
    //
    // What it offers follows the campaign, not the plan. The approved (v1) campaign registers
    // the agreement page as the only place consent is collected, so under v1 an owner can turn
    // texts off here and nothing else (Xander, 2026-11-11). The API refuses the rest too.
    return campaign === "v1" ? (
        <SmsAlertsOffOnly consent={consent} mixed={mixed} />
    ) : (
        <SmsAlertsControls consent={consent} consentCopy={consentCopy} mixed={mixed} />
    );
}

/**
 * Text alerts under the v1 campaign: the number they're on, and Turn off. No opt-in, no number
 * change, no consent box, and no new wording: every string here is one the v2 controls already
 * show. An owner with no active texts has nothing to turn off, so sees no card.
 */
function SmsAlertsOffOnly({ consent, mixed }: { consent: SmsConsentProps | null; mixed: boolean }) {
    const active = consent?.status === "granted" || consent?.status === "pending-confirmation";
    const [enabled, setEnabled] = useState(active);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    if (!consent || !active) return null;

    async function turnOff() {
        setSaving(true);
        setError(null);
        try {
            const res = await fetch("/api/portal/sms-consent", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ enabled: false }),
            });
            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                throw new Error((data as { error?: string }).error ?? "Save failed");
            }
            setEnabled(false);
        } catch (e) {
            setError(e instanceof Error ? e.message : "Save failed");
        } finally {
            setSaving(false);
        }
    }

    return (
        <SectionCard title="Text alerts" dataTour="settings-alerts">
            {mixed && <MixedAlertsNote />}
            <div
                style={{
                    background: "color-mix(in srgb, var(--accent) 8%, transparent)",
                    border: "1px solid var(--accent)",
                    borderRadius: 6,
                    padding: "12px 16px",
                    marginBottom: 18,
                    fontSize: 13,
                    color: "var(--accent)",
                }}
            >
                {!enabled
                    ? "Preferences saved."
                    : consent.status === "pending-confirmation"
                      ? "Waiting on your reply to the confirmation text before alerts start."
                      : "Text alerts are on."}
            </div>

            {enabled && (
                <>
                    <FieldRow label="Mobile number for alerts">
                        <input value={consent.phone} readOnly disabled style={inputStyle} />
                    </FieldRow>

                    {error && (
                        <p style={{ color: "var(--accent-2)", fontSize: 13, margin: "0 0 12px" }}>{error}</p>
                    )}

                    <button
                        onClick={turnOff}
                        disabled={saving}
                        style={{
                            padding: "8px 20px",
                            borderRadius: 6,
                            border: "1px solid var(--rule)",
                            background: "transparent",
                            color: "var(--fg-3)",
                            fontSize: 14,
                            cursor: saving ? "not-allowed" : "pointer",
                            opacity: saving ? 0.6 : 1,
                        }}
                    >
                        {saving ? "Saving…" : "Turn off"}
                    </button>
                </>
            )}
        </SectionCard>
    );
}

function SmsAlertsControls({
    consent,
    consentCopy,
    mixed,
}: {
    consent: SmsConsentProps | null;
    consentCopy: SmsConsentCopy;
    mixed: boolean;
}) {
    const active = consent?.status === "granted" || consent?.status === "pending-confirmation";
    const [enabled, setEnabled] = useState(active);
    const [phone, setPhone] = useState(consent?.phone ?? "");
    const [agreed, setAgreed] = useState(active);
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function submit(nextEnabled: boolean) {
        setSaving(true);
        setError(null);
        try {
            const res = await fetch("/api/portal/sms-consent", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ enabled: nextEnabled, phone: nextEnabled ? phone : undefined }),
            });
            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                throw new Error((data as { error?: string }).error ?? "Save failed");
            }
            setEnabled(nextEnabled);
            setAgreed(nextEnabled);
            setSaved(true);
            setTimeout(() => setSaved(false), 3000);
        } catch (e) {
            setError(e instanceof Error ? e.message : "Save failed");
        } finally {
            setSaving(false);
        }
    }

    return (
        <SectionCard title="Text alerts" dataTour="settings-alerts">
            {mixed && <MixedAlertsNote />}
            <p
                style={{
                    fontSize: 14,
                    color: "var(--fg-2)",
                    margin: "0 0 18px",
                    lineHeight: "var(--leading-relaxed, 1.6)",
                }}
            >
                Get a text when a new lead lands in your portal or your receptionist handles a call,
                plus occasional alerts about your account. Optional, and never required to use the service. Full details on our{" "}
                <Link
                    href="/sms-terms"
                    style={{ color: "var(--accent)", textDecoration: "underline" }}
                >
                    SMS Terms
                </Link>{" "}
                page.
            </p>

            {enabled && (
                <div
                    style={{
                        background: "color-mix(in srgb, var(--accent) 8%, transparent)",
                        border: "1px solid var(--accent)",
                        borderRadius: 6,
                        padding: "12px 16px",
                        marginBottom: 18,
                        fontSize: 13,
                        color: "var(--accent)",
                    }}
                >
                    {saved
                        ? "Preferences saved."
                        : consent?.status === "pending-confirmation"
                          ? "Waiting on your reply to the confirmation text before alerts start."
                          : "Text alerts are on."}
                </div>
            )}

            <FieldRow label="Mobile number for alerts">
                <input
                    value={phone}
                    onChange={(e) => {
                        setPhone(e.target.value);
                        setSaved(false);
                    }}
                    placeholder="(907) 555-0142"
                    maxLength={30}
                    style={inputStyle}
                />
            </FieldRow>

            <label
                style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 10,
                    fontSize: 13.5,
                    color: "var(--fg-2)",
                    lineHeight: 1.55,
                    cursor: "pointer",
                    marginBottom: 16,
                }}
            >
                <input
                    type="checkbox"
                    checked={agreed}
                    onChange={(e) => {
                        setAgreed(e.target.checked);
                        setSaved(false);
                    }}
                    style={{ marginTop: 3, accentColor: "var(--accent)" }}
                />
                <span>
                    {splitConsentText(consentCopy.text).map((seg, i) =>
                        seg.kind === "link" ? (
                            <Link
                                key={i}
                                href={seg.href}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                style={{ color: "var(--accent)", textDecoration: "underline" }}
                            >
                                {seg.value}
                            </Link>
                        ) : (
                            <span key={i}>{seg.value}</span>
                        ),
                    )}
                </span>
            </label>

            {error && (
                <p style={{ color: "var(--accent-2)", fontSize: 13, margin: "0 0 12px" }}>{error}</p>
            )}

            <div style={{ display: "flex", gap: 12 }}>
                <button
                    onClick={() => submit(true)}
                    disabled={saving || !agreed}
                    style={{
                        padding: "8px 20px",
                        borderRadius: 6,
                        border: "none",
                        background: "var(--accent)",
                        color: "var(--on-accent, #fff)",
                        fontSize: 14,
                        fontWeight: 600,
                        cursor: saving || !agreed ? "not-allowed" : "pointer",
                        opacity: saving || !agreed ? 0.6 : 1,
                    }}
                >
                    {saving ? "Saving…" : enabled ? "Update number" : "Turn on text alerts"}
                </button>
                {enabled && (
                    <button
                        onClick={() => submit(false)}
                        disabled={saving}
                        style={{
                            padding: "8px 20px",
                            borderRadius: 6,
                            border: "1px solid var(--rule)",
                            background: "transparent",
                            color: "var(--fg-3)",
                            fontSize: 14,
                            cursor: saving ? "not-allowed" : "pointer",
                            opacity: saving ? 0.6 : 1,
                        }}
                    >
                        Turn off
                    </button>
                )}
            </div>
        </SectionCard>
    );
}

// ── Cancellation ──────────────────────────────────────────────────────────────

// ── Exports ───────────────────────────────────────────────────────────────────

/**
 * The account's signed agreements. Account-wide on purpose: the master governs every site, so an
 * Enterprise client sees the same list whichever site is selected, each addendum named by site.
 * The link is a plain download; the route checks the session's account on every request.
 */
function agreementTitle(a: AccountAgreement): string {
    if (a.kind === "addendum") return "Addendum";
    // A master accepted before v6.0 keeps the name it was accepted under (item O2).
    if (a.legacyAgreement) return "Service Agreement";
    return a.current ? "Terms of Service" : "Earlier Terms of Service";
}

function AgreementsSection({ agreements }: { agreements: AccountAgreement[] }) {
    return (
        <SectionCard title="Your terms">
            {agreements.length === 0 ? (
                <p className="px-5 py-4 text-sm" style={{ color: "var(--fg-2)" }}>
                    No accepted terms yet.
                </p>
            ) : (
                <ul>
                    {agreements.map((a) => (
                        <li
                            key={a.id}
                            className="flex items-center justify-between gap-4 px-5 py-3.5 border-b last:border-b-0"
                            style={{ borderColor: "var(--rule)" }}
                        >
                            <div className="min-w-0">
                                <p className="text-sm" style={{ color: "var(--fg)" }}>
                                    {agreementTitle(a)}
                                    {a.siteName ? `: ${a.siteName}` : ""}
                                </p>
                                <p className="text-xs mt-0.5" style={{ color: "var(--fg-3)" }}>
                                    Accepted {SIGNED_DATE.format(new Date(a.signedAt))}
                                </p>
                            </div>
                            <a
                                href={`/api/portal/agreements/${a.id}`}
                                download
                                className="text-sm underline shrink-0"
                                style={{ color: "var(--accent)" }}
                            >
                                Download
                            </a>
                        </li>
                    ))}
                </ul>
            )}
        </SectionCard>
    );
}

const SIGNED_DATE = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });

/**
 * The way to More › Review message from Settings (Xander, 2026-11-19: "Settings › Account"),
 * for desktop, which has no More tab. Growth and Enterprise only, like the Review button it sets
 * the text for. The approved label is the only text.
 */
function ReviewMessageLink({ site }: { site: PortalSiteProps }) {
    // `messaging` on the plan, not `crm`: Starter + AI has Customers but sends no review requests.
    if (!site.features?.messaging || site.features.messaging.state === "not-on-plan") return null;
    return (
        <Link
            href={tabHref("more/review", site.slug)}
            data-tour="settings-review"
            // Same box as the SectionCards around it.
            className="rounded-lg border mb-6 flex items-center gap-3 px-5 py-4 min-h-[56px] hover:bg-[var(--surface)]"
            style={{ borderColor: "var(--rule)", color: "var(--fg)", textDecoration: "none" }}
        >
            <span
                aria-hidden="true"
                className="grid place-items-center w-8 h-8 rounded-lg shrink-0"
                style={{ background: "#f5a623", color: "#1c1405" }}
            >
                <Star size={17} weight="fill" />
            </span>
            <span className="flex-1 font-semibold">Review message</span>
            <CaretRight size={16} style={{ color: "var(--fg-3)" }} />
        </Link>
    );
}

// ── Review funnel QR ────────────────────────────────────────────────────────

/**
 * The review funnel's QR code and shareable link.
 *
 * The QR encodes the site's public `/review` page — the funnel that sends happy customers to
 * Google and brings unhappy ones here privately. It is meant to go on an invoice, a receipt, a
 * counter card or a truck, so the card gives the owner the three things that takes: the code to
 * put on the thing, the plain link to paste, and a way to get the code out as a file or on paper.
 *
 * The SVG is generated on the server and handed down, so Copy/Download/Print are pure client work
 * on a string already in hand — no network call when the card renders or when a button is pressed.
 */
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
        if (!w) return; // Popup blocked — Download is the fallback.
        // The URL comes from the site's own domain, but it still gets escaped before it goes into
        // the popup's HTML — a domain with an HTML metacharacter in it shouldn't be able to break
        // out of the <p>. (The SVG is generated server-side by the QR library, not user text.)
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
                anyone unhappy reaches you privately under Reviews. Put this code on receipts,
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

export default function SettingsSection({
    site,
    accountEmail,
    accountProfile,
    smsConsent,
    smsCampaign,
    smsConsentCopy,
    agreements,
    textAlertSites = "all",
    reviewFunnel,
}: SettingsSectionProps) {
    // Settings › Account, regridded for the review-funnel QR (2026-11-30). A narrower column so
    // the cards aren't full-bleed. The top row pairs the two things a client reads off at a glance
    // — who we contact, and the code to share — side by side on desktop; everything they change or
    // only download stacks full-width beneath, in the approved order.
    //
    // On a phone the QR comes FIRST: it's the one thing an owner opens this page on their phone to
    // grab. It is DOM-first for that reason, and `md:order-*` swaps it back to the right on desktop
    // so Contact info still reads left-to-right there.
    return (
        <div className="max-w-4xl">
            <div className="grid md:grid-cols-2 md:gap-x-6">
                {/* QR is DOM-first so it leads on a phone; order-2 puts it on the right on desktop. */}
                <div className="md:order-2">
                    <QrSection funnel={reviewFunnel} />
                </div>
                <div className="md:order-1">
                    <ProfileSection accountEmail={accountEmail} profile={accountProfile} />
                </div>
            </div>
            {textAlertSites !== "none" && (
                <SmsAlertsSection
                    consent={smsConsent}
                    campaign={smsCampaign}
                    consentCopy={smsConsentCopy}
                    mixed={textAlertSites === "mixed"}
                />
            )}
            <ReviewMessageLink site={site} />
            <FeaturedSection site={site} />
            <AgreementsSection agreements={agreements} />
        </div>
    );
}
