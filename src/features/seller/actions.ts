// src/features/seller/actions.ts
import { supabase } from '@/lib/supabase';
import { resolveInstitutionSettings } from '@/lib/institutionSettings';
import { notify } from '@/lib/notify';

const MAX_IMAGES = 5;

type ListingStatus = 'ACTIVE' | 'APPROVED' | 'REJECTED' | 'PENDING_REVIEW' | 'DRAFT';

// Buyer-facing prices are whole naira, floored — the server floors too,
// so the stored buyer_price must match the charge exactly.
const floorNaira = (n: number) => Math.floor(n);

export async function submitProductAction(
  formData: any,
  pricing: any,
  productId?: string | null,
  options?: { asDraft?: boolean }
) {
  const asDraft = options?.asDraft === true;
  try {
    // 1. Get the authenticated user and session token directly from the local browser session
    const { data: { session }, error: authError } = await supabase.auth.getSession();
    if (authError || !session?.user) {
      throw new Error("Your session has expired. Please log in again.");
    }
    const userId = session.user.id;
    const accessToken = session.access_token;

    /* ------------- campus comes from the seller's account, not the form -------- */
    // Listings inherit the campus chosen at account creation, so a seller
    // can never post under the wrong campus. Checked first so a missing
    // campus fails fast, before any AI validation call is burned.
    const { data: seller } = await supabase
      .from('users')
      .select('university_id, campus')
      .eq('id', userId)
      .maybeSingle();
    const accountUniversity = String(seller?.university_id ?? '').trim();
    const accountCampus = String(seller?.campus ?? '').trim();
    if (!accountUniversity || !accountCampus) {
      throw new Error("Please set your campus in your profile before posting.");
    }

    /* ------------------------------- validation ------------------------------- */

    // Pure parsing first: the draft branch below only requires a title.
    // Prices are whole naira, floored here at the boundary - the form
    // hands over raw text (e.g. "5000.5"), and the stored base_price and
    // last_price must never carry kobo, or the charge and the listing
    // would disagree by a few kobo.
    const rawBasePrice = Number(pricing?.basePrice);
    const basePrice = asDraft && (!Number.isFinite(rawBasePrice) || rawBasePrice <= 0) ? 0 : floorNaira(rawBasePrice);

    // Negotiation: lastPrice is null when the seller left negotiation off
    const lastPrice =
      pricing?.lastPrice === null || pricing?.lastPrice === undefined ? null : floorNaira(Number(pricing.lastPrice));

    const title = String(formData?.title ?? '').trim();
    const description = String(formData?.description ?? '').trim();
    const location = String(formData?.location ?? '').trim();

    const images: string[] = Array.isArray(formData?.images)
      ? formData.images.filter((i: unknown) => typeof i === 'string' && i.length > 0)
      : [];

    if (asDraft) {
      if (!title) {
        throw new Error("Add a title to save a draft.");
      }
    } else {
      if (!Number.isFinite(basePrice) || basePrice <= 0) {
        throw new Error("Please enter a valid price.");
      }
      if (lastPrice !== null && (!(lastPrice > 0) || lastPrice > basePrice)) {
        throw new Error("Last price must be greater than 0 and not higher than your price.");
      }
      if (!title || !description || !location) {
        throw new Error("Title, description and location are required.");
      }
      if (images.length === 0 || images.length > MAX_IMAGES) {
        throw new Error(`Please add between 1 and ${MAX_IMAGES} images.`);
      }
    }

    /* ------------------- prices the buyer pays: server decides ------------------ */
    // Drafts skip the settings fetch: their prices are provisional (0 when
    // unset) and re-priced on real submit, so a settings hiccup must not
    // block saving a draft. The fee % comes from the SELLER's institution
    // (global platform_settings row as fallback).
    let appliedPct = 0;
    if (!asDraft) {
      const settings = await resolveInstitutionSettings(supabase, accountUniversity);

      const feePct = parseFloat(String(settings?.platform_fee_percentage));
      if (Number.isNaN(feePct)) {
        throw new Error("Could not load the platform fee settings. Please try again.");
      }
      appliedPct = settings?.is_launch_promo_active ? 0 : feePct;
    }
    const buyerPrice = floorNaira(basePrice * (1 + appliedPct / 100));
    const slashedPrice = floorNaira(basePrice * 1.1);

    /* ------------------------- ownership check when editing ---------------------- */

    if (productId) {
      const { data: existing, error: existingError } = await supabase
        .from('products')
        .select('id, status')
        .eq('id', productId)
        .eq('seller_id', userId)
        .maybeSingle();

      if (existingError || !existing) {
        throw new Error("Listing not found, or you don't have permission to edit it.");
      }

      // SOLD is terminal and REJECTED must go through a fresh submission /
      // appeal flow — an edit must never resurrect either back to ACTIVE.
      if (existing.status === 'SOLD' || existing.status === 'REJECTED') {
        throw new Error(
          existing.status === 'SOLD'
            ? 'This listing is already sold and can no longer be edited.'
            : 'This listing was rejected and can no longer be edited. Post it again as a new listing.'
        );
      }
    }

    /* ------------------------------- moderation -------------------------------- */

    // SEC-10: the client can only save DRAFT or PENDING_REVIEW — it can
    // never publish a listing itself. The row is saved as PENDING_REVIEW
    // first (below), then the gatekeeper publishes it to ACTIVE or rejects
    // it to REJECTED server-side. Drafts skip AI validation entirely: they
    // are not public, and the normal submit from the Draft tab runs the
    // full check later.
    let aiDecision: any = null;
    const status: ListingStatus = asDraft ? 'DRAFT' : 'PENDING_REVIEW';

    /* --------------------------------- save ------------------------------------ */

    const productPayload = {
      seller_id: userId,
      university_id: accountUniversity.toUpperCase(),
      campus: accountCampus.toUpperCase(),
      specific_location: location,
      title,
      category: formData.category,
      condition: formData.condition,
      specifications: formData.specifications,
      quantity: formData.quantity, 
      description,
      images,
      base_price: basePrice,
      buyer_price: buyerPrice,
      slashed_price: slashedPrice,
      last_price: lastPrice, 
      status,
      ai_flag_reason: null, // the gatekeeper stamps the reason when it decides (below)
      delivery_available: formData.deliveryAvailable === true,
      delivery_area: formData.deliveryAvailable ? formData.deliveryArea : null,
    };

    // The id of the saved listing, so its photo can be fingerprinted for visual search.
    let savedId: string | null = productId ?? null;
    if (productId) {
      const { data: updated, error } = await supabase
        .from('products')
        .update(productPayload)
        .eq('id', productId)
        .eq('seller_id', userId)
        .select('id');

      if (error) throw new Error(error.message);
      if (!updated || updated.length === 0) {
        throw new Error("Listing not found, or you don't have permission to edit it.");
      }
      savedId = updated[0].id;
    } else {
      const { data: inserted, error } = await supabase
        .from('products')
        .insert([productPayload])
        .select('id')
        .single();
      if (error) throw new Error(error.message);
      savedId = inserted?.id ?? null;
    }

    // Publish step (non-draft only): the gatekeeper moderates the saved row
    // and publishes it to ACTIVE or rejects it to REJECTED server-side.
    // The row already exists, so the gatekeeper can verify ownership and
    // transition it. A gatekeeper outage must not lose the listing: it
    // stays PENDING_REVIEW for manual review.
    if (!asDraft && savedId) {
      try {
        const aiResponse = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/nexus-gatekeeper`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            type: 'listing',
            payload: {
              title,
              description,
              category: formData.category,
              price: basePrice,
              product_id: savedId,
            }
          })
        });
        aiDecision = aiResponse.ok ? await aiResponse.json().catch(() => null) : null;
      } catch {
        aiDecision = null;
      }
      if (!aiDecision || typeof aiDecision.status !== 'string') {
        aiDecision = { status: 'PENDING_REVIEW', reason: 'AI validation is unavailable right now. Sent to manual review.' };
      }
    }

    // The status the form shows: the gatekeeper's decision, not the saved
    // row (the row is PENDING_REVIEW until the gatekeeper publishes it).
    // Editing an APPROVED (aged-out) listing that gets approved comes back
    // ACTIVE — passive aging to APPROVED is the scheduled 30-day SQL's job.
    const resultStatus: ListingStatus = asDraft
      ? 'DRAFT'
      : aiDecision?.status === 'REJECTED' ? 'REJECTED'
      : aiDecision?.status === 'APPROVED' ? 'ACTIVE'
      : 'PENDING_REVIEW';

    // Visual search: fingerprint the first photo so the listing can be found
    // by photo. Fire-and-forget — a Jina failure must never block the save.
    // Only listings the gatekeeper just published (ACTIVE here; an edit
    // always reactivates to ACTIVE, APPROVED is only set by the 30-day
    // aging SQL). Drafts, pending and rejected ones are not searchable, and
    // the match RPC hides them anyway.
    if (savedId && resultStatus === 'ACTIVE' && images.length > 0) {
      const firstImage = images[0];
      fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/embed-listing`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ product_id: savedId, image_url: firstImage }),
      }).catch(() => { /* embed failure must not fail the save */ });
    }

    return { success: true, decision: aiDecision, status: resultStatus };

  } catch (error: any) {
    console.error("Action Error:", error);
    return { success: false, message: error.message };
  }
}

export async function submitReviewAction(
  productId: string,
  userId: string,
  content: string,
  parentId: string | null = null
) {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error("Authentication required to send messages.");

    // Securely call the Edge Function for message validation
    const aiResponse = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/nexus-gatekeeper`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${session.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'message',
        payload: { content }
      })
    });

    if (!aiResponse.ok) throw new Error("Failed to validate message.");

    const aiDecision = await aiResponse.json();

    if (aiDecision.status === 'REJECTED') {
      return {
        success: false,
        message: aiDecision.reason || "Message contains restricted contact information."
      };
    }

    const { error } = await supabase
      .from('product_reviews')
      .insert([{
        product_id: productId,
        user_id: userId,
        parent_id: parentId,
        content: content
      }]);

    if (error) throw new Error(error.message);

    // Seller replied in a Q&A thread -> notify the question asker (unless self).
    if (parentId) {
      try {
        const { data: parent } = await supabase
          .from('product_reviews')
          .select('user_id')
          .eq('id', parentId)
          .maybeSingle();
        if (parent?.user_id && parent.user_id !== userId) {
          const [{ data: prod }, { data: seller }] = await Promise.all([
            supabase.from('products').select('title, images').eq('id', productId).maybeSingle(),
            supabase.from('users').select('full_name, username').eq('id', userId).maybeSingle(),
          ]);
          const sellerName = seller?.username || seller?.full_name?.split(' ')[0] || 'The seller';
          const itemTitle = prod?.title ?? 'the listing';
          const rawImages = (prod as any)?.images;
          const productImage = Array.isArray(rawImages) ? rawImages[0] : '';
          void notify({
            userId: parent.user_id,
            type: 'question',
            title: 'New reply to your question',
            body: `${sellerName} replied on "${itemTitle}": "${content.slice(0, 90)}"`,
            route: `/product?id=${productId}`,
            data: { itemTitle, counterparty: sellerName, product_id: productId },
            imageUrl: productImage || undefined,
          });
        }
      } catch { /* notification must not fail the reply */ }
    }

    return { success: true };

  } catch (error: any) {
    console.error("Review Action Error:", error);
    return { success: false, message: error.message };
  }
}