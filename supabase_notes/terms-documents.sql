-- supabase_notes/terms-documents.sql
--
-- Terms & conditions (and privacy policy) stored in the database, not in
-- code — built 2026-11-16. The admin updates them from the dashboard
-- (admin-update-terms edge function); the app and the landing page read
-- the same row, so there is one source of truth, and both show
-- "Updated <Month Year>" from the edit date. No code deploy to update.
--
-- Run once in the SQL editor. Re-runnable (the table + policies are
-- IF NOT EXISTS / dropped first; the seed INSERT only runs when the
-- 'terms' row does not exist yet, so re-running never overwrites an
-- edit the admin made in the dashboard).
--
-- RLS: anyone (including logged-out readers) can SELECT a document —
-- terms must be readable before signup. No client INSERT / UPDATE /
-- DELETE: only the admin-update-terms edge function (service role) writes.
-- The 'privacy' row is NOT seeded here; the admin creates it from the
-- dashboard editor when the privacy text is ready.

create table if not exists public.terms_documents (
  slug text primary key,
  title text not null,
  content text not null,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

alter table public.terms_documents enable row level security;

drop policy if exists "terms_documents_select_public" on public.terms_documents;
create policy "terms_documents_select_public" on public.terms_documents
  for select using (true);

-- No client write policies on purpose: writes go through the
-- admin-update-terms edge function (service role + is_admin check).

-- Seed the detailed escrow / dispute terms (the first version). Only
-- inserts when the row is missing — re-running this file never clobbers
-- an admin edit. The content is Markdown; the app and landing render it
-- with a small shared renderer (no raw HTML is rendered).
insert into public.terms_documents (slug, title, content)
select 'terms', 'Terms & Conditions', $terms$
# Vendi Marketplace — Terms & Conditions

## 1. About Vendi

Vendi Marketplace ("Vendi", "we", "us") is an escrow marketplace for students and community members of Nigerian tertiary institutions. Vendi provides the platform, holds buyers' payments in escrow, and mediates disputes. Vendi is a technology facilitator and marketplace mediator — it is not the seller of any item listed, and it does not deliver items.

By accessing or using Vendi, you agree to be bound by these terms. If you do not agree, do not use Vendi.

## 2. Definitions

- **Buyer**: the user who pays for an item.
- **Seller**: the user who lists and sells an item.
- **Escrow**: the payment for an order, held by Vendi. Neither party can access it until the order is completed or refunded under these terms.
- **Inspection Window**: the 24-hour period that starts when the buyer confirms receipt of an item.
- **Dispute**: a formal claim raised by the buyer from the order, asking Vendi to review the transaction.
- **Admin**: a Vendi administrator who reviews disputes and decides where held funds go.
- **Settlement**: the point at which a payout becomes withdrawable in the seller's wallet, determined by the payment method and the day of the week.

## 3. How escrow works

1. The buyer pays for an item through Vendi. The full amount is held in escrow. The seller does not receive any part of it at this point.
2. The buyer and seller arrange a meetup on campus. The buyer inspects the item in person before confirming.
3. The buyer confirms receipt in the app. Confirming does **not** pay the seller — it starts the 24-hour Inspection Window.
4. If the buyer raises no dispute in 24 hours, the payout releases to the seller automatically. The buyer does not need to do anything else.
5. If the buyer raises a dispute inside the window, the payout freezes and an Admin reviews it. Nothing is released automatically while a dispute is open.

The seller's payout is the item price minus the platform fee shown at checkout. The buyer pays the payment-provider fee on top of the item price, as a separate line, before paying.

## 4. The Inspection Window

- The Inspection Window is **24 hours**, the same for every seller — verified or not, new or established.
- It starts the moment the buyer taps "Confirm Receipt" in the app.
- The buyer may raise a dispute at any time inside the window. Raising a dispute **freezes the clock**: the window does not expire while the dispute is open, and the payout cannot release until the Admin resolves it.
- If the buyer cancels a dispute, the window keeps running from when it was confirmed.
- The window does not apply to platform fees (verification and sponsorship fees), which are not product orders and cannot be disputed.

## 5. Settlement — when the seller can withdraw

A released payout is credited to the seller's wallet as a pending balance. It becomes withdrawable only when the underlying payment settles:

- **Card**: the next day by 22:00 WAT, excluding weekends. A card payment made on Friday settles on Monday by 22:00 WAT.
- **Bank transfer**: the same day by 22:00 WAT.
- **Wallet**: the same day by 22:00 WAT (the money was already settled when the buyer funded their wallet).

Card settlements never fall on a weekend. Wallet and transfer settlements happen on the same day, including weekends. Vendi will never promise a payout before the underlying payment has settled, and the seller's withdrawable balance is limited to settled funds.

## 6. Disputes

### 6.1 Raising a dispute

The buyer raises a dispute from the order in the app, before or inside the Inspection Window, stating what went wrong and attaching any evidence. Only the buyer of that order can raise it. Raising a dispute freezes the payout immediately.

### 6.2 Contact stays open

Buyer and seller keep communicating during a dispute — in-app chat, WhatsApp and phone calls are **not** locked — so they can arrange a return or resolve the matter between themselves. If they resolve it, the buyer may cancel the dispute and the escrow resumes.

### 6.3 The Admin's decision

An Admin reviews the dispute, the order, and the conversation between the parties, and decides where the held funds go. The Admin's decision is final for the escrow.

- **Funds to the seller**: the buyer keeps the item and the seller is paid (item price minus the platform fee).
- **Funds to the buyer**: the seller is notified to arrange collecting the item back. The buyer keeps the item until the seller collects it.

### 6.4 Return and refund

When the Admin decides the funds go to the buyer:

1. The seller arranges to collect the item from the buyer.
2. The seller confirms in the app that the item is back in their hands. **That confirmation is what moves the refund** — the buyer is refunded in full (see section 7) and the dispute closes.
3. If the seller does not show up or does not confirm, the buyer keeps the item, the money stays held, and Vendi keeps contacting the seller. **Nothing is released automatically.** The Admin keeps following up with both parties until the Admin decides on the conversation.
4. If the buyer does not show up either, the money stays held until the Admin decides on the conversation.

There is no fixed deadline for a return. The Admin follows up until the matter is resolved. As a practical guideline, if a party stops replying for about a week despite repeated messages, the Admin may decide on the evidence available. The Admin's decision is final for the escrow.

### 6.5 What does not decide a dispute

Vendi does not decide a dispute from "proof" alone. A handover photo, a chat message, or a phone call does not prove a return happened — a photo can be taken with anyone, a message can be written by anyone, and a call leaves no record. The Admin decides from the whole conversation and the parties' conduct, and the refund moves only on the seller's in-app confirmation (or the Admin forcing it after follow-up).

## 7. Refunds

- A refund is made **in full**: the buyer receives the item price plus the payment-provider fee they paid on top. Vendi takes no platform fee from a refund.
- A refund is made only after the seller confirms the returned item is back (section 6.4), or after the Admin forces it following the follow-up in section 6.4.
- A refund goes to the buyer's Vendi wallet, not to the original payment method.
- There are no partial refunds. A dispute ends with the full amount going to one party (or the seller being paid in full) — never a split.

## 8. The seller's obligations

- List items accurately: the title, photos, description and specifications must match the item. A materially misdescribed item is grounds for a dispute and a full refund.
- Meet the buyer as arranged, and allow a proper inspection before the buyer confirms.
- If the Admin decides a refund, collect the item from the buyer and confirm in the app once it is back. A seller who refuses to collect, or who confirms falsely, may have their account restricted or banned.
- Do not ask the buyer to pay outside Vendi, and do not ask the buyer to confirm receipt before inspecting the item.

## 9. The buyer's obligations

- Inspect the item thoroughly at the meetup before confirming receipt. Confirming starts the 24-hour window — it is not a formality.
- Raise a dispute inside the window if the item is wrong, damaged, or not as described. After the window expires with no dispute, the payout releases and cannot be reversed through Vendi.
- If a refund is decided, make the item available for the seller to collect, and communicate in good faith about the handover.
- Do not raise a dispute to obtain a free item: the refund requires the item to go back to the seller.

## 10. Fees

- **Platform fee**: a percentage of the item price, deducted from the seller's payout. The percentage is set per institution and shown at checkout before the buyer pays. The fee is captured at the time of the order and does not change for that order if the fee changes later.
- **Verification**: a one-time fee of ₦1,500 for a verification badge, until revoked. A rejected verification may be retried for free.
- **Sponsorship**: ₦1,000 for 7 days per listing.
- **Payment-provider fee**: charged by the payment provider on top of the item price, shown as its own line before the buyer pays. It is not refundable by the provider; on a full refund under section 7, Vendi returns it to the buyer from its own funds.

## 11. Prohibited items and conduct

Listing illegal substances, weapons, counterfeit goods, hazardous materials, or academic examination materials intended for malpractice is strictly prohibited. Harassment, scam attempts, impersonation, fraudulent identification, or moving transactions outside the platform to bypass escrow will result in immediate termination of trading privileges and may be reported to the relevant university authorities.

## 12. Limitation of liability

Vendi provides a secure escrow framework, identity verification, and dispute mediation. Vendi is not a party to the sale of any item and does not guarantee the quality, safety, or legality of any item. Users remain responsible for exercising personal caution during physical meetups on campus. To the extent permitted by law, Vendi's liability for any order is limited to the amount held in escrow for that order.

## 13. Governing law

These terms are governed by the laws of the Federal Republic of Nigeria. Any dispute arising from these terms that cannot be resolved through Vendi's dispute process shall be resolved in the courts of Nigeria.

## 14. Changes to these terms

Vendi may update these terms from time to time. The current version is always the one shown here, with the date it was last updated. Continued use of Vendi after an update means you accept the updated terms.
$terms$
where not exists (select 1 from public.terms_documents where slug = 'terms');
