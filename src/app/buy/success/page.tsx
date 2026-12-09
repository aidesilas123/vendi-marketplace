// src/app/buy/success/page.tsx — Payment success screen.
//
// Shown right after a purchase (wallet or Flutterwave) instead of flashing
// the buy page and jumping straight to the order: an animated check
// draws in, confetti in different colours falls, and the buyer chooses
// when to view the order. The buy page replaces itself with this route,
// so pressing back goes to where the buyer came from — never back to
// the (now sold) buy page. The screen only reads the order by ref; it
// never reconciles or notifies, so refreshing it is harmless.

"use client";

import type { CSSProperties } from "react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useIsCurrentPage } from "@/shared/Navigation/IsCurrentPageContext";
import { useRouter, useSearchParams } from "next/navigation";
import useSWR from "swr";
import { supabase } from "@/lib/supabase";
import { Button } from "@/shared/Button";
import { Skeleton } from "@/shared/Skeleton/Skeleton";

const CONFETTI_COLORS = [
  "#f97316",
  "#22c55e",
  "#3b82f6",
  "#ec4899",
  "#eab308",
  "#8b5cf6",
];

// Deterministic per-piece values (no Math.random at render — the page is
// statically prerendered, so random values would mismatch on hydration).
const CONFETTI = Array.from({ length: 28 }, (_, i) => ({
  left: (i * 37.31 + 11) % 100,
  delay: (i * 0.37) % 1.2,
  duration: 2.4 + ((i * 0.53) % 1.4),
  size: 6 + (i % 3) * 3,
  color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
  round: i % 3 === 0,
  drift: ((i * 13.7) % 60) - 30,
}));

const fetchSuccessOrder = async (ref: string) => {
  // H-06: every number on this screen comes from the server — the
  // transaction row (and the escrow metadata the edge function wrote),
  // never from local math on a product the buyer loaded earlier.
  const { data: transaction, error } = await supabase
    .from("transactions")
    .select("reference, amount, title, product_id, metadata")
    .eq("reference", ref)
    .maybeSingle();
  if (error) throw error;
  if (!transaction) return null;
  const { data: product } = await supabase
    .from("products")
    .select("id, title, images")
    .eq("id", (transaction as any).product_id)
    .maybeSingle();
  return { transaction, product };
};

export default function BuySuccessPage() {
  const isCurrentPage = useIsCurrentPage();
  const router = useRouter();
  const searchParams = useSearchParams();
  const ref = searchParams.get("ref") ?? "";

  // The bottom bar is portaled to document.body (below) — it only exists
  // on the client, so this guards the portal until after mount.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);

  const { data, isLoading } = useSWR(
    ref ? ["buy-success", ref] : null,
    () => fetchSuccessOrder(ref),
    { revalidateOnFocus: false }
  );

  const product = (data as any)?.product ?? null;
  const transaction = (data as any)?.transaction ?? null;
  const itemTitle =
    product?.title ??
    String(transaction?.title ?? "").replace("Escrow Hold: ", "") ??
    "";
  const itemImage = (product?.images as string[] | undefined)?.[0] ?? "";
  const amountPaid = Math.abs(Number(transaction?.amount ?? 0));
  // Server-written breakdown from the escrow_hold metadata (item price,
  // buyer fee, seller net). Shown only when the row carries it — the
  // total above is the transaction amount itself, also server-side.
  const escrowMeta = (transaction as any)?.metadata ?? {};
  const metaItemPrice = Number(escrowMeta.item_price ?? NaN);
  const metaBuyerFee = Number(escrowMeta.buyer_fee_paid ?? NaN);
  const hasBreakdown =
    Number.isFinite(metaItemPrice) && metaItemPrice > 0 && Number.isFinite(metaBuyerFee);

  return (
    <div className="relative flex min-h-dvh flex-col items-center justify-center overflow-hidden bg-white px-5 pt-10 pb-40 dark:bg-black">
      <style>{`
        @keyframes vendi-pop { 0% { transform: scale(0.6); opacity: 0; } 60% { transform: scale(1.06); } 100% { transform: scale(1); opacity: 1; } }
        @keyframes vendi-check-draw { from { stroke-dashoffset: 100; } to { stroke-dashoffset: 0; } }
        @keyframes vendi-rise { from { transform: translateY(10px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
        @keyframes vendi-confetti-fall {
          0% { transform: translate3d(0, -8vh, 0) rotate(0deg); opacity: 1; }
          85% { opacity: 1; }
          100% { transform: translate3d(var(--drift, 0px), 108vh, 0) rotate(680deg); opacity: 0; }
        }
        @media (prefers-reduced-motion: reduce) {
          .vendi-confetti-piece { display: none; }
          .vendi-check-mark { stroke-dashoffset: 0 !important; animation: none !important; }
        }
      `}</style>

      {/* Falling confetti — different colours, one short fall each. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 overflow-hidden"
      >
        {CONFETTI.map((p, i) => (
          <span
            key={i}
            className="vendi-confetti-piece absolute top-0"
            style={
              {
                left: `${p.left}%`,
                width: p.size,
                height: p.size * (p.round ? 1 : 1.6),
                backgroundColor: p.color,
                borderRadius: p.round ? "50%" : 2,
                "--drift": `${p.drift}px`,
                animation: `vendi-confetti-fall ${p.duration}s ${p.delay}s cubic-bezier(0.25, 0.4, 0.45, 1) both`,
              } as CSSProperties
            }
          />
        ))}
      </div>

      <div className="relative w-full max-w-sm">
        {/* Check drawing in. */}
        <div className="flex justify-center">
          <div className="rounded-full bg-green-500/10 p-4">
            <svg
              viewBox="0 0 96 96"
              className="h-24 w-24"
              style={{ animation: "vendi-pop 0.45s ease-out both" }}
            >
              <circle cx="48" cy="48" r="46" fill="#22c55e" />
              <path
                d="M30 49 L43 62 L67 35"
                fill="none"
                stroke="#fff"
                strokeWidth="7"
                strokeLinecap="round"
                strokeLinejoin="round"
                pathLength={100}
                strokeDasharray={100}
                strokeDashoffset={100}
                className="vendi-check-mark"
                style={{
                  animation: "vendi-check-draw 0.5s ease-out 0.3s forwards",
                }}
              />
            </svg>
          </div>
        </div>

        <h1
          className="mt-5 text-center text-2xl font-black tracking-tight text-gray-900 dark:text-white"
          style={{ animation: "vendi-rise 0.4s ease-out 0.45s both" }}
        >
          Payment successful
        </h1>
        <p
          className="mt-2 text-center text-sm font-medium leading-relaxed text-gray-500 dark:text-gray-400"
          style={{ animation: "vendi-rise 0.4s ease-out 0.55s both" }}
        >
          Your money is held safely in escrow. It goes to the seller only
          after you confirm receipt.
        </p>

        {/* What was bought. */}
        {isLoading ? (
          <Skeleton className="mt-6 h-20 rounded-2xl" />
        ) : itemTitle || amountPaid > 0 ? (
          <div
            className="mt-6 rounded-2xl bg-orange-50 p-4 dark:bg-orange-900/20"
            style={{ animation: "vendi-rise 0.4s ease-out 0.65s both" }}
          >
            <div className="flex items-center gap-3">
              {itemImage ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={itemImage}
                  alt={itemTitle}
                  className="h-14 w-14 shrink-0 rounded-xl object-cover"
                />
              ) : null}
              <div className="min-w-0">
                <p className="truncate text-sm font-bold text-gray-900 dark:text-white">
                  {itemTitle || "Your item"}
                </p>
                {amountPaid > 0 ? (
                  <p className="mt-0.5 text-sm font-black text-orange-500">
                    ₦{amountPaid.toLocaleString()} secured in escrow
                  </p>
                ) : null}
              </div>
            </div>
            {hasBreakdown ? (
              <div className="mt-3 space-y-1 border-t border-orange-500/20 pt-3 text-sm font-bold">
                <div className="flex justify-between text-gray-500 dark:text-gray-400">
                  <span>Item price</span>
                  <span className="text-gray-900 dark:text-white">₦{metaItemPrice.toLocaleString()}</span>
                </div>
                <div className="flex justify-between text-gray-500 dark:text-gray-400">
                  <span>Escrow fee</span>
                  <span className="text-gray-900 dark:text-white">₦{metaBuyerFee.toLocaleString()}</span>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

      </div>

      {/* BOTTOM BUTTONS — a real fixed bar, portaled to document.body like
          the buy and order pages. They used to sit in the page flow, so
          they scrolled up with the content (and the rubber-band bounce
          made them snap back). Pinned outside the page, they stay put. */}
      {isCurrentPage && mounted && createPortal(
        <div className="fixed bottom-0 left-0 right-0 z-[90] bg-white dark:bg-black border-t border-gray-200 dark:border-gray-800 p-4 pt-3 pb-[max(1rem,var(--sab))]">
          <div
            className="mx-auto w-full max-w-sm space-y-3"
            style={{ animation: "vendi-rise 0.4s ease-out 0.75s both" }}
          >
            {ref ? (
              <Button
                className="w-full !py-3.5"
                onClick={() => router.push(`/order?ref=${ref}`)}
              >
                View order
              </Button>
            ) : null}
            <Button
              variant="secondary"
              className="w-full !py-3.5"
              onClick={() => router.push("/")}
            >
              Continue shopping
            </Button>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
