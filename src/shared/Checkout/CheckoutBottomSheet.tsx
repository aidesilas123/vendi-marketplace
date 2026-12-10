// src/shared/Checkout/CheckoutBottomSheet.tsx
import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useIsCurrentPage } from '@/shared/Navigation/IsCurrentPageContext';
import IonIcon from '@/shared/Icon/Icon';
import { closeOutline, shieldCheckmarkOutline } from 'ionicons/icons';
import { registerBackHandler } from '@/shared/HardwareBackButton';

// Same slide as every page enter in the app (globals.css --vendi-ease /
// --vendi-enter-ms): 320ms cubic-bezier(0.22, 1, 0.36, 1). The panel's
// transform is set inline (drag-to-close needs translateY(dragY)), so the
// transition is inline too — not a Tailwind class.
const SHEET_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const SLIDE = `transform 320ms ${SHEET_EASE}`;

interface CheckoutBottomSheetProps {
  isOpen: boolean;
  onClose: () => void;
  product: any;
  itemPrice: number;
  buyerFee: number;
  totalCharge: number;
  isPromo: boolean;
  wallet: any;
  hasEnoughFunds: boolean;
  // Whether the wallet is fully set up (permanent account number, PIN and
  // payout bank account — see isWalletSetUp). When it is not set up, the
  // wallet button becomes "Set up wallet to pay" instead of Pay / Top up.
  walletSetUp: boolean;
  onSetupWallet: () => void;
  onConfirmPayment: () => void;
  onTopUp: () => void;
  // Online path: Flutterwave takes its fee on top of the total
  // (see buy page for the math — Flutterwave 2% + 7.5% VAT on the fee).
  // gatewayFee is shown in the sheet before the buyer taps
  // pay, so they can compare it with the wallet path, which has no gateway
  // fee. gatewayVat is the VAT on the Flutterwave fee.
  gatewayFee: number;
  gatewayVat: number;
  gatewayTotal: number;
  // A payment is already running for this order — the button checks
  // that payment instead of starting (and charging) a second one.
  onlinePending?: boolean;
  // The online flow is busy (SDK loading, or the payment being confirmed)
  // — the button shows a loader and can't be tapped twice.
  onlineProcessing?: boolean;
  onPayOnline: () => void;
}

export const CheckoutBottomSheet = ({
  isOpen, onClose, product, itemPrice, buyerFee, totalCharge, isPromo, wallet, hasEnoughFunds, walletSetUp, onSetupWallet, onConfirmPayment, onTopUp,
  gatewayFee, gatewayVat, gatewayTotal, onlinePending, onlineProcessing, onPayOnline
}: CheckoutBottomSheetProps) => {
  const isCurrentPage = useIsCurrentPage();
  const [dragY, setDragY] = useState(0);
  const startY = useRef<number | null>(null);
  // Portaled (see the return below): without this, the sheet's `fixed`
  // positioning is hijacked by any transformed ancestor (the page-stack
  // entering wrapper, the rubber-band wrapper) and the panel stops short
  // of the screen bottom, leaving the Confirm & Pay bar visible beneath
  // it. Mounted-guard so the server render (null) matches hydration.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);

  // Reset drag position when opened/closed and lock body scroll
  useEffect(() => {
    if (!isOpen) {
      setDragY(0);
      return;
    }

    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      document.body.style.overflow = 'unset';
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen, onClose]);

  // System back button: while the sheet is open, back closes the sheet
  // instead of leaving the buy page — the same registerBackHandler pattern
  // the Sidebar drawer and the feed's search dropdown use (a handler that
  // returns true consumes the press; HardwareBackButton runs the most
  // recently registered handler first). Gated on isCurrentPage as well as
  // isOpen: back handlers are global, and the buy page can sit kept (not
  // current) with the sheet still open in state — e.g. after Top up
  // navigates to /wallet — so without the gate this handler would swallow
  // back presses on the wallet page for a sheet that isn't on screen (the
  // Fix 1 leak). When the sheet closes the effect cleanup unregisters it,
  // so back navigates normally again.
  useEffect(() => {
    if (!isOpen || !isCurrentPage) return;
    return registerBackHandler(() => {
      onClose();
      return true;
    });
  }, [isOpen, isCurrentPage, onClose]);

  // Touch logic for drag-to-close on handle/header
  const handleTouchStart = (e: React.TouchEvent) => {
    startY.current = e.touches[0].clientY;
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (startY.current === null) return;
    const currentY = e.touches[0].clientY;
    const diff = currentY - startY.current;
    
    if (diff > 0) {
      setDragY(diff);
    }
  };

  const handleTouchEnd = () => {
    if (dragY > 80) {
      onClose();
    } else {
      setDragY(0);
    }
    startY.current = null;
  };

  // Keep component mounted to allow CSS transitions, but hide it from clicks when closed.
  // Portaled to <body> so `fixed inset-0` is truly viewport-relative: the
  // panel reaches the screen bottom and slides over the Confirm & Pay bar
  // instead of stopping short of it inside a transformed page wrapper.
  // The wrapper itself carries NO visibility class and NO transition. It
  // used to: `transition-all duration-300` plus, while closed,
  // `transition-[visibility] delay-300` — and in the built CSS
  // `transition-all` wins that pair (later rule, same specificity), so the
  // closed wrapper's effective transition was `all 300ms` with a 300ms
  // delay: the wrapper's visibility flip was itself a delayed transition,
  // and the panel's slide was gated behind that flip instead of travelling
  // visibly up from the bottom edge — the sheet popped in instead of
  // sliding. The panel now owns visibility (same pattern as
  // PinPadModal on this page): visible instantly on open, and on close it
  // slides down first and only turns invisible once the slide has
  // finished. The backdrop fades itself; nothing on the wrapper needs a
  // transition.
  if (!mounted || !isCurrentPage) return null;
  return createPortal(
    <div
      className={`fixed inset-0 z-[200] ${
        isOpen ? 'pointer-events-auto' : 'pointer-events-none'
      }`}
    >
      {/* Background Blur Overlay */}
      <div 
        className={`absolute inset-0 bg-black/60 backdrop-blur-sm transition-opacity duration-300 ${
          isOpen ? 'opacity-100' : 'opacity-0'
        }`} 
        onClick={onClose} 
      />
      
      {/* The Bottom Sheet */}
      <div 
        role="dialog"
        aria-modal="true"
        aria-label="Checkout summary"
        className={`absolute bottom-0 left-0 right-0 z-[210] bg-white dark:bg-[#171717] rounded-t-[32px] shadow-2xl will-change-transform max-h-[90vh] flex flex-col ${
          isOpen ? 'visible' : 'invisible pointer-events-none'
        }`}
        style={{
          transform: isOpen ? `translateY(${dragY > 0 ? dragY : 0}px)` : 'translateY(100%)',
          // Opening: becomes visible instantly, then slides up.
          // Closing: slides down first, and only turns invisible once the
          // slide has finished. While dragging the panel follows the
          // finger with no transition.
          transition: dragY > 0 ? 'none' : isOpen ? SLIDE : `${SLIDE}, visibility 0s linear 320ms`,
        }}
      >
        {/* Swipe Handle Header Area */}
        <div 
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          className="pt-4 px-6 select-none cursor-grab active:cursor-grabbing shrink-0"
        >
          {/* Drag Handle Indicator */}
          <div className="w-12 h-1.5 bg-gray-300 dark:bg-gray-700 rounded-full mx-auto mb-4" />

          {/* Header */}
          <div className="flex justify-between items-center mb-2">
            <h3 className="text-xl font-black text-gray-900 dark:text-white">Checkout summary</h3>
            <button 
              type="button"
              aria-label="Close summary"
              onClick={onClose} 
              className="p-2 -mr-2 text-gray-400 hover:text-gray-900 dark:hover:text-white transition-colors bg-transparent border-none outline-none"
            >
              <IonIcon icon={closeOutline} className="text-3xl" />
            </button>
          </div>
        </div>

        <div className="p-6 pt-2 pb-[calc(2.5rem+var(--sab))] max-w-xl mx-auto w-full overflow-y-auto">
          
          {/* Order Summary (No Background Card) */}
          <div className="mb-8">
            <div className="flex gap-4 items-center mb-4 pb-4 border-b border-gray-100 dark:border-gray-800">
               {product?.images?.[0] && <img src={product.images[0]} alt="Product" className="w-16 h-16 rounded-2xl object-cover" />}
               <div>
                  <h4 className="font-bold text-base text-gray-900 dark:text-white leading-tight line-clamp-1">{product?.title}</h4>
                  <p className="text-xs text-gray-500 mt-1 font-bold">Qty: {product?.quantity || 1}</p>
               </div>
            </div>
            
            <div className="flex justify-between items-center text-sm mb-3">
              <span className="text-gray-500 font-bold">Item Price</span>
              <span className="font-black text-gray-900 dark:text-white">₦{itemPrice.toLocaleString()}</span>
            </div>
            <div className="flex justify-between items-center text-sm">
              <span className="text-gray-500 font-bold">Escrow Fee</span>
              <span className={`font-black ${isPromo ? 'text-green-500 bg-green-500/10 px-2 py-0.5 rounded-sm' : 'text-orange-500'}`}>
                {isPromo ? 'Free (Promo)' : `₦${buyerFee.toLocaleString()}`}
              </span>
            </div>
            <div className="flex justify-between items-center border-t border-gray-100 dark:border-gray-800 pt-4 mt-4">
              <span className="text-gray-500 font-black">Total Due</span>
              <span className="font-black text-orange-500 text-2xl">₦{totalCharge.toLocaleString()}</span>
            </div>
          </div>

          {/* Wallet Balance */}
          <div className="flex justify-between items-center mb-8">
             <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-full bg-orange-50 dark:bg-orange-500/10 text-orange-500 flex items-center justify-center">
                   <IonIcon icon={shieldCheckmarkOutline} className="text-2xl" />
                </div>
                <div>
                   <p className="text-[10px] font-black text-gray-500 uppercase tracking-widest">Wallet Balance</p>
                   <p className="font-black text-xl text-gray-900 dark:text-white leading-none mt-1">₦{Number(wallet?.balance || 0).toLocaleString()}</p>
                </div>
             </div>
          </div>

          {/* Thickened Action Buttons with strict Inline height overrides */}
          {/* Wallet path. When the wallet is not set up yet, the button
              takes the buyer to wallet setup instead of Pay / Top up:
              paying with the wallet needs the setup done first (account
              number, PIN, payout bank). When it is set up, this is
              exactly as before. */}
          {!walletSetUp ? (
            <button
              onClick={onSetupWallet}
              style={{ minHeight: '60px', height: '60px', borderRadius: '9999px' }}
              className="w-full border-none outline-none flex items-center justify-center bg-orange-500 hover:bg-orange-600 text-white font-black text-lg transition-colors cursor-pointer active:scale-[0.98]"
            >
              Set up wallet to pay
            </button>
          ) : hasEnoughFunds ? (
            <button
              onClick={onConfirmPayment}
              style={{ minHeight: '60px', height: '60px', borderRadius: '9999px' }}
              className="w-full border-none outline-none flex items-center justify-center bg-orange-500 hover:bg-orange-600 text-white font-black text-lg transition-colors cursor-pointer active:scale-[0.98]"
            >
              Pay with Vendi wallet
            </button>
          ) : (
            <button
              onClick={onTopUp}
              style={{ minHeight: '60px', height: '60px', borderRadius: '9999px' }}
              className="w-full border-none outline-none flex items-center justify-center bg-gray-900 dark:bg-white hover:opacity-90 text-white dark:text-gray-900 font-black text-lg transition-colors cursor-pointer active:scale-[0.98]"
            >
              Top up Vendi wallet
            </button>
          )}
          {!walletSetUp && (
            <p className="text-center text-[11px] text-gray-400 font-bold mt-3">
              Set up your wallet once to pay from it. It only takes a minute.
            </p>
          )}

          {/* Pay online — the fee is shown here, before the buyer taps,
              so they see the full amount and can choose the wallet path
              instead (no gateway fee). The escrow amounts stay exact: the
              fee sits on top of the total. Flutterwave is the only online
              provider. */}
          <div className="mt-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="h-px flex-1 bg-gray-200 dark:bg-gray-800" />
              <span className="text-[11px] font-black text-gray-500 uppercase tracking-widest">Or pay online</span>
              <div className="h-px flex-1 bg-gray-200 dark:bg-gray-800" />
            </div>
            <div className="flex justify-between items-center text-sm mb-4">
              <span className="text-gray-500 font-bold">Flutterwave fee (2%)</span>
              <span className="font-black text-gray-900 dark:text-white">₦{gatewayFee.toLocaleString()}</span>
            </div>
            <div className="flex justify-between items-center text-sm mb-4">
              <span className="text-gray-500 font-bold">VAT on fee (7.5%)</span>
              <span className="font-black text-gray-900 dark:text-white">₦{gatewayVat.toLocaleString()}</span>
            </div>
            <button
              onClick={onPayOnline}
              disabled={onlineProcessing}
              style={{ minHeight: '60px', height: '60px', borderRadius: '9999px' }}
              className="w-full outline-none flex items-center justify-center gap-2 border-2 border-gray-900 dark:border-white bg-transparent text-gray-900 dark:text-white font-black text-lg transition-colors cursor-pointer active:scale-[0.98] disabled:opacity-60 disabled:cursor-wait"
            >
              {onlineProcessing && (
                <span className="w-5 h-5 shrink-0 rounded-full border-2 border-current border-t-transparent animate-spin" aria-hidden="true" />
              )}
              {onlineProcessing
                ? (onlinePending ? 'Checking payment...' : 'Opening Flutterwave...')
                : (onlinePending ? 'Check my Flutterwave payment' : `Pay ₦${gatewayTotal.toLocaleString()} with Flutterwave`)}
            </button>
            <p className="text-center text-[11px] text-gray-400 font-bold mt-3">
              {onlinePending
                ? 'Payment started — tap to check whether Flutterwave has confirmed it.'
                : 'The Flutterwave fee is charged on top — paying from your wallet has no gateway fee.'}
            </p>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
};
