// src/shared/Card/BuyerProductCard.tsx
"use client";

import React, { useCallback, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Avatar } from '@/shared/Avatar';
import { Badge } from '@/shared/Badge';
import { Skeleton } from '@/shared/Skeleton/Skeleton';
import IonIcon from '@/shared/Icon/Icon';
import { Haptics, ImpactStyle } from '@capacitor/haptics';
import { calcFees, naira } from '@/lib/pricing';
import { getUniversityShortName, normalizeUniversityId } from '@/constants/universities';
import { useInstitutions } from '@/shared/hooks/useInstitutions';
import { optimizeImageUrl } from '@/lib/images';
import { useSavedIds } from '@/shared/hooks/useSavedIds';
import { usePlatformSettings } from '@/shared/hooks/usePlatformSettings';
import { useImpressionTracking } from '@/lib/impressions';
import { imageOutline, locationOutline, timeOutline, eyeOutline, bookmarkOutline, bookmark, star, flameOutline, megaphoneOutline } from 'ionicons/icons';
import { VanIcon } from '@/shared/Icon/VanIcon';
import { showGlobalToast } from '@/shared/Toast/Toast';

const timeAgo = (dateString: string) => {
  const then = new Date(dateString).getTime();
  if (Number.isNaN(then)) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (seconds < 60) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  return `${days}d ago`;
};

const formatViews = (n: number) => {
  const label = n === 1 ? 'view' : 'views';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}m ${label}`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '')}k ${label}`;
  return `${n} ${label}`;
};


interface BuyerProductCardProps {
  product: {
    id: string;
    title: string;
    base_price?: number;
    buyer_price?: number; // Kept as fallback for older cached data
    condition: string;
    status: string;
    university_id?: string;
    campus: string;
    created_at: string;
    images: string[] | string | null;
    views_count?: number;
    delivery_available?: boolean;
    _trending?: boolean;
    sponsored_until?: string | null;
    seller_id: string;
    seller: {
      id: string;
      username: string;
      avatar_url?: string | null;
      is_verified: boolean;
      is_admin?: boolean;
      average_rating?: number | string | null;
    };
  };
  /** Called after the user removes the item from saved (e.g. to refresh the Saved tab) */
  onUnsave?: (productId: string) => void;
}

const BuyerProductCardBase = ({ product, onUnsave }: BuyerProductCardProps) => {
  const router = useRouter();
  const { savedIds, toggle } = useSavedIds();
  // Fee comes from the listing's institution (global row as fallback).
  const { settings, isLoading: settingsLoading } = usePlatformSettings(product.university_id);

  // Institution short name: from the DB list (all institutions, so a stored
  // id still resolves after deactivation); hardcoded list as fallback.
  // Only a fallback for the card's location line — the line shows the
  // product's own campus (from the products table) first, so a buyer can
  // tell which campus the item is on; the institution is the same for
  // every card in the feed now that scoping is per-institution.
  const { institutions } = useInstitutions();
  const uniShort = institutions.find((u) => u.id === normalizeUniversityId(product.university_id))?.shortName
    ?? getUniversityShortName(product.university_id);

  const [imageLoaded, setImageLoaded] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const [useOriginalImage, setUseOriginalImage] = useState(false);
  const savePending = useRef(false);

  // Scroll-pass impression: once this card stays half visible for 500ms.
  const cardRef = useRef<HTMLDivElement | null>(null);
  // The feed never re-fetches views_count while scrolling (frozen feed),
  // so the card bumps its own displayed count the moment its impression
  // is recorded — the number rises when the card is viewed. The bump
  // fires only after the insert succeeds.
  const [extraViews, setExtraViews] = useState(0);
  const bumpViews = useCallback(() => setExtraViews((v) => v + 1), []);
  useImpressionTracking(cardRef, product.id, bumpViews);

  const isSaved = savedIds.has(product.id);

  const coverImage = useMemo<string | null>(() => {
    if (Array.isArray(product.images) && product.images.length > 0) return product.images[0];
    if (typeof product.images === 'string') {
      try { return JSON.parse(product.images)[0] ?? null; }
      catch { return product.images; }
    }
    return null;
  }, [product.images]);

  const imageSrc = coverImage ? (useOriginalImage ? coverImage : optimizeImageUrl(coverImage)) : null;

  // Cached images can finish loading before React attaches onLoad, so check on mount too
  const imgRef = useCallback((img: HTMLImageElement | null) => {
    if (img && img.complete && img.naturalWidth > 0) setImageLoaded(true);
  }, []);

  const handleImageError = () => {
    if (!useOriginalImage && coverImage && imageSrc !== coverImage) {
      setImageLoaded(false);
      setUseOriginalImage(true); // transformed URL failed, retry once with the original
    } else {
      setImageFailed(true);
    }
  };

  const handleSaveClick = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (savePending.current) return;
    savePending.current = true;

    // Just ONE light tap here to acknowledge the physical button press
    Haptics.impact({ style: ImpactStyle.Light }).catch(() => {});

    const result = await toggle(product.id);
    savePending.current = false;

    if (result === 'unauthenticated') {
      // The global toast pops up from the bottom of the screen, not inside the card.
      // (It also does the double haptic tap itself.)
      showGlobalToast('Please log in to save items', 'error');
    } else if (result === 'saved') {
      showGlobalToast('Saved');
    } else if (result === 'removed') {
      showGlobalToast('Removed from Saved');
      onUnsave?.(product.id);
    }
  };

  // Price is held (skeleton) until platform settings arrive so it never jumps
  const basePrice = Number(product.base_price || product.buyer_price || 0);
  const displayPrice = useMemo(() => calcFees(basePrice, settings).total, [basePrice, settings]);

  const rating = Number(product.seller?.average_rating);
  const views = (product.views_count || 0) + extraViews;

  return (
    <div
      ref={cardRef}
      className="relative flex flex-col h-full bg-transparent transition-transform active:scale-[0.98]"
      style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 300px' }}
    >
      {/* Whole-card link (real <a>: prefetching, long-press, correct semantics) */}
      <Link
        href={`/product?id=${product.id}`}
        aria-label={product.title}
        className="absolute inset-0 z-[5]"
      />

      <button
        type="button"
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); router.push(`/profile?id=${product.seller_id}`); }}
        aria-label={`View ${product.seller?.username || 'seller'}'s profile`}
        className="relative z-10 px-1 py-2 flex items-center gap-1.5 overflow-hidden w-full text-left active:opacity-70 transition-opacity"
      >
        <Avatar src={product.seller?.avatar_url} name={product.seller?.username || 'User'} size="sm" />
        <span className="flex flex-col min-w-0 leading-tight">
          <span className="flex items-center gap-1 min-w-0">
            <span className="text-[10px] font-bold text-gray-900 dark:text-white truncate">@{product.seller?.username || 'user'}</span>
            <Badge isVerified={product.seller?.is_verified} className="flex-shrink-0" />
          </span>
          {product.seller?.is_admin ? (
            <span className="text-[7px] font-bold uppercase tracking-[0.1em] text-orange-500">
              Official Account
            </span>
          ) : product.seller?.is_verified ? (
            <span className="text-[7px] font-bold uppercase tracking-[0.1em] text-green-600/80 dark:text-green-400/80">
              Verified student
            </span>
          ) : null}
        </span>
      </button>

      <div className="relative w-full aspect-square bg-gray-50 dark:bg-gray-900 flex items-center justify-center overflow-hidden rounded-2xl">

        {/* Save button: 44px touch target, sits above the card link */}
        <button
          type="button"
          onClick={handleSaveClick}
          aria-label={isSaved ? 'Remove from saved' : 'Save item'}
          aria-pressed={isSaved}
          className="absolute top-0 right-0 w-11 h-11 flex items-center justify-center bg-transparent transition-transform active:scale-90 z-10"
        >
          <IonIcon icon={isSaved ? bookmark : bookmarkOutline} className="text-2xl text-orange-500" />
        </button>

        {imageSrc && !imageFailed ? (
          <>
            {!imageLoaded && (
              <Skeleton className="absolute inset-0 w-full h-full rounded-none border-0 bg-gray-100 dark:bg-gray-800" />
            )}
            <img
              ref={imgRef}
              key={imageSrc}
              src={imageSrc}
              alt={product.title}
              loading="lazy"
              decoding="async"
              onLoad={() => setImageLoaded(true)}
              onError={handleImageError}
              className={`w-full h-full object-cover transition-opacity duration-300 ${imageLoaded ? 'opacity-100' : 'opacity-0'}`}
            />
          </>
        ) : (
          <IonIcon icon={imageOutline} className="text-4xl text-gray-300 dark:text-gray-700" />
        )}

        <div className="absolute top-2 left-2 bg-black/70 text-white text-[9px] px-2 py-0.5 rounded-full font-bold uppercase tracking-wider z-10 pointer-events-none">
          {product.condition}
        </div>

        <div className="absolute top-8 left-2 flex flex-col items-start gap-1 z-10 pointer-events-none">
          {product._trending && (
            <div className="bg-orange-500 text-white text-[9px] px-2 py-0.5 rounded-full font-bold uppercase tracking-wider flex items-center gap-0.5">
              <IonIcon icon={flameOutline} className="text-[10px]" />
              Trending
            </div>
          )}
          {product.sponsored_until && new Date(product.sponsored_until).getTime() > Date.now() && (
            <div className="bg-blue-600 text-white text-[9px] px-2 py-0.5 rounded-full font-bold uppercase tracking-wider flex items-center gap-0.5">
              <IonIcon icon={megaphoneOutline} className="text-[10px]" />
              Sponsored
            </div>
          )}
        </div>

        {product.status === 'SOLD' && (
          <div className="absolute inset-0 bg-black/50 flex items-center justify-center z-20 pointer-events-none">
            <span className="bg-red-500 text-white font-black text-lg px-5 py-1.5 rounded-xl border-2 border-white transform -rotate-12 shadow-2xl tracking-widest uppercase">
              Sold
            </span>
          </div>
        )}
      </div>

      <div className="py-2.5 px-1 flex flex-col flex-grow">
        <h3 className="font-bold text-gray-900 dark:text-gray-200 text-[10px] mb-1 leading-tight line-clamp-2">{product.title}</h3>

        {settingsLoading ? (
          <Skeleton className="w-16 h-5 rounded-full mb-2 border-0 bg-gray-100 dark:bg-gray-800" />
        ) : (
          <p className={`text-sm font-bold mb-2 ${product.status === 'SOLD' ? 'text-gray-400 line-through' : 'text-orange-500'}`}>
            {naira(displayPrice)}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-y-1 gap-x-2 text-[10px] font-bold text-gray-500 tracking-wider mb-2 border-b border-gray-100 dark:border-gray-800 pb-2">
          <div className="flex items-center gap-1 uppercase min-w-0">
            <IonIcon icon={locationOutline} className="text-xs flex-shrink-0" />
            <span className="truncate">{product.campus || uniShort}</span>
          </div>
          <div className="flex items-center gap-1 flex-shrink-0">
            <IonIcon icon={timeOutline} className="text-xs" />
            <span>{timeAgo(product.created_at)}</span>
          </div>
          {product.delivery_available && (
            <div className="flex items-center gap-1 flex-shrink-0 text-green-600 dark:text-green-400">
              <VanIcon className="w-3.5 h-3.5" />
              <span>Delivers</span>
            </div>
          )}
        </div>
        <div className="mt-auto flex items-center justify-between">
          <div className="flex items-center gap-1 text-[10px] font-black text-gray-700 dark:text-gray-300">
            <IonIcon icon={star} className="text-[#D4AF37] text-xs" />
            <span>{rating > 0 ? rating.toFixed(1) : 'New'}</span>
          </div>
          <div className="flex items-center gap-1 text-[10px] font-bold text-gray-400">
            <IonIcon icon={eyeOutline} className="text-xs" />
            <span>{formatViews(views)}</span>
          </div>
        </div>
      </div>
    </div>
  );
};

// Memoised so typing in the search box doesn't re-render every card
export const BuyerProductCard = React.memo(BuyerProductCardBase);
