// src/app/dispute/page.tsx
//
// The dispute page for ONE order (?ref=...). It is smart: it shows the
// right thing for the state of the order.
//   - a dispute already exists  -> the dispute details (DisputeStatus)
//   - no dispute yet, you are the buyer, order still pending
//     -> the raise-dispute form (two variants: before you confirmed
//     receipt, and inside the 24-hour inspection window)
//   - you are the seller / the order is already processed / it is a fee
//     -> a plain explanation instead of the form
//
// This replaces the old copy of the disputes LIST that used to live here
// (Raise Dispute on the order page linked here and showed a list again).
// The list lives at /disputes; this page is one dispute.
"use client";

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams, useRouter } from 'next/navigation';
import useSWR, { mutate as globalMutate } from 'swr';
import { supabase } from '@/lib/supabase';
import { safeBack } from '@/shared/safeBack';
import { Button } from '@/shared/Button';
import { Skeleton } from '@/shared/Skeleton/Skeleton';
import IonIcon from '@/shared/Icon/Icon';
import { DisputeStatus } from './DisputeStatus';
import { showGlobalToast } from '@/shared/Toast/Toast';
import { PullSpinner } from '@/shared/Loaders/PullSpinner';
import {
  chevronBackOutline,
  shieldCheckmarkOutline,
  imageOutline,
  closeCircleOutline,
  timeOutline,
  alertCircleOutline,
  lockClosedOutline,
} from 'ionicons/icons';

type DisputeDetail = {
  userId: string;
  transaction: any;
  product: { id?: string; title?: string; images?: any } | null;
  dispute: any | null;
  seller: { id: string; full_name: string } | null;
  buyer: { id: string; full_name: string } | null;
  adminThreadId: string | null;
};

async function fetchDisputeDetail(ref: string): Promise<DisputeDetail | null> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;

  const { data: transaction, error: txError } = await supabase
    .from('transactions')
    .select('*')
    .eq('reference', ref)
    .maybeSingle();
  if (txError) throw txError;
  if (!transaction) return { userId: user.id, transaction: null, product: null, dispute: null, seller: null, buyer: null, adminThreadId: null };

  const buyerId = (transaction as any).buyer_id || (transaction as any).user_id;
  const [productRes, disputeRes, sellerRes, buyerRes, threadRes] = await Promise.all([
    transaction.product_id
      ? supabase.from('products').select('id,title,images').eq('id', transaction.product_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    supabase.from('disputes')
      // H-23: explicit column list — never select('*') on disputes. The
      // admin's private scratchpad (internal_notes) and the admin's
      // decision note (admin_notes) are NOT for the parties to read from
      // this page (the decision reason still reaches both parties in the
      // resolve push notification). The column revoke itself lives in
      // revoke-internal-notes-select.sql (another track).
      .select('id,transaction_ref,buyer_id,seller_id,product_id,reason,description,images,status,resolved_by,resolved_at,created_at,updated_at')
      .eq('transaction_ref', ref).maybeSingle(),
    transaction.seller_id
      ? supabase.from('users').select('id,full_name').eq('id', transaction.seller_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    buyerId
      ? supabase.from('users').select('id,full_name').eq('id', buyerId).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    supabase.from('admin_threads').select('id').eq('user_id', user.id).order('created_at', { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (productRes.error) throw productRes.error;
  if (disputeRes.error) throw disputeRes.error;

  return {
    userId: user.id,
    transaction,
    product: productRes.data ?? null,
    dispute: disputeRes.data ?? null,
    seller: sellerRes.data ?? null,
    buyer: buyerRes.data ?? null,
    adminThreadId: (threadRes.data as any)?.id ?? null,
  };
}

const REASONS = [
  'Item not as described',
  'Item is damaged or faulty',
  'Item never received',
  'Seller did not show up',
  'Wrong item delivered',
  'Other',
];

const MAX_EVIDENCE = 3;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

/** Upload one evidence photo through upload-media; returns the public URL. */
async function uploadEvidenceFile(file: File): Promise<string> {
  const dataUrl: string = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Could not read that photo'));
    };
    reader.onerror = () => reject(new Error('Could not read that photo'));
    reader.readAsDataURL(file);
  });
  const base64Data = dataUrl.split(',')[1];
  if (!base64Data) throw new Error('Could not read that photo');
  const { data: { session } } = await supabase.auth.getSession();
  const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/upload-media`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${session?.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ base64Data, mimeType: file.type || 'image/jpeg' }),
  });
  const data = await res.json();
  if (!res.ok || !data?.url) throw new Error(data?.error || 'Photo upload failed');
  return String(data.url);
}

function windowLabel(endsAtIso: string): string {
  // TEST ONLY — revert "2-minute" to "24-hour" before launch.
  const ms = new Date(endsAtIso).getTime() - Date.now();
  if (ms <= 0) return 'The 2-minute window has ended';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `${h}h ${m}m left of the 2-minute window` : `${m}m left of the 2-minute window`;
}

function RaiseDisputeForm({
  detail,
  onRaised,
}: {
  detail: DisputeDetail;
  onRaised: () => void;
}) {
  const router = useRouter();
  const { transaction, product, seller } = detail;
  const md = (transaction?.metadata ?? {}) as any;
  const inspectionEndsAt: string | null = md.inspection_ends_at ?? null;
  const inWindow = !!inspectionEndsAt && new Date(inspectionEndsAt).getTime() > Date.now();

  const [reason, setReason] = useState(REASONS[0]);
  const [description, setDescription] = useState('');
  const [photos, setPhotos] = useState<File[]>([]);
  const [photoPreviews, setPhotoPreviews] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  // The bottom bar is portaled to document.body (below) — it only exists
  // on the client, so this guards the portal until after mount.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  const fileRef = useRef<HTMLInputElement>(null);

  // Revoke object URLs when the photos change / the form unmounts.
  useEffect(() => () => { photoPreviews.forEach((u) => URL.revokeObjectURL(u)); }, [photoPreviews]);

  const addPhotos = (files: FileList | null) => {
    if (!files) return;
    const next: File[] = [];
    const nextPreviews: string[] = [];
    for (const f of Array.from(files)) {
      if (photos.length + next.length >= MAX_EVIDENCE) break;
      if (!f.type.startsWith('image/')) { setErrorMsg('Only photos can be attached as evidence.'); continue; }
      if (f.size > MAX_PHOTO_BYTES) { setErrorMsg('Each photo must be under 5 MB.'); continue; }
      next.push(f);
      nextPreviews.push(URL.createObjectURL(f));
    }
    if (next.length > 0) {
      setPhotos((p) => [...p, ...next]);
      setPhotoPreviews((p) => [...p, ...nextPreviews]);
      setErrorMsg('');
    }
  };

  const removePhoto = (i: number) => {
    URL.revokeObjectURL(photoPreviews[i]);
    setPhotos((p) => p.filter((_, idx) => idx !== i));
    setPhotoPreviews((p) => p.filter((_, idx) => idx !== i));
  };

  const handleSubmit = async () => {
    if (!description.trim()) { setErrorMsg('Please describe what went wrong.'); return; }
    setSubmitting(true);
    setErrorMsg('');
    try {
      // Evidence photos first (optional — the dispute can go in without them).
      let imageUrls: string[] = [];
      if (photos.length > 0) {
        setUploading(true);
        imageUrls = await Promise.all(photos.map((f) => uploadEvidenceFile(f)));
        setUploading(false);
      }

      const { data: { session } } = await supabase.auth.getSession();
      const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/raise-dispute`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session?.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transactionRef: transaction.reference,
          reason,
          description: description.trim(),
          images: imageUrls,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not raise the dispute');

      showGlobalToast('Dispute raised. The payout is frozen while the admin reviews it.', 'success');
      onRaised();
    } catch (error: any) {
      setUploading(false);
      setErrorMsg(error.message || 'Could not raise the dispute. Please try again.');
      setSubmitting(false);
    }
  };

  const amount = Math.abs(Number(transaction.amount) || 0);

  return (
    <div className="w-full min-h-screen bg-gray-50 dark:bg-background text-gray-900 dark:text-white pb-32">
      <header className="sticky top-0 left-0 right-0 z-50 w-full bg-gray-50 dark:bg-background">
        <div className="flex w-full items-center px-3 h-12 max-w-2xl mx-auto">
          <button onClick={() => safeBack(router)} aria-label="Back" className="p-1.5 -ml-1.5 text-gray-900 dark:text-white active:scale-95 transition-transform rounded-full">
            <IonIcon icon={chevronBackOutline} className="text-2xl block" />
          </button>
          <h1 className="text-[13px] font-black uppercase tracking-widest leading-tight text-gray-900 dark:text-white ml-2">
            Raise Dispute
          </h1>
        </div>
      </header>

      <div className="max-w-2xl mx-auto px-4 mt-2 space-y-6">
        {/* What this is about */}
        <div className="px-2 pt-2">
          {product?.title && (
            <h2 className="text-lg font-black leading-snug tracking-tight text-gray-900 dark:text-white mb-1">
              {product.title}
            </h2>
          )}
          <p className="text-2xl font-black text-orange-500 tracking-tight">₦{amount.toLocaleString()}</p>
          <div className="flex items-center gap-1.5 mt-1.5 text-xs font-bold text-gray-500 dark:text-gray-400">
            <IonIcon icon={lockClosedOutline} className="text-sm" />
            <span>
              {seller?.full_name ? `Bought from ${seller.full_name} · ` : ''}held in escrow
            </span>
          </div>
        </div>

        {/* Guidance — the rules, in plain language, for this stage */}
        <div className="flex gap-3 rounded-2xl p-4 bg-orange-50 dark:bg-orange-900/20">
          <IonIcon icon={inWindow ? timeOutline : alertCircleOutline} className="text-2xl text-orange-500 flex-shrink-0" />
          <div>
            <p className="text-sm font-black text-orange-600 dark:text-orange-400">
              {inspectionEndsAt
                ? inWindow
                  ? windowLabel(inspectionEndsAt)
                  : 'The 2-minute window has ended' // TEST ONLY — revert to "24-hour" before launch
                : 'You have not confirmed receipt yet'}
            </p>
            <p className="text-xs text-gray-600 dark:text-gray-400 font-medium leading-relaxed mt-1">
              {inspectionEndsAt
                ? 'Raising a dispute now freezes the payout and stops the clock. An admin reviews it and decides where the money goes — the money stays held until the admin decides, and nothing is released automatically.'
                : 'Raising a dispute now freezes the payment — the seller will not be paid while the admin reviews it. You can still talk to the seller (chat, WhatsApp and calls stay open) to sort it out or arrange a return.'}
            </p>
          </div>
        </div>

        {/* Reason */}
        <div className="px-2">
          <label className="text-[10px] text-gray-500 dark:text-gray-400 font-bold uppercase tracking-widest block mb-2">
            What went wrong?
          </label>
          <div className="flex flex-wrap gap-2">
            {REASONS.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setReason(r)}
                className={`px-4 py-2.5 rounded-full text-sm font-bold transition-all active:scale-[0.98] ${
                  reason === r
                    ? '!bg-orange-500 !text-white'
                    : '!bg-gray-100 dark:!bg-gray-800 text-gray-700 dark:text-gray-300'
                }`}
              >
                {r}
              </button>
            ))}
          </div>
        </div>

        {/* Description */}
        <div className="px-2">
          <label className="text-[10px] text-gray-500 dark:text-gray-400 font-bold uppercase tracking-widest block mb-2">
            Describe what happened
          </label>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={5}
            placeholder="e.g. The phone screen has a crack that was not in the photos, and the seller said it was faultless."
            className="w-full rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800/60 px-4 py-3 text-sm text-gray-900 dark:text-white placeholder:text-gray-400 outline-none focus:border-orange-500 resize-none"
          />
          <p className="text-[11px] text-gray-400 dark:text-gray-500 mt-1.5">
            Be specific — the admin decides from what you write here and the conversation with the seller.
          </p>
        </div>

        {/* Evidence photos (optional) */}
        <div className="px-2">
          <label className="text-[10px] text-gray-500 dark:text-gray-400 font-bold uppercase tracking-widest block mb-2">
            Evidence photos <span className="normal-case font-medium">(optional, up to {MAX_EVIDENCE})</span>
          </label>
          <div className="flex gap-2 flex-wrap">
            {photoPreviews.map((src, i) => (
              <div key={i} className="relative w-20 h-20 rounded-2xl overflow-hidden bg-gray-100 dark:bg-gray-800">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={src} alt="" className="w-full h-full object-cover" />
                <button
                  type="button"
                  onClick={() => removePhoto(i)}
                  aria-label="Remove photo"
                  className="absolute top-1 right-1 w-6 h-6 rounded-full bg-black/60 text-white flex items-center justify-center active:scale-95"
                >
                  <IonIcon icon={closeCircleOutline} className="text-base" />
                </button>
              </div>
            ))}
            {photos.length < MAX_EVIDENCE && (
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="w-20 h-20 rounded-2xl bg-gray-100 dark:bg-gray-800 flex flex-col items-center justify-center gap-1 text-gray-400 dark:text-gray-500 active:opacity-70 transition-opacity"
              >
                <IonIcon icon={imageOutline} className="text-2xl" />
                <span className="text-[10px] font-bold">Add photo</span>
              </button>
            )}
          </div>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => { addPhotos(e.target.files); e.target.value = ''; }}
          />
        </div>

        {errorMsg && (
          <p className="text-center text-red-500 font-bold text-sm px-2">{errorMsg}</p>
        )}
      </div>

      {/* BOTTOM FIXED NAV — portaled to document.body, like the buy and
          order pages. A fixed bar inside the page gets hijacked by the
          page-transition zoom (a transform on an ancestor makes `fixed`
          behave like `absolute`) and by the rubber-band bounce, so it
          rides up with the content and snaps back. Outside the page it
          stays pinned to the viewport. */}
      {mounted && createPortal(
        <div className="fixed bottom-0 left-0 right-0 z-[90] bg-gray-50 dark:bg-background border-t border-gray-200 dark:border-gray-800 p-4 pt-3 pb-[max(1rem,var(--sab))]">
          <div className="max-w-2xl mx-auto">
            <Button
              onClick={handleSubmit}
              disabled={submitting || !description.trim()}
              className={`w-full !py-3.5 !rounded-full text-xs font-bold transition-all duration-300 ${description.trim() ? '!bg-orange-500 active:scale-[0.98]' : '!bg-gray-300 dark:!bg-gray-700 !text-gray-500'}`}
            >
              {uploading ? 'Uploading photos…' : submitting ? 'Raising dispute…' : 'Raise Dispute — Freeze Payout'}
            </Button>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

function InfoCard({ icon, title, body, actionLabel, onAction }: {
  icon: any;
  title: string;
  body: string;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <div className="w-full min-h-screen bg-gray-50 dark:bg-background text-gray-900 dark:text-white pb-32">
      <div className="max-w-2xl mx-auto px-4 pt-24 flex flex-col items-center text-center">
        <IonIcon icon={icon} className="text-6xl text-gray-300 dark:text-gray-600 mb-4" />
        <p className="text-base font-bold text-gray-800 dark:text-gray-200">{title}</p>
        <p className="text-xs text-gray-500 dark:text-gray-400 mt-2 max-w-[280px] leading-relaxed">{body}</p>
        <Button onClick={onAction} className="mt-6 px-8 !py-3 !rounded-full text-sm">{actionLabel}</Button>
      </div>
    </div>
  );
}

export default function DisputePage() {
  const params = useSearchParams();
  const txRef = params.get('ref');
  const router = useRouter();

  const { data: detail, error, isLoading, mutate } = useSWR(
    txRef ? `dispute-detail-${txRef}` : null,
    () => fetchDisputeDetail(txRef!),
    { revalidateOnFocus: false }
  );

  useEffect(() => {
    if (!isLoading && detail === null) router.push('/login');
  }, [isLoading, detail, router]);

  const backToOrder = () => {
    // Go BACK through history, never push a new order entry: pushing here
    // is what looped order <-> dispute forever — the order page's back is
    // router.back(), so each dispute-back stacked another order on top
    // and the transactions list was never reached. Only push when the
    // dispute page was opened directly with nothing behind it (deep link
    // / notification tap), so back still lands on the order then.
    if (typeof window !== 'undefined' && window.history.length > 1) {
      router.back();
    } else if (txRef) {
      router.push(`/order?ref=${txRef}`);
    } else {
      router.push('/');
    }
  };

  if (isLoading || detail === undefined) {
    return (
      <div className="w-full min-h-screen bg-background flex flex-col items-center justify-center gap-4">
        <PullSpinner spinning size={36} />
        <p className="text-sm font-medium text-muted-foreground">Loading dispute…</p>
      </div>
    );
  }

  if (error) {
    return (
      <InfoCard
        icon={alertCircleOutline}
        title="Couldn't load this dispute."
        body="Check your connection and try again."
        actionLabel="Go Back"
        onAction={() => router.back()}
      />
    );
  }

  const { transaction, dispute, userId } = detail ?? {};
  // `transaction` only exists when `detail` loaded, but TypeScript cannot
  // see that through the `?? {}` above — the `!detail` narrows it so the
  // DisputeStatus / RaiseDisputeForm uses below type-check.
  if (!detail || !transaction) {
    return (
      <InfoCard
        icon={shieldCheckmarkOutline}
        title="Order not found."
        body="This transaction may have been removed or does not exist."
        actionLabel="Go Back"
        onAction={() => router.back()}
      />
    );
  }

  const buyerId = (transaction as any).buyer_id || (transaction as any).user_id;
  const isBuyer = userId === buyerId;
  const isSeller = userId === transaction.seller_id;
  if (!isBuyer && !isSeller) {
    return (
      <InfoCard
        icon={lockClosedOutline}
        title="You are not part of this order."
        body="Only the buyer and the seller can see a dispute on it."
        actionLabel="Go Back"
        onAction={() => router.back()}
      />
    );
  }

  // A dispute exists: the details view (timeline, return step, admin channel).
  if (dispute) {
    return (
      <DisputeStatus
        transaction={transaction}
        product={detail.product}
        dispute={dispute}
        canCancel={isBuyer && dispute.status === 'open'}
        isSeller={isSeller}
        adminThreadId={detail.adminThreadId}
        onBack={backToOrder}
        onDisputeChanged={() => { void mutate(); }}
      />
    );
  }

  // No dispute yet.
  const isFee = /^(MONFEE|VERFEE)-/.test(String(transaction.reference)) || !transaction.product_id;
  if (isFee) {
    return (
      <InfoCard
        icon={shieldCheckmarkOutline}
        title="Fees cannot be disputed."
        body="This is a platform fee, not a product order — there is nothing to inspect or return."
        actionLabel="View Receipt"
        onAction={backToOrder}
      />
    );
  }
  if (!isBuyer) {
    return (
      <InfoCard
        icon={shieldCheckmarkOutline}
        title="Only the buyer can raise a dispute."
        body="If you are the seller and something is wrong, reply to the buyer in chat or wait for the admin — the buyer raises the dispute."
        actionLabel="View Order"
        onAction={backToOrder}
      />
    );
  }
  if (transaction.status !== 'pending') {
    return (
      <InfoCard
        icon={shieldCheckmarkOutline}
        title="This order can no longer be disputed."
        body={transaction.status === 'disputed'
          ? 'It is already under dispute.'
          : `It is already ${transaction.status} — the money has moved.`}
        actionLabel="View Order"
        onAction={backToOrder}
      />
    );
  }

  return <RaiseDisputeForm detail={detail} onRaised={() => { void mutate(); }} />;
}
